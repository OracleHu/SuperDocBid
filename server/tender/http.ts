/**
 * 文件：http.ts
 * 职责：新方案的上传、重新解析和解析进度查询。
 * 旧的 /api/documents 仍由 server/http.ts 提供，本路由挂在 /api/tenders。
 */
import type { DeviationReviewLine } from '../../shared/deviation-review-text';
import { randomUUID } from 'node:crypto';
import { Router, type ErrorRequestHandler } from 'express';
import multer from 'multer';
import { generateAssistDraft, searchKnowledgeBase } from './assist';
import { checkTenderFile } from './file-check';
import { createWorkflowRunId } from './ids';
import { summaryFromSpec } from './summary';
import { validateResponseDocx } from './validate-docx';
import type { DeviationResume } from './deviation-review-step';
import { collectOutlineIssues, type OutlineChoice } from './outline-step';
import { acceptUploadedAttachment } from './assemble-attachments-step';
import type { TenderRuntime } from './runtime';
import { contentSignature, generateSlotCandidates, saveSlotText, selectSlotCandidate, slotViews } from './content-slots';
import { bindCustomUploadedTemplate, fillMasterDocx, slotsFromTemplateXml } from './deliverable-template';
import { bindProjectTemplates, classifySegment, confirmTailOrder } from './template-bind-step';
import { packageCodeOf, volumeTypeOf } from './export-docx';
import type {
  BidDeliverable,
  DisqualificationRule,
  OutlineNode,
  RequiredTable,
  RequirementItem,
  ScoringItem,
  TenderSpecJson,
} from './types';
import { acceptTenderUpload } from './upload-service';
import { getTenderRuntime } from './runtime';
import { TenderHttpError, type DeviationMatrix, type ParseStatus } from './types';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
  defParamCharset: 'utf8',
});

function sendError(
  response: { status: (code: number) => { json: (body: unknown) => void } },
  error: unknown,
): void {
  if (error instanceof TenderHttpError) {
    response.status(error.status).json({ code: error.code, message: error.message });
    return;
  }
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    response.status(413).json({ code: 'FILE_TOO_LARGE', message: '文件超过大小限制。' });
    return;
  }
  const message = error instanceof Error ? error.message : '招标书上传失败。';
  response.status(500).json({ code: 'UPLOAD_FAILED', message });
}

function readFlag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function deviationPayload(matrix: DeviationMatrix | undefined):
  | (DeviationMatrix['summary'] & {
      reviewItems: DeviationReviewLine[];
      itemTotal: number;
      items: Array<{
        itemId: string;
        source: DeviationReviewLine['source'];
        clauseRef: string;
        complianceStatus: string;
        requirementSummary: string;
      }>;
    })
  | undefined {
  if (!matrix) {
    return undefined;
  }
  const reviewItems = matrix.items
    .filter(
      (item) =>
        item.complianceStatus === 'pending_decision' ||
        item.complianceStatus === 'negative_deviation',
    )
    .map((item) => ({
      itemId: item.itemId,
      source: item.source,
      clauseRef: item.clauseRef,
      requirementSummary: item.requirementSummary,
      companyCapabilitySummary: item.companyCapabilitySummary,
      suggestedResponse: item.suggestedResponse,
      complianceStatus: item.complianceStatus,
    }));
  return {
    ...matrix.summary,
    reviewItems,
    items: matrix.items.slice(0, 80).map((item) => ({
      itemId: item.itemId,
      source: item.source,
      clauseRef: item.clauseRef,
      complianceStatus: item.complianceStatus,
      requirementSummary: clipText(item.requirementSummary),
    })),
    itemTotal: matrix.items.length,
  };
}

function countOutline(nodes: { children?: unknown[] }[] | undefined): { volumes: number; sections: number } {
  if (!nodes || nodes.length === 0) {
    return { volumes: 0, sections: 0 };
  }
  let sections = 0;
  const walk = (list: { children?: unknown[] }[], depth: number): void => {
    for (const node of list) {
      if (depth > 0) {
        sections += 1;
      }
      if (Array.isArray(node.children)) {
        walk(node.children as { children?: unknown[] }[], depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return { volumes: nodes.length, sections };
}

function specCounts(spec: Parameters<typeof collectOutlineIssues>[0]) {
  const outline = countOutline(spec.bidOutline);
  return {
    requirementCount: spec.requirements.length,
    scoringCount: spec.scoringMatrix.items.length,
    disqualificationCount: spec.disqualificationRules.length,
    outlineVolumeCount: outline.volumes,
    outlineSectionCount: outline.sections,
    attachmentTotalCount: spec.attachmentAssembly?.totalCount ?? 0,
    attachmentReadyCount: spec.attachmentAssembly?.readyCount ?? 0,
    attachmentMissingCount: spec.attachmentAssembly?.missingCount ?? 0,
    attachmentNeedsCheckCount: spec.attachmentAssembly?.needsCheckCount ?? 0,
    sectionDraftedCount: spec.sectionsSummary?.drafted ?? 0,
    sectionFailedCount: spec.sectionsSummary?.failed ?? 0,
    sectionTotalCount: spec.sectionsSummary?.totalLeaves ?? 0,
  };
}

function clipText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function collectLeafTitles(node: OutlineNode): string[] {
  if (node.children.length === 0) {
    return [node.title];
  }
  return node.children.flatMap((child) => collectLeafTitles(child));
}

function outlineVolumes(nodes: OutlineNode[] | undefined) {
  return (nodes ?? []).map((node, index) => {
    const title = node.volumeName || node.title;
    const leaves = collectLeafTitles(node);
    return {
      title,
      packageCode: packageCodeOf(title, index),
      volumeType: volumeTypeOf(title),
      leafCount: leaves.length,
      leaves: leaves.slice(0, 20),
    };
  });
}

function clausePayload(spec: TenderSpecJson) {
  const extracted = Boolean(spec.step2SpecObjectKey)
    || spec.requirements.length > 0
    || spec.disqualificationRules.length > 0
    || spec.scoringMatrix.items.length > 0
    || (spec.formatSpec.requiredTables?.length ?? 0) > 0;
  if (!extracted) {
    return undefined;
  }
  return {
    requirements: spec.requirements.slice(0, 120).map((item) => ({
      id: item.requirementId,
      summary: item.summary,
      category: item.category,
      sectionTitle: item.sectionTitle,
      sourceQuote: item.sourceQuote,
      enabled: item.enabled !== false,
    })),
    requirementTotal: spec.requirements.length,
    scoring: spec.scoringMatrix.items.slice(0, 120).map((item) => ({
      id: item.itemId,
      summary: item.item,
      maxScore: item.maxScore,
      dimension: item.dimension,
      criteria: item.criteria,
      sectionTitle: item.sectionTitle,
      sourceQuote: item.sourceQuote,
      enabled: item.enabled !== false,
    })),
    scoringTotal: spec.scoringMatrix.items.length,
    rules: spec.disqualificationRules.slice(0, 120).map((item) => ({
      id: item.ruleId,
      summary: item.summary,
      severity: item.severity,
      sectionTitle: item.sectionTitle,
      sourceQuote: item.sourceQuote,
      enabled: item.enabled !== false,
    })),
    ruleTotal: spec.disqualificationRules.length,
    procedures: (spec.procedureNotices ?? []).slice(0, 40).map((item) => clipText(item.summary)),
    procedureTotal: spec.procedureNotices?.length ?? 0,
    schedules: (spec.scheduleContacts ?? []).slice(0, 40).map((item) => clipText(item.summary)),
    scheduleTotal: spec.scheduleContacts?.length ?? 0,
    pending: (spec.pendingClassification ?? []).slice(0, 40).map((item) => clipText(item.summary)),
    pendingTotal: spec.pendingClassification?.length ?? 0,
    formatNotes: spec.formatSpec.notes.slice(0, 12),
    requiredTables: (spec.formatSpec.requiredTables ?? []).map((item) => item.tableTitle),
    requiredTableDetails: (spec.formatSpec.requiredTables ?? []).map((item) => ({
      tableId: item.tableId,
      tableTitle: item.tableTitle,
      tableType: item.tableType,
      isMandatory: item.isMandatory,
      columns: item.columns,
      sourceEvidence: item.sourceEvidence,
      enabled: item.enabled !== false,
    })),
  };
}

function deliverableView(
  item: BidDeliverable,
  skippedIds: ReadonlySet<string>,
  outline: OutlineNode[] | undefined,
  projectId: string,
) {
  const slots = item.templateSpec?.slots ?? [];
  const writable = slotViews(item, outline, projectId);
  return {
    deliverableId: item.deliverableId,
    tabTitle: item.tabTitle,
    packageCode: item.packageCode,
    volumeType: item.volumeType,
    docVersion: item.docVersion,
    tabStatus: item.tabStatus,
    docxObjectKey: item.docxObjectKey,
    warningCount: item.checkReport?.warningCount ?? 0,
    errorCount: item.checkReport?.errorCount ?? 0,
    templateReady: item.templateReady === true,
    legacyWithoutMaster: item.templateReady === undefined && !item.templateSpec,
    hasMaster: Boolean(item.templateSpec?.baseTemplateObjectKey),
    prescribedTemplate: item.templateSpec?.sourceType === 'tender_extracted',
    templateVersion: item.templateSpec?.templateVersion ?? 0,
    pendingCount: item.pendingSegments?.length ?? 0,
    pendingTitles: (item.pendingSegments ?? []).slice(0, 12).map((segment) => segment.volumeTitle || segment.id),
    tailOrderConfirmed: item.tailOrderConfirmed === true,
    lastError: item.lastError ?? item.lastFailure?.message ?? null,
    choicePending: slots.filter((slot) => slot.fillType === '二选一' && slot.selectedIndex !== 0 && slot.selectedIndex !== 1).length,
    leafCount: item.leafSectionIds?.length ?? item.isolationScope.allowedSectionIds.length,
    contentSlots: writable,
    contentSignature: contentSignature(writable),
    skipped: skippedIds.has(item.deliverableId),
  };
}

function exportPayload(spec: Parameters<typeof collectOutlineIssues>[0], projectId: string) {
  const deliverables = spec.deliverables ?? [];
  if (deliverables.length === 0 && !spec.exportBatch && !spec.exportHold) {
    return undefined;
  }
  const skippedIds = new Set(spec.exportHold?.skippedIds ?? []);
  return {
    activeDeliverableId: spec.activeDeliverableId ?? null,
    batchId: spec.exportBatch?.batchId ?? null,
    manifestObjectKey: spec.exportBatch?.manifestObjectKey ?? null,
    bundleZipObjectKey: spec.exportBatch?.bundleZipObjectKey ?? null,
    deliverableCount: deliverables.length,
    passedCount: deliverables.filter((item) => item.tabStatus === 'passed').length,
    warningCount: deliverables.filter((item) => item.tabStatus === 'warning').length,
    failedCount: deliverables.filter((item) => item.tabStatus === 'failed').length,
    hold: spec.exportHold
      ? {
          exportedIds: spec.exportHold.exportedIds,
          skippedIds: spec.exportHold.skippedIds,
          skippedTitles: spec.exportHold.skippedTitles,
        }
      : null,
    deliverables: deliverables.map((item) => deliverableView(item, skippedIds, spec.bidOutline, projectId)),
  };
}

function attachmentPayload(spec: Parameters<typeof collectOutlineIssues>[0]) {
  const assembly = spec.attachmentAssembly;
  if (!assembly) {
    return undefined;
  }
  return {
    totalCount: assembly.totalCount,
    readyCount: assembly.readyCount,
    missingCount: assembly.missingCount,
    needsCheckCount: assembly.needsCheckCount,
    failedCount: assembly.failedCount,
    missingTitles: assembly.items.filter((item) => item.status === 'missing').map((item) => item.title),
    items: assembly.items.map((item) => ({
      refId: item.refId,
      title: item.title,
      status: item.status,
    })),
  };
}

function outlinePayload(spec: Parameters<typeof collectOutlineIssues>[0]) {
  if (!spec.bidOutline && spec.outlineNeedsLock !== true) {
    return undefined;
  }
  const outline = countOutline(spec.bidOutline);
  return {
    structureMode: spec.structureMode ?? null,
    needsLock: spec.outlineNeedsLock === true,
    volumeCount: outline.volumes,
    sectionCount: outline.sections,
    reviewItems: collectOutlineIssues(spec),
    volumes: outlineVolumes(spec.bidOutline),
  };
}

async function continueFromLockedOutline(
  runtime: ReturnType<typeof getTenderRuntime>,
  tenderId: string,
  workflowRunId: string,
  _continueAfter: boolean,
): Promise<ParseStatus> {
  const bound = await bindProjectTemplates(
    { tenderId, workflowRunId },
    { projects: runtime.projects, storage: runtime.storage },
  );
  return bound.status === 'skipped' ? 'outline_confirmed' : bound.status;
}

async function chainOutline(
  runtime: TenderRuntime,
  tenderId: string,
  workflowRunId: string,
  continueWorkflow: boolean,
) {
  const updated = await runtime.projects.get(tenderId);
  if (!continueWorkflow || updated?.parseStatus !== 'deviation_confirmed' || updated.workflowRunId !== workflowRunId) {
    return updated;
  }
  const claimed = await runtime.projects.beginChainedOutline(tenderId, workflowRunId);
  if (!claimed) {
    return updated;
  }
  runtime.startOutline({ tenderId, workflowRunId, mode: 'chained' });
  return { ...updated, parseStatus: 'planning_bid_structure' as const };
}

export function createTenderRouter(): Router {
  const router = Router();

  router.post('/knowledge/search', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const query = typeof request.body?.query === 'string' ? request.body.query : '';
      const datasetIds = Array.isArray(request.body?.datasetIds)
        ? request.body.datasetIds.filter((item: unknown): item is string => typeof item === 'string' && item.trim() !== '')
        : undefined;
      const topK = typeof request.body?.topK === 'number' ? request.body.topK : undefined;
      const result = await searchKnowledgeBase(
        { query, datasetIds, topK },
        { env: runtime.env, ragflow: runtime.ragflow },
      );
      response.json(result);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/knowledge/image/:imageId', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const imageId = String(request.params.imageId ?? '').trim();
      if (!imageId) {
        throw new TenderHttpError('缺少图片编号。', 400, 'IMAGE_ID_REQUIRED');
      }
      if (!runtime.env.ragflow.baseUrl || !runtime.env.ragflow.apiKey) {
        throw new TenderHttpError('未配置 RAGFlow。', 400, 'RAGFLOW_NOT_CONFIGURED');
      }
      const bytes = await runtime.ragflow.fetchImage(imageId);
      const isPng = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50;
      const isWebp = bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF';
      const isGif = bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'GIF8';
      response.setHeader('Content-Type', isPng ? 'image/png' : isWebp ? 'image/webp' : isGif ? 'image/gif' : 'image/jpeg');
      response.setHeader('Cache-Control', 'private, max-age=300');
      response.send(bytes);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/knowledge/datasets/:datasetId/documents/:documentId', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const datasetId = String(request.params.datasetId ?? '').trim();
      const documentId = String(request.params.documentId ?? '').trim();
      const requestedName = typeof request.query.name === 'string' ? request.query.name.trim() : '';
      if (!datasetId || !documentId) {
        throw new TenderHttpError('缺少知识库或文档编号。', 400, 'DOCUMENT_ID_REQUIRED');
      }
      if (!runtime.env.ragflow.baseUrl || !runtime.env.ragflow.apiKey) {
        throw new TenderHttpError('未配置 RAGFlow。', 400, 'RAGFLOW_NOT_CONFIGURED');
      }
      const downloaded = await runtime.ragflow.downloadDocument(datasetId, documentId);
      const filename = requestedName || downloaded.filename || `${documentId}.pdf`;
      const isPdf = filename.toLowerCase().endsWith('.pdf')
        || downloaded.bytes.subarray(0, 4).toString('ascii') === '%PDF';
      const contentType = isPdf ? 'application/pdf' : downloaded.contentType;
      response.setHeader('Content-Type', contentType);
      response.setHeader(
        'Content-Disposition',
        `${isPdf ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );
      response.send(downloaded.bytes);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/assist/draft', async (request, response) => {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableEnded) {
        controller.abort();
      }
    });
    try {
      const runtime = getTenderRuntime();
      const instruction = typeof request.body?.instruction === 'string' ? request.body.instruction : '';
      const selectedText = typeof request.body?.selectedText === 'string' ? request.body.selectedText : undefined;
      const clauseText = typeof request.body?.clauseText === 'string' ? request.body.clauseText : undefined;
      if (!instruction.trim() && !(clauseText?.trim()) && !(selectedText?.trim())) {
        throw new TenderHttpError('请提供写作要求或选择一条招标要求。', 400, 'ASSIST_PROMPT_EMPTY');
      }
      const result = await generateAssistDraft(
        {
          instruction,
          selectedText,
          clauseText,
          useKnowledge: request.body?.useKnowledge !== false,
          signal: controller.signal,
        },
        { env: runtime.env, ragflow: runtime.ragflow },
      );
      if (controller.signal.aborted || response.writableEnded) {
        return;
      }
      response.json(result);
    } catch (error) {
      if (controller.signal.aborted || response.writableEnded) {
        return;
      }
      sendError(response, error);
    }
  });

  router.get('/latest', async (_request, response) => {
    try {
      const latest = await getTenderRuntime().projects.latestUpdated();
      if (!latest) {
        throw new TenderHttpError('还没有标书。', 404, 'TENDER_NOT_FOUND');
      }
      response.json({
        tenderId: latest.id,
        filename: latest.originalFilename,
        status: latest.parseStatus,
        updatedAt: latest.updatedAt,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/', upload.single('file'), async (request, response) => {
    try {
      const file = request.file;
      if (!file) {
        throw new TenderHttpError('请上传 .docx 文件。', 400, 'MISSING_FILE');
      }
      const runtime = getTenderRuntime();
      const result = await acceptTenderUpload(
        { filename: file.originalname, bytes: file.buffer },
        {
          projects: runtime.projects,
          storage: runtime.storage,
          trigger: runtime.trigger,
          maxMb: runtime.env.uploadMaxMb,
        },
      );
      response.status(201).json(result);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/parse', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const workflowRunId = createWorkflowRunId();
      await runtime.projects.markParsing(tenderId, workflowRunId);
      runtime.trigger({
        tenderId,
        workflowRunId,
        objectKey: project.originalObjectKey,
        forceReparse: readFlag(request.body?.forceReparse) ?? false,
        stopAfterParse: readFlag(request.body?.stopAfterParse) ?? false,
      });
      response.status(202).json({
        tenderId,
        workflowRunId,
        status: 'parsing',
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  /** 操作人手动停止正在进行的招标书解析/提取。 */
  router.post('/:tenderId/cancel', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const message = '已由操作人手动停止解析/提取。';
      await runtime.projects.cancelActiveRun(tenderId, message);
      response.json({
        tenderId,
        status: 'aborted_by_user',
        message,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/:tenderId/parse-status', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      response.json({
        tenderId: project.id,
        workflowRunId: project.workflowRunId,
        status: project.parseStatus,
        parsedObjectKey: project.parsedObjectKey ?? undefined,
        tenderSummary: summaryFromSpec(project.tenderSpecJson),
        deviation: deviationPayload(project.tenderSpecJson.deviationMatrix),
        clauses: clausePayload(project.tenderSpecJson),
        outline: outlinePayload(project.tenderSpecJson),
        attachments: attachmentPayload(project.tenderSpecJson),
        export: exportPayload(project.tenderSpecJson, project.id),
        pendingSegments: project.tenderSpecJson.pendingSegments ?? [],
        templates: project.tenderSpecJson.uploadedTemplates ?? [],
        lastValidation: project.tenderSpecJson.lastValidation ?? undefined,
        sections: project.tenderSpecJson.sectionsSummary
          ? {
              totalLeaves: project.tenderSpecJson.sectionsSummary.totalLeaves,
              drafted: project.tenderSpecJson.sectionsSummary.drafted,
              failed: project.tenderSpecJson.sectionsSummary.failed,
              kept: project.tenderSpecJson.sectionsSummary.kept,
            }
          : undefined,
        counts: specCounts(project.tenderSpecJson),
        needsManualReview: project.tenderSpecJson.needsManualReview === true,
        errorCode: project.errorCode ?? undefined,
        errorMessage: project.errorMessage ?? undefined,
        progress: project.runProgress ?? undefined,
        updatedAt: project.updatedAt,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/extract', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.parsedObjectKey) {
        throw new TenderHttpError('请先完成步骤一，再提取条款。', 409, 'EXTRACT_NOT_READY');
      }
      const workflowRunId = createWorkflowRunId();
      const claimed = await runtime.projects.beginManualExtract(tenderId, workflowRunId);
      if (!claimed) {
        throw new TenderHttpError('当前状态不能提取条款。请等正在执行的步骤结束。', 409, 'EXTRACT_NOT_READY');
      }
      const stopAfterStep2 = readFlag(request.body?.stopAfterStep2) ?? true;
      runtime.startExtract({
        tenderId,
        workflowRunId,
        parsedObjectKey: project.parsedObjectKey,
        mode: 'manual',
        stopAfterStep2,
      });
      response.status(202).json({
        tenderId,
        workflowRunId,
        status: 'extracting_requirements',
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/deviation', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const workflowRunId = createWorkflowRunId();
      const claimed = await runtime.projects.beginManualDeviation(tenderId, workflowRunId);
      if (!claimed) {
        throw new TenderHttpError('当前状态不能重新生成偏离表。请先完成步骤二，或等正在执行的步骤结束。', 409, 'DEVIATION_NOT_READY');
      }
      const stopAfterStep3 = readFlag(request.body?.stopAfterStep3) ?? true;
      runtime.startDeviation({
        tenderId,
        workflowRunId,
        mode: 'manual',
        stopAfterStep3,
      });
      response.status(202).json({
        tenderId,
        workflowRunId,
        status: 'generating_deviation',
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/deviation/item', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.workflowRunId) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      if (project.parseStatus !== 'awaiting_deviation_review' || !project.tenderSpecJson.deviationMatrix) {
        throw new TenderHttpError('当前没有等待确认的偏离表。', 409, 'DEVIATION_NOT_WAITING');
      }
      const itemId = typeof request.body?.itemId === 'string' ? request.body.itemId.trim() : '';
      const complianceStatus = request.body?.complianceStatus;
      const allowed = ['compliant', 'positive_deviation', 'negative_deviation'] as const;
      if (!itemId || !allowed.includes(complianceStatus)) {
        throw new TenderHttpError('请选择这一条是无偏离、正偏离还是负偏离。', 400, 'DEVIATION_ITEM_INVALID');
      }
      const current = project.tenderSpecJson.deviationMatrix.items.find((item) => item.itemId === itemId);
      if (!current) {
        throw new TenderHttpError('偏离表里没有这一条。', 404, 'DEVIATION_ITEM_NOT_FOUND');
      }
      if (current.complianceStatus !== 'pending_decision') {
        throw new TenderHttpError('这一条已经选过了。', 409, 'DEVIATION_ITEM_DECIDED');
      }
      await runtime.resumeDeviation(
        {
          tenderId,
          workflowRunId: project.workflowRunId,
          mode: 'manual',
          stopAfterStep3: project.tenderSpecJson.continueAfterDeviation === false,
        },
        {
          decision: 'approved',
          reviewerId: 'chat',
          updatedItems: [{ itemId, complianceStatus }],
        },
      );
      const updated = await chainOutline(
        runtime,
        tenderId,
        project.workflowRunId,
        project.tenderSpecJson.continueAfterDeviation !== false,
      );
      response.json({
        tenderId,
        workflowRunId: project.workflowRunId,
        status: updated?.parseStatus ?? project.parseStatus,
        deviation: deviationPayload(updated?.tenderSpecJson.deviationMatrix),
        errorMessage: updated?.errorMessage ?? undefined,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/deviation/decision', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.workflowRunId) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      if (project.parseStatus !== 'awaiting_deviation_review') {
        throw new TenderHttpError('当前没有等待确认的偏离表。', 409, 'DEVIATION_NOT_WAITING');
      }
      const decision = request.body?.decision;
      if (decision !== 'approved' && decision !== 'rejected') {
        throw new TenderHttpError('请说明确认偏离表，或终止当前标书。', 400, 'DEVIATION_DECISION_INVALID');
      }
      const resume: DeviationResume = {
        decision,
        updatedItems: Array.isArray(request.body?.updatedItems) ? request.body.updatedItems : [],
        reviewerId: typeof request.body?.reviewerId === 'string' ? request.body.reviewerId : 'chat',
        comment: typeof request.body?.comment === 'string' ? request.body.comment : undefined,
      };
      const stopAfterStep3 = readFlag(request.body?.stopAfterStep3) ?? true;
      await runtime.resumeDeviation(
        {
          tenderId,
          workflowRunId: project.workflowRunId,
          mode: 'manual',
          stopAfterStep3,
        },
        resume,
      );
      const updated = await chainOutline(runtime, tenderId, project.workflowRunId, decision === 'approved' && !stopAfterStep3);
      response.json({
        tenderId,
        workflowRunId: project.workflowRunId,
        status: updated?.parseStatus ?? project.parseStatus,
        deviation: deviationPayload(updated?.tenderSpecJson.deviationMatrix),
        errorMessage: updated?.errorMessage ?? undefined,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/outline', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const workflowRunId = createWorkflowRunId();
      const claimed = await runtime.projects.beginManualOutline(
        tenderId,
        workflowRunId,
        readFlag(request.body?.continueAfter) === true,
      );
      if (!claimed) {
        throw new TenderHttpError('当前状态不能规划目录。请先确认偏离表，或等正在执行的步骤结束。', 409, 'OUTLINE_NOT_READY');
      }
      runtime.startOutline({ tenderId, workflowRunId, mode: 'manual' });
      response.status(202).json({
        tenderId,
        workflowRunId,
        status: 'planning_bid_structure',
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/outline/item', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.workflowRunId) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      if (project.parseStatus !== 'awaiting_outline_review') {
        throw new TenderHttpError('当前没有等待确认的目录。', 409, 'OUTLINE_NOT_WAITING');
      }
      const itemId = typeof request.body?.itemId === 'string' ? request.body.itemId.trim() : '';
      const action = request.body?.action;
      const allowed = [
        'keep',
        'drop',
        'place_technical',
        'place_commercial',
        'accept_gap',
        'accept_attachment',
        'reject_attachment',
        'lock',
      ] as const;
      if (!itemId || !allowed.includes(action)) {
        throw new TenderHttpError('请选择这一条目录该如何处理。', 400, 'OUTLINE_ITEM_INVALID');
      }
      const choice: OutlineChoice = { itemId, action };
      const result = await runtime.chooseOutline(
        { tenderId, workflowRunId: project.workflowRunId, mode: 'manual' },
        choice,
      );
      const updated = await runtime.projects.get(tenderId);
      let status: ParseStatus = result.status === 'skipped' ? updated?.parseStatus ?? project.parseStatus : result.status;
      if (status === 'outline_confirmed' && updated?.workflowRunId) {
        status = await continueFromLockedOutline(
          runtime,
          tenderId,
          updated.workflowRunId,
          updated.tenderSpecJson.continueAfterOutline === true,
        );
      }
      response.json({
        tenderId,
        workflowRunId: project.workflowRunId,
        status,
        outline: outlinePayload(updated?.tenderSpecJson ?? project.tenderSpecJson),
        errorMessage: result.errorMessage ?? updated?.errorMessage ?? undefined,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/outline/decision', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.workflowRunId) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      if (project.parseStatus !== 'awaiting_outline_review') {
        throw new TenderHttpError('当前没有等待确认的目录。', 409, 'OUTLINE_NOT_WAITING');
      }
      if (request.body?.decision !== 'rejected') {
        throw new TenderHttpError('请说明终止当前标书。', 400, 'OUTLINE_DECISION_INVALID');
      }
      const message = typeof request.body?.comment === 'string' && request.body.comment.trim() !== ''
        ? request.body.comment.trim()
        : '人工审阅后终止当前投标流程';
      const saved = await runtime.projects.abortOutline(tenderId, project.workflowRunId, message);
      if (!saved) {
        throw new TenderHttpError('当前没有等待确认的目录。', 409, 'OUTLINE_NOT_WAITING');
      }
      response.json({
        tenderId,
        workflowRunId: project.workflowRunId,
        status: 'aborted_by_user',
        errorMessage: message,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/sections', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      if (project.parseStatus === 'outline_confirmed' || project.parseStatus === 'awaiting_template_review') {
        const bound = await bindProjectTemplates(
          { tenderId, workflowRunId: project.workflowRunId ?? '' },
          { projects: runtime.projects, storage: runtime.storage },
        );
        if (bound.status !== 'templates_ready') {
          throw new TenderHttpError('母版尚未就绪。请先确认切片归属和文末顺序，再生成正文。', 409, 'TEMPLATES_NOT_READY');
        }
      }
      const workflowRunId = createWorkflowRunId();
      const claimed = await runtime.projects.beginManualSections(tenderId, workflowRunId);
      if (!claimed) {
        throw new TenderHttpError('当前状态不能生成正文。请先锁定目录，或等正在执行的步骤结束。', 409, 'SECTIONS_NOT_READY');
      }
      const continueAfter = readFlag(request.body?.continueAfter) === true;
      runtime.startSections({
        tenderId,
        workflowRunId,
        mode: 'manual',
        continueAfter,
        sectionQuery: typeof request.body?.sectionQuery === 'string' ? request.body.sectionQuery : undefined,
      });
      response.status(202).json({
        tenderId,
        workflowRunId,
        status: 'generating_sections',
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/attachments', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const workflowRunId = createWorkflowRunId();
      const claimed = await runtime.projects.beginManualAssemble(tenderId, workflowRunId);
      if (!claimed) {
        throw new TenderHttpError('当前状态不能组装证照。请先锁定目录，或等正在执行的步骤结束。', 409, 'ATTACHMENTS_NOT_READY');
      }
      runtime.startAssemble({
        tenderId,
        workflowRunId,
        mode: 'manual',
        forceRefresh: readFlag(request.body?.forceRefresh) ?? false,
        continueAfter: readFlag(request.body?.continueAfter) === true,
      });
      response.status(202).json({
        tenderId,
        workflowRunId,
        status: 'assembling_attachments',
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/export', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const exportMode = request.body?.mode === 'single_doc_refresh' || request.body?.mode === 'single_doc_check_only'
        ? request.body.mode
        : 'batch_export';
      const deliverableId = typeof request.body?.deliverableId === 'string' ? request.body.deliverableId : undefined;
      if (exportMode === 'batch_export') {
        const workflowRunId = createWorkflowRunId();
        const claimed = await runtime.projects.beginManualExport(tenderId, workflowRunId);
        if (!claimed) {
          throw new TenderHttpError('当前状态不能导出标书。请先完成正文，或等正在执行的步骤结束。', 409, 'EXPORT_NOT_READY');
        }
        runtime.startExport({ tenderId, workflowRunId, mode: 'manual', exportMode, deliverableId });
        response.status(202).json({ tenderId, workflowRunId, status: 'exporting_bid', updatedAt: new Date().toISOString() });
        return;
      }
      if (project.parseStatus !== 'completed') {
        throw new TenderHttpError('请先完成一次整批导出，再刷新单份应答书。', 409, 'EXPORT_NOT_READY');
      }
      if (!deliverableId || !(project.tenderSpecJson.deliverables ?? []).some((item) => item.deliverableId === deliverableId)) {
        throw new TenderHttpError('没有找到这一份应答书。', 404, 'DELIVERABLE_NOT_FOUND');
      }
      runtime.startExport({
        tenderId,
        workflowRunId: project.workflowRunId ?? '',
        mode: 'manual',
        exportMode,
        deliverableId,
      });
      response.status(202).json({
        tenderId,
        workflowRunId: project.workflowRunId,
        status: 'completed',
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/deliverables/:deliverableId/template', upload.single('file'), async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const deliverableId = String(request.params.deliverableId ?? '');
      const file = request.file;
      if (!file || !file.originalname.toLowerCase().endsWith('.docx')) {
        throw new TenderHttpError('请上传 .docx 母版。', 400, 'INVALID_FILE');
      }
      const project = await runtime.projects.get(tenderId);
      const current = project?.tenderSpecJson.deliverables?.find((item) => item.deliverableId === deliverableId);
      if (!project || !current) {
        throw new TenderHttpError('没有找到这一份应答书。', 404, 'DELIVERABLE_NOT_FOUND');
      }
      const version = (current.templateSpec?.templateVersion ?? 0) + 1;
      const objectKey = `tenders/${tenderId}/templates/${deliverableId}/custom_v${version}.docx`;
      await runtime.storage.putObject(
        objectKey,
        file.buffer,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      const JSZip = (await import('jszip')).default;
      const xml = await JSZip.loadAsync(file.buffer).then((zip) => zip.file('word/document.xml')?.async('string') ?? '');
      const bound = bindCustomUploadedTemplate(current, {
        templateVersion: version,
        sourceType: 'custom_uploaded',
        baseTemplateObjectKey: objectKey,
        bodyStartPdfPage: current.bodyStartPdfPage || 1,
        sectionBlockMap: current.templateSpec?.sectionBlockMap ?? {},
        requiredTables: current.templateSpec?.requiredTables ?? [],
        slots: slotsFromTemplateXml(xml),
        requiresFormatCompliance: false,
      });
      const deliverables = (project.tenderSpecJson.deliverables ?? []).map((item) => (
        item.deliverableId === deliverableId ? bound : item
      ));
      const saved = await runtime.projects.replaceDeliverables(tenderId, deliverables);
      if (!saved) {
        throw new TenderHttpError('母版已上传，但分册记录没有写上。', 500, 'TEMPLATE_SAVE_FAILED');
      }
      response.status(201).json({
        deliverableId,
        templateReady: bound.templateReady === true,
        objectKey,
        message: bound.lastError,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/deliverables/:deliverableId/slots/:slotKey/candidates', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const deliverableId = String(request.params.deliverableId ?? '');
      const slotKey = String(request.params.slotKey ?? '');
      const slot = await generateSlotCandidates(
        { tenderId, deliverableId, slotKey },
        { projects: runtime.projects, env: runtime.env, ragflow: runtime.ragflow },
      );
      response.json({ tenderId, deliverableId, slot });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/deliverables/:deliverableId/slots/:slotKey/selection', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const candidateId = typeof request.body?.candidateId === 'string' ? request.body.candidateId : '';
      if (candidateId.trim() === '') {
        throw new TenderHttpError('请选择一条候选。', 400, 'CANDIDATE_REQUIRED');
      }
      await selectSlotCandidate({
        tenderId,
        deliverableId: String(request.params.deliverableId ?? ''),
        slotKey: String(request.params.slotKey ?? ''),
        candidateId,
      }, runtime.projects);
      response.json({ tenderId, status: 'selected' });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.put('/:tenderId/deliverables/:deliverableId/slots/:slotKey/text', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const markdown = typeof request.body?.markdown === 'string' ? request.body.markdown : '';
      await saveSlotText({
        tenderId: String(request.params.tenderId ?? ''),
        deliverableId: String(request.params.deliverableId ?? ''),
        slotKey: String(request.params.slotKey ?? ''),
        markdown,
      }, runtime.projects);
      response.json({ tenderId: String(request.params.tenderId ?? ''), status: 'selected' });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/:tenderId/original', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.originalObjectKey) {
        throw new TenderHttpError('没有找到招标书原件。', 404, 'TENDER_NOT_FOUND');
      }
      const bytes = await runtime.storage.getObject(project.originalObjectKey);
      const filename = project.originalFilename || '招标书.docx';
      response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      response.send(bytes);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/:tenderId/deliverables/:deliverableId/template', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const deliverableId = String(request.params.deliverableId ?? '');
      const project = await runtime.projects.get(tenderId);
      const deliverable = project?.tenderSpecJson.deliverables?.find((item) => item.deliverableId === deliverableId);
      const objectKey = deliverable?.templateSpec?.baseTemplateObjectKey;
      if (!project || !objectKey) {
        throw new TenderHttpError('这份应答书还没有母版。', 404, 'TEMPLATE_NOT_FOUND');
      }
      let bytes = await runtime.storage.getObject(objectKey);
      const chosen = (deliverable.contentSlots ?? []).filter((slot) => (slot.selectedMarkdown ?? '').trim() !== '');
      if (chosen.length > 0 && deliverable.templateSpec) {
        const filled = await fillMasterDocx(
          bytes,
          deliverable.templateSpec,
          chosen.map((slot) => ({
            sectionId: slot.sectionId,
            nodeId: slot.sectionId,
            title: slot.title,
            markdown: slot.selectedMarkdown ?? '',
          })),
        );
        bytes = filled.docx;
      }
      const filename = `母版-${deliverable.tabTitle || deliverableId}.docx`;
      response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      response.send(bytes);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/segments/:segmentId', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const segmentId = String(request.params.segmentId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.workflowRunId) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const ignore = request.body?.ignore === true;
      const deliverableId = typeof request.body?.deliverableId === 'string' ? request.body.deliverableId : undefined;
      if (!ignore && !deliverableId) {
        throw new TenderHttpError('请指定这一片归到哪一册，或标成忽略。', 400, 'SEGMENT_TARGET_REQUIRED');
      }
      const result = await classifySegment(
        { tenderId, workflowRunId: project.workflowRunId, segmentId, deliverableId, ignore },
        { projects: runtime.projects, storage: runtime.storage },
      );
      if (result.status === 'skipped') {
        throw new TenderHttpError('没有找到这一片格式切片。', 404, 'SEGMENT_NOT_FOUND');
      }
      response.json({ tenderId, status: result.status });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/deliverables/:deliverableId/tail', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const deliverableId = String(request.params.deliverableId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project?.workflowRunId) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const result = await confirmTailOrder(
        { tenderId, workflowRunId: project.workflowRunId, deliverableId },
        { projects: runtime.projects, storage: runtime.storage },
      );
      if (result.status === 'skipped') {
        throw new TenderHttpError('没有找到这一册，或当前不能确认文末顺序。', 409, 'TAIL_NOT_READY');
      }
      response.json({ tenderId, deliverableId, status: result.status });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/:tenderId/segments/:segmentId/docx', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const segmentId = String(request.params.segmentId ?? '');
      const project = await runtime.projects.get(tenderId);
      const segment = project?.tenderSpecJson.pendingSegments?.find((item) => item.id === segmentId);
      const objectKey = segment?.objectKey;
      if (!project || !objectKey || !objectKey.startsWith(`sources/${tenderId}/extracted_templates/`)) {
        throw new TenderHttpError('没有找到这一片格式切片。', 404, 'SEGMENT_NOT_FOUND');
      }
      const bytes = await runtime.storage.getObject(objectKey);
      response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${segment.volumeTitle || segmentId}.docx`)}`);
      response.send(bytes);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/:tenderId/deliverables/:deliverableId/docx', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const deliverableId = String(request.params.deliverableId ?? '');
      const project = await runtime.projects.get(tenderId);
      const deliverable = project?.tenderSpecJson.deliverables?.find((item) => item.deliverableId === deliverableId);
      if (!project || !deliverable?.docxObjectKey) {
        throw new TenderHttpError('这份应答书还没有导出文件。', 404, 'DELIVERABLE_NOT_FOUND');
      }
      const bytes = await runtime.storage.getObject(deliverable.docxObjectKey);
      const filename = `${deliverable.tabTitle || deliverableId}.docx`;
      response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      response.send(bytes);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/attachments/:refId', upload.single('file'), async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const refId = String(request.params.refId ?? '');
      const file = request.file;
      if (!file) {
        throw new TenderHttpError('请上传 png、jpg 或 webp 图片。', 400, 'MISSING_FILE');
      }
      const result = await acceptUploadedAttachment(
        { tenderId, refId, bytes: file.buffer },
        { env: runtime.env, projects: runtime.projects, storage: runtime.storage },
      );
      if (result.status === 'skipped') {
        throw new TenderHttpError(result.errorMessage ?? '这张证照没有保存。', 409, 'ATTACHMENT_NOT_SAVED');
      }
      response.json({
        tenderId,
        workflowRunId: result.workflowRunId,
        status: result.status,
        attachments: result.summary
          ? {
              totalCount: result.summary.totalCount,
              readyCount: result.summary.readyCount,
              missingCount: result.summary.missingCount,
              needsCheckCount: result.summary.needsCheckCount,
              failedCount: result.summary.failedCount,
              missingTitles: result.summary.items.filter((item) => item.status === 'missing').map((item) => item.title),
            }
          : undefined,
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  /** 人工修正、勾选启用/忽略、删除或新增招标基础信息与要求/评分/表格清单。 */
  router.put('/:tenderId/spec', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const prev = project.tenderSpecJson;
      const body = (request.body ?? {}) as Record<string, unknown>;

      const metaInput = (body.projectMeta && typeof body.projectMeta === 'object'
        ? body.projectMeta
        : {}) as Record<string, unknown>;
      const projectMeta: TenderSpecJson['projectMeta'] = {
        projectName: typeof metaInput.projectName === 'string'
          ? (metaInput.projectName.trim() || null)
          : prev.projectMeta.projectName,
        tenderNo: typeof metaInput.tenderNo === 'string'
          ? (metaInput.tenderNo.trim() || null)
          : prev.projectMeta.tenderNo,
        bidDeadline: typeof metaInput.bidDeadline === 'string'
          ? (metaInput.bidDeadline.trim() || null)
          : prev.projectMeta.bidDeadline,
        volumeHints: prev.projectMeta.volumeHints,
      };

      const prevRules = new Map(prev.disqualificationRules.map((item) => [item.ruleId, item]));
      const disqualificationRules: DisqualificationRule[] = Array.isArray(body.rules)
        ? body.rules.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') {
              return [];
            }
            const row = entry as Record<string, unknown>;
            const summary = typeof row.summary === 'string' ? row.summary.trim() : '';
            if (summary === '') {
              return [];
            }
            const id = typeof row.id === 'string' && row.id.trim() !== ''
              ? row.id.trim()
              : `RULE-MAN-${randomUUID().slice(0, 6)}`;
            const old = prevRules.get(id);
            const severity = row.severity === 'blocking' || row.severity === 'high' || row.severity === 'medium'
              ? row.severity
              : (old?.severity ?? 'blocking');
            return [{
              ruleId: id,
              summary,
              severity,
              sectionId: old?.sectionId ?? 'manual',
              sectionTitle: typeof row.sectionTitle === 'string' ? row.sectionTitle.trim() : (old?.sectionTitle ?? '人工补充'),
              sourceQuote: typeof row.sourceQuote === 'string' ? row.sourceQuote.trim() : (old?.sourceQuote ?? ''),
              matchStatus: old?.matchStatus ?? 'unverified',
              ragflowRefs: old?.ragflowRefs ?? [],
              enabled: row.enabled !== false,
            }];
          })
        : prev.disqualificationRules;

      const prevScoring = new Map(prev.scoringMatrix.items.map((item) => [item.itemId, item]));
      const scoringItems: ScoringItem[] = Array.isArray(body.scoring)
        ? body.scoring.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') {
              return [];
            }
            const row = entry as Record<string, unknown>;
            const summary = typeof row.summary === 'string' ? row.summary.trim() : '';
            if (summary === '') {
              return [];
            }
            const id = typeof row.id === 'string' && row.id.trim() !== ''
              ? row.id.trim()
              : `SCORE-MAN-${randomUUID().slice(0, 6)}`;
            const old = prevScoring.get(id);
            const dimension = row.dimension === 'commercial' || row.dimension === 'technical' || row.dimension === 'price' || row.dimension === 'other'
              ? row.dimension
              : (old?.dimension ?? 'technical');
            const rawScore = row.maxScore;
            const maxScore = typeof rawScore === 'number' && Number.isFinite(rawScore)
              ? rawScore
              : rawScore === null || rawScore === ''
                ? null
                : (old?.maxScore ?? null);
            return [{
              itemId: id,
              item: summary,
              dimension,
              maxScore,
              criteria: typeof row.criteria === 'string' ? row.criteria.trim() : (old?.criteria ?? ''),
              sectionId: old?.sectionId ?? 'manual',
              sectionTitle: typeof row.sectionTitle === 'string' ? row.sectionTitle.trim() : (old?.sectionTitle ?? '人工补充'),
              sourceQuote: typeof row.sourceQuote === 'string' ? row.sourceQuote.trim() : (old?.sourceQuote ?? ''),
              matchStatus: old?.matchStatus ?? 'unverified',
              ragflowRefs: old?.ragflowRefs ?? [],
              enabled: row.enabled !== false,
            }];
          })
        : prev.scoringMatrix.items;

      const prevReqs = new Map(prev.requirements.map((item) => [item.requirementId, item]));
      const requirements: RequirementItem[] = Array.isArray(body.requirements)
        ? body.requirements.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') {
              return [];
            }
            const row = entry as Record<string, unknown>;
            const summary = typeof row.summary === 'string' ? row.summary.trim() : '';
            if (summary === '') {
              return [];
            }
            const id = typeof row.id === 'string' && row.id.trim() !== ''
              ? row.id.trim()
              : `REQ-MAN-${randomUUID().slice(0, 6)}`;
            const old = prevReqs.get(id);
            const category = row.category === 'technical' || row.category === 'commercial' || row.category === 'service' || row.category === 'personnel'
              ? row.category
              : (old?.category ?? 'technical');
            return [{
              requirementId: id,
              summary,
              category,
              sectionId: old?.sectionId ?? 'manual',
              sectionTitle: typeof row.sectionTitle === 'string' ? row.sectionTitle.trim() : (old?.sectionTitle ?? '人工补充'),
              sourceQuote: typeof row.sourceQuote === 'string' ? row.sourceQuote.trim() : (old?.sourceQuote ?? ''),
              matchStatus: old?.matchStatus ?? 'unverified',
              ragflowRefs: old?.ragflowRefs ?? [],
              enabled: row.enabled !== false,
            }];
          })
        : prev.requirements;

      const prevTables = new Map((prev.formatSpec.requiredTables ?? []).map((item) => [item.tableId, item]));
      const allowedTableTypes = new Set<RequiredTable['tableType']>([
        'deviation_tech',
        'deviation_commercial',
        'scoring_index',
        'qualification_list',
        'personnel_list',
        'equipment_list',
        'other',
      ]);
      const requiredTables: RequiredTable[] = Array.isArray(body.requiredTables)
        ? body.requiredTables.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') {
              return [];
            }
            const row = entry as Record<string, unknown>;
            const tableTitle = typeof row.tableTitle === 'string' ? row.tableTitle.trim() : '';
            if (tableTitle === '') {
              return [];
            }
            const id = typeof row.tableId === 'string' && row.tableId.trim() !== ''
              ? row.tableId.trim()
              : `TBL-MAN-${randomUUID().slice(0, 6)}`;
            const old = prevTables.get(id);
            const tableType = typeof row.tableType === 'string' && allowedTableTypes.has(row.tableType as RequiredTable['tableType'])
              ? (row.tableType as RequiredTable['tableType'])
              : (old?.tableType ?? 'other');
            const columns = Array.isArray(row.columns)
              ? row.columns.map((c) => (typeof c === 'string' ? c.trim() : '')).filter(Boolean)
              : (old?.columns ?? []);
            const rowSourceStrategy: RequiredTable['rowSourceStrategy'] = old?.rowSourceStrategy
              ?? (tableType === 'scoring_index'
                ? 'from_scoring_matrix'
                : tableType === 'deviation_tech' || tableType === 'deviation_commercial'
                  ? 'from_deviation_matrix'
                  : 'from_ragflow_retrieval');
            return [{
              tableId: id,
              tableTitle,
              tableType,
              sourceEvidence: typeof row.sourceEvidence === 'string' ? row.sourceEvidence.trim() : (old?.sourceEvidence ?? ''),
              isMandatory: row.isMandatory !== false,
              targetScopeHint: old?.targetScopeHint ?? tableTitle,
              columns,
              rowSourceStrategy,
              confirmed: old?.confirmed ?? true,
              enabled: row.enabled !== false,
            }];
          })
        : (prev.formatSpec.requiredTables ?? []);

      const nextFormatSpec: TenderSpecJson['formatSpec'] = {
        ...prev.formatSpec,
        requiredTables,
      };
      const nextSpec: TenderSpecJson = {
        ...prev,
        projectMeta,
        disqualificationRules,
        scoringMatrix: { items: scoringItems },
        requirements,
        formatSpec: nextFormatSpec,
      };
      await runtime.projects.updateTenderSpec(tenderId, {
        projectMeta,
        disqualificationRules,
        scoringMatrix: { items: scoringItems },
        requirements,
        formatSpec: nextFormatSpec,
      });
      response.json({
        tenderId,
        tenderSummary: summaryFromSpec(nextSpec),
        clauses: clausePayload(nextSpec),
        counts: specCounts(nextSpec),
      });
    } catch (error) {
      sendError(response, error);
    }
  });

  /** 上传用户自有应答模板（.docx），不再自动生成或切分母版。 */
  router.post('/:tenderId/templates', upload.single('file'), async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const file = request.file;
      if (!file) {
        throw new TenderHttpError('请上传 .docx 模板文件。', 400, 'MISSING_FILE');
      }
      const checked = checkTenderFile(file.originalname, file.buffer, runtime.env.uploadMaxMb);
      const templateId = `tpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const objectKey = `tenders/${tenderId}/templates/uploaded/${templateId}/${checked.safeName}`;
      await runtime.storage.putObject(objectKey, file.buffer, checked.contentType);
      const now = new Date().toISOString();
      const customName = typeof request.body?.name === 'string' && request.body.name.trim() !== ''
        ? request.body.name.trim()
        : checked.safeName.replace(/\.docx$/i, '');
      const record = {
        templateId,
        name: customName,
        filename: checked.safeName,
        objectKey,
        size: file.buffer.length,
        uploadedAt: now,
        updatedAt: now,
      };
      const next = [...(project.tenderSpecJson.uploadedTemplates ?? []), record];
      await runtime.projects.saveUploadedTemplates(tenderId, next);
      response.status(201).json({ tenderId, template: record, templates: next });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.get('/:tenderId/templates/:templateId/docx', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const templateId = String(request.params.templateId ?? '');
      const project = await runtime.projects.get(tenderId);
      const template = project?.tenderSpecJson.uploadedTemplates?.find((item) => item.templateId === templateId);
      if (!project || !template) {
        throw new TenderHttpError('没有找到这份模板。', 404, 'TEMPLATE_NOT_FOUND');
      }
      const bytes = await runtime.storage.getObject(template.objectKey);
      response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(template.filename)}`);
      response.send(bytes);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.put('/:tenderId/templates/:templateId/docx', upload.single('file'), async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const templateId = String(request.params.templateId ?? '');
      const project = await runtime.projects.get(tenderId);
      const existing = project?.tenderSpecJson.uploadedTemplates ?? [];
      const target = existing.find((item) => item.templateId === templateId);
      if (!project || !target) {
        throw new TenderHttpError('没有找到这份模板。', 404, 'TEMPLATE_NOT_FOUND');
      }
      const file = request.file;
      if (!file) {
        throw new TenderHttpError('缺少要保存的 .docx 文件。', 400, 'MISSING_FILE');
      }
      const checked = checkTenderFile(target.filename, file.buffer, runtime.env.uploadMaxMb);
      await runtime.storage.putObject(target.objectKey, file.buffer, checked.contentType);
      const now = new Date().toISOString();
      const updated = existing.map((item) =>
        item.templateId === templateId
          ? { ...item, size: file.buffer.length, updatedAt: now }
          : item,
      );
      await runtime.projects.saveUploadedTemplates(tenderId, updated);
      response.json({ tenderId, templateId, updatedAt: now, size: file.buffer.length });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.delete('/:tenderId/templates/:templateId', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const templateId = String(request.params.templateId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const next = (project.tenderSpecJson.uploadedTemplates ?? []).filter((item) => item.templateId !== templateId);
      await runtime.projects.saveUploadedTemplates(tenderId, next);
      response.json({ tenderId, templates: next });
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/knowledge/search', async (request, response) => {
    try {
      const runtime = getTenderRuntime();
      const query = typeof request.body?.query === 'string' ? request.body.query : '';
      const datasetIds = Array.isArray(request.body?.datasetIds)
        ? request.body.datasetIds.filter((item: unknown): item is string => typeof item === 'string' && item.trim() !== '')
        : undefined;
      const topK = typeof request.body?.topK === 'number' ? request.body.topK : undefined;
      const result = await searchKnowledgeBase(
        { query, datasetIds, topK },
        { env: runtime.env, ragflow: runtime.ragflow },
      );
      response.json(result);
    } catch (error) {
      sendError(response, error);
    }
  });

  router.post('/:tenderId/assist/draft', async (request, response) => {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableEnded) {
        controller.abort();
      }
    });
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      const instruction = typeof request.body?.instruction === 'string' ? request.body.instruction : '';
      const selectedText = typeof request.body?.selectedText === 'string' ? request.body.selectedText : undefined;
      const clauseText = typeof request.body?.clauseText === 'string' ? request.body.clauseText : undefined;
      if (!instruction.trim() && !(clauseText?.trim()) && !(selectedText?.trim())) {
        throw new TenderHttpError('请提供写作要求或选择一条招标要求。', 400, 'ASSIST_PROMPT_EMPTY');
      }
      const result = await generateAssistDraft(
        {
          instruction,
          selectedText,
          clauseText,
          useKnowledge: request.body?.useKnowledge !== false,
          spec: project?.tenderSpecJson,
          signal: controller.signal,
        },
        { env: runtime.env, ragflow: runtime.ragflow },
      );
      if (controller.signal.aborted || response.writableEnded) {
        return;
      }
      response.json(result);
    } catch (error) {
      if (controller.signal.aborted || response.writableEnded) {
        return;
      }
      sendError(response, error);
    }
  });

  /** 三维文档校验：对当前编辑器导出的实时 .docx 执行文字、评分点、表格项及评分索引表真实页码校验。 */
  router.post('/:tenderId/validate', upload.single('file'), async (request, response) => {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableEnded) {
        controller.abort();
      }
    });
    const wantStream =
      request.body?.stream === 'true'
      || request.body?.stream === true
      || String(request.headers.accept ?? '').includes('application/x-ndjson');
    let streamStarted = false;
    const writeEvent = (payload: Record<string, unknown>) => {
      if (!streamStarted || controller.signal.aborted || response.writableEnded) {
        return;
      }
      response.write(`${JSON.stringify(payload)}\n`);
    };
    try {
      const runtime = getTenderRuntime();
      const tenderId = String(request.params.tenderId ?? '');
      const project = await runtime.projects.get(tenderId);
      if (!project) {
        throw new TenderHttpError('招标项目不存在。', 404, 'TENDER_NOT_FOUND');
      }
      const useAi = request.body?.useAi === 'true' || request.body?.useAi === true;
      const checkPages = request.body?.checkPages === 'true' || request.body?.checkPages === true;
      let docxBytes: Buffer;
      let filename: string;
      if (request.file) {
        const checked = checkTenderFile(request.file.originalname || '应答书.docx', request.file.buffer, runtime.env.uploadMaxMb);
        docxBytes = request.file.buffer;
        filename = checked.safeName;
      } else {
        const templateId = typeof request.body?.templateId === 'string' ? request.body.templateId.trim() : '';
        const tpl = templateId
          ? project.tenderSpecJson.uploadedTemplates?.find((item) => item.templateId === templateId)
          : project.tenderSpecJson.uploadedTemplates?.[0];
        if (!tpl) {
          throw new TenderHttpError('请先上传应答模板，或在编辑器打开文档后再执行校验。', 400, 'MISSING_FILE');
        }
        docxBytes = await runtime.storage.getObject(tpl.objectKey);
        filename = tpl.filename;
      }

      if (wantStream) {
        response.status(200);
        response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        response.setHeader('Cache-Control', 'no-cache, no-transform');
        response.setHeader('X-Accel-Buffering', 'no');
        response.flushHeaders();
        streamStarted = true;
      }

      const report = await validateResponseDocx({
        docxBytes,
        filename,
        spec: project.tenderSpecJson,
        useAi,
        checkPages,
        env: runtime.env,
        signal: controller.signal,
        onProgress: wantStream
          ? (event) => {
              writeEvent({ type: 'progress', ...event });
            }
          : undefined,
      });
      if (controller.signal.aborted || response.writableEnded) {
        return;
      }
      await runtime.projects.saveLastValidation(tenderId, report).catch(() => undefined);
      if (streamStarted) {
        writeEvent({ type: 'progress', percent: 100, stage: '校验完成', detail: '已生成最新校验报告' });
        writeEvent({ type: 'result', report });
        response.end();
      } else {
        response.json(report);
      }
    } catch (error) {
      if (controller.signal.aborted || response.writableEnded) {
        return;
      }
      if (streamStarted) {
        const message = error instanceof Error ? error.message : '文档校验失败。';
        writeEvent({ type: 'error', message });
        response.end();
        return;
      }
      sendError(response, error);
    }
  });

  const onError: ErrorRequestHandler = (error, _request, response, _next) => {
    sendError(response, error);
  };
  router.use(onError);

  return router;
}
