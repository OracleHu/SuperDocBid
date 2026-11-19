import type {
  BidAnalysisResult,
  UploadedDocumentInfo,
} from '../../shared/contracts';
import { toErrorMessage } from '../lib/errors';

export interface RunRecordResponse {
  runId: string;
  status: 'running' | 'completed' | 'failed';
  result?: BidAnalysisResult;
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

/** 数据流：本地 File + threadId → multipart 上传 → 后端文档注册表。 */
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
