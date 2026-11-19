// HTTP 路由：health、DOCX 上传、run 查询。
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type { UploadedDocumentInfo } from '../shared/contracts';
import { modelNameFor, type AppConfig } from './config';
import type { DocumentRegistry, RunRegistry } from './services';

export interface HealthRouterOptions {
  config: AppConfig;
  superdoc: 'ready' | 'unavailable';
}

export function createHealthRouter(options: HealthRouterOptions): Router {
  const { config, superdoc } = options;
  const router = Router();

  router.get('/', (_request, response) => {
    response.json({
      ok: true,
      groupProvider: config.groupProvider,
      judgeProvider: config.judgeProvider,
      models: {
        group: modelNameFor(config, config.groupProvider),
        judge: modelNameFor(config, config.judgeProvider),
      },
      deepseekKeyLooksPlaceholder: config.deepseek.keyLooksPlaceholder,
      superdoc,
      warnings: config.warnings,
    });
  });

  return router;
}

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ACCEPTED_MIMES = new Set([DOCX_MIME, 'application/octet-stream']);

export interface DocumentsRouterOptions {
  uploadsDir: string;
  uploadMaxMb: number;
  registry: DocumentRegistry;
}

function uploadError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

export function createDocumentsRouter(
  options: DocumentsRouterOptions,
): Router {
  const { uploadsDir, uploadMaxMb, registry } = options;
  mkdirSync(uploadsDir, { recursive: true });

  // 数据流：multipart 文件 → data/uploads/{uuid}.docx → registry → 201。
  const storage = multer.diskStorage({
    destination: (_request, _file, callback) => {
      callback(null, uploadsDir);
    },
    filename: (_request, _file, callback) => {
      callback(null, `${randomUUID()}.docx`);
    },
  });

  const upload = multer({
    storage,
    // 浏览器按 UTF-8 发送 multipart 文件名；multer 默认 latin1 会导致中文乱码。
    defParamCharset: 'utf8',
    limits: { fileSize: uploadMaxMb * 1024 * 1024 },
    fileFilter: (_request, file, callback) => {
      const extension = path.extname(file.originalname).toLowerCase();
      if (extension !== '.docx' || !ACCEPTED_MIMES.has(file.mimetype)) {
        callback(uploadError('INVALID_FILE', '仅支持 .docx 文件。'));
        return;
      }
      callback(null, true);
    },
  });

  const router = Router();

  router.post(
    '/',
    (request: Request, response: Response, next: NextFunction) => {
      upload.single('file')(request, response, (error: unknown) => {
        if (error) {
          next(error);
          return;
        }
        next();
      });
    },
    async (request: Request, response: Response) => {
      const file = request.file;
      const threadId =
        typeof request.body?.threadId === 'string'
          ? request.body.threadId.trim()
          : '';

      if (!file) {
        response
          .status(400)
          .json({ code: 'MISSING_FILE', message: '请上传 .docx 文件。' });
        return;
      }

      if (threadId === '') {
        await unlink(file.path).catch(() => undefined);
        response
          .status(400)
          .json({ code: 'MISSING_THREAD_ID', message: '缺少 threadId。' });
        return;
      }

      // 同一 thread 后上传的文件会覆盖旧绑定。
      const stored = registry.bind({
        threadId,
        path: file.path,
        originalName: file.originalname,
        size: file.size,
        uploadedAt: new Date().toISOString(),
      });

      const info: UploadedDocumentInfo = {
        documentId: stored.documentId,
        threadId: stored.threadId,
        originalName: stored.originalName,
        size: stored.size,
        uploadedAt: stored.uploadedAt,
      };
      response.status(201).json(info);
    },
  );

  router.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      _next: NextFunction,
    ) => {
      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          response.status(413).json({
            code: 'FILE_TOO_LARGE',
            message: `文件超过 ${uploadMaxMb} MB 限制。`,
          });
          return;
        }
        response
          .status(400)
          .json({ code: 'UPLOAD_FAILED', message: error.message });
        return;
      }

      const code = (error as { code?: string } | null)?.code;
      if (code === 'INVALID_FILE') {
        response.status(400).json({
          code,
          message: error instanceof Error ? error.message : '仅支持 .docx 文件。',
        });
        return;
      }

      response.status(500).json({
        code: 'UPLOAD_FAILED',
        message: error instanceof Error ? error.message : '上传失败。',
      });
    },
  );

  return router;
}

export interface RunsRouterOptions {
  runs: RunRegistry;
}

export function createRunsRouter(options: RunsRouterOptions): Router {
  const { runs } = options;
  const router = Router();

  router.get('/:id', async (request, response) => {
    const runId = String(request.params.id ?? '');
    // 先查内存；进程重启后回退读取 data/runs/{id}.json。
    const record = runs.get(runId) ?? (await runs.readPersisted(runId));

    if (!record) {
      response.status(404).json({
        code: 'RUN_NOT_FOUND',
        message: '分析运行不存在。',
      });
      return;
    }

    response.json(record);
  });

  return router;
}
