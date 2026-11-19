/**
 * 文件：steps.ts
 * 职责：标书分析的四个 workflow 步骤，以及分组/判断提示词。
 * 数据流：DOCX → 块 → 分组 → 逐组判断 → 统计/落盘。
 */
import type { Agent } from '@mastra/core/agent';
import { createStep } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  GroupDecisionSchema,
  type BidAnalysisResult,
  type GroupDecision,
} from '../../shared/contracts';
import type { AppConfig } from '../config';
import type { RunRegistry } from '../state';
import type { SuperdocApi, SuperdocBlock } from '../superdoc';
import { buildJudgeInputs, normalizeGroups } from './grouping';
import {
  GroupDecisionListSchema,
  GroupingOutputSchema,
  JudgeInputSchema,
  JudgeOutputSchema,
  ParseOutputSchema,
  WorkflowInputSchema,
  WorkflowOutputSchema,
  type JudgeInput,
  type JudgeOutput,
  type ParseOutput,
  type RawGroup,
  type WorkflowInput,
} from './schemas';

/** 分组阶段的系统提示词。 */
export const GROUPING_SYSTEM_PROMPT = `你是投标文件结构分析助手。你会收到从 DOCX 提取的顶层块 JSON 列表。

任务：按照文档原始顺序，把块分组成语义章节。

硬性规则：
1. 只能使用给定的 nodeId，不得编造 ID。
2. 每个块必须恰好属于一个分组；不得遗漏；不得重复；不得返回空分组。
3. 保持文档顺序；分组必须是连续的块。
4. 优先按标题、编号和章节结构分组；没有标题时按主题分组。
5. 每组标题简洁（不超过 30 个汉字），能概括该组内容。
6. 不要输出解释性文字，只输出符合 schema 的 JSON。`;

/** 判断阶段的系统提示词。 */
export const JUDGE_SYSTEM_PROMPT = `你是投标文件评审专家。你会收到招标要求和投标文件中的一个分组内容。

任务：判断该分组需要哪一种操作：
- modify：已有内容，但与招标要求不符、不充分或需要改写；
- fill：该分组缺失、为空、仍是占位符（如“待填写”“×××”“TBD”），需要补充内容；
- noop：内容已经满足招标要求，无需改动。

规则：
1. 判断必须基于给出的招标要求与分组文本，不得臆测未提供的内容。
2. reason 要具体说明判断依据。
3. matchedRequirements 列出与该组相关的招标要求原文或摘要；没有则返回空数组。
4. suggestions 给出可执行的修改/补全建议；noop 时返回空数组。
5. 不要输出改写后的全文，只输出判断结果。
6. 只输出符合 schema 的 JSON。`;

/** 数据流：整篇块 → JSON 大纲（text 原样），一次性交给分组 LLM。 */
export function buildGroupingPrompt(blocks: SuperdocBlock[]): string {
  const outline = blocks.map((block) => ({
    nodeId: block.nodeId,
    nodeType: block.nodeType,
    ...(block.headingLevel !== undefined
      ? { headingLevel: block.headingLevel }
      : {}),
    ...(block.numbering ? { numbering: block.numbering } : {}),
    text: block.text ?? block.textPreview ?? '',
  }));

  return [
    '请对整个文档的块分组。',
    '输出格式：{"groups":[{"title":"分组标题","blockIds":["nodeId1","nodeId2"]}]}',
    '块列表 JSON：',
    JSON.stringify(outline),
  ].join('\n\n');
}

/** 数据流：招标要求 + 单个分组 → 判断提示词；不要求输出改写全文。 */
export function buildJudgePrompt(input: {
  requirements: string;
  title: string;
  text: string;
  blockIds: string[];
}): string {
  return [
    `招标要求：\n${input.requirements.trim()}`,
    `当前分组：${input.title}`,
    `块 ID：${input.blockIds.join(', ')}`,
    `分组内容：\n${input.text.trim() || '（该分组没有可读文本）'}`,
    '请输出 {"action":"modify|fill|noop","reason":"...","matchedRequirements":["..."],"suggestions":["..."]}。',
  ].join('\n\n');
}

/* ------------------------------------------------------------------ */
/* parse-document                                                      */
/* ------------------------------------------------------------------ */

/** parse-document 步骤的依赖。 */
export interface ParseDocumentDeps {
  runs: RunRegistry;
  superdocApi: SuperdocApi;
}

/**
 * 数据流：DOCX 路径 → SuperDoc `blocks.list({ includeText: true })`
 * → SDK 原始 block 数组。
 *
 * 这里原样透传：不改 ordinal、不重命名 numbering.marker、不 trim、
 * 不过滤空块，保证后续分组/判断看到的就是 SDK 返回的数据。
 */
export function createParseDocumentStep(deps: ParseDocumentDeps) {
  const { runs, superdocApi } = deps;

  return createStep({
    id: 'parse-document',
    description: '使用 SuperDoc SDK 解析 DOCX 顶层块',
    inputSchema: WorkflowInputSchema,
    outputSchema: ParseOutputSchema,
    execute: async ({ inputData }) => {
      const { runId, documentId, documentPath, requirements } = inputData;
      runs.emit(runId, {
        type: 'step_started',
        message: '正在解析文档…',
      });

      // 数据流：文件 → SDK 原始 block JSON，直接进入 workflow。
      const result = await superdocApi.readBlocks(documentPath, {
        includeText: true,
      });
      const blocks = result.blocks;

      if (blocks.length === 0) {
        throw new Error('文档中没有可分析的文本块。');
      }

      runs.emit(runId, {
        type: 'step_completed',
        message: `解析完成：${blocks.length} 个块`,
      });

      return { runId, documentId, requirements, blocks };
    },
  });
}

/* ------------------------------------------------------------------ */
/* group-blocks                                                        */
/* ------------------------------------------------------------------ */

/** group-blocks 步骤的依赖。 */
export interface GroupBlocksDeps {
  runs: RunRegistry;
  groupingAgent: Agent;
  config: Pick<AppConfig, 'maxGroupChars'>;
}

const JudgeInputListSchema = z.array(JudgeInputSchema);

/** 调用分组 LLM；失败重试一次，仍失败则抛错。 */
async function generateGroups(
  agent: Agent,
  prompt: string,
): Promise<RawGroup[]> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await agent.generate(prompt, {
        structuredOutput: { schema: GroupingOutputSchema },
      });
      const groups = response.object?.groups ?? [];
      if (groups.length === 0) {
        throw new Error('LLM 未返回任何分组结果。');
      }
      return groups;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * 数据流：SDK 原始 SuperdocBlock[] → 整篇一次 LLM 分组 → 严格校验 → JudgeInput[]。
 */
export function createGroupBlocksStep(deps: GroupBlocksDeps) {
  const { runs, groupingAgent, config } = deps;

  return createStep({
    id: 'group-blocks',
    description: '让 LLM 按章节/语义对文档块分组',
    inputSchema: ParseOutputSchema,
    outputSchema: JudgeInputListSchema,
    execute: async ({ inputData }) => {
      const { runId, requirements } = inputData;
      const blocks = inputData.blocks as SuperdocBlock[];
      runs.emit(runId, { type: 'step_started', message: '正在分组…' });

      // 数据流：整篇 block list 一次性交给 LLM；不合法直接终止。
      const rawGroups: RawGroup[] = await generateGroups(
        groupingAgent,
        buildGroupingPrompt(blocks),
      );

      // 数据流：LLM 原始分组 → 严格校验/排序后的 GroupPlan。
      const groups = normalizeGroups(blocks, rawGroups);
      const judgeInputs = buildJudgeInputs(groups, {
        runId,
        requirements,
        maxChars: config.maxGroupChars,
      });

      runs.emit(runId, {
        type: 'step_completed',
        message: `分组完成：${groups.length} 组`,
      });

      return judgeInputs;
    },
  });
}

/* ------------------------------------------------------------------ */
/* judge-group                                                         */
/* ------------------------------------------------------------------ */

/** judge-group 步骤的依赖。 */
export interface JudgeGroupDeps {
  runs: RunRegistry;
  judgeAgent: Agent;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 调用判断 LLM；失败重试一次。 */
async function generateDecision(
  agent: Agent,
  input: JudgeInput,
): Promise<JudgeOutput> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await agent.generate(buildJudgePrompt(input), {
        structuredOutput: { schema: JudgeOutputSchema },
      });
      return {
        action: response.object.action,
        reason: response.object.reason,
        matchedRequirements: response.object.matchedRequirements ?? [],
        suggestions: response.object.suggestions ?? [],
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * 数据流：单个 JudgeInput → LLM 判断 → GroupDecision（服务端补齐组元数据）。
 * 单组失败降级为 noop + error，不中断整个 workflow。
 */
export function createJudgeGroupStep(deps: JudgeGroupDeps) {
  const { runs, judgeAgent } = deps;

  return createStep({
    id: 'judge-group',
    description: '判断一个分组需要 modify / fill / noop',
    inputSchema: JudgeInputSchema,
    outputSchema: GroupDecisionSchema,
    execute: async ({ inputData }) => {
      const { runId, groupId, title, blockIds } = inputData;
      runs.emit(runId, {
        type: 'group_started',
        message: `正在判断：${title}…`,
      });

      try {
        const output = await generateDecision(judgeAgent, inputData);
        const decision: GroupDecision = {
          groupId,
          title,
          blockIds,
          action: output.action,
          reason: output.reason,
          matchedRequirements: output.matchedRequirements,
          suggestions: output.suggestions,
        };

        runs.emit(runId, {
          type: 'group_completed',
          message: `判断完成：${title} → ${decision.action}`,
        });
        return decision;
      } catch (error) {
        const message = errorMessage(error);
        runs.emit(runId, {
          type: 'warning',
          message: `判断失败：${title}（${message}）`,
        });

        return {
          groupId,
          title,
          blockIds,
          action: 'noop' as const,
          reason: `判断失败：${message}`,
          matchedRequirements: [],
          suggestions: [],
          error: message,
        };
      }
    },
  });
}

/* ------------------------------------------------------------------ */
/* finalize                                                            */
/* ------------------------------------------------------------------ */

/** finalize 步骤的依赖。 */
export interface FinalizeDeps {
  runs: RunRegistry;
}

/**
 * 数据流：GroupDecision[] → 统计 → BidAnalysisResult → 落盘。
 */
export function createFinalizeStep(deps: FinalizeDeps) {
  const { runs } = deps;

  return createStep({
    id: 'finalize',
    description: '统计决策并持久化分析结果',
    inputSchema: GroupDecisionListSchema,
    outputSchema: WorkflowOutputSchema,
    execute: async ({ inputData, getInitData }) => {
      const decisions = inputData;
      const init = getInitData<WorkflowInput>();

      const counts = { modify: 0, fill: 0, noop: 0 };
      for (const decision of decisions) {
        counts[decision.action] += 1;
      }

      const result: BidAnalysisResult = {
        runId: init.runId,
        documentId: init.documentId,
        startedAt:
          runs.get(init.runId)?.startedAt ?? new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        counts,
        decisions,
      };

      // 先发完成事件再落盘，保证订阅者能看到最后一条状态。
      runs.emit(init.runId, {
        type: 'step_completed',
        message: `分析完成：共 ${decisions.length} 组（修改 ${counts.modify} / 填充 ${counts.fill} / 不动 ${counts.noop}）`,
      });

      // 结果落盘由 RunRegistry 负责；写失败会让 workflow 失败。
      await runs.finish(init.runId, result);

      return result;
    },
  });
}
