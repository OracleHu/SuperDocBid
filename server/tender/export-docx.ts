/**
 * 文件：export-docx.ts
 * 职责：把章节草稿组装成带书签的 docx，并按方案 A 回填页码。
 * 草稿里的 {{PAGE_REF}} 保持模板，这里只改导出的 docx。
 */
import JSZip from 'jszip';
import type {
  AssembledAttachmentItem,
  BidDeliverable,
  DeliverableCheckFinding,
  DeliverableCheckReport,
  DeliverableVolumeType,
  DeviationItem,
  ExportMode,
  OutlineNode,
} from './types';

const PAGE_REF = /\{\{PAGE_REF:([^}]+)\}\}/g;
const MISSING_REF = /\{\{MISSING:([^}]+)\}\}/g;
const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DRAW_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC_NS = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

export interface ExportSection {
  sectionId: string;
  nodeId: string;
  title: string;
  level: number;
  markdown: string;
}

export interface ExportImage {
  sectionNodeId: string;
  title: string;
  bytes: Buffer;
  extension: 'png' | 'jpeg';
}

export interface DeliverablePlan {
  deliverableId: string;
  tabTitle: string;
  packageCode: string;
  volumeType: DeliverableVolumeType;
  allowedSectionIds: string[];
  forbiddenKeywords: string[];
  bodyStartPdfPage: number;
  sections: ExportSection[];
}

export function sectionKey(projectId: string, nodeId: string): string {
  return `${projectId}:${nodeId}`;
}

export function displayPage(pdfPage: number, bodyStartPdfPage: number): number {
  const offset = Math.max(0, bodyStartPdfPage - 1);
  return Math.max(1, pdfPage - offset);
}

export function bookmarkNameFor(sectionId: string, used: Set<string>): string {
  const cleaned = sectionId.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  let name = `_SEC_${(cleaned || 'section').slice(0, 34)}`;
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

export function planDeliverables(
  outline: OutlineNode[],
  projectId: string,
  drafts: Map<string, string>,
  existing: BidDeliverable[] = [],
): DeliverablePlan[] {
  const volumes = outline.length > 0 ? outline : [fallbackVolume(drafts)];
  const groups = volumes.map((node, index) => {
    const sections = walkVolume(node, projectId, drafts, 1);
    const previous = existing.find((item) => item.tabTitle === node.title || item.packageCode === packageCodeOf(node.title, index));
    return {
      deliverableId: previous?.deliverableId ?? deliverableIdOf(node, index),
      tabTitle: node.title || `应答书 ${index + 1}`,
      packageCode: packageCodeOf(node.title, index),
      volumeType: volumeTypeOf(node.title),
      bodyStartPdfPage: previous?.bodyStartPdfPage ?? 1,
      sections,
    };
  });
  return groups.map((group) => ({
    ...group,
    allowedSectionIds: group.sections.map((section) => section.sectionId),
    forbiddenKeywords: groups
      .filter((other) => other.deliverableId !== group.deliverableId)
      .flatMap((other) => [other.packageCode, other.tabTitle])
      .filter((word) => word.length >= 2 && word !== group.tabTitle && word !== group.packageCode),
  }));
}

export function findPlaceholders(text: string): { pageRefs: string[]; missing: string[] } {
  return {
    pageRefs: unique(Array.from(text.matchAll(PAGE_REF), (match) => match[1] ?? '')),
    missing: unique(Array.from(text.matchAll(MISSING_REF), (match) => match[1] ?? '')),
  };
}

export function backfillPageRefs(xml: string, pages: Record<string, number>): { xml: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const next = xml.replace(PAGE_REF, (token, sectionId: string) => {
    const page = pages[sectionId];
    if (!page) {
      unresolved.push(sectionId);
      return token;
    }
    return String(page);
  });
  return { xml: next, unresolved: unique(unresolved) };
}

export async function backfillDocx(docx: Buffer, pages: Record<string, number>): Promise<{ docx: Buffer; unresolved: string[] }> {
  const zip = await JSZip.loadAsync(docx);
  const unresolved: string[] = [];
  const names = Object.keys(zip.files).filter((name) => /word\/(?:document|header\d*|footer\d*)\.xml$/.test(name));
  for (const name of names) {
    const file = zip.file(name);
    if (!file) {
      continue;
    }
    const xml = await file.async('string');
    const filled = backfillPageRefs(xml, pages);
    unresolved.push(...filled.unresolved);
    zip.file(name, filled.xml);
  }
  const output = await zip.generateAsync({ type: 'nodebuffer' });
  return { docx: output, unresolved: unique(unresolved) };
}

export function buildCheckReport(input: {
  mode: ExportMode;
  checkedAt: string;
  text: string;
  unresolved: string[];
  forbiddenKeywords: string[];
  attachments: AssembledAttachmentItem[];
  sectionNodeIds: string[];
  deviations: DeviationItem[];
  pageFillError?: string;
}): DeliverableCheckReport {
  const findings: DeliverableCheckFinding[] = [];
  const missing = findPlaceholders(input.text).missing;
  const unresolved = unique(input.unresolved);
  for (const sectionId of unresolved) {
    findings.push({ severity: 'warning', code: 'PAGE_REF_UNRESOLVED', message: `页码占位符还没有回填：${sectionId}` });
  }
  for (const token of missing) {
    findings.push({ severity: 'warning', code: 'MISSING_PLACEHOLDER', message: `仍有缺项占位符：${token}` });
  }
  if (input.pageFillError) {
    findings.push({ severity: 'warning', code: 'PAGE_FILL_SKIPPED', message: input.pageFillError });
  }
  for (const word of input.forbiddenKeywords) {
    if (input.text.includes(word)) {
      findings.push({ severity: 'error', code: 'ISOLATION_BREACH', message: `本份应答书出现了其他分册的标记：${word}` });
    }
  }
  for (const item of input.attachments) {
    if (!item.isMandatory || item.status === 'ready') {
      continue;
    }
    const hits = item.targetSectionIds.length === 0 || item.targetSectionIds.some((id) => input.sectionNodeIds.includes(id));
    if (hits) {
      findings.push({ severity: 'warning', code: 'ATTACHMENT_MISSING', message: `证照未就绪：${item.title}` });
    }
  }
  for (const item of input.deviations) {
    if (item.confirmStatus !== 'confirmed' || item.deviationType !== 'negative') {
      continue;
    }
    if (input.text.includes(item.itemId) && /无偏离|完全满足|完全响应/.test(input.text)) {
      findings.push({ severity: 'warning', code: 'DEVIATION_CONFLICT', message: `${item.itemId} 已确认负偏离，正文仍写成完全响应。` });
    }
  }
  const errorCount = findings.filter((item) => item.severity === 'error').length;
  const warningCount = findings.filter((item) => item.severity === 'warning').length;
  return {
    checkedAt: input.checkedAt,
    triggerMode: input.mode,
    passed: errorCount === 0,
    errorCount,
    warningCount,
    unresolvedPlaceholders: [...unresolved.map((id) => `{{PAGE_REF:${id}}}`), ...missing.map((id) => `{{MISSING:${id}}}`)],
    findings,
  };
}

export async function buildBidDocx(
  sections: ExportSection[],
  images: ExportImage[],
): Promise<{ docx: Buffer; bookmarks: Record<string, string> }> {
  const used = new Set<string>();
  const bookmarks: Record<string, string> = {};
  const media: Array<{ name: string; bytes: Buffer }> = [];
  const body: string[] = [];
  let bookmarkId = 1;
  let imageId = 1;
  sections.forEach((section, index) => {
    const bookmark = bookmarkNameFor(section.sectionId, used);
    bookmarks[bookmark] = section.sectionId;
    const style = section.level <= 1 ? 'Heading1' : section.level === 2 ? 'Heading2' : 'Heading3';
    body.push(headingXml(bookmarkId, bookmark, style, section.title || `第 ${index + 1} 节`));
    bookmarkId += 1;
    body.push(markdownXml(section.markdown));
    for (const image of images.filter((item) => item.sectionNodeId === section.nodeId)) {
      const name = `image${imageId}.${image.extension}`;
      media.push({ name, bytes: image.bytes });
      body.push(imageXml(imageId, `rId${imageId + 1}`, image.title));
      if (image.title) {
        body.push(paragraphXml(`图注：${image.title}`));
      }
      imageId += 1;
    }
  });
  if (body.length === 0) {
    body.push(paragraphXml('没有可导出的章节正文。'));
  }
  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypes(media));
  zip.folder('_rels')?.file('.rels', rootRels());
  zip.folder('word')?.file('document.xml', documentXml(body.join('')));
  zip.folder('word')?.file('styles.xml', stylesXml());
  zip.folder('word')?.folder('_rels')?.file('document.xml.rels', documentRels(media));
  for (const file of media) {
    zip.folder('word')?.folder('media')?.file(file.name, file.bytes);
  }
  const docx = await zip.generateAsync({ type: 'nodebuffer' });
  return { docx, bookmarks };
}

export async function bundleDocx(files: Array<{ name: string; bytes: Buffer }>): Promise<Buffer> {
  const zip = new JSZip();
  for (const file of files) {
    zip.file(file.name, file.bytes);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function fallbackVolume(drafts: Map<string, string>): OutlineNode {
  return {
    nodeId: 'volume-1',
    title: '投标文件',
    sectionNumber: '',
    sourceType: 'user_custom',
    writingGuidance: '',
    mappedRequirementIds: [],
    mappedScoringIds: [],
    mappedDeviationIds: [],
    attachmentRefs: [],
    children: Array.from(drafts.keys()).map((sectionId) => ({
      nodeId: sectionId,
      title: sectionId,
      sectionNumber: '',
      sourceType: 'user_custom' as const,
      writingGuidance: '',
      mappedRequirementIds: [],
      mappedScoringIds: [],
      mappedDeviationIds: [],
      attachmentRefs: [],
      children: [],
    })),
  };
}

function walkVolume(node: OutlineNode, projectId: string, drafts: Map<string, string>, level: number): ExportSection[] {
  const ownId = node.nodeId.startsWith(`${projectId}:`) ? node.nodeId : sectionKey(projectId, node.nodeId);
  const sections: ExportSection[] = [{
    sectionId: ownId,
    nodeId: node.nodeId,
    title: node.title,
    level,
    markdown: drafts.get(ownId) ?? drafts.get(node.nodeId) ?? '',
  }];
  for (const child of node.children) {
    sections.push(...walkVolume(child, projectId, drafts, level + 1));
  }
  return sections;
}

const CHINESE_PACKAGE_DIGITS: Record<string, string> = {
  一: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
  十: '10',
};

/** 只从卷标题取包号，不把正文里的「分包1」「包含1」当成包号。 */
export function packageCodeOf(title: string, index: number): string {
  const arabic = /第\s*(\d+)\s*包/.exec(title);
  if (arabic?.[1]) {
    return `PKG-${arabic[1]}`;
  }
  const chinese = /第\s*([一二三四五六七八九十])\s*包/.exec(title);
  const digit = chinese?.[1] ? CHINESE_PACKAGE_DIGITS[chinese[1]] : undefined;
  if (digit) {
    return `PKG-${digit}`;
  }
  const labeled = /投标文件包\s*(\d+)/.exec(title);
  if (labeled?.[1]) {
    return `PKG-${labeled[1]}`;
  }
  const bare = /(?<!分)包\s*(\d+)/.exec(title);
  if (bare?.[1]) {
    return `PKG-${bare[1]}`;
  }
  const code = /PKG[-_]?([A-Za-z0-9]+)/i.exec(title);
  if (code?.[1]) {
    return `PKG-${code[1]}`;
  }
  return `VOL-${index + 1}`;
}

/** 「技术服务费用」归技术；含「报价」时仍归报价。 */
export function volumeTypeOf(title: string): DeliverableVolumeType {
  const technical = /技术/.test(title);
  const quoted = /报价/.test(title);
  const priced = /价格|费用/.test(title);
  if (technical && (priced || quoted) && !quoted) {
    return 'technical';
  }
  if (quoted || priced) {
    return 'price';
  }
  if (/商务|资格/.test(title)) {
    return 'commercial';
  }
  if (technical) {
    return 'technical';
  }
  return 'other';
}

function deliverableIdOf(node: OutlineNode, index: number): string {
  const code = packageCodeOf(node.title, index).toLowerCase();
  const kind = volumeTypeOf(node.title);
  return `deliv_${code}_${kind}`;
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.filter((item) => item !== '')));
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function paragraphXml(text: string): string {
  return `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}

function headingXml(id: number, bookmark: string, style: string, title: string): string {
  return `<w:bookmarkStart w:id="${id}" w:name="${xmlEscape(bookmark)}"/><w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t xml:space="preserve">${xmlEscape(title)}</w:t></w:r></w:p><w:bookmarkEnd w:id="${id}"/>`;
}

function markdownXml(markdown: string): string {
  const blocks = markdown.replace(/\r\n/g, '\n').split(/\n{2,}/);
  return blocks.map((block) => {
    const lines = block.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length === 0) {
      return '';
    }
    if (lines.every((line) => line.includes('|'))) {
      return tableXml(lines);
    }
    return lines.filter((line) => !/^#{1,6}\s/.test(line)).map((line) => paragraphXml(line.replace(/^[*_`]+|[*_`]+$/g, ''))).join('');
  }).join('');
}

function tableXml(lines: string[]): string {
  const rows = lines
    .filter((line) => !/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(line))
    .map((line) => line.split('|').map((cell) => cell.trim()).filter((cell, index, all) => !(cell === '' && (index === 0 || index === all.length - 1))));
  if (rows.length === 0) {
    return '';
  }
  const rendered = rows.map((row) => `<w:tr>${row.map((cell) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${xmlEscape(cell)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>${rendered}</w:tbl>`;
}

function imageXml(id: number, relationId: string, title: string): string {
  const name = xmlEscape(title || `image-${id}`);
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="5486400" cy="3200400"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${id}" name="${name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="${A_NS}" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="${A_NS}"><a:graphicData uri="${PIC_NS}"><pic:pic xmlns:pic="${PIC_NS}"><pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${relationId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5486400" cy="3200400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function documentXml(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:wp="${DRAW_NS}" xmlns:a="${A_NS}" xmlns:pic="${PIC_NS}">` +
    `<w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
}

function stylesXml(): string {
  const heading = (id: string, size: string, level: string) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id.toLowerCase()}"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:outlineLvl w:val="${level}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${WORD_NS}"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${heading('Heading1', '32', '0')}${heading('Heading2', '28', '1')}${heading('Heading3', '24', '2')}</w:styles>`;
}

function contentTypes(media: Array<{ name: string }>): string {
  const defaults = media.some((file) => file.name.endsWith('.png'))
    ? '<Default Extension="png" ContentType="image/png"/>'
    : '';
  const jpeg = media.some((file) => file.name.endsWith('.jpeg'))
    ? '<Default Extension="jpeg" ContentType="image/jpeg"/>'
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${defaults}${jpeg}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
}

function rootRels(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
}

function documentRels(media: Array<{ name: string }>): string {
  const images = media.map((file, index) => `<Relationship Id="rId${index + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${file.name}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${images}</Relationships>`;
}
