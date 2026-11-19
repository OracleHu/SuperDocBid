import { z } from 'zod';

export const GroupActionSchema = z.enum(['modify', 'fill', 'noop']);
export type GroupAction = z.infer<typeof GroupActionSchema>;

/** LLM 对单个分组给出的操作决策。 */
export const GroupDecisionSchema = z.object({
  groupId: z.string().min(1),
  title: z.string().min(1),
  action: GroupActionSchema,
  reason: z.string().min(1),
  matchedRequirements: z.array(z.string()).default([]),
  suggestions: z.array(z.string()).default([]),
  blockIds: z.array(z.string()).min(1),
  /** 单组 LLM 调用失败时记录原因；action 回退为 noop。 */
  error: z.string().optional(),
});
export type GroupDecision = z.infer<typeof GroupDecisionSchema>;

export const BidAnalysisResultSchema = z.object({
  runId: z.string().min(1),
  documentId: z.string().min(1),
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1),
  counts: z.object({
    modify: z.number().int().nonnegative(),
    fill: z.number().int().nonnegative(),
    noop: z.number().int().nonnegative(),
  }),
  decisions: z.array(GroupDecisionSchema),
});
export type BidAnalysisResult = z.infer<typeof BidAnalysisResultSchema>;

export const UploadedDocumentInfoSchema = z.object({
  documentId: z.string().min(1),
  threadId: z.string().min(1),
  originalName: z.string().min(1),
  size: z.number().int().nonnegative(),
  uploadedAt: z.string().min(1),
});
export type UploadedDocumentInfo = z.infer<typeof UploadedDocumentInfoSchema>;
