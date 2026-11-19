/**
 * 文件：chat.ts
 * 职责：CopilotKit runtime 与自定义 AG-UI Agent，把 workflow 事件写成聊天文本流。
 * 数据流：threadId → 上传文档 → workflow → 进度文本流/完成提示。
 */
import { randomUUID } from 'node:crypto';
import { CopilotRuntime } from '@copilotkit/runtime/v2';
import { createCopilotExpressHandler } from '@copilotkit/runtime/v2/express';
import { AbstractAgent } from '@ag-ui/client';
import {
  EventType,
  type BaseEvent,
  type RunAgentInput,
} from '@ag-ui/core';
import { Observable } from 'rxjs';
import type { GroupingResult } from '../shared/contracts';
import type { DocumentRegistry, RunRegistry } from './state';
import type { WorkflowInput } from './workflow/schemas';

/** CopilotKit runtime 需要的依赖。 */
export interface CopilotDeps {
  documents: DocumentRegistry;
  runs: RunRegistry;
  startWorkflow: (input: WorkflowInput) => Promise<GroupingResult>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') {
      return message;
    }
  }
  return String(error);
}

/** 数据流：GroupingResult → 聊天里的完成提示（不展示分组明细）。 */
function buildSummary(result: GroupingResult): string {
  return [
    '### 分组完成',
    '',
    `共 ${result.groups.length} 组。`,
    `结果已保存：${result.groupsPath}`,
    `运行 ID：${result.runId}`,
  ].join('\n');
}

/**
 * 自定义 AG-UI Agent：把一次 CopilotKit run 转成 Mastra workflow 调用，
 * 并把 RunRegistry 事件实时写成聊天文本流。
 */
export class BidWorkflowAgent extends AbstractAgent {
  private readonly deps: CopilotDeps;

  constructor(deps: CopilotDeps) {
    super({
      agentId: 'default',
      description: '标书分析工作流 Agent',
      threadId: '',
    });
    this.deps = deps;
  }

  /** CopilotKit runtime 会 clone agent；依赖必须一并复制。 */
  override clone(): BidWorkflowAgent {
    const copy = new BidWorkflowAgent(this.deps);
    copy.agentId = this.agentId;
    copy.description = this.description;
    copy.threadId = this.threadId;
    copy.messages = [...this.messages];
    copy.state = structuredClone(this.state);
    return copy;
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    const { documents, runs, startWorkflow } = this.deps;

    return new Observable<BaseEvent>((subscriber) => {
      let closed = false;
      const messageId = randomUUID();

      const emit = (event: BaseEvent) => {
        if (!closed) {
          subscriber.next(event);
        }
      };
      const append = (delta: string) =>
        emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta });
      const endMessage = () =>
        emit({ type: EventType.TEXT_MESSAGE_END, messageId });
      const finishRun = () => {
        endMessage();
        emit({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        });
        subscriber.complete();
      };

      emit({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      });
      emit({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: 'assistant',
      });

      // 数据流：threadId → 上传文档；上传后前端自动触发本次 run。
      const stored = documents.getForThread(input.threadId);

      if (!stored) {
        append('请先在聊天面板上传 DOCX 文件。');
        finishRun();
        return;
      }

      const record = runs.create({
        threadId: input.threadId,
        documentId: stored.documentId,
      });
      append(`开始分析「${stored.originalName}」…\n`);

      // 数据流：RunRegistry 事件 → 聊天文本增量。
      const unsubscribe = runs.subscribe(record.runId, (event) => {
        append(`\n• ${event.message}`);
      });

      void (async () => {
        try {
          const result = await startWorkflow({
            runId: record.runId,
            documentId: stored.documentId,
            documentPath: stored.path,
            originalName: stored.originalName,
          });
          append(`\n\n${buildSummary(result)}`);
          finishRun();
        } catch (error) {
          const message = errorMessage(error);
          await runs
            .fail(record.runId, new Error(message))
            .catch(() => undefined);
          append(`\n\n分析失败：${message}`);
          endMessage();
          emit({ type: EventType.RUN_ERROR, message });
          subscriber.complete();
        } finally {
          unsubscribe();
        }
      })();

      return () => {
        closed = true;
        unsubscribe();
      };
    });
  }
}

/** 数据流：CopilotKit 聊天请求 → 自定义 Agent → Mastra workflow。 */
export function createCopilotRouter(options: CopilotDeps) {
  const runtime = new CopilotRuntime({
    agents: { default: new BidWorkflowAgent(options) },
  });

  return createCopilotExpressHandler({
    runtime,
    basePath: '/api/copilotkit',
    cors: true,
    activateChannels: false,
  });
}
