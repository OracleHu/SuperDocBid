/**
 * 文件：client.ts
 * 职责：封装前端调用后端文档上传和运行结果查询的 HTTP API。
 * 数据流：ChatPane.vue 的 File + threadId → POST /api/documents → UploadedDocumentInfo；
 * workflow 完成后，GET /api/runs/{runId} → RunRecordResponse。
 */
import type {
  GroupingResult,
  UploadedDocumentInfo,
} from '../../shared/contracts';
import { toErrorMessage } from '../lib/errors';

export interface RunRecordResponse {
  runId: string;
  status: 'running' | 'completed' | 'failed';
  result?: GroupingResult;
  error?: { message: string };
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === 'string' && body.message.trim() !== '') {
      return body.message;
    }
  } catch {
    // 非 JSON 错误响应，回退到 HTTP 状态文本。
  }
  return `请求失败（HTTP ${response.status}）`;
}

/**
 * 上传分析用 DOCX。
 * 返回的 documentId 只是上传确认；真正的解析和分组由 ChatPane.vue 随后触发 AG-UI run。
 */
export async function uploadDocument(
  file: File,
  threadId: string,
): Promise<UploadedDocumentInfo> {
  const form = new FormData();
  form.append('file', file);
  form.append('threadId', threadId);

  try {
    const response = await fetch('/api/documents', {
      method: 'POST',
      body: form,
    });

    if (!response.ok) {
      throw new Error(await readError(response));
    }

    return (await response.json()) as UploadedDocumentInfo;
  } catch (error) {
    throw new Error(`上传失败：${toErrorMessage(error)}`);
  }
}

/** 查询一次分析的最终结果（进程重启后也可从落盘 JSON 读取）。 */
export async function getRun(runId: string): Promise<RunRecordResponse> {
  const response = await fetch(`/api/runs/${encodeURIComponent(runId)}`);

  if (!response.ok) {
    throw new Error(await readError(response));
  }

  return (await response.json()) as RunRecordResponse;
}
