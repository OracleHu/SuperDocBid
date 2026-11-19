<script setup lang="ts">
import { ref } from 'vue';
import { CopilotChat } from '@copilotkit/vue/v2';
import type { CopilotChatLabels } from '@copilotkit/vue/v2';
import type { UploadedDocumentInfo } from '../../shared/contracts';
import { uploadDocument } from '../api/client';
import { toErrorMessage } from '../lib/errors';

const props = defineProps<{
  threadId: string;
}>();

// CopilotKit 的 labels 类型基于英文默认值字面量，中文配置需要这个结构性 cast。
const labels = {
  chatInputPlaceholder: '例如：对照招标要求，补全技术方案并检查缺失章节',
  welcomeMessageText:
    '先上传 DOCX，再输入招标要求；我会实时汇报解析、分组和逐组判断结果。',
  chatDisclaimerText: 'AI 可能会出错，请核对重要信息。',
  modalHeaderTitle: '标书分析助手',
} as unknown as Partial<CopilotChatLabels>;

const fileInput = ref<HTMLInputElement | null>(null);
const uploaded = ref<UploadedDocumentInfo | null>(null);
const uploading = ref(false);
const uploadError = ref<string | null>(null);

function openFilePicker(): void {
  fileInput.value?.click();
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
    // 数据流：本地文件 + threadId → 后端 multipart 上传 → 文档绑定。
    uploaded.value = await uploadDocument(file, props.threadId);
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
          <span>上传 DOCX，输入招标要求</span>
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
        先上传 DOCX，再在下方输入招标要求。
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
