<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  SuperDocEditor,
  type DocumentMode,
  type SuperDocContentErrorEvent,
  type SuperDocEditorExpose,
  type SuperDocExceptionEvent,
  type SuperDocInstance,
  type SuperDocReadyEvent,
  type SuperDocUIConfig,
  type SuperDocUser,
} from '@superdoc/vue';
import { toErrorMessage } from '../lib/errors';

const props = defineProps<{
  document: File | null;
  documentMode: DocumentMode;
  viewOnly?: boolean;
}>();

const emit = defineEmits<{
  ready: [instance: SuperDocInstance];
  'editor-update': [];
  'content-error': [message: string];
  exception: [message: string];
}>();

const EDITOR_USER: SuperDocUser = {
  id: 'superdoc-copilotkit',
  name: 'CopilotKit',
  email: 'copilotkit@superdoc.local',
};

const EDITOR_UI: SuperDocUIConfig = {
  toolbar: {
    items: {
      left: ['undo', 'redo', 'document-mode'],
      center: [
        'font-family',
        'font-size',
        'bold',
        'italic',
        'underline',
        'text-align',
        'bullet-list',
        'numbered-list',
      ],
      right: ['search', 'zoom'],
    },
    overflow: 'visible',
    responsiveTo: 'container',
  },
  search: true,
};

const editorUi = computed<SuperDocUIConfig>(() => (
  props.viewOnly
    ? {
        toolbar: {
          items: { left: [], center: [], right: ['search', 'zoom'] },
          overflow: 'visible',
          responsiveTo: 'container',
        },
        search: true,
      }
    : EDITOR_UI
));

const editorRef = ref<SuperDocEditorExpose | null>(null);

function getInstance(): SuperDocInstance | null {
  return editorRef.value?.getInstance() ?? null;
}

function handleReady(event: SuperDocReadyEvent): void {
  const instance = event.superdoc ?? getInstance();
  if (instance) {
    emit('ready', instance);
  }
}

function handleContentError(event: SuperDocContentErrorEvent): void {
  emit('content-error', `文档解析失败：${toErrorMessage(event.error)}`);
}

function handleException(event: SuperDocExceptionEvent): void {
  if (event && typeof event === 'object' && 'error' in event) {
    emit('exception', `编辑器异常：${toErrorMessage((event as { error: unknown }).error)}`);
    return;
  }

  if (event && typeof event === 'object' && 'code' in event) {
    emit('exception', `编辑器异常：${String((event as { code: unknown }).code)}`);
    return;
  }

  emit('exception', `编辑器异常：${toErrorMessage(event)}`);
}

defineExpose({ getInstance });
</script>

<template>
  <SuperDocEditor
    ref="editorRef"
    class="editor-embed"
    :document="props.document"
    :document-mode="props.documentMode"
    :user="EDITOR_USER"
    :ui="editorUi"
    contained
    @ready="handleReady"
    @editor-update="emit('editor-update')"
    @content-error="handleContentError"
    @exception="handleException"
  >
    <template #loading>
      <div class="editor-loading">
        <span class="spinner" aria-hidden="true" />
        正在加载文档…
      </div>
    </template>
    <template #error="{ error }">
      <div class="editor-error">文档加载失败：{{ toErrorMessage(error) }}</div>
    </template>
  </SuperDocEditor>
</template>
