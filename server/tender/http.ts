/**
 * 文件：http.ts
 * 职责：新方案的上传、重新解析和解析进度查询。
 * 旧的 /api/documents 仍由 server/http.ts 提供，本路由挂在 /api/tenders。
 */
import type { DeviationReviewLine } from '../../shared/deviation-review-text';
import { Router, type ErrorRequestHandler } from 'express';
import multer from 'multer';
import { createWorkflowRunId } from './ids';
import { summaryFromSpec } from './summary';
import type { DeviationResume } from './deviation-review-step';
import { collectOutlineIssues, type OutlineChoice } from './outline-step';
import { acceptUploadedAttachment } from './assemble-attachments-step';
import type { TenderRuntime } from './runtime';
import { bindCustomUploadedTemplate, slotsFromTemplateXml } from './deliverable-template';
import { acceptTenderUpload } from './upload-service';
import { getTenderRuntime } from './runtime';
import { TenderHttpError, type DeviationMatrix } from './types';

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
  | (DeviationMatrix['summary'] & { reviewItems: DeviationReviewLine[] })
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
  return { ...matrix.summary, reviewItems };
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

function exportPayload(spec: Parameters<typeof collectOutlineIssues>[0]) {
  const deliverables = spec.deliverables ?? [];
  if (deliverables.length === 0 && !spec.exportBatch) {
    return undefined;
  }
  return {
    activeDeliverableId: spec.activeDeliverableId ?? null,
    batchId: spec.exportBatch?.batchId ?? null,
    manifestObjectKey: spec.exportBatch?.manifestObjectKey ?? null,
    bundleZipObjectKey: spec.exportBatch?.bundleZipObjectKey ?? null,
    deliverableCount: deliverables.length,
    passedCount: deliverables.filter((item) => item.tabStatus === 'passed').length,
    warningCount: deliverables.filter((item) => item.tabStatus === 'warning').length,
    failedCount: deliverables.filter((item) => item.tabStatus === 'failed').length,
    deliverables: deliverables.map((item) => ({
      deliverableId: item.deliverableId,
      tabTitle: item.tabTitle,
      packageCode: item.packageCode,
      volumeType: item.volumeType,
      docVersion: item.docVersion,
      tabStatus: item.tabStatus,
      docxObjectKey: item.docxObjectKey,
      warningCount: item.checkReport?.warningCount ?? 0,
      errorCount: item.checkReport?.errorCount ?? 0,
    })),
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
  };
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
        outline: outlinePayload(project.tenderSpecJson),
        attachments: attachmentPayload(project.tenderSpecJson),
        export: exportPayload(project.tenderSpecJson),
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
      let status = result.status === 'skipped' ? updated?.parseStatus ?? project.parseStatus : result.status;
      if (status === 'outline_confirmed' && updated?.tenderSpecJson.continueAfterOutline === true && updated.workflowRunId) {
        const claimed = await runtime.projects.beginChainedSections(tenderId, updated.workflowRunId);
        if (claimed) {
          runtime.startSections({
            tenderId,
            workflowRunId: updated.workflowRunId,
            mode: 'chained',
            continueAfter: true,
          });
          status = 'generating_sections';
        }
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

  const onError: ErrorRequestHandler = (error, _request, response, _next) => {
    sendError(response, error);
  };
  router.use(onError);

  return router;
}
