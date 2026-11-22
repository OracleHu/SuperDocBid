/** 文件：step1-and-step2.test.ts；覆盖两个 workflow 步骤、分组提示词与完整 workflow。 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Agent } from '@mastra/core/agent';
import type { GroupingResult } from '../../../shared/contracts';
import type { RunEvent, RunRegistry } from '../../state';
import type { SuperdocApi, SuperdocBlock } from '../../superdoc';
import { createBidWorkflow } from '../../workflow/runtime';
import {
  GroupingOutputSchema,
  type ParseOutput,
  type RawGroup,
  type WorkflowInput,
} from '../../workflow/schemas';
import {
  buildGroupingPrompt,
  createGroupBlocksStep,
  GROUPING_SYSTEM_PROMPT,
} from '../../workflow/step2-group-generation';
import { createParseDocumentStep } from '../../workflow/step1-document-parse';

type RecordedEvent = { runId: string; event: Omit<RunEvent, 'at'> };

function createFakeRuns() {
  const events: RecordedEvent[] = [];
  const finished: GroupingResult[] = [];
  const startedAt = '2026-11-18T12:00:00.000Z';

  const runs = {
    emit: (runId: string, event: Omit<RunEvent, 'at'>) => {
      events.push({ runId, event });
    },
    get: (runId: string) => ({ runId, startedAt }),
    finish: async (_runId: string, result: GroupingResult) => {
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

function llmGroup(
  groupId: string,
  groupName: string,
  startOrdinal: number,
  endOrdinal: number,
  nodeIds: string[],
  overrides: Partial<RawGroup> = {},
): RawGroup {
  return {
    group_id: groupId,
    group_name: groupName,
    category: 'COVER',
    start_ordinal: startOrdinal,
    end_ordinal: endOrdinal,
    node_ids: nodeIds,
    reason: '按连续 ordinal 和封面标题分组',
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

function workflowInputFor(dir: string): WorkflowInput {
  return {
    runId: 'run-1',
    documentId: 'doc-1',
    documentPath: path.join(dir, 'sample.docx'),
    originalName: 'sample.docx',
  };
}

function parseOutputFor(dir: string): ParseOutput {
  return { ...workflowInputFor(dir), blocks };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'superdoc-steps-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('parse-document removes duplicate textPreview and preserves other fields', async () => {
  await withTempDir(async (dir) => {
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
      readBlocks: async (filePath: string, options: unknown) => {
        calls.push({ path: filePath, options });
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
    const input = workflowInputFor(dir);

    const output = await step.execute!({ inputData: input } as never);

    assert.deepEqual(calls, [
      {
        path: path.join(dir, 'sample.docx'),
        options: { includeText: true },
      },
    ]);
    assert.notEqual(
      (output as ParseOutput).blocks,
      rawBlocks,
      'workflow blocks should be an analysis snapshot',
    );

    const first = (output as ParseOutput).blocks[0] as unknown as {
      text: string;
      paragraphNumbering: unknown;
      extraField: string;
    };
    assert.equal(first.text, '  技术方案\n', 'text must not be trimmed');
    assert.deepEqual(first.paragraphNumbering, { numId: 1, level: 1 });
    assert.equal(first.extraField, 'keep-me');
    assert.equal(
      'textPreview' in first,
      false,
      'duplicate textPreview must not enter workflow blocks',
    );

    assert.deepEqual(
      events.map((entry) => entry.event.type),
      ['step_started', 'step_completed'],
    );
    assert.match(events[1].event.message, /2 个块/);

    const persisted = JSON.parse(
      await readFile(path.join(dir, 'blocks.json'), 'utf8'),
    ) as { total: number; blocks: unknown[] };
    assert.equal(persisted.total, rawBlocks.length);
    assert.deepEqual(
      persisted.blocks,
      rawBlocks.map(({ textPreview: _textPreview, ...block }) => block),
    );
    assert.equal(
      'textPreview' in (persisted.blocks[0] as object),
      false,
      'blocks.json must not contain duplicate textPreview',
    );
  });
});

test('group-blocks writes groups.json and returns a GroupingResult', async () => {
  await withTempDir(async (dir) => {
    const prompts: string[] = [];
    const blockGroupingAgent = {
      generate: async (prompt: string) => {
        prompts.push(prompt);
        return {
          object: {
            groups: [llmGroup('g1', '技术方案', 0, 1, ['b0', 'b1'])],
          },
        };
      },
    } as unknown as Agent;
    const { runs, events, finished } = createFakeRuns();
    const step = createGroupBlocksStep({ runs, blockGroupingAgent });

    const output = (await step.execute!({
      inputData: parseOutputFor(dir),
    } as never)) as GroupingResult;

    assert.equal(output.runId, 'run-1');
    assert.equal(output.documentId, 'doc-1');
    assert.equal(output.originalName, 'sample.docx');
    assert.equal(output.groupsPath, path.join(dir, 'groups.json'));
    assert.deepEqual(output.groups, [
      {
        groupId: 'g1',
        title: '技术方案',
        blockIds: ['b0', 'b1'],
        category: 'COVER',
        startOrdinal: 0,
        endOrdinal: 1,
        reason: '按连续 ordinal 和封面标题分组',
      },
    ]);
    assert.equal(prompts.length, 1, 'whole document must be sent in one LLM call');
    assert.match(prompts[0], /"nodeId":"b0"/);
    assert.match(prompts[0], /"nodeId":"b1"/);
    assert.deepEqual(
      events.map((entry) => entry.event.type),
      ['step_started', 'step_completed'],
    );
    assert.match(events.at(-1)?.event.message ?? '', /分组完成：1 组/);
    // 分组步骤完成后仍需进入 Step3，因此此时不能提前 finish 运行。
    assert.deepEqual(finished, []);

    const persisted = JSON.parse(
      await readFile(path.join(dir, 'groups.json'), 'utf8'),
    ) as GroupingResult;
    assert.deepEqual(persisted, output);
  });
});

test('group-blocks rejects when the LLM fails twice', async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const blockGroupingAgent = {
      generate: async () => {
        calls += 1;
        throw new Error('LLM down');
      },
    } as unknown as Agent;
    const { runs } = createFakeRuns();
    const step = createGroupBlocksStep({ runs, blockGroupingAgent });

    await assert.rejects(
      () => step.execute!({ inputData: parseOutputFor(dir) } as never),
      /LLM down/,
    );
    assert.equal(calls, 2);
  });
});

test('group-blocks rejects when the LLM omits blocks', async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const blockGroupingAgent = {
      generate: async () => {
        calls += 1;
        return {
          object: {
            groups: [llmGroup('g1', '只给第一块', 0, 0, ['b0'])],
          },
        };
      },
    } as unknown as Agent;
    const { runs } = createFakeRuns();
    const step = createGroupBlocksStep({ runs, blockGroupingAgent });

    await assert.rejects(
      () => step.execute!({ inputData: parseOutputFor(dir) } as never),
      /未覆盖全部块：1 个块未分组（b1）/,
    );
    assert.equal(calls, 1, 'invalid grouping must terminate without retry');
  });
});

test('buildGroupingPrompt includes every nodeId and full block text', () => {
  const promptBlocks: SuperdocBlock[] = [
    block(1, 'h1', '技术方案', {
      nodeType: 'heading',
      headingLevel: 1,
      styleId: '3',
      isEmpty: false,
      numbering: { marker: '1', path: [1], kind: 'ordered' },
    }),
    block(2, 'p1', 'x'.repeat(2000)),
  ];

  const prompt = buildGroupingPrompt(promptBlocks);
  const outline = JSON.parse(
    prompt.slice(prompt.indexOf('块列表 JSON：') + '块列表 JSON：'.length).trim(),
  ) as Array<Record<string, unknown>>;

  assert.match(prompt, /"ordinal":1/);
  assert.match(prompt, /"ordinal":2/);
  assert.match(prompt, /"nodeId":"h1"/);
  assert.match(prompt, /"nodeId":"p1"/);
  assert.match(prompt, /"headingLevel":1/);
  assert.match(prompt, /"numberingMarker":"1"/);
  assert.deepEqual(outline[0], {
    ordinal: 1,
    nodeId: 'h1',
    nodeType: 'heading',
    headingLevel: 1,
    numberingMarker: '1',
    styleId: '3',
    isEmpty: false,
    text: '技术方案',
  });
  assert.deepEqual(Object.keys(outline[0]).sort(), [
    'headingLevel',
    'isEmpty',
    'nodeId',
    'nodeType',
    'numberingMarker',
    'ordinal',
    'styleId',
    'text',
  ]);
  assert.ok(!prompt.includes('"numbering":'), 'raw numbering must be omitted');
  assert.ok(
    prompt.includes('x'.repeat(2000)),
    'full block text must be sent, not truncated',
  );
  assert.match(prompt, /请对整个文档的块分组/);
});

test('grouping system prompt defines the hard rules', () => {
  assert.match(GROUPING_SYSTEM_PROMPT, /nodeId/);
  assert.match(GROUPING_SYSTEM_PROMPT, /分组/);
  assert.match(GROUPING_SYSTEM_PROMPT, /不得遗漏/);
  assert.match(GROUPING_SYSTEM_PROMPT, /category/);
  assert.match(GROUPING_SYSTEM_PROMPT, /start_ordinal/);
});

test('分组 schema 使用评分项证据表分类', () => {
  const group = {
    group_id: 'g1',
    group_name: '评分项及证据页码表',
    category: 'SCORING_EVIDENCE_TABLE',
    start_ordinal: 0,
    end_ordinal: 0,
    node_ids: ['b0'],
    reason: '评分项与证据页码对应关系',
  };

  assert.equal(
    GroupingOutputSchema.parse({ groups: [group] }).groups[0].category,
    'SCORING_EVIDENCE_TABLE',
  );
  assert.throws(
    () =>
      GroupingOutputSchema.parse({
        groups: [{ ...group, category: 'REVIEW_INDEX' }],
      }),
    /Invalid enum value/,
  );
});

test('分组 schema 使用补充标书材料分类', () => {
  const group = {
    group_id: 'g1',
    group_name: '商务评审相关附件2 售后服务方案',
    category: 'SUPPLEMENTARY_BID_MATERIALS',
    start_ordinal: 0,
    end_ordinal: 0,
    node_ids: ['b0'],
    reason: '独立售后服务补充承诺材料',
  };

  assert.equal(
    GroupingOutputSchema.parse({ groups: [group] }).groups[0].category,
    'SUPPLEMENTARY_BID_MATERIALS',
  );
  assert.throws(
    () =>
      GroupingOutputSchema.parse({
        groups: [{ ...group, category: 'PERFORMANCE_AND_APPENDIX' }],
      }),
    /Invalid enum value/,
  );
});

test('the composed workflow runs parse → group and returns a GroupingResult', async () => {
  await withTempDir(async (dir) => {
    const { runs, events, finished } = createFakeRuns();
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
    const blockGroupingAgent = {
      generate: async () => ({
        object: {
          groups: [llmGroup('g1', '技术方案', 0, 1, ['b0', 'b1'])],
        },
      }),
    } as unknown as Agent;
    const fillDataAgent = {
      generate: async () => ({
        object: {
          blockPlans: blocks.map((current, index) => ({
            nodeId: current.nodeId,
            ordinal: current.ordinal,
            nodeType: current.nodeType,
            sourceText: current.text ?? '',
            reason: index === 0 ? '测试填充。' : '测试保持不动。',
            data:
              index === 0
                ? {
                    kind: 'fill_slot',
                    slotText: current.text ?? '技术方案',
                    value: '测试项目名称',
                  }
                : null,
          })),
          warnings: [],
        },
      }),
    } as unknown as Agent;

    const workflow = createBidWorkflow({
      runs,
      superdocApi,
      blockGroupingAgent,
      fillDataAgent,
    });
    const run = await workflow.createRun();
    const output = await run.start({ inputData: workflowInputFor(dir) });

    assert.equal(output.status, 'success');
    if (output.status === 'success') {
      assert.equal(output.result.groups.length, 1);
      assert.equal(
        output.result.groups[0].groupId,
        'g1',
      );
      assert.equal(output.result.groupsPath, path.join(dir, 'groups.json'));
    }
    assert.equal(finished.length, 1);
    assert.deepEqual(
      events.map((entry) => entry.event.type),
      [
        'step_started',
        'step_completed',
        'step_started',
        'step_completed',
        'step_started',
        'step_completed',
      ],
    );
    const persistedBlocks = JSON.parse(
      await readFile(path.join(dir, 'blocks.json'), 'utf8'),
    ) as { total: number };
    assert.equal(persistedBlocks.total, 2);
    assert.ok(await readFile(path.join(dir, 'groups.json'), 'utf8'));
    assert.ok(await readFile(path.join(dir, 'fill-data', 'g1.json'), 'utf8'));
  });
});

test('the composed workflow fails when grouping is invalid', async () => {
  await withTempDir(async (dir) => {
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
    const blockGroupingAgent = {
      generate: async () => ({
        object: {
          groups: [llmGroup('g1', '只给第一块', 0, 0, ['b0'])],
        },
      }),
    } as unknown as Agent;
    const fillDataAgent = {
      generate: async () => ({ object: { blockPlans: [], warnings: [] } }),
    } as unknown as Agent;

    const workflow = createBidWorkflow({
      runs,
      superdocApi,
      blockGroupingAgent,
      fillDataAgent,
    });
    const run = await workflow.createRun();
    const output = await run.start({ inputData: workflowInputFor(dir) });

    assert.equal(output.status, 'failed');
    assert.equal(finished.length, 0, 'grouping failure must not persist');
    assert.ok(
      await readFile(path.join(dir, 'blocks.json'), 'utf8'),
      'parse result must be saved even when grouping fails',
    );
    await assert.rejects(() => readFile(path.join(dir, 'groups.json')));
  });
});
