/**
 * 文件：deviation-review-step.ts
 * 职责：Step 3。根据步骤二规格生成偏离草案并挂起，人工确认后锁定或终止。
 * 串联沿用 workflow_run_id；聊天重跑使用新的 workflow_run_id。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import {
  databaseFailureNotice,
  isDatabaseError,
  modelFailureNotice,
  type FailureNotice,
} from '../../shared/failure-notices';
import { clipModelError, parseModelJson, sanitizeModelText } from '../../shared/model-messages';
import type { TenderEnv } from './env';
import { focusKnowledgeQuote } from './company-evidence';
import { plainClauseText } from './extract-requirements-step';
import type { ProjectStore } from './db';
import type { ObjectStorage } from './storage';
import type {
  ComplianceStatus,
  DeviationItem,
  DeviationKind,
  DeviationMatrix,
  DisqualificationRule,
  RequirementItem,
  RunProgress,
  ScoringItem,
  TenderSpecJson,
} from './types';

const SYSTEM_PROMPT = `你是偏离核对专家。只根据给定文字和企业证据判断，不要编造证据，也不要靠固定词表。
先判断这段文字是不是投标人需要响应的具体要求。目录标题、表头、空白待填栏、版式或符号说明、只有名称没有评分标准的评分项，都不是具体要求：actionable 设为 false，其余字段可省略。
只说明评委怎样计算得分、没有写出投标人必须满足或提供的事项时，actionable 设为 false。评分项里已经写明投标人要满足或提供的内容时，按具体要求核对。
拿不准时 actionable 设为 true，交给人工确认。
是具体要求时，requirementText 改写成一句可读的话，去掉排版符号，不要补充原文没有的内容。
没有企业证据时，complianceStatus 必须是 pending_decision，evidenceQuote 置空。
complianceStatus 只用 compliant、positive_deviation、negative_deviation、pending_decision。
deviationType 只用 positive、none、negative、clarification。
riskLevel 只用 low、medium、high、blocking。
只返回 JSON：{"items":[{"itemId":"","actionable":true,"requirementText":"","complianceStatus":"","deviationType":"","riskLevel":"","suggestedResponse":"","evidenceQuote":""}]}`;

const ItemSchema = z.object({
  itemId: z.string(),
  actionable: z.boolean().optional(),
  requirementText: z.string().optional(),
  complianceStatus: z.enum(['compliant', 'positive_deviation', 'negative_deviation', 'pending_decision']).optional(),
  deviationType: z.enum(['positive', 'none', 'negative', 'clarification']).optional(),
  riskLevel: z.enum(['low', 'medium', 'high', 'blocking']).optional(),
  suggestedResponse: z.string().optional(),
  evidenceQuote: z.string().optional(),
});

const BatchSchema = z.object({
  items: z.array(ItemSchema).optional(),
});

export interface DeviationReviewInput {
  tenderId: string;
  workflowRunId: string;
  mode: 'chained' | 'manual';
  stopAfterStep3: boolean;
}

export interface DeviationResume {
  decision: 'approved' | 'rejected';
  updatedItems?: Array<{
    itemId: string;
    complianceStatus?: ComplianceStatus;
    finalResponseStrategy?: string;
  }>;
  reviewerId?: string;
  comment?: string;
}

export interface DeviationReviewOutput {
  tenderId: string;
  workflowRunId: string;
  status:
    | 'awaiting_deviation_review'
    | 'deviation_confirmed'
    | 'aborted_by_user'
    | 'deviation_failed'
    | 'skipped';
  errorMessage?: string;
  summary?: DeviationMatrix['summary'];
}

export interface DeviationReviewDeps {
  env: TenderEnv;
  projects: Pick<
    ProjectStore,
    | 'get'
    | 'markProgress'
    | 'beginChainedDeviation'
    | 'markDeviationAwaiting'
    | 'saveAwaitingDeviation'
    | 'confirmDeviation'
    | 'abortDeviation'
    | 'markDeviationFailed'
  >;
  storage: Pick<ObjectStorage, 'putObject'>;
  completeBatch?: (prompt: string) => Promise<string>;
  /** 草案已无待决策并锁定后调用。连续执行时由此进入步骤四。 */
  onDeviationConfirmed?: (input: { tenderId: string; workflowRunId: string }) => Promise<void> | void;
}

interface DraftTarget {
  itemId: string;
  source: DeviationItem['source'];
  clauseRef: string;
  requirementSummary: string;
  matchStatus: DeviationItem['matchStatus'];
  evidenceQuote: string;
  severity: DisqualificationRule['severity'] | null;
}

export function step3DraftObjectKey(tenderId: string): string {
  return `tenders/${tenderId}/parsed/step3_deviation_draft.json`;
}

export function summarizeDeviation(items: DeviationItem[]): DeviationMatrix['summary'] {
  const pendingIds = items.filter((item) => item.complianceStatus === 'pending_decision').map((item) => item.itemId);
  return {
    total: items.length,
    negativeCount: items.filter((item) => item.complianceStatus === 'negative_deviation' || item.deviationType === 'negative').length,
    pendingCount: pendingIds.length,
    pendingIds,
  };
}

export async function deviationReviewStep(
  input: DeviationReviewInput,
  deps: DeviationReviewDeps,
  resume?: DeviationResume,
): Promise<DeviationReviewOutput> {
  if (resume) {
    return applyDeviationDecision(input, deps, resume);
  }
  try {
    const project = await deps.projects.get(input.tenderId);
    if (!project) {
      return skipped(input);
    }
    if (input.mode === 'chained') {
      const claimed = await deps.projects.beginChainedDeviation(input.tenderId, input.workflowRunId);
      if (!claimed) {
        return skipped(input);
      }
    } else if (
      project.workflowRunId !== input.workflowRunId ||
      project.parseStatus !== 'generating_deviation'
    ) {
      return skipped(input);
    }

    const spec = project.tenderSpecJson;
    const targets = selectTargets(spec);
    if (targets.length === 0) {
      return fail(deps, input, 'DEVIATION_FAILED', '还没有步骤二的条款，不能生成偏离表。');
    }

    await report(deps, input.tenderId, {
      step: 3,
      action: '读取规格',
      ai: false,
      thinking: null,
    });
    await report(deps, input.tenderId, {
      step: 3,
      action: '按无偏离整理',
      ai: false,
      thinking: null,
    });
    const items = targets.map((target) => compliantItem(target));
    const matrix: DeviationMatrix = { items, summary: summarizeDeviation(items) };
    const objectKey = step3DraftObjectKey(input.tenderId);
    await report(deps, input.tenderId, {
      step: 3,
      action: '保存偏离草案',
      ai: false,
      thinking: null,
    });
    await deps.storage.putObject(
      objectKey,
      Buffer.from(JSON.stringify(matrix, null, 2), 'utf8'),
      'application/json; charset=utf-8',
    );
    const saved = await deps.projects.markDeviationAwaiting({
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      deviationMatrix: matrix,
      step3DraftObjectKey: objectKey,
      continueAfterDeviation: !input.stopAfterStep3,
      errorCode: null,
      errorMessage: null,
    });
    if (!saved) {
      return skipped(input);
    }
    if (matrix.summary.pendingCount === 0) {
      const locked = lockMatrix(matrix, { decision: 'approved' }, 'system');
      const confirmed = await deps.projects.confirmDeviation({
        tenderId: input.tenderId,
        workflowRunId: input.workflowRunId,
        deviationMatrix: locked,
        reviewerId: 'system',
      });
      if (!confirmed) {
        return skipped(input);
      }
      await report(deps, input.tenderId, {
        step: 3,
        action: '偏离表已锁定',
        ai: false,
        thinking: null,
      });
      if (!input.stopAfterStep3) {
        await deps.onDeviationConfirmed?.({
          tenderId: input.tenderId,
          workflowRunId: input.workflowRunId,
        });
      }
      return {
        tenderId: input.tenderId,
        workflowRunId: input.workflowRunId,
        status: 'deviation_confirmed',
        errorMessage: undefined,
        summary: locked.summary,
      };
    }
    await report(deps, input.tenderId, {
      step: 3,
      action: '等待确认偏离表',
      ai: false,
      thinking: null,
    });
    return {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      status: 'awaiting_deviation_review',
      errorMessage: undefined,
      summary: matrix.summary,
    };
  } catch (error) {
    const notice = isDatabaseError(error) ? databaseFailureNotice(error) : null;
    const message = notice?.message
      ?? (error instanceof Error && /超时|timeout/i.test(error.message)
        ? '偏离草案生成超时，请稍后重新生成。'
        : error instanceof Error && error.message
          ? error.message
          : '偏离草案生成失败。');
    const code = notice?.code ?? (/超时/.test(message) ? 'DEVIATION_TIMEOUT' : 'DEVIATION_FAILED');
    return fail(deps, input, code, message);
  }
}

export async function applyDeviationDecision(
  input: DeviationReviewInput,
  deps: DeviationReviewDeps,
  resume: DeviationResume,
): Promise<DeviationReviewOutput> {
  const project = await deps.projects.get(input.tenderId);
  if (
    !project ||
    project.workflowRunId !== input.workflowRunId ||
    project.parseStatus !== 'awaiting_deviation_review' ||
    !project.tenderSpecJson.deviationMatrix
  ) {
    return skipped(input);
  }
  if (resume.decision === 'rejected') {
    const saved = await deps.projects.abortDeviation(
      input.tenderId,
      input.workflowRunId,
      resume.comment?.trim() || '人工审阅后终止当前投标流程',
    );
    if (!saved) {
      return skipped(input);
    }
    return {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      status: 'aborted_by_user',
    };
  }
  const reviewerId = resume.reviewerId?.trim() || 'chat';
  const preview = previewItemUpdates(project.tenderSpecJson.deviationMatrix, resume.updatedItems ?? []);
  if (preview.items.some((item) => item.complianceStatus === 'pending_decision')) {
    const saved = await deps.projects.saveAwaitingDeviation(
      input.tenderId,
      input.workflowRunId,
      preview,
    );
    if (!saved) {
      return skipped(input);
    }
    return {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      status: 'awaiting_deviation_review',
      summary: preview.summary,
    };
  }
  const matrix = lockMatrix(project.tenderSpecJson.deviationMatrix, resume, reviewerId);
  const saved = await deps.projects.confirmDeviation({
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    deviationMatrix: matrix,
    reviewerId,
  });
  if (!saved) {
    return skipped(input);
  }
  return {
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status: 'deviation_confirmed',
    summary: matrix.summary,
  };
}

export function selectTargets(spec: TenderSpecJson): DraftTarget[] {
  const needsJudgement = (status: DraftTarget['matchStatus']): boolean =>
    status === 'partial' || status === 'deviation' || status === 'unverified' || status === 'not_retrieved';
  const rules = spec.disqualificationRules.filter((rule) => rule.severity === 'blocking' || needsJudgement(rule.matchStatus));
  const requirements = spec.requirements.filter((item) => needsJudgement(item.matchStatus));
  const scoring = spec.scoringMatrix.items.filter((item) => needsJudgement(item.matchStatus));
  const focused = [
    ...rules.map((rule) => fromRule(rule)),
    ...requirements.map((item) => fromRequirement(item)),
    ...scoring.map((item) => fromScoring(item)),
  ];
  if (focused.length > 0) {
    return focused;
  }
  return [
    ...spec.disqualificationRules.map((rule) => fromRule(rule)),
    ...spec.requirements.map((item) => fromRequirement(item)),
    ...spec.scoringMatrix.items.map((item) => fromScoring(item)),
  ];
}

export function enforceDisqualificationGuard(items: DeviationItem[]): DeviationItem[] {
  return items.map((item) => {
    if (item.source !== 'disqualification' || item.evidenceQuote.trim() !== '') {
      return item;
    }
    return {
      ...item,
      complianceStatus: 'pending_decision',
      deviationType: 'clarification',
      riskLevel: item.riskLevel === 'blocking' ? 'blocking' : 'high',
      suggestedResponse: item.suggestedResponse || '缺少企业证明，需人工决定是否响应。',
    };
  });
}

function fromRule(rule: DisqualificationRule): DraftTarget {
  return {
    itemId: rule.ruleId,
    source: 'disqualification',
    clauseRef: rule.sectionTitle || rule.sectionId,
    requirementSummary: plainClauseText(rule.summary) || rule.summary,
    matchStatus: rule.matchStatus,
    evidenceQuote: evidenceOf(rule.summary, rule.ragflowRefs),
    severity: rule.severity,
  };
}

function fromScoring(item: ScoringItem): DraftTarget {
  const name = plainClauseText(item.item);
  const criteria = plainClauseText(item.criteria);
  const parts = [name];
  if (criteria !== '' && criteria !== name) {
    parts.push(criteria);
  }
  if (item.maxScore !== null) {
    parts.push(`满分${item.maxScore}分`);
  }
  const summary = parts.filter((part) => part !== '').join('，');
  return {
    itemId: item.itemId,
    source: 'scoring',
    clauseRef: item.sectionTitle || item.sectionId,
    requirementSummary: summary || item.item,
    matchStatus: item.matchStatus,
    evidenceQuote: evidenceOf([name, criteria].filter((part) => part !== '').join(''), item.ragflowRefs),
    severity: null,
  };
}

function fromRequirement(item: RequirementItem): DraftTarget {
  return {
    itemId: item.requirementId,
    source: 'requirement',
    clauseRef: item.sectionTitle || item.sectionId,
    requirementSummary: plainClauseText(item.summary) || item.summary,
    matchStatus: item.matchStatus,
    evidenceQuote: evidenceOf(item.summary, item.ragflowRefs),
    severity: null,
  };
}

function evidenceOf(requirement: string, refs: Array<{ quote: string }>): string {
  for (const ref of refs) {
    const quote = focusKnowledgeQuote(requirement, ref.quote);
    if (quote !== '') {
      return quote;
    }
  }
  return '';
}

function compliantItem(target: DraftTarget): DeviationItem {
  return {
    itemId: target.itemId,
    source: target.source,
    clauseRef: target.clauseRef,
    requirementSummary: target.requirementSummary,
    companyCapabilitySummary: target.evidenceQuote || '按无偏离响应。',
    matchStatus: target.matchStatus,
    evidenceQuote: target.evidenceQuote,
    confirmStatus: 'unconfirmed',
    complianceStatus: 'compliant',
    deviationType: 'none',
    riskLevel: 'low',
    suggestedResponse: '按无偏离响应。',
  };
}

function heuristicItem(target: DraftTarget): DeviationItem {
  const base = {
    itemId: target.itemId,
    source: target.source,
    clauseRef: target.clauseRef,
    requirementSummary: target.requirementSummary,
    companyCapabilitySummary: target.evidenceQuote || '知识库没有足够引用。',
    matchStatus: target.matchStatus,
    evidenceQuote: target.evidenceQuote,
    confirmStatus: 'unconfirmed' as const,
  };
  if (target.matchStatus === 'matched' && target.evidenceQuote !== '') {
    return {
      ...base,
      complianceStatus: 'compliant',
      deviationType: 'none',
      riskLevel: 'low',
      suggestedResponse: '按企业现有证明作无偏离响应。',
    };
  }
  if (target.matchStatus === 'not_retrieved') {
    return {
      ...base,
      companyCapabilitySummary: '未检索知识库。',
      complianceStatus: 'pending_decision',
      deviationType: 'clarification',
      riskLevel: target.severity === 'blocking' ? 'blocking' : 'medium',
      suggestedResponse: '该条款未检索知识库，需人工确认能否响应。',
    };
  }
  if (target.matchStatus === 'deviation') {
    return {
      ...base,
      complianceStatus: 'negative_deviation',
      deviationType: 'negative',
      riskLevel: target.severity === 'blocking' ? 'blocking' : 'high',
      suggestedResponse: '现有证明低于招标要求，需说明偏离或放弃该项。',
    };
  }
  return {
    ...base,
    complianceStatus: 'pending_decision',
    deviationType: 'clarification',
    riskLevel: target.severity === 'blocking' ? 'blocking' : 'medium',
    suggestedResponse: '证据不足，需人工确认能否响应。',
  };
}

async function judgeTargets(
  targets: DraftTarget[],
  deps: DeviationReviewDeps,
  tenderId: string,
  usesModel: boolean,
): Promise<{ items: DeviationItem[]; notice?: FailureNotice }> {
  const fallback = targets.map((target) => heuristicItem(target));
  if (!usesModel) {
    return { items: fallback };
  }
  const agent = deps.completeBatch ? undefined : createDeviationAgent(deps.env);
  if (!deps.completeBatch && !agent) {
    return { items: fallback, notice: modelFailureNotice(new Error('没有可用的大模型')) };
  }
  let notice: FailureNotice | undefined;
  const judged = new Map<string, DeviationItem>();
  const ignored = new Set<string>();
  const batches = chunk(targets, deps.env.step3.batchSize);
  const deadline = Date.now() + deps.env.step3.timeoutMs;
  const batchTimeoutMs = deps.env.step3.batchTimeoutMs ?? 60_000;
  await mapPool(batches, deps.env.step3.concurrency, async (batch) => {
    if (Date.now() >= deadline) {
      if (!notice) {
        notice = { code: 'DEVIATION_PARTIAL', message: '部分条款模型没有及时返回，已按原文和检索结果整理。' };
      }
      return;
    }
    try {
      const parsed = await requestBatch(agent, deps, batch, batchTimeoutMs);
      for (const item of parsed) {
        const target = batch.find((candidate) => candidate.itemId === item.itemId);
        if (!target) {
          continue;
        }
        if (item.actionable === false) {
          ignored.add(target.itemId);
          continue;
        }
        judged.set(target.itemId, mergeModelItem(target, item));
      }
    } catch (error) {
      notice = modelFailureNotice(error);
    }
  });
  if (notice) {
    await report(deps, tenderId, {
      step: 3,
      action: '生成偏离草案',
      ai: true,
      thinking: notice.message,
    });
  }
  return {
    items: targets.flatMap((target) => {
      if (ignored.has(target.itemId)) {
        return [];
      }
      return [judged.get(target.itemId) ?? heuristicItem(target)];
    }),
    notice,
  };
}

async function requestBatch(
  agent: Agent | undefined,
  deps: DeviationReviewDeps,
  batch: DraftTarget[],
  timeoutMs: number,
): Promise<z.infer<typeof ItemSchema>[]> {
  const prompt = [
    '请判断以下文字。itemId 必须原样返回。不是具体要求时只返回 itemId 和 actionable:false。',
    JSON.stringify(
      batch.map((item) => ({
        itemId: item.itemId,
        source: item.source,
        clauseRef: item.clauseRef,
        requirement: item.requirementSummary,
        matchStatus: item.matchStatus,
        companyEvidence: item.evidenceQuote,
      })),
    ),
  ].join('\n');
  let lastError = '偏离结构不合法';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const message = attempt === 0 ? prompt : `${prompt}\n\n上一次没有通过校验：${lastError}。请只返回 JSON，不要重复上一次原文。`;
    try {
      const raw = await withTimeout(
        deps.completeBatch ? deps.completeBatch(message) : completeWithAgent(agent as Agent, message),
        timeoutMs,
      );
      const parsed = BatchSchema.parse(parseModelJson(sanitizeModelText(raw)));
      return parsed.items ?? [];
    } catch (error) {
      lastError = clipModelError(error);
      if (/超时|timeout/i.test(lastError)) {
        break;
      }
    }
  }
  throw new Error(lastError);
}

async function completeWithAgent(agent: Agent, prompt: string): Promise<string> {
  const output = await agent.generate(prompt);
  return typeof output.text === 'string' ? output.text : '';
}

function createDeviationAgent(env: TenderEnv): Agent | undefined {
  if (env.summaryModel.provider === 'none') {
    return undefined;
  }
  const model = createOpenAICompatible({
    name: env.summaryModel.provider === 'deepseek' ? 'deepseek' : 'vllm',
    baseURL: env.summaryModel.baseURL,
    apiKey: env.summaryModel.apiKey,
  }).chatModel(env.summaryModel.model);
  return new Agent({
    id: 'deviation-review-agent',
    name: '偏离核对',
    instructions: SYSTEM_PROMPT,
    model,
  });
}

function mergeModelItem(target: DraftTarget, item: z.infer<typeof ItemSchema>): DeviationItem {
  const complianceStatus = item.complianceStatus ?? 'pending_decision';
  const evidenceQuote = proofQuote(item.evidenceQuote, target);
  const rewritten = item.requirementText?.trim() ?? '';
  return {
    itemId: target.itemId,
    source: target.source,
    clauseRef: target.clauseRef,
    requirementSummary: rewritten !== '' ? rewritten : target.requirementSummary,
    companyCapabilitySummary: evidenceQuote || target.evidenceQuote || '模型没有给出企业证据。',
    matchStatus: target.matchStatus,
    complianceStatus,
    deviationType: item.deviationType ?? deviationTypeOf(complianceStatus),
    riskLevel: item.riskLevel ?? (target.severity === 'blocking' ? 'blocking' : 'medium'),
    suggestedResponse: item.suggestedResponse?.trim() || '需按条款逐项响应。',
    evidenceQuote,
    confirmStatus: 'unconfirmed',
  };
}

function proofQuote(quote: string | undefined, target: DraftTarget): string {
  const text = quote?.trim() ?? '';
  if (text === '' || text === target.requirementSummary.trim()) {
    return target.evidenceQuote;
  }
  const focused = focusKnowledgeQuote(target.requirementSummary, text);
  return focused !== '' ? focused : target.evidenceQuote;
}

function previewItemUpdates(
  matrix: DeviationMatrix,
  updates: NonNullable<DeviationResume['updatedItems']>,
): DeviationMatrix {
  const byId = new Map(updates.map((item) => [item.itemId, item]));
  const items = matrix.items.map((item) => {
    const update = byId.get(item.itemId);
    if (!update?.complianceStatus) {
      return item;
    }
    return {
      ...item,
      complianceStatus: update.complianceStatus,
      deviationType: deviationTypeOf(update.complianceStatus),
      finalResponseStrategy: update.finalResponseStrategy?.trim() || strategyFor(update.complianceStatus),
    };
  });
  return { items, summary: summarizeDeviation(items) };
}

function strategyFor(status: ComplianceStatus): string {
  if (status === 'compliant') {
    return '按无偏离响应。';
  }
  if (status === 'positive_deviation') {
    return '按正偏离响应。';
  }
  if (status === 'negative_deviation') {
    return '按负偏离响应，需说明差异。';
  }
  return '证据不足，需人工确认能否响应。';
}

function deviationTypeOf(status: ComplianceStatus): DeviationKind {
  if (status === 'compliant') {
    return 'none';
  }
  if (status === 'positive_deviation') {
    return 'positive';
  }
  if (status === 'negative_deviation') {
    return 'negative';
  }
  return 'clarification';
}

function lockMatrix(matrix: DeviationMatrix, resume: DeviationResume, reviewerId: string): DeviationMatrix {
  const updates = new Map((resume.updatedItems ?? []).map((item) => [item.itemId, item]));
  const confirmedAt = new Date().toISOString();
  const items = matrix.items.map((item) => {
    const update = updates.get(item.itemId);
    const complianceStatus = update?.complianceStatus ?? item.complianceStatus;
    return {
      ...item,
      complianceStatus,
      deviationType: update?.complianceStatus ? deviationTypeOf(complianceStatus) : item.deviationType,
      confirmStatus: 'confirmed' as const,
      finalResponseStrategy:
        update?.finalResponseStrategy?.trim() || item.finalResponseStrategy || item.suggestedResponse,
      confirmedBy: reviewerId,
      confirmedAt,
    };
  });
  return { items, summary: summarizeDeviation(items) };
}

async function fail(
  deps: DeviationReviewDeps,
  input: DeviationReviewInput,
  code: string,
  message: string,
): Promise<DeviationReviewOutput> {
  await deps.projects
    .markDeviationFailed(input.tenderId, input.workflowRunId, code, message)
    .catch((error: unknown) => {
      console.error(`[tender-workflow] ${databaseFailureNotice(error).message}`, error);
    });
  return {
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status: 'deviation_failed',
    errorMessage: message,
  };
}

function skipped(input: DeviationReviewInput): DeviationReviewOutput {
  return {
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status: 'skipped',
  };
}

async function report(deps: DeviationReviewDeps, tenderId: string, progress: RunProgress): Promise<void> {
  await deps.projects.markProgress(tenderId, progress).catch((error: unknown) => {
    console.error(`[tender-workflow] ${databaseFailureNotice(error).message}`, error);
  });
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  const width = Math.max(1, size);
  for (let index = 0; index < items.length; index += width) {
    batches.push(items.slice(index, index + width));
  }
  return batches;
}

async function mapPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (item !== undefined) {
        await worker(item);
      }
    }
  });
  await Promise.all(runners);
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('偏离草案生成超时')), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}
