/**
 * 文件：summary.ts
 * 职责：从 Docling Markdown 提炼 TenderSummary。模型失败时用标题骨架兜底，不丢弃已解析正文。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { modelFailureNotice, type FailureNotice } from '../../shared/failure-notices';
import { absorbModelChunk, parseModelJson } from '../../shared/model-messages';
import type { TenderEnv } from './env';
import type { TenderSectionIndexItem, TenderSpecJson, TenderSummary } from './types';

const HEAD_CHARS = 12_000;
const SKELETON_CHARS = 6_000;
const CLAUSE_CHARS = 8_000;
const CLAUSE_PATTERN = /废标|否决|无效投标|★|▲|实质性响应/;
const TABLE_PATTERN = /\|---|<table[\s>]/i;

const SYSTEM_PROMPT = `你是企业级招投标文档结构化分析专家（元信息与索引提炼 Agent）。
你的任务是根据输入的招标书前置正文、全量标题行骨架及废标线索片段，严格提取结构化 JSON 摘要（TenderSummary）。

【核心提取规则】
1. 事实忠实原则：所有字段必须严格基于输入文本提取，严禁猜测或编造。若某字段在文中未出现或无法确认，必须返回 null（字符串字段）或空数组 []（数组字段）。
2. 基础元信息提取：
   - projectName：完整提取项目名称；
   - tenderNo：提取招标编号/项目编号；
   - bidDeadline：提取投标截止时间/开标时间（保留原文精确时间表达，如 "2026-12-10 09:30"）；
   - volumeHints：识别招标文件要求投标人编制的分册/分卷要求（如 ["商务标", "技术标", "报价文件"]）；
   - disqualificationClauses：逐条提炼文中明确标注“废标”、“否决投标”、“投标无效”或带“★”强制实质性条款的核心要求摘要（每条控制在 80 字以内）。
3. 章节目录索引（sections）：
   - 保持文档原始先后顺序输出；
   - sectionId 按顺序规范编号（如 "sec-1"、"sec-1.1"）；
   - title 保留原始章节标题（去除多余 Markdown # 号与首尾空格）；
   - level 为 1~4 的整数，反映真实层级；
   - startLine 与 endLine 必须直接引用输入标题骨架中的真实行号，不得自行编造；
   - hasTables 依据该章节是否包含表格标记如实输出布尔值。
4. 输出格式约束：仅输出符合 Schema 的纯 JSON 对象，不要包含 Markdown 代码块标记或任何解释性文字。`;

const SectionSchema = z.object({
  sectionId: z.string().min(1),
  title: z.string().min(1),
  level: z.number().int().min(1).max(4),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  hasTables: z.boolean().optional(),
});

const TenderSummarySchema = z.object({
  projectName: z.string().nullable().optional(),
  tenderNo: z.string().nullable().optional(),
  bidDeadline: z.string().nullable().optional(),
  volumeHints: z.array(z.string()).optional(),
  disqualificationClauses: z.array(z.string()).optional(),
  sections: z.array(SectionSchema).optional(),
});

export interface MarkdownHeading {
  line: number;
  level: number;
  title: string;
}

export interface SummaryExtraction {
  summary: TenderSummary;
  needsManualReview: boolean;
  /** 大模型失败但已用标题规则兜底时，带给步骤显示。 */
  notice?: FailureNotice;
}

function linesOf(markdown: string): string[] {
  return markdown.split(/\r?\n/);
}

export function parseMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  linesOf(markdown).forEach((line, index) => {
    const match = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (!match) {
      return;
    }
    headings.push({
      line: index + 1,
      level: match[1].length,
      title: match[2].replace(/\s+#+$/g, '').trim(),
    });
  });
  return headings;
}

export function sectionsFromHeadings(markdown: string): TenderSectionIndexItem[] {
  const lines = linesOf(markdown);
  const headings = parseMarkdownHeadings(markdown);
  const counters = [0, 0, 0, 0];

  return headings.map((heading, index) => {
    counters[heading.level - 1] += 1;
    for (let cursor = heading.level; cursor < counters.length; cursor += 1) {
      counters[cursor] = 0;
    }
    const nextLine = headings[index + 1]?.line ?? lines.length + 1;
    const startLine = heading.line;
    const endLine = Math.max(startLine, nextLine - 1);
    const chunk = lines.slice(startLine - 1, endLine).join('\n');
    return {
      sectionId: `sec-${counters.slice(0, heading.level).join('.')}`,
      title: heading.title,
      level: heading.level,
      startLine,
      endLine,
      hasTables: TABLE_PATTERN.test(chunk),
    };
  });
}

const NAME_LABEL = /(?:采购项目名称|项目名称)\s*[：:]\s*(.*)$/;
const NUMBER_LABEL = /(?:采购项目编号|项目编号|采购编号|招标编号)\s*[：:]\s*(.*)$/;
const DEADLINE_LABEL = /投标截止时间|开标时间|递交应答文件截止时间|应答截止时间|递交投标文件截止|投标截至时间|响应文件截止时间/;
const DATE_TIME = /20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*\d{1,2}\s*[时:：]\s*\d{1,2}(?:\s*分)?/;

export function extractDocumentMeta(markdown: string): Pick<TenderSummary, 'projectName' | 'tenderNo' | 'bidDeadline' | 'volumeHints'> {
  const lines = linesOf(markdown);
  return {
    projectName: scanLabel(lines, NAME_LABEL, acceptableName),
    tenderNo: scanLabel(lines, NUMBER_LABEL, acceptableNumber),
    bidDeadline: extractDeadline(lines),
    volumeHints: extractVolumeHints(markdown),
  };
}

export function applyDocumentMeta(summary: TenderSummary, markdown: string): TenderSummary {
  const meta = extractDocumentMeta(markdown);
  return {
    ...summary,
    projectName: summary.projectName || meta.projectName,
    tenderNo: summary.tenderNo || meta.tenderNo,
    bidDeadline: summary.bidDeadline || meta.bidDeadline,
    volumeHints: summary.volumeHints.length > 0 ? summary.volumeHints : meta.volumeHints,
  };
}

export function metaNeedsReview(summary: TenderSummary): boolean {
  return !summary.projectName || !summary.tenderNo || !summary.bidDeadline;
}

export function buildFallbackSummary(markdown: string): TenderSummary {
  return {
    ...extractDocumentMeta(markdown),
    disqualificationClauses: [],
    sections: sectionsFromHeadings(markdown),
  };
}

function scanLabel(
  lines: string[],
  label: RegExp,
  accept: (value: string) => string | undefined,
): string | undefined {
  for (const line of lines) {
    const cells = line.includes('|')
      ? line.split('|').map((cell) => cell.replace(/\*\*/g, '').trim()).filter((cell) => cell !== '')
      : [line.replace(/\*\*/g, '').trim()];
    for (let index = 0; index < cells.length; index += 1) {
      const source = unwrapLabel(cells[index] ?? '');
      const matched = label.exec(source);
      if (!matched) {
        continue;
      }
      const inline = accept(matched[1] ?? '');
      if (inline) {
        return inline;
      }
      const next = accept(cells[index + 1] ?? '');
      if (next) {
        return next;
      }
    }
  }
  return undefined;
}

function unwrapLabel(value: string): string {
  const trimmed = value.replace(/\*\*/g, '').trim();
  if (/^[（(].*[）)]$/.test(trimmed) && /[：:]/.test(trimmed)) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function acceptableName(value: string): string | undefined {
  const text = value.replace(/\s+/g, '').replace(/[。；;].*$/, '').trim();
  if (text.length < 2 || text.length > 80) {
    return undefined;
  }
  if (/项目名称|详见|_{2,}|（\s*）|\(\s*\)/.test(text)) {
    return undefined;
  }
  return /[\u4e00-\u9fffA-Za-z]/.test(text) ? text : undefined;
}

function acceptableNumber(value: string): string | undefined {
  const compact = value.replace(/\s+/g, '');
  const matched = /[A-Za-z0-9][A-Za-z0-9\-_/().]*\d[A-Za-z0-9\-_/().]*/.exec(compact);
  const id = matched?.[0]?.replace(/[（）().]+$/g, '');
  if (!id || id.length < 4 || id.length > 80 || !/\d/.test(id)) {
    return undefined;
  }
  return id;
}

function extractDeadline(lines: string[]): string | undefined {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (!DEADLINE_LABEL.test(line)) {
      continue;
    }
    if (/发售|澄清|询问|前没有/.test(line) && !DATE_TIME.test(line)) {
      continue;
    }
    const window = [line, lines[index + 1], lines[index + 2], lines[index + 3]].filter(Boolean).join('\n');
    const matched = DATE_TIME.exec(window);
    if (matched) {
      return matched[0].replace(/\s+/g, '');
    }
  }
  return undefined;
}

function extractVolumeHints(markdown: string): string[] {
  const matched = /(?:投标文件|应答文件|响应文件)[^。\n]{0,30}?由([^。\n]{0,80}?)组成/.exec(markdown);
  if (!matched?.[1]) {
    return [];
  }
  return matched[1]
    .split(/[、,，]|和|及/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2 && item.length <= 12 && /部分|册|卷|文件|标/.test(item));
}

function normalizeTitle(value: string): string {
  return value
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

function findHeading(
  title: string,
  headings: MarkdownHeading[],
  used: Set<number>,
): MarkdownHeading | undefined {
  const target = normalizeTitle(title);
  const available = headings.filter((heading) => !used.has(heading.line));
  return (
    available.find((heading) => normalizeTitle(heading.title) === target) ??
    available.find((heading) => {
      const current = normalizeTitle(heading.title);
      return current.includes(target) || target.includes(current);
    })
  );
}

/** 用真实标题行号覆盖模型给出的起止行，避免模型编造行号。 */
export function calibrateSections(
  sections: TenderSectionIndexItem[],
  markdown: string,
): TenderSectionIndexItem[] {
  const lines = linesOf(markdown);
  const headings = parseMarkdownHeadings(markdown);
  const used = new Set<number>();
  const anchored = sections.map((section) => {
    const heading = findHeading(section.title, headings, used);
    if (!heading) {
      return section;
    }
    used.add(heading.line);
    return { ...section, level: heading.level, startLine: heading.line };
  });

  return anchored.map((section, index) => {
    const startLine =
      section.startLine && section.startLine >= 1 && section.startLine <= lines.length
        ? section.startLine
        : undefined;
    const nextStart = anchored
      .slice(index + 1)
      .map((item) => item.startLine)
      .find((line) => typeof line === 'number' && startLine !== undefined && line > startLine);
    const endLine = startLine
      ? Math.max(startLine, (nextStart ?? lines.length + 1) - 1)
      : section.endLine;
    const chunk = startLine ? lines.slice(startLine - 1, endLine).join('\n') : '';
    return {
      ...section,
      startLine,
      endLine,
      hasTables: startLine ? TABLE_PATTERN.test(chunk) : section.hasTables,
    };
  });
}

function collectClauses(lines: string[]): string {
  const chunks: string[] = [];
  let used = 0;
  lines.forEach((line, index) => {
    if (!CLAUSE_PATTERN.test(line) || used >= CLAUSE_CHARS) {
      return;
    }
    const snippet = [lines[index - 1], line, lines[index + 1]]
      .filter((item): item is string => Boolean(item && item.trim()))
      .join(' ');
    chunks.push(snippet.trim());
    used += snippet.length;
  });
  return chunks.join('\n').slice(0, CLAUSE_CHARS);
}

export function buildExtractionView(markdown: string): string {
  const lines = linesOf(markdown);
  const headings = parseMarkdownHeadings(markdown);
  const skeletonLines = headings.map((heading, index) => {
    const nextLine = headings[index + 1]?.line ?? lines.length + 1;
    const chunk = lines.slice(heading.line - 1, Math.max(heading.line, nextLine - 1)).join('\n');
    const tables = TABLE_PATTERN.test(chunk) ? '有表格' : '无表格';
    return `${heading.line}: ${'#'.repeat(heading.level)} ${heading.title}（${tables}）`;
  });
  let skeleton = skeletonLines.join('\n');
  if (skeleton.length > SKELETON_CHARS) {
    skeleton = `${skeleton.slice(0, SKELETON_CHARS)}\n…（后续标题已省略，避免超出模型上下文窗口）`;
  }

  return [
    '【前置正文】',
    markdown.slice(0, HEAD_CHARS),
    '【标题骨架】',
    skeleton || '（没有识别到 Markdown 标题）',
    '【废标线索】',
    collectClauses(lines) || '（没有命中废标关键词）',
  ].join('\n\n');
}

function emptyText(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function toSummary(value: z.infer<typeof TenderSummarySchema>): TenderSummary {
  return {
    projectName: emptyText(value.projectName),
    tenderNo: emptyText(value.tenderNo),
    bidDeadline: emptyText(value.bidDeadline),
    volumeHints: (value.volumeHints ?? []).map((item) => item.trim()).filter(Boolean),
    disqualificationClauses: (value.disqualificationClauses ?? [])
      .map((item) => item.trim())
      .filter(Boolean),
    sections: value.sections ?? [],
  };
}

function parseAgentPayload(payload: unknown): TenderSummary | undefined {
  const parsed = TenderSummarySchema.safeParse(payload);
  if (!parsed.success || (parsed.data.sections ?? []).length === 0) {
    return undefined;
  }
  return toSummary(parsed.data);
}

function parseLooseJson(text: string): unknown {
  return parseModelJson(text);
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('元信息提炼超时')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function createSummaryAgent(env: TenderEnv): Agent | undefined {
  if (env.summaryModel.provider === 'none') {
    return undefined;
  }
  const providerName = env.summaryModel.provider === 'deepseek' ? 'deepseek' : 'vllm';
  const model = createOpenAICompatible({
    name: providerName,
    baseURL: env.summaryModel.baseURL,
    apiKey: env.summaryModel.apiKey,
  }).chatModel(env.summaryModel.model);
  return new Agent({
    id: 'tender-summary-agent',
    name: '元信息与索引提炼',
    instructions: SYSTEM_PROMPT,
    model,
  });
}

const THINKING_LIMIT = 8_000;
const THINKING_FLUSH_MS = 500;

export interface SummaryHooks {
  onThinking?: (text: string) => Promise<void>;
}

export function appendReasoningText(
  current: string,
  chunk: { type?: string; payload?: { text?: string } },
): string {
  if (chunk.type === 'reasoning-delta' && typeof chunk.payload?.text === 'string') {
    return current + chunk.payload.text;
  }
  return current;
}

function clipThinking(text: string): string {
  if (text.length <= THINKING_LIMIT) {
    return text;
  }
  return text.slice(text.length - THINKING_LIMIT);
}

async function readReasoning<T>(stream: ReadableStream<T>, hooks?: SummaryHooks): Promise<string> {
  const reader = stream.getReader();
  let collected = { reasoning: '', text: '' };
  let flushed = '';
  let lastFlush = 0;
  const flush = async (force: boolean) => {
    if (!hooks?.onThinking || collected.reasoning === flushed) {
      return;
    }
    const now = Date.now();
    if (!force && now - lastFlush < THINKING_FLUSH_MS) {
      return;
    }
    lastFlush = now;
    flushed = clipThinking(collected.reasoning);
    await hooks.onThinking(flushed);
  };
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      collected = absorbModelChunk(
        collected,
        next.value as { type?: string; payload?: { text?: string } },
      );
      await flush(false);
    }
    await flush(true);
  } finally {
    reader.releaseLock();
  }
  return collected.text;
}

async function requestSummary(
  agent: Agent,
  prompt: string,
  timeoutMs: number,
  hooks?: SummaryHooks,
): Promise<TenderSummary | undefined> {
  const output = await agent.stream(prompt, {
    structuredOutput: { schema: TenderSummarySchema },
  });
  const settled = await withTimeout(
    (async () => {
      const streamedText = await readReasoning(output.fullStream, hooks);
      try {
        const reasoningText = await output.reasoningText;
        if (reasoningText && hooks?.onThinking) {
          await hooks.onThinking(clipThinking(reasoningText));
        }
      } catch {
        // 流里已经收集的思考内容仍然保留。
      }
      let object: unknown;
      try {
        object = await output.object;
      } catch {
        object = undefined;
      }
      return { object, streamedText };
    })(),
    timeoutMs,
  );
  const fromObject = parseAgentPayload(settled.object);
  if (fromObject) {
    return fromObject;
  }
  const streamed = settled.streamedText.trim();
  if (streamed !== '') {
    try {
      return parseAgentPayload(parseLooseJson(streamed));
    } catch {
      // 流里的正文不是合法 JSON 时，再看模型最终文本。
    }
  }
  try {
    const text = await output.text;
    if (text.trim() !== '') {
      return parseAgentPayload(parseLooseJson(text));
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function summarizeTender(
  markdown: string,
  env: TenderEnv,
  hooks?: SummaryHooks,
): Promise<SummaryExtraction> {
  const agent = createSummaryAgent(env);
  if (!agent) {
    const summary = buildFallbackSummary(markdown);
    return { summary, needsManualReview: metaNeedsReview(summary) };
  }

  const view = buildExtractionView(markdown);
  const timeoutMs = env.step1?.modelTimeoutMs ?? 45_000;
  let extracted: TenderSummary | undefined;
  let lastError = '摘要结构不合法';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prompt =
      attempt === 0
        ? view
        : `${view}\n\n上一次输出未通过校验：${lastError}。请只返回合法 JSON。`;
    try {
      extracted = await requestSummary(agent, prompt, timeoutMs, hooks);
      if (extracted) {
        break;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (/超时|timeout/i.test(lastError)) {
        break;
      }
    }
  }

  if (!extracted) {
    const summary = buildFallbackSummary(markdown);
    const needsManualReview = metaNeedsReview(summary);
    return {
      summary,
      needsManualReview,
      notice: needsManualReview ? modelFailureNotice(lastError, true) : undefined,
    };
  }

  const summary = applyDocumentMeta(
    {
      ...extracted,
      sections: calibrateSections(extracted.sections, markdown),
    },
    markdown,
  );
  return {
    summary,
    needsManualReview: metaNeedsReview(summary),
  };
}

export function toTenderSpec(
  summary: TenderSummary,
  needsManualReview: boolean,
): TenderSpecJson {
  return {
    projectMeta: {
      projectName: summary.projectName ?? null,
      tenderNo: summary.tenderNo ?? null,
      bidDeadline: summary.bidDeadline ?? null,
      volumeHints: summary.volumeHints,
    },
    disqualificationClauses: summary.disqualificationClauses,
    sections: summary.sections,
    disqualificationRules: [],
    formatSpec: { copies: null, binding: null, seal: null, medium: null, notes: [], anchors: [] },
    scoringMatrix: { items: [] },
    requirements: [],
    needsManualReview,
  };
}

export function summaryFromSpec(spec: TenderSpecJson): TenderSummary {
  return {
    projectName: spec.projectMeta.projectName ?? undefined,
    tenderNo: spec.projectMeta.tenderNo ?? undefined,
    bidDeadline: spec.projectMeta.bidDeadline ?? undefined,
    volumeHints: spec.projectMeta.volumeHints,
    disqualificationClauses: spec.disqualificationClauses,
    sections: spec.sections,
  };
}

export function hasReusableSummary(spec: TenderSpecJson): boolean {
  return (
    spec.sections.length > 0 ||
    Boolean(spec.projectMeta.projectName) ||
    Boolean(spec.projectMeta.tenderNo)
  );
}

export function deadlineOrNull(value: string | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed;
}
