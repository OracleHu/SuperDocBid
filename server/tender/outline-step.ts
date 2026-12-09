/**
 * 文件：outline-step.ts
 * 职责：Step 4。根据已确认偏离表和步骤二规格规划投标目录，并把不确定项逐条交给人工。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import {
  databaseFailureNotice,
  isDatabaseError,
  modelFailureNotice,
  ragflowFailureNotice,
  type FailureNotice,
} from '../../shared/failure-notices';
import { clipModelError, parseModelJson, sanitizeModelText } from '../../shared/model-messages';
import { initDeliverableTemplates } from './deliverable-template';
import type { TenderEnv } from './env';
import { isTableFragment } from './extract-requirements-step';
import type { ProjectStore } from './db';
import type { DiscoveredDataset, RagflowClient } from './ragflow';
import type { ObjectStorage } from './storage';
import type {
  OutlineAttachmentRef,
  OutlineNode,
  OutlineReviewItem,
  RunProgress,
  TenderSpecJson,
} from './types';

const SYSTEM_PROMPT = `你是投标文件目录规划专家。只返回一个 JSON 对象，不要解释。
结构是 {"structureMode":"hybrid","volumes":[{"title":"分册名称","sections":[{"title":"章节名称","requirementIds":[],"scoringIds":[]}]}]}。
structureMode 只能是 strict_from_tender、ai_planned、hybrid。
每个分册至少一个章节，title 必须是简短中文标题。
只能使用输入里给出的 requirementId 和 scoringId，不要编造编号。`;

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
  return items.length > 0 ? items : undefined;
}

function textField(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return '';
}

function listed(record: Record<string, unknown>, keys: string[]): unknown[] {
  const lists = keys
    .map((key) => record[key])
    .filter((value): value is unknown[] => Array.isArray(value));
  return lists.find((list) => list.length > 0) ?? lists[0] ?? [];
}

/** 模型常把分册写成 directory、把章节写成 children。收成 volumes/sections 再校验。 */
function coerceOutlinePayload(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const volumes = listed(record, ['volumes', 'directory', 'outline', 'chapters']);
  return {
    structureMode: record.structureMode,
    volumes: volumes.map((volume) => {
      if (typeof volume === 'string') {
        return { title: volume, sections: [] };
      }
      if (!volume || typeof volume !== 'object' || Array.isArray(volume)) {
        return { title: '', sections: [] };
      }
      const item = volume as Record<string, unknown>;
      const sections = listed(item, ['sections', 'children', 'chapters']);
      return {
        title: textField(item, ['title', 'name', 'volumeName', 'heading']),
        sections: sections.map((section) => {
          if (typeof section === 'string') {
            return { title: section };
          }
          if (!section || typeof section !== 'object' || Array.isArray(section)) {
            return { title: '' };
          }
          const child = section as Record<string, unknown>;
          return {
            title: textField(child, ['title', 'name', 'heading', 'chapter']),
            requirementIds: stringList(child.requirementIds),
            scoringIds: stringList(child.scoringIds),
          };
        }),
      };
    }),
  };
}

const ModelSchema = z.preprocess(
  coerceOutlinePayload,
  z.object({
    structureMode: z.enum(['strict_from_tender', 'ai_planned', 'hybrid']).optional(),
    volumes: z
      .array(
        z.object({
          title: z.string(),
          sections: z
            .array(
              z.object({
                title: z.string(),
                requirementIds: z.array(z.string()).optional(),
                scoringIds: z.array(z.string()).optional(),
              }),
            )
            .optional(),
        }),
      )
      .optional(),
  }),
);

export interface OutlineStepInput {
  tenderId: string;
  workflowRunId: string;
  mode: 'chained' | 'manual';
}

export interface OutlineStepOutput {
  tenderId: string;
  workflowRunId: string;
  status: 'awaiting_outline_review' | 'outline_confirmed' | 'outline_failed' | 'skipped';
  errorMessage?: string;
  reviewItems?: OutlineReviewItem[];
}

export interface OutlineChoice {
  itemId: string;
  action:
    | 'keep'
    | 'drop'
    | 'place_technical'
    | 'place_commercial'
    | 'accept_gap'
    | 'accept_attachment'
    | 'reject_attachment'
    | 'lock';
}

export interface OutlineStepDeps {
  env: TenderEnv;
  projects: Pick<
    ProjectStore,
    | 'get'
    | 'markProgress'
    | 'beginChainedOutline'
    | 'markOutlineAwaiting'
    | 'saveAwaitingOutline'
    | 'confirmOutline'
    | 'abortOutline'
    | 'markOutlineFailed'
  >;
  storage: Pick<ObjectStorage, 'putObject'>;
  ragflow: Pick<RagflowClient, 'listDatasets' | 'retrieve'>;
  completeOutline?: (prompt: string) => Promise<string>;
}

export function step4DraftObjectKey(tenderId: string): string {
  return `tenders/${tenderId}/parsed/step4_outline_draft.json`;
}

export function collectOutlineIssues(spec: TenderSpecJson): OutlineReviewItem[] {
  const outline = spec.bidOutline ?? [];
  const issues: OutlineReviewItem[] = [];
  walk(outline, (node) => {
    if (node.constraintWarning) {
      issues.push({
        itemId: node.nodeId,
        kind: 'constraint',
        title: node.title,
        detail: node.constraintWarning,
        suggestion: node.lockedTitle ? '标题来自招标文件，建议保留。' : '可以保留这一章，或从目录里去掉。',
      });
    }
  });
  const placedRequirements = new Set<string>();
  const placedScoring = new Set<string>();
  const placedDeviations = new Set<string>();
  walk(outline, (node) => {
    node.mappedRequirementIds.forEach((id) => placedRequirements.add(id));
    node.mappedScoringIds.forEach((id) => placedScoring.add(id));
    node.mappedDeviationIds.forEach((id) => placedDeviations.add(id));
  });
  for (const requirement of spec.requirements) {
    if (isTableFragment(requirement.summary)) {
      continue;
    }
    if (!placedRequirements.has(requirement.requirementId)) {
      issues.push({
        itemId: requirement.requirementId,
        kind: 'unmapped',
        title: requirement.summary,
        detail: '这条需求还没有放进任何章节。',
        suggestion: '可以补进技术方案或商务文件，也可以确认这一条暂不单列。',
      });
    }
  }
  for (const item of spec.scoringMatrix.items) {
    if (isTableFragment(item.item)) {
      continue;
    }
    if ((item.maxScore ?? 0) >= 10 && !placedScoring.has(item.itemId)) {
      issues.push({
        itemId: item.itemId,
        kind: 'unmapped',
        title: item.item,
        detail: '这个高分评分项还没有对应章节。',
        suggestion: '建议补进技术方案，避免高分项没有落点。',
      });
    }
  }
  for (const item of spec.deviationMatrix?.items ?? []) {
    if (isTableFragment(item.requirementSummary)) {
      continue;
    }
    if (item.complianceStatus === 'negative_deviation' && !placedDeviations.has(item.itemId)) {
      issues.push({
        itemId: item.itemId,
        kind: 'unmapped',
        title: item.requirementSummary,
        detail: '这条负偏离还没有写进目录提示。',
        suggestion: '建议放到对应响应章节，并保留偏离说明。',
      });
    }
  }
  for (const ref of spec.attachmentRefs ?? []) {
    if (ref.needsManualCheck) {
      issues.push({
        itemId: ref.chunkId || ref.label,
        kind: 'attachment',
        title: ref.label,
        detail: '知识库命中了证照或业绩材料，需要确认能不能用在本标。',
        suggestion: '确认采用，或从附件索引里去掉。',
      });
    }
  }
  return issues;
}

export async function bidOutlineStep(input: OutlineStepInput, deps: OutlineStepDeps): Promise<OutlineStepOutput> {
  try {
    const project = await deps.projects.get(input.tenderId);
    if (!project?.tenderSpecJson.deviationMatrix) {
      return skipped(input);
    }
    if (input.mode === 'chained') {
      const claimed = await deps.projects.beginChainedOutline(input.tenderId, input.workflowRunId);
      if (!claimed && project.parseStatus !== 'planning_bid_structure') {
        return skipped(input);
      }
    } else if (project.workflowRunId !== input.workflowRunId || project.parseStatus !== 'planning_bid_structure') {
      return skipped(input);
    }
    await report(deps, input.tenderId, { step: 4, action: '识别投标文件结构', ai: false, thinking: null });
    const spec = project.tenderSpecJson;
    const model = await requestModelOutline(spec, deps);
    if (model.notice) {
      await deps.projects.markOutlineFailed(
        input.tenderId,
        input.workflowRunId,
        model.notice.code,
        model.notice.message,
      ).catch(() => undefined);
      return {
        tenderId: input.tenderId,
        workflowRunId: input.workflowRunId,
        status: 'outline_failed',
        errorMessage: model.notice.message,
      };
    }
    const heuristic = buildHeuristicOutline(spec, deps.env.step4.maxOutlineDepth);
    const outline = model.outline ?? heuristic.outline;
    const structureMode = model.mode ?? heuristic.mode;
    const attachments = await collectAttachments(deps, input.tenderId, outline);
    const merged = attachToCommercial(outline, attachments.filter((item) => !item.needsManualCheck));
    const objectKey = step4DraftObjectKey(input.tenderId);
    await report(deps, input.tenderId, { step: 4, action: '保存目录草案', ai: false, thinking: null });
    await deps.storage.putObject(
      objectKey,
      Buffer.from(JSON.stringify({ structureMode, bidOutline: merged, attachmentRefs: attachments }, null, 2), 'utf8'),
      'application/json; charset=utf-8',
    );
    const reviewItems = collectOutlineIssues({
      ...spec,
      structureMode,
      bidOutline: merged,
      attachmentRefs: attachments,
    });
    const saved = await deps.projects.markOutlineAwaiting({
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      structureMode,
      bidOutline: merged,
      attachmentRefs: attachments,
      step4DraftObjectKey: objectKey,
      outlineNeedsLock: reviewItems.length === 0,
      errorCode: null,
      errorMessage: null,
    });
    if (!saved) {
      return skipped(input);
    }
    await report(deps, input.tenderId, { step: 4, action: '等待确认目录', ai: false, thinking: null });
    return {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      status: 'awaiting_outline_review',
      reviewItems,
    };
  } catch (error) {
    const notice = isDatabaseError(error) ? databaseFailureNotice(error) : null;
    const message = notice?.message ?? (error instanceof Error && error.message ? error.message : '目录规划失败。');
    await deps.projects.markOutlineFailed(input.tenderId, input.workflowRunId, notice?.code ?? 'OUTLINE_FAILED', message).catch(() => undefined);
    return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'outline_failed', errorMessage: message };
  }
}

export async function applyOutlineChoice(
  input: OutlineStepInput,
  deps: OutlineStepDeps,
  choice: OutlineChoice,
): Promise<OutlineStepOutput> {
  const project = await deps.projects.get(input.tenderId);
  if (!project || project.parseStatus !== 'awaiting_outline_review' || !project.tenderSpecJson.bidOutline) {
    return skipped(input);
  }
  const spec = project.tenderSpecJson;
  let outline = spec.bidOutline ?? [];
  let attachments = spec.attachmentRefs ?? [];
  if (choice.action === 'keep') {
    outline = mapNodes(outline, (node) => node.nodeId === choice.itemId ? { ...node, constraintWarning: undefined } : node);
  } else if (choice.action === 'drop') {
    outline = dropNode(outline, choice.itemId);
  } else if (choice.action === 'place_technical' || choice.action === 'place_commercial') {
    outline = placeGap(outline, spec, choice.itemId, choice.action === 'place_technical');
  } else if (choice.action === 'lock') {
    const pending = collectOutlineIssues({ ...spec, bidOutline: outline, attachmentRefs: attachments });
    if (pending.length > 0) {
      return {
        tenderId: input.tenderId,
        workflowRunId: input.workflowRunId,
        status: 'awaiting_outline_review',
        reviewItems: pending,
      };
    }
  } else if (choice.action === 'accept_gap') {
    outline = noteAcceptedGap(outline, spec, choice.itemId);
  } else if (choice.action === 'accept_attachment') {
    attachments = attachments.map((item) => (item.chunkId === choice.itemId || item.label === choice.itemId ? { ...item, needsManualCheck: false } : item));
    outline = attachToCommercial(outline, attachments.filter((item) => !item.needsManualCheck));
  } else if (choice.action === 'reject_attachment') {
    attachments = attachments.filter((item) => item.chunkId !== choice.itemId && item.label !== choice.itemId);
  }
  const nextSpec = { ...spec, bidOutline: outline, attachmentRefs: attachments };
  const reviewItems = collectOutlineIssues(nextSpec);
  if (reviewItems.length === 0) {
    const templates = initDeliverableTemplates({
      projectId: input.tenderId,
      outline,
      existing: spec.deliverables ?? [],
      segments: [],
      formatFacts: {
        hasSubmissionSpec: Boolean(spec.formatSpec.copies || spec.formatSpec.binding || spec.formatSpec.seal || spec.formatSpec.notes.length),
        hasRequiredTables: (spec.formatSpec.requiredTables ?? []).length > 0,
        hasValidFormatDocx: false,
      },
    });
    const saved = await deps.projects.confirmOutline({
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      bidOutline: outline,
      reviewerId: 'chat',
      deliverables: templates.deliverables,
    });
    return saved
      ? { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'outline_confirmed' }
      : skipped(input);
  }
  const saved = await deps.projects.saveAwaitingOutline(input.tenderId, input.workflowRunId, outline, attachments);
  if (!saved) {
    return skipped(input);
  }
  return {
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status: 'awaiting_outline_review',
    reviewItems,
  };
}

export function buildHeuristicOutline(spec: TenderSpecJson, maxDepth: number): { mode: NonNullable<TenderSpecJson['structureMode']>; outline: OutlineNode[] } {
  const mode = detectMode(spec);
  const technical = spec.requirements.filter((item) => item.category === 'technical' || item.category === 'service');
  const commercial = spec.requirements.filter((item) => item.category === 'commercial' || item.category === 'personnel');
  const technicalScores = spec.scoringMatrix.items.filter((item) => item.dimension === 'technical' || item.dimension === 'other');
  const commercialScores = spec.scoringMatrix.items.filter((item) => item.dimension === 'commercial' || item.dimension === 'price');
  const volumes: OutlineNode[] = [];
  if (mode !== 'ai_planned') {
    volumes.push(volumeNode('VOL1', '第一册 商务与资格文件', commercial, commercialScores, spec, true));
  }
  volumes.push(volumeNode(mode === 'ai_planned' ? 'VOL1' : 'VOL2', mode === 'ai_planned' ? '技术方案' : '第二册 技术方案', technical, technicalScores, spec, mode === 'strict_from_tender'));
  return { mode, outline: clampDepth(volumes, maxDepth) };
}

export function readableSectionTitle(text: string): string {
  const cells = text.includes('|')
    ? text.split('|').map((cell) => cell.trim()).filter((cell) => cell !== '' && !/^[-:]+$/.test(cell))
    : [text.trim()];
  const number = cells.find((cell) => /^\d+(?:\.\d+)+$/.test(cell.replace(/\s+/g, '')));
  const headings = cells.filter((cell) => cell !== number && !/^\d+[.、．]/.test(cell.trim()));
  const heading = [...headings].sort((left, right) => left.length - right.length).find((cell) => cell.length >= 2 && cell.length <= 40)
    ?? headings[0]
    ?? cells.find((cell) => cell !== number)
    ?? text;
  const tidy = (value: string) => value
    .replace(/[*#`_]+/g, '')
    .replace(/([一-龥])\s+(?=[一-龥])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const name = tidy(heading);
  const combined = `${number ? `${number.replace(/\s+/g, '')} ` : ''}${name}`.trim();
  if (combined.length <= 40) {
    return combined;
  }
  const cut = combined.slice(0, 40);
  const pause = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('，'));
  return (pause >= 12 ? cut.slice(0, pause) : cut).trim();
}

function detectMode(spec: TenderSpecJson): NonNullable<TenderSpecJson['structureMode']> {
  const text = [
    spec.formatSpec.notes.join(' '),
    spec.formatSpec.copies ?? '',
    spec.projectMeta.volumeHints.join(' '),
  ].join(' ');
  const strict = /不得增删|不得调整|严格按照|投标文件组成|商务标|技术标|资格证明/.test(text) || spec.projectMeta.volumeHints.length >= 2;
  const open = spec.requirements.some((item) => item.category === 'technical' || item.category === 'service');
  if (strict && open) {
    return 'hybrid';
  }
  if (strict) {
    return 'strict_from_tender';
  }
  return 'ai_planned';
}

function volumeNode(
  nodeId: string,
  title: string,
  requirements: TenderSpecJson['requirements'],
  scoring: TenderSpecJson['scoringMatrix']['items'],
  spec: TenderSpecJson,
  mandated: boolean,
): OutlineNode {
  const negatives = (spec.deviationMatrix?.items ?? []).filter((item) => item.complianceStatus === 'negative_deviation');
  const children: OutlineNode[] = requirements.slice(0, 12).map((item, index) => {
    const deviationIds = negatives.filter((deviation) => deviation.itemId === item.requirementId || deviation.requirementSummary === item.summary).map((deviation) => deviation.itemId);
    return {
      nodeId: `${nodeId}-CH${String(index + 1).padStart(2, '0')}`,
      sectionNumber: String(index + 1),
      title: readableSectionTitle(item.summary),
      sourceType: mandated ? 'tender_mandated' as const : 'scoring_driven' as const,
      lockedTitle: mandated,
      writingGuidance: deviationIds.length > 0 ? '先说明偏离，再写响应。' : '按招标要求逐条响应。',
      mappedRequirementIds: [item.requirementId],
      mappedScoringIds: [],
      mappedDeviationIds: deviationIds,
      attachmentRefs: [],
      constraintWarning: deviationIds.length > 0 ? '本章包含负偏离，需确认写法。' : undefined,
      children: [],
    };
  });
  for (const item of scoring.filter((score) => (score.maxScore ?? 0) >= 10).slice(0, 6)) {
    children.push({
      nodeId: `${nodeId}-${item.itemId}`,
      sectionNumber: String(children.length + 1),
      title: readableSectionTitle(item.item),
      sourceType: 'scoring_driven',
      lockedTitle: false,
      writingGuidance: `围绕 ${item.maxScore ?? ''} 分评分项展开。`.trim(),
      mappedRequirementIds: [],
      mappedScoringIds: [item.itemId],
      mappedDeviationIds: [],
      attachmentRefs: [],
      children: [],
    });
  }
  return {
    nodeId,
    volumeName: title,
    sectionNumber: nodeId === 'VOL1' ? '1' : '2',
    title,
    sourceType: mandated ? 'tender_mandated' : 'enterprise_template',
    lockedTitle: mandated,
    writingGuidance: '按本章目录组织响应。',
    mappedRequirementIds: [],
    mappedScoringIds: [],
    mappedDeviationIds: [],
    attachmentRefs: [],
    children,
  };
}

async function requestModelOutline(
  spec: TenderSpecJson,
  deps: OutlineStepDeps,
): Promise<{ outline?: OutlineNode[]; mode?: NonNullable<TenderSpecJson['structureMode']>; notice?: FailureNotice }> {
  if (!deps.completeOutline && deps.env.summaryModel.provider === 'none') {
    return {};
  }
  const promptBody = [
    '根据这些材料规划投标目录。分册放在 volumes，章节放在 sections，标题写入 title。',
    JSON.stringify({
      volumeHints: spec.projectMeta.volumeHints,
      formatNotes: spec.formatSpec.notes,
      requirements: spec.requirements.map((item) => ({ id: item.requirementId, summary: item.summary, category: item.category })),
      scoring: spec.scoringMatrix.items.map((item) => ({ id: item.itemId, item: item.item, maxScore: item.maxScore })),
    }),
  ].join('\n');
  const prompt = deps.env.summaryModel.provider === 'vllm' ? `${promptBody}\n/no_think` : promptBody;
  let lastError = '目录结构不合法';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const message = attempt === 0 ? prompt : `${prompt}\n\n上一次没有通过校验：${lastError}。请只返回 JSON，不要重复上一次原文。`;
    try {
      const raw = await withTimeout(
        deps.completeOutline ? deps.completeOutline(message) : completeWithAgent(deps.env, message),
        deps.env.step4.timeoutMs,
      );
      const parsed = ModelSchema.parse(parseModelJson(sanitizeModelText(raw)));
      const outline = repairModelOutline(parsed, spec, deps.env.step4.maxOutlineDepth);
      if (!outline) {
        lastError = '没有可用的章节标题';
        continue;
      }
      return { outline, mode: parsed.structureMode };
    } catch (error) {
      lastError = clipModelError(error);
      if (/超时|timeout/i.test(lastError)) {
        break;
      }
    }
  }
  return { notice: modelFailureNotice(new Error(lastError)) };
}

function repairModelOutline(
  parsed: z.infer<typeof ModelSchema>,
  spec: TenderSpecJson,
  maxDepth: number,
): OutlineNode[] | undefined {
  const requirementIds = new Set(spec.requirements.map((item) => item.requirementId));
  const scoringIds = new Set(spec.scoringMatrix.items.map((item) => item.itemId));
  const volumes = (parsed.volumes ?? []).flatMap((volume, volumeIndex) => {
    const title = volume.title.trim();
    if (title === '') {
      return [];
    }
    const nodeId = `VOL${volumeIndex + 1}`;
    const children = (volume.sections ?? []).flatMap((section, sectionIndex) => {
      const sectionTitle = section.title.trim();
      if (sectionTitle === '') {
        return [];
      }
      return [{
        nodeId: `${nodeId}-CH${String(sectionIndex + 1).padStart(2, '0')}`,
        sectionNumber: `${volumeIndex + 1}.${sectionIndex + 1}`,
        title: readableSectionTitle(sectionTitle),
        sourceType: 'scoring_driven' as const,
        writingGuidance: '按模型建议的章节响应。',
        mappedRequirementIds: (section.requirementIds ?? []).filter((id) => requirementIds.has(id)),
        mappedScoringIds: (section.scoringIds ?? []).filter((id) => scoringIds.has(id)),
        mappedDeviationIds: [],
        attachmentRefs: [],
        children: [],
      }];
    });
    if (children.length === 0) {
      return [];
    }
    return [{
      nodeId,
      volumeName: title,
      sectionNumber: String(volumeIndex + 1),
      title,
      sourceType: 'scoring_driven' as const,
      writingGuidance: '按本册目录组织。',
      mappedRequirementIds: [],
      mappedScoringIds: [],
      mappedDeviationIds: [],
      attachmentRefs: [],
      children,
    }];
  });
  return volumes.length > 0 ? clampDepth(volumes, maxDepth) : undefined;
}

async function collectAttachments(deps: OutlineStepDeps, tenderId: string, outline: OutlineNode[]): Promise<OutlineAttachmentRef[]> {
  if (deps.env.ragflow.baseUrl === '' || deps.env.ragflow.apiKey === '' || outline.length === 0) {
    return [];
  }
  await report(deps, tenderId, { step: 4, action: '检索证照与业绩', ai: false, thinking: null });
  try {
    const datasets = await deps.ragflow.listDatasets();
    const hits = await deps.ragflow.retrieve('营业执照 资质证书 业绩合同', datasets.map((item: DiscoveredDataset) => item.id));
    return hits.slice(0, 3).map((hit) => ({
      refType: /执照/.test(hit.quote) ? 'business_license' as const : /合同|业绩/.test(hit.quote) ? 'contract_case' as const : 'qualification_cert' as const,
      label: hit.quote.slice(0, 40) || hit.datasetName || '证照材料',
      datasetId: hit.datasetId,
      chunkId: hit.chunkId || hit.quote.slice(0, 20),
      needsManualCheck: true,
    }));
  } catch (error) {
    await report(deps, tenderId, { step: 4, action: '检索证照与业绩', ai: false, thinking: ragflowFailureNotice(error).message });
    return [];
  }
}

function attachToCommercial(outline: OutlineNode[], accepted: OutlineAttachmentRef[]): OutlineNode[] {
  if (accepted.length === 0 || outline.length === 0) {
    return outline;
  }
  return outline.map((node, index) => index === 0 ? { ...node, attachmentRefs: accepted } : node);
}

function placeGap(outline: OutlineNode[], spec: TenderSpecJson, itemId: string, technical: boolean): OutlineNode[] {
  const requirement = spec.requirements.find((item) => item.requirementId === itemId);
  const scoring = spec.scoringMatrix.items.find((item) => item.itemId === itemId);
  const deviation = spec.deviationMatrix?.items.find((item) => item.itemId === itemId);
  const title = (requirement?.summary || scoring?.item || deviation?.requirementSummary || itemId).slice(0, 40);
  const node: OutlineNode = {
    nodeId: `USER-${itemId}`,
    sectionNumber: '补',
    title,
    sourceType: 'user_custom',
    writingGuidance: '人工确认后补入的章节。',
    mappedRequirementIds: requirement ? [requirement.requirementId] : [],
    mappedScoringIds: scoring ? [scoring.itemId] : [],
    mappedDeviationIds: deviation ? [deviation.itemId] : [],
    attachmentRefs: [],
    children: [],
  };
  if (outline.length === 0) {
    return [node];
  }
  const index = technical ? outline.length - 1 : 0;
  return outline.map((volume, volumeIndex) => volumeIndex === index ? { ...volume, children: [...volume.children, node] } : volume);
}

function noteAcceptedGap(outline: OutlineNode[], spec: TenderSpecJson, itemId: string): OutlineNode[] {
  if (outline.length === 0) {
    return outline;
  }
  const [first, ...rest] = outline;
  if (!first) {
    return outline;
  }
  const isRequirement = spec.requirements.some((item) => item.requirementId === itemId);
  const isScoring = spec.scoringMatrix.items.some((item) => item.itemId === itemId);
  const isDeviation = spec.deviationMatrix?.items.some((item) => item.itemId === itemId) === true;
  return [{
    ...first,
    mappedRequirementIds: isRequirement && !first.mappedRequirementIds.includes(itemId) ? [...first.mappedRequirementIds, itemId] : first.mappedRequirementIds,
    mappedScoringIds: isScoring && !first.mappedScoringIds.includes(itemId) ? [...first.mappedScoringIds, itemId] : first.mappedScoringIds,
    mappedDeviationIds: isDeviation && !first.mappedDeviationIds.includes(itemId) ? [...first.mappedDeviationIds, itemId] : first.mappedDeviationIds,
  }, ...rest];
}

function dropNode(nodes: OutlineNode[], nodeId: string): OutlineNode[] {
  return nodes.flatMap((node) => {
    if (node.nodeId === nodeId) {
      return [];
    }
    return [{ ...node, children: dropNode(node.children, nodeId) }];
  });
}

function mapNodes(nodes: OutlineNode[], visit: (node: OutlineNode) => OutlineNode): OutlineNode[] {
  return nodes.map((node) => visit({ ...node, children: mapNodes(node.children, visit) }));
}

function walk(nodes: OutlineNode[], visit: (node: OutlineNode) => void): void {
  for (const node of nodes) {
    visit(node);
    walk(node.children, visit);
  }
}

function clampDepth(nodes: OutlineNode[], maxDepth: number, depth = 1): OutlineNode[] {
  return nodes.map((node) => ({
    ...node,
    children: depth >= maxDepth ? [] : clampDepth(node.children, maxDepth, depth + 1),
  }));
}

async function completeWithAgent(env: TenderEnv, prompt: string): Promise<string> {
  const model = createOpenAICompatible({
    name: env.summaryModel.provider,
    baseURL: env.summaryModel.baseURL,
    apiKey: env.summaryModel.apiKey,
  }).chatModel(env.summaryModel.model);
  const agent = new Agent({
    id: 'bid-outline-agent',
    name: '目录规划',
    instructions: SYSTEM_PROMPT,
    model,
  });
  const providerOptions = env.summaryModel.provider === 'vllm'
    ? { vllm: { chat_template_kwargs: { enable_thinking: false } } }
    : undefined;
  const output = await agent.generate(prompt, providerOptions ? { providerOptions } : {});
  return typeof output.text === 'string' ? output.text : '';
}

async function report(deps: OutlineStepDeps, tenderId: string, progress: RunProgress): Promise<void> {
  await deps.projects.markProgress(tenderId, progress).catch(() => undefined);
}

function skipped(input: OutlineStepInput): OutlineStepOutput {
  return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'skipped' };
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('目录规划超时')), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}
