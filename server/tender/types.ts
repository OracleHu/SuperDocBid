/**
 * 文件：types.ts
 * 职责：新招标书上传与 Step 1 的共享类型。
 * 物理表是 bid.projects；工作流只传递对象键和 TenderSummary，不把全文放进数据库。
 */

export interface TenderSectionIndexItem {
  sectionId: string;
  title: string;
  level: number;
  startLine?: number;
  endLine?: number;
  hasTables?: boolean;
}

export interface TenderSummary {
  projectName?: string;
  tenderNo?: string;
  bidDeadline?: string;
  volumeHints: string[];
  disqualificationClauses: string[];
  sections: TenderSectionIndexItem[];
}

export interface ParseTenderInput {
  tenderId: string;
  workflowRunId: string;
  objectKey: string;
  forceReparse?: boolean;
  stopAfterParse?: boolean;
}

export interface ParseTenderOutput {
  tenderId: string;
  workflowRunId: string;
  parsedObjectKey: string;
  tenderSummary: TenderSummary;
  status: 'parsed' | 'parse_failed';
  errorMessage?: string;
}

export type ParseStatus =
  | 'uploading'
  | 'parsing'
  | 'parsed'
  | 'parse_failed'
  | 'extracting_requirements'
  | 'requirements_extracted'
  | 'extract_failed'
  | 'generating_deviation'
  | 'awaiting_deviation_review'
  | 'deviation_confirmed'
  | 'deviation_failed'
  | 'aborted_by_user'
  | 'planning_bid_structure'
  | 'awaiting_outline_review'
  | 'outline_confirmed'
  | 'awaiting_template_review'
  | 'templates_ready'
  | 'outline_failed'
  | 'generating_sections'
  | 'sections_drafted'
  | 'sections_failed'
  | 'assembling_attachments'
  | 'attachments_ready'
  | 'attachments_failed'
  | 'exporting_bid'
  | 'completed'
  | 'export_failed';

export type MatchStatus = 'matched' | 'partial' | 'deviation' | 'unverified' | 'not_retrieved';

export interface SourceAnchor {
  sectionId: string;
  sectionTitle: string;
  sourceQuote: string;
}

export interface RagflowRef {
  datasetId: string;
  datasetName: string;
  chunkId: string;
  score: number;
  quote: string;
}

export interface DisqualificationRule extends SourceAnchor {
  ruleId: string;
  summary: string;
  severity: 'blocking' | 'high' | 'medium';
  matchStatus: MatchStatus;
  ragflowRefs: RagflowRef[];
  /** 是否纳入核对（默认 true；人工取消勾选时设为 false）。 */
  enabled?: boolean;
}

export interface ScoringItem extends SourceAnchor {
  itemId: string;
  item: string;
  dimension: 'commercial' | 'technical' | 'price' | 'other';
  maxScore: number | null;
  criteria: string;
  matchStatus: MatchStatus;
  ragflowRefs: RagflowRef[];
  /** 是否纳入核对（默认 true；人工取消勾选时设为 false）。 */
  enabled?: boolean;
}

export interface ScoringMatrix {
  items: ScoringItem[];
}

export type RequiredTableType =
  | 'deviation_tech'
  | 'deviation_commercial'
  | 'scoring_index'
  | 'qualification_list'
  | 'personnel_list'
  | 'equipment_list'
  | 'other';

export type RowSourceStrategy = 'from_deviation_matrix' | 'from_scoring_matrix' | 'from_ragflow_retrieval';

export interface RequiredTable {
  tableId: string;
  tableTitle: string;
  tableType: RequiredTableType;
  sourceEvidence: string;
  isMandatory: boolean;
  targetScopeHint: string;
  columns: string[];
  rowSourceStrategy: RowSourceStrategy;
  confirmed?: boolean;
  /** 是否纳入核对（默认 true；人工取消勾选时设为 false）。 */
  enabled?: boolean;
}

export interface FormatSpec {
  copies: string | null;
  binding: string | null;
  seal: string | null;
  medium: string | null;
  notes: string[];
  anchors: SourceAnchor[];
  requiredTables?: RequiredTable[];
}

export type ContentRole =
  | 'bid_response'
  | 'disqualification'
  | 'scoring'
  | 'submission_format'
  | 'bid_procedure'
  | 'schedule_contact'
  | 'background'
  | 'boilerplate'
  | 'fragment'
  | 'uncertain';

export interface ClassifiedNote extends SourceAnchor {
  summary: string;
  contentRole: ContentRole;
}

export interface RequirementItem extends SourceAnchor {
  requirementId: string;
  summary: string;
  category: 'technical' | 'commercial' | 'service' | 'personnel';
  matchStatus: MatchStatus;
  ragflowRefs: RagflowRef[];
  /** 是否纳入核对（默认 true；人工取消勾选时设为 false）。 */
  enabled?: boolean;
}

export const EMPTY_FORMAT_SPEC: FormatSpec = {
  copies: null,
  binding: null,
  seal: null,
  medium: null,
  notes: [],
  anchors: [],
};

export const EMPTY_SCORING_MATRIX: ScoringMatrix = { items: [] };

export type ComplianceStatus =
  | 'compliant'
  | 'positive_deviation'
  | 'negative_deviation'
  | 'pending_decision';

export type DeviationKind = 'positive' | 'none' | 'negative' | 'clarification';

export interface DeviationItem {
  itemId: string;
  source: 'disqualification' | 'scoring' | 'requirement';
  clauseRef: string;
  requirementSummary: string;
  companyCapabilitySummary: string;
  matchStatus: MatchStatus;
  complianceStatus: ComplianceStatus;
  deviationType: DeviationKind;
  riskLevel: 'low' | 'medium' | 'high' | 'blocking';
  suggestedResponse: string;
  evidenceQuote: string;
  confirmStatus: 'unconfirmed' | 'confirmed';
  finalResponseStrategy?: string;
  confirmedBy?: string;
  confirmedAt?: string;
}

export interface DeviationMatrix {
  items: DeviationItem[];
  summary: {
    total: number;
    negativeCount: number;
    pendingCount: number;
    pendingIds: string[];
  };
}

export interface TenderSpecJson {
  projectMeta: {
    projectName: string | null;
    tenderNo: string | null;
    bidDeadline: string | null;
    volumeHints: string[];
  };
  disqualificationClauses: string[];
  sections: TenderSectionIndexItem[];
  disqualificationRules: DisqualificationRule[];
  formatSpec: FormatSpec;
  scoringMatrix: ScoringMatrix;
  requirements: RequirementItem[];
  /** 报名、注册、购标、缴费、CA、下载文件。不进入偏离表和目录正文。 */
  procedureNotices?: ClassifiedNote[];
  /** 时间节点、联系人、地址、开标地点。不进入偏离表和目录正文。 */
  scheduleContacts?: ClassifiedNote[];
  /** 用途无法判断的句子。不自动生成需求。 */
  pendingClassification?: ClassifiedNote[];
  needsManualReview?: boolean;
  step2SpecObjectKey?: string;
  step3DraftObjectKey?: string;
  deviationMatrix?: DeviationMatrix;
  deviationConfirmedBy?: string;
  deviationConfirmedAt?: string;
  structureMode?: 'strict_from_tender' | 'ai_planned' | 'hybrid';
  bidOutline?: OutlineNode[];
  attachmentRefs?: OutlineAttachmentRef[];
  step4DraftObjectKey?: string;
  outlineConfirmedBy?: string;
  outlineConfirmedAt?: string;
  outlineNeedsLock?: boolean;
  continueAfterDeviation?: boolean;
  /** 目录锁定后是否继续步骤五、步骤六。只执行步骤四时为 false。 */
  continueAfterOutline?: boolean;
  /** 步骤六证照组装结果。图片本体在对象存储，这里只保留路径、尺寸和核验状态。 */
  attachmentAssembly?: AttachmentAssemblySummary;
  /** 步骤五正文汇总。图片编号供步骤六归并，不保存正文。 */
  sectionsSummary?: SectionsSummary & {
    usedAttachmentRefIds?: string[];
  };
  /** 步骤七当前打开的应答书。 */
  activeDeliverableId?: string;
  /** 步骤七最近一次整批导出。正文不在这里，只保留清单和压缩包路径。 */
  exportBatch?: ExportBatch;
  /** 步骤七各份应答书。页码和检查结果按份存放，不写回章节草稿。 */
  deliverables?: BidDeliverable[];
  /** 有分册因未绑定模板被跳过时，项目不标完成，并记下已导出与跳过的名单。 */
  exportHold?: ExportHold;
  /** 步骤四后半尚未归属的格式切片。已忽略的也留在这里，避免重跑时丢失人工结论。 */
  pendingSegments?: FormatSegment[];
  /** 操作人直接上传的应答模板文件（不自动生成模板）。 */
  uploadedTemplates?: UploadedTemplateRecord[];
  /** 最近一次基于实时文档的三维校验报告（文字、评分点、表格项）。 */
  lastValidation?: DocxValidationReport;
}

export interface UploadedTemplateRecord {
  templateId: string;
  name: string;
  filename: string;
  objectKey: string;
  size: number;
  uploadedAt: string;
  updatedAt: string;
}

export type ValidationStatus = 'pass' | 'warning' | 'error';

export interface TextValidationItem {
  id: string;
  kind: 'placeholder' | 'project_meta' | 'consistency' | 'disqualification' | 'requirement';
  title: string;
  status: ValidationStatus;
  detail: string;
  locateHint?: string;
  sourceQuote?: string;
}

export interface ScoringValidationItem {
  itemId: string;
  item: string;
  dimension: ScoringItem['dimension'];
  maxScore: number | null;
  criteria: string;
  status: ValidationStatus;
  inScoringTable: boolean;
  scoringTablePageOk: boolean;
  matchedSnippet?: string;
  detail: string;
  locateHint?: string;
}

export interface TablePageCheckDetail {
  rowIndex: number;
  rowLabel: string;
  claimedText: string;
  claimedPages: number[];
  actualPages: number[];
  status: ValidationStatus;
  reason: string;
  locateHint?: string;
}

export interface PageCheckSummary {
  enabled: boolean;
  available: boolean;
  totalPdfPages: number;
  pageOffset: number;
  checkedRows: number;
  matchedRows: number;
  mismatchRows: number;
  driftRows?: number;
  outOfRangeRows: number;
  missingRows: number;
  notice?: string;
}

export interface TableValidationItem {
  id: string;
  tableTitle: string;
  tableType: RequiredTableType | 'detected';
  isMandatory: boolean;
  found: boolean;
  status: ValidationStatus;
  matchedTableTitle?: string;
  rowCount: number;
  columnCount: number;
  missingColumns: string[];
  emptyCellCount: number;
  placeholderCount: number;
  detail: string;
  locateHint?: string;
  pageChecks?: TablePageCheckDetail[];
}

export interface DocxValidationReport {
  checkedAt: string;
  filename: string;
  usedAi: boolean;
  pageCheck?: PageCheckSummary;
  summary: {
    passed: boolean;
    errorCount: number;
    warningCount: number;
    passCount: number;
    paragraphCount: number;
    tableCount: number;
    scoringCovered: number;
    scoringTotal: number;
    requiredTableMatched: number;
    requiredTableTotal: number;
  };
  textChecks: TextValidationItem[];
  scoringChecks: ScoringValidationItem[];
  tableChecks: TableValidationItem[];
}

export type AttachmentStatus = 'ready' | 'missing' | 'needs_check' | 'failed';

export interface AssembledAttachmentItem {
  refId: string;
  docType: string;
  title: string;
  targetSectionIds: string[];
  isMandatory: boolean;
  sourceImageId: string | null;
  sourceDatasetId: string | null;
  status: AttachmentStatus;
  objectKey: string | null;
  mimeType: string | null;
  widthPx: number | null;
  heightPx: number | null;
  fileSizeBytes: number | null;
  caption: string;
  warnings: string[];
  updatedAt: string;
}

export type ExportMode = 'batch_export' | 'single_doc_refresh' | 'single_doc_check_only';

export type DeliverableTabStatus =
  | 'draft'
  | 'rendering'
  | 'ready'
  | 'refreshing'
  | 'needs_check'
  | 'awaiting_custom_template'
  | 'passed'
  | 'warning'
  | 'failed';

export type TemplateSourceType =
  | 'tender_extracted'
  | 'system_preset'
  | 'custom_uploaded'
  | 'custom_configured';

export type FormatPolicy = 'tender_or_preset' | 'custom_required';

export type TemplateFillType = '填空' | '整段' | '二选一' | '单元格' | '加行';

export type TemplateFailureCode =
  | 'TEMPLATE_UNREADABLE'
  | 'REQUIRED_SLOT_MISSING'
  | 'DELIVERABLE_CROSS_CONTAMINATION'
  | 'DOC_VERSION_CONFLICT';

export interface TenderFormatFacts {
  hasSubmissionSpec: boolean;
  hasRequiredTables: boolean;
  hasValidFormatDocx: boolean;
}

export interface FixedTableSpec {
  tableId: string;
  title: string;
  columns: string[];
}

export interface TemplateSlotBinding {
  slotKey: string;
  targetType: 'bookmark' | 'placeholder' | 'table_cell' | 'table_rows' | 'choice_group';
  targetLocator: string;
  fillType: TemplateFillType;
  required: boolean;
  readOnly?: boolean;
  tailFallback?: boolean;
  mappedSectionId?: string;
  mappedTableId?: string;
  status: 'ready' | 'pending_confirmation';
  options?: [string, string];
  /** 未指定时不得默认选第一项。 */
  selectedIndex?: number;
}

export interface TemplateSpec {
  templateVersion: number;
  sourceType: TemplateSourceType;
  baseTemplateObjectKey?: string;
  bodyStartPdfPage: number;
  sectionBlockMap: Record<string, string>;
  requiredTables: FixedTableSpec[];
  slots: TemplateSlotBinding[];
  requiresFormatCompliance?: boolean;
}

export interface FormatSegment {
  id: string;
  volumeCode?: string;
  volumeTitle?: string;
  suggestedVolumeType?: string;
  /** 人工指定的分册。自动归属不写这个字段。 */
  deliverableId?: string;
  objectKey?: string;
  humanVerified?: boolean;
  ignored?: boolean;
}

export interface TemplateFailureRecord {
  code: TemplateFailureCode;
  message: string;
  occurredAt: string;
  failedTemplateSpec?: TemplateSpec;
  failedDocxObjectKey?: string;
  failedDocVersion?: number;
}

export interface ExportHold {
  exportedIds: string[];
  skippedIds: string[];
  skippedTitles: string[];
  resumeStatus: 'attachments_ready' | 'sections_drafted';
}

export type DeliverableVolumeType = 'technical' | 'commercial' | 'price' | 'other';

export interface DeliverableIsolation {
  allowedSectionIds: string[];
  forbiddenKeywords: string[];
}

export interface DeliverableCheckFinding {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface DeliverableCheckReport {
  checkedAt: string;
  triggerMode: ExportMode;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  unresolvedPlaceholders: string[];
  findings: DeliverableCheckFinding[];
}

export interface BidDeliverable {
  deliverableId: string;
  tabTitle: string;
  packageCode: string;
  volumeType: DeliverableVolumeType;
  isolationScope: DeliverableIsolation;
  bodyStartPdfPage: number;
  docVersion: number;
  tabStatus: DeliverableTabStatus;
  docxObjectKey: string | null;
  sectionPages: Record<string, number>;
  checkReport: DeliverableCheckReport | null;
  templateSpec?: TemplateSpec | null;
  previousTemplateSpec?: TemplateSpec | null;
  templateReady?: boolean;
  formatPolicy?: FormatPolicy;
  formatFacts?: TenderFormatFacts;
  tailOrderConfirmed?: boolean;
  lastFailure?: TemplateFailureRecord | null;
  lastError?: string;
  pendingSegments?: FormatSegment[];
  previousDocVersion?: number;
  previousDocxObjectKey?: string | null;
  leafSectionIds?: string[];
  attachmentBindings?: string[];
  contentSlots?: ContentSlotState[];
}

export interface ContentCandidate {
  candidateId: string;
  markdown: string;
}

export interface ContentSlotState {
  slotKey: string;
  sectionId: string;
  title: string;
  status: 'empty' | 'choosing' | 'selected';
  candidates: ContentCandidate[];
  selectedCandidateId?: string;
  selectedMarkdown?: string;
}

export interface ExportBatch {
  batchId: string;
  manifestObjectKey: string;
  bundleZipObjectKey: string | null;
  updatedAt: string;
}

export interface AttachmentAssemblySummary {
  totalCount: number;
  readyCount: number;
  missingCount: number;
  needsCheckCount: number;
  failedCount: number;
  items: AssembledAttachmentItem[];
  assembledAt: string;
}

export interface OutlineAttachmentRef {
  refType: 'business_license' | 'legal_id_card' | 'qualification_cert' | 'contract_case' | 'other';
  label: string;
  datasetId: string;
  chunkId: string;
  imageId?: string;
  needsManualCheck: boolean;
}

export interface OutlineNode {
  nodeId: string;
  volumeName?: string;
  sectionNumber: string;
  title: string;
  sourceType: 'tender_mandated' | 'scoring_driven' | 'enterprise_template' | 'user_custom';
  lockedTitle?: boolean;
  writingGuidance: string;
  mappedRequirementIds: string[];
  mappedScoringIds: string[];
  mappedDeviationIds: string[];
  attachmentRefs: OutlineAttachmentRef[];
  requiredTables?: RequiredTable[];
  constraintWarning?: string;
  children: OutlineNode[];
}

export interface FlatSection {
  id: string;
  parentId: string | null;
  nodeId: string;
  volumeName: string | null;
  sectionNumber: string;
  title: string;
  sortOrder: number;
  isLeaf: boolean;
  writingGuidance: string;
  mappedRequirementIds: string[];
  mappedScoringIds: string[];
  mappedDeviationIds: string[];
  attachmentRefs: OutlineAttachmentRef[];
  requiredTables: RequiredTable[];
}

export interface ProjectSectionRow {
  id: string;
  projectId: string;
  parentId: string | null;
  nodeId: string;
  volumeName: string | null;
  sectionNumber: string;
  title: string;
  sortOrder: number;
  isLeaf: boolean;
  status: 'pending' | 'generating' | 'drafted' | 'failed';
  currentDraftId: string | null;
  latestVersion: number | null;
  wordCount: number | null;
  errorMessage: string | null;
  workflowRunId: string | null;
  requiredTables: RequiredTable[];
}

export interface SectionDraftMeta {
  coveredRequirementIds: string[];
  coveredScoringIds: string[];
  usedAttachmentRefIds: string[];
  missingInfoHints: string[];
  generatedTableCount: number;
  pageRefPlaceholders: string[];
  tableMissingWarnings: string[];
}

export interface SectionsSummary {
  totalLeaves: number;
  drafted: number;
  failed: number;
  kept: number;
  wordCount: number;
  missingInfoHints: string[];
  sections: Array<{
    sectionId: string;
    nodeId: string;
    title: string;
    status: 'drafted' | 'failed' | 'skipped';
    version: number | null;
    wordCount: number;
    missingInfoHints: string[];
  }>;
}

export interface OutlineReviewItem {
  itemId: string;
  kind: 'constraint' | 'unmapped' | 'attachment';
  title: string;
  detail: string;
  suggestion: string;
}

export interface RunProgress {
  step: number;
  action: string;
  ai: boolean;
  thinking: string | null;
}

export interface ProjectRow {
  id: string;
  projectName: string | null;
  tenderNo: string | null;
  deadline: string | null;
  originalFilename: string | null;
  originalObjectKey: string;
  parsedObjectKey: string | null;
  sourceFileSha256: string | null;
  fileSize: number | null;
  parseStatus: ParseStatus;
  errorCode: string | null;
  errorMessage: string | null;
  tenderSpecJson: TenderSpecJson;
  runProgress: RunProgress | null;
  workflowRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewProjectRecord {
  id: string;
  originalFilename: string;
  originalObjectKey: string;
  sourceFileSha256: string;
  fileSize: number;
}

export interface ParsedProjectUpdate {
  tenderId: string;
  workflowRunId: string;
  parsedObjectKey: string;
  projectName: string | null;
  tenderNo: string | null;
  deadline: Date | null;
  tenderSpecJson: TenderSpecJson;
  /** 步骤已完成，但仍要把数据库 / 大模型 / 知识库失败提示留给操作人。 */
  notice?: { code: string; message: string } | null;
}

export interface RequirementsExtractedUpdate {
  tenderId: string;
  workflowRunId: string;
  errorCode: string | null;
  errorMessage: string | null;
  disqualificationRules: DisqualificationRule[];
  scoringMatrix: ScoringMatrix;
  formatSpec: FormatSpec;
  requirements: RequirementItem[];
  procedureNotices?: ClassifiedNote[];
  scheduleContacts?: ClassifiedNote[];
  pendingClassification?: ClassifiedNote[];
  step2SpecObjectKey: string;
}

export interface DeviationDraftUpdate {
  tenderId: string;
  workflowRunId: string;
  deviationMatrix: DeviationMatrix;
  step3DraftObjectKey: string;
  continueAfterDeviation?: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface DeviationDecisionUpdate {
  tenderId: string;
  workflowRunId: string;
  deviationMatrix: DeviationMatrix;
  reviewerId: string;
}

export class TenderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'TenderHttpError';
  }
}
