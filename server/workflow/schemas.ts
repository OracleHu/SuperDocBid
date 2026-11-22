/**
 * 文件：schemas.ts
 * 职责：定义 workflow 各步骤之间传递的数据契约，以及分组 Agent 的结构化输出契约。
 * 数据流：上传后的 WorkflowInput → ParseOutput（带 blocks）→ WorkflowOutput（带 groups）
 * → FillData（覆盖第一个 Group 的全部 Block）。
 * GroupingOutputSchema 和 FillDataAgentOutputSchema 只约束 Agent 的结构化输出；
 * Group/Block 的关联完整性由对应 workflow 步骤继续检查。
 */
import { z } from 'zod';
import { GroupCategorySchema, GroupingResultSchema } from '../../shared/contracts';
import { SuperdocBlockSchema, SuperdocBlockTypeSchema } from '../superdoc';

/** workflow 输入：一次解析 + 分组运行所需的上下文。 */
export const WorkflowInputSchema = z.object({
  runId: z.string().min(1),
  documentId: z.string().min(1),
  documentPath: z.string().min(1),
  originalName: z.string().min(1),
});
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

/** parse-document 输出：携带删除重复 textPreview 后的 workflow 分析快照。 */
export const ParseOutputSchema = z.object({
  runId: z.string().min(1),
  documentId: z.string().min(1),
  documentPath: z.string().min(1),
  originalName: z.string().min(1),
  blocks: z.array(SuperdocBlockSchema),
});
export type ParseOutput = z.infer<typeof ParseOutputSchema>;

/** 分组 LLM 的结构化输出。字段名与提示词保持一致，便于严格校验边界。 */
export const GroupingOutputSchema = z.object({
  groups: z.array(
    z.object({
      group_id: z.string().min(1),
      group_name: z.string().min(1).max(30),
      category: GroupCategorySchema,
      start_ordinal: z.number().int(),
      end_ordinal: z.number().int(),
      node_ids: z.array(z.string()).min(1),
      reason: z.string().min(1),
    }),
  ),
});
export type GroupingOutput = z.infer<typeof GroupingOutputSchema>;

/** 分组 LLM 的单个原始分组，类型由 GroupingOutputSchema 派生。 */
export type RawGroup = GroupingOutput['groups'][number];

/** workflow 最终输出：分组结果。 */
export const WorkflowOutputSchema = GroupingResultSchema;
export type WorkflowOutput = z.infer<typeof WorkflowOutputSchema>;

/** 文本插槽数据：保留原文中的精确位置，后续步骤再决定如何写入 DOCX。 */
export const FillSlotDataSchema = z
  .object({
    kind: z.literal('fill_slot'),
    slotText: z.string().min(1),
    value: z.string().min(1),
  })
  .strict();

/** 段落业务数据：只表达要写入的正文，不表达插入或替换 API。 */
export const FillParagraphDataSchema = z
  .object({
    kind: z.literal('fill_paragraph'),
    text: z.string().min(1),
  })
  .strict();

/** 二选一业务数据：保留模板原始选项和唯一选中的下标。 */
export const OptionSelectionDataSchema = z
  .object({
    kind: z.literal('option_selection'),
    options: z.tuple([z.string().min(1), z.string().min(1)]),
    selectedOptionIndex: z.union([z.literal(0), z.literal(1)]),
  })
  .strict();

/** 已有表格单元格的数据：位置用于后续转换，value 才是本阶段生成的业务数据。 */
export const FillTableCellDataSchema = z
  .object({
    kind: z.literal('fill_table_cell'),
    tableNodeId: z.string().min(1),
    cells: z
      .array(
        z
          .object({
            cellNodeId: z.string().min(1),
            rowIndex: z.number().int().nonnegative(),
            columnIndex: z.number().int().nonnegative(),
            sourceText: z.string(),
            value: z.string().min(1),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

/** 新增表格行的数据：只描述逻辑位置和行内容，不生成 insert_table_row。 */
export const FillTableRowsDataSchema = z
  .object({
    kind: z.literal('fill_table_rows'),
    tableNodeId: z.string().min(1),
    rowIndex: z.number().int().nonnegative(),
    rows: z.array(z.array(z.string())).min(1),
  })
  .strict();

/** 一个 Block 的业务填充数据；null 明确表示该 Block 不需要填充。 */
export const FillBlockDataSchema = z.discriminatedUnion('kind', [
  FillSlotDataSchema,
  FillParagraphDataSchema,
  OptionSelectionDataSchema,
  FillTableCellDataSchema,
  FillTableRowsDataSchema,
]);
export type FillBlockData = z.infer<typeof FillBlockDataSchema>;

/** 一个 Group Block 的完整数据记录；不再使用 decision 或 operations 字段。 */
export const FillBlockPlanSchema = z
  .object({
    nodeId: z.string().min(1),
    ordinal: z.number().int().nonnegative(),
    nodeType: SuperdocBlockTypeSchema,
    sourceText: z.string(),
    reason: z.string().min(1),
    data: FillBlockDataSchema.nullable(),
  })
  .strict();
export type FillBlockPlan = z.infer<typeof FillBlockPlanSchema>;

/** 填充 Agent 的结构化输出，不包含后端根据 Group 补齐的上下文和时间。 */
export const FillDataAgentOutputSchema = z.object({
  blockPlans: z.array(FillBlockPlanSchema),
  // warnings 只是辅助说明，允许 Agent 省略；解析时统一补成空数组。
  warnings: z.array(z.string()).default([]),
});
export type FillDataAgentOutput = z.infer<typeof FillDataAgentOutputSchema>;

/** 最终落盘的第一个 Group 填充数据。 */
export const FillDataSchema = z.object({
  version: z.literal(1),
  groupId: z.string().min(1),
  context: z.object({
    title: z.string().min(1),
    name: z.string().min(1),
    type: GroupCategorySchema,
    category: GroupCategorySchema,
    reason: z.string().min(1),
    startOrdinal: z.number().int().nonnegative(),
    endOrdinal: z.number().int().nonnegative(),
    blockIds: z.array(z.string().min(1)).min(1),
  }),
  blockPlans: z.array(FillBlockPlanSchema).min(1),
  warnings: z.array(z.string()),
  generatedAt: z.string().min(1),
});
export type FillData = z.infer<typeof FillDataSchema>;
