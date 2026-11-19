/**
 * 临时调试脚本：解析 DOCX 的原始 block list 并生成 JSON 文件。
 * 不参与运行时 workflow，也不会被服务端自动调用。
 *
 * 运行：
 *   npx tsx scripts/parse-blocks.ts "待解析.docx" [输出.json]
 *
 * 输出保持 `document.blocks.list({ includeText: true })` 的原始结构：
 *   { total, blocks, revision, reviewMode }
 * 不 trim、不改字段名、不过滤空 block。
 */
import path from 'node:path';
import { writeJsonAtomic } from '../server/lib/atomicJson';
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
    // 数据流：DOCX → SDK blocks.list(includeText=true) → 原始 block 结果。
    const result = await api.readBlocks(input, { includeText: true });
    const elapsedMs = Date.now() - startedAt;

    const nodeTypeCounts: Record<string, number> = {};
    for (const block of result.blocks) {
      nodeTypeCounts[block.nodeType] =
        (nodeTypeCounts[block.nodeType] ?? 0) + 1;
    }

    // 原样写入 SDK 返回结果，不做任何字段转换。
    await writeJsonAtomic(output, result);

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
