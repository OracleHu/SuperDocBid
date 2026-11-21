/**
 * 文件：schemas.ts
 * 职责：workflow 输入/输出与 LLM 结构化输出的 Zod 契约。
 */
import { z } from 'zod';
import { GroupCategorySchema, GroupingResultSchema } from '../../shared/contracts';
import { SuperdocBlockSchema } from '../superdoc';

/** workflow 输入：一次解析 + 分组运行所需的上下文。 */
export const WorkflowInputSchema = z.object({
  runId: z.string().min(1),
  documentId: z.string().min(1),
  documentPath: z.string().min(1),
  originalName: z.string().min(1),
});
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

/** parse-document 输出：直接携带 SDK 原始 block 数组。 */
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
