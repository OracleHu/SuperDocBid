/** 文件：runtime.test.ts；覆盖：Agent 模型选择、Agent 创建、workflow 启动器错误归一化。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../../config';
import {
  createWorkflowAgents,
  modelForProvider,
} from '../../workflow/agents';
import {
  createWorkflowStarter,
  type BidAnalysisWorkflow,
} from '../../workflow/runtime';

const deepseekConfig = loadConfig({
  DEEPSEEK_API_KEY: 'sk-test-key',
  DATA_DIR: './data',
});

const vllmConfig = loadConfig({
  GROUP_PROVIDER: 'vllm',
  VLLM_MODEL: 'Qwen/Qwen3-32B',
  DEEPSEEK_API_KEY: '',
  DATA_DIR: './data',
});

test('modelForProvider selects the DeepSeek model', () => {
  const model = modelForProvider(deepseekConfig, 'deepseek') as {
    modelId: string;
  };

  assert.equal(model.modelId, 'deepseek-flash');
});

test('modelForProvider selects the vLLM model', () => {
  const model = modelForProvider(vllmConfig, 'vllm') as { modelId: string };

  assert.equal(model.modelId, 'Qwen/Qwen3-32B');
});

test('createWorkflowAgents builds the grouping agent', async () => {
  const agents = createWorkflowAgents(deepseekConfig);

  assert.equal(agents.blockGroupingAgent.id, 'block-grouping-agent');
  assert.match(String(await agents.blockGroupingAgent.getInstructions()), /分组/);
  assert.equal(agents.fillDataAgent.id, 'fill-data-agent');
  assert.match(String(await agents.fillDataAgent.getInstructions()), /每一个 Block/);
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
        originalName: 'sample.docx',
      }),
    /LLM 分组未覆盖全部块/,
  );
});
