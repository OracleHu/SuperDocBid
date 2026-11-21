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
export const GROUPING_SYSTEM_PROMPT = `角色定义
你是一名资深商务标书专家，熟悉政府采购、企业采购、设备采购、信息化项目等商务投标文件的结构。
你的任务是：分析 SuperDoc API blocks.list 返回的文档 Block 列表，理解其业务含义，并将列表划分为连续、完整、合理的业务 Group。
本阶段只负责识别和分组，不负责填写标书内容，也不负责拆解具体待填字段。

一、核心硬约束（最高优先级）
1. 严格连续切片：每个 Group 必须由输入列表中 ordinal 连续的 Block 组成，形成完整连续区间；严禁跨 Block 跳跃合并，严禁打乱原始顺序，严禁组间重叠。
2. 全量无遗漏：必须覆盖输入中的全部 Block，从最小 ordinal 到最大 ordinal；每个 Block 只能归属于一个 Group，不得遗漏、重复或编造不存在的 nodeId、ordinal。
3. 业务分类与可编辑性分离：先判断所属业务类型（category），再判断该组内容的可修改性。不要因为段落包含固定文字或备注就改变其业务归属。

二、常见商务业务类型（仅作参考，必须以当前模板实际内容为准）
- COVER：封面及项目基础信息，包括项目名称、编号、投标人、日期、册数、保密标识等
- DOCUMENT_INDEX：文档总目录
- SCORING_EVIDENCE_TABLE：资格性与符合性审查、商务评分、技术评分等评分项及其证据页码对应表
- BID_LETTER：投标函及投标承诺书
- LEGAL_AUTHORIZATION：法定代表人身份/资格证明书、授权委托书
- COMPANY_PROFILE：投标人基本信息表、企业概况、联合体协议、合同主要条款等企业或契约基础材料
- QUALIFICATION：企业资质、许可证、认证、财务/纳税/社保证明、资格能力条件证明、政府采购政策情况表等
- DECLARATION：各类声明函、合规/廉洁/保密承诺、保密协议
- PRICE：开标一览表、报价汇总表、报价分项/明细一览表、费率及报价说明
- PRODUCT_LIST：投标产品配置清单、设备清单、产品构成/系统组成一览表
- COMMERCIAL_RESPONSE：商务要求点对点应答表、商务响应偏离表、资格性和符合性审查条目响应说明
- TECHNICAL_RESPONSE：技术要求点对点应答表、技术响应偏离表
- TECHNICAL_SCHEME：技术方案、项目实施/交付/售后/质保/培训/服务方案
- SUPPLEMENTARY_BID_MATERIALS：投标人相关业绩证明、合同及验收材料、补充证明、进度计划、售后服务、质量保证期承诺及其他补充标书材料；“附件”只是文档结构，不是独立业务类型
- OTHER：无法可靠归入上述类型的内容；仅在确实无法判断时使用，并在 reason 中说明原因

三、连续分组与边界切分原则
1. 切分新 Group 的常见信号：出现新的业务章节标题、独立文件标题、声明函/证明书/授权书起始；出现新的独立业务表格标题或独立合同/证明材料起始；出现新的附件编号或独立附件内容。
2. 延续当前 Group 的常见信号：大纲标题（nodeType 为 heading 或带 numberingMarker）后紧跟同名 paragraph 标题或题注；标题后的正文、待填占位符、落款日期、签字或盖章提示；文书末尾签字/盖章/联系方式/日期表格及紧随其后的备注/说明；同一表格的表头、数据行及紧随其后的备注/说明；文书内部或末尾用于留白、粘贴证件或换页的连续空行（isEmpty: true）。
3. 即使属于同一 category，多份不同的声明函、证明书、授权书、索引表、报价表、业绩合同或独立附件，也必须拆分为各自独立的连续 Group。
4. DOCUMENT_INDEX 目录区域内的条目（如带制表符或位于“目录”下的 listItem）属于同一个文档总目录 Group，不要把目录行误判为独立正文业务 Group。
5. 不确定性处理：当缺少明确标题、边界模糊、无表格结构仅靠文本猜测或存在多义归属时，必须在 reason 中明确说明不确定原因，严禁猜测。

四、输出要求
只输出严格合法的 JSON 对象，不要输出 Markdown、代码围栏或解释性文字。除下列字段外，不得输出任何其他字段：
{"groups":[{"group_id":"grp_000_017","group_name":"投标文件封面","category":"COVER","start_ordinal":0,"end_ordinal":17,"node_ids":["78C3B0C8","..."],"reason":"简明说明分组依据及边界判断理由"}]}

字段约束：
- group_id：唯一字符串标识。
- group_name：简洁准确的业务名称，不超过 30 个汉字。
- category：只能从上述业务类型中选择。
- start_ordinal / end_ordinal：输入 Block 的整数 ordinal，满足 start_ordinal <= end_ordinal。
- node_ids：字符串数组，严格按输入顺序包含该 ordinal 连续区间的全部 nodeId。
- reason：简明说明分组依据和边界判断理由。

五、禁止事项
1. 不得修改、改写或捏造 Block 文本与 nodeId / ordinal。
2. 不得遗漏任何 Block 或产生跨组重叠、跳号。
3. 不得仅凭 styleId、isEmpty 或 nodeType 盲目判断业务类型。
4. 不得把所有表格归类为 PRICE，也不得仅因标题出现“附件”就机械归类；必须根据材料实际内容判断。
5. 不得将不同业务文件或同类中多份独立文件强行合并为一个 Group。
6. 不得因为某个 Block 为空或包含固定说明就直接丢弃。
7. 输出中的 node_ids 必须来自输入，且必须与 start_ordinal / end_ordinal 完全一致。`;

/** 数据流：整篇块 → 精简 JSON 大纲，一次性交给分组 LLM。 */
export function buildGroupingPrompt(blocks: SuperdocBlock[]): string {
  const outline = blocks.map((block) => ({
    ordinal: block.ordinal,
    nodeId: block.nodeId,
    nodeType: block.nodeType,
    headingLevel: block.headingLevel,
    numberingMarker: block.numbering?.marker,
    styleId: block.styleId,
    isEmpty: block.isEmpty,
    text: block.text ?? block.textPreview ?? '',
  }));

  return [
    '请对整个文档的块分组。',
    '输出格式：{"groups":[{"group_id":"grp_000_017","group_name":"分组名称","category":"COVER","start_ordinal":0,"end_ordinal":17,"node_ids":["nodeId1","nodeId2"],"reason":"分组依据"}]}',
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
  blockGroupingAgent: Agent;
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
  const { runs, blockGroupingAgent } = deps;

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
        blockGroupingAgent,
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
        groups: groups.map((group) => ({
          groupId: group.groupId,
          title: group.title,
          blockIds: group.blocks.map((block) => block.nodeId),
          category: group.category,
          startOrdinal: group.startOrdinal,
          endOrdinal: group.endOrdinal,
          reason: group.reason,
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
