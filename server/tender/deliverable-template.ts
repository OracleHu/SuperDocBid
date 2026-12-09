/**
 * 文件：deliverable-template.ts
 * 职责：分册母版的归属、就绪、版本指针和母版内槽位填充。
 * 步骤四锁定目录后写入分册记录；步骤七只导出已就绪的分册，未就绪的不把项目标成完成。
 */
import JSZip from 'jszip';
import { planDeliverables } from './export-docx';
import { fillBookmarkText } from './template-docx';
import type {
  BidDeliverable,
  ExportHold,
  FixedTableSpec,
  FormatSegment,
  OutlineNode,
  TemplateFailureRecord,
  TemplateSlotBinding,
  TemplateSpec,
  TenderFormatFacts,
} from './types';

export class DocVersionKeyConflictError extends Error {
  constructor() {
    super('已有导出文件时不能把 docVersion 写成 0。');
    this.name = 'DocVersionKeyConflictError';
  }
}

export interface DeliverableExportPatch {
  docVersion?: number;
  docxObjectKey?: string | null;
}

/** 未显式传入版本时继承当前版本。版本 0 不能和已有导出指针同时留下。 */
export function normalizeDocVersionAndKey(
  current: { docVersion: number; docxObjectKey?: string | null },
  patch: DeliverableExportPatch,
): { docVersion: number; docxObjectKey: string | null } {
  const nextVersion = typeof patch.docVersion === 'number' ? patch.docVersion : current.docVersion;
  const nextKey = patch.docxObjectKey !== undefined ? patch.docxObjectKey : current.docxObjectKey ?? null;
  if (nextVersion === 0 && nextKey) {
    throw new DocVersionKeyConflictError();
  }
  return { docVersion: nextVersion, docxObjectKey: nextKey };
}

export interface SegmentAssignment<TSegment> {
  assigned: Map<string, TSegment[]>;
  unmatched: TSegment[];
}

function packageKey(value: string | undefined): string {
  if (!value) {
    return '';
  }
  const digits = /(?:PKG-)?(\d+)$/i.exec(value.trim());
  return digits?.[1] ?? value.trim();
}

/**
 * 只在唯一命中时归属。多个标题同时包含同一片段，或完全对不上时，切片进入 unmatched，不塞进第一份。
 */
export function assignSegmentsToDeliverables<
  TSegment extends FormatSegment,
  TDeliverable extends { deliverableId: string; packageCode?: string; title: string; volumeType: string },
>(segments: TSegment[], deliverables: TDeliverable[]): SegmentAssignment<TSegment> {
  const assigned = new Map<string, TSegment[]>();
  for (const item of deliverables) {
    assigned.set(item.deliverableId, []);
  }
  const whole = segments.length === 1 ? segments[0] : undefined;
  if (whole && isWholeResponseTemplate(whole.volumeTitle ?? '') && deliverables.length > 0) {
    for (const item of deliverables) {
      assigned.get(item.deliverableId)?.push(whole);
    }
    return { assigned, unmatched: [] };
  }
  const unmatched: TSegment[] = [];
  for (const segment of segments) {
    const matches = deliverables.filter((item) => segmentMatches(segment, item));
    const only = matches.length === 1 ? matches[0] : undefined;
    if (!only) {
      unmatched.push(segment);
      continue;
    }
    assigned.get(only.deliverableId)?.push(segment);
  }
  return { assigned, unmatched };
}

function segmentMatches(
  segment: FormatSegment,
  deliverable: { packageCode?: string; title: string },
): boolean {
  const segmentCode = packageKey(segment.volumeCode);
  const deliverableCode = packageKey(deliverable.packageCode);
  if (segmentCode && deliverableCode && segmentCode === deliverableCode) {
    return true;
  }
  const title = segment.volumeTitle?.trim() ?? '';
  if (title.length >= 2 && (deliverable.title === title || deliverable.title.includes(title) || title.includes(deliverable.title))) {
    return true;
  }
  const segmentKind = volumeKind(title);
  const deliverableKind = volumeKind(deliverable.title);
  return segmentKind !== undefined && segmentKind === deliverableKind;
}

function isWholeResponseTemplate(title: string): boolean {
  const line = title.replace(/\s+/g, '');
  return /^(?:第[0-9一二三四五六七八九十]+部分)?(?:投标文件格式|应答文件格式|响应文件格式)(?:\d{1,4})?$/.test(line);
}

function volumeKind(title: string): '商务' | '技术' | '报价' | undefined {
  const kinds = [
    ['报价', /报价|价格/],
    ['技术', /技术/],
    ['商务', /商务/],
  ] as const;
  const hits = kinds.filter(([, pattern]) => pattern.test(title));
  return hits.length === 1 ? hits[0][0] : undefined;
}

export function hasStep5MappingImpact(
  prev: { sectionMapKeys: string[]; rosterColumns: string[]; deviationColumns: string[] },
  next: { sectionMapKeys: string[]; rosterColumns: string[]; deviationColumns: string[] },
): boolean {
  const sameSet = (left: string[], right: string[]): boolean => {
    const a = [...new Set(left)].sort();
    const b = [...new Set(right)].sort();
    return a.length === b.length && a.every((value, index) => value === b[index]);
  };
  return (
    !sameSet(prev.sectionMapKeys, next.sectionMapKeys) ||
    !sameSet(prev.rosterColumns, next.rosterColumns) ||
    !sameSet(prev.deviationColumns, next.deviationColumns)
  );
}

export function evaluateTemplateReadiness(
  record: BidDeliverable,
  blockOverlap = false,
): { ready: boolean; reason?: string } {
  const spec = record.templateSpec;
  if (!spec?.baseTemplateObjectKey) {
    return { ready: false, reason: '未绑定母版' };
  }
  if (blockOverlap) {
    return { ready: false, reason: '母版块区间重叠' };
  }
  const blocking = spec.slots.filter((slot) => {
    if (!slot.required || slot.status === 'ready' || slot.readOnly) {
      return false;
    }
    return !(slot.tailFallback && record.tailOrderConfirmed === true);
  });
  if (blocking.length > 0) {
    return { ready: false, reason: `仍有未确认槽位：${blocking.map((slot) => slot.slotKey).join('、')}` };
  }
  return { ready: true };
}

export function initDeliverableTemplates(input: {
  projectId: string;
  outline: OutlineNode[];
  existing: BidDeliverable[];
  segments: FormatSegment[];
  formatFacts: TenderFormatFacts;
}): { deliverables: BidDeliverable[]; unmatched: FormatSegment[] } {
  const plans = planDeliverables(input.outline, input.projectId, new Map(), input.existing);
  const shells = plans.map((plan) => ({
    deliverableId: plan.deliverableId,
    packageCode: plan.packageCode,
    title: plan.tabTitle,
    volumeType: plan.volumeType,
    plan,
  }));
  const { assigned, unmatched } = assignSegmentsToDeliverables(input.segments, shells);
  const singleOther = shells.length === 1 && shells[0]?.volumeType === 'other';
  const deliverables = shells.map((shell) => {
    const previous = input.existing.find((item) => item.deliverableId === shell.deliverableId);
    const pending = assigned.get(shell.deliverableId) ?? [];
    const kept = previous?.templateReady === true && previous.templateSpec?.baseTemplateObjectKey
      ? previous
      : undefined;
    if (kept) {
      return {
        ...kept,
        tabTitle: shell.title,
        packageCode: shell.packageCode,
        volumeType: shell.volumeType,
        isolationScope: {
          allowedSectionIds: shell.plan.allowedSectionIds,
          forbiddenKeywords: shell.plan.forbiddenKeywords,
        },
        leafSectionIds: shell.plan.allowedSectionIds,
        pendingSegments: pending,
        formatFacts: input.formatFacts,
      };
    }
    const docxObjectKey = previous?.docxObjectKey ?? null;
    const docVersion = previous?.docVersion ?? 0;
    return {
      deliverableId: shell.deliverableId,
      tabTitle: shell.title,
      packageCode: shell.packageCode,
      volumeType: shell.volumeType,
      isolationScope: {
        allowedSectionIds: shell.plan.allowedSectionIds,
        forbiddenKeywords: shell.plan.forbiddenKeywords,
      },
      leafSectionIds: shell.plan.allowedSectionIds,
      bodyStartPdfPage: previous?.bodyStartPdfPage ?? previous?.templateSpec?.bodyStartPdfPage ?? 1,
      docVersion: docxObjectKey && docVersion === 0 ? previous?.docVersion ?? 0 : docVersion,
      tabStatus: 'awaiting_custom_template',
      docxObjectKey,
      sectionPages: previous?.sectionPages ?? {},
      checkReport: previous?.checkReport ?? null,
      templateSpec: null,
      previousTemplateSpec: previous?.templateSpec ?? null,
      templateReady: false,
      formatPolicy: singleOther ? 'tender_or_preset' : 'custom_required',
      formatFacts: input.formatFacts,
      pendingSegments: pending,
      lastError: docxObjectKey && docVersion === 0 ? '导出版本号与文件指针不一致，已保留原指针。' : undefined,
    } satisfies BidDeliverable;
  });
  return { deliverables, unmatched };
}

function failureOf(spec: TemplateSpec, message: string): TemplateFailureRecord {
  return {
    code: 'TEMPLATE_UNREADABLE',
    message,
    occurredAt: new Date().toISOString(),
    failedTemplateSpec: spec,
  };
}

/** 新母版未就绪时，保留已经可用的母版，不把 templateSpec 写成 null。 */
export function bindCustomUploadedTemplate(
  current: BidDeliverable,
  spec: TemplateSpec,
): BidDeliverable {
  try {
    const next: BidDeliverable = {
      ...current,
      templateSpec: spec,
      previousTemplateSpec: current.templateSpec ?? null,
      templateReady: false,
      formatPolicy: 'custom_required',
      tabStatus: 'draft',
    };
    const readiness = evaluateTemplateReadiness(next);
    if (!readiness.ready) {
      if (current.templateReady && current.templateSpec?.baseTemplateObjectKey) {
        return {
          ...current,
          lastFailure: failureOf(spec, readiness.reason ?? '自定义模板未通过就绪校验'),
          lastError: readiness.reason,
        };
      }
      return { ...next, templateReady: false, tabStatus: 'awaiting_custom_template', lastError: readiness.reason };
    }
    return { ...next, templateReady: true, tabStatus: 'draft', lastError: undefined, lastFailure: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : '绑定自定义模板失败';
    if (current.templateReady && current.templateSpec?.baseTemplateObjectKey) {
      return { ...current, lastError: message };
    }
    return { ...current, templateReady: false, lastError: message, tabStatus: 'awaiting_custom_template' };
  }
}

export function prepareBatchExportDeliverables(
  deliverables: BidDeliverable[],
  leafSectionIdsByDeliverable?: Map<string, string[]>,
): { ready: BidDeliverable[]; skipped: BidDeliverable[] } {
  const ready: BidDeliverable[] = [];
  const skipped: BidDeliverable[] = [];
  for (const item of deliverables) {
    if (item.templateReady === undefined && !item.templateSpec) {
      ready.push(item);
      continue;
    }
    const readiness = evaluateTemplateReadiness(item);
    const leaves = leafSectionIdsByDeliverable?.get(item.deliverableId)
      ?? item.leafSectionIds
      ?? item.isolationScope.allowedSectionIds;
    if (item.templateReady === true && readiness.ready) {
      ready.push({ ...item, leafSectionIds: leaves });
      continue;
    }
    if (!leafSectionIdsByDeliverable && item.templateReady === true && readiness.ready) {
      ready.push(item);
      continue;
    }
    skipped.push(item);
  }
  return { ready, skipped };
}

export function resumeStatusForHold(hasAttachments: boolean): ExportHold['resumeStatus'] {
  return hasAttachments ? 'attachments_ready' : 'sections_drafted';
}

export interface MasterFillResult {
  docx: Buffer;
  bookmarks: Record<string, string>;
  choiceWarnings: string[];
  missingRequired: string[];
}

/** 在母版 docx 里替换槽位，不重做版式，也不把二选一未决项写成第一项。 */
export async function fillMasterDocx(
  master: Buffer,
  spec: TemplateSpec,
  sections: Array<{ sectionId: string; nodeId: string; title: string; markdown: string }>,
): Promise<MasterFillResult> {
  const zip = await JSZip.loadAsync(master);
  const file = zip.file('word/document.xml');
  if (!file) {
    throw new Error('母版缺少 word/document.xml');
  }
  let xml = await file.async('string');
  const titles = spec.requiredTables.map((table) => table.title);
  const choiceWarnings: string[] = [];
  const missingRequired: string[] = [];
  for (const [sectionId, bookmarkName] of Object.entries(spec.sectionBlockMap)) {
    const section = sections.find((item) => item.sectionId === sectionId || item.nodeId === sectionId);
    if (!section) {
      continue;
    }
    xml = fillBookmarkText(xml, bookmarkName, stripNamedTables(section.markdown, titles));
  }
  for (const slot of spec.slots) {
    const token = `{{SLOT:${slot.slotKey}}}`;
    if (!xml.includes(token)) {
      if (slot.required && slot.status !== 'ready') {
        missingRequired.push(slot.slotKey);
      }
      continue;
    }
    if (slot.fillType === '二选一' || slot.targetType === 'choice_group') {
      if (slot.selectedIndex !== 0 && slot.selectedIndex !== 1) {
        choiceWarnings.push(`${slot.slotKey} 尚未选择，未默认采用第一项`);
        continue;
      }
      const selected = slot.options?.[slot.selectedIndex] ?? '';
      xml = xml.split(token).join(escapeXml(selected));
      continue;
    }
    const value = slotValue(slot, sections, titles);
    xml = xml.split(token).join(escapeXml(value));
  }
  zip.file('word/document.xml', xml);
  const docx = await zip.generateAsync({ type: 'nodebuffer' });
  return { docx, bookmarks: readBookmarks(xml), choiceWarnings, missingRequired };
}

function slotValue(
  slot: TemplateSlotBinding,
  sections: Array<{ sectionId: string; nodeId: string; title: string; markdown: string }>,
  tableTitles: string[],
): string {
  if (!slot.mappedSectionId) {
    return '';
  }
  const section = sections.find((item) => item.sectionId === slot.mappedSectionId || item.nodeId === slot.mappedSectionId);
  if (!section) {
    return '';
  }
  return stripNamedTables(section.markdown, tableTitles);
}

export function stripNamedTables(markdown: string, titles: string[]): string {
  if (titles.length === 0) {
    return markdown;
  }
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let skipping = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const previous = lines[index - 1] ?? '';
    const named = titles.some((title) => title.length > 0 && (line.includes(title) || previous.includes(title)));
    if (!skipping && line.includes('|') && named) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line.includes('|') || /^\s*:?-{3,}/.test(line)) {
        continue;
      }
      skipping = false;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

function readBookmarks(xml: string): Record<string, string> {
  const bookmarks: Record<string, string> = {};
  for (const match of xml.matchAll(/w:name="([^"]+)"/g)) {
    const name = match[1];
    if (name && name.startsWith('_SEC_')) {
      bookmarks[name] = name;
    }
  }
  return bookmarks;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function slotsFromTemplateXml(xml: string): TemplateSlotBinding[] {
  const keys = new Set<string>();
  for (const match of xml.matchAll(/\{\{SLOT:([^}]+)\}\}/g)) {
    const key = match[1]?.trim();
    if (key) {
      keys.add(key);
    }
  }
  return [...keys].map((slotKey) => ({
    slotKey,
    targetType: slotKey.startsWith('CHOICE') ? 'choice_group' as const : 'placeholder' as const,
    targetLocator: slotKey,
    fillType: slotKey.startsWith('SECTION_') ? '整段' as const : slotKey.startsWith('CHOICE') ? '二选一' as const : '填空' as const,
    required: false,
    status: 'ready' as const,
  }));
}

export function tableColumnNames(tables: FixedTableSpec[], titleIncludes: RegExp): string[] {
  return tables.filter((table) => titleIncludes.test(table.title)).flatMap((table) => table.columns);
}
