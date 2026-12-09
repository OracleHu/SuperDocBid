<!--
  文件：WorkflowBoard.vue
  职责：按步骤展示当前执行位置和每步产物。docx 由父组件打开到 SuperDoc 标签。
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  type TenderDeliverable,
  type TenderParseStatus,
} from '../api/tender';

const props = defineProps<{
  status: TenderParseStatus | null;
  compact?: boolean;
}>();

const emit = defineEmits<{
  'open-source': [];
  'open-master': [deliverableId: string];
  'open-final': [deliverableId: string];
  'upload-master': [deliverableId: string, file: File];
  'replace-attachment': [refId: string, file: File];
  'refresh-final': [deliverableId: string];
  'open-segment': [segmentId: string];
  'assign-segment': [segmentId: string, deliverableId: string];
  'ignore-segment': [segmentId: string];
  'confirm-tail': [deliverableId: string];
}>();

type StageId = 'parse' | 'clauses' | 'deviation' | 'outline' | 'master' | 'sections' | 'attachments' | 'export';

const STAGES: Array<{ id: StageId; label: string; rank: number }> = [
  { id: 'parse', label: '解析', rank: 1 },
  { id: 'clauses', label: '条款', rank: 2 },
  { id: 'deviation', label: '偏离', rank: 3 },
  { id: 'outline', label: '目录', rank: 4 },
  { id: 'master', label: '母版', rank: 5 },
  { id: 'sections', label: '正文', rank: 6 },
  { id: 'attachments', label: '证照', rank: 7 },
  { id: 'export', label: '定稿', rank: 8 },
];

const picked = ref<StageId | null>(null);
const expanded = ref<Record<string, boolean>>({});
const masterInput = ref<HTMLInputElement | null>(null);
const imageInput = ref<HTMLInputElement | null>(null);
const pendingMasterId = ref<string | null>(null);
const pendingRefId = ref<string | null>(null);

watch(() => props.status?.tenderId, () => {
  picked.value = null;
  expanded.value = {};
});

function rankOf(status: TenderParseStatus['status'] | undefined): number {
  switch (status) {
    case 'uploading':
    case 'parsing':
    case 'parsed':
    case 'parse_failed':
      return 1;
    case 'extracting_requirements':
    case 'requirements_extracted':
    case 'extract_failed':
      return 2;
    case 'generating_deviation':
    case 'awaiting_deviation_review':
    case 'deviation_confirmed':
    case 'deviation_failed':
    case 'aborted_by_user':
      return 3;
    case 'planning_bid_structure':
    case 'awaiting_outline_review':
    case 'outline_failed':
      return 4;
    case 'outline_confirmed':
    case 'awaiting_template_review':
      return 5;
    case 'templates_ready':
      return 6;
    case 'generating_sections':
    case 'sections_drafted':
    case 'sections_failed':
      return 6;
    case 'assembling_attachments':
    case 'attachments_ready':
    case 'attachments_failed':
      return 7;
    case 'exporting_bid':
    case 'completed':
    case 'export_failed':
      return 8;
    default:
      return 0;
  }
}

const SETTLED_STATUSES = new Set<TenderParseStatus['status']>([
  'parsed',
  'requirements_extracted',
  'deviation_confirmed',
  'outline_confirmed',
  'templates_ready',
  'sections_drafted',
  'attachments_ready',
  'completed',
]);

const RUNNING_STATUSES = new Set<TenderParseStatus['status']>([
  'uploading',
  'parsing',
  'extracting_requirements',
  'generating_deviation',
  'planning_bid_structure',
  'generating_sections',
  'assembling_attachments',
  'exporting_bid',
]);

const FAILED_STATUSES = new Set<TenderParseStatus['status']>([
  'parse_failed',
  'extract_failed',
  'deviation_failed',
  'outline_failed',
  'sections_failed',
  'attachments_failed',
  'export_failed',
  'aborted_by_user',
]);

const currentRank = computed(() => rankOf(props.status?.status));
const currentStage = computed(() => STAGES.find((stage) => stage.rank === currentRank.value)?.id ?? 'parse');
const activeStage = computed(() => {
  const choice = picked.value;
  if (choice && reached(choice)) {
    return choice;
  }
  return currentRank.value > 0 ? currentStage.value : null;
});
const railOnly = computed(() => props.compact === true && activeStage.value === 'sections');

function reached(id: StageId): boolean {
  const stage = STAGES.find((item) => item.id === id);
  return Boolean(stage && currentRank.value >= stage.rank);
}

function stepKind(id: StageId): 'pending' | 'done' | 'current' {
  const stage = STAGES.find((item) => item.id === id);
  const status = props.status?.status;
  if (!stage || currentRank.value === 0 || stage.rank > currentRank.value) {
    return 'pending';
  }
  if (stage.rank < currentRank.value) {
    return 'done';
  }
  if (status && SETTLED_STATUSES.has(status)) {
    return 'done';
  }
  return 'current';
}

function stepClass(id: StageId): string[] {
  const kind = stepKind(id);
  const status = props.status?.status;
  return [
    'workflow-step',
    kind === 'done' ? 'is-done' : '',
    kind === 'done' && id === currentStage.value ? 'is-latest' : '',
    kind === 'current' ? 'is-current' : '',
    kind === 'current' && status && RUNNING_STATUSES.has(status) ? 'is-running' : '',
    kind === 'current' && status && FAILED_STATUSES.has(status) ? 'is-failed' : '',
    id === activeStage.value ? 'is-active' : '',
  ];
}

function stepTitle(id: StageId): string {
  const kind = stepKind(id);
  if (kind === 'pending') {
    return '未执行';
  }
  if (kind === 'done') {
    return '执行完';
  }
  const status = props.status?.status;
  if (status && FAILED_STATUSES.has(status)) {
    return '停在这一步';
  }
  if (status && RUNNING_STATUSES.has(status)) {
    return '正在执行';
  }
  return '待确认';
}

function selectStage(id: StageId): void {
  if (!reached(id)) {
    return;
  }
  picked.value = id;
}

function followCurrent(): void {
  picked.value = null;
}

function toggleList(key: string): void {
  expanded.value = { ...expanded.value, [key]: !expanded.value[key] };
}

function visible<T>(key: string, items: T[]): T[] {
  return expanded.value[key] ? items : items.slice(0, 6);
}

const summary = computed(() => props.status?.tenderSummary);
const clauses = computed(() => props.status?.clauses);
const volumes = computed(() => props.status?.outline?.volumes ?? []);
const deliverables = computed(() => props.status?.export?.deliverables ?? []);
const attachments = computed(() => props.status?.attachments?.items ?? []);

function volumeTypeLabel(value: string): string {
  if (value === 'technical') {
    return '技术';
  }
  if (value === 'commercial') {
    return '商务';
  }
  if (value === 'price') {
    return '报价';
  }
  return '其他';
}

function complianceLabel(value: string): string {
  if (value === 'compliant') {
    return '无偏离';
  }
  if (value === 'positive_deviation') {
    return '正偏离';
  }
  if (value === 'negative_deviation') {
    return '负偏离';
  }
  if (value === 'pending_decision') {
    return '待确认';
  }
  return value;
}

function masterState(item: TenderDeliverable): string {
  if (item.tabStatus === 'needs_check' || ((item.pendingCount ?? 0) > 0 && item.tailOrderConfirmed !== true)) {
    return '待确认';
  }
  if (item.legacyWithoutMaster) {
    return '沿用生成稿';
  }
  if (item.templateReady) {
    return '已就绪';
  }
  return '未绑定';
}

function finalState(item: TenderDeliverable): string {
  if (item.skipped) {
    return '已跳过';
  }
  if (item.docxObjectKey && item.tabStatus === 'warning') {
    return '已导出，有提示';
  }
  if (item.docxObjectKey && item.tabStatus === 'failed') {
    return '导出失败';
  }
  if (item.docxObjectKey) {
    return '已导出';
  }
  return '尚未导出';
}

function badge(id: StageId): number {
  if (id === 'deviation') {
    return props.status?.deviation?.pendingCount ?? 0;
  }
  if (id === 'outline') {
    const pending = props.status?.outline?.reviewItems.length ?? 0;
    return pending + (props.status?.outline?.needsLock ? 1 : 0);
  }
  if (id === 'master') {
    return deliverables.value.filter((item) => {
      const state = masterState(item);
      return state === '待确认' || state === '未绑定';
    }).length;
  }
  if (id === 'attachments') {
    return (props.status?.attachments?.missingCount ?? 0) + (props.status?.attachments?.needsCheckCount ?? 0);
  }
  if (id === 'export') {
    return props.status?.export?.hold?.skippedIds.length ?? deliverables.value.filter((item) => item.skipped).length;
  }
  return 0;
}

function pickMaster(deliverableId: string): void {
  pendingMasterId.value = deliverableId;
  masterInput.value?.click();
}

function onMasterFile(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  const deliverableId = pendingMasterId.value;
  pendingMasterId.value = null;
  if (!file || !deliverableId) {
    return;
  }
  emit('upload-master', deliverableId, file);
}

function pickImage(refId: string): void {
  pendingRefId.value = refId;
  imageInput.value?.click();
}

function onImageFile(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  const refId = pendingRefId.value;
  pendingRefId.value = null;
  if (!file || !refId) {
    return;
  }
  emit('replace-attachment', refId, file);
}

function attachmentLabel(status: string): string {
  if (status === 'ready') {
    return '已就绪';
  }
  if (status === 'missing') {
    return '缺失';
  }
  if (status === 'needs_check') {
    return '待查';
  }
  return '失败';
}
</script>

<template>
  <section class="workflow-board" :class="{ 'is-rail-only': railOnly }" aria-label="步骤产物">
    <div class="workflow-rail" role="tablist" aria-label="工作流步骤">
      <button
        v-for="stage in STAGES"
        :key="stage.id"
        type="button"
        role="tab"
        :class="stepClass(stage.id)"
        :title="stepTitle(stage.id)"
        :aria-selected="stage.id === activeStage"
        :disabled="!reached(stage.id)"
        @click="selectStage(stage.id)"
      >
        <span>{{ stage.label }}</span>
        <span v-if="badge(stage.id) > 0 && reached(stage.id)" class="workflow-badge">{{ badge(stage.id) }}</span>
      </button>
    </div>

    <button
      v-if="picked && picked !== currentStage"
      type="button"
      class="workflow-follow"
      @click="followCurrent"
    >
      回到当前步骤
    </button>

    <div v-if="!railOnly" class="workflow-panel">
      <p v-if="!status" class="workflow-empty">上传招标书后，这里显示执行到哪一步、每步产物，以及需要确认的项目。</p>

      <template v-else-if="activeStage === 'parse'">
        <p class="workflow-lead">步骤一产物是招标书原件和解析出的项目信息。</p>
        <dl class="workflow-facts">
          <div><dt>项目</dt><dd>{{ summary?.projectName || '解析后显示' }}</dd></div>
          <div><dt>编号</dt><dd>{{ summary?.tenderNo || '解析后显示' }}</dd></div>
          <div><dt>截止</dt><dd>{{ summary?.bidDeadline || '解析后显示' }}</dd></div>
          <div><dt>章节</dt><dd>{{ summary?.sections?.length ?? 0 }}</dd></div>
        </dl>
        <button type="button" class="workflow-link" @click="emit('open-source')">打开招标书</button>
      </template>

      <template v-else-if="activeStage === 'clauses'">
        <p class="workflow-lead">步骤二产物。报名缴费和时间联系方式不进正文。要改归类，重新执行步骤二。</p>
        <p v-if="!clauses" class="workflow-empty">这一步还没有产物。</p>
        <template v-else>
          <h3>需求 {{ clauses.requirementTotal }}</h3>
          <ul>
            <li v-for="item in visible('req', clauses.requirements)" :key="item.id">{{ item.summary }}</li>
          </ul>
          <button v-if="clauses.requirements.length > 6" type="button" class="workflow-more" @click="toggleList('req')">{{ expanded.req ? '收起' : '展开其余' }}</button>
          <h3>评分 {{ clauses.scoringTotal }}</h3>
          <ul>
            <li v-for="item in visible('score', clauses.scoring)" :key="item.id">{{ item.summary }}<span v-if="item.maxScore !== null"> · {{ item.maxScore }} 分</span></li>
          </ul>
          <h3>废标 {{ clauses.ruleTotal }}</h3>
          <ul>
            <li v-for="item in visible('rule', clauses.rules)" :key="item.id">{{ item.summary }}</li>
          </ul>
          <h3 v-if="clauses.requiredTables.length > 0">点名要填的表</h3>
          <ul v-if="clauses.requiredTables.length > 0">
            <li v-for="title in clauses.requiredTables" :key="title">{{ title }}</li>
          </ul>
          <h3 v-if="clauses.formatNotes.length > 0">格式说明</h3>
          <ul v-if="clauses.formatNotes.length > 0">
            <li v-for="note in clauses.formatNotes" :key="note">{{ note }}</li>
          </ul>
          <p v-if="clauses.procedureTotal + clauses.scheduleTotal + clauses.pendingTotal > 0" class="workflow-note">
            不进正文：报名缴费 {{ clauses.procedureTotal }}，时间联系 {{ clauses.scheduleTotal }}，待分类 {{ clauses.pendingTotal }}。
          </p>
        </template>
      </template>

      <template v-else-if="activeStage === 'deviation'">
        <p class="workflow-lead">步骤三产物。条款按无偏离锁定，不再逐条选择。</p>
        <p v-if="!status.deviation" class="workflow-empty">这一步还没有产物。</p>
        <template v-else>
          <p class="workflow-note">共 {{ status.deviation.total }} 条，待确认 {{ status.deviation.pendingCount }}，负偏离 {{ status.deviation.negativeCount }}。</p>
          <ul>
            <li v-for="item in visible('deviation', status.deviation.items ?? [])" :key="item.itemId">
              <span class="workflow-state">{{ complianceLabel(item.complianceStatus) }}</span>
              {{ item.requirementSummary }}
            </li>
          </ul>
          <button v-if="(status.deviation.items?.length ?? 0) > 6" type="button" class="workflow-more" @click="toggleList('deviation')">{{ expanded.deviation ? '收起' : '展开其余' }}</button>
        </template>
      </template>

      <template v-else-if="activeStage === 'outline'">
        <p class="workflow-lead">步骤四前半的分册和叶子章节。需要取舍的条目在下方卡片里确认，确认后锁定目录。</p>
        <p v-if="volumes.length === 0" class="workflow-empty">目录还没有生成。</p>
        <article v-for="volume in volumes" :key="volume.packageCode + volume.title" class="workflow-card">
          <header>
            <strong>{{ volume.title }}</strong>
            <span>{{ volume.packageCode }} · {{ volumeTypeLabel(volume.volumeType) }} · {{ volume.leafCount }} 章</span>
          </header>
          <ul>
            <li v-for="leaf in volume.leaves" :key="leaf">{{ leaf }}</li>
          </ul>
          <p v-if="volume.leafCount > volume.leaves.length" class="workflow-note">其余 {{ volume.leafCount - volume.leaves.length }} 章已计入这一册。</p>
        </article>
      </template>

      <template v-else-if="activeStage === 'master'">
        <p class="workflow-lead">步骤四后半的母版。招标书里拆出的格式切片会各占一个标签。正文直接在左侧文档里改。</p>
        <p v-if="(status.pendingSegments ?? []).filter((item) => !item.ignored).length > 0" class="workflow-note">
          待确认切片 {{ (status.pendingSegments ?? []).filter((item) => !item.ignored).length }}。对不上的不会自动塞进第一册。
        </p>
        <article
          v-for="segment in (status.pendingSegments ?? []).filter((item) => !item.ignored)"
          :key="segment.id"
          class="workflow-card"
        >
          <header>
            <strong>{{ segment.volumeTitle || segment.id }}</strong>
            <span class="workflow-state">待确认</span>
          </header>
          <div class="workflow-actions">
            <button v-if="segment.objectKey" type="button" @click="emit('open-segment', segment.id)">打开切片</button>
            <button
              v-for="item in deliverables"
              :key="item.deliverableId"
              type="button"
              @click="emit('assign-segment', segment.id, item.deliverableId)"
            >
              归入{{ item.tabTitle }}
            </button>
            <button type="button" @click="emit('ignore-segment', segment.id)">忽略</button>
          </div>
        </article>
        <p v-if="deliverables.length === 0" class="workflow-empty">目录锁定后才会出现各册母版。</p>
        <article v-for="item in deliverables" :key="item.deliverableId" class="workflow-card">
          <header>
            <strong>{{ item.tabTitle }}</strong>
            <span class="workflow-state">{{ masterState(item) }}</span>
          </header>
          <p>{{ item.packageCode }} · {{ volumeTypeLabel(item.volumeType) }} · 叶子 {{ item.leafCount ?? 0 }}</p>
          <p v-if="(item.pendingCount ?? 0) > 0">待确认切片 {{ item.pendingCount }}：{{ (item.pendingTitles ?? []).join('、') }}</p>
          <p v-if="item.tailOrderConfirmed === false && (item.pendingCount ?? 0) > 0">文末顺序还没确认。</p>
          <p v-if="(item.choicePending ?? 0) > 0">二选一还有 {{ item.choicePending }} 处没选。这不挡住母版就绪，导出时也不会自动选第一项。</p>
          <p v-if="item.lastError" class="workflow-note">{{ item.lastError }}</p>
          <div class="workflow-actions">
            <button v-if="item.hasMaster" type="button" @click="emit('open-master', item.deliverableId)">打开母版</button>
            <button v-if="item.tabStatus === 'needs_check'" type="button" @click="emit('confirm-tail', item.deliverableId)">确认文末顺序</button>
            <button
              type="button"
              :disabled="item.prescribedTemplate === true"
              :title="item.prescribedTemplate ? '招标书已规定这一册的应答书模板' : undefined"
              @click="pickMaster(item.deliverableId)"
            >
              上传母版
            </button>
          </div>
        </article>
      </template>

      <template v-else-if="activeStage === 'sections'">
        <p class="workflow-lead">正文直接写在左侧文档里。把光标放进要写的位置，点旁边的「生成候选」，选项会出现在这里。</p>
      </template>

      <template v-else-if="activeStage === 'attachments'">
        <p class="workflow-lead">步骤六产物是证照图片。缺失或待查的可以换一张图。</p>
        <p v-if="attachments.length === 0" class="workflow-empty">这一步还没有证照清单。</p>
        <ul v-else>
          <li v-for="item in attachments" :key="item.refId" class="workflow-row">
            <span class="workflow-state">{{ attachmentLabel(item.status) }}</span>
            <span>{{ item.title }}</span>
            <button v-if="item.status !== 'ready'" type="button" @click="pickImage(item.refId)">更换图片</button>
          </li>
        </ul>
      </template>

      <template v-else-if="activeStage === 'export'">
        <p class="workflow-lead">步骤七产物是各册定稿。点开后在左侧只读查看。有跳过的分册时，项目不算完成。</p>
        <p v-if="deliverables.length === 0" class="workflow-empty">还没有分册可以导出。</p>
        <article v-for="item in deliverables" :key="item.deliverableId" class="workflow-card">
          <header>
            <strong>{{ item.tabTitle }}</strong>
            <span class="workflow-state">{{ finalState(item) }}</span>
          </header>
          <p v-if="item.warningCount || item.errorCount">提示 {{ item.warningCount }}，错误 {{ item.errorCount }}。</p>
          <p v-if="item.skipped && item.lastError">{{ item.lastError }}</p>
          <div class="workflow-actions">
            <button v-if="item.docxObjectKey" type="button" @click="emit('open-final', item.deliverableId)">打开定稿</button>
            <button v-if="item.docxObjectKey" type="button" @click="emit('refresh-final', item.deliverableId)">重新导出这一份</button>
            <button v-if="item.skipped || (!item.templateReady && !item.legacyWithoutMaster && !item.docxObjectKey)" type="button" @click="selectStage('master')">去确认</button>
          </div>
        </article>
      </template>
    </div>

    <input
      ref="masterInput"
      type="file"
      accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      hidden
      @change="onMasterFile"
    />
    <input
      ref="imageInput"
      type="file"
      accept="image/png,image/jpeg,image/webp"
      hidden
      @change="onImageFile"
    />
  </section>
</template>
