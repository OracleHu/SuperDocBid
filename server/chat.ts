/**
 * 文件：chat.ts
 * 职责：连接 CopilotKit/AG-UI 与标书分析 workflow，把运行事件转换为前端可见的聊天文本。
 * 数据流：AG-UI 请求携带 threadId → DocumentRegistry 取已上传 DOCX → RunRegistry 创建运行
 * → runtime.ts 启动 workflow → RunRegistry 事件 → AG-UI 文本流 → 前端聊天窗口。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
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
  const firstGroup = result.groups[0];
  const fillDataPath = firstGroup
    ? path.join(
        path.dirname(result.documentPath),
        'fill-data',
        `${firstGroup.groupId}.json`,
      )
    : undefined;
  return [
    '### 分析完成',
    '',
    `共 ${result.groups.length} 组。`,
    `结果已保存：${result.groupsPath}`,
    fillDataPath ? `首个 Group 填充数据：${fillDataPath}` : '',
    `运行 ID：${result.runId}`,
  ].join('\n');
}

/**
 * 自定义 AG-UI Agent：把一次 CopilotKit run 转成 Mastra workflow 调用，
 * 并把 RunRegistry 事件实时写成聊天文本流。
 * 这里不直接解析文档；它只负责找到文档、创建 runId、启动 runtime.ts 和转发状态。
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

      // 第一步：根据 threadId 找到 http.ts 上传路由已经保存并绑定的 DOCX。
      const stored = documents.getForThread(input.threadId);

      if (!stored) {
        append('请先在聊天面板上传 DOCX 文件。');
        finishRun();
        return;
      }

      // 第二步：创建 running 记录；后续步骤事件和最终结果都挂在这个 runId 下。
      const record = runs.create({
        threadId: input.threadId,
        documentId: stored.documentId,
      });
      append(`开始分析「${stored.originalName}」…\n`);

      // 第三步：订阅 workflow 步骤事件，把“解析/分组/完成”等状态实时转成聊天增量。
      const unsubscribe = runs.subscribe(record.runId, (event) => {
        append(`\n• ${event.message}`);
      });

      void (async () => {
        try {
          // 第四步：runtime.ts 使用同一个 runId 执行 parse → group，并返回 groups.json 对应结果。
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
