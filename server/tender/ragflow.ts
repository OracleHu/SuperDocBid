/**
 * 文件：ragflow.ts
 * 职责：运行时拉取 RAGFlow 知识库并检索。不写死库 ID 或库名。
 */
import { knowledgeQuote } from './company-evidence';
import type { TenderEnv } from './env';

/** 低于该分的命中不作为证据。环境里的 RAGFLOW_MIN_SCORE 只能再提高，不能放宽到这以下。 */
export const EVIDENCE_MIN_SCORE = 0.45;
/** 达到该分才记为 matched，其间记为 partial。 */
export const EVIDENCE_MATCHED_SCORE = 0.72;

export function evidenceScoreFloor(configured: number): number {
  if (!Number.isFinite(configured)) {
    return EVIDENCE_MIN_SCORE;
  }
  return Math.max(configured, EVIDENCE_MIN_SCORE);
}

export type KnowledgeDomain = 'company' | 'contracts' | 'employees' | 'laws' | 'general';
export type ClauseKind = 'disqualification' | 'scoring' | 'requirement' | 'personnel';

export interface DiscoveredDataset {
  id: string;
  name: string;
  description?: string;
  domains: KnowledgeDomain[];
}

export interface RagflowHit {
  datasetId: string;
  datasetName: string;
  chunkId: string;
  score: number;
  quote: string;
  imageId?: string;
  documentId?: string;
  documentName?: string;
}

export interface RagflowDocumentItem {
  id: string;
  name: string;
  datasetId: string;
  datasetName: string;
  type: string;
  size: number;
  chunkCount: number;
  run?: string;
}

export function inferDatasetDomains(name: string, description = ''): KnowledgeDomain[] {
  const text = `${name} ${description}`.toLowerCase();
  const domains = new Set<KnowledgeDomain>();
  if (/企业|资质|证书|公司|信用|营业执照|产品|技术|方案|能力/.test(text)) {
    domains.add('company');
  }
  if (/合同|业绩|案例|中标|项目|订单|履约|验收/.test(text)) {
    domains.add('contracts');
  }
  if (/员工|人员|团队|简历|职称|建造师|项目经理|花名册/.test(text)) {
    domains.add('employees');
  }
  if (/法|条例|规定|办法|合规|规范|制度|招标法|采购法/.test(text)) {
    domains.add('laws');
  }
  domains.add('general');
  return Array.from(domains);
}

export function selectTargetDatasetIds(
  datasets: DiscoveredDataset[],
  clauseKind: ClauseKind,
): string[] {
  if (datasets.length === 0) {
    return [];
  }
  const preferredMap: Record<ClauseKind, KnowledgeDomain[]> = {
    disqualification: ['company', 'laws'],
    scoring: ['contracts', 'company', 'employees'],
    requirement: ['company', 'contracts'],
    personnel: ['employees', 'company'],
  };
  const preferredDomains = preferredMap[clauseKind];
  const matched = datasets.filter((dataset) =>
    dataset.domains.some((domain) => domain !== 'general' && preferredDomains.includes(domain)),
  );
  return matched.map((dataset) => dataset.id);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function datasetList(payload: unknown): Record<string, unknown>[] {
  const body = asRecord(payload);
  const data = body?.data;
  if (Array.isArray(data)) {
    return data.flatMap((item) => {
      const record = asRecord(item);
      return record ? [record] : [];
    });
  }
  const nested = asRecord(data);
  const docs = nested?.docs ?? nested?.datasets;
  if (!Array.isArray(docs)) {
    return [];
  }
  return docs.flatMap((item) => {
    const record = asRecord(item);
    return record ? [record] : [];
  });
}

function isValidImageBuffer(bytes: Buffer): boolean {
  if (bytes.length < 8) {
    return false;
  }
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isGif = bytes.subarray(0, 4).toString('ascii') === 'GIF8';
  const isWebp = bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  const isBmp = bytes[0] === 0x42 && bytes[1] === 0x4d;
  return isPng || isJpeg || isGif || isWebp || isBmp;
}

const EXCLUDED_DATASET_NAMES = new Set(['temporarykb']);

/** 排除不参与企业知识库搜索的临时库（如 TemporaryKB）；库里没有时无副作用。 */
export function isExcludedDatasetName(name: string): boolean {
  return EXCLUDED_DATASET_NAMES.has(name.trim().toLowerCase());
}

export class RagflowClient {
  private cache: { at: number; datasets: DiscoveredDataset[] } | null = null;

  constructor(private readonly options: TenderEnv['ragflow']) {}

  async listDatasets(): Promise<DiscoveredDataset[]> {
    if (this.cache && Date.now() - this.cache.at < this.options.cacheTtlMs) {
      return this.cache.datasets;
    }
    const response = await fetch(
      `${this.options.baseUrl}/api/v1/datasets?page=1&page_size=100`,
      {
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
        signal: AbortSignal.timeout(this.options.timeoutMs),
      },
    );
    if (!response.ok) {
      throw new Error(`RAGFlow 知识库列表失败（HTTP ${response.status}）`);
    }
    const payload = (await response.json()) as unknown;
    const datasets = datasetList(payload).flatMap((item) => {
      const id = typeof item.id === 'string' ? item.id : '';
      const name = typeof item.name === 'string' ? item.name : '';
      if (id === '' || name === '' || isExcludedDatasetName(name)) {
        return [];
      }
      const description = typeof item.description === 'string' ? item.description : '';
      return [{ id, name, description, domains: inferDatasetDomains(name, description) }];
    });
    this.cache = { at: Date.now(), datasets };
    return datasets;
  }

  async retrieve(
    question: string,
    datasetIds: string[],
    topK = this.options.topK,
    timeoutMs = this.options.timeoutMs,
  ): Promise<RagflowHit[]> {
    if (datasetIds.length === 0 || question.trim() === '') {
      return [];
    }
    const limit = Math.max(1, Math.min(20, topK));
    const response = await fetch(`${this.options.baseUrl}/api/v1/retrieval`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        question,
        dataset_ids: datasetIds,
        top_k: limit,
        page: 1,
        page_size: limit,
        similarity_threshold: evidenceScoreFloor(this.options.minScore),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`RAGFlow 检索失败（HTTP ${response.status}）`);
    }
    const payload = (await response.json()) as unknown;
    const data = asRecord(asRecord(payload)?.data);
    const chunks = data?.chunks;
    if (!Array.isArray(chunks)) {
      return [];
    }
    return chunks.flatMap((item) => {
      const record = asRecord(item);
      if (!record) {
        return [];
      }
      const raw = typeof record.content === 'string' ? record.content.trim() : '';
      const quote = knowledgeQuote(question, raw);
      const datasetId = typeof record.dataset_id === 'string' ? record.dataset_id : datasetIds[0] ?? '';
      const imageId = typeof record.image_id === 'string'
        ? record.image_id
        : typeof record.img_id === 'string'
          ? record.img_id
          : undefined;
      if (datasetId === '' || (quote === '' && !imageId)) {
        return [];
      }
      const score = typeof record.similarity === 'number' ? record.similarity : 0;
      return [
        {
          datasetId,
          datasetName: '',
          chunkId: typeof record.id === 'string' ? record.id : '',
          score,
          quote,
          imageId,
        },
      ];
    });
  }

  /**
   * 前台人工检索：不过滤 2~3 字人名/短词，放宽相似度阈值，并保留所属文档 ID 和文件名。
   */
  async search(
    question: string,
    datasetIds: string[],
    topK = 10,
    timeoutMs = this.options.timeoutMs,
  ): Promise<RagflowHit[]> {
    if (datasetIds.length === 0 || question.trim() === '') {
      return [];
    }
    const limit = Math.max(1, Math.min(30, topK));
    const response = await fetch(`${this.options.baseUrl}/api/v1/retrieval`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        question,
        dataset_ids: datasetIds,
        top_k: limit,
        page: 1,
        page_size: limit,
        similarity_threshold: 0.1,
        vector_similarity_weight: 0.3,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`RAGFlow 检索失败（HTTP ${response.status}）`);
    }
    const payload = (await response.json()) as unknown;
    const data = asRecord(asRecord(payload)?.data);
    const chunks = data?.chunks;
    if (!Array.isArray(chunks)) {
      return [];
    }
    return chunks.flatMap((item) => {
      const record = asRecord(item);
      if (!record) {
        return [];
      }
      const raw = typeof record.content === 'string'
        ? record.content.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
        : '';
      const datasetId = typeof record.dataset_id === 'string' ? record.dataset_id : datasetIds[0] ?? '';
      const imageId = typeof record.image_id === 'string'
        ? record.image_id
        : typeof record.img_id === 'string'
          ? record.img_id
          : undefined;
      const documentId = typeof record.document_id === 'string'
        ? record.document_id
        : typeof record.doc_id === 'string'
          ? record.doc_id
          : undefined;
      const documentName = typeof record.document_keyword === 'string'
        ? record.document_keyword
        : typeof record.docnm_kwd === 'string'
          ? record.docnm_kwd
          : typeof record.document_name === 'string'
            ? record.document_name
            : undefined;
      if (datasetId === '' || (raw === '' && !imageId && !documentName)) {
        return [];
      }
      const score = typeof record.similarity === 'number' ? record.similarity : 0;
      const isTableLike = /<table\b/i.test(raw) || /\|[^|\n]+\|/.test(raw);
      return [
        {
          datasetId,
          datasetName: '',
          chunkId: typeof record.id === 'string' ? record.id : '',
          score,
          quote: raw.slice(0, isTableLike ? 4000 : 1000),
          imageId,
          documentId,
          documentName,
        },
      ];
    });
  }

  /** 按文件名关键词直接检索知识库中的原文件（支持扫描版 PDF / 图片等）。 */
  async searchDocuments(
    datasetIds: string[],
    keywords: string,
    timeoutMs = this.options.timeoutMs,
  ): Promise<RagflowDocumentItem[]> {
    const query = keywords.trim();
    if (datasetIds.length === 0 || query === '') {
      return [];
    }
    const results: RagflowDocumentItem[] = [];
    const seen = new Set<string>();

    await Promise.all(
      datasetIds.map(async (datasetId) => {
        try {
          const url = `${this.options.baseUrl}/api/v1/datasets/${encodeURIComponent(datasetId)}/documents?keywords=${encodeURIComponent(query)}&page=1&page_size=20`;
          const response = await fetch(url, {
            headers: { Authorization: `Bearer ${this.options.apiKey}` },
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!response.ok) {
            return;
          }
          const payload = (await response.json()) as unknown;
          const data = asRecord(asRecord(payload)?.data);
          const docs = Array.isArray(data?.docs) ? data.docs : Array.isArray(asRecord(payload)?.data) ? (asRecord(payload)?.data as unknown[]) : [];
          for (const entry of docs) {
            const record = asRecord(entry);
            const id = typeof record?.id === 'string' ? record.id : '';
            const name = typeof record?.name === 'string' ? record.name : '';
            if (!id || !name || seen.has(`${datasetId}:${id}`)) {
              continue;
            }
            seen.add(`${datasetId}:${id}`);
            results.push({
              id,
              name,
              datasetId,
              datasetName: '',
              type: typeof record?.type === 'string' ? record.type : '',
              size: typeof record?.size === 'number' ? record.size : 0,
              chunkCount: typeof record?.chunk_count === 'number' ? record.chunk_count : 0,
              run: typeof record?.run === 'string' ? record.run : undefined,
            });
          }
        } catch {
          // 单个数据集文档查询失败不影响其他库和切片结果
        }
      }),
    );

    return results;
  }

  /** 下载 RAGFlow 知识库原文件（如 PDF / 图片 / DOCX）。 */
  async downloadDocument(
    datasetId: string,
    documentId: string,
    timeoutMs = 30_000,
  ): Promise<{ bytes: Buffer; contentType: string; filename?: string }> {
    const response = await fetch(
      `${this.options.baseUrl}/api/v1/datasets/${encodeURIComponent(datasetId)}/documents/${encodeURIComponent(documentId)}`,
      {
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!response.ok) {
      throw new Error(`RAGFlow 文档下载失败（HTTP ${response.status}）`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    const disposition = response.headers.get('content-disposition') || '';
    const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
    const filename = match?.[1] ? decodeURIComponent(match[1]) : match?.[2];
    return { bytes, contentType, filename };
  }

  async fetchImage(imageId: string, timeoutMs = this.options.timeoutMs): Promise<Buffer> {
    const encoded = encodeURIComponent(imageId);
    const paths = [
      `/api/v1/documents/images/${encoded}`,
      `/api/v1/document/image/${encoded}`,
      `/v1/document/image/${encoded}`,
    ];
    let lastStatus = 0;
    for (const path of paths) {
      const response = await fetch(`${this.options.baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        lastStatus = response.status;
        continue;
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/html') || contentType.includes('application/json') || contentType.includes('text/plain')) {
        lastStatus = 404;
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (isValidImageBuffer(bytes)) {
        return bytes;
      }
      lastStatus = 415;
    }
    throw new Error(`RAGFlow 图片不存在（HTTP ${lastStatus || 404}）`);
  }
}
