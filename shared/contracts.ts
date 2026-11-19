import { z } from 'zod';

/** 一个校验后的分组：标题 + 指向原始 block 的 nodeId。 */
export const GroupSchema = z.object({
  groupId: z.string().min(1),
  title: z.string().min(1),
  blockIds: z.array(z.string()).min(1),
});
export type Group = z.infer<typeof GroupSchema>;

/** 两步分析（解析 + 分组）的最终结果，同时写入 groups.json。 */
export const GroupingResultSchema = z.object({
  runId: z.string().min(1),
  documentId: z.string().min(1),
  originalName: z.string().min(1),
  documentPath: z.string().min(1),
  groupsPath: z.string().min(1),
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1),
  groups: z.array(GroupSchema),
});
export type GroupingResult = z.infer<typeof GroupingResultSchema>;

export const UploadedDocumentInfoSchema = z.object({
  documentId: z.string().min(1),
  threadId: z.string().min(1),
  originalName: z.string().min(1),
  size: z.number().int().nonnegative(),
  uploadedAt: z.string().min(1),
});
export type UploadedDocumentInfo = z.infer<typeof UploadedDocumentInfoSchema>;
