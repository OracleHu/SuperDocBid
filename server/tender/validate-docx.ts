/**
 * 文件：validate-docx.ts
 * 职责：对编辑器实时导出的应答书 .docx 执行三维校验：
 *   1. 文字校验（占位符/模板残留、基础信息一致性、废标与实质性要求响应覆盖）；
 *   2. 评分点校验（全部评分项的正文覆盖度 + 评分索引表核对，可选 AI 语义复核）；
 *   3. 表格项校验（解析 XML <w:tbl>，校验必附表格存在性、列头完整性、空表/空栏、响应表/评分表填报质量）。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import JSZip from 'jszip';
import { z } from 'zod';
import { parseModelJson, sanitizeModelText } from '../../shared/model-messages';
import type { TenderEnv } from './env';
import type {
  DocxValidationReport,
  RequiredTable,
  ScoringValidationItem,
  TableValidationItem,
  TenderSpecJson,
  TextValidationItem,
  ValidationStatus,
} from './types';

export interface ParsedParagraph {
  index: number;
  text: string;
  isHeading: boolean;
}

export interface ParsedTable {
  index: number;
  titleHint: string;
  headers: string[];
  rows: string[][];
  emptyCellCount: number;
  placeholderCells: string[];
}

export interface ParsedDocxStructure {
  paragraphs: ParsedParagraph[];
  tables: ParsedTable[];
  headerFooterTexts: string[];
  fullText: string;
}

const PLACEHOLDER_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: '模板占位符', regex: /\{\{[^}]{1,80}\}\}/g },
  { label: '待补充标记', regex: /\[(?:待人工补充|待补充|请填写|填写|此处填写|插入|待填)[^\]]{0,60}\]/g },
  { label: '空白下划线', regex: /_{4,}/g },
  { label: '示例单位/名称', regex: /(?:XX|XXX|某某|××)(?:公司|有限(?:责任)?公司|项目|单位|银行)/gi },
];

const STOP_WORDS = new Set([
  '投标人', '供应商', '招标人', '采购人', '招标文件', '投标文件', '响应文件', '应答文件',
  '应当', '应该', '必须', '须提供', '提供', '满足', '要求', '符合', '具备', '具有',
  '相关', '内容', '说明', '情况', '证明', '材料', '文件', '方案', '项目', '本次',
  '以及', '或者', '并且', '包括', '不得', '不能', '以上', '以下', '不少于', '不低于',
  '其中', '进行', '按照', '根据', '关于', '需要', '确保', '保证', '承诺', '加盖', '公章',
]);

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&');
}

function extractXmlText(xml: string): string {
  const parts: string[] = [];
  const token = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(xml)) !== null) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
    } else if (match[0].startsWith('<w:tab')) {
      parts.push('\t');
    } else {
      parts.push('\n');
    }
  }
  return parts.join('').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

function isHeadingParagraph(pXml: string): boolean {
  if (/<w:outlineLvl\b/.test(pXml)) {
    return true;
  }
  const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(pXml);
  const style = styleMatch?.[1] ?? '';
  return /heading|标题|title|toc/i.test(style) || /^[1-6]$/.test(style);
}

/** 扫描 <w:body> 的顶层 <w:p> 和 <w:tbl>（处理嵌套表格，避免把子表格拆散）。 */
function splitBodyElements(bodyXml: string): Array<{ kind: 'p' | 'tbl'; xml: string }> {
  const elements: Array<{ kind: 'p' | 'tbl'; xml: string }> = [];
  let cursor = 0;
  while (cursor < bodyXml.length) {
    const nextP = bodyXml.indexOf('<w:p', cursor);
    const nextTbl = bodyXml.indexOf('<w:tbl', cursor);
    const pValid = nextP >= 0 && /^<w:p(?:[\s>/])/.test(bodyXml.slice(nextP, nextP + 6));
    const tblValid = nextTbl >= 0 && /^<w:tbl(?:[\s>/])/.test(bodyXml.slice(nextTbl, nextTbl + 8));

    let pos = -1;
    let kind: 'p' | 'tbl' | null = null;
    if (pValid && (!tblValid || nextP < nextTbl)) {
      pos = nextP;
      kind = 'p';
    } else if (tblValid) {
      pos = nextTbl;
      kind = 'tbl';
    } else {
      const candidates = [nextP, nextTbl].filter((index) => index >= 0);
      if (candidates.length === 0) {
        break;
      }
      cursor = Math.min(...candidates) + 4;
      continue;
    }

    const openTag = kind === 'p' ? '<w:p' : '<w:tbl';
    const closeTag = kind === 'p' ? '</w:p>' : '</w:tbl>';
    const openEnd = bodyXml.indexOf('>', pos);
    if (openEnd < 0) {
      break;
    }
    if (bodyXml[openEnd - 1] === '/') {
      elements.push({ kind, xml: bodyXml.slice(pos, openEnd + 1) });
      cursor = openEnd + 1;
      continue;
    }
    let depth = 1;
    let scan = openEnd + 1;
    while (depth > 0 && scan < bodyXml.length) {
      const nextOpen = bodyXml.indexOf(openTag, scan);
      const nextClose = bodyXml.indexOf(closeTag, scan);
      if (nextClose < 0) {
        scan = bodyXml.length;
        break;
      }
      if (
        nextOpen >= 0
        && nextOpen < nextClose
        && new RegExp(`^${openTag}(?:[\\s>/])`).test(bodyXml.slice(nextOpen, nextOpen + openTag.length + 2))
      ) {
        const tagEnd = bodyXml.indexOf('>', nextOpen);
        if (tagEnd >= 0 && bodyXml[tagEnd - 1] !== '/') {
          depth += 1;
        }
        scan = tagEnd >= 0 ? tagEnd + 1 : nextOpen + openTag.length;
      } else {
        depth -= 1;
        scan = nextClose + closeTag.length;
      }
    }
    elements.push({ kind, xml: bodyXml.slice(pos, scan) });
    cursor = scan;
  }
  return elements;
}

function extractDirectTags(xml: string, tagName: string): string[] {
  const results: string[] = [];
  const openTag = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf(openTag, cursor);
    if (start < 0) {
      break;
    }
    const nextChar = xml[start + openTag.length] ?? '';
    if (nextChar !== '>' && nextChar !== ' ' && nextChar !== '/') {
      cursor = start + openTag.length;
      continue;
    }
    const openEnd = xml.indexOf('>', start);
    if (openEnd < 0) {
      break;
    }
    if (xml[openEnd - 1] === '/') {
      results.push(xml.slice(start, openEnd + 1));
      cursor = openEnd + 1;
      continue;
    }
    let depth = 1;
    let scan = openEnd + 1;
    while (depth > 0 && scan < xml.length) {
      const nextOpen = xml.indexOf(openTag, scan);
      const nextClose = xml.indexOf(closeTag, scan);
      if (nextClose < 0) {
        scan = xml.length;
        break;
      }
      const validOpen = nextOpen >= 0
        && nextOpen < nextClose
        && ['>', ' ', '/'].includes(xml[nextOpen + openTag.length] ?? '');
      if (validOpen) {
        const tagEnd = xml.indexOf('>', nextOpen);
        if (tagEnd >= 0 && xml[tagEnd - 1] !== '/') {
          depth += 1;
        }
        scan = tagEnd >= 0 ? tagEnd + 1 : nextOpen + openTag.length;
      } else {
        depth -= 1;
        scan = nextClose + closeTag.length;
      }
    }
    results.push(xml.slice(start, scan));
    cursor = scan;
  }
  return results;
}

function findPlaceholdersInText(text: string): string[] {
  const hits: string[] = [];
  for (const { regex } of PLACEHOLDER_PATTERNS) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const value = match[0].trim();
      if (value !== '') {
        hits.push(value);
      }
    }
  }
  return hits;
}

function parseTableXml(tblXml: string, index: number, titleHint: string): ParsedTable {
  const trList = extractDirectTags(tblXml, 'w:tr');
  const matrix: string[][] = [];
  for (const tr of trList) {
    const tcList = extractDirectTags(tr, 'w:tc');
    const row = tcList.map((tc) => extractXmlText(tc));
    if (row.length > 0) {
      matrix.push(row);
    }
  }
  const nonEmptyStart = matrix.findIndex((row) => row.some((cell) => cell !== ''));
  const headers = nonEmptyStart >= 0 ? (matrix[nonEmptyStart] ?? []) : [];
  const rows = nonEmptyStart >= 0 ? matrix.slice(nonEmptyStart + 1) : [];

  let emptyCellCount = 0;
  const placeholderCells: string[] = [];
  for (const row of rows) {
    for (const cell of row) {
      const trimmed = cell.trim();
      if (trimmed === '') {
        emptyCellCount += 1;
      } else {
        const found = findPlaceholdersInText(trimmed);
        if (found.length > 0) {
          placeholderCells.push(...found);
        }
      }
    }
  }

  return {
    index,
    titleHint,
    headers,
    rows,
    emptyCellCount,
    placeholderCells,
  };
}

export async function parseDocxStructure(docxBytes: Buffer): Promise<ParsedDocxStructure> {
  const zip = await JSZip.loadAsync(docxBytes);
  const docXml = await zip.file('word/document.xml')?.async('string');
  if (!docXml) {
    throw new Error('文档缺少 word/document.xml，无法校验。');
  }
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(docXml);
  const bodyXml = bodyMatch?.[1] ?? docXml;
  const elements = splitBodyElements(bodyXml);

  const paragraphs: ParsedParagraph[] = [];
  const tables: ParsedTable[] = [];
  const recentParagraphs: string[] = [];

  for (const element of elements) {
    if (element.kind === 'p') {
      const text = extractXmlText(element.xml);
      if (text !== '') {
        paragraphs.push({
          index: paragraphs.length,
          text,
          isHeading: isHeadingParagraph(element.xml) || /^第[一二三四五六七八九十\d]+[章节部分]|^\d+(?:\.\d+){0,3}\s+\S/.test(text),
        });
        recentParagraphs.push(text);
        if (recentParagraphs.length > 3) {
          recentParagraphs.shift();
        }
      }
    } else {
      const hint = [...recentParagraphs]
        .reverse()
        .find((line) => line.length >= 2 && line.length <= 60)
        ?? '';
      tables.push(parseTableXml(element.xml, tables.length, hint));
    }
  }

  const headerFooterTexts: string[] = [];
  for (const name of Object.keys(zip.files)) {
    if (/^word\/(?:header|footer)\d*\.xml$/i.test(name)) {
      const xml = await zip.file(name)?.async('string');
      if (xml) {
        const text = extractXmlText(xml);
        if (text !== '') {
          headerFooterTexts.push(text);
        }
      }
    }
  }

  const tableLines = tables.flatMap((table) => [
    table.titleHint,
    table.headers.join(' | '),
    ...table.rows.map((row) => row.join(' | ')),
  ]);
  const fullText = [
    ...headerFooterTexts,
    ...paragraphs.map((item) => item.text),
    ...tableLines,
  ]
    .filter((line) => line !== '')
    .join('\n');

  return { paragraphs, tables, headerFooterTexts, fullText };
}

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\u3000·•\-—_()（）【】[\]《》“”"'：:，,。；;、！？!?]/g, '');
}

function extractKeywords(text: string): string[] {
  const cleaned = text
    .replace(/[（(][^）)]{0,12}[）)]/g, ' ')
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ');
  const tokens: string[] = [];
  for (const part of cleaned.split(/\s+/)) {
    const trimmed = part.trim();
    if (trimmed.length < 2) {
      continue;
    }
    if (/^[A-Za-z0-9]+$/.test(trimmed)) {
      if (trimmed.length >= 2) {
        tokens.push(trimmed.toLowerCase());
      }
      continue;
    }
    if (trimmed.length <= 6) {
      if (!STOP_WORDS.has(trimmed)) {
        tokens.push(trimmed);
      }
      continue;
    }
    // 中文长词按 2-4 字片段切分，去掉停用词，保证匹配稳定
    for (let size = 4; size >= 2; size -= 2) {
      for (let i = 0; i <= trimmed.length - size; i += 2) {
        const gram = trimmed.slice(i, i + size);
        if (!STOP_WORDS.has(gram)) {
          tokens.push(gram);
        }
      }
    }
  }
  return Array.from(new Set(tokens)).slice(0, 14);
}

function findBestSnippet(
  keywords: string[],
  paragraphs: ParsedParagraph[],
  tables: ParsedTable[],
): { ratio: number; matched: string[]; snippet?: string; locateHint?: string } {
  if (keywords.length === 0) {
    return { ratio: 0, matched: [] };
  }
  const candidates: Array<{ text: string; locate: string }> = [
    ...paragraphs.map((p) => ({ text: p.text, locate: p.text.slice(0, 24) })),
    ...tables.flatMap((t) =>
      t.rows.map((row) => {
        const joined = `${t.titleHint} ${row.join(' ')}`.trim();
        return { text: joined, locate: (row.find((cell) => cell.length >= 2) ?? t.titleHint).slice(0, 24) };
      }),
    ),
  ];

  let bestCount = 0;
  let bestMatched: string[] = [];
  let bestCandidate: { text: string; locate: string } | undefined;

  for (const candidate of candidates) {
    const lower = candidate.text.toLowerCase();
    const matched = keywords.filter((kw) => lower.includes(kw));
    if (matched.length > bestCount) {
      bestCount = matched.length;
      bestMatched = matched;
      bestCandidate = candidate;
    }
  }

  // 同时统计全文整体命中率（因为条款响应可能分散在同一章节的多段）
  const wholeLower = candidates.map((c) => c.text.toLowerCase()).join('\n');
  const wholeMatched = keywords.filter((kw) => wholeLower.includes(kw));
  const effectiveRatio = Math.max(
    bestCount / keywords.length,
    (wholeMatched.length / keywords.length) * 0.85,
  );

  return {
    ratio: effectiveRatio,
    matched: bestMatched.length > 0 ? bestMatched : wholeMatched,
    snippet: bestCandidate?.text.slice(0, 120),
    locateHint: bestCandidate?.locate,
  };
}

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 壹: 1, 贰: 2, 叁: 3, 肆: 4, 伍: 5, 陆: 6, 柒: 7, 捌: 8, 玖: 9,
};
const CN_SMALL_UNITS: Record<string, number> = {
  拾: 10, 佰: 100, 仟: 1000,
};

/** 解析中文大写金额（如「壹拾贰万捌仟元整」「叁佰伍拾万元整」）为元数值。无法解析时返回 null。 */
export function parseChineseAmount(raw: string): number | null {
  const cleaned = raw.replace(/[\s整正人民币]/g, '');
  if (cleaned === '' || !/[零〇壹贰叁肆伍陆柒捌玖拾佰仟万亿]/.test(cleaned)) {
    return null;
  }
  const [integerPart = '', decimalPart = ''] = cleaned.split(/[元圆]/);
  let total = 0;
  let section = 0;
  let number = 0;
  let seenToken = false;

  for (const ch of integerPart) {
    if (ch in CN_DIGITS) {
      number = CN_DIGITS[ch]!;
      seenToken = true;
    } else if (ch in CN_SMALL_UNITS) {
      const unit = CN_SMALL_UNITS[ch]!;
      section += (number === 0 && !seenToken ? 1 : number) * unit;
      number = 0;
      seenToken = true;
    } else if (ch === '万') {
      section += number;
      total += (section === 0 ? 1 : section) * 10_000;
      section = 0;
      number = 0;
      seenToken = true;
    } else if (ch === '亿') {
      section += number;
      total += (section === 0 ? 1 : section) * 100_000_000;
      section = 0;
      number = 0;
      seenToken = true;
    } else {
      return null;
    }
  }
  total += section + number;

  let fraction = 0;
  if (decimalPart !== '') {
    let cur = 0;
    for (const ch of decimalPart) {
      if (ch in CN_DIGITS) {
        cur = CN_DIGITS[ch]!;
        seenToken = true;
      } else if (ch === '角') {
        fraction += cur * 0.1;
        cur = 0;
      } else if (ch === '分') {
        fraction += cur * 0.01;
        cur = 0;
      } else {
        return null;
      }
    }
  }
  return seenToken ? Math.round((total + fraction) * 100) / 100 : null;
}

function normalizeDurationDays(value: number, unit: string): { canonical: number; group: 'days' | 'months' } {
  if (/年/.test(unit)) {
    return { canonical: Math.round(value * 12 * 10) / 10, group: 'months' };
  }
  if (/月/.test(unit)) {
    return { canonical: Math.round(value * 10) / 10, group: 'months' };
  }
  if (/周/.test(unit)) {
    return { canonical: Math.round(value * 7 * 10) / 10, group: 'days' };
  }
  return { canonical: Math.round(value * 10) / 10, group: 'days' };
}

function runConsistencyChecks(doc: ParsedDocxStructure): TextValidationItem[] {
  const items: TextValidationItem[] = [];
  const checkedLabels: string[] = [];
  let conflictFound = false;

  const lines = [
    ...doc.paragraphs.map((p) => p.text),
    ...doc.tables.flatMap((t) => t.rows.map((r) => r.join(' '))),
  ];

  // A. 投标人名称一致性
  const bidderNames = new Map<string, string>();
  const bidderRegex = /(?:投标人|投标单位|供应商)(?:名称)?[：:]\s*([^\n，,。；;（）()]{2,40}?(?:公司|研究院|研究所|中心|厂|院|集团|工作室|商行|事务所))/g;
  for (const line of lines) {
    bidderRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = bidderRegex.exec(line)) !== null) {
      const name = (match[1] ?? '').trim();
      if (name === '' || /(?:XX|XXX|某某|××)/i.test(name)) {
        continue;
      }
      const key = normalizeText(name);
      if (!bidderNames.has(key)) {
        bidderNames.set(key, name);
      }
    }
  }
  if (bidderNames.size > 0) {
    checkedLabels.push('投标人名称');
    if (bidderNames.size > 1) {
      conflictFound = true;
      const values = Array.from(bidderNames.values());
      items.push({
        id: 'TEXT-CONSISTENCY-BIDDER',
        kind: 'consistency',
        title: `投标人名称前后不一致（共 ${values.length} 个不同名称）`,
        status: 'error',
        detail: `全文出现多个不同投标人名称：${values.map((v) => `「${v}」`).join('、')}，请核对是否混用旧标书主体名称。`,
        locateHint: values[1] ?? values[0],
      });
    }
  }

  // B. 工期 / 交货期一致性
  const durations = new Map<string, string>();
  const durationRegex = /(?:工期|交货期|交付周期|实施周期|完工期)[：:为不超过最多以内\s]{0,6}(\d+(?:\.\d+)?)\s*(?:个)?(自然日|工作日|日历天|天|日|周|个月|月|年)/g;
  for (const line of lines) {
    durationRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = durationRegex.exec(line)) !== null) {
      const num = Number(match[1]);
      const unit = match[2] ?? '';
      if (!Number.isFinite(num) || num <= 0) {
        continue;
      }
      const norm = normalizeDurationDays(num, unit);
      const key = `${norm.group}:${norm.canonical}`;
      if (!durations.has(key)) {
        durations.set(key, `${match[1]}${unit}`);
      }
    }
  }
  if (durations.size > 0) {
    checkedLabels.push('工期/交货期');
    if (durations.size > 1) {
      conflictFound = true;
      const values = Array.from(durations.values());
      items.push({
        id: 'TEXT-CONSISTENCY-DURATION',
        kind: 'consistency',
        title: `工期/交货期前后不一致`,
        status: 'error',
        detail: `全文多处工期/交货期表述不一致：${values.map((v) => `「${v}」`).join('、')}，请统一核对。`,
        locateHint: values[1] ?? values[0],
      });
    }
  }

  // C. 质保期 / 维保期一致性
  const warranties = new Map<string, string>();
  const warrantyRegex = /(?:质保期|质量保证期|免费质保|维保期|保修期)[：:为不少于至少\s]{0,6}(\d+(?:\.\d+)?)\s*(?:个)?(年|个月|月|天|日)/g;
  for (const line of lines) {
    warrantyRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = warrantyRegex.exec(line)) !== null) {
      const num = Number(match[1]);
      const unit = match[2] ?? '';
      if (!Number.isFinite(num) || num <= 0) {
        continue;
      }
      const norm = normalizeDurationDays(num, unit);
      const key = `${norm.group}:${norm.canonical}`;
      if (!warranties.has(key)) {
        warranties.set(key, `${match[1]}${unit}`);
      }
    }
  }
  if (warranties.size > 0) {
    checkedLabels.push('质保期');
    if (warranties.size > 1) {
      conflictFound = true;
      const values = Array.from(warranties.values());
      items.push({
        id: 'TEXT-CONSISTENCY-WARRANTY',
        kind: 'consistency',
        title: `质保期/维保期前后不一致`,
        status: 'error',
        detail: `全文多处质保期表述不一致：${values.map((v) => `「${v}」`).join('、')}，请统一核对。`,
        locateHint: values[1] ?? values[0],
      });
    }
  }

  // D. 金额大小写一致性 & 投标总价前后一致性
  const totalQuotes = new Map<number, string>();
  let checkedAmountPair = false;
  const lowerRegex = /(?:小写[：:\s]*|￥|¥|RMB\s*|人民币\s*)(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*元?/gi;
  const upperRegex = /(?:大写[：:\s]*|人民币\s*)([零〇壹贰叁肆伍陆柒捌玖拾佰仟万亿元圆角分整]{3,})/g;
  const totalPriceRegex = /(?:投标总价|总报价|报价总计|合同总价)[^\n\d￥¥]{0,12}(?:￥|¥|RMB|人民币)?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/gi;

  for (const line of lines) {
    // 成对校验大小写金额
    lowerRegex.lastIndex = 0;
    upperRegex.lastIndex = 0;
    const lowerMatch = lowerRegex.exec(line);
    const upperMatch = upperRegex.exec(line);
    if (lowerMatch?.[1] && upperMatch?.[1]) {
      const lowerVal = Number(lowerMatch[1].replace(/,/g, ''));
      const upperVal = parseChineseAmount(upperMatch[1]);
      if (Number.isFinite(lowerVal) && upperVal !== null) {
        checkedAmountPair = true;
        if (Math.abs(lowerVal - upperVal) >= 0.01) {
          conflictFound = true;
          items.push({
            id: `TEXT-CONSISTENCY-AMOUNT-${items.length + 1}`,
            kind: 'consistency',
            title: '金额大小写不一致',
            status: 'error',
            detail: `同一处的小写金额「${lowerMatch[1]}」（${lowerVal} 元）与大写金额「${upperMatch[1]}」（折合 ${upperVal} 元）不符。`,
            locateHint: upperMatch[1].slice(0, 16),
          });
        }
      }
    }

    // 收集投标总价
    totalPriceRegex.lastIndex = 0;
    let totalMatch: RegExpExecArray | null;
    while ((totalMatch = totalPriceRegex.exec(line)) !== null) {
      const rawNum = totalMatch[1] ?? '';
      const val = Number(rawNum.replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0 && !totalQuotes.has(val)) {
        totalQuotes.set(val, rawNum);
      }
    }
  }
  if (checkedAmountPair || totalQuotes.size > 0) {
    checkedLabels.push('金额大小写/总报价');
  }
  if (totalQuotes.size > 1) {
    conflictFound = true;
    const values = Array.from(totalQuotes.values());
    items.push({
      id: 'TEXT-CONSISTENCY-TOTAL-PRICE',
      kind: 'consistency',
      title: '投标总价前后不一致',
      status: 'error',
      detail: `全文多处投标总价不一致：${values.map((v) => `「${v}」`).join('、')}，请核对报价函与明细表。`,
      locateHint: values[1] ?? values[0],
    });
  }

  if (!conflictFound && checkedLabels.length > 0) {
    items.push({
      id: 'TEXT-CONSISTENCY-OK',
      kind: 'consistency',
      title: '关键信息前后一致性检查',
      status: 'pass',
      detail: `已核对 ${checkedLabels.join('、')}，未发现前后矛盾或大小写不符。`,
    });
  }

  return items;
}

function runTextChecks(doc: ParsedDocxStructure, spec: TenderSpecJson): TextValidationItem[] {
  const items: TextValidationItem[] = [];
  const normFull = normalizeText(doc.fullText);

  // 1. 占位符与模板残留检查
  const placeholderHits: Array<{ token: string; context: string }> = [];
  for (const para of doc.paragraphs) {
    for (const token of findPlaceholdersInText(para.text)) {
      placeholderHits.push({ token, context: para.text.slice(0, 80) });
    }
  }
  for (const text of doc.headerFooterTexts) {
    for (const token of findPlaceholdersInText(text)) {
      placeholderHits.push({ token, context: `页眉/页脚：${text.slice(0, 80)}` });
    }
  }
  for (const table of doc.tables) {
    for (const token of table.placeholderCells) {
      placeholderHits.push({ token, context: `表格「${table.titleHint || `表${table.index + 1}`}」` });
    }
  }

  const seenPlaceholder = new Set<string>();
  const uniquePlaceholders = placeholderHits.filter((hit) => {
    const key = `${hit.token}@${hit.context.slice(0, 20)}`;
    if (seenPlaceholder.has(key)) {
      return false;
    }
    seenPlaceholder.add(key);
    return true;
  });

  if (uniquePlaceholders.length === 0) {
    items.push({
      id: 'TEXT-PLACEHOLDER-OK',
      kind: 'placeholder',
      title: '占位符与模板残留检查',
      status: 'pass',
      detail: '未发现未替换的 {{...}}、[待补充]、空白下划线或示例单位字样。',
    });
  } else {
    uniquePlaceholders.slice(0, 20).forEach((hit, index) => {
      items.push({
        id: `TEXT-PLACEHOLDER-${index + 1}`,
        kind: 'placeholder',
        title: `残留未填项：${hit.token}`,
        status: 'error',
        detail: `位置：${hit.context}`,
        locateHint: hit.token,
      });
    });
  }

  // 2. 基础信息核对（项目名称、招标编号）
  const projectName = spec.projectMeta.projectName?.trim() ?? '';
  if (projectName !== '') {
    const hit = normFull.includes(normalizeText(projectName));
    items.push({
      id: 'TEXT-META-NAME',
      kind: 'project_meta',
      title: `项目名称核对：${projectName}`,
      status: hit ? 'pass' : 'warning',
      detail: hit
        ? '应答书中已正确包含招标项目名称。'
        : '应答书全文未精确匹配到该招标项目名称，请确认封面与函件是否已更新为本标名称。',
      locateHint: projectName.slice(0, 16),
    });
  }

  const tenderNo = spec.projectMeta.tenderNo?.trim() ?? '';
  if (tenderNo !== '') {
    const hit = normFull.includes(normalizeText(tenderNo));
    const mentionedNos = Array.from(
      doc.fullText.matchAll(/(?:招标编号|项目编号|采购编号|文件编号)[：:\s]*([A-Za-z0-9][A-Za-z0-9\-_/]{4,})/g),
      (match) => match[1]?.trim() ?? '',
    ).filter((value) => value !== '');
    const conflicting = mentionedNos.filter((value) => normalizeText(value) !== normalizeText(tenderNo));

    if (conflicting.length > 0) {
      items.push({
        id: 'TEXT-META-NO-CONFLICT',
        kind: 'project_meta',
        title: `招标编号疑似冲突：${conflicting[0]}`,
        status: 'error',
        detail: `招标书编号为「${tenderNo}」，但文档中出现不同编号「${Array.from(new Set(conflicting)).join('、')}」，疑似残留旧标书信息。`,
        locateHint: conflicting[0],
      });
    } else {
      items.push({
        id: 'TEXT-META-NO',
        kind: 'project_meta',
        title: `招标编号核对：${tenderNo}`,
        status: hit ? 'pass' : 'warning',
        detail: hit
          ? '应答书中已正确包含本项目的招标编号。'
          : '应答书全文未找到该招标编号，请核对封面、投标函与页眉。',
        locateHint: tenderNo,
      });
    }
  }

  // 2.5 全文关键信息前后一致性检查（投标人名称、工期、质保期、金额大小写与总报价）
  items.push(...runConsistencyChecks(doc));

  // 3. 废标条款检查（跳过人工取消勾选的条目）
  for (const rule of spec.disqualificationRules) {
    if (rule.enabled === false) {
      continue;
    }
    const keywords = extractKeywords(rule.summary);
    const match = findBestSnippet(keywords, doc.paragraphs, doc.tables);
    const hasNegativeConflict = Boolean(
      match.snippet && /(?:负偏离|不满足|无法满足|不能满足|暂不支持)/.test(match.snippet),
    );
    let status: ValidationStatus = 'pass';
    let detail = '';
    if (hasNegativeConflict) {
      status = 'error';
      detail = `该废标红线附近出现疑似负偏离/不满足表述：「${match.snippet}」`;
    } else if (match.ratio >= 0.45) {
      status = 'pass';
      detail = match.snippet ? `已匹配响应内容：「${match.snippet}」` : '已在文档中找到响应线索。';
    } else if (match.ratio >= 0.22) {
      status = 'warning';
      detail = match.snippet
        ? `仅部分命中关键词（${match.matched.join('、')}），建议人工复核是否已完整响应废标条款。`
        : '响应线索偏弱，建议人工核对。';
    } else {
      status = 'error';
      detail = '文档中未找到对该废标条款的明确响应内容，存在废标风险。';
    }
    items.push({
      id: rule.ruleId,
      kind: 'disqualification',
      title: `[废标条款] ${rule.summary.slice(0, 60)}`,
      status,
      detail,
      locateHint: match.locateHint,
      sourceQuote: rule.sourceQuote || undefined,
    });
  }

  // 4. 实质性/主要需求检查（跳过人工取消勾选的条目）
  for (const req of spec.requirements.filter((item) => item.enabled !== false).slice(0, 60)) {
    const keywords = extractKeywords(req.summary);
    const match = findBestSnippet(keywords, doc.paragraphs, doc.tables);
    const isMandatoryClause = /必须|须|不得|严禁|应当|★|\*/.test(req.summary);
    const hasNegativeConflict = Boolean(
      match.snippet && /(?:负偏离|不满足|无法满足|不能满足|暂不支持)/.test(match.snippet),
    );
    let status: ValidationStatus = match.ratio >= 0.45 ? 'pass' : 'warning';
    let detail = status === 'pass'
      ? (match.snippet ? `已覆盖：「${match.snippet}」` : '已在文档中找到对应响应。')
      : '文档中未检索到足够明确的响应关键词，请核对是否漏答或在偏离表中说明。';
    if (hasNegativeConflict) {
      status = isMandatoryClause ? 'error' : 'warning';
      detail = `${isMandatoryClause ? '实质性要求' : '该要求'}附近存在疑似负偏离/不满足表述：「${match.snippet}」`;
    }
    items.push({
      id: req.requirementId,
      kind: 'requirement',
      title: req.summary.slice(0, 60),
      status,
      detail,
      locateHint: match.locateHint,
      sourceQuote: req.sourceQuote || undefined,
    });
  }

  return items;
}

function isScoringTable(table: ParsedTable): boolean {
  const headText = `${table.titleHint} ${table.headers.join(' ')}`;
  return /评分|评审|得分|打分/.test(headText) && /索引|自评|页码|章节|对应|响应|标准|分值/.test(headText);
}

function isDeviationTable(table: ParsedTable): boolean {
  const headText = `${table.titleHint} ${table.headers.join(' ')}`;
  return /偏离|响应对照|技术响应|商务响应|点对点/.test(headText);
}

function findColumnIndex(headers: string[], pattern: RegExp): number {
  return headers.findIndex((header) => pattern.test(header));
}

function findColumnIndexes(headers: string[], pattern: RegExp): number[] {
  const indexes: number[] = [];
  headers.forEach((header, index) => {
    if (pattern.test(header)) {
      indexes.push(index);
    }
  });
  return indexes;
}

const EVIDENCE_REQUIREMENT_PATTERN = /证书|资质|复印件|扫描件|合同|业绩|验收|检测报告|测试报告|报告|发票|社保|截图|证明|盖章|原件/;
const EVIDENCE_DECLARATION_PATTERN = /详见|见附件|附后|复印件|扫描件|证书|资质|合同|验收|报告|发票|社保|证明|附件|如下/;

function runScoringChecks(doc: ParsedDocxStructure, spec: TenderSpecJson): ScoringValidationItem[] {
  const scoringTables = doc.tables.filter(isScoringTable);
  const items: ScoringValidationItem[] = [];

  for (const scoring of spec.scoringMatrix.items) {
    if (scoring.enabled === false) {
      continue;
    }
    const keywords = extractKeywords(`${scoring.item} ${scoring.criteria}`);
    const match = findBestSnippet(keywords, doc.paragraphs, doc.tables);
    const needsEvidence = EVIDENCE_REQUIREMENT_PATTERN.test(`${scoring.item} ${scoring.criteria}`);
    const hasEvidenceMention = Boolean(
      (match.snippet && EVIDENCE_DECLARATION_PATTERN.test(match.snippet))
      || doc.paragraphs.some((p) => {
        const lower = p.text.toLowerCase();
        return keywords.some((kw) => lower.includes(kw)) && EVIDENCE_DECLARATION_PATTERN.test(p.text);
      }),
    );

    // 检查是否在评分索引表/自评表中列出
    let inScoringTable = false;
    let scoringTablePageOk = true;
    let tableLocate: string | undefined;

    for (const table of scoringTables) {
      const pageCol = findColumnIndex(table.headers, /页码|页次|章节|位置/);
      const matchedRow = table.rows.find((row) => {
        const joined = row.join(' ').toLowerCase();
        const itemNorm = normalizeText(scoring.item);
        if (itemNorm.length >= 2 && normalizeText(joined).includes(itemNorm.slice(0, Math.min(8, itemNorm.length)))) {
          return true;
        }
        const hitCount = keywords.filter((kw) => joined.includes(kw)).length;
        return keywords.length > 0 && hitCount >= Math.max(1, Math.ceil(keywords.length * 0.35));
      });

      if (matchedRow) {
        inScoringTable = true;
        tableLocate = matchedRow.find((cell) => cell.length >= 2)?.slice(0, 24);
        if (pageCol >= 0) {
          const pageVal = (matchedRow[pageCol] ?? '').trim();
          if (pageVal === '' || pageVal === '-' || findPlaceholdersInText(pageVal).length > 0) {
            scoringTablePageOk = false;
          }
        }
        break;
      }
    }

    let status: ValidationStatus = 'pass';
    let detail = '';

    if (match.ratio < 0.22 && !inScoringTable) {
      status = 'error';
      detail = '疑似遗漏：未在正文和评分表中找到该评分项的响应内容，请补充对应章节或支撑材料。';
    } else if (scoringTables.length > 0 && !inScoringTable) {
      status = 'warning';
      detail = '需人工复核：正文中疑似有相关内容，但未在文档的「评分索引表/自评表」中查到该评分项。';
    } else if (inScoringTable && !scoringTablePageOk) {
      status = 'warning';
      detail = '需人工复核：该评分项已写入评分表，但「页码/章节」栏为空或仍保留占位符。';
    } else if (needsEvidence && !hasEvidenceMention) {
      status = 'warning';
      detail = '需人工复核：评分细则要求提供支撑/证明材料，但在响应内容附近未发现附件或证明材料声明。';
    } else if (match.ratio < 0.42) {
      status = 'warning';
      detail = match.snippet
        ? `需人工复核：仅部分命中评分要点（${match.matched.join('、')}），建议对照评分细则核实是否缺少证明材料。`
        : '需人工复核：评分细则匹配度较低，建议人工复核。';
    } else {
      status = 'pass';
      detail = match.snippet ? `已覆盖：「${match.snippet}」` : '已在正文与评分表中覆盖该评分项。';
    }

    items.push({
      itemId: scoring.itemId,
      item: scoring.item,
      dimension: scoring.dimension,
      maxScore: scoring.maxScore,
      criteria: scoring.criteria,
      status,
      inScoringTable,
      scoringTablePageOk,
      matchedSnippet: match.snippet,
      detail,
      locateHint: match.locateHint ?? tableLocate,
    });
  }

  return items;
}

function tableTypeKeywords(tableType: RequiredTable['tableType']): RegExp {
  switch (tableType) {
    case 'deviation_tech':
      return /技术.*偏离|技术.*响应|规格.*偏离|参数.*响应/;
    case 'deviation_commercial':
      return /商务.*偏离|商务.*响应|合同.*偏离/;
    case 'scoring_index':
      return /评分.*索引|评分.*自评|评分.*对照|得分.*自评/;
    case 'qualification_list':
      return /资格|资质|业绩|合同/;
    case 'personnel_list':
      return /人员|团队|项目经理|成员/;
    case 'equipment_list':
      return /设备|仪器|机具|配置/;
    default:
      return /表/;
  }
}

function matchTableScore(required: RequiredTable, candidate: ParsedTable): number {
  let score = 0;
  const targetTitle = normalizeText(required.tableTitle);
  const candTitle = normalizeText(candidate.titleHint);
  if (targetTitle && candTitle) {
    if (candTitle.includes(targetTitle) || targetTitle.includes(candTitle)) {
      score += 10;
    } else {
      const kws = extractKeywords(required.tableTitle);
      const hits = kws.filter((kw) => candidate.titleHint.toLowerCase().includes(kw)).length;
      score += hits * 2;
    }
  }
  const headJoined = `${candidate.titleHint} ${candidate.headers.join(' ')}`;
  if (tableTypeKeywords(required.tableType).test(headJoined)) {
    score += 5;
  }
  const colHits = required.columns.filter((col) => {
    const colNorm = normalizeText(col);
    return candidate.headers.some((h) => {
      const hNorm = normalizeText(h);
      return hNorm !== '' && (hNorm.includes(colNorm) || colNorm.includes(hNorm));
    });
  }).length;
  score += colHits * 2;
  return score;
}

function inspectTableBody(table: ParsedTable, kind: RequiredTable['tableType'] | 'detected'): {
  issues: string[];
  hasError: boolean;
} {
  const issues: string[] = [];
  let hasError = false;

  if (table.rows.length === 0) {
    issues.push('表格只有表头，没有填写任何数据行');
    hasError = true;
  }
  if (table.placeholderCells.length > 0) {
    issues.push(`存在 ${table.placeholderCells.length} 处未替换占位符（如 ${table.placeholderCells[0]}）`);
    hasError = true;
  }

  // 针对响应表/偏离表：分别检查所有「响应/应答」列与「偏离情况/说明」列是否漏填
  const isDev = kind === 'deviation_tech' || kind === 'deviation_commercial' || isDeviationTable(table);
  if (isDev && table.rows.length > 0) {
    const responseCols = findColumnIndexes(table.headers, /响应|应答|投标(?!人)/);
    const deviationCols = findColumnIndexes(table.headers, /偏离/);
    const checkedCols = new Set<number>([...responseCols, ...deviationCols]);
    for (const colIdx of checkedCols) {
      const colName = table.headers[colIdx] || `第 ${colIdx + 1} 列`;
      // 「偏离说明」列在无偏离时可留空，但「偏离情况/偏离类型/是否偏离」和「投标响应」列不得留空
      const isOptionalNoteCol = /说明|备注/.test(colName) && !/情况|类型|程度|是否|响应|应答/.test(colName);
      if (isOptionalNoteCol) {
        continue;
      }
      const blankRows = table.rows.filter((row) => (row[colIdx] ?? '').trim() === '').length;
      if (blankRows > 0) {
        issues.push(`「${colName}」列有 ${blankRows} 行未填写`);
        hasError = true;
      }
    }
  }

  // 针对评分索引表检查「页码/章节」与「响应摘要」列是否留空
  const isScore = kind === 'scoring_index' || isScoringTable(table);
  if (isScore && table.rows.length > 0) {
    for (const pageCol of findColumnIndexes(table.headers, /页码|页次|章节|位置/)) {
      const colName = table.headers[pageCol] || '页码/章节';
      const blankPageRows = table.rows.filter((row) => {
        const val = (row[pageCol] ?? '').trim();
        return val === '' || val === '-';
      }).length;
      if (blankPageRows > 0) {
        issues.push(`「${colName}」列有 ${blankPageRows} 行未填`);
      }
    }
  }

  // 针对人员/设备/资质表检查关键字段列（姓名、岗位、证书、设备名称、项目/合同名称）是否漏填
  if (
    (kind === 'personnel_list' || kind === 'equipment_list' || kind === 'qualification_list')
    && table.rows.length > 0
  ) {
    const keyCols = findColumnIndexes(table.headers, /姓名|岗位|职务|证书|设备名称|型号|项目名称|合同名称|金额/);
    for (const colIdx of keyCols) {
      const colName = table.headers[colIdx] || `第 ${colIdx + 1} 列`;
      const blankRows = table.rows.filter((row) => (row[colIdx] ?? '').trim() === '').length;
      if (blankRows > 0) {
        issues.push(`「${colName}」列有 ${blankRows} 行未填写`);
        hasError = true;
      }
    }
  }

  if (table.rows.length > 0 && table.emptyCellCount > 0) {
    const totalCells = table.rows.reduce((sum, row) => sum + row.length, 0);
    if (totalCells > 0 && table.emptyCellCount / totalCells >= 0.3) {
      issues.push(`空白单元格较多（${table.emptyCellCount}/${totalCells}）`);
    }
  }

  return { issues, hasError };
}

function runTableChecks(doc: ParsedDocxStructure, spec: TenderSpecJson): {
  items: TableValidationItem[];
  requiredMatched: number;
  requiredTotal: number;
} {
  const requiredTables = (spec.formatSpec.requiredTables ?? []).filter((item) => item.enabled !== false);
  const items: TableValidationItem[] = [];
  const matchedIndexes = new Set<number>();
  let requiredMatched = 0;

  for (const required of requiredTables) {
    let bestTable: ParsedTable | undefined;
    let bestScore = 0;
    for (const candidate of doc.tables) {
      const score = matchTableScore(required, candidate);
      if (score > bestScore) {
        bestScore = score;
        bestTable = candidate;
      }
    }

    if (!bestTable || bestScore < 4) {
      items.push({
        id: required.tableId || `REQ-TBL-${items.length + 1}`,
        tableTitle: required.tableTitle,
        tableType: required.tableType,
        isMandatory: required.isMandatory,
        found: false,
        status: required.isMandatory ? 'error' : 'warning',
        rowCount: 0,
        columnCount: 0,
        missingColumns: required.columns,
        emptyCellCount: 0,
        placeholderCount: 0,
        detail: required.isMandatory
          ? '招标书明确要求填报该表，但在当前文档的表格中未找到匹配项。'
          : '未在文档中找到该可选表格，如本项目适用请补齐。',
      });
      continue;
    }

    requiredMatched += 1;
    matchedIndexes.add(bestTable.index);

    const missingColumns = required.columns.filter((col) => {
      const colNorm = normalizeText(col);
      return !bestTable.headers.some((h) => {
        const hNorm = normalizeText(h);
        return hNorm !== '' && (hNorm.includes(colNorm) || colNorm.includes(hNorm));
      });
    });

    const bodyCheck = inspectTableBody(bestTable, required.tableType);
    const details: string[] = [];
    if (missingColumns.length > 0) {
      details.push(`缺少列：${missingColumns.join('、')}`);
    }
    details.push(...bodyCheck.issues);

    const status: ValidationStatus = bodyCheck.hasError
      ? 'error'
      : details.length > 0
        ? 'warning'
        : 'pass';

    items.push({
      id: required.tableId || `REQ-TBL-${items.length + 1}`,
      tableTitle: required.tableTitle,
      tableType: required.tableType,
      isMandatory: required.isMandatory,
      found: true,
      status,
      matchedTableTitle: bestTable.titleHint || `第 ${bestTable.index + 1} 张表`,
      rowCount: bestTable.rows.length,
      columnCount: bestTable.headers.length,
      missingColumns,
      emptyCellCount: bestTable.emptyCellCount,
      placeholderCount: bestTable.placeholderCells.length,
      detail: details.length > 0 ? details.join('；') : `已核对（${bestTable.rows.length} 行数据，列头完整）。`,
      locateHint: (bestTable.titleHint || bestTable.headers[0] || '').slice(0, 24),
    });
  }

  // 对文档中实际存在但未在 requiredTables 中的表格也进行基础体检（含偏离表/评分表）
  for (const table of doc.tables) {
    if (matchedIndexes.has(table.index)) {
      continue;
    }
    const kind: RequiredTable['tableType'] | 'detected' = isScoringTable(table)
      ? 'scoring_index'
      : isDeviationTable(table)
        ? 'deviation_tech'
        : 'detected';
    const bodyCheck = inspectTableBody(table, kind);
    const label = table.titleHint || (table.headers.length > 0 ? `表格（${table.headers.slice(0, 3).join('/')}）` : `第 ${table.index + 1} 张表`);
    const status: ValidationStatus = bodyCheck.hasError
      ? 'error'
      : bodyCheck.issues.length > 0
        ? 'warning'
        : 'pass';

    items.push({
      id: `DOC-TBL-${table.index + 1}`,
      tableTitle: label,
      tableType: kind,
      isMandatory: false,
      found: true,
      status,
      matchedTableTitle: label,
      rowCount: table.rows.length,
      columnCount: table.headers.length,
      missingColumns: [],
      emptyCellCount: table.emptyCellCount,
      placeholderCount: table.placeholderCells.length,
      detail:
        bodyCheck.issues.length > 0
          ? bodyCheck.issues.join('；')
          : `已填报（${table.rows.length} 行 × ${table.headers.length} 列）。`,
      locateHint: (table.titleHint || table.headers[0] || '').slice(0, 24),
    });
  }

  return {
    items,
    requiredMatched,
    requiredTotal: requiredTables.length,
  };
}

const AiScoringReviewSchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.string(),
        status: z.enum(['pass', 'warning', 'error']),
        detail: z.string(),
      }),
    )
    .default([]),
});

function abortPromise(signal?: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (!signal) {
      return;
    }
    if (signal.aborted) {
      reject(new Error('已停止操作'));
      return;
    }
    signal.addEventListener('abort', () => reject(new Error('已停止操作')), { once: true });
  });
}

async function refineScoringWithAi(
  doc: ParsedDocxStructure,
  scoringChecks: ScoringValidationItem[],
  env: TenderEnv,
  signal?: AbortSignal,
): Promise<boolean> {
  if (env.summaryModel.provider === 'none' || signal?.aborted) {
    return false;
  }
  const targets = scoringChecks.filter((item) => item.status !== 'pass').slice(0, 20);
  if (targets.length === 0) {
    return false;
  }
  const headings = doc.paragraphs.filter((p) => p.isHeading).map((p) => p.text).slice(0, 60);
  const excerpt = doc.fullText.slice(0, 12_000);
  const prompt = [
    '你是投标文件质量审核专家。请根据应答书目录和正文节选，复核下列评分项是否已在应答书中实质响应。',
    '只返回 JSON：{"items":[{"itemId":"","status":"pass|warning|error","detail":"简短核对结论与修改建议"}]}',
    'status 规则：pass=已有明确且充分的响应；warning=有提及但缺少指标、方案细节或证明材料；error=未找到对应响应。',
    `应答书标题大纲：${JSON.stringify(headings)}`,
    `待复核评分项：${JSON.stringify(targets.map((t) => ({ itemId: t.itemId, item: t.item, maxScore: t.maxScore, criteria: t.criteria })))}`,
    `应答书正文节选：\n${excerpt}`,
  ].join('\n\n');

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const model = createOpenAICompatible({
      name: env.summaryModel.provider,
      baseURL: env.summaryModel.baseURL,
      apiKey: env.summaryModel.apiKey,
    }).chatModel(env.summaryModel.model);
    const agent = new Agent({
      id: 'bid-validation-agent',
      name: '标书评分点校验',
      instructions: '只输出合法 JSON，不编造不存在的内容。',
      model,
    });
    const providerOptions = env.summaryModel.provider === 'vllm'
      ? { vllm: { chat_template_kwargs: { enable_thinking: false } } }
      : undefined;
    const finalPrompt = env.summaryModel.provider === 'vllm' ? `${prompt}\n/no_think` : prompt;
    const generateOptions: Record<string, unknown> = {
      ...(providerOptions ? { providerOptions } : {}),
      ...(signal ? { abortSignal: signal } : {}),
    };
    const races: Array<Promise<unknown>> = [
      agent.generate(finalPrompt, generateOptions),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('AI 校验超时')), 45_000);
      }),
    ];
    if (signal) {
      races.push(abortPromise(signal));
    }
    const output = (await Promise.race(races)) as { text?: unknown };
    if (signal?.aborted) {
      return false;
    }
    const raw = typeof output.text === 'string' ? output.text : '';
    const parsed = AiScoringReviewSchema.parse(parseModelJson(sanitizeModelText(raw)));
    const byId = new Map(parsed.items.map((item) => [item.itemId, item]));
    for (const check of scoringChecks) {
      const reviewed = byId.get(check.itemId);
      if (reviewed) {
        check.status = reviewed.status;
        check.detail = `[AI 复核] ${reviewed.detail}`;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function validateResponseDocx(input: {
  docxBytes: Buffer;
  filename: string;
  spec: TenderSpecJson;
  useAi?: boolean;
  env?: TenderEnv;
  signal?: AbortSignal;
}): Promise<DocxValidationReport> {
  const doc = await parseDocxStructure(input.docxBytes);
  const textChecks = runTextChecks(doc, input.spec);
  const scoringChecks = runScoringChecks(doc, input.spec);
  const tableResult = runTableChecks(doc, input.spec);

  let usedAi = false;
  if (input.useAi === true && input.env && !input.signal?.aborted) {
    usedAi = await refineScoringWithAi(doc, scoringChecks, input.env, input.signal);
  }

  const allStatuses: ValidationStatus[] = [
    ...textChecks.map((item) => item.status),
    ...scoringChecks.map((item) => item.status),
    ...tableResult.items.map((item) => item.status),
  ];
  const errorCount = allStatuses.filter((status) => status === 'error').length;
  const warningCount = allStatuses.filter((status) => status === 'warning').length;
  const passCount = allStatuses.filter((status) => status === 'pass').length;

  return {
    checkedAt: new Date().toISOString(),
    filename: input.filename,
    usedAi,
    summary: {
      passed: errorCount === 0,
      errorCount,
      warningCount,
      passCount,
      paragraphCount: doc.paragraphs.length,
      tableCount: doc.tables.length,
      scoringCovered: scoringChecks.filter((item) => item.status === 'pass').length,
      scoringTotal: scoringChecks.length,
      requiredTableMatched: tableResult.requiredMatched,
      requiredTableTotal: tableResult.requiredTotal,
    },
    textChecks,
    scoringChecks,
    tableChecks: tableResult.items,
  };
}
