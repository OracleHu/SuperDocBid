<!--
  文件：ChatPane.vue
  职责：提供“上传 DOCX 并自动开始分析”的前端入口，以及显示 workflow 进度。
  数据流：文件选择 → api/client.ts 上传 → threadId 绑定文档 → AG-UI run
  → server/chat.ts → workflow → blocks.json/groups.json → 进度显示。
  注意：这里的上传才会触发后端分析；App.vue 的“打开 DOCX”只负责编辑器预览。
-->
<script setup lang="ts">
import { ref } from 'vue';
import { CopilotChat, useAgent } from '@copilotkit/vue/v2';
import type { CopilotChatLabels } from '@copilotkit/vue/v2';
import type { UploadedDocumentInfo } from '../../shared/contracts';
import { uploadDocument } from '../api/client';
import { toErrorMessage } from '../lib/errors';

const props = defineProps<{
  threadId: string;
}>();

// CopilotKit 的 labels 类型基于英文默认值字面量，中文配置需要这个结构性 cast。
const labels = {
  chatInputPlaceholder: '可选：输入备注后发送，可重新触发分组',
  welcomeMessageText: '上传 DOCX 后我会自动解析并分组，并实时汇报进度。',
  chatDisclaimerText: 'AI 可能会出错，请核对重要信息。',
  modalHeaderTitle: '标书分析助手',
} as unknown as Partial<CopilotChatLabels>;

const { agent } = useAgent({ agentId: 'default' });

const fileInput = ref<HTMLInputElement | null>(null);
const uploaded = ref<UploadedDocumentInfo | null>(null);
const uploading = ref(false);
const uploadError = ref<string | null>(null);

function openFilePicker(): void {
  fileInput.value?.click();
}

/**
 * 上传成功后自动触发一次聊天 run。
 * run 使用同一个 threadId，因此后端可以通过 threadId 找到刚上传的 DOCX；
 * workflow 的解析、分组和错误信息由 AG-UI 流回聊天区。
 */
async function triggerGrouping(): Promise<void> {
  const current = agent.value;
  if (!current) {
    throw new Error('聊天运行时尚未就绪，请重试。');
  }

  current.threadId = props.threadId;
  current.addMessage({
    id: crypto.randomUUID(),
    role: 'user',
    content: '开始分析',
  });
  await current.runAgent({ runId: crypto.randomUUID() });
}

async function handleFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';

  if (!file) {
    return;
  }

  if (!file.name.toLowerCase().endsWith('.docx')) {
    uploadError.value = '请选择 .docx 格式的 Word 文档。';
    return;
  }

  uploadError.value = null;
  uploading.value = true;

  try {
    // 第一步：本地 File + threadId → POST /api/documents → 后端 DocumentRegistry 绑定。
    uploaded.value = await uploadDocument(file, props.threadId);

    // 第二步：上传成功后只负责发起 AG-UI run，不在前端执行解析或分组。
    // 后端会用相同 threadId 找回文档，并把进度事件流回 CopilotChat。
    void triggerGrouping().catch((error: unknown) => {
      uploadError.value = `启动分析失败：${toErrorMessage(error)}`;
    });
  } catch (error) {
    uploadError.value = toErrorMessage(error);
  } finally {
    uploading.value = false;
  }
}
</script>

<template>
  <aside class="chat-pane" aria-label="标书分析对话区">
    <div class="chat-pane-header">
      <div class="chat-pane-title">
        <span class="status-dot is-ready" aria-hidden="true" />
        <div class="chat-pane-copy">
          <strong>标书分析助手</strong>
          <span>上传 DOCX 后自动解析并分组</span>
        </div>
      </div>

      <div class="chat-pane-actions">
        <button
          type="button"
          class="upload-button"
          :disabled="uploading"
          @click="openFilePicker"
        >
          {{ uploading ? '上传中…' : '上传 DOCX' }}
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

    <div class="chat-upload-bar">
      <span
        v-if="uploaded"
        class="document-chip"
        :title="uploaded.originalName"
      >
        📄 {{ uploaded.originalName }}
      </span>
      <span v-else class="chat-upload-hint">
        先上传 DOCX，上传后自动开始解析和分组。
      </span>
      <span v-if="uploadError" class="upload-error">{{ uploadError }}</span>
    </div>

    <div class="chat-panel-shell">
      <CopilotChat
        class="chat-panel"
        agent-id="default"
        :thread-id="threadId"
        :labels="labels"
      />
    </div>
  </aside>
</template>
