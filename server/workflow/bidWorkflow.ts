import type { Agent } from '@mastra/core/agent';
import { createWorkflow } from '@mastra/core/workflows';
import type { AppConfig } from '../config';
import type { RunRegistry } from '../services';
import type { SuperdocApi } from '../superdoc';
import { WorkflowInputSchema, WorkflowOutputSchema } from './schemas';
import {
  createFinalizeStep,
  createGroupBlocksStep,
  createJudgeGroupStep,
  createParseDocumentStep,
} from './steps';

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
