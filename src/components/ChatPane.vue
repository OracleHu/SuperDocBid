<!--
  文件：ChatPane.vue
  职责：上传招标书，并按聊天里的说法执行工作流步骤。
  数据流：文件选择 → POST /api/tenders → 轮询 parse-status；
  「只执行步骤 N」或「从步骤 N 开始重新执行」→ 对应步骤。
  普通聊天仍交给原有 Copilot 工作流。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type { Message } from '@ag-ui/core';
import { CopilotChat, CopilotChatInput, useAgent } from '@copilotkit/vue/v2';
import type { CopilotChatLabels } from '@copilotkit/vue/v2';
import {
  abortBidOutline,
  chooseDeviationItem,
  chooseOutlineItem,
  fetchDeliverableDocx,
  getTenderParseStatus,
  startAttachmentAssembly,
  startBidExport,
  startBidOutline,
  startSectionGeneration,
  startDeviationReview,
  startRequirementsExtract,
  startTenderParse,
  submitDeviationDecision,
  uploadTender,
  type TenderDeliverable,
  type TenderParseStatus,
  type TenderRunProgress,
} from '../api/tender';
import { toErrorMessage } from '../lib/errors';
import { parseDeviationCommand } from '../../shared/deviation-command';
import {
  step1Result,
  step2Result,
  step3DraftResult,
  step3LockedResult,
  step4DraftResult,
  step4LockedResult,
  step5Result,
  step6Result,
  step7Result,
  stepAbortedResult,
  stepFailedResult,
} from '../../shared/workflow-timeline';
import {
  isStepRunnable,
  parseStepIntent,
  planStepRun,
  stepDefinition,
  stepLabel,
  type StepRunMode,
} from '../../shared/step-command';

defineProps<{
  threadId: string;
}>();

const labels = {
  chatInputPlaceholder: '输入消息',
  welcomeMessageText: '上传 DOCX 后会自动解析。',
  chatDisclaimerText: 'AI 可能会出错，请核对重要信息。',
  modalHeaderTitle: '标书分析助手',
} as unknown as Partial<CopilotChatLabels>;

type RunMode = 'upload' | StepRunMode;

const { agent } = useAgent({ agentId: 'default' });

const fileInput = ref<HTMLInputElement | null>(null);
const uploadedName = ref<string | null>(null);
const tenderId = ref<string | null>(null);
const uploading = ref(false);
const running = ref(false);
const uploadError = ref<string | null>(null);
const statusText = ref<string | null>(null);
const liveProgress = ref<TenderRunProgress | null>(null);
type RunMeter = { mode: 'determinate'; percent: number } | { mode: 'indeterminate' };
const reviewState = ref<NonNullable<TenderParseStatus['deviation']> | null>(null);
const outlineState = ref<NonNullable<TenderParseStatus['outline']> | null>(null);
const deliverables = ref<TenderDeliverable[]>([]);
const activeDeliverableId = ref<string | null>(null);
const activeDeliverable = computed(() =>
  deliverables.value.find((item) => item.deliverableId === activeDeliverableId.value) ?? deliverables.value[0] ?? null,
);
const emit = defineEmits<{
  'open-deliverable': [file: File];
}>();
const skippedIds = ref<string[]>([]);
const outlineSkippedIds = ref<string[]>([]);
const choosing = ref(false);
const uploadActivity = ref<{
  title: string;
  action: string;
  detail: string;
  meter: RunMeter | null;
} | null>(null);

const panelActivity = computed(() => {
  if (liveProgress.value) {
    return {
      title: null,
      action: liveProgress.value.action,
      detail: null as string | null,
      meter: meterForAction(liveProgress.value.action),
      ai: liveProgress.value.ai,
      thinking: liveProgress.value.thinking,
    };
  }
  if (uploadActivity.value) {
    return {
      title: uploadActivity.value.title,
      action: uploadActivity.value.action,
      detail: uploadActivity.value.detail,
      meter: uploadActivity.value.meter,
      ai: false,
      thinking: null,
    };
  }
  return null;
});

const pendingItems = computed(() =>
  (reviewState.value?.reviewItems ?? []).filter((item) => item.complianceStatus === 'pending_decision'),
);
const decisionItem = computed(() => {
  const pending = pendingItems.value;
  return pending.find((item) => !skippedIds.value.includes(item.itemId)) ?? pending[0] ?? null;
});
const decisionAllSkipped = computed(
  () =>
    pendingItems.value.length > 0 &&
    pendingItems.value.every((item) => skippedIds.value.includes(item.itemId)),
);
const outlineItems = computed(() => outlineState.value?.reviewItems ?? []);
const outlineItem = computed(() => {
  const pending = outlineItems.value;
  return pending.find((item) => !outlineSkippedIds.value.includes(item.itemId)) ?? pending[0] ?? null;
});
const outlineAllSkipped = computed(
  () =>
    outlineItems.value.length > 0 &&
    outlineItems.value.every((item) => outlineSkippedIds.value.includes(item.itemId)),
);
const outlineNeedsLock = computed(
  () => outlineState.value?.needsLock === true && outlineItems.value.length === 0,
);

function decisionSourceLabel(source: string): string {
  if (source === 'disqualification') {
    return '废标';
  }
  if (source === 'scoring') {
    return '评分';
  }
  return '需求';
}

const runMode = ref<RunMode>('upload');
const timelineMessageIds = ref<string[]>([]);
const lastTimelineMessageId = computed(
  () => timelineMessageIds.value[timelineMessageIds.value.length - 1] ?? null,
);
const workflowGearVisible = computed(
  () => running.value && runMode.value !== 'only' && lastTimelineMessageId.value !== null,
);
const workflowGearText = computed(() => {
  const progress = liveProgress.value;
  if (!progress) {
    return '工作流进行中';
  }
  const title = stepDefinition(progress.step)?.title ?? '';
  return title === ''
    ? '工作流进行中'
    : `工作流进行中 · 步骤${stepLabel(progress.step)} ${title}`;
});

let pollToken = 0;
let pollTimer: number | undefined;
let parsedHold = 0;
let extractHold = 0;
let confirmedHold = 0;
let attachmentHold = 0;
let sectionHold = 0;
let runFromStep = 1;
const noted = new Set<string>();

function openFilePicker(): void {
  fileInput.value?.click();
}

function stopPolling(): void {
  pollToken += 1;
  parsedHold = 0;
  extractHold = 0;
  confirmedHold = 0;
  attachmentHold = 0;
  sectionHold = 0;
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
}

function say(role: 'user' | 'assistant', content: string): string {
  const id = crypto.randomUUID();
  agent.value?.addMessage({
    id,
    role,
    content,
  } as Message);
  return id;
}

function clearWorkflowLog(): void {
  agent.value?.setMessages([]);
  timelineMessageIds.value = [];
  reviewState.value = null;
  outlineState.value = null;
  skippedIds.value = [];
  outlineSkippedIds.value = [];
}

function beginRun(fromStep: number): void {
  noted.clear();
  runFromStep = fromStep;
}

function note(key: string, text: string): void {
  if (noted.has(key)) {
    return;
  }
  noted.add(key);
  statusText.value = text;
  timelineMessageIds.value = [...timelineMessageIds.value, say('assistant', text)];
}

function meterForAction(action: string): RunMeter {
  const matched = /（\s*(\d+)\s*\/\s*(\d+)\s*）/.exec(action);
  if (!matched) {
    return { mode: 'indeterminate' };
  }
  const total = Number(matched[2]);
  if (!Number.isFinite(total) || total <= 0) {
    return { mode: 'indeterminate' };
  }
  const done = Number(matched[1]);
  return {
    mode: 'determinate',
    percent: Math.max(0, Math.min(100, Math.round((done / total) * 100))),
  };
}

function stepForRunningStatus(status: TenderParseStatus['status']): number | null {
  switch (status) {
    case 'parsing':
    case 'uploading':
      return 1;
    case 'extracting_requirements':
      return 2;
    case 'generating_deviation':
      return 3;
    case 'planning_bid_structure':
      return 4;
    case 'generating_sections':
      return 5;
    case 'assembling_attachments':
      return 6;
    case 'exporting_bid':
      return 7;
    default:
      return null;
  }
}

function showLiveProgress(progress: TenderRunProgress): void {
  liveProgress.value = progress;
  const title = stepDefinition(progress.step)?.title ?? '';
  statusText.value = `步骤${stepLabel(progress.step)} · ${title} · ${progress.action}`;
}

function gearFollowsMessage(messageId: string): boolean {
  return workflowGearVisible.value && messageId === lastTimelineMessageId.value;
}

function settle(failed: boolean): void {
  running.value = false;
  liveProgress.value = null;
  uploadActivity.value = null;
  if (failed) {
    uploadError.value = statusText.value;
    statusText.value = null;
  } else {
    uploadError.value = null;
  }
}

function progressMatchesStatus(status: TenderParseStatus['status'], step: number): boolean {
  if (step === 1) {
    return status === 'parsing' || status === 'uploading';
  }
  if (step === 2) {
    return status === 'extracting_requirements';
  }
  if (step === 3) {
    return status === 'generating_deviation';
  }
  if (step === 4) {
    return status === 'planning_bid_structure';
  }
  if (step === 5) {
    return status === 'generating_sections';
  }
  if (step === 6) {
    return status === 'assembling_attachments';
  }
  if (step === 7) {
    return status === 'exporting_bid';
  }
  return false;
}

function phaseOf(status: TenderParseStatus['status']): number {
  switch (status) {
    case 'parsed':
    case 'extracting_requirements':
    case 'extract_failed':
      return 1;
    case 'requirements_extracted':
    case 'generating_deviation':
    case 'deviation_failed':
      return 2;
    case 'awaiting_deviation_review':
      return 3;
    case 'deviation_confirmed':
    case 'planning_bid_structure':
      return 4;
    case 'awaiting_outline_review':
    case 'outline_failed':
      return 5;
    case 'outline_confirmed':
      return 6;
    case 'generating_sections':
    case 'sections_failed':
      return 7;
    case 'sections_drafted':
      return 8;
    case 'assembling_attachments':
    case 'attachments_failed':
      return 9;
    case 'attachments_ready':
      return 10;
    case 'exporting_bid':
      return 11;
    case 'completed':
    case 'export_failed':
      return 12;
    default:
      return 0;
  }
}

function recordTimeline(status: TenderParseStatus): void {
  const phase = phaseOf(status.status);
  if (runFromStep <= 1 && phase >= 1 && status.status !== 'parse_failed') {
    note(
      'step1',
      step1Result({
        projectName: status.tenderSummary?.projectName,
        sectionCount: status.tenderSummary?.sections.length ?? 0,
        needsManualReview: status.needsManualReview,
        errorMessage: status.status === 'parsed' ? status.errorMessage ?? undefined : undefined,
      }),
    );
  }
  if (runFromStep <= 2 && phase >= 2 && status.status !== 'extract_failed') {
    note(
      'step2',
      step2Result({
        requirementCount: status.counts?.requirementCount ?? 0,
        scoringCount: status.counts?.scoringCount ?? 0,
        disqualificationCount: status.counts?.disqualificationCount ?? 0,
      }),
    );
  }
  if (runFromStep <= 3 && status.status === 'awaiting_deviation_review') {
    const pending = status.deviation?.reviewItems?.filter((item) => item.complianceStatus === 'pending_decision').length
      ?? status.deviation?.pendingCount
      ?? 0;
    note(
      'step3-draft',
      step3DraftResult({
        total: status.deviation?.total ?? 0,
        negativeCount: status.deviation?.negativeCount ?? 0,
        pendingCount: pending,
        errorMessage: status.errorMessage ?? undefined,
      }),
    );
  }
  if (runFromStep <= 3 && phase >= 4 && status.status !== 'deviation_failed') {
    note(
      'step3-done',
      step3LockedResult({
        total: status.deviation?.total ?? 0,
        negativeCount: status.deviation?.negativeCount ?? 0,
      }),
    );
  }
  if (runFromStep <= 4 && status.status === 'awaiting_outline_review') {
    note(
      'step4-draft',
      step4DraftResult({
        reviewCount: status.outline?.reviewItems.length ?? 0,
        errorMessage: status.errorMessage ?? undefined,
      }),
    );
  }
  if (runFromStep <= 4 && status.status === 'outline_confirmed') {
    note(
      'step4-done',
      step4LockedResult({
        volumeCount: status.outline?.volumeCount ?? status.counts?.outlineVolumeCount ?? 0,
        sectionCount: status.outline?.sectionCount ?? status.counts?.outlineSectionCount ?? 0,
      }),
    );
  }
  if (runFromStep <= 5 && phase >= 8 && status.status !== 'sections_failed') {
    note(
      'step5',
      step5Result({
        drafted: status.sections?.drafted ?? status.counts?.sectionDraftedCount ?? 0,
        failed: status.sections?.failed ?? status.counts?.sectionFailedCount ?? 0,
        totalLeaves: status.sections?.totalLeaves ?? status.counts?.sectionTotalCount ?? 0,
      }),
    );
  }
  if (runFromStep <= 6 && phase >= 10 && status.status !== 'attachments_failed') {
    note(
      'step6-done',
      step6Result({
        totalCount: status.attachments?.totalCount ?? status.counts?.attachmentTotalCount ?? 0,
        readyCount: status.attachments?.readyCount ?? status.counts?.attachmentReadyCount ?? 0,
        missingCount: status.attachments?.missingCount ?? status.counts?.attachmentMissingCount ?? 0,
        needsCheckCount: status.attachments?.needsCheckCount ?? status.counts?.attachmentNeedsCheckCount ?? 0,
        missingTitles: status.attachments?.missingTitles,
      }),
    );
  }
  if (runFromStep <= 7 && status.status === 'completed') {
    note(
      'step7-done',
      step7Result({
        total: status.export?.deliverableCount ?? 0,
        passed: status.export?.passedCount ?? 0,
        warning: status.export?.warningCount ?? 0,
        failed: status.export?.failedCount ?? 0,
      }),
    );
  }
}

function readableCardText(text: string): string {
  return text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

function outlineKindLabel(kind: string): string {
  if (kind === 'constraint') {
    return '结构约束';
  }
  if (kind === 'attachment') {
    return '证照材料';
  }
  return '未覆盖';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function failStep(stepName: string, message: string): void {
  note(`fail-${stepName}`, stepFailedResult(stepName, message));
  settle(true);
}

async function pollStatus(currentTenderId: string, token: number): Promise<void> {
  try {
    const status = await getTenderParseStatus(currentTenderId);
    if (token !== pollToken) {
      return;
    }
    deliverables.value = status.export?.deliverables ?? [];
    activeDeliverableId.value = status.export?.activeDeliverableId ?? activeDeliverableId.value;
    recordTimeline(status);
    // 步骤一已经有结果后，上传卡的「开始解析」就过期了，不能再盖住后面的进度。
    if (phaseOf(status.status) >= 1) {
      uploadActivity.value = null;
    }
    const abortStepName = outlineState.value ? '步骤四' : reviewState.value ? '步骤三' : '当前标书';
    if (
      status.status === 'parsing' ||
      status.status === 'uploading' ||
      status.status === 'extracting_requirements' ||
      status.status === 'generating_deviation' ||
      status.status === 'planning_bid_structure' ||
      status.status === 'generating_sections' ||
      status.status === 'assembling_attachments' ||
      status.status === 'exporting_bid'
    ) {
      parsedHold = 0;
      extractHold = 0;
      confirmedHold = 0;
      attachmentHold = 0;
      sectionHold = 0;
      if (status.progress && progressMatchesStatus(status.status, status.progress.step)) {
        showLiveProgress(status.progress);
      } else {
        const activeStep = stepForRunningStatus(status.status);
        if (activeStep !== null && liveProgress.value?.step !== activeStep) {
          showLiveProgress({
            step: activeStep,
            action: '进行中',
            ai: false,
            thinking: null,
          });
        }
      }
      pollTimer = window.setTimeout(() => {
        void pollStatus(currentTenderId, token);
      }, 1000);
      return;
    }
    liveProgress.value = null;
    if (status.status === 'parsed') {
      if (runMode.value !== 'only' && parsedHold < 1) {
        parsedHold += 1;
        pollTimer = window.setTimeout(() => {
          void pollStatus(currentTenderId, token);
        }, 1000);
        return;
      }
      settle(false);
      return;
    }
    if (status.status === 'requirements_extracted') {
      if (runMode.value !== 'only' && extractHold < 1) {
        extractHold += 1;
        pollTimer = window.setTimeout(() => {
          void pollStatus(currentTenderId, token);
        }, 1000);
        return;
      }
      settle(false);
      return;
    }
    if (status.status === 'extract_failed') {
      failStep('步骤二', status.errorMessage ?? '步骤二提取失败。');
      return;
    }
    if (status.status === 'awaiting_deviation_review') {
      outlineState.value = null;
      reviewState.value = status.deviation ?? null;
      skippedIds.value = [];
      settle(false);
      return;
    }
    reviewState.value = null;
    if (status.status === 'deviation_confirmed') {
      if (runMode.value !== 'only' && confirmedHold < 1) {
        confirmedHold += 1;
        pollTimer = window.setTimeout(() => {
          void pollStatus(currentTenderId, token);
        }, 1000);
        return;
      }
      settle(false);
      return;
    }
    if (status.status === 'awaiting_outline_review') {
      outlineState.value = status.outline ?? null;
      outlineSkippedIds.value = [];
      settle(false);
      return;
    }
    outlineState.value = null;
    if (status.status === 'outline_confirmed') {
      settle(false);
      return;
    }
    if (status.status === 'sections_drafted') {
      if (runMode.value !== 'only' && sectionHold < 2) {
        sectionHold += 1;
        pollTimer = window.setTimeout(() => {
          void pollStatus(currentTenderId, token);
        }, 1000);
        return;
      }
      settle(false);
      return;
    }
    if (status.status === 'sections_failed') {
      failStep('步骤五', status.errorMessage ?? '章节正文生成失败。');
      return;
    }
    if (status.status === 'outline_failed') {
      failStep('步骤四', status.errorMessage ?? '目录规划失败。');
      return;
    }
    if (status.status === 'attachments_ready') {
      if (status.errorMessage?.includes('尚未绑定模板')) {
        say('assistant', status.errorMessage);
        settle(false);
        return;
      }
      if (runMode.value !== 'only' && attachmentHold < 2) {
        attachmentHold += 1;
        pollTimer = window.setTimeout(() => {
          void pollStatus(currentTenderId, token);
        }, 1000);
        return;
      }
      settle(false);
      return;
    }
    if (status.status === 'attachments_failed') {
      failStep('步骤六', status.errorMessage ?? '证照组装失败。');
      return;
    }
    if (status.status === 'completed') {
      settle(false);
      return;
    }
    if (status.status === 'export_failed') {
      failStep('步骤七', status.errorMessage ?? '应答书导出失败。');
      return;
    }
    if (status.status === 'aborted_by_user') {
      note('aborted', stepAbortedResult(abortStepName, status.errorMessage ?? '已终止当前标书。'));
      outlineState.value = null;
      settle(false);
      return;
    }
    if (status.status === 'deviation_failed') {
      failStep('步骤三', status.errorMessage ?? '偏离草案生成失败。');
      return;
    }
    failStep('步骤一', status.errorMessage ?? '解析失败。');
  } catch (error) {
    if (token !== pollToken) {
      return;
    }
    failStep('当前步骤', toErrorMessage(error));
  }
}

function watchTender(nextTenderId: string, message: string): void {
  stopPolling();
  const token = pollToken;
  tenderId.value = nextTenderId;
  running.value = true;
  uploadError.value = null;
  statusText.value = message;
  void pollStatus(nextTenderId, token);
}

async function handleFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';

  if (!file) {
    return;
  }

  const lowerName = file.name.toLowerCase();
  if (!lowerName.endsWith('.docx')) {
    const message = '请选择 .docx 文件。';
    uploadError.value = message;
    uploadActivity.value = {
      title: '上传招标书',
      action: '上传失败',
      detail: message,
      meter: null,
    };
    say('assistant', message);
    return;
  }

  uploadError.value = null;
  liveProgress.value = null;
  statusText.value = `正在上传 ${file.name}`;
  uploadActivity.value = {
    title: '上传招标书',
    action: '正在上传文件',
    detail: file.name,
    meter: { mode: 'determinate', percent: 0 },
  };
  runMode.value = 'upload';
  uploading.value = true;
  stopPolling();

  try {
    uploadedName.value = file.name;
    const uploaded = await uploadTender(file, (progress) => {
      if (progress.phase === 'saving') {
        statusText.value = `正在保存 ${file.name}`;
        uploadActivity.value = {
          title: '上传招标书',
          action: '正在写入存储',
          detail: `${file.name} · 文件已发送，正在保存`,
          meter: { mode: 'indeterminate' },
        };
        return;
      }
      const total = progress.total > 0 ? progress.total : file.size;
      const percent = total > 0 ? Math.min(100, Math.round((progress.loaded / total) * 100)) : 0;
      const detail = `${file.name} · 已发送 ${formatBytes(progress.loaded)} / ${formatBytes(total)}（${percent}%）`;
      statusText.value = `正在上传 ${file.name} ${percent}%`;
      uploadActivity.value = {
        title: '上传招标书',
        action: '正在上传文件',
        detail,
        meter: { mode: 'determinate', percent },
      };
    });
    const done = `上传完成：${file.name}。文件已保存，开始解析。`;
    statusText.value = done;
    uploadActivity.value = {
      title: '上传招标书',
      action: '上传完成',
      detail: `${file.name} · 已保存，开始解析`,
      meter: { mode: 'indeterminate' },
    };
    clearWorkflowLog();
    say('assistant', done);
    beginRun(1);
    watchTender(uploaded.tenderId, done);
  } catch (error) {
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    uploadActivity.value = {
      title: '上传招标书',
      action: '上传失败',
      detail: message,
      meter: null,
    };
    say('assistant', message);
  } finally {
    uploading.value = false;
  }
}

async function chooseCurrentItem(
  complianceStatus: 'compliant' | 'positive_deviation' | 'negative_deviation',
): Promise<void> {
  const item = decisionItem.value;
  const current = tenderId.value;
  if (!item || !current || choosing.value) {
    return;
  }
  choosing.value = true;
  uploadError.value = null;
  try {
    const result = await chooseDeviationItem(current, {
      itemId: item.itemId,
      complianceStatus,
    });
    skippedIds.value = skippedIds.value.filter((id) => id !== item.itemId);
    if (result.status === 'planning_bid_structure' || result.status === 'deviation_confirmed') {
      reviewState.value = null;
      note(
        'step3-done',
        step3LockedResult({
          total: result.deviation?.total ?? 0,
          negativeCount: result.deviation?.negativeCount ?? 0,
        }),
      );
      if (result.status === 'planning_bid_structure') {
        watchTender(current, '正在规划目录');
        return;
      }
      settle(false);
      return;
    }
    if (result.status === 'awaiting_deviation_review') {
      reviewState.value = result.deviation ?? reviewState.value;
      return;
    }
    say('assistant', result.errorMessage ?? '这一条没有保存。');
  } catch (error) {
    say('assistant', toErrorMessage(error));
  } finally {
    choosing.value = false;
  }
}

function skipCurrentItem(): void {
  const item = decisionItem.value;
  if (!item || choosing.value) {
    return;
  }
  if (!skippedIds.value.includes(item.itemId)) {
    skippedIds.value = [...skippedIds.value, item.itemId];
  }
}

async function runExtract(stopAfterStep2: boolean, pendingText: string, mode: StepRunMode): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  runMode.value = mode;
  uploadError.value = null;
  statusText.value = pendingText;
  beginRun(2);
  try {
    const accepted = await startRequirementsExtract(current, { stopAfterStep2 });
    watchTender(accepted.tenderId, pendingText);
  } catch (error) {
    running.value = false;
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    say('assistant', message);
  }
}

async function runDeviation(stopAfterStep3: boolean, pendingText: string, mode: StepRunMode): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  runMode.value = mode;
  uploadError.value = null;
  statusText.value = pendingText;
  beginRun(3);
  try {
    const accepted = await startDeviationReview(current, { stopAfterStep3 });
    watchTender(accepted.tenderId, pendingText);
  } catch (error) {
    running.value = false;
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    say('assistant', message);
  }
}

async function decideDeviation(
  decision: 'approved' | 'rejected',
  updates: Array<{ itemId: string; complianceStatus?: string; finalResponseStrategy?: string }>,
  stopAfterStep3: boolean,
  comment?: string,
): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  uploadError.value = null;
  try {
    const result = await submitDeviationDecision(current, {
      decision,
      updatedItems: updates,
      stopAfterStep3,
      comment,
    });
    running.value = false;
    if (result.status === 'aborted_by_user') {
      reviewState.value = null;
      note('aborted', stepAbortedResult('步骤三', result.errorMessage ?? '已终止当前标书。'));
      settle(false);
      return;
    }
    if (result.status === 'awaiting_deviation_review') {
      reviewState.value = result.deviation ?? reviewState.value;
      const left = result.deviation?.pendingCount ?? pendingItems.value.length;
      say('assistant', `还有 ${left} 条未选择。请在卡片上逐条决定，未选择的条目不会被一起确认。`);
      return;
    }
    if (result.status === 'planning_bid_structure' || result.status === 'deviation_confirmed') {
      reviewState.value = null;
      note(
        'step3-done',
        step3LockedResult({
          total: result.deviation?.total ?? 0,
          negativeCount: result.deviation?.negativeCount ?? 0,
        }),
      );
      if (result.status === 'planning_bid_structure') {
        watchTender(current, '正在规划目录');
        return;
      }
      settle(false);
      return;
    }
    say('assistant', result.errorMessage ?? '偏离表没有更新。');
  } catch (error) {
    running.value = false;
    say('assistant', toErrorMessage(error));
  }
}

async function runSections(pendingText: string, mode: StepRunMode): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  runMode.value = mode;
  uploadError.value = null;
  statusText.value = pendingText;
  beginRun(5);
  try {
    const accepted = await startSectionGeneration(current, { continueAfter: mode !== 'only' });
    watchTender(accepted.tenderId, pendingText);
  } catch (error) {
    running.value = false;
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    say('assistant', message);
  }
}

async function runAssemble(pendingText: string, mode: StepRunMode): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  runMode.value = mode;
  uploadError.value = null;
  statusText.value = pendingText;
  beginRun(6);
  try {
    const accepted = await startAttachmentAssembly(current, { continueAfter: mode !== 'only' });
    watchTender(accepted.tenderId, pendingText);
  } catch (error) {
    running.value = false;
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    say('assistant', message);
  }
}

async function runExport(pendingText: string, mode: StepRunMode): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  runMode.value = mode;
  uploadError.value = null;
  statusText.value = pendingText;
  beginRun(7);
  try {
    const accepted = await startBidExport(current, { mode: 'batch_export' });
    watchTender(accepted.tenderId, pendingText);
  } catch (error) {
    running.value = false;
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    say('assistant', message);
  }
}

async function openDeliverable(item: TenderDeliverable): Promise<void> {
  const current = tenderId.value;
  if (!current || !item.docxObjectKey) {
    return;
  }
  try {
    const blob = await fetchDeliverableDocx(current, item.deliverableId);
    activeDeliverableId.value = item.deliverableId;
    emit('open-deliverable', new File([blob], `${item.tabTitle}.docx`, { type: blob.type || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
  } catch (error) {
    say('assistant', toErrorMessage(error));
  }
}

async function refreshDeliverable(item: TenderDeliverable): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  try {
    const before = item.docVersion;
    await startBidExport(current, { mode: 'single_doc_refresh', deliverableId: item.deliverableId });
    say('assistant', `正在重新导出${item.tabTitle}。其他应答书保持原版本。`);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 2000));
      const status = await getTenderParseStatus(current);
      deliverables.value = status.export?.deliverables ?? deliverables.value;
      const next = deliverables.value.find((entry) => entry.deliverableId === item.deliverableId);
      if (next && next.docVersion > before) {
        activeDeliverableId.value = next.deliverableId;
        say('assistant', `${item.tabTitle}已更新到第 ${next.docVersion} 版。`);
        return;
      }
    }
  } catch (error) {
    say('assistant', toErrorMessage(error));
  }
}

async function runOutline(pendingText: string, mode: StepRunMode): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  runMode.value = mode;
  uploadError.value = null;
  statusText.value = pendingText;
  beginRun(4);
  try {
    const accepted = await startBidOutline(current, { continueAfter: mode !== 'only' });
    watchTender(accepted.tenderId, pendingText);
  } catch (error) {
    running.value = false;
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    say('assistant', message);
  }
}

async function chooseOutline(
  action:
    | 'keep'
    | 'drop'
    | 'place_technical'
    | 'place_commercial'
    | 'accept_gap'
    | 'accept_attachment'
    | 'reject_attachment'
    | 'lock',
): Promise<void> {
  const itemId = action === 'lock' ? 'OUTLINE-LOCK' : outlineItem.value?.itemId;
  const current = tenderId.value;
  if (!itemId || !current || choosing.value) {
    return;
  }
  choosing.value = true;
  uploadError.value = null;
  try {
    const result = await chooseOutlineItem(current, { itemId, action });
    outlineSkippedIds.value = outlineSkippedIds.value.filter((id) => id !== itemId);
    if (result.status === 'outline_confirmed' || result.status === 'generating_sections') {
      outlineState.value = null;
      note(
        'step4-done',
        step4LockedResult({
          volumeCount: result.outline?.volumeCount ?? 0,
          sectionCount: result.outline?.sectionCount ?? 0,
        }),
      );
      if (result.status === 'generating_sections') {
        running.value = true;
        watchTender(current, '正在生成章节正文');
        return;
      }
      settle(false);
      return;
    }
    if (result.status === 'awaiting_outline_review') {
      outlineState.value = result.outline ?? outlineState.value;
      return;
    }
    say('assistant', result.errorMessage ?? '这一条没有保存。');
  } catch (error) {
    say('assistant', toErrorMessage(error));
  } finally {
    choosing.value = false;
  }
}

function skipOutlineItem(): void {
  const item = outlineItem.value;
  if (!item || choosing.value) {
    return;
  }
  if (!outlineSkippedIds.value.includes(item.itemId)) {
    outlineSkippedIds.value = [...outlineSkippedIds.value, item.itemId];
  }
}

async function abortOutline(): Promise<void> {
  const current = tenderId.value;
  if (!current || choosing.value) {
    return;
  }
  choosing.value = true;
  try {
    const result = await abortBidOutline(current, '确认目录时终止当前标书');
    outlineState.value = null;
    note('aborted', stepAbortedResult('步骤四', result.errorMessage ?? '已终止当前标书。'));
    settle(false);
  } catch (error) {
    say('assistant', toErrorMessage(error));
  } finally {
    choosing.value = false;
  }
}

async function runParse(options: {
  forceReparse: boolean;
  stopAfterParse: boolean;
  mode: StepRunMode;
  pendingText: string;
}): Promise<void> {
  const current = tenderId.value;
  if (!current) {
    return;
  }
  running.value = true;
  runMode.value = options.mode;
  uploadError.value = null;
  statusText.value = options.pendingText;
  beginRun(1);
  try {
    const accepted = await startTenderParse(current, {
      forceReparse: options.forceReparse,
      stopAfterParse: options.stopAfterParse,
    });
    watchTender(accepted.tenderId, options.pendingText);
  } catch (error) {
    running.value = false;
    const message = toErrorMessage(error);
    statusText.value = null;
    uploadError.value = message;
    say('assistant', message);
  }
}

function clarifyReply(step: number | null): string {
  if (step) {
    const label = stepLabel(step);
    return `步骤${label}可以单独执行，也可以从这里开始重新执行工作流。请发送「只执行步骤${label}」，或「从步骤${label}开始重新执行」。`;
  }
  return '请说明是单独执行某一步，还是从某一步开始重新执行工作流。目前是步骤一到步骤七。例如：只执行步骤一，或从步骤一开始重新执行。';
}

function unavailableReply(step: number, mode: StepRunMode): string {
  const label = stepLabel(step);
  const title = stepDefinition(step)?.title ?? '';
  const action =
    mode === 'only'
      ? `只执行步骤${label}（${title}）`
      : `从步骤${label}（${title}）开始重新执行工作流`;
  return `已识别为${action}。这一步尚未接入，所以没有启动。`;
}

async function handleChatSubmit(
  value: string,
  forward: (text: string) => void,
): Promise<void> {
  const deviation = parseDeviationCommand(value);
  const intent = parseStepIntent(value);
  if (deviation.type === 'none' && intent.type === 'none') {
    forward(value);
    return;
  }

  say('user', value.trim());
  if (deviation.type !== 'none') {
    if (uploading.value || running.value) {
      say('assistant', '当前还有步骤在运行，请等它结束后再发送。');
      return;
    }
    if (!tenderId.value) {
      say('assistant', '请先上传招标书，再确认偏离表。');
      return;
    }
    if (deviation.type === 'clarify') {
      say('assistant', deviation.message);
      return;
    }
    if (deviation.type === 'rerun') {
      say('assistant', '正在重新生成偏离对照表…');
      await runDeviation(true, '正在重新生成偏离对照表…', 'only');
      return;
    }
    if (deviation.type === 'reject') {
      await decideDeviation('rejected', [], true, deviation.reason);
      return;
    }
    await decideDeviation(
      'approved',
      deviation.updates,
      !deviation.continueWorkflow,
      undefined,
    );
    return;
  }

  if (intent.type === 'none') {
    return;
  }
  if (uploading.value || running.value) {
    say('assistant', '当前还有步骤在运行，请等它结束后再发送。');
    return;
  }
  if (!tenderId.value) {
    say('assistant', '请先上传招标书，再指定要执行的步骤。');
    return;
  }
  if (intent.type === 'clarify') {
    say('assistant', clarifyReply(intent.step));
    return;
  }

  const plan = planStepRun(intent.step, intent.mode);
  if (!plan || !isStepRunnable(plan.step)) {
    say('assistant', unavailableReply(intent.step, intent.mode));
    return;
  }

  const label = stepLabel(plan.step);
  const title = stepDefinition(plan.step)?.title ?? '';
  const pendingText =
    plan.mode === 'only'
      ? `正在只执行步骤${label}：${title}…`
      : `正在从步骤${label}开始重新执行工作流…`;
  say('assistant', pendingText);
  if (plan.step === 2) {
    await runExtract(plan.mode === 'only', pendingText, plan.mode);
    return;
  }
  if (plan.step === 3) {
    await runDeviation(plan.mode === 'only', pendingText, plan.mode);
    return;
  }
  if (plan.step === 4) {
    await runOutline(pendingText, plan.mode);
    return;
  }
  if (plan.step === 5) {
    await runSections(pendingText, plan.mode);
    return;
  }
  if (plan.step === 6) {
    await runAssemble(pendingText, plan.mode);
    return;
  }
  if (plan.step === 7) {
    await runExport(pendingText, plan.mode);
    return;
  }
  await runParse({
    forceReparse: true,
    stopAfterParse: plan.toStep === plan.fromStep,
    mode: plan.mode,
    pendingText,
  });
}

onBeforeUnmount(() => {
  stopPolling();
});
</script>

<template>
  <aside class="chat-pane" aria-label="标书分析对话区">
    <div class="chat-pane-header">
      <div class="chat-pane-title">
        <span class="status-dot is-ready" aria-hidden="true" />
        <div class="chat-pane-copy">
          <strong>标书分析助手</strong>
          <span>上传 DOCX 后自动解析</span>
        </div>
      </div>

      <div class="chat-pane-actions">
        <button
          type="button"
          class="upload-button"
          :disabled="uploading"
          @click="openFilePicker"
        >
          {{ uploading ? '上传中…' : '上传招标书' }}
        </button>
        <input
          ref="fileInput"
          type="file"
          accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          hidden
          @change="handleFileChange"
        />
      </div>
    </div>

    <div v-if="uploadedName || statusText || uploadError" class="chat-upload-bar">
      <span
        v-if="uploadedName"
        class="document-chip"
        :title="uploadedName"
      >
        📄 {{ uploadedName }}
      </span>
      <span v-if="statusText" class="upload-status">{{ statusText }}</span>
      <span v-if="uploadError" class="upload-error">{{ uploadError }}</span>
    </div>

    <div v-if="panelActivity" class="run-progress" aria-live="polite">
      <div v-if="panelActivity.title" class="run-progress-step">{{ panelActivity.title }}</div>
      <div class="run-progress-action">{{ panelActivity.action }}</div>
      <div
        v-if="panelActivity.meter"
        class="run-meter"
        :class="{ 'is-indeterminate': panelActivity.meter.mode === 'indeterminate' }"
        role="progressbar"
        :aria-valuemin="panelActivity.meter.mode === 'determinate' ? 0 : undefined"
        :aria-valuemax="panelActivity.meter.mode === 'determinate' ? 100 : undefined"
        :aria-valuenow="panelActivity.meter.mode === 'determinate' ? panelActivity.meter.percent : undefined"
        :aria-valuetext="panelActivity.meter.mode === 'determinate' ? `${panelActivity.meter.percent}%` : '进行中'"
      >
        <span
          class="run-meter-fill"
          :style="panelActivity.meter.mode === 'determinate' ? { width: `${panelActivity.meter.percent}%` } : undefined"
        />
      </div>
      <div v-if="panelActivity.detail" class="run-progress-detail">{{ panelActivity.detail }}</div>
      <div v-if="panelActivity.ai" class="run-thinking">
        <div class="run-thinking-label">Thinking</div>
        <pre v-if="panelActivity.thinking" class="run-thinking-text">{{ panelActivity.thinking }}</pre>
      </div>
    </div>

    <section v-if="decisionItem" class="decision-card" aria-live="polite">
      <div class="decision-card-head">
        <div class="decision-card-kicker">
          待决策 · {{ decisionItem.itemId }} · 剩余 {{ pendingItems.length }} 条
        </div>
        <button
          type="button"
          class="decision-abort"
          :disabled="choosing"
          @click="decideDeviation('rejected', [], true, '逐条确认时终止当前标书')"
        >
          终止当前标书
        </button>
      </div>
      <h2>{{ decisionSourceLabel(decisionItem.source) }}<span v-if="decisionItem.clauseRef"> · {{ decisionItem.clauseRef }}</span></h2>
      <p v-if="decisionAllSkipped" class="decision-card-note">先跳过的条目都还没选。请先决定这一条。</p>
      <p><strong>招标要求</strong>{{ readableCardText(decisionItem.requirementSummary) }}</p>
      <p><strong>企业侧</strong>{{ readableCardText(decisionItem.companyCapabilitySummary) }}</p>
      <p><strong>建议</strong>{{ readableCardText(decisionItem.suggestedResponse) }}</p>
      <div class="decision-card-actions">
        <button type="button" :disabled="choosing" @click="chooseCurrentItem('compliant')">无偏离</button>
        <button type="button" :disabled="choosing" @click="chooseCurrentItem('positive_deviation')">正偏离</button>
        <button type="button" :disabled="choosing" @click="chooseCurrentItem('negative_deviation')">负偏离</button>
        <button type="button" class="is-quiet" :disabled="choosing" @click="skipCurrentItem">先跳过</button>
      </div>
    </section>

    <section v-else-if="outlineItem" class="decision-card" aria-live="polite">
      <div class="decision-card-head">
        <div class="decision-card-kicker">
          待确认 · {{ outlineKindLabel(outlineItem.kind) }} · {{ outlineItem.itemId }} · 剩余 {{ outlineItems.length }} 条
        </div>
        <button type="button" class="decision-abort" :disabled="choosing" @click="abortOutline">终止当前标书</button>
      </div>
      <h2>{{ outlineItem.title }}</h2>
      <p v-if="outlineAllSkipped" class="decision-card-note">先跳过的条目都还没选。请先决定这一条。</p>
      <p><strong>情况</strong>{{ outlineItem.detail }}</p>
      <p><strong>建议</strong>{{ outlineItem.suggestion }}</p>
      <div class="decision-card-actions">
        <template v-if="outlineItem.kind === 'constraint'">
          <button type="button" :disabled="choosing" @click="chooseOutline('keep')">保留本章</button>
          <button type="button" :disabled="choosing" @click="chooseOutline('drop')">删除本章</button>
        </template>
        <template v-else-if="outlineItem.kind === 'attachment'">
          <button type="button" :disabled="choosing" @click="chooseOutline('accept_attachment')">采用</button>
          <button type="button" :disabled="choosing" @click="chooseOutline('reject_attachment')">不采用</button>
        </template>
        <template v-else>
          <button type="button" :disabled="choosing" @click="chooseOutline('place_technical')">补入技术方案</button>
          <button type="button" :disabled="choosing" @click="chooseOutline('place_commercial')">补入商务文件</button>
          <button type="button" :disabled="choosing" @click="chooseOutline('accept_gap')">确认暂不写入</button>
        </template>
        <button type="button" class="is-quiet" :disabled="choosing" @click="skipOutlineItem">先跳过</button>
      </div>
    </section>

    <section v-else-if="outlineNeedsLock" class="decision-card" aria-live="polite">
      <div class="decision-card-head">
        <div class="decision-card-kicker">待确认 · 目录草案</div>
        <button type="button" class="decision-abort" :disabled="choosing" @click="abortOutline">终止当前标书</button>
      </div>
      <h2>确认锁定目录</h2>
      <p>没有需要逐条确认的结构、缺口或证照。</p>
      <p><strong>建议</strong>确认后锁定整份目录。步骤五尚未接入。</p>
      <div class="decision-card-actions">
        <button type="button" :disabled="choosing" @click="chooseOutline('lock')">确认锁定目录</button>
      </div>
    </section>

    <nav v-if="deliverables.length > 0" class="deliverable-tabs" aria-label="应答书">
      <button
        v-for="item in deliverables"
        :key="item.deliverableId"
        type="button"
        class="deliverable-tab"
        :class="{
          'is-active': item.deliverableId === activeDeliverable?.deliverableId,
          'is-warning': item.tabStatus === 'warning',
          'is-failed': item.tabStatus === 'failed',
        }"
        :disabled="!item.docxObjectKey"
        @click="openDeliverable(item)"
      >
        {{ item.tabTitle }}
      </button>
      <button
        v-if="activeDeliverable"
        type="button"
        class="deliverable-refresh"
        @click="refreshDeliverable(activeDeliverable)"
      >
        重新导出这一份
      </button>
    </nav>

    <div class="chat-panel-shell">
      <CopilotChat
        class="chat-panel"
        agent-id="default"
        :thread-id="threadId"
        :labels="labels"
      >
        <template #message-after="{ message }">
          <div
            v-if="message && gearFollowsMessage(message.id)"
            class="workflow-run"
            role="status"
          >
            <span class="workflow-run-rail" aria-hidden="true" />
            <span class="workflow-gear" aria-hidden="true">⚙</span>
            <span>{{ workflowGearText }}</span>
          </div>
        </template>
        <template #input="slotProps">
          <CopilotChatInput
            :model-value="slotProps.modelValue"
            :is-running="slotProps.isRunning"
            :mode="slotProps.inputMode"
            :tools-menu="slotProps.inputToolsMenu"
            positioning="static"
            show-disclaimer
            @update:model-value="slotProps.onUpdateModelValue"
            @submit-message="handleChatSubmit($event, slotProps.onSubmitMessage)"
            @stop="slotProps.onStop"
            @add-file="slotProps.onAddFile"
            @start-transcribe="slotProps.onStartTranscribe"
            @cancel-transcribe="slotProps.onCancelTranscribe"
            @finish-transcribe="slotProps.onFinishTranscribe"
            @finish-transcribe-with-audio="slotProps.onFinishTranscribeWithAudio"
          />
        </template>
      </CopilotChat>
    </div>
  </aside>
</template>
