/**
 * 文件：db.ts
 * 职责：维护 bid.projects。上传失败时由调用方删除刚插入的行。
 */
import { Pool, type QueryResultRow } from 'pg';
import type { TenderEnv } from './env';
import {
  EMPTY_FORMAT_SPEC,
  EMPTY_SCORING_MATRIX,
  type AssembledAttachmentItem,
  type AttachmentAssemblySummary,
  type AttachmentStatus,
  type BidDeliverable,
  type ContentSlotState,
  type DeliverableCheckReport,
  type DeliverableIsolation,
  type DeliverableTabStatus,
  type DeliverableVolumeType,
  type DocxValidationReport,
  type ExportHold,
  type FormatSegment,
  type TemplateFailureRecord,
  type TemplateSpec,
  type TenderFormatFacts,
  type UploadedTemplateRecord,
  type ExportBatch,
  type ClassifiedNote,
  type ContentRole,
  type DeviationDecisionUpdate,
  type DeviationDraftUpdate,
  type DeviationMatrix,
  type FlatSection,
  type OutlineAttachmentRef,
  type OutlineNode,
  type ProjectSectionRow,
  type RequiredTable,
  type SectionDraftMeta,
  type SectionsSummary,
  type DisqualificationRule,
  type MatchStatus,
  type NewProjectRecord,
  type ParsedProjectUpdate,
  type ParseStatus,
  type ProjectRow,
  type RequirementItem,
  type RequirementsExtractedUpdate,
  type RunProgress,
  type ScoringMatrix,
  type TenderSpecJson,
} from './types';

const EMPTY_SPEC: TenderSpecJson = {
  projectMeta: {
    projectName: null,
    tenderNo: null,
    bidDeadline: null,
    volumeHints: [],
  },
  disqualificationClauses: [],
  sections: [],
  disqualificationRules: [],
  formatSpec: EMPTY_FORMAT_SPEC,
  scoringMatrix: EMPTY_SCORING_MATRIX,
  requirements: [],
};

function asArray<T>(value: unknown, map: (item: unknown) => T | undefined): T[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const mapped = map(item);
    return mapped === undefined ? [] : [mapped];
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const MATCH_STATUSES = ['matched', 'partial', 'deviation', 'unverified', 'not_retrieved'] as const;

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && allowed.includes(value as T) ? (value as T) : undefined;
}

function asMatchStatus(value: unknown): MatchStatus {
  return oneOf(value, MATCH_STATUSES) ?? 'unverified';
}

function asSpec(value: unknown): TenderSpecJson {
  const record = asRecord(value);
  if (!record) {
    return EMPTY_SPEC;
  }
  const meta = asRecord(record.projectMeta);
  const format = asRecord(record.formatSpec);
  const scoring = asRecord(record.scoringMatrix);
  return {
    projectMeta: {
      projectName: typeof meta?.projectName === 'string' ? meta.projectName : null,
      tenderNo: typeof meta?.tenderNo === 'string' ? meta.tenderNo : null,
      bidDeadline: typeof meta?.bidDeadline === 'string' ? meta.bidDeadline : null,
      volumeHints: asArray(meta?.volumeHints, (item) => (typeof item === 'string' ? item : undefined)),
    },
    disqualificationClauses: asArray(record.disqualificationClauses, (item) =>
      typeof item === 'string' ? item : undefined,
    ),
    sections: asArray(record.sections, (item) => {
      const section = asRecord(item);
      if (!section || typeof section.sectionId !== 'string' || typeof section.title !== 'string') {
        return undefined;
      }
      return {
        sectionId: section.sectionId,
        title: section.title,
        level: typeof section.level === 'number' ? section.level : 1,
        startLine: typeof section.startLine === 'number' ? section.startLine : undefined,
        endLine: typeof section.endLine === 'number' ? section.endLine : undefined,
        hasTables: section.hasTables === true,
      };
    }),
    disqualificationRules: asArray(record.disqualificationRules, asRule),
    formatSpec: {
      copies: typeof format?.copies === 'string' ? format.copies : null,
      binding: typeof format?.binding === 'string' ? format.binding : null,
      seal: typeof format?.seal === 'string' ? format.seal : null,
      medium: typeof format?.medium === 'string' ? format.medium : null,
      notes: asArray(format?.notes, (item) => (typeof item === 'string' ? item : undefined)),
      anchors: asArray(format?.anchors, asAnchor),
      requiredTables: asRequiredTables(format?.requiredTables),
    },
    scoringMatrix: {
      items: asArray(scoring?.items, asScoringItem),
    },
    requirements: asArray(record.requirements, asRequirement),
    procedureNotices: asClassifiedNotes(record.procedureNotices),
    scheduleContacts: asClassifiedNotes(record.scheduleContacts),
    pendingClassification: asClassifiedNotes(record.pendingClassification),
    needsManualReview: record.needsManualReview === true,
    step2SpecObjectKey: typeof record.step2SpecObjectKey === 'string' ? record.step2SpecObjectKey : undefined,
    step3DraftObjectKey: typeof record.step3DraftObjectKey === 'string' ? record.step3DraftObjectKey : undefined,
    deviationMatrix: asDeviationMatrix(record.deviationMatrix),
    deviationConfirmedBy: typeof record.deviationConfirmedBy === 'string' ? record.deviationConfirmedBy : undefined,
    deviationConfirmedAt: typeof record.deviationConfirmedAt === 'string' ? record.deviationConfirmedAt : undefined,
    structureMode: asStructureMode(record.structureMode),
    bidOutline: asOutlineNodes(record.bidOutline),
    attachmentRefs: asAttachmentRefs(record.attachmentRefs),
    step4DraftObjectKey: typeof record.step4DraftObjectKey === 'string' ? record.step4DraftObjectKey : undefined,
    outlineNeedsLock: record.outlineNeedsLock === true,
    continueAfterDeviation: record.continueAfterDeviation === false ? false : record.continueAfterDeviation === true ? true : undefined,
    continueAfterOutline: record.continueAfterOutline === true,
    outlineConfirmedBy: typeof record.outlineConfirmedBy === 'string' ? record.outlineConfirmedBy : undefined,
    outlineConfirmedAt: typeof record.outlineConfirmedAt === 'string' ? record.outlineConfirmedAt : undefined,
    attachmentAssembly: asAttachmentAssembly(record.attachmentAssembly),
    sectionsSummary: asSectionsSummary(record.sectionsSummary),
    activeDeliverableId: typeof record.activeDeliverableId === 'string' ? record.activeDeliverableId : undefined,
    exportBatch: asExportBatch(record.exportBatch),
    deliverables: asDeliverables(record.deliverables),
    exportHold: asExportHold(record.exportHold),
    pendingSegments: asFormatSegments(record.pendingSegments),
    uploadedTemplates: asUploadedTemplates(record.uploadedTemplates),
    lastValidation: asValidationReport(record.lastValidation),
  };
}

function asUploadedTemplates(value: unknown): UploadedTemplateRecord[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.flatMap((item) => {
    const record = asRecord(item);
    if (
      !record
      || typeof record.templateId !== 'string'
      || typeof record.objectKey !== 'string'
      || typeof record.filename !== 'string'
    ) {
      return [];
    }
    return [{
      templateId: record.templateId,
      name: typeof record.name === 'string' && record.name.trim() !== '' ? record.name : record.filename,
      filename: record.filename,
      objectKey: record.objectKey,
      size: typeof record.size === 'number' ? record.size : 0,
      uploadedAt: typeof record.uploadedAt === 'string' ? record.uploadedAt : '',
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    }];
  });
  return items;
}

function asValidationReport(value: unknown): DocxValidationReport | undefined {
  const record = asRecord(value);
  const summary = asRecord(record?.summary);
  if (!record || !summary || typeof record.checkedAt !== 'string') {
    return undefined;
  }
  return record as unknown as DocxValidationReport;
}

function asStructureMode(value: unknown): TenderSpecJson['structureMode'] {
  if (value === 'strict_from_tender' || value === 'ai_planned' || value === 'hybrid') {
    return value;
  }
  return undefined;
}

function asAttachmentStatus(value: unknown): AttachmentStatus | undefined {
  if (value === 'ready' || value === 'missing' || value === 'needs_check' || value === 'failed') {
    return value;
  }
  return undefined;
}

function asAssembledItem(value: unknown): AssembledAttachmentItem | undefined {
  const record = asRecord(value);
  const status = asAttachmentStatus(record?.status);
  if (!record || typeof record.refId !== 'string' || typeof record.title !== 'string' || !status) {
    return undefined;
  }
  return {
    refId: record.refId,
    docType: typeof record.docType === 'string' ? record.docType : 'other',
    title: record.title,
    targetSectionIds: asArray(record.targetSectionIds, (item) => (typeof item === 'string' ? item : undefined)),
    isMandatory: record.isMandatory === true,
    sourceImageId: typeof record.sourceImageId === 'string' ? record.sourceImageId : null,
    sourceDatasetId: typeof record.sourceDatasetId === 'string' ? record.sourceDatasetId : null,
    status,
    objectKey: typeof record.objectKey === 'string' ? record.objectKey : null,
    mimeType: typeof record.mimeType === 'string' ? record.mimeType : null,
    widthPx: typeof record.widthPx === 'number' ? record.widthPx : null,
    heightPx: typeof record.heightPx === 'number' ? record.heightPx : null,
    fileSizeBytes: typeof record.fileSizeBytes === 'number' ? record.fileSizeBytes : null,
    caption: typeof record.caption === 'string' ? record.caption : record.title,
    warnings: asArray(record.warnings, (item) => (typeof item === 'string' ? item : undefined)),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
  };
}

function asAttachmentAssembly(value: unknown): AttachmentAssemblySummary | undefined {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.items)) {
    return undefined;
  }
  const items = asArray(record.items, asAssembledItem);
  return {
    totalCount: typeof record.totalCount === 'number' ? record.totalCount : items.length,
    readyCount: typeof record.readyCount === 'number' ? record.readyCount : items.filter((item) => item.status === 'ready').length,
    missingCount: typeof record.missingCount === 'number' ? record.missingCount : items.filter((item) => item.status === 'missing').length,
    needsCheckCount: typeof record.needsCheckCount === 'number' ? record.needsCheckCount : items.filter((item) => item.status === 'needs_check').length,
    failedCount: typeof record.failedCount === 'number' ? record.failedCount : items.filter((item) => item.status === 'failed').length,
    items,
    assembledAt: typeof record.assembledAt === 'string' ? record.assembledAt : '',
  };
}

const DELIVERABLE_STATUSES: readonly DeliverableTabStatus[] = [
  'draft', 'rendering', 'ready', 'refreshing', 'needs_check', 'awaiting_custom_template', 'passed', 'warning', 'failed',
];
const VOLUME_TYPES: readonly DeliverableVolumeType[] = ['technical', 'commercial', 'price', 'other'];

function asExportBatch(value: unknown): ExportBatch | undefined {
  const record = asRecord(value);
  if (!record || typeof record.batchId !== 'string' || typeof record.manifestObjectKey !== 'string') {
    return undefined;
  }
  return {
    batchId: record.batchId,
    manifestObjectKey: record.manifestObjectKey,
    bundleZipObjectKey: typeof record.bundleZipObjectKey === 'string' ? record.bundleZipObjectKey : null,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
  };
}

function asDeliverables(value: unknown): BidDeliverable[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = asArray(value, asDeliverable);
  return items.length > 0 || value.length === 0 ? items : undefined;
}

function asDeliverable(value: unknown): BidDeliverable | undefined {
  const record = asRecord(value);
  const isolation = asRecord(record?.isolationScope);
  const status = oneOf(record?.tabStatus, DELIVERABLE_STATUSES);
  const volumeType = oneOf(record?.volumeType, VOLUME_TYPES);
  if (!record || typeof record.deliverableId !== 'string' || !status || !volumeType) {
    return undefined;
  }
  const sectionPages: Record<string, number> = {};
  const pages = asRecord(record.sectionPages);
  for (const [key, page] of Object.entries(pages ?? {})) {
    if (typeof page === 'number') {
      sectionPages[key] = page;
    }
  }
  return {
    deliverableId: record.deliverableId,
    tabTitle: typeof record.tabTitle === 'string' ? record.tabTitle : record.deliverableId,
    packageCode: typeof record.packageCode === 'string' ? record.packageCode : '',
    volumeType,
    isolationScope: {
      allowedSectionIds: asArray(isolation?.allowedSectionIds, (item) => (typeof item === 'string' ? item : undefined)),
      forbiddenKeywords: asArray(isolation?.forbiddenKeywords, (item) => (typeof item === 'string' ? item : undefined)),
    } satisfies DeliverableIsolation,
    bodyStartPdfPage: typeof record.bodyStartPdfPage === 'number' ? record.bodyStartPdfPage : 1,
    docVersion: typeof record.docVersion === 'number' ? record.docVersion : 0,
    tabStatus: status,
    docxObjectKey: typeof record.docxObjectKey === 'string' ? record.docxObjectKey : null,
    sectionPages,
    checkReport: asCheckReport(record.checkReport),
    templateSpec: asTemplateSpec(record.templateSpec),
    previousTemplateSpec: asTemplateSpec(record.previousTemplateSpec),
    templateReady: typeof record.templateReady === 'boolean' ? record.templateReady : undefined,
    formatPolicy: record.formatPolicy === 'tender_or_preset' || record.formatPolicy === 'custom_required'
      ? record.formatPolicy
      : undefined,
    formatFacts: asFormatFacts(record.formatFacts),
    tailOrderConfirmed: record.tailOrderConfirmed === true ? true : undefined,
    lastFailure: asTemplateFailure(record.lastFailure),
    lastError: typeof record.lastError === 'string' ? record.lastError : undefined,
    pendingSegments: asFormatSegments(record.pendingSegments),
    previousDocVersion: typeof record.previousDocVersion === 'number' ? record.previousDocVersion : undefined,
    previousDocxObjectKey: typeof record.previousDocxObjectKey === 'string' ? record.previousDocxObjectKey : undefined,
    leafSectionIds: Array.isArray(record.leafSectionIds)
      ? record.leafSectionIds.filter((item): item is string => typeof item === 'string')
      : undefined,
    attachmentBindings: Array.isArray(record.attachmentBindings)
      ? record.attachmentBindings.filter((item): item is string => typeof item === 'string')
      : undefined,
    contentSlots: asContentSlots(record.contentSlots),
  };
}

function asContentSlots(value: unknown): BidDeliverable['contentSlots'] {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const slots = value.flatMap((item) => {
    const record = asRecord(item);
    if (!record || typeof record.slotKey !== 'string' || typeof record.sectionId !== 'string') {
      return [];
    }
    const status: ContentSlotState['status'] = record.status === 'choosing' || record.status === 'selected' || record.status === 'empty'
      ? record.status
      : 'empty';
    const candidates = Array.isArray(record.candidates)
      ? record.candidates.flatMap((candidate) => {
          const row = asRecord(candidate);
          if (!row || typeof row.candidateId !== 'string' || typeof row.markdown !== 'string' || row.markdown.trim() === '') {
            return [];
          }
          return [{ candidateId: row.candidateId, markdown: row.markdown }];
        })
      : [];
    const slot: ContentSlotState = {
      slotKey: record.slotKey,
      sectionId: record.sectionId,
      title: typeof record.title === 'string' ? record.title : record.slotKey,
      status,
      candidates,
      selectedCandidateId: typeof record.selectedCandidateId === 'string' ? record.selectedCandidateId : undefined,
      selectedMarkdown: typeof record.selectedMarkdown === 'string' ? record.selectedMarkdown : undefined,
    };
    return [slot];
  });
  return slots.length > 0 ? slots : undefined;
}

function asExportHold(value: unknown): ExportHold | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  const resumeStatus = record.resumeStatus === 'attachments_ready' || record.resumeStatus === 'sections_drafted'
    ? record.resumeStatus
    : undefined;
  if (!resumeStatus) {
    return undefined;
  }
  const strings = (item: unknown): string[] => Array.isArray(item)
    ? item.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    exportedIds: strings(record.exportedIds),
    skippedIds: strings(record.skippedIds),
    skippedTitles: strings(record.skippedTitles),
    resumeStatus,
  };
}

function asFormatFacts(value: unknown): TenderFormatFacts | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  return {
    hasSubmissionSpec: record.hasSubmissionSpec === true,
    hasRequiredTables: record.hasRequiredTables === true,
    hasValidFormatDocx: record.hasValidFormatDocx === true,
  };
}

function asFormatSegments(value: unknown): FormatSegment[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((item) => {
    const record = asRecord(item);
    if (!record || typeof record.id !== 'string') {
      return [];
    }
    return [{
      id: record.id,
      volumeCode: typeof record.volumeCode === 'string' ? record.volumeCode : undefined,
      volumeTitle: typeof record.volumeTitle === 'string' ? record.volumeTitle : undefined,
      suggestedVolumeType: typeof record.suggestedVolumeType === 'string' ? record.suggestedVolumeType : undefined,
      deliverableId: typeof record.deliverableId === 'string' ? record.deliverableId : undefined,
      objectKey: typeof record.objectKey === 'string' ? record.objectKey : undefined,
      humanVerified: record.humanVerified === true ? true : undefined,
      ignored: record.ignored === true ? true : undefined,
    }];
  });
}

function asTemplateFailure(value: unknown): TemplateFailureRecord | null {
  const record = asRecord(value);
  if (!record || typeof record.code !== 'string' || typeof record.message !== 'string') {
    return null;
  }
  return {
    code: record.code as TemplateFailureRecord['code'],
    message: record.message,
    occurredAt: typeof record.occurredAt === 'string' ? record.occurredAt : '',
    failedDocxObjectKey: typeof record.failedDocxObjectKey === 'string' ? record.failedDocxObjectKey : undefined,
    failedDocVersion: typeof record.failedDocVersion === 'number' ? record.failedDocVersion : undefined,
  };
}

function asTemplateSpec(value: unknown): TemplateSpec | null {
  const record = asRecord(value);
  if (!record || typeof record.templateVersion !== 'number' || typeof record.sourceType !== 'string') {
    return null;
  }
  const policy = record.sourceType;
  if (policy !== 'tender_extracted' && policy !== 'system_preset' && policy !== 'custom_uploaded' && policy !== 'custom_configured') {
    return null;
  }
  return {
    templateVersion: record.templateVersion,
    sourceType: policy,
    baseTemplateObjectKey: typeof record.baseTemplateObjectKey === 'string' ? record.baseTemplateObjectKey : undefined,
    bodyStartPdfPage: typeof record.bodyStartPdfPage === 'number' ? record.bodyStartPdfPage : 1,
    sectionBlockMap: asStringMap(record.sectionBlockMap),
    requiredTables: asFixedTables(record.requiredTables),
    slots: asTemplateSlots(record.slots),
    requiresFormatCompliance: record.requiresFormatCompliance === true ? true : undefined,
  };
}

function asFixedTables(value: unknown): TemplateSpec['requiredTables'] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const record = asRecord(item);
    if (!record || typeof record.tableId !== 'string' || typeof record.title !== 'string') {
      return [];
    }
    return [{
      tableId: record.tableId,
      title: record.title,
      columns: Array.isArray(record.columns) ? record.columns.filter((entry): entry is string => typeof entry === 'string') : [],
    }];
  });
}

function asTemplateSlots(value: unknown): TemplateSpec['slots'] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const record = asRecord(item);
    if (!record || typeof record.slotKey !== 'string' || typeof record.fillType !== 'string') {
      return [];
    }
    const fillType = record.fillType;
    if (fillType !== '填空' && fillType !== '整段' && fillType !== '二选一' && fillType !== '单元格' && fillType !== '加行') {
      return [];
    }
    const targetType = record.targetType === 'bookmark' || record.targetType === 'placeholder' || record.targetType === 'table_cell' || record.targetType === 'table_rows' || record.targetType === 'choice_group'
      ? record.targetType
      : 'placeholder';
    return [{
      slotKey: record.slotKey,
      targetType,
      targetLocator: typeof record.targetLocator === 'string' ? record.targetLocator : record.slotKey,
      fillType,
      required: record.required === true,
      readOnly: record.readOnly === true ? true : undefined,
      tailFallback: record.tailFallback === true ? true : undefined,
      mappedSectionId: typeof record.mappedSectionId === 'string' ? record.mappedSectionId : undefined,
      status: record.status === 'ready' ? 'ready' as const : 'pending_confirmation' as const,
      selectedIndex: record.selectedIndex === 0 || record.selectedIndex === 1 ? record.selectedIndex : undefined,
    }];
  });
}

function asStringMap(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) {
    return {};
  }
  const mapped: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string') {
      mapped[key] = item;
    }
  }
  return mapped;
}

function asCheckReport(value: unknown): DeliverableCheckReport | null {
  const record = asRecord(value);
  const mode = record?.triggerMode;
  if (!record || (mode !== 'batch_export' && mode !== 'single_doc_refresh' && mode !== 'single_doc_check_only')) {
    return null;
  }
  return {
    checkedAt: typeof record.checkedAt === 'string' ? record.checkedAt : '',
    triggerMode: mode,
    passed: record.passed === true,
    errorCount: typeof record.errorCount === 'number' ? record.errorCount : 0,
    warningCount: typeof record.warningCount === 'number' ? record.warningCount : 0,
    unresolvedPlaceholders: asArray(record.unresolvedPlaceholders, (item) => (typeof item === 'string' ? item : undefined)),
    findings: asArray(record.findings, (item) => {
      const finding = asRecord(item);
      if (!finding || (finding.severity !== 'error' && finding.severity !== 'warning') || typeof finding.message !== 'string') {
        return undefined;
      }
      return {
        severity: finding.severity,
        code: typeof finding.code === 'string' ? finding.code : '',
        message: finding.message,
      };
    }),
  };
}

function asSectionsSummary(value: unknown): TenderSpecJson['sectionsSummary'] {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  const usedAttachmentRefIds = asArray(record.usedAttachmentRefIds, (item) => (typeof item === 'string' ? item : undefined));
  const sections = asArray(record.sections, asSectionSummaryItem);
  if (typeof record.totalLeaves !== 'number' && usedAttachmentRefIds.length === 0 && sections.length === 0) {
    return undefined;
  }
  return {
    totalLeaves: typeof record.totalLeaves === 'number' ? record.totalLeaves : sections.length,
    drafted: typeof record.drafted === 'number' ? record.drafted : 0,
    failed: typeof record.failed === 'number' ? record.failed : 0,
    kept: typeof record.kept === 'number' ? record.kept : 0,
    wordCount: typeof record.wordCount === 'number' ? record.wordCount : 0,
    missingInfoHints: asArray(record.missingInfoHints, (item) => (typeof item === 'string' ? item : undefined)),
    sections,
    usedAttachmentRefIds,
  };
}

function asSectionSummaryItem(value: unknown): SectionsSummary['sections'][number] | undefined {
  const record = asRecord(value);
  if (!record || typeof record.sectionId !== 'string' || typeof record.title !== 'string') {
    return undefined;
  }
  const status = record.status === 'drafted' || record.status === 'failed' || record.status === 'skipped' ? record.status : 'skipped';
  return {
    sectionId: record.sectionId,
    nodeId: typeof record.nodeId === 'string' ? record.nodeId : record.sectionId,
    title: record.title,
    status,
    version: typeof record.version === 'number' ? record.version : null,
    wordCount: typeof record.wordCount === 'number' ? record.wordCount : 0,
    missingInfoHints: asArray(record.missingInfoHints, (item) => (typeof item === 'string' ? item : undefined)),
  };
}

function asAttachmentRefs(value: unknown): TenderSpecJson['attachmentRefs'] {
  const refs = asArray(value, asAttachmentRef);
  return refs.length > 0 ? refs : undefined;
}

function asAttachmentRef(value: unknown): OutlineAttachmentRef | undefined {
  const record = asRecord(value);
  if (!record || asString(record.label) === '') {
    return undefined;
  }
  const refType = record.refType;
  return {
    refType:
      refType === 'business_license' ||
      refType === 'legal_id_card' ||
      refType === 'qualification_cert' ||
      refType === 'contract_case'
        ? refType
        : 'other',
    label: asString(record.label),
    datasetId: asString(record.datasetId),
    chunkId: asString(record.chunkId),
    imageId: typeof record.imageId === 'string' ? record.imageId : undefined,
    needsManualCheck: record.needsManualCheck !== false,
  };
}

function asRequiredTables(value: unknown): RequiredTable[] {
  return asArray(value, (item) => {
    const record = asRecord(item);
    if (!record || asString(record.tableTitle) === '' || !Array.isArray(record.columns)) {
      return undefined;
    }
    const tableType = record.tableType;
    const strategy = record.rowSourceStrategy;
    const allowedType = ['deviation_tech', 'deviation_commercial', 'scoring_index', 'qualification_list', 'personnel_list', 'equipment_list', 'other'];
    const allowedStrategy = ['from_deviation_matrix', 'from_scoring_matrix', 'from_ragflow_retrieval'];
    if (typeof tableType !== 'string' || !allowedType.includes(tableType) || typeof strategy !== 'string' || !allowedStrategy.includes(strategy)) {
      return undefined;
    }
    return {
      tableId: asString(record.tableId),
      tableTitle: asString(record.tableTitle),
      tableType: tableType as RequiredTable['tableType'],
      sourceEvidence: asString(record.sourceEvidence),
      isMandatory: record.isMandatory !== false,
      targetScopeHint: asString(record.targetScopeHint),
      columns: record.columns.filter((column): column is string => typeof column === 'string'),
      rowSourceStrategy: strategy as RequiredTable['rowSourceStrategy'],
      confirmed: record.confirmed === true,
      enabled: record.enabled === false ? false : true,
    };
  });
}

function asOutlineNodes(value: unknown, depth = 0): OutlineNode[] | undefined {
  if (depth > 6 || !Array.isArray(value)) {
    return depth === 0 ? undefined : [];
  }
  const nodes = value.flatMap((item) => {
    const node = asOutlineNode(item, depth);
    return node ? [node] : [];
  });
  return depth === 0 && nodes.length === 0 ? undefined : nodes;
}

function asOutlineNode(value: unknown, depth: number): OutlineNode | undefined {
  const record = asRecord(value);
  if (!record || asString(record.nodeId) === '' || asString(record.title) === '') {
    return undefined;
  }
  const sourceType = record.sourceType;
  return {
    nodeId: asString(record.nodeId),
    volumeName: typeof record.volumeName === 'string' ? record.volumeName : undefined,
    sectionNumber: asString(record.sectionNumber),
    title: asString(record.title),
    sourceType:
      sourceType === 'tender_mandated' ||
      sourceType === 'scoring_driven' ||
      sourceType === 'enterprise_template' ||
      sourceType === 'user_custom'
        ? sourceType
        : 'scoring_driven',
    lockedTitle: record.lockedTitle === true,
    writingGuidance: asString(record.writingGuidance),
    mappedRequirementIds: asArray(record.mappedRequirementIds, (item) => (typeof item === 'string' ? item : undefined)),
    mappedScoringIds: asArray(record.mappedScoringIds, (item) => (typeof item === 'string' ? item : undefined)),
    mappedDeviationIds: asArray(record.mappedDeviationIds, (item) => (typeof item === 'string' ? item : undefined)),
    attachmentRefs: asArray(record.attachmentRefs, asAttachmentRef),
    requiredTables: asRequiredTables(record.requiredTables),
    constraintWarning: typeof record.constraintWarning === 'string' ? record.constraintWarning : undefined,
    children: asOutlineNodes(record.children, depth + 1) ?? [],
  };
}

function asAnchor(value: unknown): { sectionId: string; sectionTitle: string; sourceQuote: string } | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  return {
    sectionId: asString(record.sectionId),
    sectionTitle: asString(record.sectionTitle),
    sourceQuote: asString(record.sourceQuote),
  };
}

function asRefs(value: unknown): DisqualificationRule['ragflowRefs'] {
  return asArray(value, (item) => {
    const record = asRecord(item);
    if (!record) {
      return undefined;
    }
    return {
      datasetId: asString(record.datasetId),
      datasetName: asString(record.datasetName),
      chunkId: asString(record.chunkId),
      score: typeof record.score === 'number' ? record.score : 0,
      quote: asString(record.quote),
    };
  });
}

function asRule(value: unknown): DisqualificationRule | undefined {
  const record = asRecord(value);
  const anchor = asAnchor(value);
  if (!record || !anchor || asString(record.ruleId) === '') {
    return undefined;
  }
  const severity = record.severity;
  const matchStatus = record.matchStatus;
  return {
    ...anchor,
    ruleId: asString(record.ruleId),
    summary: asString(record.summary),
    severity: severity === 'blocking' || severity === 'high' || severity === 'medium' ? severity : 'medium',
    matchStatus: asMatchStatus(matchStatus),
    ragflowRefs: asRefs(record.ragflowRefs),
    enabled: record.enabled === false ? false : true,
  };
}

function asScoringItem(value: unknown): ScoringMatrix['items'][number] | undefined {
  const record = asRecord(value);
  const anchor = asAnchor(value);
  if (!record || !anchor || asString(record.itemId) === '') {
    return undefined;
  }
  const dimension = record.dimension;
  const matchStatus = record.matchStatus;
  return {
    ...anchor,
    itemId: asString(record.itemId),
    item: asString(record.item),
    dimension: dimension === 'commercial' || dimension === 'technical' || dimension === 'price' || dimension === 'other'
      ? dimension
      : 'other',
    maxScore: typeof record.maxScore === 'number' ? record.maxScore : null,
    criteria: asString(record.criteria),
    matchStatus: asMatchStatus(matchStatus),
    ragflowRefs: asRefs(record.ragflowRefs),
    enabled: record.enabled === false ? false : true,
  };
}

function asRequirement(value: unknown): RequirementItem | undefined {
  const record = asRecord(value);
  const anchor = asAnchor(value);
  if (!record || !anchor || asString(record.requirementId) === '') {
    return undefined;
  }
  const category = record.category;
  const matchStatus = record.matchStatus;
  return {
    ...anchor,
    requirementId: asString(record.requirementId),
    summary: asString(record.summary),
    category: category === 'technical' || category === 'commercial' || category === 'service' || category === 'personnel'
      ? category
      : 'technical',
    matchStatus: asMatchStatus(matchStatus),
    ragflowRefs: asRefs(record.ragflowRefs),
    enabled: record.enabled === false ? false : true,
  };
}

const CONTENT_ROLES: readonly ContentRole[] = [
  'bid_response',
  'disqualification',
  'scoring',
  'submission_format',
  'bid_procedure',
  'schedule_contact',
  'background',
  'boilerplate',
  'fragment',
  'uncertain',
];

function asClassifiedNotes(value: unknown): ClassifiedNote[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return asArray(value, (item) => {
    const record = asRecord(item);
    const anchor = asAnchor(item);
    const role = oneOf(record?.contentRole, CONTENT_ROLES);
    if (!record || !anchor || !role || asString(record.summary) === '') {
      return undefined;
    }
    return { ...anchor, summary: asString(record.summary), contentRole: role };
  });
}

function asDeviationMatrix(value: unknown): DeviationMatrix | undefined {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.items)) {
    return undefined;
  }
  const items = asArray(record.items, (item) => {
    const row = asRecord(item);
    if (!row || asString(row.itemId) === '') {
      return undefined;
    }
    const source = oneOf(row.source, ['disqualification', 'scoring', 'requirement'] as const);
    const complianceStatus = oneOf(row.complianceStatus, ['compliant', 'positive_deviation', 'negative_deviation', 'pending_decision'] as const);
    const deviationType = oneOf(row.deviationType, ['positive', 'none', 'negative', 'clarification'] as const);
    const riskLevel = oneOf(row.riskLevel, ['low', 'medium', 'high', 'blocking'] as const);
    const matchStatus = oneOf(row.matchStatus, MATCH_STATUSES);
    if (!source || !complianceStatus || !deviationType || !riskLevel || !matchStatus) {
      return undefined;
    }
    return {
      itemId: asString(row.itemId),
      source,
      clauseRef: asString(row.clauseRef),
      requirementSummary: asString(row.requirementSummary),
      companyCapabilitySummary: asString(row.companyCapabilitySummary),
      matchStatus,
      complianceStatus,
      deviationType,
      riskLevel,
      suggestedResponse: asString(row.suggestedResponse),
      evidenceQuote: asString(row.evidenceQuote),
      confirmStatus: row.confirmStatus === 'confirmed' ? 'confirmed' as const : 'unconfirmed' as const,
      finalResponseStrategy: typeof row.finalResponseStrategy === 'string' ? row.finalResponseStrategy : undefined,
      confirmedBy: typeof row.confirmedBy === 'string' ? row.confirmedBy : undefined,
      confirmedAt: typeof row.confirmedAt === 'string' ? row.confirmedAt : undefined,
    };
  });
  const pendingIds = items.filter((item) => item.complianceStatus === 'pending_decision').map((item) => item.itemId);
  return {
    items,
    summary: {
      total: items.length,
      negativeCount: items.filter((item) => item.complianceStatus === 'negative_deviation' || item.deviationType === 'negative').length,
      pendingCount: pendingIds.length,
      pendingIds,
    },
  };
}

const PARSE_STATUSES: readonly ParseStatus[] = [
  'uploading',
  'parsing',
  'parsed',
  'parse_failed',
  'extracting_requirements',
  'requirements_extracted',
  'extract_failed',
  'generating_deviation',
  'awaiting_deviation_review',
  'deviation_confirmed',
  'deviation_failed',
  'aborted_by_user',
  'planning_bid_structure',
  'awaiting_outline_review',
  'outline_confirmed',
  'awaiting_template_review',
  'templates_ready',
  'outline_failed',
  'generating_sections',
  'sections_drafted',
  'sections_failed',
  'assembling_attachments',
  'attachments_ready',
  'attachments_failed',
  'exporting_bid',
  'completed',
  'export_failed',
];

const PARSE_STATUS_COMMENT = [
  'uploading：上传中',
  'parsing：正在解析招标书',
  'parsed：Step 1 解析完成',
  'parse_failed：Step 1 解析失败',
  'extracting_requirements：正在提取废标规则、评分矩阵、格式规范与需求清单',
  'requirements_extracted：Step 2 规格已合并写入 tender_spec_json，可进入下一步',
  'extract_failed：Step 2 提取失败',
  'generating_deviation：正在生成偏离对照草案',
  'awaiting_deviation_review：偏离草案已挂起，等待人工确认',
  'deviation_confirmed：偏离表已确认，可进入下一步',
  'deviation_failed：偏离草案生成失败',
  'aborted_by_user：人工审阅后终止当前投标流程',
  'planning_bid_structure：正在规划投标文件目录',
  'awaiting_outline_review：目录草案已挂起，等待逐条确认结构、缺口或证照',
  'outline_confirmed：目录已锁定，进入母版绑定',
  'awaiting_template_review：母版待确认，切片归属或文末顺序还没放行',
  'templates_ready：各册母版已就绪，可进入正文',
  'outline_failed：目录规划失败',
  'generating_sections：正在生成分章节正文',
  'sections_drafted：章节正文草稿已生成，可进入证照组装',
  'sections_failed：章节正文生成失败',
  'assembling_attachments：正在拉取证照图片并核验',
  'attachments_ready：证照已归档到对象存储，组装结果在 attachmentAssembly',
  'attachments_failed：证照组装失败',
  'exporting_bid：正在整合应答书、回填页码并做合规检查',
  'completed：应答书已导出，检查结果在 deliverables.checkReport，有警告也不改项目状态',
  'export_failed：应答书导出失败',
].join('；');

function asProgress(value: unknown): RunProgress | null {
  const record =
    typeof value === 'string'
      ? parseJson(value)
      : value && typeof value === 'object'
        ? (value as Record<string, unknown>)
        : null;
  if (!record || typeof record.step !== 'number' || typeof record.action !== 'string') {
    return null;
  }
  const thinking = typeof record.thinking === 'string' ? record.thinking.trim() : '';
  return {
    step: record.step,
    action: record.action,
    ai: record.ai === true,
    thinking: thinking === '' ? null : thinking,
  };
}

function parseJson(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asStatus(value: string): ParseStatus {
  if ((PARSE_STATUSES as readonly string[]).includes(value)) {
    return value as ParseStatus;
  }
  return 'parse_failed';
}

interface ProjectQueryRow extends QueryResultRow {
  id: string;
  project_name: string | null;
  tender_no: string | null;
  deadline: Date | null;
  original_filename: string | null;
  original_object_key: string;
  parsed_object_key: string | null;
  source_file_sha256: string | null;
  file_size: string | null;
  parse_status: string;
  error_code: string | null;
  error_message: string | null;
  tender_spec_json: unknown;
  run_progress_json: unknown;
  workflow_run_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export class ProjectStore {
  private schemaReady: Promise<void> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  private table(): string {
    return `${this.schema}.projects`;
  }

  async ensureSchema(): Promise<void> {
    // 连接失败不能留在缓存里，否则数据库稍后启动，后续上传仍会返回第一次的 ECONNREFUSED。
    this.schemaReady ??= this.createSchema().catch((error: unknown) => {
      this.schemaReady = undefined;
      throw error;
    });
    await this.schemaReady;
  }

  private async createSchema(): Promise<void> {
    const table = this.table();
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id VARCHAR(64) PRIMARY KEY,
        project_name VARCHAR(255),
        tender_no VARCHAR(120),
        deadline TIMESTAMPTZ,
        original_filename VARCHAR(255),
        original_object_key TEXT NOT NULL,
        parsed_object_key TEXT,
        source_file_sha256 VARCHAR(64),
        file_size BIGINT,
        parse_status VARCHAR(32) NOT NULL,
        error_code VARCHAR(64),
        error_message TEXT,
        tender_spec_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        workflow_run_id VARCHAR(128),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await this.pool.query(
      `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS error_code VARCHAR(64)`,
    );
    await this.pool.query(
      `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS run_progress_json JSONB`,
    );
    await this.pool.query(
      `COMMENT ON COLUMN ${table}.parse_status IS '${PARSE_STATUS_COMMENT}'`,
    );
    await this.pool.query(
      `COMMENT ON COLUMN ${table}.tender_spec_json IS '招标规格与后续步骤结果。含项目元信息、条款、评分、偏离表 deviationMatrix，目录 structureMode、bidOutline、attachmentRefs、outlineNeedsLock、continueAfterOutline，步骤五 sectionsSummary，以及步骤六 attachmentAssembly。sectionsSummary 记录章节正文章数、失败数和引用的证照编号，不保存正文。attachmentAssembly.items 记录 refId、证照类型、目标章节、image_id、status（ready/missing/needs_check/failed）、objectKey 和像素尺寸；不保存图片字节。步骤七写入 activeDeliverableId、exportBatch 和 deliverables。deliverables 按应答书记录分册、允许的章节、docVersion、tabStatus、docx 路径、sectionPages 和 checkReport；不保存正文，也不把算好的页码写回 section_drafts。'`,
    );
  }

  async insertUploading(record: NewProjectRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO ${this.table()} (
         id, original_filename, original_object_key, source_file_sha256,
         file_size, parse_status, tender_spec_json
       ) VALUES ($1, $2, $3, $4, $5, 'uploading', '{}'::jsonb)`,
      [
        record.id,
        record.originalFilename,
        record.originalObjectKey,
        record.sourceFileSha256,
        record.fileSize,
      ],
    );
  }

  async deleteById(tenderId: string): Promise<void> {
    await this.pool.query(`DELETE FROM ${this.table()} WHERE id = $1`, [tenderId]);
  }

  async markParsing(tenderId: string, workflowRunId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET workflow_run_id = $2,
           parse_status = 'parsing',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1`,
      [tenderId, workflowRunId],
    );
  }

  async markProgress(tenderId: string, progress: RunProgress): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET run_progress_json = $2::jsonb,
           updated_at = now()
       WHERE id = $1
         AND parse_status != 'aborted_by_user'`,
      [tenderId, JSON.stringify(progress)],
    );
  }

  async markParsed(update: ParsedProjectUpdate): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'parsed',
           parsed_object_key = $2,
           project_name = $3,
           tender_no = $4,
           deadline = $5,
           tender_spec_json = $6::jsonb,
           workflow_run_id = $7,
           error_code = $8,
           error_message = $9,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND parse_status != 'aborted_by_user'
         AND (workflow_run_id IS NULL OR workflow_run_id = $7)`,
      [
        update.tenderId,
        update.parsedObjectKey,
        update.projectName,
        update.tenderNo,
        update.deadline,
        JSON.stringify(update.tenderSpecJson),
        update.workflowRunId,
        update.notice?.code ?? null,
        update.notice?.message ?? null,
      ],
    );
  }

  async recordNotice(tenderId: string, code: string, message: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET error_code = $2,
           error_message = $3,
           updated_at = now()
       WHERE id = $1`,
      [tenderId, code, message],
    );
  }

  async beginManualExtract(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET workflow_run_id = $2,
           parse_status = 'extracting_requirements',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND parsed_object_key IS NOT NULL
         AND parse_status NOT IN ('uploading', 'parsing', 'extracting_requirements', 'generating_deviation', 'exporting_bid')`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginChainedExtract(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'extracting_requirements',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'parsed'
         AND parsed_object_key IS NOT NULL`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markRequirementsExtracted(update: RequirementsExtractedUpdate): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'requirements_extracted',
           error_code = $2,
           error_message = $3,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
             'disqualificationRules', $4::jsonb,
             'scoringMatrix', $5::jsonb,
             'formatSpec', $6::jsonb,
             'requirements', $7::jsonb,
             'procedureNotices', $8::jsonb,
             'scheduleContacts', $9::jsonb,
             'pendingClassification', $10::jsonb,
             'step2SpecObjectKey', $11::text
           )),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $12`,
      [
        update.tenderId,
        update.errorCode,
        update.errorMessage,
        JSON.stringify(update.disqualificationRules),
        JSON.stringify(update.scoringMatrix),
        JSON.stringify(update.formatSpec),
        JSON.stringify(update.requirements),
        JSON.stringify(update.procedureNotices ?? []),
        JSON.stringify(update.scheduleContacts ?? []),
        JSON.stringify(update.pendingClassification ?? []),
        update.step2SpecObjectKey,
        update.workflowRunId,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markExtractFailed(
    tenderId: string,
    workflowRunId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'extract_failed',
           error_code = $3,
           error_message = $4,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'extracting_requirements'`,
      [tenderId, workflowRunId, errorCode, errorMessage],
    );
  }

  async beginChainedDeviation(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'generating_deviation',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'requirements_extracted'`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginManualDeviation(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET workflow_run_id = $2,
           parse_status = 'generating_deviation',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND tender_spec_json ? 'requirements'
         AND parse_status NOT IN ('uploading', 'parsing', 'extracting_requirements', 'generating_deviation', 'exporting_bid')`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markDeviationAwaiting(update: DeviationDraftUpdate): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'awaiting_deviation_review',
           error_code = $2,
           error_message = $3,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'deviationMatrix', $4::jsonb,
             'step3DraftObjectKey', $5::text,
             'continueAfterDeviation', $7::boolean
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $6
         AND parse_status = 'generating_deviation'`,
      [
        update.tenderId,
        update.errorCode,
        update.errorMessage,
        JSON.stringify(update.deviationMatrix),
        update.step3DraftObjectKey,
        update.workflowRunId,
        update.continueAfterDeviation !== false,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveAwaitingDeviation(
    tenderId: string,
    workflowRunId: string,
    matrix: DeviationMatrix,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'deviationMatrix', $3::jsonb
           ),
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'awaiting_deviation_review'`,
      [tenderId, workflowRunId, JSON.stringify(matrix)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async confirmDeviation(update: DeviationDecisionUpdate): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'deviation_confirmed',
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'deviationMatrix', $2::jsonb,
             'deviationConfirmedBy', $3::text,
             'deviationConfirmedAt', to_jsonb(now())
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $4
         AND parse_status = 'awaiting_deviation_review'`,
      [
        update.tenderId,
        JSON.stringify(update.deviationMatrix),
        update.reviewerId,
        update.workflowRunId,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async abortDeviation(tenderId: string, workflowRunId: string, message: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'aborted_by_user',
           error_code = NULL,
           error_message = $3,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'awaiting_deviation_review'`,
      [tenderId, workflowRunId, message],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginChainedOutline(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'planning_bid_structure',
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object('continueAfterOutline', true),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'deviation_confirmed'`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginManualOutline(tenderId: string, workflowRunId: string, continueAfterOutline: boolean): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET workflow_run_id = $2,
           parse_status = 'planning_bid_structure',
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object('continueAfterOutline', $3::boolean),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND tender_spec_json ? 'deviationMatrix'
         AND parse_status NOT IN (
           'uploading', 'parsing', 'extracting_requirements', 'generating_deviation',
           'planning_bid_structure', 'generating_sections', 'assembling_attachments', 'exporting_bid',
           'awaiting_deviation_review'
         )`,
      [tenderId, workflowRunId, continueAfterOutline],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markOutlineAwaiting(update: {
    tenderId: string;
    workflowRunId: string;
    structureMode: NonNullable<TenderSpecJson['structureMode']>;
    bidOutline: OutlineNode[];
    attachmentRefs: OutlineAttachmentRef[];
    step4DraftObjectKey: string;
    outlineNeedsLock: boolean;
    errorCode: string | null;
    errorMessage: string | null;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'awaiting_outline_review',
           error_code = $2,
           error_message = $3,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'structureMode', $4::text,
             'bidOutline', $5::jsonb,
             'attachmentRefs', $6::jsonb,
             'step4DraftObjectKey', $7::text,
             'outlineNeedsLock', $8::boolean
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $9
         AND parse_status = 'planning_bid_structure'`,
      [
        update.tenderId,
        update.errorCode,
        update.errorMessage,
        update.structureMode,
        JSON.stringify(update.bidOutline),
        JSON.stringify(update.attachmentRefs),
        update.step4DraftObjectKey,
        update.outlineNeedsLock,
        update.workflowRunId,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveAwaitingOutline(
    tenderId: string,
    workflowRunId: string,
    outline: OutlineNode[],
    attachments: OutlineAttachmentRef[],
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
           SET tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'bidOutline', $3::jsonb,
             'attachmentRefs', $4::jsonb,
             'outlineNeedsLock', false
           ),
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'awaiting_outline_review'`,
      [tenderId, workflowRunId, JSON.stringify(outline), JSON.stringify(attachments)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async confirmOutline(update: {
    tenderId: string;
    workflowRunId: string;
    bidOutline: OutlineNode[];
    reviewerId: string;
    deliverables?: BidDeliverable[];
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'outline_confirmed',
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'bidOutline', $2::jsonb,
             'outlineConfirmedBy', $3::text,
             'outlineConfirmedAt', to_jsonb(now())
           ) || CASE WHEN $5::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('deliverables', $5::jsonb) END,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $4
         AND parse_status = 'awaiting_outline_review'`,
      [
        update.tenderId,
        JSON.stringify(update.bidOutline),
        update.reviewerId,
        update.workflowRunId,
        update.deliverables ? JSON.stringify(update.deliverables) : null,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async abortOutline(tenderId: string, workflowRunId: string, message: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'aborted_by_user',
           error_code = NULL,
           error_message = $3,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'awaiting_outline_review'`,
      [tenderId, workflowRunId, message],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginChainedAssemble(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'assembling_attachments',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'sections_drafted'`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginManualAssemble(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET workflow_run_id = $2,
           parse_status = 'assembling_attachments',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND tender_spec_json ? 'bidOutline'
         AND parse_status NOT IN (
           'uploading', 'parsing', 'extracting_requirements', 'generating_deviation',
           'planning_bid_structure', 'generating_sections', 'assembling_attachments', 'exporting_bid',
           'awaiting_deviation_review', 'awaiting_outline_review'
         )`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markAttachmentsReady(update: {
    tenderId: string;
    workflowRunId: string;
    attachmentAssembly: AttachmentAssemblySummary;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'attachments_ready',
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'attachmentAssembly', $3::jsonb
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'assembling_attachments'`,
      [update.tenderId, update.workflowRunId, JSON.stringify(update.attachmentAssembly)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveAttachmentAssembly(update: {
    tenderId: string;
    workflowRunId: string;
    attachmentAssembly: AttachmentAssemblySummary;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = CASE
             WHEN parse_status = 'attachments_failed' THEN 'attachments_ready'
             ELSE parse_status
           END,
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'attachmentAssembly', $3::jsonb
           ),
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status IN ('attachments_ready', 'attachments_failed')`,
      [update.tenderId, update.workflowRunId, JSON.stringify(update.attachmentAssembly)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markAttachmentsFailed(
    tenderId: string,
    workflowRunId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'attachments_failed',
           error_code = $3,
           error_message = $4,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'assembling_attachments'`,
      [tenderId, workflowRunId, errorCode, errorMessage],
    );
  }

  async beginChainedExport(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'exporting_bid',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'attachments_ready'`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginManualExport(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET workflow_run_id = $2,
           parse_status = 'exporting_bid',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND tender_spec_json ? 'bidOutline'
         AND parse_status IN ('sections_drafted', 'attachments_ready', 'attachments_failed', 'completed', 'export_failed')`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markExportCompleted(update: {
    tenderId: string;
    workflowRunId: string;
    activeDeliverableId: string | null;
    exportBatch: ExportBatch;
    deliverables: BidDeliverable[];
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'completed',
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'activeDeliverableId', $3::text,
             'exportBatch', $4::jsonb,
             'deliverables', $5::jsonb
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'exporting_bid'`,
      [
        update.tenderId,
        update.workflowRunId,
        update.activeDeliverableId,
        JSON.stringify(update.exportBatch),
        JSON.stringify(update.deliverables),
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async replaceDeliverables(tenderId: string, deliverables: BidDeliverable[]): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'deliverables', $2::jsonb
           ),
           updated_at = now()
       WHERE id = $1`,
      [tenderId, JSON.stringify(deliverables)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveUploadedTemplates(tenderId: string, templates: UploadedTemplateRecord[]): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'uploadedTemplates', $2::jsonb
           ),
           updated_at = now()
       WHERE id = $1`,
      [tenderId, JSON.stringify(templates)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveLastValidation(tenderId: string, report: DocxValidationReport): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'lastValidation', $2::jsonb
           ),
           updated_at = now()
       WHERE id = $1`,
      [tenderId, JSON.stringify(report)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** 人工修正、勾选、删补招标基础信息与要求/评分/表格清单。 */
  async updateTenderSpec(
    tenderId: string,
    update: {
      projectMeta: TenderSpecJson['projectMeta'];
      disqualificationRules: DisqualificationRule[];
      scoringMatrix: ScoringMatrix;
      requirements: RequirementItem[];
      formatSpec: TenderSpecJson['formatSpec'];
    },
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET project_name = $2,
           tender_no = $3,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'projectMeta', $4::jsonb,
             'disqualificationRules', $5::jsonb,
             'scoringMatrix', $6::jsonb,
             'requirements', $7::jsonb,
             'formatSpec', $8::jsonb
           ),
           updated_at = now()
       WHERE id = $1`,
      [
        tenderId,
        update.projectMeta.projectName,
        update.projectMeta.tenderNo,
        JSON.stringify(update.projectMeta),
        JSON.stringify(update.disqualificationRules),
        JSON.stringify(update.scoringMatrix),
        JSON.stringify(update.requirements),
        JSON.stringify(update.formatSpec),
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** 有分册因未绑定模板被跳过时，写回已导出的指针，并把项目退回导出前可再次发起的状态。 */
  async holdBatchExport(update: {
    tenderId: string;
    workflowRunId: string;
    deliverables: BidDeliverable[];
    exportHold: ExportHold;
    errorMessage: string;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = $3,
           error_code = 'TEMPLATE_NOT_READY',
           error_message = $4,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'deliverables', $5::jsonb,
             'exportHold', $6::jsonb
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'exporting_bid'`,
      [
        update.tenderId,
        update.workflowRunId,
        update.exportHold.resumeStatus,
        update.errorMessage,
        JSON.stringify(update.deliverables),
        JSON.stringify(update.exportHold),
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveDeliverables(update: {
    tenderId: string;
    activeDeliverableId: string | null;
    deliverables: BidDeliverable[];
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'activeDeliverableId', $2::text,
             'deliverables', $3::jsonb
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND parse_status = 'completed'`,
      [update.tenderId, update.activeDeliverableId, JSON.stringify(update.deliverables)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markExportFailed(tenderId: string, workflowRunId: string, errorCode: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'export_failed',
           error_code = $3,
           error_message = $4,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'exporting_bid'`,
      [tenderId, workflowRunId, errorCode, errorMessage],
    );
  }

  async listLatestDrafts(projectId: string): Promise<Array<{ sectionId: string; nodeId: string; title: string; markdown: string; version: number }>> {
    await this.ensureSectionTables();
    const result = await this.pool.query(
      `SELECT s.id AS section_id, s.node_id, s.title, d.markdown, d.version
       FROM ${this.sectionTable()} s
       JOIN ${this.draftTable()} d ON d.id = s.current_draft_id
       WHERE s.project_id = $1
         AND s.status = 'drafted'
       ORDER BY s.sort_order`,
      [projectId],
    );
    return result.rows.map((row) => ({
      sectionId: String(row.section_id),
      nodeId: String(row.node_id),
      title: String(row.title ?? ''),
      markdown: String(row.markdown ?? ''),
      version: Number(row.version ?? 0),
    }));
  }

  async markOutlineFailed(
    tenderId: string,
    workflowRunId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'outline_failed',
           error_code = $3,
           error_message = $4,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'planning_bid_structure'`,
      [tenderId, workflowRunId, errorCode, errorMessage],
    );
  }

  async markDeviationFailed(
    tenderId: string,
    workflowRunId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'deviation_failed',
           error_code = $3,
           error_message = $4,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'generating_deviation'`,
      [tenderId, workflowRunId, errorCode, errorMessage],
    );
  }

  async markFailed(
    tenderId: string,
    workflowRunId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'parse_failed',
           workflow_run_id = $2,
           error_code = $3,
           error_message = $4,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND parse_status IN ('uploading', 'parsing')`,
      [tenderId, workflowRunId, errorCode, errorMessage],
    );
  }

  /** 操作人手动停止正在进行的招标书解析/提取；清空 workflow_run_id 防止后台旧任务继续回写。 */
  async cancelActiveRun(tenderId: string, message: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'aborted_by_user',
           workflow_run_id = NULL,
           error_code = 'USER_ABORTED',
           error_message = $2,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND parse_status IN ('uploading', 'parsing', 'parsed', 'extracting_requirements')`,
      [tenderId, message],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async get(tenderId: string): Promise<ProjectRow | undefined> {
    await this.ensureSchema();
    const result = await this.pool.query<ProjectQueryRow>(
      `SELECT id, project_name, tender_no, deadline, original_filename,
              original_object_key, parsed_object_key, source_file_sha256,
              file_size, parse_status, error_code, error_message,
              tender_spec_json, run_progress_json, workflow_run_id,
              created_at, updated_at
       FROM ${this.table()}
       WHERE id = $1`,
      [tenderId],
    );
    const row = result.rows[0];
    if (!row) {
      return undefined;
    }
    return {
      id: row.id,
      projectName: row.project_name,
      tenderNo: row.tender_no,
      deadline:
        row.deadline instanceof Date
          ? row.deadline.toISOString()
          : row.deadline
            ? String(row.deadline)
            : null,
      originalFilename: row.original_filename,
      originalObjectKey: row.original_object_key,
      parsedObjectKey: row.parsed_object_key,
      sourceFileSha256: row.source_file_sha256,
      fileSize: row.file_size === null ? null : Number(row.file_size),
      parseStatus: asStatus(row.parse_status),
      errorCode: row.error_code,
      errorMessage: row.error_message,
      tenderSpecJson: asSpec(row.tender_spec_json),
      runProgress: asProgress(row.run_progress_json),
      workflowRunId: row.workflow_run_id,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    };
  }

  async latestUpdated(): Promise<
    | { id: string; originalFilename: string; parseStatus: ParseStatus; updatedAt: string }
    | undefined
  > {
    await this.ensureSchema();
    const result = await this.pool.query<{
      id: string;
      original_filename: string;
      parse_status: string;
      updated_at: Date | string;
    }>(
      `SELECT id, original_filename, parse_status, updated_at
       FROM ${this.table()}
       ORDER BY updated_at DESC
       LIMIT 1`,
    );
    const row = result.rows[0];
    if (!row) {
      return undefined;
    }
    return {
      id: row.id,
      originalFilename: row.original_filename,
      parseStatus: asStatus(row.parse_status),
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
  }

  async beginChainedSections(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'generating_sections',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status IN ('outline_confirmed', 'templates_ready')`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveContentSlots(tenderId: string, deliverableId: string, slots: NonNullable<BidDeliverable['contentSlots']>): Promise<boolean> {
    const project = await this.get(tenderId);
    if (!project) {
      return false;
    }
    const deliverables = (project.tenderSpecJson.deliverables ?? []).map((item) => (
      item.deliverableId === deliverableId ? { ...item, contentSlots: slots } : item
    ));
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET tender_spec_json = jsonb_set(COALESCE(tender_spec_json, '{}'::jsonb), '{deliverables}', $2::jsonb, true),
           updated_at = now()
       WHERE id = $1`,
      [tenderId, JSON.stringify(deliverables)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markTemplatePhase(update: {
    tenderId: string;
    workflowRunId: string;
    status: 'awaiting_template_review' | 'templates_ready';
    deliverables: BidDeliverable[];
    pendingSegments: FormatSegment[];
  }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = $3,
           error_code = NULL,
           error_message = NULL,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'deliverables', $4::jsonb,
             'pendingSegments', $5::jsonb
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status IN ('outline_confirmed', 'awaiting_template_review', 'templates_ready')`,
      [
        update.tenderId,
        update.workflowRunId,
        update.status,
        JSON.stringify(update.deliverables),
        JSON.stringify(update.pendingSegments),
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async beginManualSections(tenderId: string, workflowRunId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET workflow_run_id = $2,
           parse_status = 'generating_sections',
           error_code = NULL,
           error_message = NULL,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND tender_spec_json ? 'bidOutline'
         AND parse_status NOT IN (
           'uploading', 'parsing', 'extracting_requirements', 'generating_deviation',
           'planning_bid_structure', 'generating_sections', 'assembling_attachments', 'exporting_bid',
           'awaiting_deviation_review', 'awaiting_outline_review'
         )`,
      [tenderId, workflowRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async syncProjectSections(
    projectId: string,
    workflowRunId: string,
    sections: FlatSection[],
    targetSectionIds: string[] | null,
  ): Promise<void> {
    await this.ensureSectionTables();
    const selected = targetSectionIds === null ? null : targetSectionIds;
    for (const section of sections) {
      const regenerate = section.isLeaf && (selected === null || selected.includes(section.id));
      await this.pool.query(
        `INSERT INTO ${this.sectionTable()} (
           id, project_id, parent_id, node_id, volume_name, section_number, title,
           sort_order, is_leaf, status, workflow_run_id, required_tables, error_message, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11::jsonb, NULL, now())
         ON CONFLICT (id) DO UPDATE SET
           parent_id = EXCLUDED.parent_id,
           node_id = EXCLUDED.node_id,
           volume_name = EXCLUDED.volume_name,
           section_number = EXCLUDED.section_number,
           title = EXCLUDED.title,
           sort_order = EXCLUDED.sort_order,
           is_leaf = EXCLUDED.is_leaf,
           required_tables = EXCLUDED.required_tables,
           workflow_run_id = EXCLUDED.workflow_run_id,
           status = CASE WHEN $12::boolean THEN 'pending' ELSE ${this.sectionTable()}.status END,
           error_message = CASE WHEN $12::boolean THEN NULL ELSE ${this.sectionTable()}.error_message END,
           updated_at = now()`,
        [
          section.id,
          projectId,
          section.parentId,
          section.nodeId,
          section.volumeName,
          section.sectionNumber,
          section.title,
          section.sortOrder,
          section.isLeaf,
          workflowRunId,
          JSON.stringify(section.requiredTables),
          regenerate,
        ],
      );
    }
  }

  async listProjectSections(projectId: string): Promise<ProjectSectionRow[]> {
    await this.ensureSectionTables();
    const result = await this.pool.query(
      `SELECT id, project_id, parent_id, node_id, volume_name, section_number, title,
              sort_order, is_leaf, status, current_draft_id, latest_version, word_count,
              error_message, workflow_run_id, required_tables
       FROM ${this.sectionTable()}
       WHERE project_id = $1
       ORDER BY sort_order`,
      [projectId],
    );
    return result.rows.map((row) => this.asSectionRow(row));
  }

  async markSectionGenerating(sectionId: string, projectId: string, workflowRunId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.sectionTable()}
       SET status = 'generating', workflow_run_id = $3, error_message = NULL, updated_at = now()
       WHERE id = $1 AND project_id = $2`,
      [sectionId, projectId, workflowRunId],
    );
  }

  async saveSectionDraft(update: {
    draftId: string;
    projectId: string;
    sectionId: string;
    sourceType: 'ai_step5_auto' | 'ai_step5_rerun';
    markdown: string;
    meta: SectionDraftMeta;
    workflowRunId: string;
    wordCount: number;
  }): Promise<{ draftId: string; version: number } | null> {
    const current = await this.pool.query<{ latest_version: number | null }>(
      `SELECT latest_version FROM ${this.sectionTable()} WHERE id = $1 AND project_id = $2`,
      [update.sectionId, update.projectId],
    );
    const row = current.rows[0];
    if (!row) {
      return null;
    }
    const version = (row.latest_version ?? 0) + 1;
    await this.pool.query(
      `INSERT INTO ${this.draftTable()} (
         id, project_id, section_id, version, source_type, markdown, meta_json, workflow_run_id, word_count
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        update.draftId,
        update.projectId,
        update.sectionId,
        version,
        update.sourceType,
        update.markdown,
        JSON.stringify(update.meta),
        update.workflowRunId,
        update.wordCount,
      ],
    );
    await this.pool.query(
      `UPDATE ${this.sectionTable()}
       SET status = 'drafted',
           current_draft_id = $3,
           latest_version = $4,
           word_count = $5,
           workflow_run_id = $6,
           error_message = NULL,
           updated_at = now()
       WHERE id = $1 AND project_id = $2`,
      [update.sectionId, update.projectId, update.draftId, version, update.wordCount, update.workflowRunId],
    );
    return { draftId: update.draftId, version };
  }

  async markSectionFailed(sectionId: string, projectId: string, workflowRunId: string, message: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.sectionTable()}
       SET status = 'failed', error_message = $4, workflow_run_id = $3, updated_at = now()
       WHERE id = $1 AND project_id = $2`,
      [sectionId, projectId, workflowRunId, message],
    );
  }

  async markSectionsDrafted(update: {
    tenderId: string;
    workflowRunId: string;
    summary: SectionsSummary;
    objectKey: string | null;
    errorMessage: string | null;
  }): Promise<boolean> {
    const summary = {
      ...update.summary,
      objectKey: update.objectKey,
    };
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'sections_drafted',
           error_code = NULL,
           error_message = $4,
           tender_spec_json = COALESCE(tender_spec_json, '{}'::jsonb) || jsonb_build_object(
             'sectionsSummary', $3::jsonb
           ),
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'generating_sections'`,
      [update.tenderId, update.workflowRunId, JSON.stringify(summary), update.errorMessage],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markSectionsFailed(tenderId: string, workflowRunId: string, message: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table()}
       SET parse_status = 'sections_failed',
           error_code = 'SECTIONS_FAILED',
           error_message = $3,
           run_progress_json = NULL,
           updated_at = now()
       WHERE id = $1
         AND workflow_run_id = $2
         AND parse_status = 'generating_sections'`,
      [tenderId, workflowRunId, message],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private sectionTable(): string {
    return `${this.schema}.project_sections`;
  }

  private draftTable(): string {
    return `${this.schema}.section_drafts`;
  }

  private async alignDraftColumns(drafts: string): Promise<void> {
    const schema = this.schema.replace(/[^a-zA-Z0-9_]/g, '');
    await this.pool.query(
      `DO $$
       BEGIN
         IF EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = '${schema}' AND table_name = 'section_drafts' AND column_name = 'markdown_content'
         ) AND NOT EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = '${schema}' AND table_name = 'section_drafts' AND column_name = 'markdown'
         ) THEN
           ALTER TABLE ${drafts} RENAME COLUMN markdown_content TO markdown;
         END IF;
       END $$`,
    );
    await this.pool.query(`ALTER TABLE ${drafts} ADD COLUMN IF NOT EXISTS markdown TEXT`);
    await this.pool.query(`ALTER TABLE ${drafts} ADD COLUMN IF NOT EXISTS word_count INT NOT NULL DEFAULT 0`);
  }

  private async ensureSectionTables(): Promise<void> {
    await this.ensureSchema();
    const sections = this.sectionTable();
    const drafts = this.draftTable();
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${sections} (
        id VARCHAR(160) PRIMARY KEY,
        project_id VARCHAR(64) NOT NULL,
        parent_id VARCHAR(160),
        node_id VARCHAR(120) NOT NULL,
        volume_name TEXT,
        section_number TEXT,
        title TEXT NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        is_leaf BOOLEAN NOT NULL DEFAULT false,
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        current_draft_id VARCHAR(160),
        latest_version INT,
        word_count INT,
        error_message TEXT,
        workflow_run_id VARCHAR(128),
        required_tables JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${drafts} (
        id VARCHAR(160) PRIMARY KEY,
        project_id VARCHAR(64) NOT NULL,
        section_id VARCHAR(160) NOT NULL,
        version INT NOT NULL,
        source_type VARCHAR(32) NOT NULL,
        markdown TEXT NOT NULL,
        meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        workflow_run_id VARCHAR(128),
        word_count INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await this.alignDraftColumns(drafts);
    await this.pool.query(
      `COMMENT ON TABLE ${sections} IS '步骤五章节主记录。id 为项目编号加章节节点。status 取 pending、generating、drafted、failed。'`,
    );
    await this.pool.query(
      `COMMENT ON TABLE ${drafts} IS '步骤五章节正文版本。每次生成追加一行。markdown 保留 {{PAGE_REF:章节编号}} 模板。步骤七只在导出的 docx 里回填页码，不把算好的页码写回本表。'`,
    );
    await this.pool.query(
      `COMMENT ON COLUMN ${sections}.required_tables IS '本章招标文件点名要填的表，只存表题、列名和行来源，不存填好的单元格。'`,
    );
    await this.pool.query(
      `COMMENT ON COLUMN ${drafts}.markdown IS '章节正文模板。页码位置保持 {{PAGE_REF:章节编号}}，导出时另算，不在这里写成静态页码。'`,
    );
    await this.pool.query(
      `COMMENT ON COLUMN ${drafts}.meta_json IS '正文元数据：覆盖的需求编号、评分编号、证照锚点、缺项提示和页码占位符。页码占位符只作记录，不是已经确定的页码。'`,
    );
  }

  private asSectionRow(row: QueryResultRow): ProjectSectionRow {
    const status = row.status === 'generating' || row.status === 'drafted' || row.status === 'failed' ? row.status : 'pending';
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      parentId: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
      nodeId: String(row.node_id),
      volumeName: row.volume_name === null || row.volume_name === undefined ? null : String(row.volume_name),
      sectionNumber: row.section_number === null || row.section_number === undefined ? '' : String(row.section_number),
      title: String(row.title),
      sortOrder: typeof row.sort_order === 'number' ? row.sort_order : Number(row.sort_order ?? 0),
      isLeaf: row.is_leaf === true,
      status,
      currentDraftId: row.current_draft_id === null || row.current_draft_id === undefined ? null : String(row.current_draft_id),
      latestVersion: row.latest_version === null || row.latest_version === undefined ? null : Number(row.latest_version),
      wordCount: row.word_count === null || row.word_count === undefined ? null : Number(row.word_count),
      errorMessage: row.error_message === null || row.error_message === undefined ? null : String(row.error_message),
      workflowRunId: row.workflow_run_id === null || row.workflow_run_id === undefined ? null : String(row.workflow_run_id),
      requiredTables: asRequiredTables(row.required_tables),
    };
  }
}

export function createProjectStore(env: TenderEnv): { pool: Pool; projects: ProjectStore } {
  const pool = new Pool({
    host: env.db.host,
    port: env.db.port,
    database: env.db.name,
    user: env.db.user,
    password: env.db.password,
    max: 5,
  });
  return { pool, projects: new ProjectStore(pool, env.db.schema) };
}
