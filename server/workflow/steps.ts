/**
 * 文件：steps.ts
 * 职责：标书分析的两个 workflow 步骤（解析、分组）与分组提示词。
 * 数据流：DOCX → blocks.json → LLM 分组 → groups.json。
 */
import path from 'node:path';
import type { Agent } from '@mastra/core/agent';
import { createStep } from '@mastra/core/workflows';
import type { GroupingResult } from '../../shared/contracts';
import type { RunRegistry } from '../state';
import { writeJsonAtomic } from '../state';
import type { SuperdocApi, SuperdocBlock } from '../superdoc';
import { normalizeGroups } from './grouping';
import {
  GroupingOutputSchema,
  ParseOutputSchema,
  WorkflowInputSchema,
  WorkflowOutputSchema,
  type ParseOutput,
  type RawGroup,
} from './schemas';

/** 分组阶段的系统提示词。 */
export const GROUPING_SYSTEM_PROMPT = `你是投标文件结构分析助手。你会收到从 DOCX 提取的顶层块 JSON 列表。

任务：按照文档原始顺序，把块分组成语义章节。

硬性规则：
1. 只能使用给定的 ordinal 和 nodeId，不得编造。
2. 每个块必须恰好属于一个分组；不得遗漏；不得重复；不得返回空分组。
3. 保持文档顺序；分组必须是连续的块。
4. 优先按标题、编号和章节结构分组；没有标题时按主题分组。
5. 每组标题简洁（不超过 30 个汉字），能概括该组内容。
6. 不要输出解释性文字，只输出符合 schema 的 JSON。`;

/** 数据流：整篇块 → JSON 大纲（ordinal/text 原样），一次性交给分组 LLM。 */
export function buildGroupingPrompt(blocks: SuperdocBlock[]): string {
  const outline = blocks.map((block) => ({
    ordinal: block.ordinal,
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
    '输出格式：{"groups":[{"title":"分组标题", "blockIds":["nodeId1","nodeId2"]}]}',
    '块列表 JSON：',
    JSON.stringify(outline),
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
 * 不过滤空块，保证后续分组看到的就是 SDK 返回的数据。
 */
export function createParseDocumentStep(deps: ParseDocumentDeps) {
  const { runs, superdocApi } = deps;

  return createStep({
    id: 'parse-document',
    description: '使用 SuperDoc SDK 解析 DOCX 顶层块',
    inputSchema: WorkflowInputSchema,
    outputSchema: ParseOutputSchema,
    execute: async ({ inputData }) => {
      const { runId, documentId, documentPath, originalName } = inputData;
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

      // 数据流：SDK 原始解析结果 → data/documents/{documentId}/blocks.json。
      const blocksPath = path.join(path.dirname(documentPath), 'blocks.json');
      await writeJsonAtomic(blocksPath, result);

      runs.emit(runId, {
        type: 'step_completed',
        message: `解析完成：${blocks.length} 个块（blocks.json 已保存）`,
      });

      return { runId, documentId, documentPath, originalName, blocks };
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
}

/** 向分组 LLM 请求原始 block 分组；失败重试一次，仍失败则抛错。 */
async function generateBlockGroups(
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
 * 数据流：SDK 原始 SuperdocBlock[] → 整篇一次 LLM 分组 → 严格校验
 * → groups.json → GroupingResult。
 */
export function createGroupBlocksStep(deps: GroupBlocksDeps) {
  const { runs, groupingAgent } = deps;

  return createStep({
    id: 'group-blocks',
    description: '让 LLM 按章节/语义对文档块分组并落盘',
    inputSchema: ParseOutputSchema,
    outputSchema: WorkflowOutputSchema,
    execute: async ({ inputData }) => {
      const { runId, documentId, documentPath, originalName } = inputData;
      const blocks = inputData.blocks as SuperdocBlock[];
      runs.emit(runId, { type: 'step_started', message: '正在分组…' });

      // 数据流：整篇 block list 一次性交给 LLM；不合法直接终止。
      const rawGroups: RawGroup[] = await generateBlockGroups(
        groupingAgent,
        buildGroupingPrompt(blocks),
      );

      // 数据流：LLM 原始分组 → 严格校验/排序后的 GroupPlan。
      const groups = normalizeGroups(blocks, rawGroups);
      const groupsPath = path.join(path.dirname(documentPath), 'groups.json');
      const result: GroupingResult = {
        runId,
        documentId,
        originalName,
        documentPath,
        groupsPath,
        startedAt:
          runs.get(runId)?.startedAt ?? new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        groups: groups.map((group, index) => ({
          groupId: `g${index + 1}`,
          title: group.title,
          blockIds: group.blocks.map((block) => block.nodeId),
        })),
      };

      // 数据流：分组结果 → data/documents/{documentId}/groups.json。
      await writeJsonAtomic(groupsPath, result);

      runs.emit(runId, {
        type: 'step_completed',
        message: `分组完成：${groups.length} 组`,
      });

      // 结果同时进入 RunRegistry，供 /api/runs/:id 查询。
      await runs.finish(runId, result);

      return result;
    },
  });
}
