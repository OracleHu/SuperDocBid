/**
 * 创建 Phase 0 三个场景使用的测试 DOCX。
 *
 * 运行：
 *   npm run fixture:superdoc:phase0 -- 输出测试文档.docx
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SuperDocClient } from '@superdoc/sdk';

const blankPath = path.resolve(
  'node_modules/@superdoc/sdk-windows-x64/bin/assets/blank.docx',
);
const outputArg = process.argv[2];

async function main(): Promise<void> {
  if (!outputArg) {
    throw new Error('用法：npm run fixture:superdoc:phase0 -- 输出测试文档.docx');
  }
  if (!existsSync(blankPath)) {
    throw new Error(`SDK 测试模板不存在：${blankPath}`);
  }

  const outputPath = path.resolve(outputArg);
  if (outputPath === blankPath) {
    throw new Error('测试文档输出路径不能覆盖 SDK 原始模板。');
  }

  const client = new SuperDocClient();
  let document: Awaited<ReturnType<SuperDocClient['open']>> | undefined;
  try {
    document = await client.open({ doc: blankPath, sessionId: randomUUID() });
    let snapshot = await document.blocks.list({ includeText: true });

    // 用 Document API 创建与用户场景一致的文本段落，便于验证真实 nodeId 和 revision。
    for (const text of [
      '项目编号：0701-264904190288',
      '投标人名称：//填写写入正式名称',
      '单位参加贵单位组织的编号为  0701-264904190288  的  (项目名)  招投标活动，我单位郑重声明如下',
      '这是段落111111111111111111111111，请补充技术方案',
    ]) {
      await document.create.paragraph({
        at: { kind: 'documentEnd' },
        text,
        changeMode: 'direct',
        expectedRevision: snapshot.revision,
      });
      snapshot = await document.blocks.list({ includeText: true });
    }

    // 用 SDK 创建三列表格，并写入表头；场景脚本会在表格末尾追加数据行。
    const tableReceipt = await document.create.table({
      at: { kind: 'documentEnd' },
      rows: 1,
      columns: 3,
      changeMode: 'direct',
      expectedRevision: snapshot.revision,
    });
    snapshot = await document.blocks.list({ includeText: true });
    const tableCells = await document.tables.getCells({
      target: tableReceipt.table,
      rowIndex: 0,
    });
    for (const [columnIndex, text] of ['姓名', '联系方法', '地址'].entries()) {
      const cell = tableCells.cells.find(
        (entry) => entry.columnIndex === columnIndex,
      );
      if (!cell) {
        throw new Error(`测试表格缺少第 ${columnIndex + 1} 列单元格。`);
      }
      await document.tables.setCellText({
        target: cell.address,
        text,
        changeMode: 'direct',
        expectedRevision: snapshot.revision,
      });
      snapshot = await document.blocks.list({ includeText: true });
    }

    await document.save({ out: outputPath, mode: 'final' });
    await document.close({ discard: true });
    document = undefined;
    console.log(`Phase 0 测试 DOCX 已生成：${outputPath}`);
  } finally {
    if (document) {
      await document.close({ discard: true }).catch(() => undefined);
    }
    await client.dispose();
  }
}

main().catch((error: unknown) => {
  console.error('Phase 0 测试 DOCX 生成失败：', error);
  process.exitCode = 1;
});
