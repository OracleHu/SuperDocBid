/**
 * 文件：generate-sections-step.ts
 * 职责：Step 5。按已锁定目录逐章生成正文草稿，写入章节表和版本表。
 * 证照只留插图锚点，不在这一步拉图片。调用方在需要连续执行时再进入步骤六。
 * 招标书点名的表按来源填入；没有点名的章节不输出表格。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { databaseFailureNotice, isDatabaseError } from '../../shared/failure-notices';
import { clipModelError, parseModelJson, sanitizeModelText } from '../../shared/model-messages';
import type { TenderEnv } from './env';
import { createDraftId } from './ids';
import { readableSectionTitle } from './outline-step';
import {
  emptyRagflowTable,
  groundRagflowTable,
  renderDeviationTable,
  renderScoringTable,
  stripMarkdownTables,
  type BuiltTables,
} from './required-tables';
import type { RagflowClient, RagflowHit } from './ragflow';
import { EVIDENCE_MIN_SCORE, selectTargetDatasetIds, type ClauseKind } from './ragflow';
import { focusKnowledgeQuote } from './company-evidence';
import type { ObjectStorage } from './storage';
import type {
  DeviationMatrix,
  FlatSection,
  OutlineAttachmentRef,
  OutlineNode,
  ProjectSectionRow,
  RequirementItem,
  RequiredTable,
  RunProgress,
  ScoringItem,
  SectionDraftMeta,
  SectionsSummary,
  TenderSpecJson,
} from './types';

const SYSTEM_PROMPT = `你是投标文件章节起草人。只返回 JSON，不要解释，不要重复章节标题。
正文使用 Markdown。不得编造资质编号、合同金额或人员证书。
没有依据的参数或承诺写成 [待人工补充：具体事项]。
已确认的正偏离或负偏离必须原样保留给出的口径，不得改成另一结论。
需要插图时只写占位符 {{ATTACHMENT_REF:给定的refId}} 和图注，不要输出图片数据。
招标书没有规定表格时，禁止输出 Markdown 表格。规定了表格时，也不要自己画表，表格由系统插入。`;

const ModelSchema = z.object({
  markdownContent: z.string().min(1),
  coveredRequirementIds: z.array(z.string()).default([]),
  coveredScoringIds: z.array(z.string()).default([]),
  usedAttachmentRefIds: z.array(z.string()).default([]),
  missingInfoHints: z.array(z.string()).default([]),
});

export interface GenerateSectionsInput {
  tenderId: string;
  workflowRunId: string;
  mode: 'chained' | 'manual';
  /** 不传表示生成全部叶子章节。 */
  targetSectionIds?: string[];
  sectionQuery?: string;
  instruction?: string;
}

export interface GenerateSectionsOutput {
  tenderId: string;
  workflowRunId: string;
  status: 'sections_drafted' | 'sections_failed' | 'skipped';
  errorMessage?: string;
  summary?: SectionsSummary;
}

export interface SectionStore {
  get(tenderId: string): Promise<{ parseStatus: string; workflowRunId: string | null; tenderSpecJson: TenderSpecJson } | null | undefined>;
  markProgress(tenderId: string, progress: RunProgress): Promise<void>;
  beginChainedSections(tenderId: string, workflowRunId: string): Promise<boolean>;
  syncProjectSections(
    projectId: string,
    workflowRunId: string,
    sections: FlatSection[],
    targetSectionIds: string[] | null,
  ): Promise<void>;
  listProjectSections(projectId: string): Promise<ProjectSectionRow[]>;
  markSectionGenerating(sectionId: string, projectId: string, workflowRunId: string): Promise<void>;
  saveSectionDraft(update: {
    draftId: string;
    projectId: string;
    sectionId: string;
    sourceType: 'ai_step5_auto' | 'ai_step5_rerun';
    markdown: string;
    meta: SectionDraftMeta;
    workflowRunId: string;
    wordCount: number;
  }): Promise<{ draftId: string; version: number } | null>;
  markSectionFailed(sectionId: string, projectId: string, workflowRunId: string, message: string): Promise<void>;
  markSectionsDrafted(update: {
    tenderId: string;
    workflowRunId: string;
    summary: SectionsSummary;
    objectKey: string | null;
    errorMessage: string | null;
  }): Promise<boolean>;
  markSectionsFailed(tenderId: string, workflowRunId: string, message: string): Promise<boolean>;
}

export interface GenerateSectionsDeps {
  env: TenderEnv;
  projects: SectionStore;
  storage: Pick<ObjectStorage, 'putObject'>;
  ragflow: Pick<RagflowClient, 'listDatasets' | 'retrieve'>;
  completeSection?: (prompt: string) => Promise<string>;
  createDraftId?: () => string;
}

export function sectionIdFor(projectId: string, nodeId: string): string {
  return `${projectId}:${nodeId}`;
}

export function attachmentRefId(ref: OutlineAttachmentRef): string {
  return ref.chunkId || ref.imageId || ref.label;
}

export function flattenOutline(outline: OutlineNode[], projectId: string): FlatSection[] {
  const rows: FlatSection[] = [];
  const walk = (nodes: OutlineNode[], parentId: string | null, inheritedVolume: string | null): void => {
    for (const node of nodes) {
      const id = sectionIdFor(projectId, node.nodeId);
      const volumeName = node.volumeName ?? inheritedVolume;
      rows.push({
        id,
        parentId,
        nodeId: node.nodeId,
        volumeName,
        sectionNumber: node.sectionNumber,
        title: node.title,
        sortOrder: rows.length,
        isLeaf: node.children.length === 0,
        writingGuidance: node.writingGuidance,
        mappedRequirementIds: node.mappedRequirementIds,
        mappedScoringIds: node.mappedScoringIds,
        mappedDeviationIds: node.mappedDeviationIds,
        attachmentRefs: node.attachmentRefs,
        requiredTables: node.requiredTables ?? [],
      });
      walk(node.children, id, volumeName);
    }
  };
  walk(outline, null, null);
  return rows;
}

export function selectGenerationTargets(
  outline: OutlineNode[],
  projectId: string,
  selection: { targetSectionIds?: string[]; sectionQuery?: string },
): { ok: true; nodes: FlatSection[]; targets: FlatSection[] } | { ok: false; message: string } {
  const nodes = flattenOutline(outline, projectId);
  const leaves = nodes.filter((item) => item.isLeaf);
  if (leaves.length === 0) {
    return { ok: false, message: '目录里没有可写的章节。' };
  }
  const requested = selection.targetSectionIds?.map((item) => item.trim()).filter((item) => item !== '');
  let targets = leaves;
  if (requested && requested.length > 0) {
    const picked: FlatSection[] = [];
    for (const id of requested) {
      const hits = leaves.filter((item) => item.id === id || item.nodeId === id || item.sectionNumber === id);
      if (hits.length === 0) {
        return { ok: false, message: `没有找到章节：${id}` };
      }
      picked.push(...hits);
    }
    targets = uniqueSections(picked);
  }
  const query = selection.sectionQuery?.trim() ?? '';
  if (query !== '') {
    const matched = matchSectionQuery(targets, query);
    if (typeof matched === 'string') {
      return { ok: false, message: matched };
    }
    targets = matched;
  }
  if (targets.length === 0) {
    return { ok: false, message: '没有找到要重写的章节。' };
  }
  return { ok: true, nodes, targets };
}

export async function generateSectionsStep(
  input: GenerateSectionsInput,
  deps: GenerateSectionsDeps,
): Promise<GenerateSectionsOutput> {
  try {
    const project = await deps.projects.get(input.tenderId);
    if (!project?.tenderSpecJson.bidOutline || !project.tenderSpecJson.deviationMatrix) {
      return skipped(input);
    }
    if (input.mode === 'chained') {
      const claimed = await deps.projects.beginChainedSections(input.tenderId, input.workflowRunId);
      if (!claimed && project.parseStatus !== 'generating_sections') {
        return skipped(input);
      }
    } else if (project.workflowRunId !== input.workflowRunId || project.parseStatus !== 'generating_sections') {
      return skipped(input);
    }
    const selected = selectGenerationTargets(project.tenderSpecJson.bidOutline, input.tenderId, input);
    if (!selected.ok) {
      await deps.projects.markSectionsFailed(input.tenderId, input.workflowRunId, selected.message);
      return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'sections_failed', errorMessage: selected.message };
    }
    await report(deps, input.tenderId, { step: 5, action: '同步章节目录', ai: false, thinking: null });
    await deps.projects.syncProjectSections(
      input.tenderId,
      input.workflowRunId,
      selected.nodes,
      selected.targets.map((item) => item.id),
    );
    const outcomes = await runPool(selected.targets, deps.env.step5.concurrency, (section) =>
      draftOne(input, deps, project.tenderSpecJson, section),
    );
    const existing = await deps.projects.listProjectSections(input.tenderId);
    const summary = buildSummary(selected.nodes, selected.targets, outcomes, existing);
    let objectKey: string | null = null;
    let snapshotError: string | null = null;
    try {
      objectKey = step5DraftObjectKey(input.tenderId);
      await report(deps, input.tenderId, { step: 5, action: '归档章节正文', ai: false, thinking: null });
      await deps.storage.putObject(
        objectKey,
        Buffer.from(JSON.stringify({ summary, drafts: outcomes.filter((item) => item.markdown) }, null, 2), 'utf8'),
        'application/json; charset=utf-8',
      );
    } catch (error) {
      objectKey = null;
      snapshotError = error instanceof Error && error.message ? error.message : '章节快照归档失败。';
    }
    if (summary.drafted === 0) {
      const message = summary.failed > 0 ? '章节正文没有生成成功。' : '没有可生成的章节。';
      await deps.projects.markSectionsFailed(input.tenderId, input.workflowRunId, message);
      return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'sections_failed', errorMessage: message, summary };
    }
    const saved = await deps.projects.markSectionsDrafted({
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      summary,
      objectKey,
      errorMessage: snapshotError,
    });
    if (!saved) {
      return skipped(input);
    }
    return {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      status: 'sections_drafted',
      errorMessage: snapshotError ?? undefined,
      summary,
    };
  } catch (error) {
    const notice = isDatabaseError(error) ? databaseFailureNotice(error) : null;
    const message = notice?.message ?? (error instanceof Error && error.message ? error.message : '章节正文生成失败。');
    await deps.projects.markSectionsFailed(input.tenderId, input.workflowRunId, message).catch(() => undefined);
    return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'sections_failed', errorMessage: message };
  }
}

export function step5DraftObjectKey(tenderId: string): string {
  return `tenders/${tenderId}/drafts/step5_sections_draft.json`;
}

interface DraftOutcome {
  sectionId: string;
  nodeId: string;
  title: string;
  status: 'drafted' | 'failed';
  version: number | null;
  wordCount: number;
  missingInfoHints: string[];
  coveredRequirementIds: string[];
  coveredScoringIds: string[];
  markdown?: string;
}

async function draftOne(
  input: GenerateSectionsInput,
  deps: GenerateSectionsDeps,
  spec: TenderSpecJson,
  section: FlatSection,
): Promise<DraftOutcome> {
  const base = {
    sectionId: section.id,
    nodeId: section.nodeId,
    title: section.title,
    coveredRequirementIds: [] as string[],
    coveredScoringIds: [] as string[],
  };
  try {
    await deps.projects.markSectionGenerating(section.id, input.tenderId, input.workflowRunId);
    await report(deps, input.tenderId, { step: 5, action: `撰写 ${readableSectionTitle(section.title)}`, ai: true, thinking: null });
    const pack = await assembleContext(deps, spec, section, input.instruction);
    const drafted = await writeSection(deps, section, pack);
    const built = await buildSectionTables(deps, spec, section, pack.tableHits);
    const content = finishMarkdown(section, pack, drafted, built);
    const saved = await deps.projects.saveSectionDraft({
      draftId: deps.createDraftId ? deps.createDraftId() : createDraftId(),
      projectId: input.tenderId,
      sectionId: section.id,
      sourceType: input.mode === 'chained' ? 'ai_step5_auto' : 'ai_step5_rerun',
      markdown: content.markdown,
      meta: content.meta,
      workflowRunId: input.workflowRunId,
      wordCount: content.wordCount,
    });
    if (!saved) {
      throw new Error('章节草稿没有写入。');
    }
    return {
      ...base,
      status: 'drafted',
      version: saved.version,
      wordCount: content.wordCount,
      missingInfoHints: content.meta.missingInfoHints,
      coveredRequirementIds: content.meta.coveredRequirementIds,
      coveredScoringIds: content.meta.coveredScoringIds,
      markdown: content.markdown,
    };
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '这一章生成失败。';
    await deps.projects.markSectionFailed(section.id, input.tenderId, input.workflowRunId, message).catch(() => undefined);
    return { ...base, status: 'failed', version: null, wordCount: 0, missingInfoHints: [message] };
  }
}

interface SectionContext {
  requirements: RequirementItem[];
  scoring: ScoringItem[];
  deviations: DeviationMatrix['items'];
  hits: RagflowHit[];
  tableHits: RagflowHit[];
  instruction?: string;
}

async function assembleContext(
  deps: GenerateSectionsDeps,
  spec: TenderSpecJson,
  section: FlatSection,
  instruction?: string,
): Promise<SectionContext> {
  const requirements = spec.requirements.filter((item) => section.mappedRequirementIds.includes(item.requirementId));
  const scoring = spec.scoringMatrix.items.filter((item) => section.mappedScoringIds.includes(item.itemId));
  const deviations = (spec.deviationMatrix?.items ?? []).filter((item) => section.mappedDeviationIds.includes(item.itemId));
  return {
    requirements,
    scoring,
    deviations,
    hits: await retrieveEvidence(deps, section, requirements),
    tableHits: await retrieveTableEvidence(deps, section),
    instruction,
  };
}

async function retrieveEvidence(
  deps: GenerateSectionsDeps,
  section: FlatSection,
  requirements: RequirementItem[],
): Promise<RagflowHit[]> {
  if (deps.env.ragflow.baseUrl === '' || deps.env.ragflow.apiKey === '') {
    return [];
  }
  const clauses = requirements.map((item) => item.summary.trim()).filter((item) => item !== '');
  if (clauses.length === 0) {
    return [];
  }
  try {
    const datasets = await deps.ragflow.listDatasets();
    const ids = selectTargetDatasetIds(datasets, clauseKind(section.title));
    const question = [section.title, section.writingGuidance, ...clauses].join(' ').slice(0, 300);
    const hits = await deps.ragflow.retrieve(question, ids, deps.env.step5.ragflowTopK);
    return groundedHits(hits, clauses, datasets);
  } catch {
    return [];
  }
}

async function retrieveTableEvidence(deps: GenerateSectionsDeps, section: FlatSection): Promise<RagflowHit[]> {
  const tables = section.requiredTables.filter((table) => table.rowSourceStrategy === 'from_ragflow_retrieval');
  if (tables.length === 0 || deps.env.ragflow.baseUrl === '' || deps.env.ragflow.apiKey === '') {
    return [];
  }
  try {
    const datasets = await deps.ragflow.listDatasets();
    const kind = tables.some((table) => table.tableType === 'personnel_list') ? 'personnel' : 'scoring';
    const ids = selectTargetDatasetIds(datasets, kind);
    const question = tables
      .map((table) => `${table.tableTitle} ${table.columns.join(' ')}`)
      .join(' ')
      .slice(0, 300);
    const hits = await deps.ragflow.retrieve(question, ids, deps.env.step5.ragflowTopK);
    return groundedHits(hits, [question], datasets);
  } catch {
    return [];
  }
}

function groundedHits(
  hits: RagflowHit[],
  clauses: string[],
  datasets: Array<{ id: string; name: string }>,
): RagflowHit[] {
  const names = new Map(datasets.map((item) => [item.id, item.name]));
  return hits.flatMap((hit) => {
    if (hit.score < EVIDENCE_MIN_SCORE) {
      return [];
    }
    const quote = clauses.map((clause) => focusKnowledgeQuote(clause, hit.quote)).find((item) => item !== '') ?? '';
    if (quote === '') {
      return [];
    }
    return [{ ...hit, quote, datasetName: names.get(hit.datasetId) || hit.datasetName }];
  });
}

async function writeSection(
  deps: GenerateSectionsDeps,
  section: FlatSection,
  pack: SectionContext,
): Promise<{ markdown: string; meta: SectionDraftMeta; fromModel: boolean }> {
  const heuristic = heuristicDraft(section, pack);
  if (!deps.completeSection && deps.env.summaryModel.provider === 'none') {
    return { ...heuristic, fromModel: false };
  }
  let lastError = '章节正文不合法';
  for (let attempt = 0; attempt <= deps.env.step5.maxRetries; attempt += 1) {
    const prompt = sectionPrompt(section, pack, attempt === 0 ? '' : lastError);
    try {
      const raw = await withTimeout(
        deps.completeSection ? deps.completeSection(prompt) : completeWithAgent(deps.env, prompt),
        deps.env.step5.timeoutMs,
      );
      const parsed = ModelSchema.parse(parseModelJson(sanitizeModelText(raw)));
      return {
        markdown: parsed.markdownContent,
        meta: {
          coveredRequirementIds: parsed.coveredRequirementIds,
          coveredScoringIds: parsed.coveredScoringIds,
          usedAttachmentRefIds: parsed.usedAttachmentRefIds,
          missingInfoHints: parsed.missingInfoHints,
          generatedTableCount: 0,
          pageRefPlaceholders: [],
          tableMissingWarnings: [],
        },
        fromModel: true,
      };
    } catch (error) {
      lastError = clipModelError(error);
      if (/超时|timeout/i.test(lastError)) {
        break;
      }
    }
  }
  return {
    markdown: heuristic.markdown,
    meta: {
      ...heuristic.meta,
      missingInfoHints: [`模型结果未通过校验，已按目录和已确认偏离生成底稿。`, ...heuristic.meta.missingInfoHints],
      generatedTableCount: 0,
      pageRefPlaceholders: [],
      tableMissingWarnings: [],
    },
    fromModel: false,
  };
}

async function buildSectionTables(
  deps: GenerateSectionsDeps,
  spec: TenderSpecJson,
  section: FlatSection,
  tableHits: RagflowHit[],
): Promise<BuiltTables> {
  const blocks: string[] = [];
  const pageRefPlaceholders: string[] = [];
  const tableMissingWarnings: string[] = [];
  const warnings: string[] = [];
  const projectId = section.id.slice(0, Math.max(0, section.id.length - section.nodeId.length - 1));
  const masterTableTitles = new Set(
    (spec.deliverables ?? []).flatMap((item) => item.templateSpec?.requiredTables.map((table) => table.title) ?? []),
  );
  for (const table of section.requiredTables) {
    if (masterTableTitles.has(table.tableTitle)) {
      continue;
    }
    if (table.rowSourceStrategy === 'from_deviation_matrix') {
      blocks.push(renderDeviationTable(table, spec));
      continue;
    }
    if (table.rowSourceStrategy === 'from_scoring_matrix') {
      const rendered = renderScoringTable(table, spec, projectId);
      blocks.push(rendered.markdown);
      pageRefPlaceholders.push(...rendered.placeholders);
      warnings.push(...rendered.warnings.filter((item) => !item.startsWith('{{')));
      continue;
    }
    const filled = await fillRagflowTable(deps, table, tableHits);
    blocks.push(filled.markdown);
    tableMissingWarnings.push(...filled.warnings.filter((item) => item.startsWith('{{MISSING:')));
    warnings.push(...filled.warnings.filter((item) => !item.startsWith('{{')));
  }
  return {
    markdown: blocks.join('\n\n'),
    count: blocks.length,
    pageRefPlaceholders: [...new Set(pageRefPlaceholders)],
    tableMissingWarnings: [...new Set(tableMissingWarnings)],
    warnings: uniqueText(warnings).slice(0, 10),
  };
}

async function fillRagflowTable(
  deps: GenerateSectionsDeps,
  table: RequiredTable,
  hits: RagflowHit[],
): Promise<{ markdown: string; warnings: string[] }> {
  const context = hits.map((hit) => hit.quote).filter((quote) => quote.trim() !== '').join('\n');
  if (context === '' || (!deps.completeSection && deps.env.summaryModel.provider === 'none')) {
    return emptyRagflowTable(table);
  }
  const prompt = [
    '严格按照给定表头列数与列名输出 Markdown 表格。',
    '仅填入检索上下文中明确存在的真实记录。',
    '缺失单元格填 - 或 {{MISSING:字段名}}，严禁编造金额、日期、人员姓名或证书编号。',
    `表名：${table.tableTitle}`,
    `表头：${table.columns.join(' | ')}`,
    '检索上下文：',
    context,
  ].join('\n');
  try {
    const raw = await withTimeout(
      deps.completeSection ? deps.completeSection(prompt) : completeTableWithAgent(deps.env, prompt),
      deps.env.step5.timeoutMs,
    );
    return groundRagflowTable(table, raw, context);
  } catch {
    return emptyRagflowTable(table);
  }
}

function finishMarkdown(
  section: FlatSection,
  pack: SectionContext,
  drafted: { markdown: string; meta: SectionDraftMeta },
  built: BuiltTables,
): { markdown: string; meta: SectionDraftMeta; wordCount: number } {
  let markdown = stripMarkdownTables(stripRepeatedTitle(drafted.markdown, section.title));
  const hints = [...drafted.meta.missingInfoHints];
  for (const item of pack.deviations) {
    const locked = lockedDeviation(item);
    if (locked && !markdown.includes(locked)) {
      markdown += `\n\n已确认偏离口径（不得改写）：${locked}`;
    }
  }
  const used = new Set(drafted.meta.usedAttachmentRefIds);
  for (const ref of section.attachmentRefs) {
    const refId = attachmentRefId(ref);
    const marker = `{{ATTACHMENT_REF:${refId}}}`;
    if (!markdown.includes(marker)) {
      markdown += `\n\n${marker}\n图注：${ref.label}（插图在后续步骤组装，这里只保留锚点）`;
    }
    used.add(refId);
  }
  for (const item of pack.requirements) {
    if (isMaterial(item) && !markdown.includes(item.requirementId) && !markdown.includes(item.summary)) {
      const hint = `待人工补充：实质性条款「${item.summary}」尚未写明响应`;
      markdown += `\n\n[${hint}]`;
      hints.push(hint);
    }
  }
  if (pack.hits.length === 0 && pack.requirements.length > 0 && !hints.some((item) => item.includes('待人工补充'))) {
    hints.push('未检索到企业依据，涉及资质编号、合同金额或人员证书需要人工补充。');
  }
  hints.push(...built.warnings);
  if (markdown.trim() === '') {
    markdown = '本章按目录要求用正文响应。';
  }
  if (built.markdown.trim() !== '') {
    markdown += `\n\n${built.markdown.trim()}`;
  }
  const meta: SectionDraftMeta = {
    coveredRequirementIds: drafted.meta.coveredRequirementIds.filter((id) => section.mappedRequirementIds.includes(id)),
    coveredScoringIds: drafted.meta.coveredScoringIds.filter((id) => section.mappedScoringIds.includes(id)),
    usedAttachmentRefIds: [...used].filter((id) => section.attachmentRefs.some((ref) => attachmentRefId(ref) === id)),
    missingInfoHints: uniqueText(hints).slice(0, 20).map((item) => item.slice(0, 80)),
    generatedTableCount: built.count,
    pageRefPlaceholders: built.pageRefPlaceholders,
    tableMissingWarnings: built.tableMissingWarnings,
  };
  const wordCount = markdown.replace(/\s/g, '').length;
  return { markdown, meta, wordCount };
}

function heuristicDraft(section: FlatSection, pack: SectionContext): { markdown: string; meta: SectionDraftMeta } {
  const lines = [`本章响应「${readableSectionTitle(section.title)}」。`, section.writingGuidance ? `编写要点：${section.writingGuidance}` : ''];
  for (const item of pack.requirements) {
    lines.push(`${isMaterial(item) ? '实质性条款' : '需求'} ${item.requirementId}：${item.summary}`);
  }
  for (const item of pack.scoring) {
    lines.push(`评分项 ${item.itemId}：${item.item}${item.maxScore === null ? '' : `，满分 ${item.maxScore} 分`}。${item.criteria}`);
  }
  for (const item of pack.deviations) {
    const locked = lockedDeviation(item);
    if (locked) {
      lines.push(`已确认偏离口径（不得改写）：${locked}`);
    }
  }
  for (const hit of pack.hits.slice(0, 3)) {
    lines.push(`企业依据：${hit.quote}`);
  }
  for (const ref of section.attachmentRefs) {
    lines.push(`{{ATTACHMENT_REF:${attachmentRefId(ref)}}}`, `图注：${ref.label}`);
  }
  if (pack.instruction) {
    lines.push(`补充要求：${pack.instruction}`);
  }
  const missing = pack.hits.length === 0 ? ['未检索到企业依据，涉及资质编号、合同金额或人员证书需要人工补充。'] : [];
  return {
    markdown: lines.filter(Boolean).join('\n\n'),
    meta: {
      coveredRequirementIds: pack.requirements.map((item) => item.requirementId),
      coveredScoringIds: pack.scoring.map((item) => item.itemId),
      usedAttachmentRefIds: section.attachmentRefs.map(attachmentRefId),
      missingInfoHints: missing,
      generatedTableCount: 0,
      pageRefPlaceholders: [],
      tableMissingWarnings: [],
    },
  };
}

const OptionsSchema = z.object({
  options: z.array(z.object({ markdownContent: z.string().min(1) })).min(1),
});

/** 检索一次，再让模型给出最多三条可选用的正文。 */
export async function proposeSectionOptions(
  spec: TenderSpecJson,
  section: FlatSection,
  deps: GenerateSectionsDeps,
): Promise<string[]> {
  const pack = await assembleContext(deps, spec, section, '给出三种不同写法。');
  if (!deps.completeSection && deps.env.summaryModel.provider === 'none') {
    return [heuristicDraft(section, pack).markdown];
  }
  const prompt = [
    '为这一章给出 3 条可选用的投标正文，写法要有区别。',
    '只返回 JSON：{"options":[{"markdownContent":"正文"}]}。不要重复章节标题。',
    '不得编造资质编号、合同金额或人员证书。',
    sectionPrompt(section, pack, '').replace(/^为这一章写投标正文。\n/, ''),
  ].join('\n');
  const raw = await withTimeout(
    deps.completeSection ? deps.completeSection(prompt) : completeWithAgent(deps.env, prompt),
    deps.env.step5.timeoutMs,
  );
  const parsed = parseModelJson(sanitizeModelText(raw));
  try {
    const options = OptionsSchema.parse(parsed).options
      .map((item) => item.markdownContent.trim())
      .filter((item) => item !== '');
    return [...new Set(options)].slice(0, 3);
  } catch {
    const one = ModelSchema.parse(parsed).markdownContent.trim();
    return one === '' ? [] : [one];
  }
}

function sectionPrompt(section: FlatSection, pack: SectionContext, previousError: string): string {
  const body = {
    sectionNumber: section.sectionNumber,
    title: readableSectionTitle(section.title),
    writingGuidance: section.writingGuidance,
    instruction: pack.instruction ?? '',
    requirements: pack.requirements.map((item) => ({
      id: item.requirementId,
      summary: item.summary,
      material: isMaterial(item),
    })),
    scoring: pack.scoring.map((item) => ({ id: item.itemId, item: item.item, maxScore: item.maxScore, criteria: item.criteria })),
    deviations: pack.deviations.map((item) => ({
      id: item.itemId,
      status: item.complianceStatus,
      lockedText: lockedDeviation(item) ?? item.suggestedResponse,
    })),
    evidence: pack.hits.map((hit) => hit.quote),
    attachments: section.attachmentRefs.map((ref) => ({ refId: attachmentRefId(ref), label: ref.label })),
  };
  const tableRule = section.requiredTables.length === 0
    ? '本章节招标文件未规定任何表格，请使用规范的层级标题与正文段落撰写，禁止输出 Markdown 表格。'
    : '本章需要插入招标文件规定的表格。请只写引导语和正文，禁止自己输出 Markdown 表格。';
  const retry = previousError === '' ? '' : `\n\n上一次没有通过校验：${previousError}。请只返回 JSON。`;
  return `为这一章写投标正文。\n${tableRule}\n${JSON.stringify(body)}${retry}`;
}

function matchSectionQuery(leaves: FlatSection[], query: string): FlatSection[] | string {
  const text = query.replace(/\s+/g, '');
  const quoted = [...text.matchAll(/《([^》]{1,80})》/g)].map((item) => item[1]?.trim() ?? '').filter((item) => item !== '');
  if (quoted.length > 0) {
    const found: FlatSection[] = [];
    for (const title of quoted) {
      const hits = leaves.filter((item) => item.title === title || item.title.includes(title));
      if (hits.length === 0) {
        return `没有找到章节：${title}`;
      }
      if (hits.length > 1) {
        return `「${title}」对应多个章节，请写得更具体。`;
      }
      const hit = hits[0];
      if (hit) {
        found.push(hit);
      }
    }
    return uniqueSections(found);
  }
  const named = leaves.filter((item) => item.title.length >= 2 && (text.includes(item.title) || item.title === text));
  if (named.length === 1) {
    return named;
  }
  if (named.length > 1 && named.every((item) => text.includes(item.title))) {
    return named;
  }
  if (named.length > 1) {
    return '匹配到多个章节，请写得更具体。';
  }
  const wantsChapter = /章|节/.test(text);
  const volumeQuery = text.replace(/^(?:重写|重新生成)/, '');
  const volumes = leaves.filter((item) => {
    const volume = (item.volumeName ?? '').replace(/\s/g, '');
    return volume !== '' && (text.includes(volume) || (volumeQuery !== '' && volume.includes(volumeQuery)));
  });
  if (!wantsChapter && volumes.length > 0) {
    return uniqueSections(volumes);
  }
  return `没有找到章节：${query}`;
}

function buildSummary(
  nodes: FlatSection[],
  targets: FlatSection[],
  outcomes: DraftOutcome[],
  existing: ProjectSectionRow[],
): SectionsSummary {
  const targetIds = new Set(targets.map((item) => item.id));
  const byId = new Map(outcomes.map((item) => [item.sectionId, item]));
  const stored = new Map(existing.map((item) => [item.id, item]));
  const leaves = nodes.filter((item) => item.isLeaf);
  const sections = leaves.map((leaf) => {
    const outcome = byId.get(leaf.id);
    if (outcome) {
      return {
        sectionId: leaf.id,
        nodeId: leaf.nodeId,
        title: leaf.title,
        status: outcome.status === 'drafted' ? 'drafted' as const : 'failed' as const,
        version: outcome.version,
        wordCount: outcome.wordCount,
        missingInfoHints: outcome.missingInfoHints,
      };
    }
    const row = stored.get(leaf.id);
    return {
      sectionId: leaf.id,
      nodeId: leaf.nodeId,
      title: leaf.title,
      status: 'skipped' as const,
      version: row?.latestVersion ?? null,
      wordCount: row?.wordCount ?? 0,
      missingInfoHints: [],
    };
  });
  const missing = sections.flatMap((item) => item.missingInfoHints);
  return {
    totalLeaves: leaves.length,
    drafted: sections.filter((item) => targetIds.has(item.sectionId) && item.status === 'drafted').length,
    failed: sections.filter((item) => item.status === 'failed').length,
    kept: sections.filter((item) => item.status === 'skipped').length,
    wordCount: sections.reduce((sum, item) => sum + item.wordCount, 0),
    missingInfoHints: uniqueText(missing).slice(0, 30),
    sections,
  };
}

function lockedDeviation(item: DeviationMatrix['items'][number]): string | null {
  if (item.complianceStatus !== 'negative_deviation' && item.complianceStatus !== 'positive_deviation') {
    return null;
  }
  const text = (item.finalResponseStrategy || item.suggestedResponse).trim();
  return text === '' ? null : text;
}

function isMaterial(item: RequirementItem): boolean {
  return /[★▲]|实质性|废标|否决/.test(`${item.summary} ${item.sourceQuote}`);
}

function clauseKind(title: string): ClauseKind {
  if (/人员|团队|项目经理|简历/.test(title)) {
    return 'personnel';
  }
  if (/商务|资格|资质|业绩|报价/.test(title)) {
    return 'scoring';
  }
  return 'requirement';
}

function stripRepeatedTitle(markdown: string, title: string): string {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripped = markdown.replace(new RegExp(`^\\s*#{1,6}\\s*${escaped}\\s*`), '').trim();
  return stripped === '' ? markdown.trim() : stripped;
}

function uniqueSections(items: FlatSection[]): FlatSection[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
    return true;
  });
}

function uniqueText(items: string[]): string[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const text = item.trim();
    if (text === '' || seen.has(text)) {
      return false;
    }
    seen.add(text);
    return true;
  });
}

async function runPool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const lanes = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        const item = items[index];
        if (item !== undefined) {
          results[index] = await worker(item);
        }
      }
    }),
  );
  return results;
}

async function completeWithAgent(env: TenderEnv, prompt: string): Promise<string> {
  const model = createOpenAICompatible({
    name: env.summaryModel.provider,
    baseURL: env.summaryModel.baseURL,
    apiKey: env.summaryModel.apiKey,
  }).chatModel(env.summaryModel.model);
  const agent = new Agent({
    id: 'bid-section-agent',
    name: '章节起草',
    instructions: SYSTEM_PROMPT,
    model,
  });
  const output = await agent.generate(prompt);
  return typeof output.text === 'string' ? output.text : '';
}

async function completeTableWithAgent(env: TenderEnv, prompt: string): Promise<string> {
  const model = createOpenAICompatible({
    name: env.summaryModel.provider,
    baseURL: env.summaryModel.baseURL,
    apiKey: env.summaryModel.apiKey,
  }).chatModel(env.summaryModel.model);
  const agent = new Agent({
    id: 'bid-table-agent',
    name: '表格填充',
    instructions: '只返回 Markdown 表格，不要解释。缺失单元格用 - 或 {{MISSING:字段名}}，不得编造金额、日期、人员姓名或证书编号。',
    model,
  });
  const output = await agent.generate(prompt);
  return typeof output.text === 'string' ? output.text : '';
}

async function report(deps: GenerateSectionsDeps, tenderId: string, progress: RunProgress): Promise<void> {
  await deps.projects.markProgress(tenderId, progress).catch(() => undefined);
}

function skipped(input: GenerateSectionsInput): GenerateSectionsOutput {
  return { tenderId: input.tenderId, workflowRunId: input.workflowRunId, status: 'skipped' };
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('章节生成超时')), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}
