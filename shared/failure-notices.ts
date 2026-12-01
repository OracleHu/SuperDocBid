/**
 * 文件：failure-notices.ts
 * 职责：数据库、Docling、RAGFlow、大模型失败时给操作人看的提示。步骤只负责调用，文案集中在这里。
 */

export interface FailureNotice {
  code: string;
  message: string;
}

function detail(error: unknown): string {
  const text =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : '';
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string): string {
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return '';
}

function finish(message: string, recovered: boolean): string {
  if (!recovered) {
    return message;
  }
  if (message.endsWith('请稍后重试。')) {
    return `${message.slice(0, -'请稍后重试。'.length)}已改用标题规则继续。`;
  }
  return `${message}已改用标题规则继续。`;
}

export function isDatabaseError(error: unknown): boolean {
  const text = `${errorCode(error)} ${detail(error)}`;
  return /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|28P01|3D000|42P01|57P01|57P03|08006|08001|53300|password authentication|Connection terminated|connect ECONN/i.test(
    text,
  );
}

/** 数据库连不上、登录失败或语句执行失败。 */
export function databaseFailureNotice(error?: unknown): FailureNotice {
  const text = `${errorCode(error)} ${detail(error)}`;
  if (/28P01|password authentication/i.test(text)) {
    return { code: 'DATABASE_FAILED', message: '数据库登录失败，请检查数据库账号。' };
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|57P01|57P03|08006|08001|Connection terminated|connect ECONN/i.test(text)) {
    return { code: 'DATABASE_FAILED', message: '数据库连接失败，请确认数据库已启动后重试。' };
  }
  const cause = clip(detail(error));
  return {
    code: 'DATABASE_FAILED',
    message: cause ? `数据库操作失败：${cause}` : '数据库操作失败，请稍后重试。',
  };
}

/** Docling 超时、连不上、空结果或文件无法解析。code 保持原来的对外错误码。 */
export function doclingFailureNotice(error?: unknown): FailureNotice {
  const code = errorCode(error);
  if (code === 'DOCLING_TIMEOUT') {
    return { code: 'DOCLING_TIMEOUT', message: 'Docling 解析超时，请稍后重新解析。' };
  }
  if (code === 'DOCLING_NETWORK_ERROR') {
    return { code: 'DOCLING_NETWORK_ERROR', message: 'Docling 服务无法连接，请确认解析服务已启动。' };
  }
  if (code === 'DOCLING_EMPTY_OUTPUT' || code === 'EMPTY_OUTPUT') {
    return { code: 'EMPTY_OUTPUT', message: 'Docling 没有识别出文字，请上传可编辑的 PDF 或 DOCX。' };
  }
  if (code === 'DOCLING_UNSUPPORTED_OR_CORRUPTED' || code === 'CORRUPTED_FILE') {
    return { code: 'CORRUPTED_FILE', message: 'Docling 无法解析该文件，请确认文件未加密且未损坏。' };
  }
  return { code: 'DOCLING_SERVER_ERROR', message: 'Docling 解析失败，请稍后重新解析。' };
}

/** RAGFlow 拒绝访问、连不上或检索失败。 */
export function ragflowFailureNotice(error?: unknown): FailureNotice {
  const text = `${errorCode(error)} ${detail(error)}`;
  if (/401|403|unauthorized|invalid api key|密钥/i.test(text)) {
    return { code: 'RAGFLOW_FAILED', message: '知识库拒绝访问，请检查 RAGFlow 密钥。' };
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timeout|超时/i.test(text)) {
    return { code: 'RAGFLOW_FAILED', message: '知识库服务无法连接，请确认 RAGFlow 已启动。' };
  }
  const cause = clip(detail(error));
  return {
    code: 'RAGFLOW_FAILED',
    message: cause ? `知识库检索失败：${cause}` : '知识库检索失败，请稍后重试。',
  };
}

/** 大模型超时、连不上或没有返回可用结果。recovered 为真时说明步骤已改用标题规则继续。 */
export function modelFailureNotice(error?: unknown, recovered = false): FailureNotice {
  const text = `${errorCode(error)} ${detail(error)}`;
  if (/timeout|timed out|超时/i.test(text)) {
    return { code: 'MODEL_FAILED', message: finish('大模型响应超时，请稍后重试。', recovered) };
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network/i.test(text)) {
    return { code: 'MODEL_FAILED', message: finish('大模型服务无法连接，请稍后重试。', recovered) };
  }
  const cause = clip(detail(error));
  const message = cause ? `大模型调用失败：${cause}` : '大模型调用失败，请稍后重试。';
  return { code: 'MODEL_FAILED', message: finish(message.endsWith('。') ? message : `${message}。`, recovered) };
}
