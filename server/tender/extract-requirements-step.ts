/**
 * 文件：extract-requirements-step.ts
 * 职责：Step 2。从解析稿提取废标规则、评分矩阵、格式规范和需求清单，并按知识库动态检索。
 * 串联执行沿用步骤一的 workflow_run_id；聊天单独触发或从步骤二重跑时使用新的 workflow_run_id。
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
import { absorbModelChunk, clipModelError, parseModelJson } from '../../shared/model-messages';
import type { TenderEnv } from './env';
import type { ProjectStore } from './db';
import type { DiscoveredDataset, RagflowClient, RagflowHit } from './ragflow';
import { focusKnowledgeQuote } from './company-evidence';
import { evidenceScoreFloor, EVIDENCE_MATCHED_SCORE, selectTargetDatasetIds, type ClauseKind } from './ragflow';
import { packChunks, sliceTenderMarkdown, type ExtractDimension, type TenderChunk } from './step2-slice';
import type { ObjectStorage } from './storage';
import {
  EMPTY_FORMAT_SPEC,
  type DisqualificationRule,
  type FormatSpec,
  type MatchStatus,
  type RagflowRef,
  type ClassifiedNote,
  type ContentRole,
  type RequirementItem,
  type RunProgress,
  type ScoringItem,
  type ScoringMatrix,
  type SourceAnchor,
} from './types';

const EXTRACT_PROMPT = `你是招标书条款提取专家。只根据给定章节原文提取用户点名的字段，直接输出 JSON，不要解释，不要复述原文。
只有要求投标人把某项内容写进、附进或以某种形式提交进投标文件的句子，才写入 requirements。计分办法只写入 scoring，无效投标和否决情形只写入 rules，装订、签章、密封、份数只写入 formatNotes。
报名、注册、购标、缴费、CA 办理、下载招标文件不要写入 requirements。时间节点、联系人、地址、开标地点不要写入 requirements。
法律依据、定义、背景、模板、空表、示例、封面、目录、纯数字、编号、电话、日期、页码、单独的金额、证件号都不要提取。
需求必须是完整句子，同时有对象和约束，例如服务器须支持冗余电源、投标人须提供近三年业绩。表格中的数字要连同列标题和同一行的文字理解。「下列情形之一：」后面还有分条时，不要只提取开头。
无法归入技术、商务、资格或服务的句子不要写入 requirements。
summary 和 criteria 写成可读的完整句子，去掉排版符号，不要补上原文没有的内容。
没有对应内容时返回空数组或 null。sourceQuote 必须是原文里的连续片段。
severity 只用 blocking、high、medium。评分 dimension 只用 commercial、technical、price、other。
需求 category 只用 technical、commercial、service、personnel。资格条件用 personnel。`;

const ruleItemSchema = z.object({
  summary: z.string(),
  severity: z.enum(['blocking', 'high', 'medium']).optional(),
  sectionId: z.string().optional(),
  sectionTitle: z.string().optional(),
  sourceQuote: z.string().optional(),
});

const scoringItemSchema = z.object({
  item: z.string(),
  dimension: z.enum(['commercial', 'technical', 'price', 'other']).optional(),
  maxScore: z.number().nullable().optional(),
  criteria: z.string().optional(),
  sectionId: z.string().optional(),
  sectionTitle: z.string().optional(),
  sourceQuote: z.string().optional(),
});

const requirementItemSchema = z.object({
  summary: z.string(),
  category: z.enum(['technical', 'commercial', 'service', 'personnel']).optional(),
  contentRole: z.enum([
    'bid_response',
    'disqualification',
    'scoring',
    'submission_format',
    'bid_procedure',
    'schedule_contact',
    'background',
    'boilerplate',
    'fragment',
    'uncertain',
  ]).optional(),
  sectionId: z.string().optional(),
  sectionTitle: z.string().optional(),
  sourceQuote: z.string().optional(),
});

const ExtractSchema = z.object({
  rules: z.array(ruleItemSchema).optional(),
  scoring: z.array(scoringItemSchema).optional(),
  copies: z.string().nullable().optional(),
  binding: z.string().nullable().optional(),
  seal: z.string().nullable().optional(),
  medium: z.string().nullable().optional(),
  formatNotes: z.array(z.string()).optional(),
  procedureNotes: z.array(z.string()).optional(),
  scheduleNotes: z.array(z.string()).optional(),
  unclassified: z.array(z.string()).optional(),
  requirements: z.array(requirementItemSchema).optional(),
});

/** 送给模型的需求条目不要求逐条标注用途，用途仍由返回后的规则判断。 */
const requirementRequestSchema = requirementItemSchema.omit({ contentRole: true });

export function extractionFieldNames(dimensions: ExtractDimension[]): string[] {
  const names: string[] = [];
  if (dimensions.includes('disqualification')) {
    names.push('rules');
  }
  if (dimensions.includes('scoring')) {
    names.push('scoring');
  }
  if (dimensions.includes('format')) {
    names.push('copies', 'binding', 'seal', 'medium', 'formatNotes');
  }
  if (dimensions.includes('requirements')) {
    names.push('requirements');
  }
  return names;
}

export function schemaForDimensions(dimensions: ExtractDimension[]): z.ZodObject<z.ZodRawShape> {
  const names = new Set(extractionFieldNames(dimensions));
  if (names.size === 0) {
    return ExtractSchema;
  }
  const shape: z.ZodRawShape = {};
  if (names.has('rules')) {
    shape.rules = z.array(ruleItemSchema).optional();
  }
  if (names.has('scoring')) {
    shape.scoring = z.array(scoringItemSchema).optional();
  }
  if (names.has('copies')) {
    shape.copies = z.string().nullable().optional();
    shape.binding = z.string().nullable().optional();
    shape.seal = z.string().nullable().optional();
    shape.medium = z.string().nullable().optional();
    shape.formatNotes = z.array(z.string()).optional();
  }
  if (names.has('requirements')) {
    shape.requirements = z.array(requirementRequestSchema).optional();
  }
  return z.object(shape);
}

export interface ChunkExtraction {
  rules: Array<Omit<DisqualificationRule, 'ruleId' | 'matchStatus' | 'ragflowRefs'>>;
  scoring: Array<Omit<ScoringItem, 'itemId' | 'matchStatus' | 'ragflowRefs'>>;
  format: Partial<FormatSpec>;
  requirements: Array<Omit<RequirementItem, 'requirementId' | 'matchStatus' | 'ragflowRefs'>>;
  procedureNotices?: ClassifiedNote[];
  scheduleContacts?: ClassifiedNote[];
  pendingClassification?: ClassifiedNote[];
}

export interface ExtractRequirementsInput {
  tenderId: string;
  workflowRunId: string;
  parsedObjectKey: string;
  mode: 'chained' | 'manual';
  stopAfterStep2: boolean;
}

export interface ExtractRequirementsOutput {
  tenderId: string;
  workflowRunId: string;
  status: 'requirements_extracted' | 'extract_failed' | 'skipped';
  errorMessage?: string;
}

export interface ExtractRequirementsDeps {
  env: TenderEnv;
  projects: Pick<
    ProjectStore,
    | 'get'
    | 'markProgress'
    | 'beginChainedExtract'
    | 'markRequirementsExtracted'
    | 'markExtractFailed'
  >;
  storage: Pick<ObjectStorage, 'getObject' | 'putObject'>;
  ragflow: Pick<RagflowClient, 'listDatasets' | 'retrieve'>;
  extractChunk?: (chunk: TenderChunk) => Promise<ChunkExtraction>;
}

export function step2SpecObjectKey(tenderId: string): string {
  return `tenders/${tenderId}/parsed/step2_spec.json`;
}

export function supplementEmptyDimensions(chunk: TenderChunk, extracted: ChunkExtraction): ChunkExtraction {
  const fallback = extractChunkHeuristic(chunk);
  const tableScores = fallback.scoring.filter((item) => !isScoreCaption(item.item));
  const modelScores = extracted.scoring.filter((item) => !isScoreCaption(item.item));
  const scoring = chunk.dimensions.includes('scoring')
    ? (tableScores.length > 0 ? tableScores : modelScores)
    : extracted.scoring;
  const rules = mergeRules(extracted.rules, fallback.rules, chunk.dimensions.includes('disqualification'));
  const parted = partitionRequirements(extracted.requirements, rules, scoring);
  return {
    ...extracted,
    rules,
    scoring,
    requirements: attachMissingListItems(parted.requirements, fallback.requirements),
    procedureNotices: mergeNotes(parted.procedureNotices, fallback.procedureNotices),
    scheduleContacts: mergeNotes(parted.scheduleContacts, fallback.scheduleContacts),
    pendingClassification: mergeNotes(parted.pendingClassification, fallback.pendingClassification),
  };
}

export function extractChunkHeuristic(chunk: TenderChunk): ChunkExtraction {
  const lines = chunk.text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  const procedureNotices: ClassifiedNote[] = [];
  const scheduleContacts: ClassifiedNote[] = [];
  const pendingClassification: ClassifiedNote[] = [];
  const extraction: ChunkExtraction = {
    rules: [],
    scoring: [],
    format: {},
    requirements: [],
    procedureNotices,
    scheduleContacts,
    pendingClassification,
  };
  if (chunk.dimensions.includes('disqualification')) {
    extraction.rules = disqualificationFromText(chunk);
  }
  if (chunk.dimensions.includes('scoring')) {
    extraction.scoring = scoringFromText(chunk, lines);
  }
  if (chunk.dimensions.includes('format')) {
    const notes = lines.filter((line) => /份|签章|密封|装订|正本|副本|电子/.test(line));
    extraction.format = {
      copies: notes.find((line) => /份/.test(line)) ?? null,
      binding: notes.find((line) => /装订/.test(line)) ?? null,
      seal: notes.find((line) => /签章|密封/.test(line)) ?? null,
      medium: notes.find((line) => /电子|纸质|U盘/.test(line)) ?? null,
      notes: notes.map((line) => clip(line, 120)),
      anchors: notes.map((line) => anchor(chunk, line)),
    };
  }
  const claimed = new Set([
    ...extraction.rules.flatMap((rule) => [clauseKey(rule.summary), clauseKey(rule.sourceQuote)]),
    ...extraction.scoring.flatMap((item) => [clauseKey(item.item), clauseKey(item.criteria)]),
  ]);
  for (const line of requirementCandidates(lines).map((item) => plainClauseText(item))) {
      if (line === '' || claimed.has(clauseKey(line)) || claimsListTail(line, claimed) || isScoringMethod(line)) {
        continue;
      }
      const role = resolvedRole(line);
      if (role === 'bid_response' && chunk.dimensions.includes('requirements') && !/评分|废标|格式/.test(line)) {
        if (extraction.requirements.length >= 6) {
          continue;
        }
        extraction.requirements.push({
          ...anchor(chunk, line),
          summary: clip(line, 80),
          category: categoryForLine(line),
        });
        continue;
      }
      if (role === 'bid_procedure') {
        procedureNotices.push(classifiedNote(chunk, line, role));
      } else if (role === 'schedule_contact') {
        scheduleContacts.push(classifiedNote(chunk, line, role));
      } else if (role === 'uncertain' && chunk.dimensions.includes('requirements')) {
        pendingClassification.push(classifiedNote(chunk, line, role));
      } else if (role === 'submission_format') {
        const note = clip(line, 120);
        extraction.format.notes = [...(extraction.format.notes ?? []), note];
        extraction.format.anchors = [...(extraction.format.anchors ?? []), anchor(chunk, note)];
      }
  }
  return extraction;
}

export async function extractRequirementsStep(
  input: ExtractRequirementsInput,
  deps: ExtractRequirementsDeps,
): Promise<ExtractRequirementsOutput> {
  try {
    const project = await deps.projects.get(input.tenderId);
    if (!project) {
      return skipped(input);
    }
    if (input.mode === 'chained') {
      const claimed = await deps.projects.beginChainedExtract(input.tenderId, input.workflowRunId);
      if (!claimed) {
        return skipped(input);
      }
    } else if (
      project.workflowRunId !== input.workflowRunId ||
      project.parseStatus !== 'extracting_requirements' ||
      !project.parsedObjectKey
    ) {
      return skipped(input);
    }

    await report(deps, input.tenderId, {
      step: 2,
      action: '读取解析稿',
      ai: false,
      thinking: null,
    });
    const markdown = (await deps.storage.getObject(input.parsedObjectKey)).toString('utf8');
    if (markdown.trim() === '') {
      return await fail(deps, input, 'EXTRACT_FAILED', '解析稿是空的，无法提取需求。');
    }

    await report(deps, input.tenderId, {
      step: 2,
      action: '按章节切片',
      ai: false,
      thinking: null,
    });
    const chunks = sliceTenderMarkdown(
      markdown,
      project.tenderSpecJson.sections,
      deps.env.step2.chunkMaxTokens,
    );
    const usesModel = deps.extractChunk === undefined && deps.env.summaryModel.provider !== 'none';
    const retrieval = openClauseRetrieval(deps);
    await report(deps, input.tenderId, {
      step: 2,
      action: usesModel ? '提取废标、评分、格式与需求' : '按关键词整理条款',
      ai: usesModel,
      thinking: null,
    });
    const extracted = await collectExtractions(chunks, deps, input.tenderId, usesModel, retrieval);
    const rules = numberRules(extracted.rules);
    const scoring = numberScoring(extracted.scoring);
    const requirements = numberRequirements(extracted.requirements);
    const ragflowNotice = await matchKnowledge(deps, input.tenderId, rules, scoring.items, requirements, retrieval);
    const notices = [extracted.notice, ragflowNotice].filter((notice): notice is FailureNotice => Boolean(notice));
    const objectKey = step2SpecObjectKey(input.tenderId);
    await report(deps, input.tenderId, {
      step: 2,
      action: '保存规格',
      ai: false,
      thinking: null,
    });
    await deps.storage.putObject(
      objectKey,
      Buffer.from(
        JSON.stringify(
          {
            disqualificationRules: rules,
            scoringMatrix: scoring,
            formatSpec: extracted.format,
            requirements,
            procedureNotices: extracted.procedureNotices,
            scheduleContacts: extracted.scheduleContacts,
            pendingClassification: extracted.pendingClassification,
          },
          null,
          2,
        ),
        'utf8',
      ),
      'application/json; charset=utf-8',
    );
    const saved = await deps.projects.markRequirementsExtracted({
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      errorCode: notices[0]?.code ?? null,
      errorMessage: notices.length > 0 ? notices.map((notice) => notice.message).join('') : null,
      disqualificationRules: rules,
      scoringMatrix: scoring,
      formatSpec: extracted.format,
      requirements,
      procedureNotices: extracted.procedureNotices,
      scheduleContacts: extracted.scheduleContacts,
      pendingClassification: extracted.pendingClassification,
      step2SpecObjectKey: objectKey,
    });
    if (!saved) {
      return skipped(input);
    }
    return {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      status: 'requirements_extracted',
      errorMessage: notices[0]?.message,
    };
  } catch (error) {
    const notice = isDatabaseError(error) ? databaseFailureNotice(error) : null;
    const message = notice?.message ?? (error instanceof Error && /超时|timeout/i.test(error.message)
      ? '步骤二提取超时，请稍后重新执行。'
      : error instanceof Error && error.message
        ? error.message
        : '步骤二提取失败。');
    const code = notice?.code ?? (/超时/.test(message) ? 'EXTRACT_TIMEOUT' : 'EXTRACT_FAILED');
    return fail(deps, input, code, message);
  }
}

async function collectExtractions(
  chunks: TenderChunk[],
  deps: ExtractRequirementsDeps,
  tenderId: string,
  usesModel: boolean,
  retrieval: ClauseRetrieval | undefined,
): Promise<{ rules: ChunkExtraction['rules']; scoring: ChunkExtraction['scoring']; format: FormatSpec; requirements: ChunkExtraction['requirements']; procedureNotices: ClassifiedNote[]; scheduleContacts: ClassifiedNote[]; pendingClassification: ClassifiedNote[]; notice?: FailureNotice }> {
  let notice: FailureNotice | undefined;
  let finished = 0;
  const deadline = Date.now() + deps.env.step2.timeoutMs;
  const agent = usesModel ? createExtractAgent(deps.env) : undefined;
  const ordered: Array<ChunkExtraction | undefined> = new Array(chunks.length);
  const modelSlots: number[] = [];
  chunks.forEach((chunk, index) => {
    if (agent && !chunkNeedsModel(chunk)) {
      const extracted = extractChunkHeuristic(chunk);
      ordered[index] = extracted;
      finished += 1;
      retrieval?.scheduleExtractions([extracted]);
    } else {
      modelSlots.push(index);
    }
  });
  if (usesModel && finished > 0 && modelSlots.length > 0) {
    await report(deps, tenderId, {
      step: 2,
      action: `提取废标、评分、格式与需求（${finished}/${chunks.length} 章）`,
      ai: false,
      thinking: null,
    });
  }
  const modelChunks = modelSlots.map((index) => chunkForModel(chunks[index]!));
  const packs = agent
    ? packChunks(modelChunks, deps.env.step2.chunkMaxTokens)
    : modelChunks.map((chunk) => ({ members: [chunk], dimensions: chunk.dimensions, text: chunk.text }));
  const parts = await mapPool(packs, deps.env.step2.concurrency, async (pack) => {
    const finish = async (part: ChunkExtraction[]): Promise<ChunkExtraction[]> => {
      finished += pack.members.length;
      if (usesModel) {
        await report(deps, tenderId, {
          step: 2,
          action: `提取废标、评分、格式与需求（${finished}/${chunks.length} 章）`,
          ai: false,
          thinking: null,
        });
      }
      retrieval?.scheduleExtractions(part);
      return part;
    };
    if (deps.extractChunk) {
      const extracted: ChunkExtraction[] = [];
      for (const member of pack.members) {
        extracted.push(await deps.extractChunk(member));
      }
      return finish(extracted);
    }
    if (!agent || Date.now() >= deadline) {
      if (agent && !notice) {
        notice = { code: 'EXTRACT_PARTIAL', message: '部分章节模型没有及时返回，已按原文整理。' };
      }
      return finish(pack.members.map((member) => extractChunkHeuristic(member)));
    }
    try {
      const extracted = await requestModelExtraction(agent, deps.env, pack, async (thinking) => {
        await report(deps, tenderId, {
          step: 2,
          action: `提取废标、评分、格式与需求（${finished}/${chunks.length} 章）`,
          ai: true,
          thinking,
        });
      });
      const member = pack.members[0];
      return finish(
        pack.members.length === 1 && member
          ? [supplementEmptyDimensions(member, normalizeModelExtraction(member, extracted))]
          : splitPackedExtraction(pack.members, extracted),
      );
    } catch (error) {
      notice = modelFailureNotice(error, true);
      return finish(pack.members.map((member) => extractChunkHeuristic(member)));
    }
  });
  const flat = parts.flat();
  modelSlots.forEach((index, offset) => {
    ordered[index] = flat[offset];
  });
  const resolved = ordered.map((part, index) => {
    if (part) {
      return part;
    }
    const fallback = extractChunkHeuristic(chunks[index]!);
    retrieval?.scheduleExtractions([fallback]);
    return fallback;
  });
  return {
    rules: resolved.flatMap((part) => part.rules),
    scoring: resolved.flatMap((part) => part.scoring),
    format: mergeFormat(resolved),
    requirements: resolved.flatMap((part) => part.requirements),
    procedureNotices: mergeNotes(...resolved.map((part) => part.procedureNotices ?? [])),
    scheduleContacts: mergeNotes(...resolved.map((part) => part.scheduleContacts ?? [])),
    pendingClassification: mergeNotes(...resolved.map((part) => part.pendingClassification ?? [])),
    notice,
  };
}

/** 检索是在等知识库，不占模型。同一句不重复查，同时最多 8 路。 */
const RETRIEVAL_CONCURRENCY = 8;

interface RetrievalOutcome {
  hits?: RagflowHit[];
  missed?: boolean;
}

interface ClauseRetrieval {
  scheduleExtractions(parts: ChunkExtraction[]): void;
  schedule(kind: ClauseKind, text: string): void;
  datasets(): Promise<DiscoveredDataset[]>;
  listFailure(): FailureNotice | undefined;
  searchFailure(): FailureNotice | undefined;
  whenIdle(): Promise<void>;
  outcome(kind: ClauseKind, text: string): RetrievalOutcome | undefined;
}

function openClauseRetrieval(deps: ExtractRequirementsDeps): ClauseRetrieval | undefined {
  if (deps.env.ragflow.baseUrl === '' || deps.env.ragflow.apiKey === '') {
    return undefined;
  }
  let listFailure: FailureNotice | undefined;
  let searchFailure: FailureNotice | undefined;
  const datasetsPromise = deps.ragflow.listDatasets().catch((error: unknown) => {
    listFailure = ragflowFailureNotice(error);
    return [] as DiscoveredDataset[];
  });
  const queued = new Set<string>();
  const tasks: Array<Promise<void>> = [];
  const outcomes = new Map<string, RetrievalOutcome>();
  const calls = new Map<string, Promise<RagflowHit[]>>();
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < RETRIEVAL_CONCURRENCY) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  const release = (): void => {
    active -= 1;
    waiters.shift()?.();
  };
  const execute = async (kind: ClauseKind, text: string): Promise<void> => {
    const key = `${kind}\n${text}`;
    const datasets = await datasetsPromise;
    if (listFailure || searchFailure) {
      return;
    }
    if (datasets.length === 0) {
      outcomes.set(key, { missed: true });
      return;
    }
    const datasetIds = selectTargetDatasetIds(datasets, kind);
    if (datasetIds.length === 0) {
      outcomes.set(key, { missed: true });
      return;
    }
    const callKey = `${kind}\n${datasetIds.join(',')}\n${text}`;
    let pending = calls.get(callKey);
    if (!pending) {
      await acquire();
      try {
        if (searchFailure) {
          return;
        }
        pending = calls.get(callKey);
        if (!pending) {
          pending = deps.ragflow.retrieve(text, datasetIds);
          calls.set(callKey, pending);
        }
        outcomes.set(key, { hits: await pending });
      } catch (error) {
        calls.delete(callKey);
        searchFailure ??= ragflowFailureNotice(error);
      } finally {
        release();
      }
      return;
    }
    try {
      outcomes.set(key, { hits: await pending });
    } catch (error) {
      searchFailure ??= ragflowFailureNotice(error);
    }
  };
  const schedule = (kind: ClauseKind, text: string): void => {
    const trimmed = text.trim();
    if (trimmed === '') {
      return;
    }
    const key = `${kind}\n${trimmed}`;
    if (queued.has(key)) {
      return;
    }
    queued.add(key);
    tasks.push(execute(kind, trimmed));
  };
  return {
    scheduleExtractions(parts: ChunkExtraction[]): void {
      for (const part of parts) {
        for (const rule of part.rules) {
          schedule('disqualification', rule.summary);
        }
        for (const item of part.requirements) {
          schedule(requirementKind(item), item.summary);
        }
        for (const item of part.scoring) {
          schedule('scoring', scoringRetrievalText(item));
        }
      }
    },
    schedule,
    datasets: () => datasetsPromise,
    listFailure: () => listFailure,
    searchFailure: () => searchFailure,
    whenIdle: () => Promise.all(tasks).then(() => undefined),
    outcome: (kind, text) => outcomes.get(`${kind}\n${text.trim()}`),
  };
}

async function matchKnowledge(
  deps: ExtractRequirementsDeps,
  tenderId: string,
  rules: DisqualificationRule[],
  scoring: ScoringItem[],
  requirements: RequirementItem[],
  retrieval: ClauseRetrieval | undefined,
): Promise<FailureNotice | undefined> {
  const targets = retrievalTargets(rules, scoring, requirements);
  if (!retrieval) {
    markRetrieval(targets, 'not_retrieved');
    return undefined;
  }
  await report(deps, tenderId, {
    step: 2,
    action: '检索知识库',
    ai: false,
    thinking: null,
  });
  const datasets = await retrieval.datasets();
  if (retrieval.listFailure()) {
    return retrieval.listFailure();
  }
  if (datasets.length === 0) {
    markRetrieval(targets, 'not_retrieved');
    return undefined;
  }
  for (const target of targets) {
    retrieval.schedule(target.kind, target.text);
  }
  await retrieval.whenIdle();
  for (const target of targets) {
    const datasetIds = selectTargetDatasetIds(datasets, target.kind);
    if (datasetIds.length === 0) {
      target.apply('not_retrieved', []);
      continue;
    }
    const outcome = retrieval.outcome(target.kind, target.text);
    if (!outcome?.hits) {
      if (outcome?.missed) {
        target.apply('not_retrieved', []);
      }
      continue;
    }
    const hits = outcome.hits.flatMap((hit) => {
      const quote = focusKnowledgeQuote(target.text, hit.quote);
      return quote === '' ? [] : [{ ...hit, quote }];
    });
    const match = matchFromHits(hits, datasets, deps.env.ragflow.minScore);
    target.apply(match.status, match.refs);
  }
  return retrieval.searchFailure();
}

function markRetrieval(
  targets: ReturnType<typeof retrievalTargets>,
  status: MatchStatus,
): void {
  for (const target of targets) {
    target.apply(status, []);
  }
}

export function scoringRetrievalText(item: Pick<ScoringItem, 'item' | 'criteria' | 'maxScore' | 'sourceQuote'>): string {
  const score = item.maxScore === null ? '' : `分值${item.maxScore}分`;
  const parts = [item.item, item.criteria, score, item.sourceQuote]
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part !== '');
  const unique: string[] = [];
  for (const part of parts) {
    if (!unique.includes(part)) {
      unique.push(part);
    }
  }
  return unique.join('\n').slice(0, 500);
}

function requirementKind(item: { summary: string; category?: RequirementItem['category'] }): ClauseKind {
  return /人员|项目经理|建造师|职称|团队/.test(item.summary) || item.category === 'personnel'
    ? 'personnel'
    : 'requirement';
}

function retrievalTargets(
  rules: DisqualificationRule[],
  scoring: ScoringItem[],
  requirements: RequirementItem[],
): Array<{ kind: ClauseKind; text: string; apply: (status: MatchStatus, refs: RagflowRef[]) => void }> {
  return [
    ...rules.map((rule) => ({
      kind: 'disqualification' as const,
      text: rule.summary,
      apply: (status: MatchStatus, refs: RagflowRef[]) => {
        rule.matchStatus = status;
        rule.ragflowRefs = refs;
      },
    })),
    ...requirements.map((item) => ({
      kind: requirementKind(item),
      text: item.summary,
      apply: (status: MatchStatus, refs: RagflowRef[]) => {
        item.matchStatus = status;
        item.ragflowRefs = refs;
      },
    })),
    ...scoring.map((item) => ({
      kind: 'scoring' as const,
      text: scoringRetrievalText(item),
      apply: (status: MatchStatus, refs: RagflowRef[]) => {
        item.matchStatus = status;
        item.ragflowRefs = refs;
      },
    })),
  ];
}

function matchFromHits(
  hits: RagflowHit[],
  datasets: DiscoveredDataset[],
  minScore: number,
): { status: MatchStatus; refs: RagflowRef[] } {
  const floor = evidenceScoreFloor(minScore);
  const usable = hits
    .filter((hit) => hit.score >= floor)
    .sort((left, right) => right.score - left.score);
  if (usable.length === 0) {
    return { status: 'unverified', refs: [] };
  }
  const names = new Map(datasets.map((dataset) => [dataset.id, dataset.name]));
  return {
    status: usable[0] && usable[0].score >= EVIDENCE_MATCHED_SCORE ? 'matched' : 'partial',
    refs: usable.slice(0, 3).map((hit) => ({
      datasetId: hit.datasetId,
      datasetName: hit.datasetName || names.get(hit.datasetId) || '',
      chunkId: hit.chunkId,
      score: hit.score,
      quote: hit.quote,
    })),
  };
}

function numberRules(rules: ChunkExtraction['rules']): DisqualificationRule[] {
  return dedupe(rules, (rule) => rule.summary).map((rule, index) => ({
    ...rule,
    ruleId: `DQ-${pad(index)}`,
    matchStatus: 'unverified',
    ragflowRefs: [],
  }));
}

function numberScoring(items: ChunkExtraction['scoring']): ScoringMatrix {
  return {
    items: dedupe(items, (item) => item.item).map((item, index) => ({
      ...item,
      itemId: `SC-${pad(index)}`,
      matchStatus: 'unverified',
      ragflowRefs: [],
    })),
  };
}

function numberRequirements(items: ChunkExtraction['requirements']): RequirementItem[] {
  return dedupe(items, (item) => item.summary).map((item, index) => ({
    ...item,
    requirementId: `REQ-${pad(index)}`,
    matchStatus: 'unverified',
    ragflowRefs: [],
  }));
}

function dedupe<T extends { sectionId: string }>(items: T[], label: (item: T) => string): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    const key = `${item.sectionId}::${label(item).replace(/\s+/g, '').slice(0, 80)}`;
    if (label(item).trim() === '' || seen.has(key)) {
      continue;
    }
    seen.add(key);
    kept.push(item);
  }
  return kept;
}

function mergeFormat(parts: ChunkExtraction[]): FormatSpec {
  const format: FormatSpec = { ...EMPTY_FORMAT_SPEC, notes: [], anchors: [] };
  for (const part of parts) {
    format.copies = format.copies ?? part.format.copies ?? null;
    format.binding = format.binding ?? part.format.binding ?? null;
    format.seal = format.seal ?? part.format.seal ?? null;
    format.medium = format.medium ?? part.format.medium ?? null;
    format.notes.push(...(part.format.notes ?? []));
    format.anchors.push(...(part.format.anchors ?? []));
  }
  format.notes = [...new Set(format.notes.map((note) => note.trim()).filter(Boolean))];
  return format;
}

function createExtractAgent(env: TenderEnv): Agent | undefined {
  if (env.summaryModel.provider === 'none') {
    return undefined;
  }
  const model = createOpenAICompatible({
    name: env.summaryModel.provider === 'deepseek' ? 'deepseek' : 'vllm',
    baseURL: env.summaryModel.baseURL,
    apiKey: env.summaryModel.apiKey,
  }).chatModel(env.summaryModel.model);
  return new Agent({
    id: 'tender-extract-agent',
    name: '偏离核对与条款提取',
    instructions: EXTRACT_PROMPT,
    model,
  });
}

export function buildExtractionPrompt(
  pack: { members: TenderChunk[]; dimensions: ExtractDimension[]; text: string },
  provider: TenderEnv['summaryModel']['provider'],
): string {
  const fields = extractionFieldNames(pack.dimensions);
  const fieldLine = fields.length > 0 ? `只填写这些字段：${fields.join('、')}。其他字段不要输出。` : '只返回 JSON。';
  const body = pack.members.length === 1
    ? [
      fieldLine,
      `sectionId：${pack.members[0]?.sectionId ?? ''}`,
      `章节：${pack.members[0]?.breadcrumb ?? ''}`,
      '正文：',
      pack.members[0]?.text ?? '',
    ].join('\n')
    : [
      fieldLine,
      `正文含多个章节。每条 ${['rules', 'scoring', 'requirements'].filter((name) => fields.includes(name)).join('、') || '内容'} 的 sectionId 必须照抄对应的 [[sectionId:...]]，sourceQuote 必须来自该章节原文。`,
      '正文：',
      pack.text,
    ].join('\n');
  return provider === 'vllm' ? `${body}\n/no_think` : body;
}

function noThinkProviderOptions(env: TenderEnv): { vllm: { chat_template_kwargs: { enable_thinking: false } } } | undefined {
  if (env.summaryModel.provider !== 'vllm') {
    return undefined;
  }
  return { vllm: { chat_template_kwargs: { enable_thinking: false } } };
}

async function requestModelExtraction(
  agent: Agent,
  env: TenderEnv,
  pack: { members: TenderChunk[]; dimensions: ExtractDimension[]; text: string },
  onThinking: (text: string) => Promise<void>,
): Promise<unknown> {
  const prompt = buildExtractionPrompt(pack, env.summaryModel.provider);
  const providerOptions = noThinkProviderOptions(env);
  let lastError = '条款结构不合法';
  for (let attempt = 0; attempt <= env.step2.maxRetries; attempt += 1) {
    try {
      const output = await agent.stream(
        attempt === 0
          ? prompt
          : `${prompt}\n\n上一次没有通过校验：${lastError}。请只返回 JSON，不要重复上一次原文。`,
        {
          structuredOutput: { schema: schemaForDimensions(pack.dimensions), providerOptions },
          providerOptions,
        },
      );
      const object = await withTimeout(
        (async () => {
          const reader = output.fullStream.getReader();
          let collected = { reasoning: '', text: '' };
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) {
                break;
              }
              collected = absorbModelChunk(collected, next.value as { type?: string; payload?: { text?: string } });
            }
          } finally {
            reader.releaseLock();
          }
          if (collected.reasoning.trim() !== '') {
            await onThinking(collected.reasoning.slice(-2_000));
          }
          try {
            return await output.object;
          } catch (error) {
            if (collected.text.trim() === '') {
              throw error;
            }
            return parseModelJson(collected.text);
          }
        })(),
        env.step2.chunkTimeoutMs ?? 45_000,
      );
      return object;
    } catch (error) {
      lastError = clipModelError(error);
      if (/超时|timeout/i.test(lastError)) {
        break;
      }
    }
  }
  throw new Error(lastError);
}

export function splitPackedExtraction(members: TenderChunk[], value: unknown): ChunkExtraction[] {
  const parsed = ExtractSchema.safeParse(value);
  const data = parsed.success ? parsed.data : {};
  const buckets = members.map((): ChunkExtraction => ({
    rules: [],
    scoring: [],
    format: {},
    requirements: [],
    procedureNotices: [],
    scheduleContacts: [],
    pendingClassification: [],
  }));
  const place = (sectionId?: string, sectionTitle?: string, quote?: string): number => {
    const probe = (quote ?? '').replace(/\s+/g, '').slice(0, 24);
    if (probe.length >= 8) {
      const found = members.findIndex((member) => member.text.replace(/\s+/g, '').includes(probe));
      if (found >= 0) {
        return found;
      }
    }
    const id = sectionId?.trim();
    if (id) {
      const found = members.findIndex((member) => member.sectionId === id);
      if (found >= 0) {
        return found;
      }
    }
    const title = sectionTitle?.trim();
    if (title) {
      const found = members.findIndex((member) => member.sectionTitle === title);
      if (found >= 0) {
        return found;
      }
    }
    return members.length === 1 ? 0 : -1;
  };
  for (const rule of data.rules ?? []) {
    const summary = plainClauseText(rule.summary);
    const index = place(rule.sectionId, rule.sectionTitle, rule.sourceQuote || summary);
    const member = members[index];
    if (summary === '' || !member || !buckets[index]) {
      continue;
    }
    buckets[index].rules.push({
      sectionId: member.sectionId,
      sectionTitle: member.sectionTitle,
      sourceQuote: rule.sourceQuote?.trim() || summary,
      summary,
      severity: rule.severity ?? 'medium',
    });
  }
  for (const item of data.scoring ?? []) {
    const name = plainClauseText(item.item);
    const criteria = plainClauseText(item.criteria ?? '');
    const index = place(item.sectionId, item.sectionTitle, item.sourceQuote || name);
    const member = members[index];
    if (name === '' || !member || !buckets[index]) {
      continue;
    }
    buckets[index].scoring.push({
      sectionId: member.sectionId,
      sectionTitle: member.sectionTitle,
      sourceQuote: item.sourceQuote?.trim() || name,
      item: name,
      dimension: item.dimension ?? 'other',
      maxScore: item.maxScore ?? null,
      criteria: criteria || name,
    });
  }
  const formatText = [data.copies, data.binding, data.seal, data.medium, ...(data.formatNotes ?? [])]
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .join('\n');
  const formatIndex = place(undefined, undefined, formatText);
  const formatBucket = buckets[formatIndex >= 0 ? formatIndex : 0];
  if (formatBucket) {
    formatBucket.format = {
      copies: data.copies ?? null,
      binding: data.binding ?? null,
      seal: data.seal ?? null,
      medium: data.medium ?? null,
      notes: data.formatNotes ?? [],
    };
  }
  for (const item of data.requirements ?? []) {
    const summary = plainClauseText(item.summary);
    const index = place(item.sectionId, item.sectionTitle, item.sourceQuote || summary);
    const member = members[index];
    const bucket = buckets[index];
    if (summary === '' || !member || !bucket) {
      continue;
    }
    const role = resolvedRole(summary, { contentRole: item.contentRole, category: item.category });
    if (role === 'bid_response') {
      bucket.requirements.push({
        sectionId: member.sectionId,
        sectionTitle: member.sectionTitle,
        sourceQuote: item.sourceQuote?.trim() || summary,
        summary,
        category: item.category && item.category !== 'technical' ? item.category : categoryForLine(summary),
      });
    } else if (role === 'bid_procedure') {
      bucket.procedureNotices?.push(classifiedNote(member, summary, 'bid_procedure'));
    } else if (role === 'schedule_contact') {
      bucket.scheduleContacts?.push(classifiedNote(member, summary, 'schedule_contact'));
    } else if (role === 'uncertain') {
      bucket.pendingClassification?.push(classifiedNote(member, summary, 'uncertain'));
    }
  }
  for (const line of data.procedureNotes ?? []) {
    const summary = plainClauseText(line);
    const index = place(undefined, undefined, summary);
    const member = members[index];
    if (summary !== '' && member && buckets[index]) {
      buckets[index]?.procedureNotices?.push(classifiedNote(member, summary, 'bid_procedure'));
    }
  }
  for (const line of data.scheduleNotes ?? []) {
    const summary = plainClauseText(line);
    const index = place(undefined, undefined, summary);
    const member = members[index];
    if (summary !== '' && member && buckets[index]) {
      buckets[index]?.scheduleContacts?.push(classifiedNote(member, summary, 'schedule_contact'));
    }
  }
  for (const line of data.unclassified ?? []) {
    const summary = plainClauseText(line);
    const index = place(undefined, undefined, summary);
    const member = members[index];
    if (summary !== '' && member && buckets[index]) {
      buckets[index]?.pendingClassification?.push(classifiedNote(member, summary, 'uncertain'));
    }
  }
  return members.map((member, index) => supplementEmptyDimensions(member, buckets[index] ?? {
    rules: [],
    scoring: [],
    format: {},
    requirements: [],
  }));
}

function normalizeModelExtraction(chunk: TenderChunk, value: unknown): ChunkExtraction {
  const parsed = ExtractSchema.safeParse(value);
  const data = parsed.success ? parsed.data : {};
  const rules = (data.rules ?? []).flatMap((rule) => {
    const summary = plainClauseText(rule.summary);
    if (summary === '') {
      return [];
    }
    return [
      {
        sectionId: rule.sectionId?.trim() || chunk.sectionId,
        sectionTitle: rule.sectionTitle?.trim() || chunk.sectionTitle,
        sourceQuote: rule.sourceQuote?.trim() || summary,
        summary,
        severity: rule.severity ?? 'medium',
      },
    ];
  });
  const scoring = (data.scoring ?? []).flatMap((item) => {
    const name = plainClauseText(item.item);
    const criteria = plainClauseText(item.criteria ?? '');
    if (name === '') {
      return [];
    }
    return [
      {
        sectionId: item.sectionId?.trim() || chunk.sectionId,
        sectionTitle: item.sectionTitle?.trim() || chunk.sectionTitle,
        sourceQuote: item.sourceQuote?.trim() || name,
        item: name,
        dimension: item.dimension ?? 'other',
        maxScore: item.maxScore ?? null,
        criteria: criteria || name,
      },
    ];
  });
  const requirements = (data.requirements ?? []).flatMap((item) => {
    const summary = plainClauseText(item.summary);
    if (summary === '') {
      return [];
    }
    const role = resolvedRole(summary, { contentRole: item.contentRole, category: item.category });
    if (role !== 'bid_response') {
      return [];
    }
    return [
      {
        sectionId: item.sectionId?.trim() || chunk.sectionId,
        sectionTitle: item.sectionTitle?.trim() || chunk.sectionTitle,
        sourceQuote: item.sourceQuote?.trim() || summary,
        summary,
        category: item.category && item.category !== 'technical' ? item.category : categoryForLine(summary),
      },
    ];
  });
  const procedureNotices = notesFrom(chunk, [
    ...(data.procedureNotes ?? []),
    ...(data.requirements ?? []).flatMap((item) => {
      const summary = plainClauseText(item.summary);
      return summary !== '' && resolvedRole(summary, { contentRole: item.contentRole, category: item.category }) === 'bid_procedure' ? [summary] : [];
    }),
  ], 'bid_procedure');
  const scheduleContacts = notesFrom(chunk, [
    ...(data.scheduleNotes ?? []),
    ...(data.requirements ?? []).flatMap((item) => {
      const summary = plainClauseText(item.summary);
      return summary !== '' && resolvedRole(summary, { contentRole: item.contentRole, category: item.category }) === 'schedule_contact' ? [summary] : [];
    }),
  ], 'schedule_contact');
  const pendingClassification = notesFrom(chunk, [
    ...(data.unclassified ?? []),
    ...(data.requirements ?? []).flatMap((item) => {
      const summary = plainClauseText(item.summary);
      return summary !== '' && resolvedRole(summary, { contentRole: item.contentRole, category: item.category }) === 'uncertain' ? [summary] : [];
    }),
  ], 'uncertain');
  const notes = (data.formatNotes ?? []).map((note) => note.trim()).filter(Boolean);
  return {
    rules: chunk.dimensions.includes('disqualification') ? rules : [],
    scoring: chunk.dimensions.includes('scoring') ? scoring : [],
    requirements: chunk.dimensions.includes('requirements') ? requirements : [],
    procedureNotices,
    scheduleContacts,
    pendingClassification,
    format: chunk.dimensions.includes('format')
      ? {
          copies: data.copies ?? null,
          binding: data.binding ?? null,
          seal: data.seal ?? null,
          medium: data.medium ?? null,
          notes,
          anchors: notes.map((note) => anchor(chunk, note)),
        }
      : {},
  };
}

async function fail(
  deps: ExtractRequirementsDeps,
  input: ExtractRequirementsInput,
  code: string,
  message: string,
): Promise<ExtractRequirementsOutput> {
  await deps.projects
    .markExtractFailed(input.tenderId, input.workflowRunId, code, message)
    .catch((error: unknown) => {
      console.error(`[tender-workflow] ${databaseFailureNotice(error).message}`, error);
    });
  return {
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status: 'extract_failed',
    errorMessage: message,
  };
}

function skipped(input: ExtractRequirementsInput): ExtractRequirementsOutput {
  return {
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    status: 'skipped',
  };
}

async function report(
  deps: ExtractRequirementsDeps,
  tenderId: string,
  progress: RunProgress,
): Promise<void> {
  await deps.projects.markProgress(tenderId, progress).catch((error: unknown) => {
    console.error(`[tender-workflow] ${databaseFailureNotice(error).message}`, error);
  });
}

function disqualificationFromText(chunk: TenderChunk): ChunkExtraction['rules'] {
  const lines = chunk.text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const rules: ChunkExtraction['rules'] = [];
  const seen = new Set<string>();
  const push = (summary: string, quote: string, severity: 'blocking' | 'high'): void => {
    const key = summary.replace(/\s+/g, '');
    if (key === '' || seen.has(key) || isLayoutNoise(summary, true)) {
      return;
    }
    if (isNoiseRejection(summary) || isNoiseRejection(quote)) {
      return;
    }
    seen.add(key);
    rules.push({
      ...anchor(chunk, quote),
      summary,
      severity,
    });
  };
  let inGroup = false;
  const pendingList: string[] = [];
  const flushList = (): void => {
    const keywordHits = pendingList.filter((item) => /废标|无效|否决|拒绝|拒收|★|实质性/.test(item)).length;
    const acceptRun = pendingList.length >= 5 && keywordHits >= 2;
    for (const item of pendingList) {
      if (acceptRun || isStandaloneRejection(item)) {
        push(clip(item, 80), item, 'blocking');
      }
    }
    pendingList.length = 0;
  };
  for (const line of lines) {
    const plain = line.replace(/^#{1,6}\s+/, '');
    if (/^#{1,6}\s/.test(line)) {
      inGroup = false;
      flushList();
    }
    const cells = tableCells(plain);
    if (cells) {
      inGroup = false;
      flushList();
      const review = reviewRule(cells);
      if (review) {
        push(review.summary, review.quote, 'blocking');
      }
      continue;
    }
    if (isDisqualificationIntro(plain)) {
      inGroup = true;
      flushList();
      continue;
    }
    const listed = listItemBody(plain);
    if (listed && inGroup) {
      push(clip(listed, 80), listed, 'blocking');
      continue;
    }
    if (listed && !inGroup) {
      pendingList.push(listed);
      continue;
    }
    flushList();
    if (isStandaloneRejection(plain)) {
      inGroup = false;
      push(
        clip(plain, 80),
        plain,
        /废标|无效投标|投标无效|无效标|视为无效|作无效|否决|★/.test(plain) ? 'blocking' : 'high',
      );
      continue;
    }
    if (plain !== '') {
      inGroup = false;
    }
  }
  flushList();
  return rules;
}

function scoringFromText(chunk: TenderChunk, lines: string[]): ChunkExtraction['scoring'] {
  const items: ChunkExtraction['scoring'] = [];
  let inScoreTable = false;
  let sectionContext = '';
  for (const line of lines) {
    const cells = tableCells(line);
    if (!cells) {
      if (isPlainScoreLine(line)) {
        items.push({
          ...anchor(chunk, line),
          item: clip(line, 80),
          dimension: scoringDimension(chunk, line),
          maxScore: numberIn(line),
          criteria: clip(line, 480),
        });
      }
      continue;
    }
    if (isScoreHeader(cells)) {
      inScoreTable = true;
      const banner = cells.find((cell) => /因素|部分/.test(cell) && !/^分值$/.test(cell.replace(/\s+/g, '')));
      if (banner) {
        sectionContext = banner;
      }
      continue;
    }
    if (cells.some((cell) => /^(评审因素|评审标准|条款内容|编列内容)$/.test(cell.replace(/\s+/g, ''))) && !isScoreHeader(cells)) {
      inScoreTable = false;
    }
    const scored = scoreItemFromRow(chunk, cells, inScoreTable, sectionContext);
    if (scored) {
      items.push(scored);
    }
  }
  return items;
}

function scoreItemFromRow(
  chunk: TenderChunk,
  cells: string[],
  inScoreTable: boolean,
  sectionContext: string,
): ChunkExtraction['scoring'][number] | undefined {
  let scoreIndex = -1;
  for (let index = 0; index < cells.length; index += 1) {
    if (pureScore(cells[index] ?? '') !== undefined) {
      scoreIndex = index;
    }
  }
  if (scoreIndex < 0) {
    return undefined;
  }
  const rowText = cells.join(' ');
  if (!inScoreTable && !/评分标准|评分因素|评分项目|分值/.test(rowText)) {
    return undefined;
  }
  if (/[□■]/.test(rowText)) {
    return undefined;
  }
  const name = [...cells.slice(0, scoreIndex)].reverse().find((cell) => isFactorName(cell));
  if (!name) {
    return undefined;
  }
  const category = cells.find((cell) => cell !== name && cell.length <= 24 && /评分标准|价格因素|商务因素|技术因素/.test(cell)) ?? sectionContext;
  const score = pureScore(cells[scoreIndex] ?? '');
  const criteria = cells
    .filter((cell, index) => index !== scoreIndex && cell !== name && cell !== category && cell.length >= 8)
    .sort((left, right) => right.length - left.length)[0] ?? name;
  return {
    ...anchor(chunk, `${name} ${score ?? ''}分`),
    item: clip(name, 80),
    dimension: scoringDimension(chunk, name, `${sectionContext}\n${category}`),
    maxScore: score ?? null,
    criteria: clip(criteria, 480),
  };
}

function reviewRule(cells: string[]): { summary: string; quote: string } | undefined {
  const categoryIndex = cells.findIndex((cell) => /^(形式评审标准|资格评审标准|响应性评审标准|符合性评审标准)$/.test(cell.replace(/\s+/g, '')));
  if (categoryIndex < 0) {
    return undefined;
  }
  const name = cells.slice(categoryIndex + 1).find((cell) => isReviewFactor(cell));
  if (!name) {
    return undefined;
  }
  const criteria = cells
    .filter((cell) => cell !== name && !isClauseId(cell) && !/评审标准$/.test(cell.replace(/\s+/g, '')))
    .sort((left, right) => right.length - left.length)[0];
  if (!criteria || criteria.length < 6) {
    return undefined;
  }
  return {
    summary: clip(`${name}：${criteria}`, 80),
    quote: `${name}：${criteria}`,
  };
}

function tableCells(line: string): string[] | undefined {
  if (!line.includes('|')) {
    return undefined;
  }
  let cells = line.split('|').map((cell) => cell.trim());
  if (cells[0] === '') {
    cells.shift();
  }
  if (cells.length > 0 && cells[cells.length - 1] === '') {
    cells.pop();
  }
  cells = cells
    .map((cell) => cell.replace(/\*/g, '').trim())
    .filter((cell) => cell !== '' && !/^[-:]+$/.test(cell));
  const collapsed: string[] = [];
  for (const cell of cells) {
    if (collapsed[collapsed.length - 1] !== cell) {
      collapsed.push(cell);
    }
  }
  return collapsed.length >= 2 ? collapsed : undefined;
}

function listItemBody(line: string): string | undefined {
  const paren = /^(?:[-*]\s+)?[（(]\d+[）)]\s*(.+)$/.exec(line);
  if (paren?.[1] && paren[1].trim().length >= 6) {
    return paren[1].trim();
  }
  const bullet = /^[-*]\s+\d+\s*[.、．]?\s*(.+)$/.exec(line);
  if (bullet?.[1]) {
    const body = bullet[1].trim();
    if (body.length >= 6 && !/^\d/.test(body)) {
      return body;
    }
  }
  const enumerated = /^\d+[、．]\s*(.+)$/.exec(line);
  if (enumerated?.[1] && enumerated[1].trim().length >= 6) {
    return enumerated[1].trim();
  }
  return undefined;
}

function isDisqualificationIntro(line: string): boolean {
  return /下列|如下|以下/.test(line)
    && /无效|否决|废标|拒绝|拒收/.test(line)
    && /情形|情况|条款|之一/.test(line)
    && /[：:]\s*$/.test(line);
}

function partitionRequirements(
  requirements: ChunkExtraction['requirements'],
  rules: ChunkExtraction['rules'],
  scoring: ChunkExtraction['scoring'],
): Pick<ChunkExtraction, 'requirements' | 'procedureNotices' | 'scheduleContacts' | 'pendingClassification'> {
  const claimed = new Set([
    ...rules.flatMap((rule) => [clauseKey(rule.summary), clauseKey(rule.sourceQuote)]),
    ...scoring.flatMap((item) => [clauseKey(item.item), clauseKey(item.criteria)]),
  ]);
  const kept: ChunkExtraction['requirements'] = [];
  const procedureNotices: ClassifiedNote[] = [];
  const scheduleContacts: ClassifiedNote[] = [];
  const pendingClassification: ClassifiedNote[] = [];
  for (const item of requirements) {
    const key = clauseKey(item.summary);
    if (key === '' || claimed.has(key) || isScoringMethod(item.summary)) {
      continue;
    }
    const role = resolvedRole(item.summary, { category: item.category });
    const note = {
      sectionId: item.sectionId,
      sectionTitle: item.sectionTitle,
      sourceQuote: item.sourceQuote,
      summary: item.summary,
      contentRole: role,
    };
    if (role === 'bid_response' && isRespondableShape(item.summary)) {
      kept.push({
        ...item,
        category: item.category === 'technical' ? categoryForLine(item.summary) : item.category,
      });
    } else if (role === 'bid_procedure') {
      procedureNotices.push(note);
    } else if (role === 'schedule_contact') {
      scheduleContacts.push(note);
    } else if (role === 'uncertain') {
      pendingClassification.push(note);
    }
  }
  return { requirements: kept, procedureNotices, scheduleContacts, pendingClassification };
}

function mergeNotes(...groups: Array<ClassifiedNote[] | undefined>): ClassifiedNote[] {
  const seen = new Set<string>();
  const notes: ClassifiedNote[] = [];
  for (const group of groups) {
    for (const note of group ?? []) {
      const key = `${note.contentRole}:${clauseKey(note.summary)}`;
      if (clauseKey(note.summary) === '' || seen.has(key)) {
        continue;
      }
      seen.add(key);
      notes.push(note);
    }
  }
  return notes;
}

function classifiedNote(chunk: TenderChunk, summary: string, contentRole: ContentRole): ClassifiedNote {
  return { ...anchor(chunk, summary), summary: clip(summary, 120), contentRole };
}

function notesFrom(chunk: TenderChunk, lines: string[], contentRole: ContentRole): ClassifiedNote[] {
  return lines
    .map((line) => plainClauseText(line))
    .filter((line) => line !== '')
    .map((line) => classifiedNote(chunk, line, contentRole));
}

function categoryForLine(text: string): RequirementItem['category'] {
  const found = placementsOf(text);
  if (found.includes('personnel')) {
    return 'personnel';
  }
  if (found.includes('service')) {
    return 'service';
  }
  if (found.includes('commercial')) {
    return 'commercial';
  }
  return 'technical';
}

function placementsOf(text: string): Array<RequirementItem['category']> {
  const plain = plainClauseText(text);
  const found: Array<RequirementItem['category']> = [];
  if (/技术|参数|规格|性能|配置|功能|接口|设备|服务器|机柜|电源|产品/.test(plain)) {
    found.push('technical');
  }
  if (/商务|报价|付款|交货|交付|合同|价格|发票/.test(plain)) {
    found.push('commercial');
  }
  if (/售后|服务(?!器)|培训|质保|保修|实施|运维/.test(plain)) {
    found.push('service');
  }
  if (/资格|资质|业绩|人员|项目经理|建造师|证书|社保/.test(plain)) {
    found.push('personnel');
  }
  return found;
}

/** 模型没标用途时，用结构词判断。流程、时间和装订优先于正文归类。 */
export function resolvedRole(
  text: string,
  hint?: { contentRole?: ContentRole; category?: RequirementItem['category'] },
): ContentRole {
  const plain = plainClauseText(text);
  const keyword = keywordRole(plain);
  if (keyword) {
    return keyword;
  }
  if (hint?.contentRole && hint.contentRole !== 'bid_response' && hint.contentRole !== 'uncertain') {
    return hint.contentRole;
  }
  const placements = placementsOf(plain);
  if (placements.length > 0 && isRespondableShape(plain)) {
    return 'bid_response';
  }
  if (isRespondableShape(plain) && /(?:下列|如下|以下).+[：:]/.test(plain)) {
    return 'bid_response';
  }
  return 'uncertain';
}

/** 封面、目录、法律依据、报名缴费、开标时间这类整章不送模型。废标和评分仍送模型。 */
export function chunkNeedsModel(chunk: TenderChunk): boolean {
  if (chunk.dimensions.includes('disqualification') || chunk.dimensions.includes('scoring')) {
    return true;
  }
  return modelRequirementLines(chunk.text).length > 0;
}

/** 格式章里若夹着需要模型判断的约束句，补上需求维度，避免这一批的返回结构把需求丢掉。 */
export function chunkForModel(chunk: TenderChunk): TenderChunk {
  if (chunk.dimensions.includes('requirements') || modelRequirementLines(chunk.text).length === 0) {
    return chunk;
  }
  return { ...chunk, dimensions: [...chunk.dimensions, 'requirements'] };
}

function modelRequirementLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && !isContentsLine(line) && isRespondableShape(line))
    .filter((line) => {
      const role = keywordRole(plainClauseText(line));
      return role === undefined || role === 'scoring' || role === 'disqualification';
    });
}

function isContentsLine(text: string): boolean {
  const compact = plainClauseText(text).replace(/\s+/g, '');
  if (/[·.…]{2,}\d+$/.test(compact)) {
    return true;
  }
  return /第.{1,12}[章节]/.test(compact) && /\d{1,4}$/.test(compact) && !/[。；！？]/.test(compact);
}

function keywordRole(text: string): ContentRole | undefined {
  const plain = plainClauseText(text).trim();
  if (plain === '' || isScalarClause(plain) || isLayoutNoise(plain) || isListLeadIn(plain)) {
    return 'fragment';
  }
  if (/登录|报名|购标|购买招标文件|购买标书|缴纳|缴费|平台使用费|数字证书|下载招标文件|获取招标文件|交易平台|电子交易平台|供应商注册|完成注册|进行注册|\bCA\b/.test(plain)) {
    return 'bid_procedure';
  }
  if (/开标时间|开标地点|投标截止|递交截止|联系人|联系电话|联系地址|电子邮箱|质疑截止|答疑/.test(plain)) {
    return 'schedule_contact';
  }
  if (/装订|签章|密封|正本|副本|电子投标文件|U盘|份数/.test(plain)) {
    return 'submission_format';
  }
  if (isScoringMethod(plain) || /评分办法|评分标准|计分/.test(plain)) {
    return 'scoring';
  }
  if (/无效投标|废标|否决投标|按无效处理/.test(plain)) {
    return 'disqualification';
  }
  if (/我单位承诺|本招标文件的解释|招标人保留/.test(plain)) {
    return 'boilerplate';
  }
  if (/^根据《|本办法所称|是指/.test(plain)) {
    return 'background';
  }
  return undefined;
}

function clauseKey(text: string): string {
  return plainClauseText(text).replace(/\s+/g, '');
}

function isScoringMethod(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  return /评标基准价|偏差率|满分\d|得\d+(?:\.\d+)?分|扣除\d+(?:\.\d+)?分/.test(compact);
}

function mergeRules(
  modelRules: ChunkExtraction['rules'],
  fallbackRules: ChunkExtraction['rules'],
  enabled: boolean,
): ChunkExtraction['rules'] {
  if (!enabled) {
    return modelRules;
  }
  const modelClean = modelRules.filter((rule) => !isNoiseRejection(rule.summary) && !isNoiseRejection(rule.sourceQuote));
  return modelClean.length > 0 ? modelClean : fallbackRules;
}

function isNoiseRejection(line: string): boolean {
  const compact = line.replace(/\s+/g, '').replace(/\*/g, '');
  if (/我单位承诺|我方承诺|投标人承诺|承诺诚实守信/.test(compact)) {
    return true;
  }
  if (/可能导致投标无效|有可能导致投标无效/.test(compact)) {
    return true;
  }
  if (/评标委员会不得|不得将招标文件未明确/.test(compact)) {
    return true;
  }
  return /无效投标情形$/.test(compact) && compact.length <= 24;
}

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_match, digits: string) => String.fromCodePoint(Number(digits)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&amp;/gi, '&');
}

export function plainClauseText(text: string): string {
  const decoded = decodeHtmlEntities(text);
  if ((decoded.match(/\|/g) ?? []).length >= 2) {
    const cells = decoded
      .split('|')
      .map((cell) => cell.replace(/[*#`_]+/g, '').trim())
      .filter((cell) => cell !== '' && !/^[-:]+$/.test(cell));
    const substantive = cells.filter((cell) => cell.length > 12 || /[。；！？]/.test(cell));
    return (substantive.length > 0 ? substantive : cells).join(' ').replace(/\s+/g, ' ').trim();
  }
  return decoded.replace(/[*#`_]+/g, '').replace(/\s+/g, ' ').trim();
}

const REQUIREMENT_ACTION = /应|须|不得|必须|禁止|提供|具备|满足|不少于|不低于|不高于|不超过|签订|订立|响应|承诺|支持|确保|达到|符合|采用|配置|包括|负责|完成|持有|取得|保证/;

/** 纯编号、电话、日期、页码、金额和证件号不能单独成为需求。 */
export function isScalarClause(text: string): boolean {
  const compact = plainClauseText(text).replace(/\s+/g, '');
  if (compact === '') {
    return true;
  }
  if (/^第\d+页$/.test(compact)) {
    return true;
  }
  if (/^(?:人民币|￥|¥)?\d+(?:\.\d+)?(?:万元|亿元|元|万|亿)$/.test(compact)) {
    return true;
  }
  if (/^[¥￥]?\d+(?:\.\d+)?$/.test(compact)) {
    return true;
  }
  if (/^\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?$/.test(compact)) {
    return true;
  }
  if (/^1[3-9]\d{9}$/.test(compact) || /^0\d{2,3}-?\d{7,8}$/.test(compact)) {
    return true;
  }
  if (/^\d{17}[\dXx]$/.test(compact) || /^[0-9A-Z]{18}$/.test(compact)) {
    return true;
  }
  const digits = compact.replace(/\D/g, '');
  return digits.length >= 6 && /^[\d\-—]+$/.test(compact);
}

/** 「下列情形之一：」这类只有开头、没有具体条目的句子不能单独成为需求。 */
export function isListLeadIn(text: string): boolean {
  const plain = plainClauseText(text).trim();
  return /[：:]\s*$/.test(plain) && /(?:下列|如下|以下)/.test(plain);
}

function isRespondableShape(text: string): boolean {
  const plain = plainClauseText(text).trim();
  if (plain === '' || isScalarClause(plain) || isLayoutNoise(plain) || isListLeadIn(plain) || !REQUIREMENT_ACTION.test(plain)) {
    return false;
  }
  const residue = plain.replace(new RegExp(REQUIREMENT_ACTION.source, 'g'), '').replace(/[^\u4e00-\u9fff]/g, '');
  return residue.length >= 2;
}

/** 需求要同时有对象、约束，并且能归到技术、商务、资格或服务。 */
export function isRespondableRequirement(text: string): boolean {
  return isRespondableShape(text) && resolvedRole(text) === 'bid_response';
}

function isTableSeparator(line: string): boolean {
  const cells = line.split('|').map((cell) => cell.trim()).filter((cell) => cell !== '');
  return line.includes('|') && cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function claimsListTail(line: string, claimed: Set<string>): boolean {
  const tail = line.includes('：') ? line.slice(line.lastIndexOf('：') + 1) : '';
  return tail !== '' && claimed.has(clauseKey(tail));
}

function attachMissingListItems(
  model: ChunkExtraction['requirements'],
  fallback: ChunkExtraction['requirements'],
): ChunkExtraction['requirements'] {
  const covered = (candidate: string): boolean => {
    const right = clauseKey(candidate);
    return model.some((item) => {
      const left = clauseKey(item.summary);
      return left !== '' && right !== '' && (left === right || left.includes(right) || right.includes(left));
    });
  };
  const extra = fallback.filter((item) => /(?:下列|如下|以下)/.test(item.summary) && !covered(item.summary));
  return [...model, ...extra];
}

function requirementCandidates(lines: string[]): string[] {
  const candidates: string[] = [];
  let headers: string[] | null = null;
  let leadIn: string | null = null;
  for (const line of lines) {
    if (!line.includes('|')) {
      headers = null;
      const plain = plainClauseText(line);
      if (isListLeadIn(plain)) {
        leadIn = plain.replace(/[：:]\s*$/, '');
        continue;
      }
      const listed = listItemBody(plain);
      if (leadIn && listed) {
        candidates.push(`${leadIn}：${listed}`);
        continue;
      }
      leadIn = null;
      candidates.push(line);
      continue;
    }
    leadIn = null;
    if (isTableSeparator(line)) {
      continue;
    }
    const cells = tableCells(line);
    if (!cells) {
      continue;
    }
    const headerRow = cells.every((cell) => cell.length <= 12 && !REQUIREMENT_ACTION.test(cell));
    if (!headers || headerRow) {
      headers = cells;
      continue;
    }
    const composed = composeTableRow(headers, cells);
    if (composed !== '') {
      candidates.push(composed);
    }
  }
  return candidates;
}

function composeTableRow(headers: string[], cells: string[]): string {
  const paired = cells
    .map((cell, index) => ({
      header: headers[index]?.replace(/\s+/g, '') ?? '',
      value: cell.trim(),
    }))
    .filter((item) => item.value !== '');
  if (!paired.some((item) => !isScalarClause(item.value))) {
    return '';
  }
  return paired
    .map((item) => (item.header !== '' && item.header !== item.value ? `${item.header}：${item.value}` : item.value))
    .join('，');
}

export function isLayoutNoise(text: string, keepShortClause = false): boolean {
  if (text.trim() === '' || isTableFragment(text) || isWrappedAside(text)) {
    return true;
  }
  return keepShortClause ? false : isHeadingFragment(text);
}

function isWrappedAside(text: string): boolean {
  let body = text.trim();
  let wrapped = false;
  for (let index = 0; index < 3; index += 1) {
    const next = body.replace(/^(?:[*_]+)\s*/, '').replace(/\s*(?:[*_]+)$/, '');
    if (next === body) {
      break;
    }
    wrapped = true;
    body = next.trim();
  }
  if (/^[（(]([\s\S]*)[）)]$/.test(body) && !/^[（(]\d+/.test(body)) {
    return true;
  }
  if (!wrapped) {
    return false;
  }
  const label = /^(.{1,6}?)[：:]/.exec(body);
  return Boolean(label?.[1] && label[1].trim().length <= 6 && !/[。；！？，、]/.test(label[1]));
}

export function isHeadingFragment(text: string): boolean {
  const plain = plainClauseText(text);
  if (plain === '' || isBlankField(plain)) {
    return true;
  }
  if (/[。；！？，、]/.test(plain)) {
    return false;
  }
  if (/应|须|不得|必须|提供|具备|满足|不少于|不低于|签订|订立|响应|承诺/.test(plain) && plain.length >= 8) {
    return false;
  }
  return plain.length <= 16;
}

function isBlankField(text: string): boolean {
  const match = /^(.{1,16}?)[：:]\s*(.*)$/.exec(text);
  const label = match?.[1]?.trim() ?? '';
  if (label === '' || /[。；！？，、]/.test(label)) {
    return false;
  }
  if (/应|须|不得|必须|提供|具备|满足|不少于|不低于|签订|订立|响应|承诺/.test(label) && label.length >= 8) {
    return false;
  }
  const value = match?.[2]?.replace(/[\s_—－\-·.。（）()]/g, '') ?? '';
  return value.length <= 4;
}

export function isTableFragment(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0 || !lines.every((line) => (line.match(/\|/g) ?? []).length >= 2)) {
    return false;
  }
  const cells = lines.flatMap((line) =>
    line.split('|').map((cell) => cell.trim()).filter((cell) => cell !== '' && !/^[-:]+$/.test(cell)),
  );
  if (cells.length === 0) {
    return true;
  }
  return cells.every((cell) => cell.replace(/[*#`_]+/g, '').trim().length <= 12 && !/[。；！？]/.test(cell));
}

function isScoreCaption(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  return /本表满分|满分\d+分/.test(compact) || /评分标准[（(]/.test(compact);
}

function isStandaloneRejection(line: string): boolean {
  return line.length >= 8
    && line.length <= 220
    && /废标|无效投标|投标无效|无效标|视为无效|作无效|应当否决|有权否决|将作为否决|否决其/.test(line);
}

function isScoreHeader(cells: string[]): boolean {
  return cells.some((cell) => /^(分值|分数|满分)$/.test(cell.replace(/\s+/g, '')));
}

function pureScore(cell: string): number | undefined {
  const match = /^(\d{1,3})(?:分)?$/.exec(cell.replace(/\s+/g, ''));
  if (!match?.[1]) {
    return undefined;
  }
  const value = Number(match[1]);
  return value > 0 && value <= 100 ? value : undefined;
}

function isClauseId(cell: string): boolean {
  return /^\d+(?:\.\d+)+(?:（\d+）|\(\d+\))?$/.test(cell.replace(/\s+/g, ''));
}

function isFactorName(cell: string): boolean {
  const compact = cell.replace(/\s+/g, '');
  if (compact.length < 2 || compact.length > 40 || /^\d+$/.test(compact) || isClauseId(cell)) {
    return false;
  }
  if (/^(序号|条款号|分值|分数|满分|评分因素|评分项目|评审因素|评分标准|客观分|主观分|合计|类别)$/.test(compact)) {
    return false;
  }
  return !/评分标准$/.test(compact) && !/^第[一二三四五六七八九十\d]+部分/.test(compact) && !/[□■]/.test(cell);
}

function isReviewFactor(cell: string): boolean {
  const compact = cell.replace(/\s+/g, '');
  return compact.length >= 2
    && compact.length <= 30
    && !/^\d+$/.test(compact)
    && !isClauseId(cell)
    && !/^(评审因素|评审标准|条款号|条款内容|编列内容)$/.test(compact);
}

function isPlainScoreLine(line: string): boolean {
  return !line.includes('|')
    && line.length <= 80
    && !/不得分包|见评审办法|见前附表|本表满分/.test(line)
    && !/评分标准[（(]/.test(line)
    && /\d+(?:\.\d+)?\s*分(?![值数别])/.test(line);
}

function scoringDimension(
  chunk: TenderChunk,
  name: string,
  context = '',
): 'commercial' | 'technical' | 'price' | 'other' {
  const text = `${chunk.breadcrumb}\n${chunk.sectionTitle}\n${context}\n${name}`;
  if (/价格|报价/.test(text)) {
    return 'price';
  }
  if (/商务/.test(text)) {
    return 'commercial';
  }
  if (/技术/.test(text)) {
    return 'technical';
  }
  return 'technical';
}

function anchor(chunk: TenderChunk, quote: string): SourceAnchor {
  return {
    sectionId: chunk.sectionId,
    sectionTitle: chunk.sectionTitle,
    sourceQuote: clip(quote, 180),
  };
}

function clip(text: string, max: number): string {
  const compact = decodeHtmlEntities(text).replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function numberIn(text: string): number | null {
  const match = /(\d+(?:\.\d+)?)\s*分/.exec(text);
  return match?.[1] ? Number(match[1]) : null;
}

function pad(index: number): string {
  return String(index + 1).padStart(3, '0');
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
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

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('步骤二提取超时')), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}
