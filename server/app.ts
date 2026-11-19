import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { BidAnalysisResult } from '../shared/contracts';
import type { AppConfig } from './config';
import { createCopilotRouter } from './copilot';
import {
  createDocumentsRouter,
  createHealthRouter,
  createRunsRouter,
} from './routes';
import type { DocumentRegistry, RunRegistry } from './services';
import type { WorkflowInput } from './workflow/schemas';

export interface AppDependencies {
  config: AppConfig;
  documents: DocumentRegistry;
  runs: RunRegistry;
  startWorkflow: (input: WorkflowInput) => Promise<BidAnalysisResult>;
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
      uploadsDir: deps.config.uploadsDir,
      uploadMaxMb: deps.config.uploadMaxMb,
      registry: deps.documents,
    }),
  );

  app.use('/api/runs', createRunsRouter({ runs: deps.runs }));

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
