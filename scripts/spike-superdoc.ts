/**
 * T0.1 — 验证 @superdoc/sdk 能在 Node 中无头解析 DOCX。
 *
 * 运行：
 *   npx tsx scripts/spike-superdoc.ts "C:\\Users\\wuyc\\Documents\\公开.docx"
 *
 * 数据流：打开文档 → blocks.list({ includeText: true }) → 打印真实结构 →
 * 关闭文档 → 释放 host。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { SuperDocClient } from '@superdoc/sdk';

const samplePath =
  process.argv[2] ?? 'C:\\Users\\wuyc\\Documents\\公开.docx';

async function main(): Promise<void> {
  const absolutePath = path.resolve(samplePath);

  if (!existsSync(absolutePath)) {
    throw new Error(`Sample DOCX not found: ${absolutePath}`);
  }

  const client = new SuperDocClient();
  let document: Awaited<ReturnType<SuperDocClient['open']>> | undefined;

  try {
    const startedAt = Date.now();

    document = await client.open({
      doc: absolutePath,
      sessionId: randomUUID(),
    });

    const result = await document.blocks.list({ includeText: true });
    const elapsedMs = Date.now() - startedAt;

    console.log('--- T0.1 SuperDoc SDK spike ---');
    console.log(
      JSON.stringify(
        {
          documentPath: absolutePath,
          elapsedMs,
          total: result.total,
          reviewMode: result.reviewMode,
          revision: result.revision,
          firstBlockKeys: result.blocks[0] ? Object.keys(result.blocks[0]) : [],
          firstBlocks: result.blocks.slice(0, 5),
        },
        null,
        2,
      ),
    );
  } finally {
    if (document) {
      await document.close();
    }
    await client.dispose();
  }
}

main().catch((error: unknown) => {
  console.error('T0.1 failed:', error);
  process.exitCode = 1;
});
