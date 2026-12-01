/**
 * 文件：assemble-attachments-step.ts
 * 职责：Step 6。按已锁定的 attachmentRefs 拉取证照图片，存入对象存储并回写 attachmentAssembly。
 * 不建附件明细表，也不把图片字节写入 JSON。
 */
import type { TenderEnv } from './env';
import type { ProjectStore } from './db';
import type { RagflowClient } from './ragflow';
import type { ObjectStorage } from './storage';
import type {
  AssembledAttachmentItem,
  AttachmentAssemblySummary,
  OutlineAttachmentRef,
  OutlineNode,
  RunProgress,
  TenderSpecJson,
} from './types';

const MANDATORY_TYPES = new Set(['business_license', 'legal_id_card', 'qualification_cert']);

export interface AssembleAttachmentsInput {
  tenderId: string;
  workflowRunId: string;
  mode: 'chained' | 'manual';
  forceRefresh?: boolean;
}

export interface AssembleAttachmentsOutput {
  tenderId: string;
  workflowRunId: string;
  status: 'attachments_ready' | 'attachments_failed' | 'skipped';
  errorMessage?: string;
  summary?: AttachmentAssemblySummary;
}

export interface AssembleAttachmentsDeps {
  env: TenderEnv;
  projects: Pick<
    ProjectStore,
    | 'get'
    | 'markProgress'
    | 'beginChainedAssemble'
    | 'beginManualAssemble'
    | 'markAttachmentsReady'
    | 'markAttachmentsFailed'
    | 'saveAttachmentAssembly'
  >;
  storage: Pick<ObjectStorage, 'putObject' | 'exists'>;
  ragflow: Pick<RagflowClient, 'fetchImage' | 'retrieve'>;
  now?: () => string;
}

interface AttachmentTask {
  refId: string;
  docType: string;
  title: string;
  targetSectionIds: string[];
  isMandatory: boolean;
  sourceImageId: string | null;
  sourceDatasetId: string | null;
}

export function attachmentObjectKey(tenderId: string, refId: string, ext: string): string {
  const safe = refId.replace(/[^\w.-]+/g, '_').slice(0, 80);
  return `tenders/${tenderId}/attachments/${safe}.${ext}`;
}

export function readImageMeta(bytes: Buffer): { mimeType: string; ext: string; widthPx: number; heightPx: number } | undefined {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG') {
    return {
      mimeType: 'image/png',
      ext: 'png',
      widthPx: bytes.readUInt32BE(16),
      heightPx: bytes.readUInt32BE(20),
    };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const size = jpegSize(bytes);
    if (size) {
      return { mimeType: 'image/jpeg', ext: 'jpg', widthPx: size.width, heightPx: size.height };
    }
  }
  if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const width = 1 + bytes.readUInt16LE(26);
    const height = 1 + bytes.readUInt16LE(28);
    if (width > 1 && height > 1) {
      return { mimeType: 'image/webp', ext: 'webp', widthPx: width, heightPx: height };
    }
  }
  return undefined;
}

export function collectAttachmentTasks(spec: TenderSpecJson): AttachmentTask[] {
  const tasks: AttachmentTask[] = [];
  const seen = new Set<string>();
  const push = (nodeId: string, ref: OutlineAttachmentRef, index: number): void => {
    const identity = `${ref.imageId ?? ''}|${ref.label}|${ref.datasetId}|${nodeId}`;
    if (seen.has(identity)) {
      return;
    }
    seen.add(identity);
    tasks.push({
      refId: attachmentRefId(nodeId, index, ref),
      docType: ref.refType,
      title: ref.label,
      targetSectionIds: nodeId === 'root' ? [] : [nodeId],
      isMandatory: MANDATORY_TYPES.has(ref.refType),
      sourceImageId: ref.imageId ?? null,
      sourceDatasetId: ref.datasetId || null,
    });
  };
  const walk = (nodes: OutlineNode[]): void => {
    for (const node of nodes) {
      node.attachmentRefs.forEach((ref, index) => push(node.nodeId, ref, index));
      walk(node.children);
    }
  };
  walk(spec.bidOutline ?? []);
  (spec.attachmentRefs ?? []).forEach((ref, index) => push('root', ref, index));
  const known = new Set(tasks.map((task) => task.refId));
  for (const refId of spec.sectionsSummary?.usedAttachmentRefIds ?? []) {
    if (known.has(refId)) {
      continue;
    }
    known.add(refId);
    tasks.push({
      refId,
      docType: 'other',
      title: refId,
      targetSectionIds: [],
      isMandatory: false,
      sourceImageId: null,
      sourceDatasetId: null,
    });
  }
  return tasks;
}

export function summarizeAttachments(items: AssembledAttachmentItem[], assembledAt: string): AttachmentAssemblySummary {
  return {
    totalCount: items.length,
    readyCount: items.filter((item) => item.status === 'ready').length,
    missingCount: items.filter((item) => item.status === 'missing').length,
    needsCheckCount: items.filter((item) => item.status === 'needs_check').length,
    failedCount: items.filter((item) => item.status === 'failed').length,
    items,
    assembledAt,
  };
}

export async function assembleAttachmentsStep(
  input: AssembleAttachmentsInput,
  deps: AssembleAttachmentsDeps,
): Promise<AssembleAttachmentsOutput> {
  const now = deps.now ?? (() => new Date().toISOString());
  try {
    const project = await deps.projects.get(input.tenderId);
    if (!project) {
      return skipped(input);
    }
    if (input.mode === 'chained') {
      const claimed = await deps.projects.beginChainedAssemble(input.tenderId, input.workflowRunId);
      if (!claimed && project.parseStatus !== 'assembling_attachments') {
        return skipped(input);
      }
    } else if (project.workflowRunId !== input.workflowRunId || project.parseStatus !== 'assembling_attachments') {
      return skipped(input);
    }
    const current = await deps.projects.get(input.tenderId);
    const spec = current?.tenderSpecJson ?? project.tenderSpecJson;
    const tasks = collectAttachmentTasks(spec);
    await report(deps, input.tenderId, {
      step: 6,
      action: tasks.length === 0 ? '没有待组装的证照' : `拉取 ${tasks.length} 张证照`,
      ai: false,
      thinking: null,
    });
    const previous = new Map((spec.attachmentAssembly?.items ?? []).map((item) => [item.refId, item]));
    const items = await mapPool(tasks, deps.env.step6.concurrency, (task) =>
      assembleOne(task, previous.get(task.refId), input, deps, now()),
    );
    const summary = summarizeAttachments(items, now());
    const saved = await deps.projects.markAttachmentsReady({
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      attachmentAssembly: summary,
    });
    if (!saved) {
      return skipped(input);
    }
    return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'attachments_ready', summary };
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '证照组装失败。';
    await deps.projects.markAttachmentsFailed(input.tenderId, input.workflowRunId, 'ATTACHMENTS_FAILED', message).catch(() => undefined);
    return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'attachments_failed', errorMessage: message };
  }
}

async function assembleOne(
  task: AttachmentTask,
  previous: AssembledAttachmentItem | undefined,
  input: AssembleAttachmentsInput,
  deps: AssembleAttachmentsDeps,
  updatedAt: string,
): Promise<AssembledAttachmentItem> {
  if (
    previous?.status === 'ready'
    && previous.objectKey
    && input.forceRefresh !== true
    && await deps.storage.exists(previous.objectKey).catch(() => false)
  ) {
    return { ...previous, targetSectionIds: task.targetSectionIds, updatedAt };
  }
  try {
    const fetched = await loadImage(task, deps);
    if (!fetched) {
      return blankItem(task, 'missing', updatedAt, [
        task.isMandatory ? '缺少必备证照，需人工上传补充' : '知识库中没有匹配到这张图片',
      ]);
    }
    const meta = readImageMeta(fetched.bytes);
    if (!meta || meta.widthPx <= 0 || meta.heightPx <= 0) {
      return blankItem(task, 'failed', updatedAt, ['图片无法识别，请换一张清晰的扫描件']);
    }
    const objectKey = attachmentObjectKey(input.tenderId, task.refId, meta.ext);
    await deps.storage.putObject(objectKey, fetched.bytes, meta.mimeType);
    const warnings = [...fetched.warnings];
    const min = deps.env.step6.minImageDimensionPx;
    let status: AssembledAttachmentItem['status'] = 'ready';
    if (meta.widthPx < min || meta.heightPx < min) {
      status = 'needs_check';
      warnings.push('分辨率较低，打印可能模糊');
    }
    return {
      ...blankItem(task, status, updatedAt, warnings),
      sourceImageId: fetched.imageId,
      objectKey,
      mimeType: meta.mimeType,
      widthPx: meta.widthPx,
      heightPx: meta.heightPx,
      fileSizeBytes: fetched.bytes.length,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : '拉取失败';
    return blankItem(task, 'failed', updatedAt, [`证照拉取失败：${detail}`]);
  }
}

async function loadImage(
  task: AttachmentTask,
  deps: AssembleAttachmentsDeps,
): Promise<{ bytes: Buffer; imageId: string | null; warnings: string[] } | undefined> {
  const timeoutMs = deps.env.step6.timeoutMs;
  if (task.sourceImageId) {
    const bytes = await deps.ragflow.fetchImage(task.sourceImageId, timeoutMs);
    return { bytes, imageId: task.sourceImageId, warnings: [] };
  }
  if (!task.sourceDatasetId || task.title.trim() === '') {
    return undefined;
  }
  const hits = await deps.ragflow.retrieve(task.title, [task.sourceDatasetId], undefined, timeoutMs);
  const hit = hits.find((item) => item.imageId);
  if (!hit?.imageId) {
    return undefined;
  }
  const bytes = await deps.ragflow.fetchImage(hit.imageId);
  const warnings = /有效期至\s*20\d{2}/.test(hit.quote) && isExpired(hit.quote) ? ['证照有效期可能已过，请人工复核'] : [];
  return { bytes, imageId: hit.imageId, warnings };
}

function blankItem(
  task: AttachmentTask,
  status: AssembledAttachmentItem['status'],
  updatedAt: string,
  warnings: string[],
): AssembledAttachmentItem {
  return {
    refId: task.refId,
    docType: task.docType,
    title: task.title,
    targetSectionIds: task.targetSectionIds,
    isMandatory: task.isMandatory,
    sourceImageId: task.sourceImageId,
    sourceDatasetId: task.sourceDatasetId,
    status,
    objectKey: null,
    mimeType: null,
    widthPx: null,
    heightPx: null,
    fileSizeBytes: null,
    caption: task.title,
    warnings,
    updatedAt,
  };
}

function attachmentRefId(nodeId: string, index: number, ref: OutlineAttachmentRef): string {
  const image = (ref.imageId ?? '').replace(/[^\w-]+/g, '');
  return image !== '' ? `att-${nodeId}-${image}` : `att-${nodeId}-${index}-${ref.refType}`;
}

function jpegSize(bytes: Buffer): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) {
      return undefined;
    }
    offset += 2 + length;
  }
  return undefined;
}

function isExpired(quote: string): boolean {
  const matched = /有效期至\s*(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})/.exec(quote);
  if (!matched?.[1] || !matched[2] || !matched[3]) {
    return false;
  }
  const expires = new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]));
  return !Number.isNaN(expires.getTime()) && expires.getTime() < Date.now();
}

export async function acceptUploadedAttachment(
  input: { tenderId: string; refId: string; bytes: Buffer },
  deps: Pick<AssembleAttachmentsDeps, 'env' | 'projects' | 'storage' | 'now'>,
): Promise<AssembleAttachmentsOutput> {
  const project = await deps.projects.get(input.tenderId);
  const assembly = project?.tenderSpecJson.attachmentAssembly;
  if (!project?.workflowRunId || !assembly) {
    return { tenderId: input.tenderId, workflowRunId: project?.workflowRunId ?? '', status: 'skipped', errorMessage: '还没有证照清单，请先执行步骤六。' };
  }
  if (project.parseStatus !== 'attachments_ready' && project.parseStatus !== 'attachments_failed') {
    return { tenderId: input.tenderId, workflowRunId: project.workflowRunId, status: 'skipped', errorMessage: '证照还在组装，请等这一步结束后再补传。' };
  }
  const meta = readImageMeta(input.bytes);
  if (!meta) {
    return { tenderId: input.tenderId, workflowRunId: project.workflowRunId, status: 'skipped', errorMessage: '请上传 png、jpg 或 webp 图片。' };
  }
  const current = assembly.items.find((item) => item.refId === input.refId);
  if (!current) {
    return { tenderId: input.tenderId, workflowRunId: project.workflowRunId, status: 'skipped', errorMessage: '证照清单里没有这一项。' };
  }
  const objectKey = attachmentObjectKey(input.tenderId, current.refId, meta.ext);
  await deps.storage.putObject(objectKey, input.bytes, meta.mimeType);
  const warnings: string[] = [];
  let status: AssembledAttachmentItem['status'] = 'ready';
  if (meta.widthPx < deps.env.step6.minImageDimensionPx || meta.heightPx < deps.env.step6.minImageDimensionPx) {
    status = 'needs_check';
    warnings.push('分辨率较低，打印可能模糊');
  }
  const updatedAt = deps.now?.() ?? new Date().toISOString();
  const items = assembly.items.map((item) => item.refId === current.refId
    ? {
        ...item,
        status,
        objectKey,
        mimeType: meta.mimeType,
        widthPx: meta.widthPx,
        heightPx: meta.heightPx,
        fileSizeBytes: input.bytes.length,
        warnings,
        updatedAt,
      }
    : item);
  const summary = summarizeAttachments(items, updatedAt);
  const saved = await deps.projects.saveAttachmentAssembly({
    tenderId: input.tenderId,
    workflowRunId: project.workflowRunId,
    attachmentAssembly: summary,
  });
  if (!saved) {
    return { tenderId: input.tenderId, workflowRunId: project.workflowRunId, status: 'skipped', errorMessage: '证照清单没有保存。' };
  }
  return { tenderId: input.tenderId, workflowRunId: project.workflowRunId, status: 'attachments_ready', summary };
}

function skipped(input: AssembleAttachmentsInput): AssembleAttachmentsOutput {
  return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'skipped' };
}

async function report(deps: AssembleAttachmentsDeps, tenderId: string, progress: RunProgress): Promise<void> {
  await deps.projects.markProgress(tenderId, progress).catch(() => undefined);
}

async function mapPool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (item !== undefined) {
        results[index] = await worker(item);
      }
    }
  });
  await Promise.all(runners);
  return results;
}
