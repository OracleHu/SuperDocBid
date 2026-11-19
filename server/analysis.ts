/**
 * 文件：analysis.ts
 * 职责：模型与 Agent 创建、标书分析 workflow 组装、workflow 启动器。
 * 数据流：provider 配置 → 模型 → Agent → Mastra workflow → BidAnalysisResult。
 */
import { Agent } from '@mastra/core/agent';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createWorkflow } from '@mastra/core/workflows';
import type { BidAnalysisResult } from '../shared/contracts';
import type { AppConfig, LlmProvider } from './config';
import type { RunRegistry } from './state';
import type { SuperdocApi } from './superdoc';
import {
  createFinalizeStep,
  createGroupBlocksStep,
  createJudgeGroupStep,
  createParseDocumentStep,
  GROUPING_SYSTEM_PROMPT,
  JUDGE_SYSTEM_PROMPT,
} from './workflow/steps';
import {
  WorkflowInputSchema,
  WorkflowOutputSchema,
  type WorkflowInput,
} from './workflow/schemas';

/** 两个 LLM 阶段：分组与逐组判断。 */
export type AgentStage = 'group' | 'judge';

/** provider 配置 → AI SDK 模型；阶段路由决定使用 DeepSeek 还是 vLLM。 */
export function modelForProvider(config: AppConfig, provider: LlmProvider) {
  if (provider === 'deepseek') {
    return createOpenAICompatible({
      name: 'deepseek',
      baseURL: config.deepseek.baseURL,
      apiKey: config.deepseek.apiKey,
    }).chatModel(config.deepseek.model);
  }

  return createOpenAICompatible({
    name: 'vllm',
    baseURL: config.vllm.baseURL,
    apiKey: config.vllm.apiKey,
  }).chatModel(config.vllm.model);
}

export function modelForStage(config: AppConfig, stage: AgentStage) {
  const provider =
    stage === 'group' ? config.groupProvider : config.judgeProvider;
  return modelForProvider(config, provider);
}

export interface MastraWorkflowAgents {
  groupingAgent: Agent;
  judgeAgent: Agent;
}

/** 组装 workflow 的两个 Agent；模型由 GROUP_PROVIDER / JUDGE_PROVIDER 决定。 */
export function createMastraAgents(config: AppConfig): MastraWorkflowAgents {
  return {
    groupingAgent: new Agent({
      id: 'grouping-agent',
      name: 'Bid Grouping Agent',
      instructions: GROUPING_SYSTEM_PROMPT,
      model: modelForStage(config, 'group'),
    }),
    judgeAgent: new Agent({
      id: 'judge-agent',
      name: 'Bid Judge Agent',
      instructions: JUDGE_SYSTEM_PROMPT,
      model: modelForStage(config, 'judge'),
    }),
  };
}

/** 组装一次标书分析运行所需的依赖。 */
export interface CreateBidRuntimeOptions {
  config: AppConfig;
  runs: RunRegistry;
  superdocApi: SuperdocApi;
}

/** 组装一次标书分析所需的 Agent 与 workflow。 */
export function createBidRuntime(options: CreateBidRuntimeOptions) {
  const { config, runs, superdocApi } = options;
  const agents = createMastraAgents(config);
  const bidAnalysisWorkflow = createBidWorkflow({
    config,
    runs,
    superdocApi,
    groupingAgent: agents.groupingAgent,
    judgeAgent: agents.judgeAgent,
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
 * 数据流：AG-UI 请求 → 新建 Mastra run → 执行 workflow → BidAnalysisResult。
 * workflow 非 success 时抛出 Error，由 Agent 转成 RUN_ERROR。
 */
export function createWorkflowStarter(workflow: BidAnalysisWorkflow) {
  return async (input: WorkflowInput): Promise<BidAnalysisResult> => {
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

/** workflow 编排的依赖。 */
export interface BidWorkflowDeps {
  config: AppConfig;
  runs: RunRegistry;
  superdocApi: SuperdocApi;
  groupingAgent: Agent;
  judgeAgent: Agent;
}

/**
 * 数据流：DOCX → 块 → 分组 → 逐组决策 → 统计/落盘。
 *
 * 步骤依赖通过闭包注入，便于单测替换为 fake；Mastra 只负责编排与并发。
 */
export function createBidWorkflow(deps: BidWorkflowDeps) {
  const parseStep = createParseDocumentStep({
    runs: deps.runs,
    superdocApi: deps.superdocApi,
  });
  const groupStep = createGroupBlocksStep({
    runs: deps.runs,
    groupingAgent: deps.groupingAgent,
    config: deps.config,
  });
  const judgeStep = createJudgeGroupStep({
    runs: deps.runs,
    judgeAgent: deps.judgeAgent,
  });
  const finalizeStep = createFinalizeStep({ runs: deps.runs });

  return createWorkflow({
    id: 'bid-analysis',
    inputSchema: WorkflowInputSchema,
    outputSchema: WorkflowOutputSchema,
  })
    .then(parseStep)
    .then(groupStep)
    .foreach(judgeStep, { concurrency: deps.config.judgeConcurrency })
    .then(finalizeStep)
    .commit();
}
