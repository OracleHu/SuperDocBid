<!--
  文件：ChatPane.vue
  职责：以人为主、AI 为辅的标书工作台右侧面板，提供四大核心能力：
    1. 招标信息：上传招标书并提取基础信息、废标条款、评分点、文字要求与必附表格；
    2. 模板编辑：模板一律由操作人上传（不再生成模板），在左侧 SuperDoc 编辑器手工编写与保存；
    3. 知识库 / AI：主动检索 RAGFlow 知识库与证照，按需局部起草建议并由人确认插入光标处；
    4. 文档校验：对左侧编辑器当前最新 .docx 执行文字校验、评分点校验与表格项校验，并支持定位。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { SuperDocInstance } from '@superdoc/vue';
import {
  deleteBidTemplate,
  fetchBidTemplateDocx,
  fetchOriginalDocx,
  generateAssist,
  getLatestTender,
  getTenderParseStatus,
  knowledgeImageUrl,
  saveBidTemplateDocx,
  searchKnowledge,
  startRequirementsExtract,
  startTenderParse,
  updateTenderSpec,
  uploadBidTemplate,
  uploadTender,
  validateBidDocx,
  type AssistDraftResult,
  type DocxValidationReport,
  type KnowledgeDataset,
  type KnowledgeHit,
  type TenderParseStatus,
  type TenderRunProgress,
  type UploadedTemplateRecord,
} from '../api/tender';
import { toErrorMessage } from '../lib/errors';
import {
  captureEditorSelection,
  copyImageToClipboard,
  exportLiveDocx,
  insertImageAtCursor,
  insertTextAtCursor,
  locateTextInEditor,
  replaceSelectionInEditor,
  type CapturedSelection,
} from '../lib/superdoc-editor';

const props = defineProps<{
  threadId: string;
  editor: SuperDocInstance | null;
  editorRevision: number;
  activeDocumentId: string;
  activeDocumentTitle: string;
  activeDocumentViewOnly: boolean;
}>();

const emit = defineEmits<{
  'open-document': [payload: { id: string; title: string; file: File; viewOnly: boolean; activate?: boolean }];
  'reset-documents': [payload: { id: string; title: string; file: File; viewOnly: boolean }];
  'close-document': [id: string];
}>();

type WorkbenchTab = 'tender' | 'templates' | 'assist' | 'validate';
type ValidationSubTab = 'text' | 'scoring' | 'tables';
type ClauseFilter = 'all' | 'rules' | 'scoring' | 'requirements' | 'tables';

const activeTab = ref<WorkbenchTab>('tender');
const clauseFilter = ref<ClauseFilter>('all');
const validationTab = ref<ValidationSubTab>('text');

const tenderFileInput = ref<HTMLInputElement | null>(null);
const templateFileInput = ref<HTMLInputElement | null>(null);

const tenderId = ref<string | null>(null);
const uploadedTenderName = ref<string | null>(null);
const latestStatus = ref<TenderParseStatus | null>(null);
const liveProgress = ref<TenderRunProgress | null>(null);

const uploadingTender = ref(false);
const parsingTender = ref(false);
const uploadingTemplate = ref(false);
const savingTemplate = ref(false);
const toastMessage = ref<string | null>(null);
const errorMessage = ref<string | null>(null);

// 知识库查询状态
const KB_QUICK_QUERIES = ['营业执照', '资质证书', '业绩合同', '人员证书', '技术方案'];
const kbQuery = ref('');
const kbLoading = ref(false);
const kbConfigured = ref(true);
const kbMessage = ref<string | null>(null);
const kbDatasets = ref<KnowledgeDataset[]>([]);
const kbSelectedDatasetIds = ref<string[]>([]);
const kbHits = ref<KnowledgeHit[]>([]);
const kbImagesOnly = ref(false);
const imageBusyId = ref<string | null>(null);

const visibleKbHits = computed(() => (
  kbImagesOnly.value ? kbHits.value.filter((hit) => Boolean(hit.imageId)) : kbHits.value
));

// AI 局部起草状态
const assistClause = ref('');
const assistInstruction = ref('');
const assistUseKnowledge = ref(true);
const assistLoading = ref(false);
const assistResult = ref<AssistDraftResult | null>(null);
const assistDraftText = ref('');
const capturedSelection = ref<CapturedSelection | null>(null);
const hasCapturedText = computed(() => Boolean(capturedSelection.value && !capturedSelection.value.empty && capturedSelection.value.text !== ''));

// 三维文档校验状态
const validating = ref(false);
const validateUseAi = ref(false);
const validationReport = ref<DocxValidationReport | null>(null);

// 提取清单人工修正、勾选、删补状态
const savingSpec = ref(false);
const editingMeta = ref(false);
const metaDraft = ref({ projectName: '', tenderNo: '', bidDeadline: '' });
const expandedQuotes = ref<Record<string, boolean>>({});

type SpecEditorState =
  | { kind: 'rule'; id: string | null; summary: string; sectionTitle: string; sourceQuote: string }
  | { kind: 'scoring'; id: string | null; summary: string; maxScore: string; dimension: string; criteria: string; sectionTitle: string; sourceQuote: string }
  | { kind: 'requirement'; id: string | null; summary: string; category: string; sectionTitle: string; sourceQuote: string }
  | { kind: 'table'; id: string | null; tableTitle: string; tableType: string; isMandatory: boolean; columnsText: string; sourceEvidence: string };

const specEditor = ref<SpecEditorState | null>(null);

let pollToken = 0;
let pollTimer: number | undefined;
let toastTimer: number | undefined;

const summary = computed(() => latestStatus.value?.tenderSummary);
const clauses = computed(() => latestStatus.value?.clauses);
const templates = computed<UploadedTemplateRecord[]>(() => latestStatus.value?.templates ?? []);

const activeTemplateId = computed<string | null>(() => (
  props.activeDocumentId.startsWith('tpl:')
    ? props.activeDocumentId.slice('tpl:'.length)
    : null
));

const canEditActiveDoc = computed(() => Boolean(props.editor) && !props.activeDocumentViewOnly);

const parseStatusLabel = computed(() => {
  const status = latestStatus.value?.status;
  if (!status) {
    return null;
  }
  if (status === 'uploading' || status === 'parsing') {
    return '正在解析招标书…';
  }
  if (status === 'extracting_requirements') {
    return '正在提取要求、评分点与表格项…';
  }
  if (status === 'parsed') {
    return '解析完成，准备提取要求…';
  }
  if (status === 'parse_failed' || status === 'extract_failed') {
    return '提取失败';
  }
  return '基础信息与要求已就绪';
});

function showToast(message: string): void {
  toastMessage.value = message;
  errorMessage.value = null;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastMessage.value = null;
  }, 4500);
}

function showError(message: string): void {
  errorMessage.value = message;
}

function stopPolling(): void {
  pollToken += 1;
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
}

function docxFile(blob: Blob, title: string): File {
  const name = title.toLowerCase().endsWith('.docx') ? title : `${title}.docx`;
  return new File([blob], name, {
    type: blob.type || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function pollStatus(currentTenderId: string, token: number): Promise<void> {
  try {
    const status = await getTenderParseStatus(currentTenderId);
    if (token !== pollToken) {
      return;
    }
    latestStatus.value = status;
    if (status.lastValidation && !validationReport.value) {
      validationReport.value = status.lastValidation;
    }
    if (
      status.status === 'uploading'
      || status.status === 'parsing'
      || status.status === 'parsed'
      || status.status === 'extracting_requirements'
    ) {
      parsingTender.value = true;
      liveProgress.value = status.progress ?? {
        step: status.status === 'extracting_requirements' ? 2 : 1,
        action: status.status === 'extracting_requirements' ? '提取要求、评分点与表格项' : '解析招标书',
        ai: false,
        thinking: null,
      };
      pollTimer = window.setTimeout(() => {
        void pollStatus(currentTenderId, token);
      }, 1200);
      return;
    }

    parsingTender.value = false;
    liveProgress.value = null;
    if (status.status === 'parse_failed' || status.status === 'extract_failed') {
      showError(status.errorMessage ?? '招标书解析或提取失败。');
    } else if (status.status === 'requirements_extracted') {
      showToast('招标书基础信息与要求点提取完成，请上传应答模板开始编辑。');
    }
  } catch (error) {
    if (token !== pollToken) {
      return;
    }
    parsingTender.value = false;
    liveProgress.value = null;
    showError(toErrorMessage(error));
  }
}

function watchTender(nextTenderId: string): void {
  stopPolling();
  const token = pollToken;
  tenderId.value = nextTenderId;
  parsingTender.value = true;
  errorMessage.value = null;
  void pollStatus(nextTenderId, token);
}

function triggerTenderPicker(): void {
  tenderFileInput.value?.click();
}

function triggerTemplatePicker(): void {
  templateFileInput.value?.click();
}

async function handleTenderFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) {
    return;
  }
  if (!file.name.toLowerCase().endsWith('.docx')) {
    showError('招标书请选择 .docx 文件。');
    return;
  }
  uploadingTender.value = true;
  errorMessage.value = null;
  validationReport.value = null;
  stopPolling();
  try {
    uploadedTenderName.value = file.name;
    const uploaded = await uploadTender(file);
    emit('reset-documents', {
      id: 'tender-source',
      title: `招标书 · ${file.name}`,
      file,
      viewOnly: true,
    });
    activeTab.value = 'tender';
    showToast(`已上传招标书「${file.name}」，正在提取基础信息与要求点…`);
    watchTender(uploaded.tenderId);
  } catch (error) {
    showError(toErrorMessage(error));
  } finally {
    uploadingTender.value = false;
  }
}

async function reExtractTender(): Promise<void> {
  const current = tenderId.value;
  if (!current || parsingTender.value) {
    return;
  }
  errorMessage.value = null;
  try {
    if (latestStatus.value?.parsedObjectKey) {
      await startRequirementsExtract(current, { stopAfterStep2: true });
    } else {
      await startTenderParse(current, { forceReparse: true, stopAfterParse: false });
    }
    watchTender(current);
  } catch (error) {
    showError(toErrorMessage(error));
  }
}

async function openTenderSource(): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  try {
    const blob = await fetchOriginalDocx(current);
    const title = uploadedTenderName.value || '招标书.docx';
    emit('open-document', {
      id: 'tender-source',
      title: `招标书 · ${title}`,
      file: docxFile(blob, title),
      viewOnly: true,
      activate: true,
    });
  } catch (error) {
    showError(toErrorMessage(error));
  }
}

function toggleQuote(key: string): void {
  expandedQuotes.value = {
    ...expandedQuotes.value,
    [key]: !expandedQuotes.value[key],
  };
}

async function locateInTenderSource(quote?: string): Promise<void> {
  const keyword = (quote ?? '').trim().slice(0, 28);
  if (!keyword) {
    return;
  }
  if (props.activeDocumentId !== 'tender-source') {
    await openTenderSource();
    await new Promise((resolve) => window.setTimeout(resolve, 600));
  }
  const ok = await locateTextInEditor(props.editor, keyword);
  if (!ok) {
    showToast(`已打开招标书原件，可按 Ctrl+F 搜索「${keyword}」。`);
  }
}

function beginEditMeta(): void {
  metaDraft.value = {
    projectName: summary.value?.projectName ?? '',
    tenderNo: summary.value?.tenderNo ?? '',
    bidDeadline: summary.value?.bidDeadline ?? '',
  };
  editingMeta.value = true;
}

async function persistSpecPatch(patch: Parameters<typeof updateTenderSpec>[1], toast: string): Promise<void> {
  const current = tenderId.value;
  if (!current || savingSpec.value) {
    return;
  }
  savingSpec.value = true;
  errorMessage.value = null;
  try {
    const updated = await updateTenderSpec(current, patch);
    if (latestStatus.value) {
      latestStatus.value = {
        ...latestStatus.value,
        tenderSummary: updated.tenderSummary ?? latestStatus.value.tenderSummary,
        clauses: updated.clauses ?? latestStatus.value.clauses,
        counts: updated.counts ?? latestStatus.value.counts,
      };
    }
    showToast(toast);
  } catch (error) {
    showError(`保存修改失败：${toErrorMessage(error)}`);
  } finally {
    savingSpec.value = false;
  }
}

async function saveMetaEdit(): Promise<void> {
  await persistSpecPatch(
    {
      projectMeta: {
        projectName: metaDraft.value.projectName.trim() || null,
        tenderNo: metaDraft.value.tenderNo.trim() || null,
        bidDeadline: metaDraft.value.bidDeadline.trim() || null,
      },
    },
    '已更新项目基础信息。',
  );
  editingMeta.value = false;
}

function startAddSpecItem(kind: SpecEditorState['kind']): void {
  if (kind === 'rule') {
    specEditor.value = { kind: 'rule', id: null, summary: '', sectionTitle: '人工补充', sourceQuote: '' };
  } else if (kind === 'scoring') {
    specEditor.value = { kind: 'scoring', id: null, summary: '', maxScore: '', dimension: 'technical', criteria: '', sectionTitle: '人工补充', sourceQuote: '' };
  } else if (kind === 'requirement') {
    specEditor.value = { kind: 'requirement', id: null, summary: '', category: 'technical', sectionTitle: '人工补充', sourceQuote: '' };
  } else {
    specEditor.value = { kind: 'table', id: null, tableTitle: '', tableType: 'other', isMandatory: true, columnsText: '序号, 招标要求, 投标响应, 偏离说明', sourceEvidence: '' };
  }
}

function startEditRule(rule: NonNullable<TenderParseStatus['clauses']>['rules'][number]): void {
  specEditor.value = {
    kind: 'rule',
    id: rule.id,
    summary: rule.summary,
    sectionTitle: rule.sectionTitle ?? '',
    sourceQuote: rule.sourceQuote ?? '',
  };
}

function startEditScoring(score: NonNullable<TenderParseStatus['clauses']>['scoring'][number]): void {
  specEditor.value = {
    kind: 'scoring',
    id: score.id,
    summary: score.summary,
    maxScore: score.maxScore === null ? '' : String(score.maxScore),
    dimension: score.dimension ?? 'technical',
    criteria: score.criteria ?? '',
    sectionTitle: score.sectionTitle ?? '',
    sourceQuote: score.sourceQuote ?? '',
  };
}

function startEditRequirement(req: NonNullable<TenderParseStatus['clauses']>['requirements'][number]): void {
  specEditor.value = {
    kind: 'requirement',
    id: req.id,
    summary: req.summary,
    category: req.category,
    sectionTitle: req.sectionTitle ?? '',
    sourceQuote: req.sourceQuote ?? '',
  };
}

function startEditTable(table: NonNullable<NonNullable<TenderParseStatus['clauses']>['requiredTableDetails']>[number]): void {
  specEditor.value = {
    kind: 'table',
    id: table.tableId,
    tableTitle: table.tableTitle,
    tableType: table.tableType,
    isMandatory: table.isMandatory,
    columnsText: table.columns.join('，'),
    sourceEvidence: table.sourceEvidence ?? '',
  };
}

async function saveSpecEditor(): Promise<void> {
  const editor = specEditor.value;
  if (!editor) {
    return;
  }
  if (editor.kind === 'rule') {
    const text = editor.summary.trim();
    if (!text) {
      showError('废标条款内容不能为空。');
      return;
    }
    const list = [...(clauses.value?.rules ?? [])];
    const next = editor.id
      ? list.map((item) => item.id === editor.id ? { ...item, summary: text, sectionTitle: editor.sectionTitle, sourceQuote: editor.sourceQuote } : item)
      : [...list, { summary: text, severity: 'blocking', sectionTitle: editor.sectionTitle || '人工补充', sourceQuote: editor.sourceQuote, enabled: true }];
    await persistSpecPatch({ rules: next }, editor.id ? '已更新废标条款。' : '已新增废标条款。');
  } else if (editor.kind === 'scoring') {
    const text = editor.summary.trim();
    if (!text) {
      showError('评分点名称不能为空。');
      return;
    }
    const num = editor.maxScore.trim() === '' ? null : Number(editor.maxScore);
    const maxScore = num !== null && Number.isFinite(num) ? num : null;
    const list = [...(clauses.value?.scoring ?? [])];
    const next = editor.id
      ? list.map((item) => item.id === editor.id ? { ...item, summary: text, maxScore, dimension: editor.dimension, criteria: editor.criteria, sectionTitle: editor.sectionTitle, sourceQuote: editor.sourceQuote } : item)
      : [...list, { summary: text, maxScore, dimension: editor.dimension, criteria: editor.criteria, sectionTitle: editor.sectionTitle || '人工补充', sourceQuote: editor.sourceQuote, enabled: true }];
    await persistSpecPatch({ scoring: next }, editor.id ? '已更新评分点。' : '已新增评分点。');
  } else if (editor.kind === 'requirement') {
    const text = editor.summary.trim();
    if (!text) {
      showError('文字要求内容不能为空。');
      return;
    }
    const list = [...(clauses.value?.requirements ?? [])];
    const next = editor.id
      ? list.map((item) => item.id === editor.id ? { ...item, summary: text, category: editor.category, sectionTitle: editor.sectionTitle, sourceQuote: editor.sourceQuote } : item)
      : [...list, { summary: text, category: editor.category, sectionTitle: editor.sectionTitle || '人工补充', sourceQuote: editor.sourceQuote, enabled: true }];
    await persistSpecPatch({ requirements: next }, editor.id ? '已更新文字要求。' : '已新增文字要求。');
  } else {
    const title = editor.tableTitle.trim();
    if (!title) {
      showError('表格名称不能为空。');
      return;
    }
    const columns = editor.columnsText
      .split(/[,，、/|]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    const list = [...(clauses.value?.requiredTableDetails ?? [])];
    const next = editor.id
      ? list.map((item) => item.tableId === editor.id ? { ...item, tableTitle: title, tableType: editor.tableType, isMandatory: editor.isMandatory, columns, sourceEvidence: editor.sourceEvidence } : item)
      : [...list, { tableTitle: title, tableType: editor.tableType, isMandatory: editor.isMandatory, columns, sourceEvidence: editor.sourceEvidence, enabled: true }];
    await persistSpecPatch({ requiredTables: next }, editor.id ? '已更新表格要求。' : '已新增表格要求。');
  }
  specEditor.value = null;
}

async function toggleRuleEnabled(id: string): Promise<void> {
  const next = (clauses.value?.rules ?? []).map((item) =>
    item.id === id ? { ...item, enabled: item.enabled === false } : item,
  );
  await persistSpecPatch({ rules: next }, '已更新条款校验开关。');
}

async function deleteRule(id: string): Promise<void> {
  const next = (clauses.value?.rules ?? []).filter((item) => item.id !== id);
  await persistSpecPatch({ rules: next }, '已删除废标条款。');
}

async function toggleScoringEnabled(id: string): Promise<void> {
  const next = (clauses.value?.scoring ?? []).map((item) =>
    item.id === id ? { ...item, enabled: item.enabled === false } : item,
  );
  await persistSpecPatch({ scoring: next }, '已更新评分点校验开关。');
}

async function deleteScoring(id: string): Promise<void> {
  const next = (clauses.value?.scoring ?? []).filter((item) => item.id !== id);
  await persistSpecPatch({ scoring: next }, '已删除评分点。');
}

async function toggleRequirementEnabled(id: string): Promise<void> {
  const next = (clauses.value?.requirements ?? []).map((item) =>
    item.id === id ? { ...item, enabled: item.enabled === false } : item,
  );
  await persistSpecPatch({ requirements: next }, '已更新要求校验开关。');
}

async function deleteRequirement(id: string): Promise<void> {
  const next = (clauses.value?.requirements ?? []).filter((item) => item.id !== id);
  await persistSpecPatch({ requirements: next }, '已删除文字要求。');
}

async function toggleTableEnabled(tableId: string): Promise<void> {
  const next = (clauses.value?.requiredTableDetails ?? []).map((item) =>
    item.tableId === tableId ? { ...item, enabled: item.enabled === false } : item,
  );
  await persistSpecPatch({ requiredTables: next }, '已更新表格校验开关。');
}

async function deleteTable(tableId: string): Promise<void> {
  const next = (clauses.value?.requiredTableDetails ?? []).filter((item) => item.tableId !== tableId);
  await persistSpecPatch({ requiredTables: next }, '已删除表格项。');
}

async function handleTemplateFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) {
    return;
  }
  if (!file.name.toLowerCase().endsWith('.docx')) {
    showError('应答模板请选择 .docx 文件。');
    return;
  }
  errorMessage.value = null;

  // 若尚未上传招标书，直接本地打开到编辑器，不阻塞手工编辑
  const current = tenderId.value;
  if (!current) {
    emit('open-document', {
      id: `local-tpl-${Date.now()}`,
      title: file.name,
      file,
      viewOnly: false,
      activate: true,
    });
    activeTab.value = 'templates';
    showToast(`已在编辑器打开模板「${file.name}」。上传招标书后可关联校验。`);
    return;
  }

  uploadingTemplate.value = true;
  try {
    const saved = await uploadBidTemplate(current, file);
    if (latestStatus.value) {
      latestStatus.value = { ...latestStatus.value, templates: saved.templates };
    }
    emit('open-document', {
      id: `tpl:${saved.template.templateId}`,
      title: saved.template.name,
      file,
      viewOnly: false,
      activate: true,
    });
    activeTab.value = 'templates';
    showToast(`已上传并打开模板「${saved.template.name}」，可直接在左侧编辑。`);
  } catch (error) {
    showError(toErrorMessage(error));
  } finally {
    uploadingTemplate.value = false;
  }
}

async function openUploadedTemplate(tpl: UploadedTemplateRecord): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  try {
    const blob = await fetchBidTemplateDocx(current, tpl.templateId);
    emit('open-document', {
      id: `tpl:${tpl.templateId}`,
      title: tpl.name,
      file: docxFile(blob, tpl.filename),
      viewOnly: false,
      activate: true,
    });
  } catch (error) {
    showError(toErrorMessage(error));
  }
}

async function saveCurrentTemplate(): Promise<void> {
  const current = tenderId.value;
  const tplId = activeTemplateId.value;
  if (!current || !tplId || !props.editor || savingTemplate.value) {
    return;
  }
  const tpl = templates.value.find((item) => item.templateId === tplId);
  if (!tpl) {
    return;
  }
  savingTemplate.value = true;
  errorMessage.value = null;
  try {
    const blob = await exportLiveDocx(props.editor);
    const updated = await saveBidTemplateDocx(current, tplId, blob, tpl.filename);
    if (latestStatus.value) {
      latestStatus.value = {
        ...latestStatus.value,
        templates: templates.value.map((item) =>
          item.templateId === tplId
            ? { ...item, size: updated.size, updatedAt: updated.updatedAt }
            : item,
        ),
      };
    }
    showToast(`已保存「${tpl.name}」（${formatBytes(updated.size)}）。`);
  } catch (error) {
    showError(`保存失败：${toErrorMessage(error)}`);
  } finally {
    savingTemplate.value = false;
  }
}

async function removeUploadedTemplate(tpl: UploadedTemplateRecord): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  try {
    const result = await deleteBidTemplate(current, tpl.templateId);
    if (latestStatus.value) {
      latestStatus.value = { ...latestStatus.value, templates: result.templates };
    }
    emit('close-document', `tpl:${tpl.templateId}`);
    showToast(`已移除模板「${tpl.name}」。`);
  } catch (error) {
    showError(toErrorMessage(error));
  }
}

// ---------- 知识库查询 ----------

async function runKnowledgeSearch(overrideQuery?: string): Promise<void> {
  if (typeof overrideQuery === 'string') {
    kbQuery.value = overrideQuery;
  }
  const q = kbQuery.value.trim();
  kbLoading.value = true;
  kbMessage.value = null;
  errorMessage.value = null;
  try {
    const result = await searchKnowledge(q, {
      tenderId: tenderId.value ?? undefined,
      datasetIds: kbSelectedDatasetIds.value.length > 0 ? kbSelectedDatasetIds.value : undefined,
      topK: 8,
    });
    kbConfigured.value = result.configured;
    kbDatasets.value = result.datasets;
    kbHits.value = result.hits;
    kbMessage.value = result.message ?? (q !== '' && result.hits.length === 0 ? '未检索到相关记录，可尝试更换关键词。' : null);
  } catch (error) {
    showError(`知识库查询失败：${toErrorMessage(error)}`);
  } finally {
    kbLoading.value = false;
  }
}

function toggleDataset(id: string): void {
  if (kbSelectedDatasetIds.value.includes(id)) {
    kbSelectedDatasetIds.value = kbSelectedDatasetIds.value.filter((item) => item !== id);
  } else {
    kbSelectedDatasetIds.value = [...kbSelectedDatasetIds.value, id];
  }
}

function jumpToKnowledgeSearch(text: string): void {
  activeTab.value = 'assist';
  void runKnowledgeSearch(text.slice(0, 80));
}

function jumpToAiAssist(clauseText: string): void {
  activeTab.value = 'assist';
  assistClause.value = clauseText;
  if (!assistInstruction.value.trim()) {
    assistInstruction.value = '请针对该要求起草一段可直接插入应答书的正式响应内容';
  }
}

async function syncCapturedSelection(): Promise<void> {
  if (!canEditActiveDoc.value) {
    return;
  }
  const captured = await captureEditorSelection(props.editor);
  if (captured && (captured.selectionTarget || captured.text !== '')) {
    capturedSelection.value = captured;
  }
}

function handleDocumentSelectionChange(): void {
  const domSel = window.getSelection();
  const anchorNode = domSel?.anchorNode;
  const canvas = document.querySelector('.editor-canvas');
  if (canvas && anchorNode && canvas.contains(anchorNode)) {
    void syncCapturedSelection();
  }
}

async function runAssistDraft(mode: 'selection' | 'clause' = 'selection'): Promise<void> {
  if (assistLoading.value) {
    return;
  }
  await syncCapturedSelection();
  const selectedText = capturedSelection.value?.text ?? '';
  const clauseText = assistClause.value.trim();
  const instruction = assistInstruction.value.trim()
    || (mode === 'clause' && clauseText
      ? '请按当前招标要求起草一段可直接插入应答书的正式响应内容'
      : selectedText
        ? '请结合招标要求与企业知识库，对左侧选中的内容进行专业补充或改写'
        : '请起草一段可直接插入当前位置的标书应答建议');

  assistLoading.value = true;
  errorMessage.value = null;
  try {
    const result = await generateAssist({
      tenderId: tenderId.value ?? undefined,
      instruction,
      clauseText: clauseText || undefined,
      selectedText: selectedText || undefined,
      useKnowledge: assistUseKnowledge.value,
    });
    assistResult.value = result;
    assistDraftText.value = result.suggestion;
  } catch (error) {
    showError(`AI 辅助起草失败：${toErrorMessage(error)}`);
  } finally {
    assistLoading.value = false;
  }
}

function dismissAssistResult(): void {
  assistResult.value = null;
  assistDraftText.value = '';
}

async function insertIntoEditor(text: string): Promise<void> {
  if (!canEditActiveDoc.value) {
    showError('请先在左侧切换到可编辑的应答模板标签页，再执行插入。');
    return;
  }
  const ok = await insertTextAtCursor(props.editor, text, capturedSelection.value?.selectionTarget);
  if (ok) {
    showToast('已一键插入到编辑器当前光标位置。');
  } else {
    await copyText(text);
    showToast('未检测到光标位置，内容已复制到剪贴板，请直接 Ctrl+V 粘贴。');
  }
}

async function replaceSelectedInEditor(text: string): Promise<void> {
  if (!canEditActiveDoc.value) {
    showError('请先在左侧切换到可编辑的应答模板标签页，再执行替换。');
    return;
  }
  if (!hasCapturedText.value) {
    showError('请先在左侧编辑器选中一段文字或单元格内容，再执行替换。');
    return;
  }
  const ok = await replaceSelectionInEditor(props.editor, text, capturedSelection.value);
  if (ok) {
    capturedSelection.value = null;
    showToast('已用建议文本替换左侧选中内容。');
  } else {
    showError('未能直接替换原选区，可改用「一键插入」或复制后手动粘贴。');
  }
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制到剪贴板。');
  } catch {
    showError('复制失败，请手动选中复制。');
  }
}

async function copyKnowledgeImage(hit: KnowledgeHit): Promise<void> {
  if (!hit.imageId || imageBusyId.value) {
    return;
  }
  imageBusyId.value = hit.imageId;
  errorMessage.value = null;
  try {
    const ok = await copyImageToClipboard(knowledgeImageUrl(hit.imageId));
    if (ok) {
      showToast('已复制证照图片到剪贴板，可直接在编辑器按 Ctrl+V 粘贴。');
    } else {
      showError('当前浏览器不支持直接写入图片剪贴板，请点击「查看大图/下载」后插入。');
    }
  } catch (error) {
    showError(`复制图片失败：${toErrorMessage(error)}`);
  } finally {
    imageBusyId.value = null;
  }
}

async function insertImageIntoEditor(hit: KnowledgeHit): Promise<void> {
  if (!hit.imageId || imageBusyId.value) {
    return;
  }
  if (!canEditActiveDoc.value) {
    showError('请先在左侧切换到可编辑的应答模板标签页，再插入图片。');
    return;
  }
  imageBusyId.value = hit.imageId;
  errorMessage.value = null;
  try {
    const ok = await insertImageAtCursor(props.editor, knowledgeImageUrl(hit.imageId), {
      alt: hit.quote?.slice(0, 40) || hit.datasetName || '企业证照',
      title: hit.datasetName || '企业证照',
      savedTarget: capturedSelection.value?.selectionTarget,
    });
    if (ok) {
      showToast('已将证照图片插入到编辑器当前光标位置。');
      return;
    }
    const copied = await copyImageToClipboard(knowledgeImageUrl(hit.imageId)).catch(() => false);
    if (copied) {
      showToast('已复制证照图片到剪贴板，请在编辑器目标位置按 Ctrl+V 粘贴。');
    } else {
      showError('未能直接插入图片，请点击「查看大图/下载」手动插入。');
    }
  } catch (error) {
    showError(`插入图片失败：${toErrorMessage(error)}`);
  } finally {
    imageBusyId.value = null;
  }
}

// ---------- 三维文档校验 ----------

async function runDocumentValidation(): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    showError('请先上传招标书以提取核对基准（要求点、评分点与表格项）。');
    return;
  }
  if (validating.value) {
    return;
  }
  validating.value = true;
  errorMessage.value = null;
  try {
    let liveBlob: Blob | null = null;
    let filename = props.activeDocumentTitle || '应答书.docx';
    if (props.editor && !props.activeDocumentViewOnly) {
      liveBlob = await exportLiveDocx(props.editor);
    } else if (templates.value.length === 0) {
      showError('当前打开的是只读招标书，且尚未上传应答模板。请先上传模板或在编辑器中切换到应答文档。');
      return;
    }
    const report = await validateBidDocx(current, liveBlob, filename, {
      useAi: validateUseAi.value,
      templateId: activeTemplateId.value ?? templates.value[0]?.templateId,
    });
    validationReport.value = report;
    activeTab.value = 'validate';
    if (report.summary.errorCount > 0) {
      showToast(`校验完成：发现 ${report.summary.errorCount} 项错误，${report.summary.warningCount} 项提醒。`);
    } else if (report.summary.warningCount > 0) {
      showToast(`校验完成：无严重错误，有 ${report.summary.warningCount} 项提醒需要人工确认。`);
    } else {
      showToast('校验全部通过！');
    }
  } catch (error) {
    showError(`校验失败：${toErrorMessage(error)}`);
  } finally {
    validating.value = false;
  }
}

async function locateFinding(hint?: string): Promise<void> {
  if (!hint || !props.editor) {
    return;
  }
  const ok = await locateTextInEditor(props.editor, hint);
  if (!ok) {
    showToast(`未能自动定位，可在编辑器内按 Ctrl+F 搜索「${hint}」。`);
  }
}

function statusBadgeLabel(status: string): string {
  if (status === 'pass') {
    return '通过';
  }
  if (status === 'error') {
    return '缺失/错误';
  }
  return '需核对';
}

function scoringStatusLabel(status: string): string {
  if (status === 'pass') {
    return '已覆盖';
  }
  if (status === 'error') {
    return '疑似遗漏';
  }
  return '需人工复核';
}

function dimensionLabel(dim?: string): string {
  if (dim === 'technical') {
    return '技术';
  }
  if (dim === 'commercial') {
    return '商务';
  }
  if (dim === 'price') {
    return '报价';
  }
  return '其他';
}

async function resumeLatestTender(): Promise<void> {
  if (tenderId.value) {
    return;
  }
  try {
    const latest = await getLatestTender();
    if (!latest) {
      return;
    }
    const age = Date.now() - new Date(latest.updatedAt).getTime();
    if (!Number.isFinite(age) || age < 0 || age > 12 * 60 * 60 * 1000) {
      return;
    }
    uploadedTenderName.value = latest.filename;
    tenderId.value = latest.tenderId;
    const status = await getTenderParseStatus(latest.tenderId);
    latestStatus.value = status;
    if (status.lastValidation) {
      validationReport.value = status.lastValidation;
    }
    if (
      status.status === 'uploading'
      || status.status === 'parsing'
      || status.status === 'parsed'
      || status.status === 'extracting_requirements'
    ) {
      watchTender(latest.tenderId);
    }
  } catch {
    // 忽略初次加载时的网络/无项目错误
  }
}

watch(() => props.activeDocumentId, () => {
  capturedSelection.value = null;
});

watch(() => props.editorRevision, () => {
  void syncCapturedSelection();
});

onMounted(() => {
  document.addEventListener('selectionchange', handleDocumentSelectionChange);
  void resumeLatestTender();
  void runKnowledgeSearch('');
});

onBeforeUnmount(() => {
  document.removeEventListener('selectionchange', handleDocumentSelectionChange);
  stopPolling();
  window.clearTimeout(toastTimer);
});
</script>

<template>
  <aside class="chat-pane workbench-pane" aria-label="标书辅助工作台">
    <!-- 顶部主操作栏 -->
    <div class="chat-pane-header">
      <div class="chat-pane-title">
        <span class="status-dot is-ready" aria-hidden="true" />
        <div class="chat-pane-copy">
          <strong>标书辅助工作台</strong>
          <span>人为主控 · 模板上传 · 检索与校验</span>
        </div>
      </div>

      <div class="chat-pane-actions">
        <button
          type="button"
          class="upload-button"
          :disabled="uploadingTender"
          @click="triggerTenderPicker"
        >
          {{ uploadingTender ? '上传中…' : '上传招标书' }}
        </button>
        <button
          type="button"
          class="upload-button is-secondary"
          :disabled="uploadingTemplate"
          @click="triggerTemplatePicker"
        >
          {{ uploadingTemplate ? '上传中…' : '上传模板' }}
        </button>
        <input
          ref="tenderFileInput"
          type="file"
          accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          hidden
          @change="handleTenderFileChange"
        />
        <input
          ref="templateFileInput"
          type="file"
          accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          hidden
          @change="handleTemplateFileChange"
        />
      </div>
    </div>

    <!-- 当前招标书状态与提示 -->
    <div v-if="uploadedTenderName || toastMessage || errorMessage" class="chat-upload-bar">
      <span v-if="uploadedTenderName" class="document-chip" :title="uploadedTenderName">
        📄 {{ uploadedTenderName }}
      </span>
      <span v-if="parseStatusLabel" class="upload-status">{{ parseStatusLabel }}</span>
      <span v-if="toastMessage" class="wb-toast">{{ toastMessage }}</span>
      <span v-if="errorMessage" class="upload-error">{{ errorMessage }}</span>
    </div>

    <!-- 解析/提取进度 -->
    <div v-if="parsingTender && liveProgress" class="run-progress" aria-live="polite">
      <div class="run-progress-step">招标书提取中 · 步骤 {{ liveProgress.step }}/2</div>
      <div class="run-progress-action">{{ liveProgress.action }}</div>
      <div class="run-meter is-indeterminate" role="progressbar" aria-valuetext="进行中">
        <span class="run-meter-fill" />
      </div>
      <div v-if="liveProgress.ai && liveProgress.thinking" class="run-thinking">
        <div class="run-thinking-label">Thinking</div>
        <pre class="run-thinking-text">{{ liveProgress.thinking }}</pre>
      </div>
    </div>

    <!-- 4 大核心能力导航栏 -->
    <nav class="wb-tabs" role="tablist" aria-label="工作台能力切换">
      <button
        type="button"
        role="tab"
        :class="['wb-tab', { 'is-active': activeTab === 'tender' }]"
        :aria-selected="activeTab === 'tender'"
        @click="activeTab = 'tender'"
      >
        招标信息
      </button>
      <button
        type="button"
        role="tab"
        :class="['wb-tab', { 'is-active': activeTab === 'templates' }]"
        :aria-selected="activeTab === 'templates'"
        @click="activeTab = 'templates'"
      >
        模板编辑
        <span v-if="templates.length > 0" class="wb-tab-count">{{ templates.length }}</span>
      </button>
      <button
        type="button"
        role="tab"
        :class="['wb-tab', { 'is-active': activeTab === 'assist' }]"
        :aria-selected="activeTab === 'assist'"
        @click="activeTab = 'assist'"
      >
        知识库 / AI
      </button>
      <button
        type="button"
        role="tab"
        :class="['wb-tab', { 'is-active': activeTab === 'validate' }]"
        :aria-selected="activeTab === 'validate'"
        @click="activeTab = 'validate'"
      >
        文档校验
        <span
          v-if="validationReport && validationReport.summary.errorCount > 0"
          class="wb-tab-badge is-error"
        >
          {{ validationReport.summary.errorCount }}
        </span>
      </button>
    </nav>

    <!-- Tab 1：招标基础信息与要求清单 -->
    <section v-if="activeTab === 'tender'" class="wb-body">
      <div v-if="!tenderId" class="wb-empty-card">
        <h3>第一步：上传招标书</h3>
        <p>系统仅提取项目基础信息、废标条款、评分点、文字要求与必附表格，不自动生成模板或强行改写正文。</p>
        <button type="button" class="btn btn-primary" @click="triggerTenderPicker">上传招标书 (.docx)</button>
      </div>

      <template v-else>
        <article class="wb-card">
          <header class="wb-card-head">
            <strong>项目基础信息</strong>
            <div class="wb-inline-actions">
              <button type="button" class="wb-link" @click="openTenderSource">查看原件</button>
              <button v-if="!editingMeta" type="button" class="wb-link" @click="beginEditMeta">修正</button>
              <button type="button" class="wb-link" :disabled="parsingTender" @click="reExtractTender">重新提取</button>
            </div>
          </header>
          <div v-if="editingMeta" class="wb-edit-box">
            <label class="wb-field">
              <span>项目名称</span>
              <input v-model="metaDraft.projectName" type="text" class="wb-input" />
            </label>
            <label class="wb-field">
              <span>招标编号</span>
              <input v-model="metaDraft.tenderNo" type="text" class="wb-input" />
            </label>
            <label class="wb-field">
              <span>截止时间</span>
              <input v-model="metaDraft.bidDeadline" type="text" class="wb-input" />
            </label>
            <div class="wb-action-bar">
              <button type="button" class="btn btn-primary" :disabled="savingSpec" @click="saveMetaEdit">保存</button>
              <button type="button" class="btn" @click="editingMeta = false">取消</button>
            </div>
          </div>
          <dl v-else class="workflow-facts">
            <div><dt>项目名称</dt><dd>{{ summary?.projectName || '待提取 / 请人工核对' }}</dd></div>
            <div><dt>招标编号</dt><dd>{{ summary?.tenderNo || '待提取 / 请人工核对' }}</dd></div>
            <div><dt>截止时间</dt><dd>{{ summary?.bidDeadline || '待提取 / 请人工核对' }}</dd></div>
            <div><dt>章节数量</dt><dd>{{ summary?.sections?.length ?? 0 }} 章</dd></div>
          </dl>
        </article>

        <!-- 行内新增/修正表单 -->
        <article v-if="specEditor" class="wb-card wb-editor-card">
          <header class="wb-card-head">
            <strong>
              {{ specEditor.id ? '修正条目' : '人工补充条目' }}
              （{{ specEditor.kind === 'rule' ? '废标红线' : specEditor.kind === 'scoring' ? '评分点' : specEditor.kind === 'requirement' ? '文字要求' : '必附表格' }}）
            </strong>
          </header>
          <template v-if="specEditor.kind === 'rule'">
            <label class="wb-field">
              <span>废标条款内容</span>
              <textarea v-model="specEditor.summary" rows="2" class="wb-textarea" />
            </label>
            <label class="wb-field">
              <span>出处章节 / 原文摘录（可选）</span>
              <input v-model="specEditor.sectionTitle" type="text" class="wb-input" placeholder="章节名" />
              <textarea v-model="specEditor.sourceQuote" rows="2" class="wb-textarea" placeholder="招标书原文摘录" />
            </label>
          </template>
          <template v-else-if="specEditor.kind === 'scoring'">
            <label class="wb-field">
              <span>评分项名称</span>
              <input v-model="specEditor.summary" type="text" class="wb-input" />
            </label>
            <div class="wb-two-col">
              <label class="wb-field">
                <span>分值</span>
                <input v-model="specEditor.maxScore" type="number" step="0.5" class="wb-input" placeholder="如 10" />
              </label>
              <label class="wb-field">
                <span>维度</span>
                <select v-model="specEditor.dimension" class="wb-input">
                  <option value="technical">技术</option>
                  <option value="commercial">商务</option>
                  <option value="price">报价</option>
                  <option value="other">其他</option>
                </select>
              </label>
            </div>
            <label class="wb-field">
              <span>评分细则</span>
              <textarea v-model="specEditor.criteria" rows="2" class="wb-textarea" />
            </label>
            <label class="wb-field">
              <span>原文出处（可选）</span>
              <textarea v-model="specEditor.sourceQuote" rows="2" class="wb-textarea" placeholder="招标书原文摘录" />
            </label>
          </template>
          <template v-else-if="specEditor.kind === 'requirement'">
            <label class="wb-field">
              <span>要求内容</span>
              <textarea v-model="specEditor.summary" rows="2" class="wb-textarea" />
            </label>
            <label class="wb-field">
              <span>分类</span>
              <select v-model="specEditor.category" class="wb-input">
                <option value="technical">技术要求</option>
                <option value="commercial">商务要求</option>
                <option value="service">服务要求</option>
                <option value="personnel">资格/人员</option>
              </select>
            </label>
            <label class="wb-field">
              <span>原文出处（可选）</span>
              <textarea v-model="specEditor.sourceQuote" rows="2" class="wb-textarea" placeholder="招标书原文摘录" />
            </label>
          </template>
          <template v-else>
            <label class="wb-field">
              <span>表格名称</span>
              <input v-model="specEditor.tableTitle" type="text" class="wb-input" placeholder="如：技术偏离表 / 评分索引表" />
            </label>
            <label class="wb-field">
              <span>表格类型</span>
              <select v-model="specEditor.tableType" class="wb-input">
                <option value="deviation_tech">技术偏离/响应表</option>
                <option value="deviation_commercial">商务偏离/响应表</option>
                <option value="scoring_index">评分索引/自评表</option>
                <option value="personnel_list">人员一览表</option>
                <option value="equipment_list">设备清单表</option>
                <option value="qualification_list">资质/业绩一览表</option>
                <option value="other">其他表格</option>
              </select>
            </label>
            <label class="wb-field">
              <span>要求列头（用逗号或斜杠分隔）</span>
              <input v-model="specEditor.columnsText" type="text" class="wb-input" />
            </label>
            <label class="wb-checkbox">
              <input v-model="specEditor.isMandatory" type="checkbox" />
              <span>必附表格（缺失时报错误）</span>
            </label>
            <label class="wb-field">
              <span>招标书原文出处（可选）</span>
              <textarea v-model="specEditor.sourceEvidence" rows="2" class="wb-textarea" />
            </label>
          </template>
          <div class="wb-action-bar">
            <button type="button" class="btn btn-primary" :disabled="savingSpec" @click="saveSpecEditor">保存</button>
            <button type="button" class="btn" @click="specEditor = null">取消</button>
          </div>
        </article>

        <div class="wb-filter-row">
          <button type="button" :class="['wb-chip', { 'is-active': clauseFilter === 'all' }]" @click="clauseFilter = 'all'">全部</button>
          <button type="button" :class="['wb-chip', { 'is-active': clauseFilter === 'rules' }]" @click="clauseFilter = 'rules'">废标 {{ clauses?.ruleTotal ?? 0 }}</button>
          <button type="button" :class="['wb-chip', { 'is-active': clauseFilter === 'scoring' }]" @click="clauseFilter = 'scoring'">评分 {{ clauses?.scoringTotal ?? 0 }}</button>
          <button type="button" :class="['wb-chip', { 'is-active': clauseFilter === 'requirements' }]" @click="clauseFilter = 'requirements'">要求 {{ clauses?.requirementTotal ?? 0 }}</button>
          <button type="button" :class="['wb-chip', { 'is-active': clauseFilter === 'tables' }]" @click="clauseFilter = 'tables'">表格 {{ clauses?.requiredTableDetails?.length ?? 0 }}</button>
        </div>

        <p class="wb-subtext">勾选控制是否纳入最终校验，可随时修正、删除或补充，不阻塞左侧编辑。</p>

        <!-- 废标条款 -->
        <article v-if="clauseFilter === 'all' || clauseFilter === 'rules'" class="wb-card">
          <header class="wb-card-head">
            <strong>废标红线（{{ clauses?.ruleTotal ?? 0 }}）</strong>
            <button type="button" class="wb-link" @click="startAddSpecItem('rule')">+ 新增</button>
          </header>
          <p v-if="!clauses?.rules.length" class="wb-subtext">暂无废标条款，可点击右上角「+ 新增」手动补充。</p>
          <ul v-else class="wb-list">
            <li
              v-for="rule in clauses.rules"
              :key="rule.id"
              :class="['wb-item', { 'is-muted': rule.enabled === false }]"
            >
              <div class="wb-check-row">
                <input
                  type="checkbox"
                  :checked="rule.enabled !== false"
                  :disabled="savingSpec"
                  title="勾选表示纳入校验"
                  @change="toggleRuleEnabled(rule.id)"
                />
                <div class="wb-item-text">
                  <span class="wb-pill is-error">废标</span>
                  {{ rule.summary }}
                </div>
              </div>
              <div v-if="rule.sectionTitle || rule.sourceQuote" class="wb-source-box">
                <button type="button" class="wb-source-toggle" @click="toggleQuote(`rule:${rule.id}`)">
                  出处：{{ rule.sectionTitle || '招标书原文' }}
                  {{ expandedQuotes[`rule:${rule.id}`] ? '▾' : '▸' }}
                </button>
                <button
                  v-if="rule.sourceQuote"
                  type="button"
                  class="wb-link"
                  @click="locateInTenderSource(rule.sourceQuote)"
                >
                  定位原件
                </button>
                <p v-if="expandedQuotes[`rule:${rule.id}`] && rule.sourceQuote" class="wb-source-quote">
                  「{{ rule.sourceQuote }}」
                </p>
              </div>
              <div class="wb-item-actions">
                <button type="button" class="wb-link" @click="jumpToKnowledgeSearch(rule.summary)">查知识库</button>
                <button type="button" class="wb-link" @click="jumpToAiAssist(rule.summary)">AI 起草</button>
                <button type="button" class="wb-link" @click="startEditRule(rule)">修正</button>
                <button type="button" class="wb-link is-danger" :disabled="savingSpec" @click="deleteRule(rule.id)">删除</button>
              </div>
            </li>
          </ul>
        </article>

        <!-- 评分点 -->
        <article v-if="clauseFilter === 'all' || clauseFilter === 'scoring'" class="wb-card">
          <header class="wb-card-head">
            <strong>评分点清单（{{ clauses?.scoringTotal ?? 0 }}）</strong>
            <button type="button" class="wb-link" @click="startAddSpecItem('scoring')">+ 新增</button>
          </header>
          <p v-if="!clauses?.scoring.length" class="wb-subtext">暂无评分点，可点击右上角「+ 新增」手动补充。</p>
          <ul v-else class="wb-list">
            <li
              v-for="score in clauses.scoring"
              :key="score.id"
              :class="['wb-item', { 'is-muted': score.enabled === false }]"
            >
              <div class="wb-check-row">
                <input
                  type="checkbox"
                  :checked="score.enabled !== false"
                  :disabled="savingSpec"
                  title="勾选表示纳入评分点校验"
                  @change="toggleScoringEnabled(score.id)"
                />
                <div class="wb-item-text">
                  <span class="wb-pill is-info">{{ dimensionLabel(score.dimension) }}</span>
                  <span v-if="score.maxScore !== null" class="wb-pill is-warn">{{ score.maxScore }} 分</span>
                  <strong>{{ score.summary }}</strong>
                  <p v-if="score.criteria" class="wb-subtext">{{ score.criteria }}</p>
                </div>
              </div>
              <div v-if="score.sectionTitle || score.sourceQuote" class="wb-source-box">
                <button type="button" class="wb-source-toggle" @click="toggleQuote(`score:${score.id}`)">
                  出处：{{ score.sectionTitle || '招标书原文' }}
                  {{ expandedQuotes[`score:${score.id}`] ? '▾' : '▸' }}
                </button>
                <button
                  v-if="score.sourceQuote"
                  type="button"
                  class="wb-link"
                  @click="locateInTenderSource(score.sourceQuote)"
                >
                  定位原件
                </button>
                <p v-if="expandedQuotes[`score:${score.id}`] && score.sourceQuote" class="wb-source-quote">
                  「{{ score.sourceQuote }}」
                </p>
              </div>
              <div class="wb-item-actions">
                <button type="button" class="wb-link" @click="jumpToKnowledgeSearch(`${score.summary} ${score.criteria ?? ''}`)">查知识库</button>
                <button type="button" class="wb-link" @click="jumpToAiAssist(`${score.summary}（${score.maxScore ?? ''}分）：${score.criteria ?? ''}`)">AI 起草</button>
                <button type="button" class="wb-link" @click="startEditScoring(score)">修正</button>
                <button type="button" class="wb-link is-danger" :disabled="savingSpec" @click="deleteScoring(score.id)">删除</button>
              </div>
            </li>
          </ul>
        </article>

        <!-- 文字/实质性要求 -->
        <article v-if="clauseFilter === 'all' || clauseFilter === 'requirements'" class="wb-card">
          <header class="wb-card-head">
            <strong>文字与实质性要求（{{ clauses?.requirementTotal ?? 0 }}）</strong>
            <button type="button" class="wb-link" @click="startAddSpecItem('requirement')">+ 新增</button>
          </header>
          <p v-if="!clauses?.requirements.length" class="wb-subtext">暂无文字要求，可点击右上角「+ 新增」手动补充。</p>
          <ul v-else class="wb-list">
            <li
              v-for="req in clauses.requirements"
              :key="req.id"
              :class="['wb-item', { 'is-muted': req.enabled === false }]"
            >
              <div class="wb-check-row">
                <input
                  type="checkbox"
                  :checked="req.enabled !== false"
                  :disabled="savingSpec"
                  title="勾选表示纳入文字校验"
                  @change="toggleRequirementEnabled(req.id)"
                />
                <div class="wb-item-text">{{ req.summary }}</div>
              </div>
              <div v-if="req.sectionTitle || req.sourceQuote" class="wb-source-box">
                <button type="button" class="wb-source-toggle" @click="toggleQuote(`req:${req.id}`)">
                  出处：{{ req.sectionTitle || '招标书原文' }}
                  {{ expandedQuotes[`req:${req.id}`] ? '▾' : '▸' }}
                </button>
                <button
                  v-if="req.sourceQuote"
                  type="button"
                  class="wb-link"
                  @click="locateInTenderSource(req.sourceQuote)"
                >
                  定位原件
                </button>
                <p v-if="expandedQuotes[`req:${req.id}`] && req.sourceQuote" class="wb-source-quote">
                  「{{ req.sourceQuote }}」
                </p>
              </div>
              <div class="wb-item-actions">
                <button type="button" class="wb-link" @click="jumpToKnowledgeSearch(req.summary)">查知识库</button>
                <button type="button" class="wb-link" @click="jumpToAiAssist(req.summary)">AI 起草</button>
                <button type="button" class="wb-link" @click="startEditRequirement(req)">修正</button>
                <button type="button" class="wb-link is-danger" :disabled="savingSpec" @click="deleteRequirement(req.id)">删除</button>
              </div>
            </li>
          </ul>
        </article>

        <!-- 必附表格项 -->
        <article v-if="clauseFilter === 'all' || clauseFilter === 'tables'" class="wb-card">
          <header class="wb-card-head">
            <strong>招标书要求填写的表格（{{ clauses?.requiredTableDetails?.length ?? 0 }}）</strong>
            <button type="button" class="wb-link" @click="startAddSpecItem('table')">+ 新增</button>
          </header>
          <p v-if="!(clauses?.requiredTableDetails?.length)" class="wb-subtext">暂无必附表格项，可点击右上角「+ 新增」手动补充（如技术偏离表、评分索引表）。</p>
          <ul v-else class="wb-list">
            <li
              v-for="table in clauses.requiredTableDetails"
              :key="table.tableId || table.tableTitle"
              :class="['wb-item', { 'is-muted': table.enabled === false }]"
            >
              <div class="wb-check-row">
                <input
                  type="checkbox"
                  :checked="table.enabled !== false"
                  :disabled="savingSpec"
                  title="勾选表示纳入表格项校验"
                  @change="toggleTableEnabled(table.tableId)"
                />
                <div class="wb-item-text">
                  <span :class="['wb-pill', table.isMandatory ? 'is-error' : 'is-neutral']">
                    {{ table.isMandatory ? '必附' : '可选' }}
                  </span>
                  <strong>{{ table.tableTitle }}</strong>
                  <p v-if="table.columns.length > 0" class="wb-subtext">
                    列头：{{ table.columns.join(' / ') }}
                  </p>
                </div>
              </div>
              <div v-if="table.sourceEvidence" class="wb-source-box">
                <button type="button" class="wb-source-toggle" @click="toggleQuote(`tbl:${table.tableId}`)">
                  原文出处 {{ expandedQuotes[`tbl:${table.tableId}`] ? '▾' : '▸' }}
                </button>
                <button
                  type="button"
                  class="wb-link"
                  @click="locateInTenderSource(table.sourceEvidence)"
                >
                  定位原件
                </button>
                <p v-if="expandedQuotes[`tbl:${table.tableId}`]" class="wb-source-quote">
                  「{{ table.sourceEvidence }}」
                </p>
              </div>
              <div class="wb-item-actions">
                <button type="button" class="wb-link" @click="startEditTable(table)">修正</button>
                <button type="button" class="wb-link is-danger" :disabled="savingSpec" @click="deleteTable(table.tableId)">删除</button>
              </div>
            </li>
          </ul>
        </article>

        <!-- 格式说明 -->
        <article v-if="clauseFilter === 'all' && clauses?.formatNotes.length" class="wb-card">
          <header class="wb-card-head">
            <strong>格式与封装说明</strong>
          </header>
          <ul class="wb-plain-list">
            <li v-for="note in clauses.formatNotes" :key="note">{{ note }}</li>
          </ul>
        </article>
      </template>
    </section>

    <!-- Tab 2：模板上传与编辑 -->
    <section v-else-if="activeTab === 'templates'" class="wb-body">
      <article class="wb-card">
        <header class="wb-card-head">
          <strong>上传应答模板（不自动生成）</strong>
        </header>
        <p class="wb-subtext">
          所有应答书模板一律由操作人直接上传（可上传招标书自带格式，或公司自用标准模板），支持同时管理多份分册文档，在左侧 SuperDoc 编辑器手工编写、填表与排版。
        </p>
        <div class="wb-action-bar">
          <button
            type="button"
            class="btn btn-primary"
            :disabled="uploadingTemplate"
            @click="triggerTemplatePicker"
          >
            {{ uploadingTemplate ? '上传中…' : '上传模板 (.docx)' }}
          </button>
          <button
            v-if="activeTemplateId && canEditActiveDoc"
            type="button"
            class="btn"
            :disabled="savingTemplate"
            @click="saveCurrentTemplate"
          >
            {{ savingTemplate ? '保存中…' : '保存当前编辑' }}
          </button>
          <button
            v-if="tenderId && canEditActiveDoc"
            type="button"
            class="btn"
            @click="activeTab = 'validate'; runDocumentValidation()"
          >
            校验当前文档
          </button>
        </div>
      </article>

      <div v-if="templates.length === 0" class="wb-empty-card">
        <p>当前项目还没有上传模板。点击上方「上传模板 (.docx)」即可加载到左侧编辑器。</p>
      </div>

      <article v-for="tpl in templates" :key="tpl.templateId" class="wb-card">
        <header class="wb-card-head">
          <strong>{{ tpl.name }}</strong>
          <span :class="['wb-pill', activeTemplateId === tpl.templateId ? 'is-pass' : 'is-neutral']">
            {{ activeTemplateId === tpl.templateId ? '正在编辑' : formatBytes(tpl.size) }}
          </span>
        </header>
        <p class="wb-subtext">{{ tpl.filename }}</p>
        <div class="wb-action-bar">
          <button type="button" class="wb-link" @click="openUploadedTemplate(tpl)">打开编辑</button>
          <button
            v-if="activeTemplateId === tpl.templateId && canEditActiveDoc"
            type="button"
            class="wb-link"
            :disabled="savingTemplate"
            @click="saveCurrentTemplate"
          >
            保存修改
          </button>
          <button type="button" class="wb-link is-danger" @click="removeUploadedTemplate(tpl)">移除</button>
        </div>
      </article>
    </section>

    <!-- Tab 3：知识库查询与 AI 局部辅助 -->
    <section v-else-if="activeTab === 'assist'" class="wb-body">
      <article class="wb-card">
        <header class="wb-card-head">
          <strong>企业知识库查询（RAGFlow）</strong>
        </header>
        <form class="wb-search-row" @submit.prevent="runKnowledgeSearch()">
          <input
            v-model="kbQuery"
            type="text"
            class="wb-input"
            placeholder="输入关键词查询业绩、资质、技术方案、人员简历…"
          />
          <button type="submit" class="btn btn-primary" :disabled="kbLoading">
            {{ kbLoading ? '查询中…' : '查询' }}
          </button>
        </form>

        <div class="wb-quick-row">
          <button
            v-for="keyword in KB_QUICK_QUERIES"
            :key="keyword"
            type="button"
            class="wb-chip"
            @click="runKnowledgeSearch(keyword)"
          >
            {{ keyword }}
          </button>
          <label class="wb-checkbox wb-inline-check">
            <input v-model="kbImagesOnly" type="checkbox" />
            <span>仅看证照图片</span>
          </label>
        </div>

        <div v-if="kbDatasets.length > 0" class="wb-filter-row">
          <button
            v-for="ds in kbDatasets"
            :key="ds.id"
            type="button"
            :class="['wb-chip', { 'is-active': kbSelectedDatasetIds.includes(ds.id) }]"
            @click="toggleDataset(ds.id)"
          >
            {{ ds.name }}
          </button>
        </div>

        <p v-if="!kbConfigured || kbMessage" class="wb-subtext">{{ kbMessage }}</p>
        <p v-else-if="kbImagesOnly && kbHits.length > 0 && visibleKbHits.length === 0" class="wb-subtext">
          当前检索结果不含图片，可取消勾选「仅看证照图片」或搜索“营业执照 / 资质证书”。
        </p>

        <ul v-if="visibleKbHits.length > 0" class="wb-list">
          <li v-for="(hit, idx) in visibleKbHits" :key="hit.chunkId || idx" class="wb-item">
            <div class="wb-item-meta">
              <span class="wb-pill is-info">{{ hit.datasetName }}</span>
              <span v-if="hit.imageId" class="wb-pill is-warn">证照图片</span>
              <span class="wb-subtext">相关度 {{ Math.round(hit.score * 100) }}%</span>
            </div>
            <p v-if="hit.quote" class="wb-quote">{{ hit.quote }}</p>
            <div v-if="hit.imageId" class="wb-img-preview">
              <img :src="knowledgeImageUrl(hit.imageId)" alt="知识库证照图片" loading="lazy" />
              <div class="wb-item-actions">
                <button
                  type="button"
                  class="wb-link"
                  :disabled="imageBusyId === hit.imageId"
                  @click="insertImageIntoEditor(hit)"
                >
                  {{ imageBusyId === hit.imageId ? '插入中…' : '插入图片到光标处' }}
                </button>
                <button
                  type="button"
                  class="wb-link"
                  :disabled="imageBusyId === hit.imageId"
                  @click="copyKnowledgeImage(hit)"
                >
                  复制图片
                </button>
                <a :href="knowledgeImageUrl(hit.imageId)" target="_blank" rel="noopener" class="wb-link">查看大图/下载</a>
              </div>
            </div>
            <div v-if="hit.quote" class="wb-item-actions">
              <button type="button" class="wb-link" @click="insertIntoEditor(hit.quote)">插入文本到光标处</button>
              <button type="button" class="wb-link" @click="copyText(hit.quote)">复制文本</button>
            </div>
          </li>
        </ul>
      </article>

      <article class="wb-card">
        <header class="wb-card-head">
          <strong>AI 局部起草建议（人工确认，绝不静默改全文）</strong>
          <button v-if="canEditActiveDoc" type="button" class="wb-link" @click="syncCapturedSelection">读取选区</button>
        </header>

        <div v-if="hasCapturedText" class="wb-selection-bar">
          <div class="wb-selection-head">
            <span class="wb-pill is-info">已捕获左侧选区</span>
            <button type="button" class="wb-link" @click="capturedSelection = null">清除</button>
          </div>
          <p class="wb-selection-text">「{{ capturedSelection?.text.slice(0, 140) }}{{ (capturedSelection?.text.length ?? 0) > 140 ? '…' : '' }}」</p>
        </div>
        <p v-else class="wb-subtext">
          在左侧编辑器选中章节、空白段落或表格单元格，点击下方按钮生成建议草稿，再决定插入、替换或忽略。
        </p>

        <label class="wb-field">
          <span>参考招标条款 / 评分点（可选）</span>
          <textarea
            v-model="assistClause"
            rows="2"
            class="wb-textarea"
            placeholder="可从「招标信息」点 AI 起草自动带入，或手动粘贴要求原文"
          />
        </label>
        <label class="wb-field">
          <span>起草 / 改写指令（可选）</span>
          <textarea
            v-model="assistInstruction"
            rows="2"
            class="wb-textarea"
            placeholder="例如：结合我司情况写一段售后服务承诺，或润色当前编辑器选中的段落"
          />
        </label>
        <label class="wb-checkbox">
          <input v-model="assistUseKnowledge" type="checkbox" />
          <span>同时检索企业知识库作为事实参考并附引用来源</span>
        </label>
        <div class="wb-action-bar">
          <button
            type="button"
            class="btn btn-primary"
            :disabled="assistLoading"
            @click="runAssistDraft('selection')"
          >
            {{ assistLoading ? '生成建议中…' : 'AI 建议草稿' }}
          </button>
          <button
            v-if="assistClause.trim() !== ''"
            type="button"
            class="btn"
            :disabled="assistLoading"
            @click="runAssistDraft('clause')"
          >
            按当前要求生成一段
          </button>
        </div>

        <div v-if="assistResult" class="wb-assist-result">
          <p v-if="assistResult.notice" class="wb-subtext">{{ assistResult.notice }}</p>
          <label class="wb-field">
            <span>AI 建议文本（插入或替换前可直接微调）</span>
            <textarea v-model="assistDraftText" rows="5" class="wb-textarea wb-suggestion-edit" />
          </label>

          <!-- 引用来源 -->
          <div class="wb-ref-section">
            <strong class="wb-ref-title">
              引用来源（{{ assistResult.references.length }}）
            </strong>
            <p v-if="assistResult.references.length === 0" class="wb-subtext">
              本次未命中知识库片段，请人工核实文中具体参数与承诺。
            </p>
            <ul v-else class="wb-ref-list">
              <li v-for="(refItem, rIdx) in assistResult.references" :key="rIdx" class="wb-ref-item">
                <div class="wb-item-meta">
                  <span class="wb-pill is-info">{{ refItem.datasetName }}</span>
                  <span class="wb-subtext">相关度 {{ Math.round(refItem.score * 100) }}%</span>
                </div>
                <p class="wb-source-quote">「{{ refItem.quote }}」</p>
              </li>
            </ul>
          </div>

          <div class="wb-action-bar">
            <button type="button" class="btn btn-primary" @click="insertIntoEditor(assistDraftText)">
              一键插入
            </button>
            <button
              type="button"
              class="btn"
              :disabled="!hasCapturedText"
              :title="hasCapturedText ? '替换左侧当前选中的文本' : '请先在左侧编辑器选中一段文本'"
              @click="replaceSelectedInEditor(assistDraftText)"
            >
              替换选中
            </button>
            <button type="button" class="btn" @click="copyText(assistDraftText)">复制</button>
            <button type="button" class="wb-link is-danger" @click="dismissAssistResult">忽略</button>
          </div>
        </div>
      </article>
    </section>

    <!-- Tab 4：三维文档校验 -->
    <section v-else class="wb-body">
      <article class="wb-card">
        <header class="wb-card-head">
          <strong>应答书三维校验</strong>
        </header>
        <p class="wb-subtext">
          实时读取左侧编辑器当前文档（<strong>{{ activeDocumentTitle }}</strong>），对照招标书清单执行<strong>文字校验、评分点校验、表格项校验</strong>。
        </p>
        <label class="wb-checkbox">
          <input v-model="validateUseAi" type="checkbox" />
          <span>启用 AI 语义复核未命中的评分点（耗时稍长）</span>
        </label>
        <div class="wb-action-bar">
          <button
            type="button"
            class="btn btn-primary"
            :disabled="validating || !tenderId"
            @click="runDocumentValidation"
          >
            {{ validating ? '校验中…' : '立即校验当前文档' }}
          </button>
        </div>
      </article>

      <template v-if="validationReport">
        <!-- 总览统计 -->
        <div class="wb-stats">
          <div class="wb-stat is-error">
            <strong>{{ validationReport.summary.errorCount }}</strong>
            <span>错误/缺失</span>
          </div>
          <div class="wb-stat is-warn">
            <strong>{{ validationReport.summary.warningCount }}</strong>
            <span>需人工核对</span>
          </div>
          <div class="wb-stat is-pass">
            <strong>{{ validationReport.summary.passCount }}</strong>
            <span>通过项</span>
          </div>
          <div class="wb-stat">
            <strong>{{ validationReport.summary.scoringCovered }}/{{ validationReport.summary.scoringTotal }}</strong>
            <span>评分覆盖</span>
          </div>
        </div>

        <!-- 三大校验子维度切换 -->
        <div class="wb-filter-row">
          <button
            type="button"
            :class="['wb-chip', { 'is-active': validationTab === 'text' }]"
            @click="validationTab = 'text'"
          >
            文字校验 ({{ validationReport.textChecks.length }})
          </button>
          <button
            type="button"
            :class="['wb-chip', { 'is-active': validationTab === 'scoring' }]"
            @click="validationTab = 'scoring'"
          >
            评分点校验 ({{ validationReport.scoringChecks.length }})
          </button>
          <button
            type="button"
            :class="['wb-chip', { 'is-active': validationTab === 'tables' }]"
            @click="validationTab = 'tables'"
          >
            表格项校验 ({{ validationReport.tableChecks.length }})
          </button>
        </div>

        <!-- 1. 文字校验 -->
        <ul v-if="validationTab === 'text'" class="wb-list">
          <li v-for="item in validationReport.textChecks" :key="item.id" class="wb-card wb-check-item">
            <div class="wb-card-head">
              <span :class="['wb-pill', `is-${item.status}`]">{{ statusBadgeLabel(item.status) }}</span>
              <strong class="wb-check-title">{{ item.title }}</strong>
              <button
                v-if="item.locateHint && canEditActiveDoc"
                type="button"
                class="wb-link"
                @click="locateFinding(item.locateHint)"
              >
                定位
              </button>
            </div>
            <p class="wb-subtext">{{ item.detail }}</p>
          </li>
        </ul>

        <!-- 2. 评分点校验 -->
        <template v-else-if="validationTab === 'scoring'">
          <p v-if="validationReport.scoringChecks.length === 0" class="workflow-empty">
            招标书未提取到评分点清单。
          </p>
          <ul v-else class="wb-list">
            <li v-for="item in validationReport.scoringChecks" :key="item.itemId" class="wb-card wb-check-item">
              <div class="wb-card-head">
                <span :class="['wb-pill', `is-${item.status}`]">{{ scoringStatusLabel(item.status) }}</span>
                <strong class="wb-check-title">
                  {{ item.item }}
                  <span v-if="item.maxScore !== null">（{{ item.maxScore }}分）</span>
                </strong>
                <button
                  v-if="item.locateHint && canEditActiveDoc"
                  type="button"
                  class="wb-link"
                  @click="locateFinding(item.locateHint)"
                >
                  定位
                </button>
              </div>
              <div class="wb-item-meta">
                <span class="wb-pill is-neutral">{{ dimensionLabel(item.dimension) }}</span>
                <span class="wb-pill" :class="item.inScoringTable ? 'is-pass' : 'is-neutral'">
                  {{ item.inScoringTable ? (item.scoringTablePageOk ? '已入评分表' : '评分表页码待填') : '未入评分表' }}
                </span>
              </div>
              <p v-if="item.criteria" class="wb-subtext">细则：{{ item.criteria }}</p>
              <p class="wb-subtext">{{ item.detail }}</p>
            </li>
          </ul>
        </template>

        <!-- 3. 表格项校验 -->
        <template v-else>
          <p v-if="validationReport.tableChecks.length === 0" class="workflow-empty">
            文档中未检测到表格，招标书也未提取到必附表格清单。
          </p>
          <ul v-else class="wb-list">
            <li v-for="item in validationReport.tableChecks" :key="item.id" class="wb-card wb-check-item">
              <div class="wb-card-head">
                <span :class="['wb-pill', `is-${item.status}`]">{{ statusBadgeLabel(item.status) }}</span>
                <strong class="wb-check-title">{{ item.tableTitle }}</strong>
                <button
                  v-if="item.locateHint && canEditActiveDoc"
                  type="button"
                  class="wb-link"
                  @click="locateFinding(item.locateHint)"
                >
                  定位
                </button>
              </div>
              <div class="wb-item-meta">
                <span v-if="item.isMandatory" class="wb-pill is-error">必附表</span>
                <span class="wb-subtext" v-if="item.found">
                  {{ item.rowCount }} 行 × {{ item.columnCount }} 列
                  <template v-if="item.emptyCellCount > 0"> · 空单元格 {{ item.emptyCellCount }}</template>
                  <template v-if="item.placeholderCount > 0"> · 占位符 {{ item.placeholderCount }}</template>
                </span>
              </div>
              <p class="wb-subtext">{{ item.detail }}</p>
            </li>
          </ul>
        </template>
      </template>
    </section>
  </aside>
</template>
