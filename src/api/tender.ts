/**
 * 文件：tender.ts
 * 职责：调用新的招标书上传和解析状态接口。旧的 /api/documents 仍保留在 client.ts。
 */

export interface TenderUploadResult {
  tenderId: string;
  workflowRunId: string;
  objectKey: string;
  status: 'parsing';
}

export interface TenderSection {
  sectionId: string;
  title: string;
  level: number;
  startLine?: number;
  endLine?: number;
  hasTables?: boolean;
}

export interface TenderRunProgress {
  step: number;
  action: string;
  ai: boolean;
  thinking: string | null;
}

export interface TenderParseStatus {
  tenderId: string;
  workflowRunId: string | null;
  status:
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
  parsedObjectKey?: string;
  tenderSummary?: {
    projectName?: string;
    tenderNo?: string;
    bidDeadline?: string;
    volumeHints: string[];
    disqualificationClauses: string[];
    sections: TenderSection[];
  };
  needsManualReview?: boolean;
  errorCode?: string;
  errorMessage?: string;
  progress?: TenderRunProgress;
  deviation?: {
    total: number;
    negativeCount: number;
    pendingCount: number;
    pendingIds: string[];
    itemTotal?: number;
    items?: Array<{
      itemId: string;
      source: 'disqualification' | 'scoring' | 'requirement';
      clauseRef: string;
      complianceStatus: string;
      requirementSummary: string;
    }>;
    reviewItems?: Array<{
      itemId: string;
      source: 'disqualification' | 'scoring' | 'requirement';
      clauseRef: string;
      requirementSummary: string;
      companyCapabilitySummary: string;
      suggestedResponse: string;
      complianceStatus: string;
    }>;
  };
  clauses?: {
    requirements: Array<{
      id: string;
      summary: string;
      category: string;
      sectionTitle?: string;
      sourceQuote?: string;
      enabled?: boolean;
    }>;
    requirementTotal: number;
    scoring: Array<{
      id: string;
      summary: string;
      maxScore: number | null;
      dimension?: string;
      criteria?: string;
      sectionTitle?: string;
      sourceQuote?: string;
      enabled?: boolean;
    }>;
    scoringTotal: number;
    rules: Array<{
      id: string;
      summary: string;
      severity?: string;
      sectionTitle?: string;
      sourceQuote?: string;
      enabled?: boolean;
    }>;
    ruleTotal: number;
    procedures: string[];
    procedureTotal: number;
    schedules: string[];
    scheduleTotal: number;
    pending: string[];
    pendingTotal: number;
    formatNotes: string[];
    requiredTables: string[];
    requiredTableDetails?: Array<{
      tableId: string;
      tableTitle: string;
      tableType: string;
      isMandatory: boolean;
      columns: string[];
      sourceEvidence?: string;
      enabled?: boolean;
    }>;
  };
  outline?: {
    structureMode: 'strict_from_tender' | 'ai_planned' | 'hybrid' | null;
    needsLock: boolean;
    volumeCount: number;
    sectionCount: number;
    reviewItems: Array<{
      itemId: string;
      kind: 'constraint' | 'unmapped' | 'attachment';
      title: string;
      detail: string;
      suggestion: string;
    }>;
    volumes?: Array<{
      title: string;
      packageCode: string;
      volumeType: string;
      leafCount: number;
      leaves: string[];
    }>;
  };
  counts?: {
    requirementCount: number;
    scoringCount: number;
    disqualificationCount: number;
    outlineVolumeCount: number;
    outlineSectionCount: number;
    attachmentTotalCount?: number;
    attachmentReadyCount?: number;
    attachmentMissingCount?: number;
    attachmentNeedsCheckCount?: number;
    sectionDraftedCount?: number;
    sectionFailedCount?: number;
    sectionTotalCount?: number;
  };
  sections?: {
    totalLeaves: number;
    drafted: number;
    failed: number;
    kept: number;
  };
  attachments?: {
    totalCount: number;
    readyCount: number;
    missingCount: number;
    needsCheckCount: number;
    failedCount: number;
    missingTitles: string[];
    items?: Array<{
      refId: string;
      title: string;
      status: string;
    }>;
  };
  pendingSegments?: Array<{
    id: string;
    volumeTitle?: string;
    volumeCode?: string;
    deliverableId?: string;
    objectKey?: string;
    ignored?: boolean;
  }>;
  templates?: UploadedTemplateRecord[];
  lastValidation?: DocxValidationReport;
  export?: {
    activeDeliverableId: string | null;
    batchId: string | null;
    deliverableCount: number;
    passedCount: number;
    warningCount: number;
    failedCount: number;
    hold?: {
      exportedIds: string[];
      skippedIds: string[];
      skippedTitles: string[];
    } | null;
    deliverables: TenderDeliverable[];
  };
  updatedAt: string;
}

export interface TenderDeliverable {
  deliverableId: string;
  tabTitle: string;
  packageCode: string;
  volumeType: string;
  docVersion: number;
  tabStatus: string;
  docxObjectKey: string | null;
  warningCount: number;
  errorCount: number;
  templateReady?: boolean;
  legacyWithoutMaster?: boolean;
  hasMaster?: boolean;
  prescribedTemplate?: boolean;
  templateVersion?: number;
  pendingCount?: number;
  pendingTitles?: string[];
  tailOrderConfirmed?: boolean;
  lastError?: string | null;
  choicePending?: number;
  leafCount?: number;
  skipped?: boolean;
  contentSignature?: string;
  contentSlots?: ContentSlotView[];
}

export interface ContentSlotView {
  slotKey: string;
  sectionId: string;
  title: string;
  status: 'empty' | 'choosing' | 'selected';
  candidates: Array<{ candidateId: string; markdown: string }>;
  selectedMarkdown?: string;
}

export interface DeviationDecisionResult {
  tenderId: string;
  workflowRunId: string;
  status: TenderParseStatus['status'];
  errorMessage?: string;
  deviation?: TenderParseStatus['deviation'];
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
  dimension: string;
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
  tableType: string;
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

export interface KnowledgeDataset {
  id: string;
  name: string;
  description?: string;
  domains: string[];
}

export interface KnowledgeHit {
  datasetId: string;
  datasetName: string;
  chunkId: string;
  score: number;
  quote: string;
  imageId?: string;
  documentId?: string;
  documentName?: string;
}

export interface KnowledgeDocument {
  id: string;
  name: string;
  datasetId: string;
  datasetName: string;
  type: string;
  size: number;
  chunkCount: number;
  run?: string;
}

export interface KnowledgeSearchResult {
  configured: boolean;
  datasets: KnowledgeDataset[];
  documents?: KnowledgeDocument[];
  hits: KnowledgeHit[];
  message?: string;
}

export interface AssistDraftResult {
  suggestion: string;
  references: Array<{ datasetName: string; quote: string; score: number }>;
  usedModel: boolean;
  notice?: string;
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === 'string' && body.message.trim() !== '') {
      return body.message;
    }
  } catch {
    // 非 JSON 响应时使用 HTTP 状态。
  }
  return `请求失败（HTTP ${response.status}）`;
}

export interface TenderUploadProgress {
  loaded: number;
  total: number;
  phase: 'sending' | 'saving';
}

export function uploadTender(
  file: File,
  onProgress?: (progress: TenderUploadProgress) => void,
): Promise<TenderUploadResult> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/tenders');
    xhr.upload.onprogress = (event) => {
      onProgress?.({
        loaded: event.loaded,
        total: event.lengthComputable ? event.total : file.size,
        phase: 'sending',
      });
    };
    xhr.upload.onload = () => {
      onProgress?.({ loaded: file.size, total: file.size, phase: 'saving' });
    };
    xhr.onerror = () => {
      reject(new Error('上传失败：网络中断'));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as TenderUploadResult);
        } catch {
          reject(new Error('上传失败：服务器返回无法识别。'));
        }
        return;
      }
      reject(new Error(`上传失败：${readXhrError(xhr)}`));
    };
    xhr.send(form);
  });
}

function readXhrError(xhr: XMLHttpRequest): string {
  try {
    const body = JSON.parse(xhr.responseText) as { message?: unknown };
    if (typeof body.message === 'string' && body.message.trim() !== '') {
      return body.message;
    }
  } catch {
    // 非 JSON 响应时使用 HTTP 状态。
  }
  return `请求失败（HTTP ${xhr.status}）`;
}

export async function getTenderParseStatus(tenderId: string): Promise<TenderParseStatus> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/parse-status`,
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as TenderParseStatus;
}

export async function startRequirementsExtract(
  tenderId: string,
  options: { stopAfterStep2: boolean },
): Promise<{ tenderId: string; workflowRunId: string; status: 'extracting_requirements' }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as {
    tenderId: string;
    workflowRunId: string;
    status: 'extracting_requirements';
  };
}

export async function startDeviationReview(
  tenderId: string,
  options: { stopAfterStep3: boolean },
): Promise<{ tenderId: string; workflowRunId: string; status: 'generating_deviation' }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/deviation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { tenderId: string; workflowRunId: string; status: 'generating_deviation' };
}

export async function startAttachmentAssembly(
  tenderId: string,
  options: { continueAfter?: boolean } = {},
): Promise<{ tenderId: string; workflowRunId: string; status: 'assembling_attachments' }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/attachments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ continueAfter: options.continueAfter === true }),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { tenderId: string; workflowRunId: string; status: 'assembling_attachments' };
}

export async function startBidExport(
  tenderId: string,
  options: { mode?: 'batch_export' | 'single_doc_refresh' | 'single_doc_check_only'; deliverableId?: string } = {},
): Promise<{ tenderId: string; workflowRunId: string; status: 'exporting_bid' | 'completed' }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { tenderId: string; workflowRunId: string; status: 'exporting_bid' | 'completed' };
}

export async function fetchOriginalDocx(tenderId: string): Promise<Blob> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/original`);
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return response.blob();
}

export async function generateSlotCandidates(
  tenderId: string,
  deliverableId: string,
  slotKey: string,
): Promise<void> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/deliverables/${encodeURIComponent(deliverableId)}/slots/${encodeURIComponent(slotKey)}/candidates`,
    { method: 'POST' },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
}

export async function selectSlotCandidate(
  tenderId: string,
  deliverableId: string,
  slotKey: string,
  candidateId: string,
): Promise<void> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/deliverables/${encodeURIComponent(deliverableId)}/slots/${encodeURIComponent(slotKey)}/selection`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId }),
    },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
}

export async function saveSlotText(
  tenderId: string,
  deliverableId: string,
  slotKey: string,
  markdown: string,
): Promise<void> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/deliverables/${encodeURIComponent(deliverableId)}/slots/${encodeURIComponent(slotKey)}/text`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown }),
    },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
}

export async function fetchMasterDocx(tenderId: string, deliverableId: string): Promise<Blob> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/deliverables/${encodeURIComponent(deliverableId)}/template`);
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return response.blob();
}

export async function uploadDeliverableTemplate(
  tenderId: string,
  deliverableId: string,
  file: File,
): Promise<{ templateReady: boolean; message?: string }> {
  const form = new FormData();
  form.append('file', file);
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/deliverables/${encodeURIComponent(deliverableId)}/template`,
    { method: 'POST', body: form },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { templateReady: boolean; message?: string };
}

export async function uploadAttachmentImage(
  tenderId: string,
  refId: string,
  file: File,
): Promise<void> {
  const form = new FormData();
  form.append('file', file);
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/attachments/${encodeURIComponent(refId)}`,
    { method: 'POST', body: form },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
}

export async function classifyFormatSegment(
  tenderId: string,
  segmentId: string,
  body: { deliverableId?: string; ignore?: boolean },
): Promise<{ status: string }> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/segments/${encodeURIComponent(segmentId)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { status: string };
}

export async function confirmTailOrder(tenderId: string, deliverableId: string): Promise<{ status: string }> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/deliverables/${encodeURIComponent(deliverableId)}/tail`,
    { method: 'POST' },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { status: string };
}

export async function fetchSegmentDocx(tenderId: string, segmentId: string): Promise<Blob> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/segments/${encodeURIComponent(segmentId)}/docx`,
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return response.blob();
}

export async function fetchDeliverableDocx(tenderId: string, deliverableId: string): Promise<Blob> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/deliverables/${encodeURIComponent(deliverableId)}/docx`);
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return response.blob();
}

export async function startSectionGeneration(
  tenderId: string,
  options: { continueAfter: boolean },
): Promise<{ tenderId: string; workflowRunId: string; status: 'generating_sections' }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/sections`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ continueAfter: options.continueAfter }),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { tenderId: string; workflowRunId: string; status: 'generating_sections' };
}

export async function startBidOutline(
  tenderId: string,
  options: { continueAfter: boolean },
): Promise<{ tenderId: string; workflowRunId: string; status: 'planning_bid_structure' }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/outline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ continueAfter: options.continueAfter }),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { tenderId: string; workflowRunId: string; status: 'planning_bid_structure' };
}

export async function chooseOutlineItem(
  tenderId: string,
  choice: {
    itemId: string;
    action:
      | 'keep'
      | 'drop'
      | 'place_technical'
      | 'place_commercial'
      | 'accept_gap'
      | 'accept_attachment'
      | 'reject_attachment'
      | 'lock';
  },
): Promise<DeviationDecisionResult & { outline?: TenderParseStatus['outline'] }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/outline/item`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(choice),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as DeviationDecisionResult & { outline?: TenderParseStatus['outline'] };
}

export async function abortBidOutline(tenderId: string, comment: string): Promise<DeviationDecisionResult> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/outline/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'rejected', comment }),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as DeviationDecisionResult;
}

export async function chooseDeviationItem(
  tenderId: string,
  choice: {
    itemId: string;
    complianceStatus: 'compliant' | 'positive_deviation' | 'negative_deviation';
  },
): Promise<DeviationDecisionResult> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/deviation/item`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(choice),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as DeviationDecisionResult;
}

export async function submitDeviationDecision(
  tenderId: string,
  decision: {
    decision: 'approved' | 'rejected';
    updatedItems?: Array<{ itemId: string; complianceStatus?: string; finalResponseStrategy?: string }>;
    stopAfterStep3: boolean;
    comment?: string;
  },
): Promise<DeviationDecisionResult> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/deviation/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(decision),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as DeviationDecisionResult;
}

export async function startTenderParse(
  tenderId: string,
  options: { forceReparse: boolean; stopAfterParse: boolean },
): Promise<TenderUploadResult> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/parse`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
    },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  const body = (await response.json()) as {
    tenderId: string;
    workflowRunId: string;
  };
  return {
    tenderId: body.tenderId,
    workflowRunId: body.workflowRunId,
    objectKey: '',
    status: 'parsing',
  };
}

export async function cancelTenderRun(
  tenderId: string,
): Promise<{ tenderId: string; status: 'aborted_by_user'; message: string }> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/cancel`, {
    method: 'POST',
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { tenderId: string; status: 'aborted_by_user'; message: string };
}

export async function uploadBidTemplate(
  tenderId: string,
  file: File,
  name?: string,
): Promise<{ tenderId: string; template: UploadedTemplateRecord; templates: UploadedTemplateRecord[] }> {
  const form = new FormData();
  form.append('file', file);
  if (name && name.trim() !== '') {
    form.append('name', name.trim());
  }
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/templates`, {
    method: 'POST',
    body: form,
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as {
    tenderId: string;
    template: UploadedTemplateRecord;
    templates: UploadedTemplateRecord[];
  };
}

export async function fetchBidTemplateDocx(tenderId: string, templateId: string): Promise<Blob> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/templates/${encodeURIComponent(templateId)}/docx`,
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return response.blob();
}

export async function saveBidTemplateDocx(
  tenderId: string,
  templateId: string,
  blob: Blob,
  filename: string,
): Promise<{ tenderId: string; templateId: string; updatedAt: string; size: number }> {
  const form = new FormData();
  const safeName = filename.toLowerCase().endsWith('.docx') ? filename : `${filename}.docx`;
  form.append('file', new File([blob], safeName, {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  }));
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/templates/${encodeURIComponent(templateId)}/docx`,
    { method: 'PUT', body: form },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as {
    tenderId: string;
    templateId: string;
    updatedAt: string;
    size: number;
  };
}

export async function deleteBidTemplate(
  tenderId: string,
  templateId: string,
): Promise<{ tenderId: string; templates: UploadedTemplateRecord[] }> {
  const response = await fetch(
    `/api/tenders/${encodeURIComponent(tenderId)}/templates/${encodeURIComponent(templateId)}`,
    { method: 'DELETE' },
  );
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as { tenderId: string; templates: UploadedTemplateRecord[] };
}

export async function searchKnowledge(
  query: string,
  options: { tenderId?: string; datasetIds?: string[]; topK?: number } = {},
): Promise<KnowledgeSearchResult> {
  const url = options.tenderId
    ? `/api/tenders/${encodeURIComponent(options.tenderId)}/knowledge/search`
    : '/api/tenders/knowledge/search';
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query,
      datasetIds: options.datasetIds,
      topK: options.topK,
    }),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as KnowledgeSearchResult;
}

export function knowledgeImageUrl(imageId: string): string {
  return `/api/tenders/knowledge/image/${encodeURIComponent(imageId)}`;
}

export function knowledgeDocumentUrl(datasetId: string, documentId: string, name?: string): string {
  const base = `/api/tenders/knowledge/datasets/${encodeURIComponent(datasetId)}/documents/${encodeURIComponent(documentId)}`;
  return name ? `${base}?name=${encodeURIComponent(name)}` : base;
}

export async function generateAssist(options: {
  tenderId?: string;
  instruction: string;
  selectedText?: string;
  clauseText?: string;
  useKnowledge?: boolean;
  signal?: AbortSignal;
}): Promise<AssistDraftResult> {
  const url = options.tenderId
    ? `/api/tenders/${encodeURIComponent(options.tenderId)}/assist/draft`
    : '/api/tenders/assist/draft';
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: options.signal,
    body: JSON.stringify({
      instruction: options.instruction,
      selectedText: options.selectedText,
      clauseText: options.clauseText,
      useKnowledge: options.useKnowledge !== false,
    }),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as AssistDraftResult;
}

export async function updateTenderSpec(
  tenderId: string,
  payload: {
    projectMeta?: {
      projectName?: string | null;
      tenderNo?: string | null;
      bidDeadline?: string | null;
    };
    rules?: Array<{
      id?: string;
      summary: string;
      severity?: string;
      sectionTitle?: string;
      sourceQuote?: string;
      enabled?: boolean;
    }>;
    scoring?: Array<{
      id?: string;
      summary: string;
      maxScore: number | null;
      dimension?: string;
      criteria?: string;
      sectionTitle?: string;
      sourceQuote?: string;
      enabled?: boolean;
    }>;
    requirements?: Array<{
      id?: string;
      summary: string;
      category?: string;
      sectionTitle?: string;
      sourceQuote?: string;
      enabled?: boolean;
    }>;
    requiredTables?: Array<{
      tableId?: string;
      tableTitle: string;
      tableType?: string;
      isMandatory?: boolean;
      columns?: string[];
      sourceEvidence?: string;
      enabled?: boolean;
    }>;
  },
): Promise<{
  tenderId: string;
  tenderSummary: TenderParseStatus['tenderSummary'];
  clauses: TenderParseStatus['clauses'];
  counts: TenderParseStatus['counts'];
}> {
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/spec`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  return (await response.json()) as {
    tenderId: string;
    tenderSummary: TenderParseStatus['tenderSummary'];
    clauses: TenderParseStatus['clauses'];
    counts: TenderParseStatus['counts'];
  };
}

export interface ValidationProgressEvent {
  percent: number;
  stage: string;
  detail: string;
}

export async function validateBidDocx(
  tenderId: string,
  fileBlob: Blob | null,
  filename: string,
  options: {
    useAi?: boolean;
    checkPages?: boolean;
    templateId?: string;
    signal?: AbortSignal;
    onProgress?: (event: ValidationProgressEvent) => void;
  } = {},
): Promise<DocxValidationReport> {
  const form = new FormData();
  if (fileBlob) {
    const safeName = filename.toLowerCase().endsWith('.docx') ? filename : `${filename}.docx`;
    form.append('file', new File([fileBlob], safeName, {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }));
  }
  if (options.templateId) {
    form.append('templateId', options.templateId);
  }
  if (options.useAi) {
    form.append('useAi', 'true');
  }
  if (options.checkPages) {
    form.append('checkPages', 'true');
  }
  const wantStream = Boolean(options.onProgress);
  if (wantStream) {
    form.append('stream', 'true');
  }
  const response = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/validate`, {
    method: 'POST',
    headers: wantStream ? { Accept: 'application/x-ndjson' } : undefined,
    signal: options.signal,
    body: form,
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/x-ndjson') || !response.body) {
    return (await response.json()) as DocxValidationReport;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalReport: DocxValidationReport | null = null;

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    const parsed = JSON.parse(line) as {
      type?: string;
      percent?: number;
      stage?: string;
      detail?: string;
      report?: DocxValidationReport;
      message?: string;
    };
    if (parsed.type === 'progress' && typeof parsed.percent === 'number') {
      options.onProgress?.({
        percent: parsed.percent,
        stage: parsed.stage ?? '校验中',
        detail: parsed.detail ?? '',
      });
    } else if (parsed.type === 'result' && parsed.report) {
      finalReport = parsed.report;
    } else if (parsed.type === 'error') {
      throw new Error(parsed.message || '文档校验失败。');
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      processLine(line);
      nl = buffer.indexOf('\n');
    }
  }
  if (buffer.trim()) {
    processLine(buffer);
  }
  if (!finalReport) {
    throw new Error('校验连接提前中断，未收到校验结果。');
  }
  return finalReport;
}
