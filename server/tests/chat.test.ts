/** 文件：chat.test.ts；覆盖：AG-UI 事件流、缺失文档/要求、失败与 clone。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { EventType, type BaseEvent, type RunAgentInput } from '@ag-ui/core';
import type { Observable } from 'rxjs';
import type { BidAnalysisResult } from '../../shared/contracts';
import type {
  CreateRunInput,
  DocumentRegistry,
  RunEvent,
  RunRegistry,
} from '../state';
import {
  BidWorkflowAgent,
  createCopilotRouter,
  type CopilotDeps,
} from '../chat';
import type { WorkflowInput } from '../workflow/schemas';

const document = {
  documentId: 'doc-1',
  threadId: 'thread-1',
  path: 'C:/uploads/sample.docx',
  originalName: 'sample.docx',
  size: 10,
  uploadedAt: '2026-11-18T12:00:00.000Z',
};

const analysisResult: BidAnalysisResult = {
  runId: 'analysis-1',
  documentId: 'doc-1',
  startedAt: '2026-11-18T12:00:00.000Z',
  finishedAt: '2026-11-18T12:00:02.000Z',
  counts: { modify: 1, fill: 0, noop: 1 },
  decisions: [
    {
      groupId: 'g1',
      title: '技术方案',
      action: 'modify',
      reason: '缺少架构说明',
      matchedRequirements: [],
      suggestions: ['补充架构说明'],
      blockIds: ['b0'],
    },
    {
      groupId: 'g2',
      title: '公司简介',
      action: 'noop',
      reason: '已满足',
      matchedRequirements: [],
      suggestions: [],
      blockIds: ['b1'],
    },
  ],
};

function createFakes() {
  const created: CreateRunInput[] = [];
  const failed: Error[] = [];
  const listeners: Array<(event: RunEvent) => void> = [];

  const documents = {
    getForThread: (threadId: string) =>
      threadId === 'thread-1' ? document : undefined,
  } as unknown as DocumentRegistry;

  const runs = {
    create: (input: CreateRunInput) => {
      created.push(input);
      return {
        runId: 'analysis-1',
        ...input,
        status: 'running',
        startedAt: '2026-11-18T12:00:00.000Z',
        events: [],
      };
    },
    subscribe: (_runId: string, listener: (event: RunEvent) => void) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) {
          listeners.splice(index, 1);
        }
      };
    },
    fail: async (_runId: string, error: Error) => {
      failed.push(error);
    },
    get: () => ({ startedAt: '2026-11-18T12:00:00.000Z' }),
  } as unknown as RunRegistry;

  return { documents, runs, created, failed, listeners };
}

async function startServer(options: CopilotDeps) {
  const app = express();
  app.use(createCopilotRouter(options));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    baseURL: `http://127.0.0.1:${port}`,
    close: () => server.close(),
  };
}

function runBody(threadId = 'thread-1', content = '请补全技术方案。') {
  return JSON.stringify({
    threadId,
    runId: 'agui-run-1',
    messages: [{ id: 'm1', role: 'user', content }],
    tools: [],
    context: [],
    forwardedProps: {},
    state: {},
  });
}

function inputFor(
  threadId = 'thread-1',
  content = '请补全技术方案。',
): RunAgentInput {
  return {
    threadId,
    runId: 'agui-run-1',
    messages: [{ id: 'm1', role: 'user', content }],
    tools: [],
    context: [],
    forwardedProps: {},
    state: {},
  };
}

function collectEvents(events$: Observable<BaseEvent>): Promise<BaseEvent[]> {
  return new Promise((resolve, reject) => {
    const collected: BaseEvent[] = [];
    events$.subscribe({
      next: (event) => collected.push(event),
      error: reject,
      complete: () => resolve(collected),
    });
  });
}

function textOf(events: BaseEvent[]): string {
  return events
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => (event as { delta?: string }).delta ?? '')
    .join('');
}

function emitStatus(
  listeners: Array<(event: RunEvent) => void>,
  message: string,
  type: RunEvent['type'] = 'step_started',
): void {
  for (const listener of listeners) {
    listener({ type, message, at: '2026-11-18T12:00:01.000Z' });
  }
}

/* ------------------------------------------------------------------ */
/* Runtime                                                             */
/* ------------------------------------------------------------------ */

test('CopilotKit runtime exposes the workflow agent over AG-UI', async () => {
  const fakes = createFakes();
  const server = await startServer({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async () => {
      emitStatus(fakes.listeners, '正在解析文档…');
      return analysisResult;
    },
  });

  try {
    const info = await fetch(`${server.baseURL}/api/copilotkit/info`);
    const infoBody = (await info.json()) as {
      agents: Record<string, { name: string; description: string }>;
    };
    assert.equal(info.status, 200);
    assert.equal(infoBody.agents.default.name, 'default');
    assert.match(infoBody.agents.default.description, /标书分析/);

    const run = await fetch(
      `${server.baseURL}/api/copilotkit/agent/default/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: runBody(),
      },
    );
    const stream = await run.text();

    assert.equal(run.status, 200);
    assert.equal(run.headers.get('content-type'), 'text/event-stream');
    assert.match(stream, /"type":"RUN_STARTED"/);
    assert.match(stream, /正在解析文档/);
    assert.match(stream, /分析完成/);
    assert.match(stream, /"type":"RUN_FINISHED"/);
    assert.equal(fakes.failed.length, 0);
  } finally {
    server.close();
  }
});

test('the chat asks for an upload before running the workflow', async () => {
  const fakes = createFakes();
  let workflowCalled = false;
  const server = await startServer({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async () => {
      workflowCalled = true;
      return analysisResult;
    },
  });

  try {
    const run = await fetch(
      `${server.baseURL}/api/copilotkit/agent/default/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: runBody('unknown-thread'),
      },
    );
    const stream = await run.text();

    assert.match(stream, /请先在聊天面板上传 DOCX/);
    assert.equal(workflowCalled, false);
  } finally {
    server.close();
  }
});

/* ------------------------------------------------------------------ */
/* Agent                                                               */
/* ------------------------------------------------------------------ */

test('streams workflow status and a final summary into the chat', async () => {
  const fakes = createFakes();
  let workflowInput: WorkflowInput | undefined;

  const agent = new BidWorkflowAgent({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async (input) => {
      workflowInput = input;
      emitStatus(fakes.listeners, '正在解析文档…');
      emitStatus(fakes.listeners, '判断完成：技术方案 → modify', 'group_completed');
      return analysisResult;
    },
  });

  const events = await collectEvents(agent.run(inputFor()));

  assert.equal(events[0].type, EventType.RUN_STARTED);
  assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
  assert.ok(events.some((event) => event.type === EventType.TEXT_MESSAGE_START));
  assert.ok(events.some((event) => event.type === EventType.TEXT_MESSAGE_END));

  const text = textOf(events);
  assert.match(text, /正在解析文档/);
  assert.match(text, /判断完成：技术方案 → modify/);
  assert.match(text, /分析完成/);
  assert.match(text, /技术方案/);
  assert.match(text, /修改/);
  assert.match(text, /analysis-1/);

  assert.deepEqual(workflowInput, {
    runId: 'analysis-1',
    documentId: 'doc-1',
    documentPath: 'C:/uploads/sample.docx',
    requirements: '请补全技术方案。',
  });
  assert.deepEqual(fakes.created[0], {
    threadId: 'thread-1',
    documentId: 'doc-1',
    requirements: '请补全技术方案。',
  });
  assert.equal(fakes.failed.length, 0);
});

test('asks the user to upload a DOCX when the thread has no document', async () => {
  const fakes = createFakes();
  let workflowCalled = false;
  const agent = new BidWorkflowAgent({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async () => {
      workflowCalled = true;
      return analysisResult;
    },
  });

  const events = await collectEvents(agent.run(inputFor('unknown-thread')));
  const text = textOf(events);

  assert.match(text, /请先在聊天面板上传 DOCX/);
  assert.equal(workflowCalled, false);
  assert.deepEqual(fakes.failed, []);
  assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
});

test('asks for requirements when the last user message is empty', async () => {
  const fakes = createFakes();
  let workflowCalled = false;
  const agent = new BidWorkflowAgent({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async () => {
      workflowCalled = true;
      return analysisResult;
    },
  });

  const events = await collectEvents(agent.run(inputFor('thread-1', '   ')));

  assert.match(textOf(events), /请输入招标要求/);
  assert.equal(workflowCalled, false);
});

test('emits RUN_ERROR and marks the run failed when the workflow throws', async () => {
  const fakes = createFakes();
  const agent = new BidWorkflowAgent({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async () => {
      emitStatus(fakes.listeners, '正在解析文档…');
      throw new Error('LLM 超时');
    },
  });

  const events = await collectEvents(agent.run(inputFor()));

  assert.equal(events.at(-1)?.type, EventType.RUN_ERROR);
  assert.match(textOf(events), /分析失败：LLM 超时/);
  assert.equal(fakes.failed.length, 1);
  assert.equal(fakes.failed[0].message, 'LLM 超时');
});

test('formats a non-Error workflow failure without [object Object]', async () => {
  const fakes = createFakes();
  const agent = new BidWorkflowAgent({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async () => {
      throw { message: 'LLM 分组未覆盖全部块' };
    },
  });

  const events = await collectEvents(agent.run(inputFor()));

  assert.equal(events.at(-1)?.type, EventType.RUN_ERROR);
  assert.match(textOf(events), /分析失败：LLM 分组未覆盖全部块/);
  assert.doesNotMatch(textOf(events), /\[object Object\]/);
  assert.equal(fakes.failed[0].message, 'LLM 分组未覆盖全部块');
});

test('clone keeps dependencies usable', async () => {
  const fakes = createFakes();
  let workflowCalls = 0;
  const agent = new BidWorkflowAgent({
    documents: fakes.documents,
    runs: fakes.runs,
    startWorkflow: async () => {
      workflowCalls += 1;
      return analysisResult;
    },
  });

  const cloned = agent.clone();
  await collectEvents(cloned.run(inputFor()));

  assert.equal(workflowCalls, 1);
  assert.equal(cloned.agentId, agent.agentId);
});
