/**
 * 文件：kb-content.ts
 * 职责：安全解析 RAGFlow 返回的 HTML 表格与 Markdown 表格切片，供界面用真实表格渲染，
 * 并在“插入文本/复制文本”时转换成整洁可读的纯文本，避免原样露出 <table><tr><td> 标签。
 */

export interface KnowledgeTableCell {
  text: string;
  isHeader: boolean;
  colspan: number;
  rowspan: number;
}

export type KnowledgeContentBlock =
  | { kind: 'text'; text: string }
  | { kind: 'table'; rows: KnowledgeTableCell[][] };

function cleanCellText(raw: string): string {
  return raw
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parsePositiveSpan(attr: string | null): number {
  if (!attr) {
    return 1;
  }
  const n = Number.parseInt(attr, 10);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : 1;
}

function extractHtmlTableRows(tableHtml: string): KnowledgeTableCell[][] {
  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(tableHtml, 'text/html');
    const tableEl = doc.querySelector('table');
    if (tableEl) {
      const rows: KnowledgeTableCell[][] = [];
      const trNodes = Array.from(tableEl.querySelectorAll('tr'));
      for (const tr of trNodes) {
        // 避免把嵌套子表的行重复算进来
        if (tr.closest('table') !== tableEl) {
          continue;
        }
        const cells: KnowledgeTableCell[] = [];
        for (const child of Array.from(tr.children)) {
          const tag = child.tagName.toLowerCase();
          if (tag !== 'th' && tag !== 'td') {
            continue;
          }
          cells.push({
            text: cleanCellText(child.textContent ?? ''),
            isHeader: tag === 'th',
            colspan: parsePositiveSpan(child.getAttribute('colspan')),
            rowspan: parsePositiveSpan(child.getAttribute('rowspan')),
          });
        }
        if (cells.length > 0 && cells.some((c) => c.text !== '')) {
          rows.push(cells);
        }
      }
      if (rows.length > 0) {
        return rows;
      }
    }
  }

  // 非浏览器环境回退：轻量正则解析
  const rows: KnowledgeTableCell[][] = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)(?:<\/tr>|(?=<tr\b)|$)/gi;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(tableHtml)) !== null) {
    const rowHtml = trMatch[1] ?? '';
    const cells: KnowledgeTableCell[] = [];
    const cellRegex = /<(th|td)\b([^>]*)>([\s\S]*?)(?:<\/\1>|(?=<(?:th|td)\b)|$)/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      const tag = (cellMatch[1] ?? 'td').toLowerCase();
      const attrs = cellMatch[2] ?? '';
      const inner = (cellMatch[3] ?? '').replace(/<[^>]+>/g, ' ');
      const colspanMatch = /colspan\s*=\s*["']?(\d+)/i.exec(attrs);
      const rowspanMatch = /rowspan\s*=\s*["']?(\d+)/i.exec(attrs);
      cells.push({
        text: cleanCellText(inner),
        isHeader: tag === 'th',
        colspan: parsePositiveSpan(colspanMatch?.[1] ?? null),
        rowspan: parsePositiveSpan(rowspanMatch?.[1] ?? null),
      });
    }
    if (cells.length > 0 && cells.some((c) => c.text !== '')) {
      rows.push(cells);
    }
  }
  return rows;
}

function splitMarkdownCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cleanCellText(cell));
}

function isMarkdownDividerLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) {
    return false;
  }
  return /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function parseMarkdownTextIntoBlocks(text: string): KnowledgeContentBlock[] {
  const lines = text.split('\n');
  const blocks: KnowledgeContentBlock[] = [];
  let textBuf: string[] = [];

  const flushText = () => {
    const joined = textBuf.join('\n').trim();
    if (joined !== '') {
      blocks.push({ kind: 'text', text: joined });
    }
    textBuf = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const next = lines[i + 1] ?? '';
    if (line.includes('|') && isMarkdownDividerLine(next)) {
      const headerCells = splitMarkdownCells(line);
      if (headerCells.length >= 2) {
        flushText();
        const rows: KnowledgeTableCell[][] = [
          headerCells.map((cell) => ({ text: cell, isHeader: true, colspan: 1, rowspan: 1 })),
        ];
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i] ?? '';
          if (!rowLine.includes('|') || rowLine.trim() === '') {
            break;
          }
          const bodyCells = splitMarkdownCells(rowLine);
          if (bodyCells.length > 0 && bodyCells.some((c) => c !== '')) {
            rows.push(
              bodyCells.map((cell) => ({ text: cell, isHeader: false, colspan: 1, rowspan: 1 })),
            );
          }
          i += 1;
        }
        blocks.push({ kind: 'table', rows });
        continue;
      }
    }
    textBuf.push(line);
    i += 1;
  }

  flushText();
  return blocks;
}

/** 将 RAGFlow 检索切片拆分为普通文本块与结构化表格块（同时支持 HTML <table> 和 Markdown 表格）。 */
export function parseKnowledgeContent(raw: string): KnowledgeContentBlock[] {
  const input = (raw ?? '').trim();
  if (input === '') {
    return [];
  }

  if (!/<table\b/i.test(input)) {
    return parseMarkdownTextIntoBlocks(input);
  }

  const blocks: KnowledgeContentBlock[] = [];
  // 兼容被截断未闭合的 <table>
  const tableRegex = /<table\b[\s\S]*?(?:<\/table>|$)/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tableRegex.exec(input)) !== null) {
    const before = input.slice(lastIndex, match.index).trim();
    if (before !== '') {
      blocks.push(...parseMarkdownTextIntoBlocks(before));
    }
    const tableHtml = match[0];
    const rows = extractHtmlTableRows(tableHtml);
    if (rows.length > 0) {
      blocks.push({ kind: 'table', rows });
    } else {
      const stripped = cleanCellText(tableHtml.replace(/<[^>]+>/g, ' '));
      if (stripped !== '') {
        blocks.push({ kind: 'text', text: stripped });
      }
    }
    lastIndex = match.index + tableHtml.length;
  }

  const after = input.slice(lastIndex).trim();
  if (after !== '') {
    blocks.push(...parseMarkdownTextIntoBlocks(after));
  }
  return blocks;
}

/** 将含 HTML/Markdown 表格的知识库片段转为整洁纯文本，方便复制到剪贴板或插入编辑器。 */
export function formatKnowledgePlainText(raw: string): string {
  const blocks = parseKnowledgeContent(raw);
  if (blocks.length === 0) {
    return raw.trim();
  }
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'text') {
      parts.push(block.text);
      continue;
    }
    const lines = block.rows
      .map((row) => {
        const nonEmpty = row.map((c) => c.text).filter((t) => t !== '');
        if (nonEmpty.length === 0) {
          return '';
        }
        // 常见的两列键值对表格（如营业执照：名称 | 某某公司）输出为「键：值」
        if (row.length === 2 && !row[0]?.isHeader && row[0]?.text && row[1]?.text) {
          return `${row[0].text}：${row[1].text}`;
        }
        return nonEmpty.join(' | ');
      })
      .filter((line) => line !== '');
    if (lines.length > 0) {
      parts.push(lines.join('\n'));
    }
  }
  return parts.join('\n\n').trim();
}
