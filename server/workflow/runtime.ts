/**
 * 文件：runtime.ts
 * 职责：创建标书分析运行时，串联 workflow 步骤，并把 Mastra 的运行结果转换成业务结果。
 * 数据流：HTTP/AG-UI 请求 → createBidRuntime → step1-document-parse.ts
 * → step2-group-generation.ts → step3-fill-data-generation.ts → GroupingResult。
 * Agent 位置：Agent 实例和模型选择统一定义在同目录的 agents.ts，本文件只负责编排和启动。
 * 输入/输出：WorkflowInput（runId、documentPath 等）→ 三个 step 文件
 * → WorkflowOutput（GroupingResult）。
 */
import { createWorkflow } from '@mastra/core/workflows';
import type { Agent } from '@mastra/core/agent';
import type { GroupingResult } from '../../shared/contracts';
import type { AppConfig } from '../config';
import type { RunRegistry } from '../state';
import type { SuperdocApi } from '../superdoc';
import { createGroupBlocksStep } from './step2-group-generation';
import { createParseDocumentStep } from './step1-document-parse';
import { createFillDataStep } from './step3-fill-data-generation';
import { createWorkflowAgents } from './agents';
import {
  WorkflowInputSchema,
  WorkflowOutputSchema,
  type WorkflowInput,
} from './schemas';

/** 组装一次标书分析运行所需的依赖。 */
export interface CreateBidRuntimeOptions {
  config: AppConfig;
  runs: RunRegistry;
  superdocApi: SuperdocApi;
}

/** 组装一次标书分析所需的 Agent 与 workflow；Agent 创建委托给 agents.ts。 */
export function createBidRuntime(options: CreateBidRuntimeOptions) {
  const { config, runs, superdocApi } = options;
  const agents = createWorkflowAgents(config);
  const bidAnalysisWorkflow = createBidWorkflow({
    runs,
    superdocApi,
    blockGroupingAgent: agents.blockGroupingAgent,
    fillDataAgent: agents.fillDataAgent,
  });

  return { bidAnalysisWorkflow };
}

export type BidAnalysisWorkflow = ReturnType<typeof createBidWorkflow>;

/** Mastra 失败结果里的 error 可能是普通对象，这里统一成 Error。 */
function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === 'string' && error.trim() !== '') {
    return new Error(error);
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim() !== '') {
      return new Error(message);
    }
  }
  return new Error('workflow 执行失败。');
}

/**
 * 数据流：AG-UI 请求 → 新建 Mastra run → 执行 workflow → GroupingResult。
 * workflow 非 success 时抛出 Error，由 Agent 转成 RUN_ERROR。
 */
export function createWorkflowStarter(workflow: BidAnalysisWorkflow) {
  return async (input: WorkflowInput): Promise<GroupingResult> => {
    const run = await workflow.createRun();
    const output = await run.start({ inputData: input });

    if (output.status !== 'success') {
      throw output.status === 'failed'
        ? toError(output.error)
        : new Error(`workflow 未成功完成：${output.status}`);
    }

    return output.result;
  };
}

/** workflow 编排的依赖；测试可注入 fake Agent 和 SuperDoc API。 */
export interface BidWorkflowDeps {
  runs: RunRegistry;
  superdocApi: SuperdocApi;
  blockGroupingAgent: Agent;
  fillDataAgent: Agent;
}

/**
 * 数据流：DOCX → step1-document-parse.ts 解析 blocks
 * → step2-group-generation.ts 调用 agents.ts 中的 blockGroupingAgent
 * → llm-group-validator.ts 校验映射 → groups.json
 * → step3-fill-data-generation.ts 调用 fillDataAgent → fill-data/{groupId}.json。
 *
 * 步骤依赖通过闭包注入，便于单测替换为 fake；Mastra 只负责编排。
 */
export function createBidWorkflow(deps: BidWorkflowDeps) {
  // 第一步：读取 DOCX 的顶层 Block，生成分析快照并写入 blocks.json。
  const parseDocumentWithSuperdocStep = createParseDocumentStep({
    runs: deps.runs,
    superdocApi: deps.superdocApi,
  });
  // 第二步：把第一步的 blocks 和 agents.ts 创建的 Agent 注入分组步骤，再写入 groups.json。
  const groupBlocksWithAgentStep = createGroupBlocksStep({
    runs: deps.runs,
    blockGroupingAgent: deps.blockGroupingAgent,
  });
  // 第三步：只选择第一个 Group，为其全部 Block 生成带位置的业务填充数据并落盘。
  const fillDataForFirstGroupStep = createFillDataStep({
    runs: deps.runs,
    fillDataAgent: deps.fillDataAgent,
  });

  return createWorkflow({
    id: 'bid-document-analysis',
    inputSchema: WorkflowInputSchema,
    outputSchema: WorkflowOutputSchema,
  })
    .then(parseDocumentWithSuperdocStep)
    .then(groupBlocksWithAgentStep)
    .then(fillDataForFirstGroupStep)
    .commit();
}
