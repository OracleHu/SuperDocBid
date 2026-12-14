/**
 * 文件：step2-slice.ts
 * 职责：按章节把解析稿切成有限长度的文本块，并路由到废标、评分、格式、需求四个维度。
 */
import type { TenderSectionIndexItem } from './types';

export type ExtractDimension = 'disqualification' | 'scoring' | 'format' | 'requirements';

export interface TenderChunk {
  sectionId: string;
  sectionTitle: string;
  breadcrumb: string;
  text: string;
  dimensions: ExtractDimension[];
}

const CJK_OR_FULLWIDTH = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;

/** 偏保守的中英文混合 token 估算：中文与全角标点按 0.85 系数，其余字符按 0.4 系数，避免低估导致超窗。 */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const cjkCount = text.match(CJK_OR_FULLWIDTH)?.length ?? 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 0.85 + otherCount * 0.4);
}

export function routeDimensions(title: string, body: string): ExtractDimension[] {
  const text = `${title}\n${body}`;
  const dimensions: ExtractDimension[] = [];
  if (/废标|无效投标|无效标|视为无效|作无效|无效响应|否决|资格审查|符合性审查|形式评审|资格评审|响应性评审|★|▲/.test(text)) {
    dimensions.push('disqualification');
  }
  if (/评标|评分|分值|得分/.test(text)) {
    dimensions.push('scoring');
  }
  if (/格式|签章|密封|装订|份数|正本|副本/.test(text)) {
    dimensions.push('format');
  }
  if (/技术|参数|采购需求|售后|服务|商务|实施|资格条件|供货|验收|履约|合同包|合同条款|合同范围/.test(text)) {
    dimensions.push('requirements');
  }
  if (dimensions.length === 0 && text.replace(/\s/g, '').length >= 12) {
    dimensions.push('requirements');
  }
  return dimensions;
}

const PACK_SECTION_CAP = 8;

export interface PackedChunks {
  members: TenderChunk[];
  dimensions: ExtractDimension[];
  text: string;
}

/** 相邻短章节合并成一次模型调用。单章超过上限时仍单独发送。 */
export function packChunks(chunks: TenderChunk[], maxTokens: number): PackedChunks[] {
  const packs: TenderChunk[][] = [];
  let current: TenderChunk[] = [];
  let tokens = 0;
  const flush = (): void => {
    if (current.length === 0) {
      return;
    }
    packs.push(current);
    current = [];
    tokens = 0;
  };
  for (const chunk of chunks) {
    const size = estimateTokens(chunk.text) + 40;
    if (current.length > 0 && (current.length >= PACK_SECTION_CAP || tokens + size > maxTokens)) {
      flush();
    }
    current.push(chunk);
    tokens += size;
  }
  flush();
  return packs.map((members) => ({
    members,
    dimensions: [...new Set(members.flatMap((member) => member.dimensions))],
    text: members
      .map((member) => `[[sectionId:${member.sectionId}]]\n章节：${member.breadcrumb}\n${member.text}`)
      .join('\n\n'),
  }));
}

export function sliceTenderMarkdown(
  markdown: string,
  sections: TenderSectionIndexItem[],
  maxTokens: number,
): TenderChunk[] {
  const spans = sectionSpans(markdown, sections);
  const chunks: TenderChunk[] = [];
  for (const span of spans) {
    const dimensions = routeDimensions(span.title, span.text);
    if (dimensions.length === 0) {
      continue;
    }
    for (const piece of splitByTokens(span.text, maxTokens)) {
      chunks.push({
        sectionId: span.sectionId,
        sectionTitle: span.title,
        breadcrumb: span.breadcrumb,
        text: piece,
        dimensions,
      });
    }
  }
  return chunks;
}

interface SectionSpan {
  sectionId: string;
  title: string;
  breadcrumb: string;
  text: string;
}

function sectionSpans(markdown: string, sections: TenderSectionIndexItem[]): SectionSpan[] {
  const lines = markdown.split(/\r?\n/);
  const indexed = sections
    .filter((section) => typeof section.startLine === 'number' && section.startLine > 0)
    .sort((left, right) => (left.startLine ?? 0) - (right.startLine ?? 0));
  if (indexed.length > 0) {
    const stack: TenderSectionIndexItem[] = [];
    return indexed.map((section, index) => {
      while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 1) >= section.level) {
        stack.pop();
      }
      stack.push(section);
      const start = Math.max(0, (section.startLine ?? 1) - 1);
      const nextStart = indexed[index + 1]?.startLine;
      const end = typeof nextStart === 'number' ? Math.max(start, nextStart - 1) : lines.length;
      return {
        sectionId: section.sectionId,
        title: section.title,
        breadcrumb: stack.map((item) => item.title).join(' / '),
        text: lines.slice(start, end).join('\n'),
      };
    });
  }

  const headings: Array<{ line: number; level: number; title: string }> = [];
  lines.forEach((line, index) => {
    const match = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (match?.[1] && match[2]) {
      headings.push({ line: index, level: match[1].length, title: match[2] });
    }
  });
  if (headings.length === 0) {
    return [
      {
        sectionId: 'sec-1',
        title: '正文',
        breadcrumb: '正文',
        text: markdown,
      },
    ];
  }
  const stack: Array<{ level: number; title: string }> = [];
  return headings.map((heading, index) => {
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 1) >= heading.level) {
      stack.pop();
    }
    stack.push(heading);
    const end = headings[index + 1]?.line ?? lines.length;
    return {
      sectionId: `sec-${index + 1}`,
      title: heading.title,
      breadcrumb: stack.map((item) => item.title).join(' / '),
      text: lines.slice(heading.line, end).join('\n'),
    };
  });
}

function isMarkdownTableHeader(lines: string[]): boolean {
  if (lines.length < 2) {
    return false;
  }
  const first = (lines[0] ?? '').trim();
  const second = (lines[1] ?? '').trim();
  return first.includes('|') && /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(second);
}

/** 对无换行符的超长单行（如压缩成一行的 HTML 表格或超长段落）按字符预算安全硬切，优先在 </tr> 或句号处断行。 */
function hardSplitLongLine(line: string, maxTokens: number): string[] {
  const safeMaxTokens = Math.max(100, maxTokens);
  const parts: string[] = [];
  let cursor = 0;

  while (cursor < line.length) {
    const remaining = line.slice(cursor);
    if (estimateTokens(remaining) <= safeMaxTokens) {
      parts.push(remaining);
      break;
    }
    // 估算切分步长，再通过二进制/微调确保严格 <= safeMaxTokens
    let end = Math.min(line.length, cursor + Math.max(60, Math.floor(safeMaxTokens / 0.85)));
    while (end < line.length && estimateTokens(line.slice(cursor, end + 80)) <= safeMaxTokens) {
      end = Math.min(line.length, end + 80);
    }
    while (end > cursor + 40 && estimateTokens(line.slice(cursor, end)) > safeMaxTokens) {
      end -= 40;
    }
    // 尽量在 </tr>、句号、分号或空格处断开，减少截断标签或词组
    const windowStart = Math.max(cursor + 40, end - 200);
    const slice = line.slice(windowStart, end);
    const trIdx = slice.lastIndexOf('</tr>');
    let cut = end;
    if (trIdx >= 0) {
      cut = windowStart + trIdx + 5;
    } else {
      const punctMatch = /[。；;！？\s](?=[^。；;！？\s]*$)/.exec(slice);
      if (punctMatch && punctMatch.index !== undefined) {
        cut = windowStart + punctMatch.index + 1;
      }
    }
    if (cut <= cursor) {
      cut = Math.min(line.length, cursor + Math.max(40, Math.floor(safeMaxTokens / 0.9)));
    }
    const piece = line.slice(cursor, cut).trim();
    if (piece !== '') {
      parts.push(piece);
    }
    cursor = cut;
  }

  return parts.length > 0 ? parts : [line];
}

/** 对单个超长段落或超大表格按单换行 \n 拆块；若是 Markdown 表格，每个续块自动保留表头。 */
function splitOversizedParagraph(paragraph: string, maxTokens: number): string[] {
  const safeMaxTokens = Math.max(100, maxTokens);
  const lines = paragraph.split('\n');
  if (lines.length === 1) {
    return hardSplitLongLine(paragraph, safeMaxTokens);
  }

  const hasMdHeader = isMarkdownTableHeader(lines);
  const headerPrefix = hasMdHeader ? `${lines[0]}\n${lines[1]}` : '';
  const headerTokens = headerPrefix !== '' ? estimateTokens(headerPrefix) + 4 : 0;
  const repeatHeader = headerPrefix !== '' && headerTokens < safeMaxTokens * 0.35;
  const bodyLines = repeatHeader ? lines.slice(2) : lines;
  const effectiveBudget = repeatHeader ? Math.max(100, safeMaxTokens - headerTokens) : safeMaxTokens;

  const pieces: string[] = [];
  let current = '';

  const flush = () => {
    if (current === '') {
      return;
    }
    pieces.push(repeatHeader ? `${headerPrefix}\n${current}` : current);
    current = '';
  };

  for (const line of bodyLines) {
    if (estimateTokens(line) > effectiveBudget) {
      flush();
      for (const sub of hardSplitLongLine(line, effectiveBudget)) {
        pieces.push(repeatHeader ? `${headerPrefix}\n${sub}` : sub);
      }
      continue;
    }
    const next = current === '' ? line : `${current}\n${line}`;
    if (estimateTokens(next) > effectiveBudget && current !== '') {
      flush();
      current = line;
      continue;
    }
    current = next;
  }
  flush();

  return pieces.length > 0 ? pieces : [paragraph];
}

function splitByTokens(text: string, maxTokens: number): string[] {
  const safeMaxTokens = Math.max(100, maxTokens);
  if (estimateTokens(text) <= safeMaxTokens) {
    return [text];
  }
  const paragraphs = text.split(/\n{2,}/);
  const pieces: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if (estimateTokens(paragraph) > safeMaxTokens) {
      if (current !== '') {
        pieces.push(current);
        current = '';
      }
      pieces.push(...splitOversizedParagraph(paragraph, safeMaxTokens));
      continue;
    }
    const next = current === '' ? paragraph : `${current}\n\n${paragraph}`;
    if (estimateTokens(next) > safeMaxTokens && current !== '') {
      pieces.push(current);
      current = paragraph;
      continue;
    }
    current = next;
  }
  if (current !== '') {
    pieces.push(current);
  }
  return pieces.length > 0 ? pieces : [text];
}
