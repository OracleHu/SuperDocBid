/**
 * 文件：export-bid-step.ts
 * 职责：Step 7。把各分册草稿导出为独立 docx，回填页码并做合规检查。
 * 串联执行沿用步骤六的 workflow_run_id；聊天里单独执行时使用新的 workflow_run_id。
 * 单份刷新不改项目状态，只更新这一份应答书。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectedSlotDrafts } from './content-slots';
import type { TenderEnv } from './env';
import type { ProjectStore } from './db';
import {
  fillMasterDocx,
  prepareBatchExportDeliverables,
  resumeStatusForHold,
} from './deliverable-template';
import {
  backfillDocx,
  buildBidDocx,
  buildCheckReport,
  bundleDocx,
  findPlaceholders,
  planDeliverables,
  type DeliverablePlan,
  type ExportImage,
  type ExportSection,
} from './export-docx';
import { convertDocxToPdf, extractSectionPagesFromPdf } from './export-pdf';
import type { ObjectStorage } from './storage';
import type {
  AssembledAttachmentItem,
  BidDeliverable,
  DeliverableTabStatus,
  DeviationItem,
  ExportBatch,
  ExportMode,
  RunProgress,
} from './types';

export interface LatestDraft {
  sectionId: string;
  nodeId: string;
  title: string;
  markdown: string;
  version: number;
}

export interface ExportBidInput {
  tenderId: string;
  workflowRunId: string;
  mode: 'chained' | 'manual';
  exportMode: ExportMode;
  deliverableId?: string;
}

export interface ExportBidOutput {
  tenderId: string;
  workflowRunId: string;
  status: 'completed' | 'export_failed' | 'skipped' | 'held';
  errorMessage?: string;
  deliverables?: BidDeliverable[];
  exportedIds?: string[];
  skippedIds?: string[];
}

export interface ExportBidDeps {
  env: TenderEnv;
  projects: Pick<
    ProjectStore,
    | 'get'
    | 'markProgress'
    | 'beginChainedExport'
    | 'markExportCompleted'
    | 'markExportFailed'
    | 'holdBatchExport'
    | 'listLatestDrafts'
    | 'saveDeliverables'
  >;
  storage: Pick<ObjectStorage, 'getObject' | 'putObject'>;
  now?: () => string;
  renderPages?: (input: { docx: Buffer; bookmarks: Record<string, string>; plan: DeliverablePlan }) => Promise<Record<string, number>>;
}

export function deliverableDocxKey(tenderId: string, deliverableId: string, version: number): string {
  return `tenders/${tenderId}/deliverables/${deliverableId}/v${version}/final.docx`;
}

export function exportManifestKey(tenderId: string, batchId: string): string {
  return `tenders/${tenderId}/exports/${batchId}/manifest.json`;
}

export function exportBundleKey(tenderId: string, batchId: string): string {
  return `tenders/${tenderId}/exports/${batchId}/bundle_all.zip`;
}

export async function exportBidStep(input: ExportBidInput, deps: ExportBidDeps): Promise<ExportBidOutput> {
  const now = deps.now ?? (() => new Date().toISOString());
  try {
    const project = await deps.projects.get(input.tenderId);
    if (!project) {
      return skipped(input);
    }
    if (input.exportMode === 'batch_export' && input.mode === 'chained') {
      const claimed = await deps.projects.beginChainedExport(input.tenderId, input.workflowRunId);
      if (!claimed && project.parseStatus !== 'exporting_bid') {
        return skipped(input);
      }
    } else if (input.exportMode === 'batch_export') {
      if (project.workflowRunId !== input.workflowRunId || project.parseStatus !== 'exporting_bid') {
        return skipped(input);
      }
    } else if (project.parseStatus !== 'completed') {
      return { ...skipped(input), errorMessage: '请先完成一次整批导出，再刷新单份应答书。' };
    }

    const current = await deps.projects.get(input.tenderId);
    const spec = current?.tenderSpecJson ?? project.tenderSpecJson;
    const drafts = await deps.projects.listLatestDrafts(input.tenderId);
    const draftMap = new Map(drafts.map((item) => [item.sectionId, item.markdown]));
    for (const item of drafts) {
      draftMap.set(item.nodeId, item.markdown);
    }
    for (const [sectionId, markdown] of selectedSlotDrafts(spec.deliverables)) {
      draftMap.set(sectionId, markdown);
    }
    if (input.exportMode === 'batch_export' && draftMap.size === 0) {
      return await fail(deps, input, '没有可导出的章节正文。');
    }
    const plans = planDeliverables(spec.bidOutline ?? [], input.tenderId, draftMap, spec.deliverables ?? []);
    const selected = input.exportMode === 'batch_export'
      ? plans
      : plans.filter((plan) => plan.deliverableId === input.deliverableId);
    if (selected.length === 0) {
      return input.exportMode === 'batch_export'
        ? await fail(deps, input, '目录里没有可导出的应答书。')
        : { ...skipped(input), errorMessage: '没有找到这一份应答书。' };
    }
    await report(deps, input.tenderId, {
      step: 7,
      action: input.exportMode === 'single_doc_check_only' ? '检查当前应答书' : `导出 ${selected.length} 份应答书`,
      ai: false,
      thinking: null,
    });
    const images = await loadImages(spec.attachmentAssembly?.items ?? [], deps);
    const known = selected.map((plan) => {
      const previous = (spec.deliverables ?? []).find((item) => item.deliverableId === plan.deliverableId);
      return previous ?? placeholderDeliverable(plan);
    });
    const prepared = prepareBatchExportDeliverables(known);
    const skippedDeliverables = prepared.skipped;
    const readyIds = new Set(prepared.ready.map((item) => item.deliverableId));
    const rendered: BidDeliverable[] = [];
    for (const plan of selected) {
      if (!readyIds.has(plan.deliverableId)) {
        continue;
      }
      const previous = (spec.deliverables ?? []).find((item) => item.deliverableId === plan.deliverableId);
      rendered.push(await exportOne(
        plan,
        previous,
        images,
        spec.attachmentAssembly?.items ?? [],
        spec.deviationMatrix?.items ?? [],
        input,
        deps,
        now(),
      ));
    }
    const merged = mergeDeliverables(spec.deliverables ?? [], [...rendered, ...skippedDeliverables]);
    if (skippedDeliverables.length > 0 && input.exportMode === 'batch_export') {
      const resumeStatus = resumeStatusForHold(Boolean(spec.attachmentAssembly));
      const exportedIds = rendered.filter((item) => item.docxObjectKey).map((item) => item.deliverableId);
      const skippedIds = skippedDeliverables.map((item) => item.deliverableId);
      const message = `以下分册尚未绑定模板，已跳过导出：${skippedDeliverables.map((item) => item.tabTitle).join('、') || '无'}。`;
      await deps.projects.holdBatchExport({
        tenderId: input.tenderId,
        workflowRunId: input.workflowRunId,
        deliverables: merged,
        exportHold: {
          exportedIds,
          skippedIds,
          skippedTitles: skippedDeliverables.map((item) => item.tabTitle),
          resumeStatus,
        },
        errorMessage: message,
      });
      return {
        tenderId: input.tenderId,
        workflowRunId: input.workflowRunId,
        status: 'held',
        errorMessage: message,
        deliverables: merged,
        exportedIds,
        skippedIds,
      };
    }
    if (input.exportMode === 'batch_export') {
      const failedAll = rendered.length > 0 && rendered.every((item) => item.tabStatus === 'failed');
      if (failedAll) {
        await deps.projects.markExportFailed(input.tenderId, input.workflowRunId, 'EXPORT_FAILED', '应答书都没有通过导出检查。');
        return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'export_failed', errorMessage: '应答书都没有通过导出检查。', deliverables: merged };
      }
      const batch = await writeBatch(input.tenderId, rendered, deps, now());
      const saved = await deps.projects.markExportCompleted({
        tenderId: input.tenderId,
        workflowRunId: input.workflowRunId,
        activeDeliverableId: merged[0]?.deliverableId ?? null,
        exportBatch: batch,
        deliverables: merged,
      });
      if (!saved) {
        return skipped(input);
      }
      return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'completed', deliverables: merged };
    }
    const saved = await deps.projects.saveDeliverables({
      tenderId: input.tenderId,
      activeDeliverableId: input.deliverableId ?? merged[0]?.deliverableId ?? null,
      deliverables: merged,
    });
    if (!saved) {
      return skipped(input);
    }
    return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'completed', deliverables: merged };
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '应答书导出失败。';
    if (input.exportMode === 'batch_export') {
      return fail(deps, input, message);
    }
    return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'export_failed', errorMessage: message };
  }
}

async function exportOne(
  plan: DeliverablePlan,
  previous: BidDeliverable | undefined,
  images: ExportImage[],
  attachments: AssembledAttachmentItem[],
  deviations: DeviationItem[],
  input: ExportBidInput,
  deps: ExportBidDeps,
  checkedAt: string,
): Promise<BidDeliverable> {
  const version = input.exportMode === 'single_doc_check_only' ? previous?.docVersion ?? 0 : (previous?.docVersion ?? 0) + 1;
  const base: BidDeliverable = {
    ...carryTemplate(previous),
    deliverableId: plan.deliverableId,
    tabTitle: plan.tabTitle,
    packageCode: plan.packageCode,
    volumeType: plan.volumeType,
    isolationScope: { allowedSectionIds: plan.allowedSectionIds, forbiddenKeywords: plan.forbiddenKeywords },
    bodyStartPdfPage: previous?.templateSpec?.bodyStartPdfPage ?? plan.bodyStartPdfPage,
    docVersion: version,
    tabStatus: 'rendering',
    docxObjectKey: previous?.docxObjectKey ?? null,
    sectionPages: previous?.sectionPages ?? {},
    checkReport: null,
  };
  if (input.exportMode === 'single_doc_check_only') {
    const stored = base.docxObjectKey ? await readText(deps, base.docxObjectKey) : '';
    const report = checkPlan(plan, input.exportMode, checkedAt, `${stored}\n${sectionText(plan)}`, findPlaceholders(stored).pageRefs, attachments, deviations);
    return { ...base, tabStatus: statusOf(report), checkReport: report };
  }
  const localImages = images.filter((image) => plan.sections.some((section) => section.nodeId === image.sectionNodeId));
  const masterKey = previous?.templateReady ? previous.templateSpec?.baseTemplateObjectKey : undefined;
  let choiceWarnings: string[] = [];
  let missingRequired: string[] = [];
  const built = masterKey
    ? await fillFromMaster(masterKey, previous?.templateSpec, plan.sections, deps).then((filled) => {
        choiceWarnings = filled.choiceWarnings;
        missingRequired = filled.missingRequired;
        return { docx: filled.docx, bookmarks: filled.bookmarks };
      })
    : await buildBidDocx(plan.sections, localImages);
  let pages: Record<string, number> = {};
  let pageFillError: string | undefined;
  try {
    pages = deps.renderPages
      ? await deps.renderPages({ docx: built.docx, bookmarks: built.bookmarks, plan })
      : await renderWithLibreOffice(built.docx, built.bookmarks, plan, deps.env);
  } catch (error) {
    pageFillError = error instanceof Error && error.message ? error.message : '页码回填没有完成。';
  }
  const filled = await backfillDocx(built.docx, pages);
  const key = deliverableDocxKey(input.tenderId, plan.deliverableId, version);
  await deps.storage.putObject(key, filled.docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const report = checkPlan(plan, input.exportMode, checkedAt, sectionText(plan), filled.unresolved, attachments, deviations, pageFillError);
  for (const warning of choiceWarnings) {
    report.findings.push({ severity: 'warning', code: 'CHOICE_PENDING', message: warning });
    report.warningCount += 1;
  }
  if (missingRequired.length > 0) {
    report.findings.push({
      severity: 'error',
      code: 'REQUIRED_SLOT_MISSING',
      message: `母版缺少必填槽位：${missingRequired.join('、')}`,
    });
    report.errorCount += missingRequired.length;
    report.passed = false;
  }
  return {
    ...base,
    docVersion: version,
    tabStatus: statusOf(report),
    docxObjectKey: key,
    sectionPages: pages,
    checkReport: report,
  };
}

function placeholderDeliverable(plan: DeliverablePlan): BidDeliverable {
  return {
    deliverableId: plan.deliverableId,
    tabTitle: plan.tabTitle,
    packageCode: plan.packageCode,
    volumeType: plan.volumeType,
    isolationScope: { allowedSectionIds: plan.allowedSectionIds, forbiddenKeywords: plan.forbiddenKeywords },
    bodyStartPdfPage: plan.bodyStartPdfPage,
    docVersion: 0,
    tabStatus: 'draft',
    docxObjectKey: null,
    sectionPages: {},
    checkReport: null,
  };
}

function carryTemplate(previous: BidDeliverable | undefined): Partial<BidDeliverable> {
  if (!previous) {
    return {};
  }
  return {
    templateSpec: previous.templateSpec,
    previousTemplateSpec: previous.previousTemplateSpec,
    templateReady: previous.templateReady,
    formatPolicy: previous.formatPolicy,
    formatFacts: previous.formatFacts,
    tailOrderConfirmed: previous.tailOrderConfirmed,
    lastFailure: previous.lastFailure,
    lastError: previous.lastError,
    pendingSegments: previous.pendingSegments,
    previousDocVersion: previous.docVersion,
    previousDocxObjectKey: previous.docxObjectKey,
    leafSectionIds: previous.leafSectionIds,
    attachmentBindings: previous.attachmentBindings,
  };
}

async function fillFromMaster(
  objectKey: string,
  spec: BidDeliverable['templateSpec'],
  sections: ExportSection[],
  deps: ExportBidDeps,
) {
  if (!spec) {
    throw new Error('母版规格不存在。');
  }
  const master = await deps.storage.getObject(objectKey);
  return fillMasterDocx(master, spec, sections);
}

function sectionText(plan: DeliverablePlan): string {
  return plan.sections.map((section) => `${section.title}\n${section.markdown}`).join('\n');
}

function checkPlan(
  plan: DeliverablePlan,
  mode: ExportMode,
  checkedAt: string,
  text: string,
  unresolved: string[],
  attachments: AssembledAttachmentItem[],
  deviations: DeviationItem[],
  pageFillError?: string,
) {
  return buildCheckReport({
    mode,
    checkedAt,
    text,
    unresolved,
    forbiddenKeywords: plan.forbiddenKeywords,
    attachments,
    sectionNodeIds: plan.sections.map((section) => section.nodeId),
    deviations,
    pageFillError,
  });
}

function statusOf(report: { passed: boolean; warningCount: number }): DeliverableTabStatus {
  if (!report.passed) {
    return 'failed';
  }
  return report.warningCount > 0 ? 'warning' : 'passed';
}

async function renderWithLibreOffice(
  docx: Buffer,
  bookmarks: Record<string, string>,
  plan: DeliverablePlan,
  env: TenderEnv,
): Promise<Record<string, number>> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bid-export-'));
  try {
    const docxPath = path.join(dir, `${plan.deliverableId}.docx`);
    await writeFile(docxPath, docx);
    const pdfPath = await convertDocxToPdf(docxPath, dir, env.step7.sofficeBin, env.step7.timeoutMs);
    return await extractSectionPagesFromPdf(
      pdfPath,
      plan.bodyStartPdfPage,
      bookmarks,
      plan.sections.map((section) => ({ sectionId: section.sectionId, title: section.title })),
    );
  } catch (error) {
    const missing = error instanceof Error && /ENOENT|not found|不是内部或外部命令|无法识别/i.test(error.message);
    throw new Error(missing ? '没有找到 LibreOffice（soffice），页码仍是占位符。' : 'LibreOffice 没有完成页码回填，页码仍是占位符。');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function loadImages(
  items: AssembledAttachmentItem[],
  deps: ExportBidDeps,
): Promise<ExportImage[]> {
  const images: ExportImage[] = [];
  for (const item of items) {
    if (item.status !== 'ready' || !item.objectKey) {
      continue;
    }
    const extension = item.mimeType?.includes('png') || item.objectKey.endsWith('.png')
      ? 'png'
      : item.mimeType?.includes('jpeg') || item.mimeType?.includes('jpg') || /\.jpe?g$/i.test(item.objectKey)
        ? 'jpeg'
        : null;
    if (!extension) {
      continue;
    }
    try {
      const bytes = await deps.storage.getObject(item.objectKey);
      for (const sectionNodeId of item.targetSectionIds) {
        images.push({ sectionNodeId, title: item.title, bytes, extension });
      }
    } catch {
      // 图片读不到时，检查报告会按证照未就绪提示，不中断其他应答书。
    }
  }
  return images.filter((item) => item.bytes.length > 0 && item.sectionNodeId !== '');
}

async function readText(deps: ExportBidDeps, key: string): Promise<string> {
  try {
    const bytes = await deps.storage.getObject(key);
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(bytes);
    const xml = await zip.file('word/document.xml')?.async('string');
    return xml ? xml.replace(/<[^>]+>/g, ' ') : '';
  } catch {
    return '';
  }
}

async function writeBatch(
  tenderId: string,
  deliverables: BidDeliverable[],
  deps: ExportBidDeps,
  updatedAt: string,
): Promise<ExportBatch> {
  const batchId = `exp_${updatedAt.replace(/\D/g, '').slice(0, 14) || Date.now().toString(36)}`;
  const files: Array<{ name: string; bytes: Buffer }> = [];
  for (const item of deliverables) {
    if (!item.docxObjectKey) {
      continue;
    }
    try {
      files.push({ name: `${item.tabTitle}.docx`, bytes: await deps.storage.getObject(item.docxObjectKey) });
    } catch {
      // 单份文件缺失只影响压缩包，检查结果已经记在这份应答书上。
    }
  }
  const manifestObjectKey = exportManifestKey(tenderId, batchId);
  const bundleZipObjectKey = files.length > 0 ? exportBundleKey(tenderId, batchId) : null;
  await deps.storage.putObject(
    manifestObjectKey,
    Buffer.from(JSON.stringify({
      batchId,
      updatedAt,
      deliverables: deliverables.map((item) => ({
        deliverableId: item.deliverableId,
        tabTitle: item.tabTitle,
        docVersion: item.docVersion,
        tabStatus: item.tabStatus,
        docxObjectKey: item.docxObjectKey,
      })),
    }, null, 2), 'utf8'),
    'application/json; charset=utf-8',
  );
  if (bundleZipObjectKey) {
    await deps.storage.putObject(bundleZipObjectKey, await bundleDocx(files), 'application/zip');
  }
  return { batchId, manifestObjectKey, bundleZipObjectKey, updatedAt };
}

function mergeDeliverables(previous: BidDeliverable[], rendered: BidDeliverable[]): BidDeliverable[] {
  const byId = new Map(previous.map((item) => [item.deliverableId, item]));
  for (const item of rendered) {
    byId.set(item.deliverableId, item);
  }
  const ordered = rendered.map((item) => byId.get(item.deliverableId) ?? item);
  for (const item of previous) {
    if (!ordered.some((current) => current.deliverableId === item.deliverableId)) {
      ordered.push(item);
    }
  }
  return ordered;
}

async function report(deps: ExportBidDeps, tenderId: string, progress: RunProgress): Promise<void> {
  await deps.projects.markProgress(tenderId, progress).catch(() => undefined);
}

async function fail(deps: ExportBidDeps, input: ExportBidInput, message: string): Promise<ExportBidOutput> {
  await deps.projects.markExportFailed(input.tenderId, input.workflowRunId, 'EXPORT_FAILED', message).catch(() => undefined);
  return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'export_failed', errorMessage: message };
}

function skipped(input: ExportBidInput): ExportBidOutput {
  return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'skipped' };
}

export type { ExportSection };
