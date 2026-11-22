/**
 * 临时调试脚本：解析 DOCX 的 block list，生成 workflow 分析快照 JSON 文件。
 * 不参与运行时 workflow，也不会被服务端自动调用。
 *
 * 运行：
 *   npx tsx scripts/parse-blocks.ts "待解析.docx" [输出.json]
 *
 * 输出为 workflow 使用的分析快照：
 *   { total, blocks, revision, reviewMode }
 * 仅删除与 text 重复的 textPreview；不 trim、不改其他字段、不过滤空 block。
 */
import path from 'node:path';
import { writeJsonAtomic } from '../server/state';
import { createSuperdocApi } from '../server/superdoc';

const DEFAULT_INPUT =
  '天津港保税区消防救援支队消防装备管理系统项目 - 商务标书模板.docx';

async function main(): Promise<void> {
  const input = path.resolve(process.argv[2] ?? DEFAULT_INPUT);
  const baseName = path.basename(input, path.extname(input));
  const output = path.resolve(
    process.argv[3] ?? path.join('data', `${baseName}.blocks.json`),
  );

  const api = createSuperdocApi();

  try {
    const startedAt = Date.now();
    // 数据流：DOCX → SDK blocks.list(includeText=true) → 去除重复字段的分析快照。
    const result = await api.readBlocks(input, { includeText: true });
    const elapsedMs = Date.now() - startedAt;

    const nodeTypeCounts: Record<string, number> = {};
    for (const block of result.blocks) {
      nodeTypeCounts[block.nodeType] =
        (nodeTypeCounts[block.nodeType] ?? 0) + 1;
    }

    // 与 workflow 保持一致：text 是唯一正文来源，删除重复的 textPreview。
    const snapshot = {
      ...result,
      blocks: result.blocks.map(({ textPreview: _textPreview, ...block }) => block),
    };
    await writeJsonAtomic(output, snapshot);

    console.log(
      JSON.stringify(
        {
          input,
          output,
          elapsedMs,
          total: result.total,
          blockCount: result.blocks.length,
          revision: result.revision,
          reviewMode: result.reviewMode,
          nodeTypeCounts,
          firstBlocks: result.blocks.slice(0, 3),
        },
        null,
        2,
      ),
    );
  } finally {
    await api.dispose();
  }
}

main().catch((error: unknown) => {
  console.error('解析失败：', error);
  process.exitCode = 1;
});
