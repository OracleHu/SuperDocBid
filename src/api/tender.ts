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
  };
  export?: {
    activeDeliverableId: string | null;
    batchId: string | null;
    deliverableCount: number;
    passedCount: number;
    warningCount: number;
    failedCount: number;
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
}

export interface DeviationDecisionResult {
  tenderId: string;
  workflowRunId: string;
  status: TenderParseStatus['status'];
  errorMessage?: string;
  deviation?: TenderParseStatus['deviation'];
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
