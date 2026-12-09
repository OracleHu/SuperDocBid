/**
 * 文件：template-docx.ts
 * 职责：从招标书拆出投标文件格式切片，并生成带 BM_SEC_ 书签的分册母版。
 * 清洗和重排只写新对象，不改原始附件。
 */
import JSZip from 'jszip';
import { sectionKey } from './export-docx';
import type { FormatSegment, OutlineNode } from './types';

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const PACKAGE_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const VOLUME_HEADING = /^(第\s*[0-9一二三四五六七八九十]+\s*(?:部分|册|包)|投标文件包\s*\d+|商务部分|技术部分|报价部分|价格部分)/;

export interface LeafSection {
  sectionId: string;
  title: string;
}

export interface BuiltMaster {
  docx: Buffer;
  sectionBlockMap: Record<string, string>;
  tailSectionIds: string[];
}

export function leafSections(outline: OutlineNode[], projectId: string): LeafSection[] {
  const leaves: LeafSection[] = [];
  const walk = (nodes: OutlineNode[]): void => {
    for (const node of nodes) {
      if (node.children.length === 0) {
        const sectionId = node.nodeId.startsWith(`${projectId}:`) ? node.nodeId : sectionKey(projectId, node.nodeId);
        leaves.push({ sectionId, title: node.title });
        continue;
      }
      walk(node.children);
    }
  };
  walk(outline);
  return leaves;
}

export function bmSecName(sectionId: string, used: Set<string>): string {
  const cleaned = sectionId.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  let name = `BM_SEC_${(cleaned || 'section').slice(0, 32)}`;
  if (name.length > 40) {
    name = name.slice(0, 40);
  }
  let unique = name;
  let serial = 2;
  while (used.has(unique)) {
    const suffix = `_${serial}`;
    unique = `${name.slice(0, 40 - suffix.length)}${suffix}`;
    serial += 1;
  }
  used.add(unique);
  return unique;
}

export function normalizeHeading(value: string): string {
  return value
    .replace(/\s+/g, '')
    .replace(/^[0-9]+(?:[.、][0-9]+)*[.、]?/, '')
    .replace(/^第[0-9一二三四五六七八九十]+[章节条部分]*/, '');
}

export async function paragraphTexts(docx: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(docx);
  const xml = await zip.file('word/document.xml')?.async('string');
  if (!xml) {
    return [];
  }
  return textsFromDocumentXml(xml);
}

export function textsFromDocumentXml(xml: string): string[] {
  return xml.split(/<w:p[\s>]/).slice(1).map((part) => {
    const text = [...part.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((match) => match[1] ?? '').join('');
    return decodeXml(text).trim();
  }).filter((line) => line !== '');
}

export function splitFormatParagraphs(lines: string[]): Array<{ volumeTitle: string; lines: string[] }> {
  return splitFormatPieces(
    lines.map((line) => ({ text: line, line })),
    (item) => VOLUME_HEADING.test(item.text.trim()),
  ).map((chunk) => ({ volumeTitle: chunk.volumeTitle, lines: chunk.items.map((item) => item.line) }));
}

export function segmentsFromParagraphs(
  chunks: Array<{ volumeTitle: string; lines: string[] }>,
): FormatSegment[] {
  return chunks.map((chunk, index) => ({
    id: `seg_${index + 1}_${normalizeHeading(chunk.volumeTitle).slice(0, 24) || 'part'}`,
    volumeTitle: chunk.volumeTitle,
  }));
}

export interface FormatBlock {
  kind: 'p' | 'tbl';
  text: string;
  xml: string;
}

/** 按正文顶层段落和表格切开，表格不再拆成一行行纯文字。 */
export function topLevelBlocks(documentXml: string): FormatBlock[] {
  const { inner } = bodyRegion(documentXml);
  const blocks: FormatBlock[] = [];
  let cursor = 0;
  while (cursor < inner.length) {
    const paragraphAt = findTag(inner, cursor, 'w:p');
    const tableAt = findTag(inner, cursor, 'w:tbl');
    if (paragraphAt < 0 && tableAt < 0) {
      break;
    }
    const kind = tableAt >= 0 && (paragraphAt < 0 || tableAt < paragraphAt) ? 'tbl' : 'p';
    const start = kind === 'tbl' ? tableAt : paragraphAt;
    const end = closeTag(inner, start, kind === 'tbl' ? 'w:tbl' : 'w:p');
    if (end < 0) {
      break;
    }
    const xml = inner.slice(start, end);
    const text = textsFromDocumentXml(`<w:p>${xml}`).join(kind === 'tbl' ? '\n' : '').trim();
    blocks.push({ kind, text, xml });
    cursor = end;
  }
  return blocks;
}

export function splitFormatBlocks(blocks: FormatBlock[]): Array<{ volumeTitle: string; blocks: FormatBlock[] }> {
  return splitFormatPieces(blocks, (block) => block.kind === 'p' && VOLUME_HEADING.test(block.text.trim()))
    .map((chunk) => ({ volumeTitle: chunk.volumeTitle, blocks: chunk.items }));
}

/** 格式标题之后没有商务/技术/报价分册时，整段应答模板算一册。 */
function splitFormatPieces<T extends { text: string }>(
  items: T[],
  isVolumeHeading: (item: T) => boolean,
): Array<{ volumeTitle: string; items: T[] }> {
  const start = lastFormatHeading(items);
  if (start < 0) {
    return [];
  }
  const chunks: Array<{ volumeTitle: string; items: T[] }> = [];
  let current: { volumeTitle: string; items: T[] } | null = null;
  for (const item of items.slice(start + 1)) {
    if (isVolumeHeading(item)) {
      current = { volumeTitle: item.text.trim(), items: [item] };
      chunks.push(current);
      continue;
    }
    current?.items.push(item);
  }
  if (chunks.length > 0) {
    return chunks.filter((chunk) => chunk.items.length > 0);
  }
  const heading = items[start];
  if (!heading) {
    return [];
  }
  return [{ volumeTitle: heading.text.trim() || '投标文件格式', items: items.slice(start) }];
}

function lastFormatHeading(items: Array<{ text: string }>): number {
  let bestScore = 0;
  let bestIndex = -1;
  items.forEach((item, index) => {
    const score = formatHeadingScore(item.text);
    if (score > 0 && score >= bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });
  return bestIndex;
}

function formatHeadingScore(text: string): number {
  const line = text.replace(/\s+/g, '');
  if (/^第[0-9一二三四五六七八九十]+部分(?:投标文件格式|应答文件格式|响应文件格式)$/.test(line)) {
    return 3;
  }
  if (/^(?:投标文件格式|应答文件格式|响应文件格式)$/.test(line)) {
    return 3;
  }
  if (/^第[0-9一二三四五六七八九十]+部分(?:投标文件格式|应答文件格式|响应文件格式)\d{1,4}$/.test(line)) {
    return 1;
  }
  return 0;
}

/** 用原文的段落和表格替换正文，样式、编号和页眉仍留在原文件包里。 */
export async function replaceDocumentBody(source: Buffer, blockXml: string[]): Promise<Buffer> {
  const zip = await JSZip.loadAsync(source);
  const file = zip.file('word/document.xml');
  if (!file) {
    throw new Error('母版缺少 word/document.xml');
  }
  const xml = await file.async('string');
  const { sectPr, bodyStart, bodyClose } = bodyRegion(xml);
  const next = `${xml.slice(0, bodyStart)}${blockXml.join('')}${sectPr}${xml.slice(bodyClose)}`;
  zip.file('word/document.xml', next);
  return zip.generateAsync({ type: 'nodebuffer' });
}

export async function buildMasterFromBlocks(
  source: Buffer,
  blocks: FormatBlock[],
  leaves: LeafSection[],
): Promise<BuiltMaster> {
  const used = new Set<string>();
  const sectionBlockMap: Record<string, string> = {};
  const matched = new Set<string>();
  const body: string[] = [];
  let bookmarkId = 1;
  const draftAt = lastSelfDraft(blocks.map((block) => block.text));
  blocks.forEach((block, index) => {
    body.push(block.xml);
    if (block.kind === 'p') {
      bookmarkId = placeHeadingBookmark(block.text, leaves, matched, used, sectionBlockMap, body, bookmarkId);
    }
    if (index === draftAt) {
      bookmarkId = placeRemainingBookmarks(leaves, matched, used, sectionBlockMap, body, bookmarkId);
    }
  });
  placeRemainingBookmarks(leaves, matched, used, sectionBlockMap, body, bookmarkId);
  const docx = await replaceDocumentBody(source, body);
  return { docx, sectionBlockMap, tailSectionIds: [] };
}

export async function buildParagraphDocx(lines: string[]): Promise<Buffer> {
  const body = lines.map((line) => paragraphXml(line)).join('');
  return packDocx(`${body}<w:sectPr/>`);
}

export async function buildSkeletonDocx(leaves: LeafSection[]): Promise<BuiltMaster> {
  const used = new Set<string>();
  const sectionBlockMap: Record<string, string> = {};
  const body: string[] = [];
  leaves.forEach((leaf, index) => {
    const name = bmSecName(leaf.sectionId, used);
    sectionBlockMap[leaf.sectionId] = name;
    body.push(paragraphXml(leaf.title));
    body.push(bookmarkParagraph(name, index + 1));
  });
  const docx = await packDocx(`${body.join('')}<w:sectPr/>`);
  return { docx, sectionBlockMap, tailSectionIds: [] };
}

export async function buildMasterFromLines(lines: string[], leaves: LeafSection[]): Promise<BuiltMaster> {
  const used = new Set<string>();
  const sectionBlockMap: Record<string, string> = {};
  const matched = new Set<string>();
  const body: string[] = [];
  let bookmarkId = 1;
  const draftAt = lastSelfDraft(lines);
  lines.forEach((line, index) => {
    body.push(paragraphXml(line));
    bookmarkId = placeHeadingBookmark(line, leaves, matched, used, sectionBlockMap, body, bookmarkId);
    if (index === draftAt) {
      bookmarkId = placeRemainingBookmarks(leaves, matched, used, sectionBlockMap, body, bookmarkId);
    }
  });
  placeRemainingBookmarks(leaves, matched, used, sectionBlockMap, body, bookmarkId);
  const docx = await packDocx(`${body.join('')}<w:sectPr/>`);
  return { docx, sectionBlockMap, tailSectionIds: [] };
}

function lastSelfDraft(lines: string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if ((lines[index] ?? '').replace(/\s+/g, '').includes('格式自拟')) {
      return index;
    }
  }
  return -1;
}

function placeHeadingBookmark(
  line: string,
  leaves: LeafSection[],
  matched: Set<string>,
  used: Set<string>,
  sectionBlockMap: Record<string, string>,
  body: string[],
  bookmarkId: number,
): number {
  const hits = leaves.filter((leaf) => headingMatches(line, leaf.title));
  const hit = hits.length === 1 ? hits[0] : undefined;
  if (!hit || matched.has(hit.sectionId)) {
    return bookmarkId;
  }
  const name = bmSecName(hit.sectionId, used);
  sectionBlockMap[hit.sectionId] = name;
  matched.add(hit.sectionId);
  body.push(bookmarkParagraph(name, bookmarkId));
  return bookmarkId + 1;
}

/** 招标格式没有的目录标题只留写入书签，不再补一行无样式标题。 */
function placeRemainingBookmarks(
  leaves: LeafSection[],
  matched: Set<string>,
  used: Set<string>,
  sectionBlockMap: Record<string, string>,
  body: string[],
  bookmarkId: number,
): number {
  let nextId = bookmarkId;
  for (const leaf of leaves) {
    if (matched.has(leaf.sectionId)) {
      continue;
    }
    const name = bmSecName(leaf.sectionId, used);
    sectionBlockMap[leaf.sectionId] = name;
    matched.add(leaf.sectionId);
    body.push(bookmarkParagraph(name, nextId));
    nextId += 1;
  }
  return nextId;
}

export async function readBmSecCounts(docx: Buffer): Promise<Map<string, number>> {
  const zip = await JSZip.loadAsync(docx);
  const xml = await zip.file('word/document.xml')?.async('string') ?? '';
  const counts = new Map<string, number>();
  for (const match of xml.matchAll(/<w:bookmarkStart\b[^>]*\bw:name="(BM_SEC_[^"]+)"/g)) {
    const name = match[1] ?? '';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

export function readbackMaster(
  counts: Map<string, number>,
  sectionBlockMap: Record<string, string>,
  leafIds: string[],
): { ok: boolean; reason?: string } {
  for (const sectionId of leafIds) {
    const name = sectionBlockMap[sectionId];
    if (!name || counts.get(name) !== 1) {
      return { ok: false, reason: `章节 ${sectionId} 的写入锚点不是唯一书签` };
    }
  }
  return { ok: true };
}

export function fillBookmarkText(xml: string, bookmarkName: string, text: string): string {
  const marker = `w:name="${bookmarkName}"`;
  const start = xml.indexOf(marker);
  if (start < 0) {
    return xml;
  }
  const end = xml.indexOf('<w:bookmarkEnd', start);
  if (end < 0) {
    return xml;
  }
  const region = xml.slice(start, end);
  const escaped = escapeXml(text);
  const next = region.includes('<w:t')
    ? region.replace(/<w:t[^>]*>[\s\S]*?<\/w:t>/, `<w:t xml:space="preserve">${escaped}</w:t>`)
    : `${region}<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r>`;
  return xml.slice(0, start) + next + xml.slice(end);
}

function headingMatches(line: string, title: string): boolean {
  const left = normalizeHeading(line);
  const right = normalizeHeading(title);
  if (left.length < 2 || right.length < 2) {
    return false;
  }
  return left === right || (right.length >= 4 && left.includes(right));
}

function paragraphXml(text: string): string {
  return `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function bookmarkParagraph(name: string, id: number): string {
  return `<w:p><w:bookmarkStart w:id="${id}" w:name="${escapeXml(name)}"/><w:r><w:t xml:space="preserve"></w:t></w:r><w:bookmarkEnd w:id="${id}"/></w:p>`;
}

async function packDocx(bodyInner: string): Promise<Buffer> {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyInner}</w:body></w:document>`;
  const zip = new JSZip();
  zip.file('[Content_Types].xml', CONTENT_TYPES);
  zip.file('_rels/.rels', PACKAGE_RELS);
  zip.file('word/document.xml', document);
  return zip.generateAsync({ type: 'nodebuffer' });
}

function bodyRegion(xml: string): { inner: string; sectPr: string; bodyStart: number; bodyClose: number } {
  const open = xml.indexOf('<w:body');
  const bodyStart = open < 0 ? 0 : xml.indexOf('>', open) + 1;
  const bodyClose = xml.lastIndexOf('</w:body>');
  const inner = bodyClose > bodyStart ? xml.slice(bodyStart, bodyClose) : '';
  const trailing = trailingSectPr(inner);
  return {
    inner: trailing ? inner.slice(0, trailing.index).replace(/\s+$/, '') : inner,
    sectPr: trailing?.xml ?? '<w:sectPr/>',
    bodyStart,
    bodyClose: bodyClose < 0 ? xml.length : bodyClose,
  };
}

/** 只去掉正文末尾那一处节属性。段内分节符要留在原文里，否则分节符后的应答模板会被整段切掉。 */
function trailingSectPr(inner: string): { index: number; xml: string } | null {
  const pattern = /<w:sectPr\b[\s\S]*?<\/w:sectPr>|<w:sectPr\b[^>]*\/>/g;
  let last: { index: number; xml: string } | null = null;
  for (const match of inner.matchAll(pattern)) {
    if (match.index === undefined) {
      continue;
    }
    last = { index: match.index, xml: match[0] };
  }
  if (!last || inner.slice(last.index + last.xml.length).trim() !== '') {
    return null;
  }
  return last;
}

function findTag(xml: string, from: number, name: 'w:p' | 'w:tbl'): number {
  const needle = `<${name}`;
  let cursor = from;
  while (cursor < xml.length) {
    const at = xml.indexOf(needle, cursor);
    if (at < 0) {
      return -1;
    }
    const next = xml[at + needle.length];
    if (next === '>' || next === '/' || next === ' ' || next === '\n' || next === '\r' || next === '\t') {
      return at;
    }
    cursor = at + needle.length;
  }
  return -1;
}

function closeTag(xml: string, start: number, name: 'w:p' | 'w:tbl'): number {
  const openEnd = xml.indexOf('>', start);
  if (openEnd < 0) {
    return -1;
  }
  if (xml[openEnd - 1] === '/') {
    return openEnd + 1;
  }
  const open = `<${name}`;
  const close = `</${name}>`;
  let depth = 1;
  let cursor = openEnd + 1;
  while (depth > 0 && cursor < xml.length) {
    const nextClose = xml.indexOf(close, cursor);
    if (nextClose < 0) {
      return -1;
    }
    const nextOpen = findTag(xml, cursor, name);
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1;
      const nestedEnd = xml.indexOf('>', nextOpen);
      cursor = nestedEnd < 0 ? nextOpen + open.length : nestedEnd + 1;
      continue;
    }
    depth -= 1;
    cursor = nextClose + close.length;
  }
  return cursor;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}
