<!--
  文件：App.vue
  职责：装配编辑器、聊天面板和 CopilotKit Provider，并维护二者共享的 threadId。
  数据流：threadId → ChatPane.vue 上传/触发分析；打开的文档以标签页进入 EditorPane.vue。招标书标签固定为只读。
  注意：本文件的“打开 DOCX”只加载编辑器，不会调用后端分析 workflow。
-->
<script setup lang="ts">
import { computed, ref, shallowRef, watchEffect } from 'vue';
import { CopilotKitProvider } from '@copilotkit/vue/v2';
import type { DocumentMode, SuperDocInstance } from '@superdoc/vue';
import EditorPane from './components/EditorPane.vue';
import ChatPane from './components/ChatPane.vue';
import { toErrorMessage } from './lib/errors';
import { exportLiveDocx } from './lib/superdoc-editor';

const MODES: Array<{ id: DocumentMode; label: string; hint: string }> = [
  { id: 'editing', label: '编辑', hint: '直接修改文档' },
  { id: 'suggesting', label: '修订', hint: '修改以修订形式记录' },
  { id: 'viewing', label: '只读', hint: '禁止编辑' },
];

const DEFAULT_DOCUMENT_NAME = '未命名文档';
const runtimeUrl =
  import.meta.env.VITE_COPILOT_RUNTIME_URL ?? '/api/copilotkit';

// ChatPane.vue 上传时会携带这个 threadId，后端也用它把上传文档和 Agent run 关联起来。
const threadId = ref(
  localStorage.getItem('superdoc.threadId') ?? crypto.randomUUID(),
);
watchEffect(() => {
  localStorage.setItem('superdoc.threadId', threadId.value);
});

type EditorTab = {
  id: string;
  title: string;
  file: File | null;
  viewOnly: boolean;
};

const editableMode = ref<DocumentMode>('editing');
const tabs = ref<EditorTab[]>([
  { id: 'draft', title: DEFAULT_DOCUMENT_NAME, file: null, viewOnly: false },
]);
const activeTabId = ref('draft');
const activeTab = computed(() => tabs.value.find((tab) => tab.id === activeTabId.value) ?? tabs.value[0]);
const documentMode = computed<DocumentMode>(() => (activeTab.value?.viewOnly ? 'viewing' : editableMode.value));
const documentName = computed(() => activeTab.value?.title ?? DEFAULT_DOCUMENT_NAME);
const ready = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const showChat = ref(true);

const superdoc = shallowRef<SuperDocInstance | null>(null);
const editorRevision = ref(0);
const fileInput = ref<HTMLInputElement | null>(null);

function handleReady(instance: SuperDocInstance): void {
  superdoc.value = instance;
  ready.value = true;
  error.value = null;

  requestAnimationFrame(() => {
    try {
      instance.focus({ preventScroll: true });
    } catch {
      // 聚焦是尽力而为，失败不影响文档加载。
    }
  });
}

function handleContentError(message: string): void {
  ready.value = false;
  error.value = message;
}

function handleException(message: string): void {
  error.value = message;
}

async function snapshotActiveTabFile(): Promise<void> {
  const currentTab = activeTab.value;
  const instance = superdoc.value;
  if (!currentTab || currentTab.viewOnly || !instance || !ready.value) {
    return;
  }
  try {
    const blob = await exportLiveDocx(instance);
    const filename = currentTab.file?.name || `${currentTab.title.replace(/\.docx$/i, '') || DEFAULT_DOCUMENT_NAME}.docx`;
    currentTab.file = new File([blob], filename, {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
  } catch {
    // 快照失败不阻塞切换标签
  }
}

async function selectTab(id: string): Promise<void> {
  if (id === activeTabId.value) {
    return;
  }
  await snapshotActiveTabFile();
  activeTabId.value = id;
  ready.value = false;
  superdoc.value = null;
  error.value = null;
  notice.value = null;
}

async function selectMode(mode: DocumentMode): Promise<void> {
  if (activeTab.value?.viewOnly || editableMode.value === mode) {
    return;
  }
  await snapshotActiveTabFile();
  editableMode.value = mode;
}

function openFilePicker(): void {
  fileInput.value?.click();
}

function handleFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';

  if (!file) {
    return;
  }

  if (!file.name.toLowerCase().endsWith('.docx')) {
    error.value = '请选择 .docx 格式的 Word 文档。';
    return;
  }

  openEditorTab({
    id: `local-${Date.now()}`,
    title: file.name,
    file,
    viewOnly: false,
  });
}

function createBlankDocument(): void {
  openEditorTab({
    id: `draft-${Date.now()}`,
    title: DEFAULT_DOCUMENT_NAME,
    file: null,
    viewOnly: false,
  });
}

function openEditorTab(tab: EditorTab, activate = true): void {
  // 如果当前只有初始空白「未命名文档」标签且打开的是真实文档，直接替换掉，避免多一个空标签
  if (
    tab.file !== null
    && tabs.value.length === 1
    && tabs.value[0]?.id === 'draft'
    && tabs.value[0]?.file === null
  ) {
    tabs.value = [tab];
  } else {
    const index = tabs.value.findIndex((item) => item.id === tab.id);
    if (index >= 0) {
      tabs.value[index] = tab;
    } else {
      tabs.value.push(tab);
    }
  }
  const showNow = activate || tab.id === activeTabId.value;
  if (!showNow) {
    return;
  }
  activeTabId.value = tab.id;
  error.value = null;
  notice.value = null;
  superdoc.value = null;
  ready.value = false;
}

function updateDocumentFile(payload: { id: string; file: File }): void {
  const target = tabs.value.find((item) => item.id === payload.id);
  if (target) {
    target.file = payload.file;
  }
}

function resetDocuments(payload: EditorTab): void {
  tabs.value = [{
    id: payload.id,
    title: payload.title,
    file: payload.file,
    viewOnly: payload.viewOnly,
  }];
  activeTabId.value = payload.id;
  editableMode.value = 'editing';
  error.value = null;
  notice.value = null;
  superdoc.value = null;
  ready.value = false;
}

function openDocument(payload: EditorTab & { activate?: boolean }): void {
  openEditorTab(
    {
      id: payload.id,
      title: payload.title,
      file: payload.file,
      viewOnly: payload.viewOnly,
    },
    payload.activate !== false,
  );
}

function closeDocument(id: string): void {
  const remaining = tabs.value.filter((tab) => tab.id !== id);
  if (remaining.length === 0) {
    tabs.value = [{ id: 'draft', title: DEFAULT_DOCUMENT_NAME, file: null, viewOnly: false }];
    activeTabId.value = 'draft';
    superdoc.value = null;
    ready.value = false;
    return;
  }
  tabs.value = remaining;
  if (activeTabId.value === id) {
    activeTabId.value = remaining[0]!.id;
    superdoc.value = null;
    ready.value = false;
  }
}

async function exportDocument(): Promise<void> {
  const instance = superdoc.value;
  if (!instance || !ready.value) {
    error.value = '编辑器尚未就绪，暂时无法导出。';
    return;
  }

  error.value = null;
  notice.value = null;

  try {
    const baseName = documentName.value.replace(/\.docx$/i, '') || DEFAULT_DOCUMENT_NAME;
    const exportedName = `${baseName}-edited`;
    await instance.export({
      exportType: ['docx'] as const,
      exportedName,
      triggerDownload: true,
    });
    notice.value = `已导出 ${exportedName}.docx`;
  } catch (exportError) {
    error.value = `导出失败：${toErrorMessage(exportError)}`;
  }
}
</script>

<template>
  <CopilotKitProvider
    :runtime-url="runtimeUrl"
    :enable-inspector="false"
  >
    <div class="app-shell">
      <header class="app-header">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">标</span>
          <div class="brand-copy">
            <h1>标书工作台</h1>
            <p>以人为主 · 应答书编辑 · 知识库辅助与三维校验</p>
          </div>
        </div>

        <div class="document-meta">
          <span class="document-name" :title="documentName">{{ documentName }}</span>
          <span :class="['status-chip', ready ? 'is-ready' : 'is-loading']">
            <span class="status-dot" aria-hidden="true" />
            {{ ready ? '已就绪' : '加载中' }}
          </span>
        </div>

        <div class="header-actions">
          <div class="mode-switch" role="group" aria-label="文档模式">
            <button
              v-for="mode in MODES"
              :key="mode.id"
              type="button"
              :class="['mode-button', { 'is-active': documentMode === mode.id }]"
              :aria-pressed="documentMode === mode.id"
              :disabled="activeTab?.viewOnly && mode.id !== 'viewing'"
              :title="activeTab?.viewOnly ? '这份文档只能查看' : mode.hint"
              @click="selectMode(mode.id)"
            >
              {{ mode.label }}
            </button>
          </div>

          <span class="header-divider" aria-hidden="true" />

          <button
            type="button"
            :class="['btn', 'btn-ghost', { 'is-active': showChat }]"
            :aria-pressed="showChat"
            @click="showChat = !showChat"
          >
            辅助工作台
          </button>
          <button type="button" class="btn btn-ghost" @click="createBlankDocument">新建</button>
          <button type="button" class="btn btn-primary" @click="openFilePicker">打开 DOCX</button>
          <button
            type="button"
            class="btn btn-ghost"
            :disabled="!ready"
            @click="exportDocument"
          >
            导出
          </button>

          <input
            ref="fileInput"
            type="file"
            accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            hidden
            @change="handleFileChange"
          />
        </div>
      </header>

      <main class="workspace">
        <section class="editor-pane" aria-label="文档编辑区">
          <div v-if="error || notice" class="banner-stack">
            <div v-if="error" class="banner banner-error" role="alert">
              <span>{{ error }}</span>
              <button type="button" @click="error = null">关闭</button>
            </div>
            <div v-if="notice" class="banner banner-success" role="status">
              <span>{{ notice }}</span>
              <button type="button" @click="notice = null">关闭</button>
            </div>
          </div>

          <div class="editor-tabs" role="tablist" aria-label="已打开的文档">
            <button
              v-for="tab in tabs"
              :key="tab.id"
              type="button"
              role="tab"
              :class="['editor-tab', { 'is-active': tab.id === activeTabId }]"
              :aria-selected="tab.id === activeTabId"
              @click="selectTab(tab.id)"
            >
              <span class="editor-tab-title">{{ tab.title }}</span>
              <span v-if="tab.viewOnly" class="editor-tab-badge">只读</span>
            </button>
          </div>

          <div class="editor-canvas">
            <EditorPane
              :key="`${activeTab?.id ?? 'draft'}:${documentMode}`"
              :document="activeTab?.file ?? null"
              :document-mode="documentMode"
              :view-only="activeTab?.viewOnly === true"
              @ready="handleReady"
              @editor-update="editorRevision += 1"
              @content-error="handleContentError"
              @exception="handleException"
            />
          </div>
        </section>

        <ChatPane
          v-show="showChat"
          :thread-id="threadId"
          :editor="superdoc"
          :editor-revision="editorRevision"
          :active-document-id="activeTabId"
          :active-document-title="documentName"
          :active-document-view-only="activeTab?.viewOnly === true"
          @reset-documents="resetDocuments"
          @open-document="openDocument"
          @close-document="closeDocument"
          @update-document-file="updateDocumentFile"
        />
      </main>
    </div>
  </CopilotKitProvider>
</template>
