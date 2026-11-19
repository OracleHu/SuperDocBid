/**
 * 文件：schemas.ts
 * 职责：workflow 输入/输出与 LLM 结构化输出的 Zod 契约。
 */
import { z } from 'zod';
import {
  BidAnalysisResultSchema,
  GroupActionSchema,
  GroupDecisionSchema,
} from '../../shared/contracts';
import { SuperdocBlockSchema } from '../superdoc';

/** workflow 输入：一次分析运行所需的全部上下文。 */
export const WorkflowInputSchema = z.object({
  runId: z.string().min(1),
  documentId: z.string().min(1),
  documentPath: z.string().min(1),
  requirements: z.string().min(1),
});
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

/** parse-document 输出：直接携带 SDK 原始 block 数组。 */
export const ParseOutputSchema = z.object({
  runId: z.string().min(1),
  documentId: z.string().min(1),
  requirements: z.string().min(1),
  blocks: z.array(SuperdocBlockSchema),
});
export type ParseOutput = z.infer<typeof ParseOutputSchema>;

/** 分组 LLM 的结构化输出（只含标题与块 ID）。 */
export const GroupingOutputSchema = z.object({
  groups: z.array(
    z.object({
      title: z.string(),
      blockIds: z.array(z.string()),
    }),
  ),
});
export type GroupingOutput = z.infer<typeof GroupingOutputSchema>;

/** 分组 LLM 的单个原始分组，类型由 GroupingOutputSchema 派生。 */
export type RawGroup = GroupingOutput['groups'][number];

/** foreach 的单项输入：一个分组 + 招标要求。 */
export const JudgeInputSchema = z.object({
  runId: z.string().min(1),
  requirements: z.string().min(1),
  groupId: z.string().min(1),
  title: z.string().min(1),
  blockIds: z.array(z.string()).min(1),
  text: z.string(),
});
export type JudgeInput = z.infer<typeof JudgeInputSchema>;

/** 判断 LLM 的结构化输出；groupId/title/blockIds 由服务端补齐。 */
export const JudgeOutputSchema = z.object({
  action: GroupActionSchema,
  reason: z.string().min(1),
  matchedRequirements: z.array(z.string()).default([]),
  suggestions: z.array(z.string()).default([]),
});
export type JudgeOutput = z.infer<typeof JudgeOutputSchema>;

/** foreach 的输入：GroupDecision 列表。 */
export const GroupDecisionListSchema = z.array(GroupDecisionSchema);
/** workflow 最终输出：BidAnalysisResult。 */
export const WorkflowOutputSchema = BidAnalysisResultSchema;
