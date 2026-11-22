/**
 * 文件：step3-fill-data-generation.ts
 * 职责：按文档顺序选择第一个 Group，调用填充 Agent，为 Group 内每个 Block 生成带位置的业务填充数据。
 * 数据流：GroupingResult + blocks.json → GroupContext → fillDataAgent → FillData → fill-data/{groupId}.json。
 * 文件边界：本文件只生成和保存填充数据，不修改 DOCX，不执行操作，也不做完整 FillPlan 语义校验。
 */
import path from 'node:path';
import type { Agent } from '@mastra/core/agent';
import { createStep } from '@mastra/core/workflows';
import type { GroupingResult } from '../../shared/contracts';
import type { RunRegistry } from '../state';
import { readJson, writeJsonAtomic } from '../state';
import type { SuperdocBlock } from '../superdoc';
import {
  FillDataAgentOutputSchema,
  FillDataSchema,
  WorkflowOutputSchema,
  type FillDataAgentOutput,
  type WorkflowOutput,
} from './schemas';

/** 解析结果中与表格相关的最小结构；其余 SDK 字段原样保留但不交给 Agent。 */
interface ParsedTableCellContext {
  cellNodeId: string;
  firstParagraphNodeId?: string;
  rowIndex: number;
  columnIndex: number;
  colspan?: number;
  rowspan?: number;
  text: string;
}

interface ParsedTableContext {
  tableNodeId: string;
  ordinal: number;
  rows: number;
  columns: number;
  cells: ParsedTableCellContext[];
}

interface ParsedDocumentSnapshot {
  blocks: SuperdocBlock[];
  tables?: ParsedTableContext[];
}

/** 传给 Agent 的单个 Block 上下文。表格 Block 额外携带 cell 明细。 */
interface FillBlockContext {
  ordinal: number;
  nodeId: string;
  nodeType: SuperdocBlock['nodeType'];
  text: string;
  isEmpty: boolean;
  table?: ParsedTableContext;
}

/** 填充 Agent 的系统规则：必须逐个覆盖 Group 内所有 Block，但不生成 DOCX 执行动作。 */
export const FILL_DATA_SYSTEM_PROMPT = `角色定义
你是一名商务标书填充数据分析 Agent。你只负责为当前 Group 生成结构化业务填充数据，不修改 DOCX，不执行 SuperDoc API。

核心规则：
1. 输入中的每一个 Block 都必须输出一条 blockPlans，且原文本不能被修改。
2. 每条 blockPlan 必须包含 nodeId、ordinal、nodeType、sourceText、reason 和 data。
3. data=null 表示该 Block 不需要填充；data 非空表示该 Block 有业务填充数据。不要输出 decision 或 operations 字段。
4. data.kind 只能是 fill_slot、fill_paragraph、option_selection、fill_table_cell 或 fill_table_rows。
5. 固定标题、固定说明、法律声明、无法确认真实数据的内容必须使用 data=null，并在 reason 中说明。
6. 空 Block 也必须处理；没有可靠填充数据时使用 data=null。
7. fill_slot 必须提供原文中的精确 slotText 和要填写的 value。
8. fill_paragraph 只提供要生成的完整正文，不描述插入、替换或 SuperDoc API。
9. option_selection 必须完整提供两个原始 options，并且 selectedOptionIndex 只能是 0 或 1。
10. fill_table_cell 只能引用当前表格中真实存在的 cell，提供 tableNodeId、cellNodeId、行列坐标、sourceText 和 value。
11. 模板行不足时使用 fill_table_rows，提供 tableNodeId、逻辑 rowIndex 和按列顺序排列的 rows；不要输出 insert_table_row，也不要猜测新增行的 cellNodeId。
12. 不得生成当前 Group 之外的目标，不得输出 action、operations、脚本、HTML、OOXML 或任意代码。

假业务数据（仅用于本次测试）：
- 项目名称：数字机柜采购项目
- 项目编号：0701-264904190288
- 投标人名称：北京测试科技有限公司
- 投标日期：2026年11月22日

普通文本处理建议：
- 项目名称、项目编号、投标人名称、投标日期等字段标签，即使标签本身是固定文字，也必须在标签 Block 上使用 fill_slot；slotText 使用该标签的完整原文。
- 字段标签后紧邻的空 Block 不承载字段值，应使用 data=null；不要把字段值放到该空 Block 的 fill_paragraph 中。
- fill_paragraph 只用于技术方案、服务承诺等真正需要生成完整正文的 Block，不用于项目名称、项目编号等字段值。
- 不能因为看到了标签就改写固定标签本身。
- 缺少依据时必须使用 data=null，不得猜测真实企业信息、金额、资质或日期。

只返回符合结构化 schema 的 JSON。warnings 可以省略，服务端会按空数组处理。`;

/** 将 SDK Block 转成稳定、易读的 Agent 上下文文本。 */
function textOf(block: SuperdocBlock): string {
  // blocks.json 已删除重复的 textPreview，所有业务分析统一使用 text。
  return block.text ?? '';
}

/**
 * 第一版只对明确的字段标签做归属修正，避免把“技术方案：”后的长正文误当成字段值。
 * 标签名称不包含末尾的中文或英文冒号，比较时会统一去除冒号和首尾空白。
 */
const FIELD_LABEL_NAMES = new Set([
  '项目名称',
  '项目编号',
  '投标人名称',
  '投标人地址',
  '投标日期',
  '日期',
  '联系人',
  '联系电话',
  '联系方法',
  '地址',
  '法定代表人',
  '授权委托人',
  '项目负责人',
  '项目经理',
  '电话',
  '传真',
  '电子邮箱',
  '开户银行',
  '银行账号',
  '统一社会信用代码',
]);

function isStandaloneFieldLabel(text: string): boolean {
  const trimmed = text.trim();
  const label = trimmed.replace(/[：:]$/, '').trim();
  return trimmed !== label && FIELD_LABEL_NAMES.has(label);
}

/**
 * 修正模型可能产生的“标签为空、后续空段有值”的归属错误。
 * 只有明确字段标签、紧邻空段和 fill_paragraph 三个条件同时满足时才迁移，
 * 因此不会影响技术方案等需要生成完整正文的普通段落。
 */
export function normalizeFieldSlotPlans(
  output: FillDataAgentOutput,
): FillDataAgentOutput {
  const blockPlans = output.blockPlans.map((plan) => ({ ...plan }));

  for (let index = 0; index < blockPlans.length - 1; index += 1) {
    const labelPlan = blockPlans[index];
    const valuePlan = blockPlans[index + 1];
    if (
      labelPlan.data !== null ||
      !isStandaloneFieldLabel(labelPlan.sourceText) ||
      valuePlan.sourceText.trim() !== '' ||
      valuePlan.data?.kind !== 'fill_paragraph'
    ) {
      continue;
    }

    const value = valuePlan.data.text.trim();
    if (!value) {
      continue;
    }

    labelPlan.data = {
      kind: 'fill_slot',
      slotText: labelPlan.sourceText,
      value,
    };
    labelPlan.reason = '字段值已归属到字段标签 Block。';
    valuePlan.data = null;
    valuePlan.reason = '该空段的字段值已归属到前一个字段标签 Block。';
  }

  return { ...output, blockPlans };
}

function toBlockContext(
  block: SuperdocBlock,
  tablesById: Map<string, ParsedTableContext>,
): FillBlockContext {
  return {
    ordinal: block.ordinal,
    nodeId: block.nodeId,
    nodeType: block.nodeType,
    text: textOf(block),
    isEmpty: block.isEmpty ?? textOf(block).trim() === '',
    table:
      block.nodeType === 'table' ? tablesById.get(block.nodeId) : undefined,
  };
}

/** 生成当前 Group 的完整上下文；上下文只包含 Group 内 Block。 */
export function buildFillDataPrompt(
  groupingResult: GroupingResult,
  group: GroupingResult['groups'][number],
  document: ParsedDocumentSnapshot,
): string {
  const blocksById = new Map(
    document.blocks.map((block) => [block.nodeId, block]),
  );
  const tablesById = new Map(
    (document.tables ?? []).map((table) => [table.tableNodeId, table]),
  );
  const groupBlocks = group.blockIds.map((blockId) => {
    const block = blocksById.get(blockId);
    if (!block) {
      throw new Error(`填充上下文找不到 Group 的 Block：${blockId}`);
    }
    return toBlockContext(block, tablesById);
  });

  const context = {
    documentName: groupingResult.originalName,
    groupId: group.groupId,
    title: group.title,
    name: group.title,
    type: group.category ?? 'OTHER',
    category: group.category ?? 'OTHER',
    reason: group.reason ?? '未提供分组原因',
    startOrdinal: group.startOrdinal,
    endOrdinal: group.endOrdinal,
    blockIds: group.blockIds,
    blocks: groupBlocks,
  };

  return [
    '请为当前 Group 逐个处理全部 Block，只生成业务填充数据。',
    'Group 上下文 JSON：',
    JSON.stringify(context),
    '字段归属规则：项目名称、项目编号、投标人名称、投标日期等字段值必须归属字段标签 Block；标签后的空 Block 使用 data=null，不得使用 fill_paragraph 承载字段值。',
    '输出要求：每个输入 Block 必须在 blockPlans 中出现一次；不需要填充时 data=null，需要填充时提供符合 schema 的 data。',
  ].join('\n\n');
}

/** 读取第一步保存的原始解析快照，确保 Agent 可以看到表格 cell 明细。 */
async function readParsedDocument(
  documentPath: string,
): Promise<ParsedDocumentSnapshot> {
  const blocksPath = path.join(path.dirname(documentPath), 'blocks.json');
  const snapshot = await readJson<ParsedDocumentSnapshot>(blocksPath);
  if (!snapshot || !Array.isArray(snapshot.blocks)) {
    throw new Error(`找不到有效的 blocks.json：${blocksPath}`);
  }
  return snapshot;
}

/** 检查表格 Block 的 cell 结构是否完整，禁止 Agent 猜测单元格定位。 */
function validateTableContext(
  block: SuperdocBlock,
  document: ParsedDocumentSnapshot,
): ParsedTableContext | undefined {
  if (block.nodeType !== 'table') {
    return undefined;
  }
  const table = document.tables?.find(
    (candidate) => candidate.tableNodeId === block.nodeId,
  );
  if (!table || !Array.isArray(table.cells)) {
    throw new Error(`表格 Block 缺少 cell 明细，无法生成填充数据：${block.nodeId}`);
  }
  return table;
}

/**
 * 只允许 Agent 为当前 Group 的真实 Block 生成业务数据。
 * 这是“每个 Block 必须覆盖”和“填充位置必须真实”的检查，不是 DOCX 执行校验。
 */
export function validateFillDataCoverage(
  group: GroupingResult['groups'][number],
  document: ParsedDocumentSnapshot,
  output: FillDataAgentOutput,
): FillDataAgentOutput {
  const blocksById = new Map(
    document.blocks.map((block) => [block.nodeId, block]),
  );
  if (output.blockPlans.length !== group.blockIds.length) {
    throw new Error(
      `FillData 未覆盖全部 Block：期望 ${group.blockIds.length} 个，实际 ${output.blockPlans.length} 个。`,
    );
  }

  const seen = new Set<string>();
  for (const [index, plan] of output.blockPlans.entries()) {
    const expectedNodeId = group.blockIds[index];
    if (plan.nodeId !== expectedNodeId) {
      throw new Error(
        `FillData Block 顺序或 nodeId 错误：第 ${index + 1} 个应为 ${expectedNodeId}，实际为 ${plan.nodeId}。`,
      );
    }
    if (seen.has(plan.nodeId)) {
      throw new Error(`FillData 重复处理 Block：${plan.nodeId}`);
    }
    seen.add(plan.nodeId);

    const block = blocksById.get(plan.nodeId);
    if (!block) {
      throw new Error(`FillData 引用了不存在的 Block：${plan.nodeId}`);
    }
    if (plan.ordinal !== block.ordinal || plan.nodeType !== block.nodeType) {
      throw new Error(`FillData Block 身份与 blocks.json 不一致：${plan.nodeId}`);
    }
    if (plan.sourceText !== textOf(block)) {
      throw new Error(`FillData sourceText 与 blocks.json 不一致：${plan.nodeId}`);
    }
    const table = validateTableContext(block, document);
    const data = plan.data;
    if (!data) {
      continue;
    }

    if (data.kind === 'fill_slot') {
      if (block.nodeType === 'table' || !textOf(block).includes(data.slotText)) {
        throw new Error(`填充位置不在当前 Block 原文中：${plan.nodeId}`);
      }
      continue;
    }

    if (data.kind === 'fill_paragraph') {
      if (block.nodeType === 'table') {
        throw new Error(`段落数据不能写入表格 Block：${plan.nodeId}`);
      }
      continue;
    }

    if (data.kind === 'option_selection') {
      if (block.nodeType === 'table') {
        throw new Error(`选项数据不能写入表格 Block：${plan.nodeId}`);
      }
      continue;
    }

    if (data.kind === 'fill_table_cell') {
      if (!table || data.tableNodeId !== block.nodeId) {
        throw new Error(`表格单元格数据未归属当前表格 Block：${plan.nodeId}`);
      }
      for (const cellData of data.cells) {
        const cell = table.cells.find(
          (candidate) => candidate.cellNodeId === cellData.cellNodeId,
        );
        if (
          !cell ||
          cell.rowIndex !== cellData.rowIndex ||
          cell.columnIndex !== cellData.columnIndex ||
          cell.text !== cellData.sourceText
        ) {
          throw new Error(
            `表格单元格位置或原文与 blocks.json 不一致：${cellData.cellNodeId}`,
          );
        }
      }
      continue;
    }

    if (data.kind === 'fill_table_rows') {
      if (!table || data.tableNodeId !== block.nodeId) {
        throw new Error(`新增表格行数据未归属当前表格 Block：${plan.nodeId}`);
      }
      if (data.rowIndex < table.rows) {
        throw new Error(
          `新增表格行的逻辑位置无效：${plan.nodeId}`,
        );
      }
      if (data.rows.some((row) => row.length !== table.columns)) {
        throw new Error(
          `新增表格行列数与模板不一致：${plan.nodeId}`,
        );
      }
      continue;
    }

    /* istanbul ignore next：FillBlockDataSchema 已限制 data.kind，这里仅作防御。 */
    throw new Error(`未知的业务填充数据类型：${plan.nodeId}`);
  }

  return output;
}

export interface FillDataDeps {
  runs: RunRegistry;
  fillDataAgent: Agent;
}

/** 生成第一个 Group 的 FillData 并落盘；后续阶段再移除 firstGroup 限制。 */
export function createFillDataStep(deps: FillDataDeps) {
  const { runs, fillDataAgent } = deps;

  return createStep({
    id: 'generate-fill-data-for-first-group',
    description:
      '步骤三实现：server/workflow/step3-fill-data-generation.ts；调用 Agent：server/workflow/agents.ts#createWorkflowAgents；输出：fill-data/{groupId}.json',
    inputSchema: WorkflowOutputSchema,
    outputSchema: WorkflowOutputSchema,
    execute: async ({ inputData }) => {
      const groupingResult = inputData as WorkflowOutput;
      const firstGroup = groupingResult.groups[0];
      if (!firstGroup) {
        throw new Error('没有可生成填充数据的 Group。');
      }

      runs.emit(groupingResult.runId, {
        type: 'step_started',
        message: `正在生成第一个 Group 的填充数据：${firstGroup.title}…`,
      });

      const document = await readParsedDocument(groupingResult.documentPath);
      const prompt = buildFillDataPrompt(groupingResult, firstGroup, document);
      const response = await fillDataAgent.generate(prompt, {
        structuredOutput: { schema: FillDataAgentOutputSchema },
      });
      const agentOutput = normalizeFieldSlotPlans(
        FillDataAgentOutputSchema.parse(response.object ?? {}),
      );
      const completeOutput = validateFillDataCoverage(
        firstGroup,
        document,
        agentOutput,
      );

      const fillData = FillDataSchema.parse({
        version: 1,
        groupId: firstGroup.groupId,
        context: {
          title: firstGroup.title,
          name: firstGroup.title,
          type: firstGroup.category ?? 'OTHER',
          category: firstGroup.category ?? 'OTHER',
          reason: firstGroup.reason ?? '未提供分组原因',
          startOrdinal: firstGroup.startOrdinal ?? 0,
          endOrdinal: firstGroup.endOrdinal ?? 0,
          blockIds: firstGroup.blockIds,
        },
        blockPlans: completeOutput.blockPlans,
        warnings: completeOutput.warnings,
        generatedAt: new Date().toISOString(),
      });
      if (!/^[A-Za-z0-9_-]+$/.test(firstGroup.groupId)) {
        throw new Error(`Group ID 不能作为安全文件名：${firstGroup.groupId}`);
      }
      const fillDataPath = path.join(
        path.dirname(groupingResult.documentPath),
        'fill-data',
        `${firstGroup.groupId}.json`,
      );
      await writeJsonAtomic(fillDataPath, fillData);

      runs.emit(groupingResult.runId, {
        type: 'step_completed',
        message: `填充数据生成完成：${fillDataPath}`,
      });

      // 只有 Step3 成功完成并写入 FillData 后，才把整个运行标记为 completed。
      // 这样 Step3 失败时 chat.ts 仍可调用 runs.fail()，前端也能收到完整进度。
      await runs.finish(groupingResult.runId, groupingResult);

      // Step3 只增加落盘副作用，workflow 对外仍返回分组结果，保持现有 HTTP 契约不变。
      return groupingResult;
    },
  });
}
