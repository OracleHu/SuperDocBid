/**
 * 文件：agents.ts
 * 职责：定义标书分析 workflow 使用的 Agent、Agent 系统提示词入口和模型选择规则。
 * 数据流：AppConfig → provider 对应的 AI model → workflow Agent；
 * step2-group-generation.ts 调用 blockGroupingAgent，step3-fill-data-generation.ts 调用 fillDataAgent。
 * 说明：本文件只创建和配置 Agent，不解析 DOCX、不写 JSON，也不负责 workflow 编排。
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import type { AppConfig, LlmProvider } from '../config';
import { GROUPING_SYSTEM_PROMPT } from './step2-group-generation';
import { FILL_DATA_SYSTEM_PROMPT } from './step3-fill-data-generation';

/** provider 配置 → AI SDK 模型，供 workflow Agent 使用。 */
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

export interface WorkflowAgents {
  /** 对整篇 blocks 进行业务分组的 Agent。 */
  blockGroupingAgent: Agent;
  /** 为单个 Group 的每个 Block 生成带位置的业务填充数据的 Agent。 */
  fillDataAgent: Agent;
}

/**
 * 创建 workflow 所需的 Agent 集合。
 * Agent 在这里显式创建并命名，再由 runtime.ts 注入对应步骤，避免在步骤文件中隐藏 Agent 创建逻辑。
 */
export function createWorkflowAgents(config: AppConfig): WorkflowAgents {
  return {
    blockGroupingAgent: new Agent({
      id: 'block-grouping-agent',
      name: 'Block Grouping Agent',
      instructions: GROUPING_SYSTEM_PROMPT,
      model: modelForProvider(config, config.groupProvider),
    }),
    fillDataAgent: new Agent({
      id: 'fill-data-agent',
      name: 'Fill Data Agent',
      instructions: FILL_DATA_SYSTEM_PROMPT,
      model: modelForProvider(config, config.groupProvider),
    }),
  };
}
