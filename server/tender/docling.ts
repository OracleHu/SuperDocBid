/**
 * 文件：docling.ts
 * 职责：调用 Docling 服务把招标原件转成 Markdown，并对超时和瞬时错误做退避重试。
 */
export type DoclingErrorCode =
  | 'DOCLING_TIMEOUT'
  | 'DOCLING_NETWORK_ERROR'
  | 'DOCLING_UNSUPPORTED_OR_CORRUPTED'
  | 'DOCLING_EMPTY_OUTPUT'
  | 'DOCLING_SERVER_ERROR';

export class DoclingParseError extends Error {
  constructor(
    message: string,
    readonly code: DoclingErrorCode,
    readonly retryable: boolean,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'DoclingParseError';
  }
}

export interface DoclingClientOptions {
  baseUrl: string;
  convertPath: string;
  timeoutMs: number;
  maxRetries: number;
  baseDelayMs: number;
  outputFormat: string;
  jitterMs?: number;
  fetchImpl?: typeof fetch;
}

export interface DoclingConvertResult {
  markdown: string;
  pageCount?: number;
  elapsedMs: number;
}

function extractMarkdown(payload: unknown): { markdown: string; pageCount?: number } {
  if (!payload || typeof payload !== 'object') {
    return { markdown: '' };
  }
  const record = payload as {
    markdown?: unknown;
    page_count?: unknown;
    document?: { md_content?: unknown };
  };
  const nested =
    typeof record.document?.md_content === 'string' ? record.document.md_content : '';
  const direct = typeof record.markdown === 'string' ? record.markdown : '';
  const pageCount =
    typeof record.page_count === 'number' ? record.page_count : undefined;
  return { markdown: (direct || nested).trim(), pageCount };
}

export function publicErrorCode(code: DoclingErrorCode): string {
  if (code === 'DOCLING_UNSUPPORTED_OR_CORRUPTED') {
    return 'CORRUPTED_FILE';
  }
  if (code === 'DOCLING_EMPTY_OUTPUT') {
    return 'EMPTY_OUTPUT';
  }
  return code;
}

export class DoclingClient {
  private readonly baseUrl: string;
  private readonly convertPath: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly outputFormat: string;
  private readonly jitterMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DoclingClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.convertPath = options.convertPath.startsWith('/')
      ? options.convertPath
      : `/${options.convertPath}`;
    this.timeoutMs = options.timeoutMs;
    this.maxRetries = options.maxRetries;
    this.baseDelayMs = options.baseDelayMs;
    this.outputFormat = options.outputFormat;
    this.jitterMs = options.jitterMs ?? 500;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async convertToMarkdown(params: {
    fileBuffer: Buffer;
    filename: string;
    mimeType?: string;
  }): Promise<DoclingConvertResult> {
    let lastError: DoclingParseError | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await this.executeOnce(params);
      } catch (error) {
        const normalized = this.normalizeError(error);
        lastError = normalized;
        if (!normalized.retryable || attempt === this.maxRetries) {
          throw normalized;
        }
        const backoff =
          this.baseDelayMs * 2 ** attempt +
          Math.floor(Math.random() * this.jitterMs);
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }

    throw (
      lastError ??
      new DoclingParseError('Docling 解析失败', 'DOCLING_SERVER_ERROR', false)
    );
  }

  private async executeOnce(params: {
    fileBuffer: Buffer;
    filename: string;
    mimeType?: string;
  }): Promise<DoclingConvertResult> {
    const startedAt = Date.now();
    const formData = new FormData();
    const blob = new Blob([new Uint8Array(params.fileBuffer)], {
      type: params.mimeType ?? 'application/octet-stream',
    });
    formData.append('files', blob, params.filename);
    formData.append('to_formats', this.outputFormat);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${this.convertPath}`, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw this.normalizeError(error);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new DoclingParseError(
          `文件无法解析（HTTP ${response.status}）：${errText.slice(0, 200)}`,
          'DOCLING_UNSUPPORTED_OR_CORRUPTED',
          false,
        );
      }
      throw new DoclingParseError(
        `Docling 服务异常（HTTP ${response.status}）`,
        'DOCLING_SERVER_ERROR',
        true,
      );
    }

    const payload: unknown = await response.json().catch(() => ({}));
    const extracted = extractMarkdown(payload);
    if (extracted.markdown === '') {
      throw new DoclingParseError(
        'Docling 解析返回内容为空（可能为未识别的纯图片扫描件）',
        'DOCLING_EMPTY_OUTPUT',
        false,
      );
    }

    return {
      markdown: extracted.markdown,
      pageCount: extracted.pageCount,
      elapsedMs: Date.now() - startedAt,
    };
  }

  private normalizeError(error: unknown): DoclingParseError {
    if (error instanceof DoclingParseError) {
      return error;
    }
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    ) {
      return new DoclingParseError(
        `Docling 解析超过 ${Math.round(this.timeoutMs / 1000)} 秒超时`,
        'DOCLING_TIMEOUT',
        true,
        error,
      );
    }
    return new DoclingParseError(
      `Docling 网络请求异常：${error instanceof Error ? error.message : String(error)}`,
      'DOCLING_NETWORK_ERROR',
      true,
      error,
    );
  }
}
