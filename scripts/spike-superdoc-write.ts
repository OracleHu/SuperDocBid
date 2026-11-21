/**
 * Phase 0 验收：文本替换、表格单元格写入、黄色底色、保存和重新读取。
 *
 * 运行：
 *   npm run spike:superdoc:write -- input.docx output.docx 旧文本 新文本 单元格文本
 *
 * 约定：输入文档至少包含一处唯一的旧文本和一张表格；默认写入第一张表格的第一个单元格。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createSuperdocApi } from '../server/superdoc';

const [inputArg, outputArg, find, replacement, cellText] = process.argv.slice(2);

async function main(): Promise<void> {
  if (!inputArg || !outputArg || !find || !replacement || !cellText) {
    throw new Error(
      '用法：npm run spike:superdoc:write -- input.docx output.docx 旧文本 新文本 单元格文本',
    );
  }

  const inputPath = path.resolve(inputArg);
  const outputPath = path.resolve(outputArg);
  if (!existsSync(inputPath)) {
    throw new Error(`输入 DOCX 不存在：${inputPath}`);
  }
  if (inputPath === outputPath) {
    throw new Error('输出 DOCX 必须与输入 DOCX 使用不同路径。');
  }

  const api = createSuperdocApi();
  let handle: Awaited<ReturnType<typeof api.open>> | undefined;
  try {
    // 先读取表格 target，再执行两种写入，保持 Document API 的查询→变更顺序。
    handle = await api.open({ path: inputPath });
    const blocks = await api.listBlocks(handle, { includeText: true });
    const table = blocks.blocks.find((block) => block.nodeType === 'table');
    if (!table) {
      throw new Error('输入 DOCX 中没有找到表格。');
    }

    const textResult = await api.replaceText(handle, {
      find,
      replacement,
    });
    const tableResult = await api.writeTableCell(handle, {
      tableNodeId: table.nodeId,
      rowIndex: 0,
      columnIndex: 0,
      text: cellText,
    });
    await api.save(handle, outputPath);
    // 副本已经保存，关闭时只丢弃内存会话，绝不回写原始 DOCX。
    await api.close(handle, { discard: true });
    handle = undefined;

    // 重新打开输出文件，通过内容而不是文件大小确认两种写入都已落盘。
    const output = await api.readBlocks(outputPath, { includeText: true });
    const outputText = output.blocks
      .map((block) => block.text ?? block.textPreview ?? '')
      .join('\n');
    if (!outputText.includes(replacement)) {
      throw new Error(`重新读取输出 DOCX 未找到替换文本：${replacement}`);
    }
    if (!outputText.includes(cellText)) {
      throw new Error(`重新读取输出 DOCX 未找到表格单元格文本：${cellText}`);
    }

    console.log(
      JSON.stringify(
        {
          inputPath,
          outputPath,
          replacementVerified: true,
          tableCellVerified: true,
          textReceipt: textResult.receipts,
          tableReceipt: tableResult.receipts,
        },
        null,
        2,
      ),
    );
  } finally {
    if (handle) {
      await api.close(handle).catch(() => undefined);
    }
    await api.dispose();
  }
}

main().catch((error: unknown) => {
  console.error('Phase 0 验收失败：', error);
  process.exitCode = 1;
});
