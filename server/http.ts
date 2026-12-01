/**
 * 文件：http.ts
 * 职责：装配 Express 应用，并提供健康检查、DOCX 上传、运行结果查询和 CopilotKit 路由。
 * 数据流：浏览器上传 → 本文件保存 DOCX 并绑定 threadId
 * → chat.ts 启动 workflow → state.ts 管理运行事件/结果 → 本文件提供 GET /api/runs/:id 查询。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import express, {
  Router,
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import multer from 'multer';
import type {
  GroupingResult,
  UploadedDocumentInfo,
} from '../shared/contracts';
import { createCopilotRouter } from './chat';
import { createTenderRouter } from './tender/http';
import { modelNameFor, type AppConfig } from './config';
import type { DocumentRegistry, RunRegistry } from './state';
import type { WorkflowInput } from './workflow/schemas';

export interface HealthRouterOptions {
  config: AppConfig;
  superdoc: 'ready' | 'unavailable';
}

/** health 路由：返回 provider、模型、SuperDoc 状态与配置警告。 */
export function createHealthRouter(options: HealthRouterOptions): Router {
  const { config, superdoc } = options;
  const router = Router();

  router.get('/', (_request, response) => {
    response.json({
      ok: true,
      groupProvider: config.groupProvider,
      models: { group: modelNameFor(config, config.groupProvider) },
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
  documentsDir: string;
  uploadMaxMb: number;
  registry: DocumentRegistry;
}

type UploadRequest = Request & { documentId?: string };

function uploadError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

/** 保留原始文件名，但去掉路径与 Windows 非法字符。 */
function safeDocxName(originalName: string): string {
  const base = path
    .basename(originalName)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  const withoutExt = base.toLowerCase().endsWith('.docx')
    ? base.slice(0, -5)
    : base;
  const name = withoutExt.slice(0, 120) || 'document';
  return `${name}.docx`;
}

/**
 * 上传路由：接收 multipart DOCX 并绑定到 threadId。
 * 数据流分三步：
 * 1. multer 将 file 写入 data/documents/{documentId}/{原文件名}；
 * 2. 校验 file、threadId 和大小后，DocumentRegistry 保存 documentId ↔ threadId 关系；
 * 3. 返回 UploadedDocumentInfo。此处不解析 DOCX，也不启动 workflow，分析由 chat.ts 触发。
 */
export function createDocumentsRouter(
  options: DocumentsRouterOptions,
): Router {
  const { documentsDir, uploadMaxMb, registry } = options;
  mkdirSync(documentsDir, { recursive: true });

  // 上传数据流：multipart file + threadId → 文档目录中的原始 DOCX → DocumentRegistry 绑定关系 → 201。
  const storage = multer.diskStorage({
    destination: (request, _file, callback) => {
      const documentId = (request as UploadRequest).documentId;
      if (!documentId) {
        callback(new Error('缺少 documentId。'), '');
        return;
      }
      const directory = path.join(documentsDir, documentId);
      mkdirSync(directory, { recursive: true });
      callback(null, directory);
    },
    filename: (_request, file, callback) => {
      callback(null, safeDocxName(file.originalname));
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
    (request: Request, _response: Response, next: NextFunction) => {
      (request as UploadRequest).documentId = randomUUID();
      next();
    },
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
      const documentId = (request as UploadRequest).documentId;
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
        await rm(path.dirname(file.path), { recursive: true, force: true }).catch(
          () => undefined,
        );
        response
          .status(400)
          .json({ code: 'MISSING_THREAD_ID', message: '缺少 threadId。' });
        return;
      }

      // 同一 thread 后上传的文件会覆盖旧绑定；真正启动 workflow 由 chat.ts 的 AG-UI run 完成。
      // 第二阶段：只保存“文档在哪里”和“属于哪个 thread”，不把 blocks 提前读入内存。
      const stored = registry.bind({
        documentId: documentId ?? randomUUID(),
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
      // 第三阶段：客户端拿到上传确认后，由 ChatPane.vue 发起 AG-UI run。
      response.status(201).json(info);
    },
  );

  router.use(
    async (
      error: unknown,
      request: Request,
      response: Response,
      _next: NextFunction,
    ) => {
      // 上传失败时清理本次请求创建的文档目录。
      const documentId = (request as UploadRequest).documentId;
      if (documentId) {
        await rm(path.join(documentsDir, documentId), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
      }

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

/**
 * run 查询路由：优先读内存，进程重启后回退读取落盘结果。
 * 数据来源：state.ts 的 RunRegistry；最终结果文件为 data/runs/{runId}.json。
 */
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

export interface AppDependencies {
  config: AppConfig;
  documents: DocumentRegistry;
  runs: RunRegistry;
  startWorkflow: (input: WorkflowInput) => Promise<GroupingResult>;
}

/**
 * 数据流：浏览器请求 → CopilotKit/上传/查询路由 → workflow/RunRegistry。
 */
export function createApp(deps: AppDependencies): Express {
  const app = express();

  // CopilotKit 必须先于 express.json 挂载，避免提前消费 AG-UI 请求体。
  app.use(
    createCopilotRouter({
      documents: deps.documents,
      runs: deps.runs,
      startWorkflow: deps.startWorkflow,
    }),
  );

  app.use(express.json({ limit: '1mb' }));

  app.use(
    '/api/health',
    createHealthRouter({ config: deps.config, superdoc: 'ready' }),
  );

  app.use(
    '/api/documents',
    createDocumentsRouter({
      documentsDir: deps.config.documentsDir,
      uploadMaxMb: deps.config.uploadMaxMb,
      registry: deps.documents,
    }),
  );

  app.use('/api/runs', createRunsRouter({ runs: deps.runs }));
  app.use('/api/tenders', createTenderRouter());

  app.use((_request: Request, response: Response) => {
    response.status(404).json({ code: 'NOT_FOUND', message: '接口不存在。' });
  });

  app.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      _next: NextFunction,
    ) => {
      const message =
        error instanceof Error ? error.message : '服务器内部错误。';
      response.status(500).json({ code: 'INTERNAL_ERROR', message });
    },
  );

  return app;
}
