/**
 * T0.3 — 验证自定义 AG-UI Agent 通过 CopilotKit Express 适配器工作。
 *
 * 运行：
 *   npx tsx scripts/spike-agui.ts
 *
 * 在 :8210 启动最小 Express，挂载 CopilotRuntime 与自定义 AbstractAgent，
 * 然后请求 /info 和 /agent/default/run，打印 SSE 流。不需要 LLM Key。
 */
import { AbstractAgent } from '@ag-ui/client';
import type { BaseEvent, RunAgentInput } from '@ag-ui/core';
import { EventType } from '@ag-ui/core';
import { CopilotRuntime } from '@copilotkit/runtime/v2';
import { createCopilotExpressHandler } from '@copilotkit/runtime/v2/express';
import express from 'express';
import { Observable } from 'rxjs';

class EchoAgent extends AbstractAgent {
  constructor() {
    super({
      agentId: 'default',
      description: 'Spike echo agent',
      threadId: '',
    });
  }

  override clone(): EchoAgent {
    const copy = new EchoAgent();
    copy.agentId = this.agentId;
    copy.description = this.description;
    copy.threadId = this.threadId;
    copy.messages = [...this.messages];
    copy.state = structuredClone(this.state);
    return copy;
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      const messageId = `spike-${input.runId}`;

      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      });
      subscriber.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: 'assistant',
      });
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: '你好，',
      });
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: '这是一条来自自定义 AG-UI Agent 的 Spike 状态。',
      });
      subscriber.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId,
      });
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      });
      subscriber.complete();
    });
  }
}

async function main(): Promise<void> {
  const runtime = new CopilotRuntime({
    agents: { default: new EchoAgent() },
  });

  const copilotRouter = createCopilotExpressHandler({
    runtime,
    basePath: '/api/copilotkit',
    cors: true,
    activateChannels: false,
  });

  const app = express();
  app.use(copilotRouter);

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const instance = app.listen(8210, '127.0.0.1', () => resolve(instance));
  });

  try {
    const infoResponse = await fetch('http://127.0.0.1:8210/api/copilotkit/info');
    console.log('--- /info ---');
    console.log(infoResponse.status, await infoResponse.text());

    const runResponse = await fetch(
      'http://127.0.0.1:8210/api/copilotkit/agent/default/run',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          threadId: 'spike-thread',
          runId: 'spike-run',
          messages: [{ id: 'm1', role: 'user', content: 'hello' }],
          tools: [],
          context: [],
          forwardedProps: {},
          state: {},
        }),
      },
    );

    console.log('--- /agent/default/run ---');
    console.log(runResponse.status, runResponse.headers.get('content-type'));
    console.log((await runResponse.text()).slice(0, 4000));
  } finally {
    server.close();
  }
}

main().catch((error: unknown) => {
  console.error('T0.3 failed:', error);
  process.exitCode = 1;
});
