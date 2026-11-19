/**
 * T0.2 — 验证 Mastra + DeepSeek 的结构化输出。
 *
 * 运行：
 *   npx tsx --env-file=.env scripts/spike-mastra.ts
 *
 * 没有真实 DEEPSEEK_API_KEY 时只构造 provider/agent 并退出 0，
 * 仍可检查导入与版本兼容性。
 */
import { Agent } from '@mastra/core/agent';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';

const apiKey = process.env.DEEPSEEK_API_KEY ?? '';
const baseURL = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com';
const modelId = process.env.DEEPSEEK_MODEL ?? 'deepseek-flash';
const isPlaceholder = !apiKey || /your|placeholder|xxx/i.test(apiKey);

const GroupingSchema = z.object({
  groups: z.array(
    z.object({
      title: z.string(),
      blockIds: z.array(z.string()),
    }),
  ),
});

const provider = createOpenAICompatible({
  name: 'deepseek',
  baseURL,
  apiKey: apiKey || 'placeholder',
});

const agent = new Agent({
  id: 'spike-grouping-agent',
  name: 'Spike Grouping Agent',
  instructions: '你是一个文档结构分组助手，只输出符合 schema 的 JSON。',
  model: provider.chatModel(modelId),
});

async function main(): Promise<void> {
  console.log('--- T0.2 Mastra + DeepSeek spike ---');
  console.log(
    JSON.stringify(
      {
        baseURL,
        modelId,
        apiKeyConfigured: !isPlaceholder,
        provider: 'deepseek (openai-compatible)',
        agentId: agent.id,
      },
      null,
      2,
    ),
  );

  if (isPlaceholder) {
    console.log('SKIP live call: DEEPSEEK_API_KEY is missing or still the placeholder.');
    return;
  }

  const blocks = [
    { nodeId: 'a1', nodeType: 'heading', text: '项目概述' },
    { nodeId: 'a2', nodeType: 'paragraph', text: '本项目为……' },
    { nodeId: 'b1', nodeType: 'heading', text: '技术方案' },
    { nodeId: 'b2', nodeType: 'paragraph', text: '待补充' },
  ];

  const response = await agent.generate(
    `把下面的文档块按语义分组，保持顺序，每个块只能出现一次：\n${JSON.stringify(blocks)}`,
    { structuredOutput: { schema: GroupingSchema } },
  );

  console.log('response.object:');
  console.log(JSON.stringify(response.object, null, 2));
}

main().catch((error: unknown) => {
  console.error('T0.2 failed:', error);
  process.exitCode = 1;
});
