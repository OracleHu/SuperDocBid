/** 文件：analysis.test.ts；覆盖：模型选择、Agent 创建、workflow 启动器错误归一化。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../config';
import {
  createMastraAgents,
  createWorkflowStarter,
  modelForStage,
  type BidAnalysisWorkflow,
} from '../analysis';

const deepseekConfig = loadConfig({
  DEEPSEEK_API_KEY: 'sk-test-key',
  DATA_DIR: './data',
});

const vllmConfig = loadConfig({
  GROUP_PROVIDER: 'vllm',
  JUDGE_PROVIDER: 'vllm',
  VLLM_MODEL: 'Qwen/Qwen3-32B',
  DEEPSEEK_API_KEY: '',
  DATA_DIR: './data',
});

test('modelForStage selects the DeepSeek model', () => {
  const groupModel = modelForStage(deepseekConfig, 'group') as {
    modelId: string;
  };
  const judgeModel = modelForStage(deepseekConfig, 'judge') as {
    modelId: string;
  };

  assert.equal(groupModel.modelId, 'deepseek-flash');
  assert.equal(judgeModel.modelId, 'deepseek-flash');
});

test('modelForStage selects the vLLM model', () => {
  const model = modelForStage(vllmConfig, 'judge') as { modelId: string };

  assert.equal(model.modelId, 'Qwen/Qwen3-32B');
});

test('createMastraAgents builds both workflow agents', async () => {
  const agents = createMastraAgents(deepseekConfig);

  assert.equal(agents.groupingAgent.id, 'grouping-agent');
  assert.equal(agents.judgeAgent.id, 'judge-agent');
  assert.match(String(await agents.groupingAgent.getInstructions()), /分组/);
});

test('createWorkflowStarter turns a failed result object into an Error', async () => {
  const workflow = {
    createRun: async () => ({
      start: async () => ({
        status: 'failed',
        error: { message: 'LLM 分组未覆盖全部块' },
      }),
    }),
  } as unknown as BidAnalysisWorkflow;
  const start = createWorkflowStarter(workflow);

  await assert.rejects(
    () =>
      start({
        runId: 'run-1',
        documentId: 'doc-1',
        documentPath: 'C:/tmp/sample.docx',
        requirements: '要求',
      }),
    /LLM 分组未覆盖全部块/,
  );
});
