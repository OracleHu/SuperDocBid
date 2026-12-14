/**
 * 文件：assist.ts
 * 职责：前台知识库查询（RAGFlow）与 AI 局部起草建议。
 * 原则：以人为主、AI 为辅——仅返回检索结果和建议文本，不自动覆盖整份文档。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import { sanitizeModelText } from '../../shared/model-messages';
import type { TenderEnv } from './env';
import {
  isExcludedDatasetName,
  type DiscoveredDataset,
  type RagflowClient,
  type RagflowDocumentItem,
  type RagflowHit,
} from './ragflow';
import type { TenderSpecJson } from './types';

export interface KnowledgeSearchResult {
  configured: boolean;
  datasets: DiscoveredDataset[];
  documents: RagflowDocumentItem[];
  hits: RagflowHit[];
  message?: string;
}

export async function searchKnowledgeBase(
  input: { query: string; datasetIds?: string[]; topK?: number },
  deps: {
    env: TenderEnv;
    ragflow: Pick<RagflowClient, 'listDatasets' | 'retrieve'> & Partial<Pick<RagflowClient, 'search' | 'searchDocuments'>>;
  },
): Promise<KnowledgeSearchResult> {
  if (!deps.env.ragflow.baseUrl || !deps.env.ragflow.apiKey) {
    return {
      configured: false,
      datasets: [],
      documents: [],
      hits: [],
      message: '未配置 RAGFlow（请在 .env 设置 RAGFLOW_BASE_URL 与 RAGFLOW_API_KEY）。',
    };
  }
  const datasets = (await deps.ragflow.listDatasets()).filter((item) => !isExcludedDatasetName(item.name));
  const query = input.query.trim();
  if (query === '') {
    return { configured: true, datasets, documents: [], hits: [] };
  }
  const allowedIds = new Set(datasets.map((item) => item.id));
  const targetIds = input.datasetIds && input.datasetIds.length > 0
    ? input.datasetIds.filter((id) => allowedIds.has(id))
    : datasets.map((item) => item.id);
  if (targetIds.length === 0) {
    return { configured: true, datasets, documents: [], hits: [], message: '知识库中暂无可用数据集。' };
  }
  const [rawHits, rawDocs] = await Promise.all([
    deps.ragflow.search
      ? deps.ragflow.search(query, targetIds, input.topK ?? 10)
      : deps.ragflow.retrieve(query, targetIds, input.topK ?? 10),
    deps.ragflow.searchDocuments
      ? deps.ragflow.searchDocuments(targetIds, query)
      : Promise.resolve([]),
  ]);
  const nameById = new Map(datasets.map((item) => [item.id, item.name]));
  const hits = rawHits.map((hit) => ({
    ...hit,
    datasetName: hit.datasetName || nameById.get(hit.datasetId) || hit.datasetId,
  }));
  const documents = rawDocs.map((doc) => ({
    ...doc,
    datasetName: doc.datasetName || nameById.get(doc.datasetId) || doc.datasetId,
  }));
  return { configured: true, datasets, documents, hits };
}

export interface AssistDraftResult {
  suggestion: string;
  references: Array<{ datasetName: string; quote: string; score: number }>;
  usedModel: boolean;
  notice?: string;
}

const MAX_INSTRUCTION_CHARS = 2_000;
const MAX_CLAUSE_CHARS = 2_000;
const MAX_SELECTED_CHARS = 4_000;
const MAX_REF_ITEM_CHARS = 1_200;
const MAX_REF_TOTAL_CHARS = 5_000;

function clipWithFlag(text: string, limit: number): { value: string; clipped: boolean } {
  if (text.length <= limit) {
    return { value: text, clipped: false };
  }
  return { value: `${text.slice(0, limit)}…`, clipped: true };
}

function buildPromptReferences(
  references: Array<{ datasetName: string; quote: string; score: number }>,
): { text: string; clipped: boolean } {
  if (references.length === 0) {
    return { text: '企业知识库暂无直接命中材料。', clipped: false };
  }
  const lines: string[] = [];
  let used = 0;
  let clipped = false;
  for (let i = 0; i < references.length; i += 1) {
    const ref = references[i]!;
    const remaining = MAX_REF_TOTAL_CHARS - used;
    if (remaining <= 80) {
      clipped = true;
      break;
    }
    const itemBudget = Math.min(MAX_REF_ITEM_CHARS, remaining);
    const quoteClip = clipWithFlag(ref.quote, itemBudget);
    if (quoteClip.clipped) {
      clipped = true;
    }
    const line = `[${i + 1}]（${ref.datasetName}）${quoteClip.value}`;
    lines.push(line);
    used += line.length;
  }
  return {
    text: `企业知识库参考材料（优先引用其中事实）：\n${lines.join('\n')}`,
    clipped,
  };
}

export async function generateAssistDraft(
  input: {
    instruction: string;
    selectedText?: string;
    clauseText?: string;
    useKnowledge?: boolean;
    spec?: TenderSpecJson;
    signal?: AbortSignal;
  },
  deps: {
    env: TenderEnv;
    ragflow: Pick<RagflowClient, 'listDatasets' | 'retrieve'> & Partial<Pick<RagflowClient, 'search' | 'searchDocuments'>>;
    complete?: (prompt: string) => Promise<string>;
  },
): Promise<AssistDraftResult> {
  const rawInstruction = input.instruction.trim();
  const rawClauseText = input.clauseText?.trim() ?? '';
  const rawSelectedText = input.selectedText?.trim() ?? '';
  const instructionClip = clipWithFlag(rawInstruction, MAX_INSTRUCTION_CHARS);
  const clauseClip = clipWithFlag(rawClauseText, MAX_CLAUSE_CHARS);
  const selectedClip = clipWithFlag(rawSelectedText, MAX_SELECTED_CHARS);
  const instruction = instructionClip.value;
  const clauseText = clauseClip.value;
  const selectedText = selectedClip.value;
  const queryBasis = [rawClauseText, rawInstruction, rawSelectedText.slice(0, 300)].filter((part) => part !== '').join(' ');

  let references: Array<{ datasetName: string; quote: string; score: number }> = [];
  if (input.useKnowledge !== false && queryBasis !== '') {
    try {
      const searched = await searchKnowledgeBase({ query: queryBasis.slice(0, 240), topK: 5 }, deps);
      references = searched.hits
        .filter((hit) => hit.quote.trim() !== '')
        .slice(0, 5)
        .map((hit) => ({
          datasetName: hit.datasetName,
          quote: hit.quote,
          score: hit.score,
        }));
    } catch {
      references = [];
    }
  }

  if (!deps.complete && deps.env.summaryModel.provider === 'none') {
    const fallbackLines = [
      clauseText ? `针对「${clauseText.slice(0, 60)}」的响应说明：` : '响应说明：',
      references.length > 0
        ? references.map((ref, idx) => `${idx + 1}. ${ref.quote.slice(0, MAX_REF_ITEM_CHARS)}`).join('\n')
        : '我方完全响应上述招标要求，具体参数/证明材料见 [待人工补充：具体内容]。',
    ];
    return {
      suggestion: fallbackLines.join('\n'),
      references,
      usedModel: false,
      notice: '当前未配置大模型，已根据知识库与条款生成基础草稿供人工修改。',
    };
  }

  const projectLines = input.spec
    ? [
        input.spec.projectMeta.projectName ? `项目名称：${input.spec.projectMeta.projectName}` : '',
        input.spec.projectMeta.tenderNo ? `招标编号：${input.spec.projectMeta.tenderNo}` : '',
      ].filter(Boolean)
    : [];

  const promptRefs = buildPromptReferences(references);

  const promptParts = [
    '请撰写一段可直接插入投标应答书 Word 光标处的正式中文应答正文。',
    '要求：语言正式、客观、条理清晰；严禁编造企业资质编号、合同金额、证书编号或人员姓名；缺少真实数据时一律写作 [待人工补充：具体事项]。不要输出多余寒暄或 Markdown 代码块包裹。',
    projectLines.length > 0 ? `项目基础信息：\n${projectLines.join('\n')}` : '',
    clauseText ? `对应招标条款/评分点：\n${clauseText}` : '',
    selectedText ? `编辑器当前选中内容：\n${selectedText}` : '',
    instruction ? `操作人要求：\n${instruction}` : '',
    promptRefs.text,
  ].filter(Boolean);

  const rawPrompt = promptParts.join('\n\n');
  const prompt = deps.env.summaryModel.provider === 'vllm' ? `${rawPrompt}\n/no_think` : rawPrompt;

  const text = deps.complete
    ? await deps.complete(prompt)
    : await (async () => {
        if (input.signal?.aborted) {
          throw new Error('已停止生成');
        }
        const model = createOpenAICompatible({
          name: deps.env.summaryModel.provider,
          baseURL: deps.env.summaryModel.baseURL,
          apiKey: deps.env.summaryModel.apiKey,
        }).chatModel(deps.env.summaryModel.model);
        const agent = new Agent({
          id: 'bid-assist-draft-agent',
          name: '标书局部起草助手',
          instructions: '你是严谨的投标文件写作辅助助手，只输出供操作人审阅插入的正文建议。',
          model,
        });
        const providerOptions = deps.env.summaryModel.provider === 'vllm'
          ? { vllm: { chat_template_kwargs: { enable_thinking: false } } }
          : undefined;
        const generateOptions: Record<string, unknown> = {
          ...(providerOptions ? { providerOptions } : {}),
          ...(input.signal ? { abortSignal: input.signal } : {}),
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const races: Array<Promise<unknown>> = [
          agent.generate(prompt, generateOptions),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('AI 起草超时')), 60_000);
          }),
        ];
        if (input.signal) {
          races.push(new Promise<never>((_resolve, reject) => {
            input.signal!.addEventListener('abort', () => reject(new Error('已停止生成')), { once: true });
          }));
        }
        try {
          const output = (await Promise.race(races)) as { text?: unknown };
          return typeof output.text === 'string' ? output.text : '';
        } finally {
          if (timer) {
            clearTimeout(timer);
          }
        }
      })();

  const clippedNotices: string[] = [];
  if (selectedClip.clipped) {
    clippedNotices.push(`左侧选中文本超过 ${MAX_SELECTED_CHARS} 字，已自动截取前段提交`);
  }
  if (instructionClip.clipped || clauseClip.clipped) {
    clippedNotices.push('写作要求较长，已自动精简以防超出上下文窗口');
  }
  if (promptRefs.clipped) {
    clippedNotices.push('知识库参考片段较长，已按预算截取关键内容');
  }

  const suggestion = sanitizeModelText(text).trim();
  return {
    suggestion: suggestion || '我方完全响应上述要求，详见 [待人工补充：具体说明]。',
    references,
    usedModel: true,
    ...(clippedNotices.length > 0 ? { notice: `${clippedNotices.join('；')}。` } : {}),
  };
}
