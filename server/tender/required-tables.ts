/**
 * 文件：required-tables.ts
 * 职责：招标书点名要填的表。步骤二只收录明确表样，步骤四挂到章节，步骤五按来源填表。
 * 没有点名的章节不造表。
 */
import type {
  DeviationItem,
  OutlineNode,
  RequiredTable,
  RequiredTableType,
  RowSourceStrategy,
  TenderSpecJson,
} from './types';

const FORM_TITLE = /([\u4e00-\u9fa5A-Za-z0-9（）()]{2,30}(?:偏离表|响应表|对照表|索引表|自评表|一览表|明细表|汇总表))/;
const FILL_HINT = /填写|按下表|下列格式|表格形式|格式如下|投标人应|按此表|填报|应附|须附/;

export interface TableSourceChunk {
  sectionId: string;
  sectionTitle: string;
  text: string;
}

export interface BuiltTables {
  markdown: string;
  count: number;
  pageRefPlaceholders: string[];
  tableMissingWarnings: string[];
  warnings: string[];
}

export function extractRequiredTablesFromChunk(chunk: TableSourceChunk): RequiredTable[] {
  const lines = chunk.text.split(/\r?\n/);
  const found: RequiredTable[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]?.trim() ?? '';
    if (raw.startsWith('|')) {
      continue;
    }
    const title = formTitle(raw.replace(/^#+\s*/, '').replace(/\*/g, ''));
    if (!title) {
      continue;
    }
    const windowText = lines.slice(index, Math.min(lines.length, index + 12)).join('\n');
    const columns = markdownHeader(lines, index) ?? htmlHeader(windowText);
    const askedToFill = FILL_HINT.test(windowText) || /格式|附件/.test(`${chunk.sectionTitle} ${raw}`);
    if (!columns && !askedToFill) {
      continue;
    }
    const classified = classifyTable(title);
    const resolvedColumns = columns ?? (askedToFill ? defaultColumns(classified.tableType) : null);
    if (!resolvedColumns || looksLikeScoreSheet(title, resolvedColumns)) {
      continue;
    }
    found.push({
      tableTitle: title,
      tableType: classified.tableType,
      sourceEvidence: compact(raw, 160),
      isMandatory: !/可选|可不|非必须/.test(windowText),
      targetScopeHint: chunk.sectionTitle || title,
      columns: resolvedColumns,
      rowSourceStrategy: classified.rowSourceStrategy,
      tableId: '',
      confirmed: false,
    });
  }
  return dedupeDrafts(found);
}

export function acceptModelTables(chunk: TableSourceChunk, value: unknown): RequiredTable[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const body = chunk.text.replace(/\s+/g, '');
  const accepted: RequiredTable[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const title = formTitle(typeof record.tableTitle === 'string' ? record.tableTitle : '');
    const evidence = typeof record.sourceEvidence === 'string' ? record.sourceEvidence.trim() : '';
    const columns = Array.isArray(record.columns)
      ? record.columns.map((cell) => (typeof cell === 'string' ? cell.trim() : '')).filter((cell) => cell !== '' && cell.length <= 40)
      : [];
    if (!title || columns.length < 2 || evidence.replace(/\s+/g, '').length < 4) {
      continue;
    }
    if (!body.includes(evidence.replace(/\s+/g, '').slice(0, 40))) {
      continue;
    }
    if (looksLikeScoreSheet(title, columns)) {
      continue;
    }
    const classified = classifyTable(title);
    accepted.push({
      tableTitle: title,
      tableType: classified.tableType,
      sourceEvidence: compact(evidence, 160),
      isMandatory: record.isMandatory === false ? false : !/可选|可不|非必须/.test(evidence),
      targetScopeHint: typeof record.targetScopeHint === 'string' && record.targetScopeHint.trim() !== ''
        ? compact(record.targetScopeHint, 80)
        : chunk.sectionTitle || title,
      columns,
      rowSourceStrategy: classified.rowSourceStrategy,
      tableId: '',
      confirmed: false,
    });
  }
  return dedupeDrafts(accepted);
}

export function numberRequiredTables(tables: RequiredTable[]): RequiredTable[] {
  return dedupeDrafts(tables).map((table, index) => ({
    ...table,
    tableId: `TBL-${String(index + 1).padStart(3, '0')}`,
    confirmed: false,
  }));
}

export function mountRequiredTables(outline: OutlineNode[], tables: RequiredTable[]): OutlineNode[] {
  const cleared = mapNodes(outline, (node) => ({ ...node, requiredTables: [] }));
  return placeTables(cleared, tables.map((table) => ({ ...table, confirmed: false })));
}

export function placeTables(outline: OutlineNode[], tables: RequiredTable[]): OutlineNode[] {
  let next = outline;
  for (const table of tables) {
    next = placeOne(next, table);
  }
  return next;
}

export function confirmTable(outline: OutlineNode[], tableId: string): OutlineNode[] {
  return mapNodes(outline, (node) => ({
    ...node,
    requiredTables: (node.requiredTables ?? []).map((table) => table.tableId === tableId ? { ...table, confirmed: true } : table),
  }));
}

export function removeTable(outline: OutlineNode[], tableId: string): OutlineNode[] {
  return mapNodes(outline, (node) => ({
    ...node,
    requiredTables: (node.requiredTables ?? []).filter((table) => table.tableId !== tableId),
  }));
}

export function moveTable(outline: OutlineNode[], tableId: string, technical: boolean): OutlineNode[] {
  const table = findTable(outline, tableId);
  if (!table) {
    return outline;
  }
  const stripped = removeTable(outline, tableId);
  const leaves = collectLeaves(stripped);
  const pool = leaves.filter((leaf) => prefers(leaf, technical));
  const target = pool[0] ?? (technical ? leaves[leaves.length - 1] : leaves[0]);
  if (!target) {
    return stripped;
  }
  return mapNodes(stripped, (node) => node.nodeId === target.nodeId
    ? { ...node, requiredTables: [...(node.requiredTables ?? []), { ...table, confirmed: true }] }
    : node);
}

export function tablesUnder(outline: OutlineNode[], nodeId: string): RequiredTable[] {
  const node = findNode(outline, nodeId);
  if (!node) {
    return [];
  }
  const tables: RequiredTable[] = [];
  walk([node], (item) => tables.push(...(item.requiredTables ?? [])));
  return tables;
}

export function renderDeviationTable(table: RequiredTable, spec: TenderSpecJson): string {
  const want = table.tableType === 'deviation_commercial' ? 'commercial' : table.tableType === 'deviation_tech' ? 'technical' : 'all';
  const rows = (spec.deviationMatrix?.items ?? [])
    .filter((item) => item.confirmStatus === 'confirmed')
    .filter((item) => want === 'all' || deviationBucket(item, spec) === want)
    .map((item, index) => table.columns.map((column) => deviationCell(column, item, index)));
  return captionedTable(table, rows);
}

export function renderScoringTable(table: RequiredTable, spec: TenderSpecJson, projectId: string): { markdown: string; placeholders: string[]; warnings: string[] } {
  const index = scoringSectionIndex(spec.bidOutline ?? [], projectId);
  const warnings: string[] = [];
  const placeholders: string[] = [];
  const hasPageColumn = table.columns.some((column) => /章节|页码/.test(column));
  if (!hasPageColumn) {
    warnings.push(`「${table.tableTitle}」没有章节或页码列，未写入页码占位符。`);
  }
  const rows = spec.scoringMatrix.items.map((item) => {
    const target = index.get(item.itemId);
    if (!target) {
      warnings.push(`评分项 ${item.item} 没有对应章节。`);
    }
    const deviation = (spec.deviationMatrix?.items ?? []).find((entry) => entry.itemId === item.itemId && entry.confirmStatus === 'confirmed');
    const response = (deviation?.finalResponseStrategy || deviation?.suggestedResponse || '').trim();
    return table.columns.map((column) => {
      if (/评分项|评审项|评分因素|评分内容/.test(column)) {
        return item.item;
      }
      if (/分值|满分|得分/.test(column)) {
        return item.maxScore === null ? '-' : String(item.maxScore);
      }
      if (/标准|摘要/.test(column)) {
        return item.criteria || '-';
      }
      if (/响应|要点/.test(column)) {
        return response || (target ? `详见${target.title}` : '-');
      }
      if (/章节|页码/.test(column)) {
        if (!target) {
          return '-';
        }
        const token = `{{PAGE_REF:${target.sectionId}}}`;
        placeholders.push(token);
        const page = `第 ${token} 页`;
        if (/章节/.test(column) && /页/.test(column)) {
          return `详见 ${target.title}（${page}）`;
        }
        if (/页/.test(column)) {
          return page;
        }
        return target.title;
      }
      return '-';
    });
  });
  return { markdown: captionedTable(table, rows), placeholders: [...new Set(placeholders)], warnings };
}

export function emptyRagflowTable(table: RequiredTable): { markdown: string; warnings: string[] } {
  const row = table.columns.map((column) => `{{MISSING:${column}}}`);
  return {
    markdown: captionedTable(table, [row]),
    warnings: [`「${table.tableTitle}」没有可填入的记录。`, ...row],
  };
}

export function groundRagflowTable(table: RequiredTable, markdown: string, context: string): { markdown: string; warnings: string[] } {
  const parsed = parseMarkdownTable(markdown);
  const source = context.replace(/\s+/g, '');
  const rows = (parsed.length > 0 ? parsed : [table.columns.map((column) => `{{MISSING:${column}}}`)]).map((row) =>
    table.columns.map((column, index) => groundCell(column, row[index] ?? '', source)),
  );
  const tokens = rows.flat().filter((cell) => cell.startsWith('{{MISSING:'));
  const grounded = rows.some((row) => row.some((cell) => !cell.startsWith('{{MISSING:') && cell !== '-'));
  const warnings = grounded ? tokens : [`「${table.tableTitle}」没有可填入的记录。`, ...tokens];
  return { markdown: captionedTable(table, rows), warnings };
}

export function stripMarkdownTables(markdown: string): string {
  const withoutHtml = markdown.replace(/<table[\s\S]*?<\/table>/gi, '\n');
  const lines = withoutHtml.split('\n');
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const current = lines[index] ?? '';
    const next = lines[index + 1] ?? '';
    if (isTableLine(current) && isTableLine(next)) {
      while (index < lines.length && isTableLine(lines[index] ?? '')) {
        index += 1;
      }
      continue;
    }
    kept.push(current);
    index += 1;
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function scoringSectionIndex(
  outline: OutlineNode[],
  projectId: string,
): Map<string, { sectionId: string; title: string }> {
  const index = new Map<string, { sectionId: string; title: string }>();
  walk(outline, (node) => {
    if (node.children.length > 0) {
      return;
    }
    for (const scoringId of node.mappedScoringIds) {
      if (!index.has(scoringId)) {
        index.set(scoringId, { sectionId: `${projectId}:${node.nodeId}`, title: node.title });
      }
    }
  });
  return index;
}

function placeOne(outline: OutlineNode[], table: RequiredTable): OutlineNode[] {
  const leaves = collectLeaves(outline);
  if (leaves.length === 0) {
    return outline;
  }
  let best = leaves[0];
  let bestScore = -1;
  for (const leaf of leaves) {
    const score = scoreLeaf(leaf, table);
    if (score > bestScore) {
      best = leaf;
      bestScore = score;
    }
  }
  if (!best) {
    return outline;
  }
  if (bestScore <= 0) {
    const technical = table.tableType === 'deviation_tech';
    best = (technical ? leaves[leaves.length - 1] : leaves[0]) ?? best;
  }
  return mapNodes(outline, (node) => node.nodeId === best?.nodeId
    ? { ...node, requiredTables: [...(node.requiredTables ?? []), table] }
    : node);
}

function scoreLeaf(leaf: LeafRef, table: RequiredTable): number {
  const hay = `${leaf.volumeName} ${leaf.title}`;
  let score = 0;
  for (const token of `${table.tableTitle} ${table.targetScopeHint} ${table.tableType}`.match(/技术|商务|资格|偏离|评分|索引|业绩|人员|设备|报价|服务|卷首|目录/g) ?? []) {
    if (hay.includes(token)) {
      score += 2;
    }
  }
  if (table.tableType === 'deviation_tech' && /技术/.test(hay)) {
    score += 3;
  }
  if ((table.tableType === 'deviation_commercial' || table.tableType === 'qualification_list') && /商务|资格|业绩/.test(hay)) {
    score += 3;
  }
  if (table.tableType === 'scoring_index' && /索引|目录|评分|卷首/.test(hay)) {
    score += 3;
  }
  if (table.tableType === 'personnel_list' && /人员|团队/.test(hay)) {
    score += 3;
  }
  if (table.tableType === 'equipment_list' && /设备/.test(hay)) {
    score += 3;
  }
  return score;
}

function deviationBucket(item: DeviationItem, spec: TenderSpecJson): 'technical' | 'commercial' {
  if (item.source === 'disqualification') {
    return 'commercial';
  }
  if (item.source === 'scoring') {
    const score = spec.scoringMatrix.items.find((entry) => entry.itemId === item.itemId);
    return score?.dimension === 'commercial' || score?.dimension === 'price' ? 'commercial' : 'technical';
  }
  const requirement = spec.requirements.find((entry) => entry.requirementId === item.itemId);
  if (requirement?.category === 'commercial' || requirement?.category === 'personnel') {
    return 'commercial';
  }
  if (/商务|报价|人员|资格/.test(item.requirementSummary)) {
    return 'commercial';
  }
  return 'technical';
}

function deviationCell(column: string, item: DeviationItem, index: number): string {
  const response = (item.finalResponseStrategy || item.suggestedResponse).trim() || '-';
  if (/序号/.test(column)) {
    return String(index + 1);
  }
  if (/条目|条款号|章节/.test(column)) {
    return item.clauseRef || '-';
  }
  if (/招标|规格|要求|需求|评审因素/.test(column)) {
    return item.requirementSummary || '-';
  }
  if (/状态|程度|偏离类型/.test(column)) {
    return deviationLabel(item.complianceStatus);
  }
  if (/说明/.test(column)) {
    return item.complianceStatus === 'negative_deviation' || item.complianceStatus === 'positive_deviation' ? response : '-';
  }
  if (/响应|投标/.test(column)) {
    return response;
  }
  return '-';
}

function deviationLabel(status: DeviationItem['complianceStatus']): string {
  if (status === 'compliant') {
    return '无偏离';
  }
  if (status === 'positive_deviation') {
    return '正偏离';
  }
  if (status === 'negative_deviation') {
    return '负偏离';
  }
  return '待决策';
}

function captionedTable(table: RequiredTable, rows: string[][]): string {
  return `${table.tableTitle}\n\n${markdownTable(table.columns, rows)}`;
}

function markdownTable(columns: string[], rows: string[][]): string {
  const header = `| ${columns.map(escapeCell).join(' | ')} |`;
  const separator = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${columns.map((_, index) => escapeCell(row[index] ?? '-')).join(' | ')} |`);
  return [header, separator, ...body].join('\n');
}

function parseMarkdownTable(markdown: string): string[][] {
  const lines = markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => isTableLine(line) && !isSeparator(line));
  return lines.slice(1).map(splitRow);
}

function isSeparator(line: string): boolean {
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function groundCell(column: string, value: string, source: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '' || text === '-') {
    return '-';
  }
  if (/^\{\{MISSING:[^}]+\}\}$/.test(text)) {
    return text;
  }
  if (/序号/.test(column) && /^\d+$/.test(text)) {
    return text;
  }
  const compactValue = text.replace(/\s+/g, '');
  if (compactValue.length >= 2 && source.includes(compactValue)) {
    return text;
  }
  return `{{MISSING:${column}}}`;
}

function formTitle(line: string): string | null {
  const match = FORM_TITLE.exec(line.trim());
  const raw = match?.[1]?.trim() ?? '';
  const tail = raw.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,24}(?:偏离表|响应表|对照表|索引表|自评表|一览表|明细表|汇总表))$/);
  const title = tail?.[1] ?? raw;
  if (title === '' || title.length > 40) {
    return null;
  }
  return title;
}

function classifyTable(title: string): { tableType: RequiredTableType; rowSourceStrategy: RowSourceStrategy } {
  if (/索引|自评/.test(title) && /评分|打分|评审/.test(title)) {
    return { tableType: 'scoring_index', rowSourceStrategy: 'from_scoring_matrix' };
  }
  if (/偏离/.test(title)) {
    return /商务|资格|报价/.test(title)
      ? { tableType: 'deviation_commercial', rowSourceStrategy: 'from_deviation_matrix' }
      : { tableType: 'deviation_tech', rowSourceStrategy: 'from_deviation_matrix' };
  }
  if (/人员|简历|项目经理/.test(title)) {
    return { tableType: 'personnel_list', rowSourceStrategy: 'from_ragflow_retrieval' };
  }
  if (/设备|仪器/.test(title)) {
    return { tableType: 'equipment_list', rowSourceStrategy: 'from_ragflow_retrieval' };
  }
  if (/业绩|合同|资质/.test(title)) {
    return { tableType: 'qualification_list', rowSourceStrategy: 'from_ragflow_retrieval' };
  }
  if (/评分|打分/.test(title)) {
    return { tableType: 'scoring_index', rowSourceStrategy: 'from_scoring_matrix' };
  }
  return { tableType: 'other', rowSourceStrategy: 'from_ragflow_retrieval' };
}

function defaultColumns(tableType: RequiredTableType): string[] | null {
  if (tableType === 'deviation_tech' || tableType === 'deviation_commercial') {
    return ['序号', '招标文件条目号', '招标规格要求', '投标响应情况', '偏离状态', '偏离说明'];
  }
  if (tableType === 'scoring_index') {
    return ['评分项', '分值', '评审标准摘要', '投标响应要点', '对应章节及页码'];
  }
  if (tableType === 'qualification_list') {
    return ['序号', '项目名称', '采购人名称', '合同金额（万元）', '签订日期', '验收状态'];
  }
  if (tableType === 'personnel_list') {
    return ['序号', '姓名', '职务', '资格证书', '证书编号'];
  }
  if (tableType === 'equipment_list') {
    return ['序号', '设备名称', '规格型号', '数量', '备注'];
  }
  return null;
}

function looksLikeScoreSheet(title: string, columns: string[]): boolean {
  const header = columns.join('');
  const scoreSheet = /分值|得分|评分标准/.test(header);
  const responseForm = /索引|响应|对照|自评|偏离|一览|明细/.test(title);
  return scoreSheet && !responseForm;
}

function markdownHeader(lines: string[], index: number): string[] | null {
  for (let cursor = index; cursor < Math.min(lines.length, index + 8); cursor += 1) {
    const line = lines[cursor]?.trim() ?? '';
    const next = lines[cursor + 1]?.trim() ?? '';
    if (!line.startsWith('|') || !next.startsWith('|')) {
      continue;
    }
    if (!/---/.test(next) && cursor === index) {
      continue;
    }
    const cells = splitRow(line).filter((cell) => cell !== '');
    if (cells.length >= 2 && cells.every((cell) => cell.length <= 20)) {
      return cells;
    }
  }
  return null;
}

function htmlHeader(text: string): string[] | null {
  const table = /<table[\s\S]*?<\/table>/i.exec(text);
  const row = table ? /<tr[\s\S]*?<\/tr>/i.exec(table[0]) : null;
  if (!row) {
    return null;
  }
  const cells = [...row[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)]
    .map((match) => match[1]?.replace(/<[^>]+>/g, '').trim() ?? '')
    .filter((cell) => cell !== '');
  return cells.length >= 2 ? cells : null;
}

function splitRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|');
}

function escapeCell(value: string): string {
  const text = value.replace(/\|/g, '｜').replace(/\n/g, ' ').trim();
  return text === '' ? '-' : text;
}

function compact(text: string, max: number): string {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function dedupeDrafts<T extends { tableTitle: string }>(tables: T[]): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const table of tables) {
    const key = table.tableTitle.replace(/\s+/g, '');
    if (key === '' || seen.has(key)) {
      continue;
    }
    seen.add(key);
    kept.push(table);
  }
  return kept;
}

interface LeafRef {
  nodeId: string;
  title: string;
  volumeName: string;
  writingGuidance: string;
}

function collectLeaves(nodes: OutlineNode[], volumeName = ''): LeafRef[] {
  const leaves: LeafRef[] = [];
  for (const node of nodes) {
    const volume = node.volumeName ?? volumeName;
    if (node.children.length === 0) {
      leaves.push({ nodeId: node.nodeId, title: node.title, volumeName: volume, writingGuidance: node.writingGuidance });
    } else {
      leaves.push(...collectLeaves(node.children, volume));
    }
  }
  return leaves;
}

function prefers(leaf: LeafRef, technical: boolean): boolean {
  const hay = `${leaf.volumeName} ${leaf.title}`;
  return technical ? /技术|方案|服务|实施/.test(hay) : /商务|资格|报价|业绩|证明/.test(hay);
}

function findTable(nodes: OutlineNode[], tableId: string): RequiredTable | undefined {
  let found: RequiredTable | undefined;
  walk(nodes, (node) => {
    found = found ?? (node.requiredTables ?? []).find((table) => table.tableId === tableId);
  });
  return found;
}

function findNode(nodes: OutlineNode[], nodeId: string): OutlineNode | undefined {
  for (const node of nodes) {
    if (node.nodeId === nodeId) {
      return node;
    }
    const child = findNode(node.children, nodeId);
    if (child) {
      return child;
    }
  }
  return undefined;
}

function mapNodes(nodes: OutlineNode[], visit: (node: OutlineNode) => OutlineNode): OutlineNode[] {
  return nodes.map((node) => visit({ ...node, children: mapNodes(node.children, visit) }));
}

function walk(nodes: OutlineNode[], visit: (node: OutlineNode) => void): void {
  for (const node of nodes) {
    visit(node);
    walk(node.children, visit);
  }
}
