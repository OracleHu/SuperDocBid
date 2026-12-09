/**
 * 文件：template-bind-step.ts
 * 职责：步骤四后半。目录锁定后拆分投标文件格式，生成分册母版并回读锚点。
 * 未唯一归属的切片只留在 pendingSegments，不塞进第一册。
 */
import JSZip from 'jszip';
import { packageCodeOf, volumeTypeOf } from './export-docx';
import { initDeliverableTemplates } from './deliverable-template';
import {
  buildMasterFromBlocks,
  buildMasterFromLines,
  buildSkeletonDocx,
  leafSections,
  readBmSecCounts,
  readbackMaster,
  replaceDocumentBody,
  segmentsFromParagraphs,
  splitFormatBlocks,
  topLevelBlocks,
  type FormatBlock,
} from './template-docx';
import type { ObjectStorage } from './storage';
import type {
  BidDeliverable,
  FormatSegment,
  OutlineNode,
  ProjectRow,
  TemplateSlotBinding,
  TemplateSpec,
} from './types';

interface TemplateProjects {
  get(tenderId: string): Promise<ProjectRow | null | undefined>;
  markTemplatePhase(update: {
    tenderId: string;
    workflowRunId: string;
    status: 'awaiting_template_review' | 'templates_ready';
    deliverables: BidDeliverable[];
    pendingSegments: FormatSegment[];
  }): Promise<boolean>;
}

type TemplateStatus = 'awaiting_template_review' | 'templates_ready';

export interface TemplateBindDeps {
  projects: TemplateProjects;
  storage: Pick<ObjectStorage, 'getObject' | 'putObject'>;
}

export async function bindProjectTemplates(
  input: { tenderId: string; workflowRunId: string },
  deps: TemplateBindDeps,
): Promise<{ status: TemplateStatus | 'skipped' }> {
  const project = await deps.projects.get(input.tenderId);
  if (!project?.tenderSpecJson.bidOutline || project.workflowRunId !== input.workflowRunId) {
    return { status: 'skipped' };
  }
  if (!['outline_confirmed', 'awaiting_template_review', 'templates_ready'].includes(project.parseStatus)) {
    return { status: 'skipped' };
  }
  const spec = project.tenderSpecJson;
  const outline = spec.bidOutline ?? [];
  const extracted = await extractFormatPieces(deps, input.tenderId, project.originalObjectKey);
  const verified = preservedSegments(spec.pendingSegments ?? [], spec.deliverables ?? []);
  const verifiedIds = new Set(verified.map((item) => item.id));
  const fresh = extracted.segments.filter((item) => !verifiedIds.has(item.id));
  const segments = [...fresh, ...verified];
  const templates = initDeliverableTemplates({
    projectId: input.tenderId,
    outline,
    existing: spec.deliverables ?? [],
    segments: segments.filter((item) => !item.ignored && !(item.humanVerified && item.deliverableId)),
    formatFacts: {
      hasSubmissionSpec: Boolean(spec.formatSpec.copies || spec.formatSpec.binding || spec.formatSpec.seal || spec.formatSpec.notes.length),
      hasRequiredTables: (spec.formatSpec.requiredTables ?? []).length > 0,
      hasValidFormatDocx: extracted.segments.length > 0,
    },
  });
  const forced = segments.filter((item) => item.humanVerified && item.deliverableId && !item.ignored);
  const deliverables: BidDeliverable[] = [];
  for (const item of templates.deliverables) {
    const own = [
      ...(item.pendingSegments ?? []),
      ...forced.filter((segment) => segment.deliverableId === item.deliverableId),
    ];
    const leaves = leafSections(volumeNode(outline, item.tabTitle), input.tenderId);
    const lines = linesFor(own, extracted.linesById);
    const blocks = blocksFor(own, extracted.blocksById);
    deliverables.push(await publishMaster(deps, input.tenderId, item, leaves, lines, blocks, extracted.source, own));
  }
  const pendingSegments = [
    ...templates.unmatched,
    ...segments.filter((item) => item.ignored),
  ];
  const blocking = pendingSegments.some((item) => !item.ignored)
    || deliverables.some((item) => item.templateReady !== true);
  const status: TemplateStatus = blocking ? 'awaiting_template_review' : 'templates_ready';
  const saved = await deps.projects.markTemplatePhase({
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status,
    deliverables,
    pendingSegments,
  });
  return { status: saved ? status : 'skipped' };
}

export async function classifySegment(
  input: { tenderId: string; workflowRunId: string; segmentId: string; deliverableId?: string; ignore?: boolean },
  deps: TemplateBindDeps,
): Promise<{ status: TemplateStatus | 'skipped' }> {
  const project = await deps.projects.get(input.tenderId);
  if (!project || project.workflowRunId !== input.workflowRunId) {
    return { status: 'skipped' };
  }
  const pending = project.tenderSpecJson.pendingSegments ?? [];
  if (!pending.some((item) => item.id === input.segmentId)) {
    return { status: 'skipped' };
  }
  const next = pending.map((item) => {
    if (item.id !== input.segmentId) {
      return item;
    }
    if (input.ignore) {
      return { ...item, ignored: true, humanVerified: true, deliverableId: undefined };
    }
    return { ...item, ignored: false, humanVerified: true, deliverableId: input.deliverableId };
  });
  const saved = await deps.projects.markTemplatePhase({
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status: 'awaiting_template_review',
    deliverables: project.tenderSpecJson.deliverables ?? [],
    pendingSegments: next,
  });
  if (!saved) {
    return { status: 'skipped' };
  }
  return bindProjectTemplates(input, deps);
}

export async function confirmTailOrder(
  input: { tenderId: string; workflowRunId: string; deliverableId: string },
  deps: TemplateBindDeps,
): Promise<{ status: TemplateStatus | 'skipped' }> {
  const project = await deps.projects.get(input.tenderId);
  if (!project || project.workflowRunId !== input.workflowRunId) {
    return { status: 'skipped' };
  }
  const current = (project.tenderSpecJson.deliverables ?? []).find(
    (item) => item.deliverableId === input.deliverableId,
  );
  if (!current?.templateSpec || current.tabStatus !== 'needs_check' || current.lastFailure?.code === 'TEMPLATE_UNREADABLE') {
    return { status: 'skipped' };
  }
  const deliverables = (project.tenderSpecJson.deliverables ?? []).map((item) => {
    if (item.deliverableId !== input.deliverableId || !item.templateSpec) {
      return item;
    }
    return {
      ...item,
      tailOrderConfirmed: true,
      templateReady: true,
      tabStatus: 'draft' as const,
      lastError: undefined,
      templateSpec: {
        ...item.templateSpec,
        slots: item.templateSpec.slots.map((slot) => (
          slot.tailFallback ? { ...slot, status: 'ready' as const } : slot
        )),
      },
    };
  });
  const pending = project.tenderSpecJson.pendingSegments ?? [];
  const blocking = pending.some((item) => !item.ignored) || deliverables.some((item) => item.templateReady !== true);
  const status: TemplateStatus = blocking ? 'awaiting_template_review' : 'templates_ready';
  const saved = await deps.projects.markTemplatePhase({
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status,
    deliverables,
    pendingSegments: pending,
  });
  return { status: saved ? status : 'skipped' };
}

async function publishMaster(
  deps: TemplateBindDeps,
  tenderId: string,
  current: BidDeliverable,
  leaves: ReturnType<typeof leafSections>,
  lines: string[],
  blocks: FormatBlock[],
  source: Buffer | null,
  owned: FormatSegment[],
): Promise<BidDeliverable> {
  const built = blocks.length > 0 && source
    ? await buildMasterFromBlocks(source, blocks, leaves)
    : lines.length > 0
      ? await buildMasterFromLines(lines, leaves)
      : await buildSkeletonDocx(leaves);
  const counts = await readBmSecCounts(built.docx);
  const readback = readbackMaster(counts, built.sectionBlockMap, leaves.map((leaf) => leaf.sectionId));
  const version = (current.templateSpec?.templateVersion ?? 0) + 1;
  const objectKey = `templates/${tenderId}/${current.deliverableId}/base_v${version}.docx`;
  if (!readback.ok && current.templateReady && current.templateSpec?.baseTemplateObjectKey) {
    return {
      ...current,
      pendingSegments: owned.filter((item) => item.humanVerified),
      lastError: readback.reason,
      lastFailure: {
        code: 'TEMPLATE_UNREADABLE',
        message: readback.reason ?? '母版回读失败',
        occurredAt: new Date().toISOString(),
        failedDocxObjectKey: objectKey,
      },
    };
  }
  await deps.storage.putObject(
    objectKey,
    built.docx,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
  const tail = new Set(built.tailSectionIds);
  const slots: TemplateSlotBinding[] = leaves.map((leaf) => ({
    slotKey: built.sectionBlockMap[leaf.sectionId] ?? leaf.sectionId,
    targetType: 'bookmark',
    targetLocator: built.sectionBlockMap[leaf.sectionId] ?? '',
    fillType: '整段',
    required: true,
    tailFallback: tail.has(leaf.sectionId),
    mappedSectionId: leaf.sectionId,
    status: tail.has(leaf.sectionId) ? 'pending_confirmation' : 'ready',
  }));
  const named = namedTables(lines);
  const spec: TemplateSpec = {
    templateVersion: version,
    sourceType: lines.length > 0 ? 'tender_extracted' : 'custom_configured',
    baseTemplateObjectKey: objectKey,
    bodyStartPdfPage: current.bodyStartPdfPage || 1,
    sectionBlockMap: built.sectionBlockMap,
    requiredTables: named.map((title, index) => ({ tableId: `tbl_${index + 1}`, title, columns: [] })),
    slots,
    requiresFormatCompliance: lines.length > 0,
  };
  const needsTail = tail.size > 0 && current.tailOrderConfirmed !== true;
  const ready = readback.ok && !needsTail;
  return {
    ...current,
    templateSpec: spec,
    previousTemplateSpec: current.templateSpec ?? null,
    templateReady: ready,
    tabStatus: needsTail ? 'needs_check' : 'draft',
    pendingSegments: owned.filter((item) => item.humanVerified),
    leafSectionIds: leaves.map((leaf) => leaf.sectionId),
    lastError: ready ? undefined : needsTail ? '文末章节顺序还没确认' : readback.reason,
    lastFailure: ready ? null : current.lastFailure ?? null,
  };
}

async function extractFormatPieces(
  deps: TemplateBindDeps,
  tenderId: string,
  originalObjectKey: string,
): Promise<{ segments: FormatSegment[]; linesById: Map<string, string[]>; blocksById: Map<string, FormatBlock[]>; source: Buffer | null }> {
  const linesById = new Map<string, string[]>();
  const blocksById = new Map<string, FormatBlock[]>();
  let bytes: Buffer;
  try {
    bytes = await deps.storage.getObject(originalObjectKey);
  } catch {
    return { segments: [], linesById, blocksById, source: null };
  }
  await deps.storage.putObject(
    `sources/${tenderId}/extracted_templates/raw_original.docx`,
    bytes,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ).catch(() => undefined);
  const documentXml = await documentXmlOf(bytes).catch(() => '');
  const chunks = splitFormatBlocks(topLevelBlocks(documentXml));
  const segments = segmentsFromParagraphs(chunks.map((chunk) => ({ volumeTitle: chunk.volumeTitle, lines: [] }))).map((segment, index) => {
    const chunk = chunks[index];
    return {
      ...segment,
      volumeCode: packageCodeOf(segment.volumeTitle ?? '', index),
      suggestedVolumeType: volumeTypeOf(segment.volumeTitle ?? ''),
      objectKey: `sources/${tenderId}/extracted_templates/${segment.id}.docx`,
      lines: (chunk?.blocks ?? []).flatMap((block) => block.text.split('\n')).filter((line) => line.trim() !== ''),
    };
  });
  for (const [index, segment] of segments.entries()) {
    const segmentBlocks = chunks[index]?.blocks ?? [];
    const segmentLines = segment.lines ?? [];
    linesById.set(segment.id, segmentLines);
    blocksById.set(segment.id, segmentBlocks);
    if (segment.objectKey && segmentBlocks.length > 0) {
      const docx = await replaceDocumentBody(bytes, segmentBlocks.map((block) => block.xml));
      await deps.storage.putObject(
        segment.objectKey,
        docx,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
    }
  }
  return {
    segments: segments.map(({ lines: _lines, ...segment }) => segment),
    linesById,
    blocksById,
    source: bytes,
  };
}

async function documentXmlOf(docx: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(docx);
  return zip.file('word/document.xml')?.async('string') ?? '';
}

function preservedSegments(pending: FormatSegment[], deliverables: BidDeliverable[]): FormatSegment[] {
  const owned = deliverables.flatMap((item) => item.pendingSegments ?? []);
  return [...pending, ...owned].filter((item) => item.humanVerified === true);
}

function linesFor(segments: FormatSegment[], linesById: Map<string, string[]>): string[] {
  return segments.flatMap((segment) => linesById.get(segment.id) ?? []);
}

function blocksFor(segments: FormatSegment[], blocksById: Map<string, FormatBlock[]>): FormatBlock[] {
  return segments.flatMap((segment) => blocksById.get(segment.id) ?? []);
}

function volumeNode(outline: OutlineNode[], title: string): OutlineNode[] {
  const found = outline.find((node) => node.title === title);
  return found ? [found] : [];
}

function namedTables(lines: string[]): string[] {
  const titles = ['偏离表', '评分索引表', '人员表'];
  return titles.filter((title) => lines.some((line) => line.includes(title)));
}
