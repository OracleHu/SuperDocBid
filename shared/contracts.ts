/**
 * 文件：contracts.ts
 * 职责：定义前后端共享的业务结果契约，约束 workflow 落盘结果和 HTTP 返回结果。
 * 数据流：workflow/runtime.ts 生成 GroupingResult → state.ts 持久化 → http.ts 查询 → 前端读取。
 */
import { z } from 'zod';

/** 商务标书分组的业务分类。 */
export const GroupCategorySchema = z.enum([
  'COVER',
  'DOCUMENT_INDEX',
  'SCORING_EVIDENCE_TABLE',
  'BID_LETTER',
  'LEGAL_AUTHORIZATION',
  'COMPANY_PROFILE',
  'QUALIFICATION',
  'DECLARATION',
  'PRICE',
  'PRODUCT_LIST',
  'COMMERCIAL_RESPONSE',
  'TECHNICAL_RESPONSE',
  'TECHNICAL_SCHEME',
  'SUPPLEMENTARY_BID_MATERIALS',
  'OTHER',
]);
export type GroupCategory = z.infer<typeof GroupCategorySchema>;

/** 一个校验后的分组：标题 + 指向原始 block 的 nodeId。 */
export const GroupSchema = z.object({
  groupId: z.string().min(1),
  title: z.string().min(1),
  blockIds: z.array(z.string()).min(1),
  category: GroupCategorySchema.optional(),
  startOrdinal: z.number().int().optional(),
  endOrdinal: z.number().int().optional(),
  reason: z.string().min(1).optional(),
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
