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

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2);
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

function splitByTokens(text: string, maxTokens: number): string[] {
  if (estimateTokens(text) <= maxTokens) {
    return [text];
  }
  const paragraphs = text.split(/\n{2,}/);
  const pieces: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    const next = current === '' ? paragraph : `${current}\n\n${paragraph}`;
    if (estimateTokens(next) > maxTokens && current !== '') {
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
