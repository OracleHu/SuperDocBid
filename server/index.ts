// 启动入口：配置 → 数据目录 → SuperDoc/RunRegistry → Mastra → Express。
import { mkdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createApp } from './app';
import { getConfig } from './config';
import { createBidRuntime, createWorkflowStarter } from './mastra';
import { DocumentRegistry, RunRegistry } from './services';
import { createSuperdocApi } from './superdoc';

async function shutdown(
  reason: string,
  server: Server,
  dispose: () => Promise<void>,
): Promise<void> {
  console.log(`[server] 收到 ${reason}，正在关闭…`);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await dispose().catch((error: unknown) => {
    console.error('[server] 释放 SuperDoc host 失败：', error);
  });
}

async function main(): Promise<void> {
  const config = getConfig();
  for (const warning of config.warnings) {
    console.warn(`[config] ${warning}`);
  }

  await mkdir(config.uploadsDir, { recursive: true });
  await mkdir(config.runsDir, { recursive: true });

  const documents = new DocumentRegistry();
  const runs = new RunRegistry({ runsDir: config.runsDir });
  const superdocApi = createSuperdocApi();
  const { bidAnalysisWorkflow } = createBidRuntime({
    config,
    runs,
    superdocApi,
  });

  const app = createApp({
    config,
    documents,
    runs,
    startWorkflow: createWorkflowStarter(bidAnalysisWorkflow),
  });

  const server = app.listen(config.port, () => {
    console.log(
      `[server] 已启动：http://localhost:${config.port}（分组 ${config.groupProvider} / 判断 ${config.judgeProvider}）`,
    );
  });

  const handleSignal = (signal: string) => {
    void shutdown(signal, server, () => superdocApi.dispose())
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error('[server] 关闭失败：', error);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}

void main().catch((error: unknown) => {
  console.error('[server] 启动失败：', error);
  process.exit(1);
});
