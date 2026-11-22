/**
 * 文件：step1-document-parse.ts
 * 职责：执行 workflow 第一步，使用 SuperDoc SDK 读取 DOCX 的顶层 blocks。
 * 数据流：WorkflowInput.documentPath → SuperDoc blocks.list({ includeText: true })
 * → 分析快照（删除与 text 重复的 textPreview）→ blocks.json → 下一步的 ParseOutput.blocks。
 * 文件边界：本文件只负责解析和保存分析快照，不调用 LLM，也不负责分组。
 */
import path from 'node:path';
import { createStep } from '@mastra/core/workflows';
import type { RunRegistry } from '../state';
import { writeJsonAtomic } from '../state';
import type { SuperdocApi } from '../superdoc';
import {
  ParseOutputSchema,
  WorkflowInputSchema,
} from './schemas';

/** 第一步依赖：SuperDoc API 负责解析，RunRegistry 负责发送前端进度。 */
export interface ParseDocumentDeps {
  runs: RunRegistry;
  superdocApi: SuperdocApi;
}

/**
 * 输入：WorkflowInput.documentPath。
 * 输出：ParseOutput，包含分析快照，同时写入同目录 blocks.json。
 * 快照只删除重复的 textPreview；ordinal、text、numbering.marker、扩展字段和空块均原样保留。
 */
export function createParseDocumentStep(deps: ParseDocumentDeps) {
  const { runs, superdocApi } = deps;

  return createStep({
    id: 'parse-document-with-superdoc',
    description:
      '步骤一实现：server/workflow/step1-document-parse.ts；调用：SuperDoc API；输出：blocks.json',
    inputSchema: WorkflowInputSchema,
    outputSchema: ParseOutputSchema,
    execute: async ({ inputData }) => {
      const { runId, documentId, documentPath, originalName } = inputData;
      runs.emit(runId, {
        type: 'step_started',
        message: '正在解析文档…',
      });

      // 第一步：文件路径 → SuperDoc SDK；这里不经过 LLM，确保分析快照来自真实文档。
      const result = await superdocApi.readBlocks(documentPath, {
        includeText: true,
      });
      // SuperDoc 在 includeText=true 时同时返回 textPreview 和 text；两者内容重复。
      // 这里仅从 workflow 分析快照中删除 textPreview，避免 blocks.json 保存重复正文。
      const blocks = result.blocks.map(({ textPreview: _textPreview, ...block }) => block);

      if (blocks.length === 0) {
        throw new Error('文档中没有可分析的文本块。');
      }

      // 第二步：分析快照 → data/documents/{documentId}/blocks.json，供人工核对和后续步骤使用。
      const blocksPath = path.join(path.dirname(documentPath), 'blocks.json');
      await writeJsonAtomic(blocksPath, { ...result, blocks });

      runs.emit(runId, {
        type: 'step_completed',
        message: `解析完成：${blocks.length} 个块（blocks.json 已保存）`,
      });

      // 第三步：blocks 作为 ParseOutput 返回，Mastra 会把它交给 step2-group-generation.ts。
      return { runId, documentId, documentPath, originalName, blocks };
    },
  });
}
