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
      if (id === '' || name === '') {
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

  async fetchImage(imageId: string, timeoutMs = this.options.timeoutMs): Promise<Buffer> {
    const paths = [
      `/v1/document/image/${encodeURIComponent(imageId)}`,
      `/api/v1/document/image/${encodeURIComponent(imageId)}`,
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
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > 0) {
        return bytes;
      }
    }
    throw new Error(`RAGFlow 图片不存在（HTTP ${lastStatus || 404}）`);
  }
}
