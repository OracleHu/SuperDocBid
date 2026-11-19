/** 文件：steps.test.ts；覆盖：四个步骤、提示词构造与完整 workflow 编排。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '@mastra/core/agent';
import type {
  BidAnalysisResult,
  GroupDecision,
} from '../../../shared/contracts';
import type { RunEvent, RunRegistry } from '../../state';
import type { SuperdocApi, SuperdocBlock } from '../../superdoc';
import { createBidWorkflow } from '../../analysis';
import type { JudgeInput, ParseOutput, WorkflowInput } from '../../workflow/schemas';
import {
  buildGroupingPrompt,
  buildJudgePrompt,
  createFinalizeStep,
  createGroupBlocksStep,
  createJudgeGroupStep,
  createParseDocumentStep,
  GROUPING_SYSTEM_PROMPT,
  JUDGE_SYSTEM_PROMPT,
} from '../../workflow/steps';

type RecordedEvent = { runId: string; event: Omit<RunEvent, 'at'> };

function createFakeRuns() {
  const events: RecordedEvent[] = [];
  const finished: BidAnalysisResult[] = [];
  const startedAt = '2026-11-18T12:00:00.000Z';

  const runs = {
    emit: (runId: string, event: Omit<RunEvent, 'at'>) => {
      events.push({ runId, event });
    },
    get: (runId: string) => ({ runId, startedAt }),
    finish: async (_runId: string, result: BidAnalysisResult) => {
      finished.push(result);
    },
  } as unknown as RunRegistry;

  return { runs, events, finished };
}

function block(
  ordinal: number,
  nodeId: string,
  text: string,
  overrides: Partial<SuperdocBlock> = {},
): SuperdocBlock {
  return {
    ordinal,
    nodeId,
    nodeType: 'paragraph',
    text,
    textPreview: text,
    isEmpty: text.trim() === '',
    ...overrides,
  };
}

const blocks: SuperdocBlock[] = [
  block(0, 'b0', '技术方案', {
    nodeType: 'heading',
    headingLevel: 1,
  }),
  block(1, 'b1', '正文内容'),
];

const workflowInput: WorkflowInput = {
  runId: 'run-1',
  documentId: 'doc-1',
  documentPath: 'C:/tmp/sample.docx',
  requirements: '必须提供技术方案。',
};

const parseOutput: ParseOutput = {
  runId: 'run-1',
  documentId: 'doc-1',
  requirements: workflowInput.requirements,
  blocks,
};

const judgeInput: JudgeInput = {
  runId: 'run-1',
  requirements: workflowInput.requirements,
  groupId: 'g1',
  title: '技术方案',
  blockIds: ['b0', 'b1'],
  text: '技术方案\n正文内容',
};

test('parse-document reads blocks with includeText and preserves raw fields', async () => {
  const calls: unknown[] = [];
  const rawBlocks = [
    {
      ordinal: 0,
      nodeId: 'b0',
      nodeType: 'heading',
      textPreview: '技术方案',
      text: '  技术方案\n',
      isEmpty: false,
      styleId: '2',
      headingLevel: 1,
      paragraphNumbering: { numId: 1, level: 1 },
      numbering: { marker: '1.1', path: [1, 1], kind: 'ordered' },
      extraField: 'keep-me',
    },
    {
      ordinal: 1,
      nodeId: 'b1',
      nodeType: 'paragraph',
      textPreview: '正文内容',
      text: '正文内容',
      isEmpty: false,
    },
  ] as unknown as SuperdocBlock[];

  const superdocApi = {
    readBlocks: async (path: string, options: unknown) => {
      calls.push({ path, options });
      return {
        total: rawBlocks.length,
        blocks: rawBlocks,
        reviewMode: 'final',
        revision: '0',
      };
    },
  } as unknown as SuperdocApi;
  const { runs, events } = createFakeRuns();
  const step = createParseDocumentStep({ runs, superdocApi });

  const output = await step.execute!({ inputData: workflowInput } as never);

  assert.deepEqual(calls, [
    { path: 'C:/tmp/sample.docx', options: { includeText: true } },
  ]);
  assert.equal(
    (output as ParseOutput).blocks,
    rawBlocks,
    'blocks must pass through by reference, not be remapped',
  );

  const first = (output as ParseOutput).blocks[0] as unknown as {
    text: string;
    paragraphNumbering: unknown;
    extraField: string;
  };
  assert.equal(first.text, '  技术方案\n', 'text must not be trimmed');
  assert.deepEqual(first.paragraphNumbering, { numId: 1, level: 1 });
  assert.equal(first.extraField, 'keep-me');

  assert.deepEqual(
    events.map((entry) => entry.event.type),
    ['step_started', 'step_completed'],
  );
  assert.match(events[1].event.message, /2 个块/);
});

test('group-blocks turns LLM groups into JudgeInput[]', async () => {
  const prompts: string[] = [];
  const groupingAgent = {
    generate: async (prompt: string) => {
      prompts.push(prompt);
      return {
        object: { groups: [{ title: '技术方案', blockIds: ['b0', 'b1'] }] },
      };
    },
  } as unknown as Agent;
  const { runs, events } = createFakeRuns();
  const step = createGroupBlocksStep({
    runs,
    groupingAgent,
    config: {
      maxGroupChars: 100,
    },
  });

  const output = (await step.execute!({
    inputData: parseOutput,
  } as never)) as JudgeInput[];

  assert.equal(output.length, 1);
  assert.equal(output[0].groupId, 'g1');
  assert.equal(output[0].title, '技术方案');
  assert.deepEqual(output[0].blockIds, ['b0', 'b1']);
  assert.equal(output[0].text, '技术方案\n正文内容');
  assert.equal(prompts.length, 1, 'whole document must be sent in one LLM call');
  assert.match(prompts[0], /"nodeId":"b0"/);
  assert.match(prompts[0], /"nodeId":"b1"/);
  assert.match(events.at(-1)?.event.message ?? '', /分组完成：1 组/);
});

test('group-blocks rejects when the LLM fails twice', async () => {
  let calls = 0;
  const groupingAgent = {
    generate: async () => {
      calls += 1;
      throw new Error('LLM down');
    },
  } as unknown as Agent;
  const { runs } = createFakeRuns();
  const step = createGroupBlocksStep({
    runs,
    groupingAgent,
    config: {
      maxGroupChars: 100,
    },
  });

  await assert.rejects(
    () => step.execute!({ inputData: parseOutput } as never),
    /LLM down/,
  );
  assert.equal(calls, 2);
});

test('group-blocks rejects when the LLM omits blocks', async () => {
  let calls = 0;
  const groupingAgent = {
    generate: async () => {
      calls += 1;
      return {
        object: { groups: [{ title: '只给第一块', blockIds: ['b0'] }] },
      };
    },
  } as unknown as Agent;
  const { runs } = createFakeRuns();
  const step = createGroupBlocksStep({
    runs,
    groupingAgent,
    config: {
      maxGroupChars: 100,
    },
  });

  await assert.rejects(
    () => step.execute!({ inputData: parseOutput } as never),
    /未覆盖全部块：1 个块未分组（b1）/,
  );
  assert.equal(calls, 1, 'invalid grouping must terminate without retry');
});

test('judge-group returns a decision with server-side group metadata', async () => {
  const judgeAgent = {
    generate: async () => ({
      object: {
        action: 'modify',
        reason: '缺少架构说明',
        matchedRequirements: ['必须提供技术方案。'],
        suggestions: ['补充架构说明'],
      },
    }),
  } as unknown as Agent;
  const { runs, events } = createFakeRuns();
  const step = createJudgeGroupStep({ runs, judgeAgent });

  const decision = await step.execute!({ inputData: judgeInput } as never);

  assert.deepEqual(decision, {
    groupId: 'g1',
    title: '技术方案',
    blockIds: ['b0', 'b1'],
    action: 'modify',
    reason: '缺少架构说明',
    matchedRequirements: ['必须提供技术方案。'],
    suggestions: ['补充架构说明'],
  });
  assert.deepEqual(
    events.map((entry) => entry.event.type),
    ['group_started', 'group_completed'],
  );
});

test('judge-group degrades to noop when the LLM fails twice', async () => {
  let calls = 0;
  const judgeAgent = {
    generate: async () => {
      calls += 1;
      throw new Error('judge down');
    },
  } as unknown as Agent;
  const { runs, events } = createFakeRuns();
  const step = createJudgeGroupStep({ runs, judgeAgent });

  const decision = (await step.execute!({
    inputData: judgeInput,
  } as never)) as GroupDecision;

  assert.equal(calls, 2);
  assert.equal(decision.action, 'noop');
  assert.equal(decision.error, 'judge down');
  assert.match(decision.reason, /判断失败/);
  assert.ok(events.some((entry) => entry.event.type === 'warning'));
});

test('finalize counts decisions and persists the result', async () => {
  const { runs, events, finished } = createFakeRuns();
  const step = createFinalizeStep({ runs });
  const decisions = [
    {
      groupId: 'g1',
      title: 'A',
      blockIds: ['b0'],
      action: 'modify' as const,
      reason: 'x',
      matchedRequirements: [],
      suggestions: [],
    },
    {
      groupId: 'g2',
      title: 'B',
      blockIds: ['b1'],
      action: 'fill' as const,
      reason: 'y',
      matchedRequirements: [],
      suggestions: [],
    },
    {
      groupId: 'g3',
      title: 'C',
      blockIds: ['b2'],
      action: 'noop' as const,
      reason: 'z',
      matchedRequirements: [],
      suggestions: [],
    },
  ];

  const result = (await step.execute!({
    inputData: decisions,
    getInitData: () => workflowInput,
  } as never)) as BidAnalysisResult;

  assert.deepEqual(result.counts, { modify: 1, fill: 1, noop: 1 });
  assert.equal(result.runId, 'run-1');
  assert.equal(result.documentId, 'doc-1');
  assert.deepEqual(finished, [result]);
  assert.match(events.at(-1)?.event.message ?? '', /修改 1/);
});

test('finalize emits the completion event before persisting', async () => {
  let finished = false;
  const emittedBeforeFinish: boolean[] = [];
  const runs = {
    get: () => ({ startedAt: '2026-11-18T12:00:00.000Z' }),
    emit: () => {
      emittedBeforeFinish.push(!finished);
    },
    finish: async () => {
      finished = true;
    },
  } as unknown as RunRegistry;
  const step = createFinalizeStep({ runs });

  await step.execute!({
    inputData: [],
    getInitData: () => workflowInput,
  } as never);

  assert.deepEqual(emittedBeforeFinish, [true]);
  assert.equal(finished, true);
});

test('the composed workflow runs parse → group → judge → finalize', async () => {
  const { runs, finished } = createFakeRuns();
  const superdocApi = {
    readBlocks: async () => ({
      total: 2,
      blocks: [
        {
          ordinal: 0,
          nodeId: 'b0',
          nodeType: 'heading',
          textPreview: '技术方案',
          text: '技术方案',
          isEmpty: false,
          headingLevel: 1,
        },
        {
          ordinal: 1,
          nodeId: 'b1',
          nodeType: 'paragraph',
          textPreview: '正文内容',
          text: '正文内容',
          isEmpty: false,
        },
      ],
      reviewMode: 'final',
      revision: '0',
    }),
  } as unknown as SuperdocApi;
  const groupingAgent = {
    generate: async () => ({
      object: { groups: [{ title: '技术方案', blockIds: ['b0', 'b1'] }] },
    }),
  } as unknown as Agent;
  const judgeAgent = {
    generate: async () => ({
      object: {
        action: 'modify',
        reason: '需要补充',
        matchedRequirements: [],
        suggestions: ['补充'],
      },
    }),
  } as unknown as Agent;

  const workflow = createBidWorkflow({
    config: {
      judgeConcurrency: 2,
      maxGroupChars: 100,
    } as never,
    runs,
    superdocApi,
    groupingAgent,
    judgeAgent,
  });

  const run = await workflow.createRun();
  const output = await run.start({ inputData: workflowInput });

  assert.equal(output.status, 'success');
  if (output.status === 'success') {
    assert.deepEqual(output.result.counts, {
      modify: 1,
      fill: 0,
      noop: 0,
    });
  }
  assert.equal(finished.length, 1);
});

test('the composed workflow fails when grouping is invalid', async () => {
  const { runs, finished } = createFakeRuns();
  const superdocApi = {
    readBlocks: async () => ({
      total: 2,
      blocks: [
        {
          ordinal: 0,
          nodeId: 'b0',
          nodeType: 'heading',
          textPreview: '技术方案',
          text: '技术方案',
          isEmpty: false,
          headingLevel: 1,
        },
        {
          ordinal: 1,
          nodeId: 'b1',
          nodeType: 'paragraph',
          textPreview: '正文内容',
          text: '正文内容',
          isEmpty: false,
        },
      ],
      reviewMode: 'final',
      revision: '0',
    }),
  } as unknown as SuperdocApi;
  const groupingAgent = {
    generate: async () => ({
      object: { groups: [{ title: '只给第一块', blockIds: ['b0'] }] },
    }),
  } as unknown as Agent;
  let judgeCalls = 0;
  const judgeAgent = {
    generate: async () => {
      judgeCalls += 1;
      return {
        object: {
          action: 'modify',
          reason: '需要补充',
          matchedRequirements: [],
          suggestions: ['补充'],
        },
      };
    },
  } as unknown as Agent;

  const workflow = createBidWorkflow({
    config: {
      judgeConcurrency: 2,
      maxGroupChars: 100,
    } as never,
    runs,
    superdocApi,
    groupingAgent,
    judgeAgent,
  });

  const run = await workflow.createRun();
  const output = await run.start({ inputData: workflowInput });

  assert.equal(output.status, 'failed');
  assert.equal(judgeCalls, 0, 'judge must not run after a grouping failure');
  assert.equal(finished.length, 0, 'finalize must not persist a partial result');
});

const promptBlocks: SuperdocBlock[] = [
  {
    ordinal: 1,
    nodeId: 'h1',
    nodeType: 'heading',
    text: '技术方案',
    textPreview: '技术方案',
    isEmpty: false,
    headingLevel: 1,
    numbering: { marker: '1', path: [1], kind: 'ordered' },
  },
  {
    ordinal: 2,
    nodeId: 'p1',
    nodeType: 'paragraph',
    text: 'x'.repeat(2000),
    textPreview: 'x'.repeat(100),
    isEmpty: false,
  },
];

test('buildGroupingPrompt includes every nodeId and full block text', () => {
  const prompt = buildGroupingPrompt(promptBlocks);

  assert.match(prompt, /"nodeId":"h1"/);
  assert.match(prompt, /"nodeId":"p1"/);
  assert.match(prompt, /"headingLevel":1/);
  assert.match(prompt, /"numbering":\{"marker":"1"/);
  assert.ok(
    prompt.includes('x'.repeat(2000)),
    'full block text must be sent, not truncated',
  );
  assert.match(prompt, /请对整个文档的块分组/);
});

test('buildJudgePrompt includes requirements, group content and action definitions', () => {
  const prompt = buildJudgePrompt({
    requirements: '必须提供三年质保。',
    title: '售后服务',
    text: '提供一年质保。',
    blockIds: ['a1', 'a2'],
  });

  assert.match(prompt, /三年质保/);
  assert.match(prompt, /售后服务/);
  assert.match(prompt, /提供一年质保/);
  assert.match(prompt, /a1, a2/);
  assert.match(prompt, /modify\|fill\|noop/);
});

test('system prompts define the three actions', () => {
  assert.match(GROUPING_SYSTEM_PROMPT, /nodeId/);
  assert.match(JUDGE_SYSTEM_PROMPT, /modify/);
  assert.match(JUDGE_SYSTEM_PROMPT, /fill/);
  assert.match(JUDGE_SYSTEM_PROMPT, /noop/);
});
