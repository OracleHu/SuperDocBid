<!--
  文件：App.vue
  职责：装配编辑器、聊天面板和 CopilotKit Provider，并维护二者共享的 threadId。
  数据流：threadId → ChatPane.vue 上传/触发分析；documentFile → EditorPane.vue 本地预览。
  注意：本文件的“打开 DOCX”只加载编辑器，不会调用后端分析 workflow。
-->
<script setup lang="ts">
import { ref, shallowRef, watchEffect } from 'vue';
import { CopilotKitProvider } from '@copilotkit/vue/v2';
import type { DocumentMode, SuperDocInstance } from '@superdoc/vue';
import EditorPane from './components/EditorPane.vue';
import ChatPane from './components/ChatPane.vue';
import { toErrorMessage } from './lib/errors';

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

const documentMode = ref<DocumentMode>('editing');
const documentFile = ref<File | null>(null);
const documentName = ref(DEFAULT_DOCUMENT_NAME);
const ready = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const showChat = ref(true);

const superdoc = shallowRef<SuperDocInstance | null>(null);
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

  error.value = null;
  notice.value = null;
  superdoc.value = null;
  ready.value = false;
  documentName.value = file.name;
  documentFile.value = file;
}

function openDeliverable(file: File): void {
  error.value = null;
  notice.value = null;
  superdoc.value = null;
  ready.value = false;
  documentName.value = file.name;
  documentFile.value = file;
}

function createBlankDocument(): void {
  error.value = null;
  notice.value = null;
  superdoc.value = null;
  ready.value = false;
  documentName.value = DEFAULT_DOCUMENT_NAME;
  documentFile.value = null;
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
          <span class="brand-mark" aria-hidden="true">S</span>
          <div class="brand-copy">
            <h1>SuperDoc <span class="brand-times">×</span> Mastra</h1>
            <p>Vue 3 标书分析原型 · rev 0.2.0</p>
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
              :title="mode.hint"
              @click="documentMode = mode.id"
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
            AI 助手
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

          <div class="editor-canvas">
            <EditorPane
              :document="documentFile"
              :document-mode="documentMode"
              @ready="handleReady"
              @content-error="handleContentError"
              @exception="handleException"
            />
          </div>
        </section>

        <ChatPane v-show="showChat" :thread-id="threadId" @open-deliverable="openDeliverable" />
      </main>
    </div>
  </CopilotKitProvider>
</template>
