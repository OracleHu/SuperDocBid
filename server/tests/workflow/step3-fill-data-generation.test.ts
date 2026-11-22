/**
 * 文件：step3-fill-data-generation.test.ts
 * 职责：覆盖第一个 Group 的 FillData 生成、Block 全覆盖约束和表格 cell 归属检查。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Agent } from '@mastra/core/agent';
import type { GroupingResult } from '../../../shared/contracts';
import type { RunEvent, RunRegistry } from '../../state';
import type { SuperdocBlock } from '../../superdoc';
import {
  buildFillDataPrompt,
  createFillDataStep,
  normalizeFieldSlotPlans,
  validateFillDataCoverage,
} from '../../workflow/step3-fill-data-generation';
import {
  FillDataAgentOutputSchema,
  type FillDataAgentOutput,
} from '../../workflow/schemas';

type RecordedEvent = { runId: string; event: Omit<RunEvent, 'at'> };

function block(
  ordinal: number,
  nodeId: string,
  text: string,
  nodeType: SuperdocBlock['nodeType'] = 'paragraph',
): SuperdocBlock {
  return {
    ordinal,
    nodeId,
    nodeType,
    text,
    textPreview: text,
    isEmpty: text.trim() === '',
  };
}

function groupingResult(
  documentPath: string,
  blockIds: string[],
): GroupingResult {
  return {
    runId: 'run-1',
    documentId: 'doc-1',
    originalName: 'sample.docx',
    documentPath,
    groupsPath: path.join(path.dirname(documentPath), 'groups.json'),
    startedAt: '2026-11-22T10:00:00.000Z',
    finishedAt: '2026-11-22T10:01:00.000Z',
    groups: [
      {
        groupId: 'grp_000_001',
        title: '投标文件封面',
        category: 'COVER',
        startOrdinal: 0,
        endOrdinal: blockIds.length - 1,
        blockIds,
        reason: '封面包含项目基础信息。',
      },
      {
        groupId: 'grp_002_002',
        title: '后续分组',
        category: 'OTHER',
        startOrdinal: blockIds.length,
        endOrdinal: blockIds.length,
        blockIds: ['later'],
        reason: '后续内容。',
      },
    ],
  };
}

function fakeRuns() {
  const events: RecordedEvent[] = [];
  const finished: string[] = [];
  const runs = {
    emit: (runId: string, event: Omit<RunEvent, 'at'>) => {
      events.push({ runId, event });
    },
    finish: async (runId: string) => {
      finished.push(runId);
    },
  } as unknown as RunRegistry;
  return { runs, events, finished };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'superdoc-fill-data-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function outputFor(blocks: SuperdocBlock[]): FillDataAgentOutput {
  return {
    blockPlans: blocks.map((current, index) => ({
      nodeId: current.nodeId,
      ordinal: current.ordinal,
      nodeType: current.nodeType,
      sourceText: current.text ?? '',
      reason: index === 0 ? '项目名称可使用测试数据填写。' : '固定内容或缺少真实依据。',
      data:
        index === 0
          ? {
              kind: 'fill_slot',
              slotText: current.text ?? '项目名称：',
              value: '数字机柜采购项目',
            }
          : null,
    })),
    warnings: [],
  };
}

test('FillData prompt contains Group metadata and every Block', () => {
  const documentPath = 'C:/data/documents/doc-1/sample.docx';
  const result = groupingResult(documentPath, ['b0', 'b1']);
  const blocks = [block(0, 'b0', '项目名称：'), block(1, 'b1', '')];

  const prompt = buildFillDataPrompt(result, result.groups[0], { blocks });

  assert.match(prompt, /投标文件封面/);
  assert.match(prompt, /SCORING_EVIDENCE_TABLE|COVER/);
  assert.match(prompt, /项目名称：/);
  assert.match(prompt, /"nodeId":"b1"/);
  assert.match(prompt, /每个输入 Block/);
  assert.match(prompt, /data=null/);
  assert.match(prompt, /字段值必须归属字段标签 Block/);
  assert.doesNotMatch(prompt, /insert_table_row/);
});

test('FillData moves a field value from an adjacent empty Block to its label Block', () => {
  const output = FillDataAgentOutputSchema.parse({
    blockPlans: [
      {
        nodeId: 'label',
        ordinal: 0,
        nodeType: 'paragraph',
        sourceText: '项目名称：',
        reason: '固定标签。',
        data: null,
      },
      {
        nodeId: 'value',
        ordinal: 1,
        nodeType: 'paragraph',
        sourceText: '',
        reason: '填写项目名称。',
        data: {
          kind: 'fill_paragraph',
          text: '数字机柜采购项目',
        },
      },
    ],
    warnings: [],
  });

  const normalized = normalizeFieldSlotPlans(output);

  assert.deepEqual(normalized.blockPlans[0].data, {
    kind: 'fill_slot',
    slotText: '项目名称：',
    value: '数字机柜采购项目',
  });
  assert.equal(normalized.blockPlans[1].data, null);
});

test('FillData does not move long content after a non-field label', () => {
  const output = FillDataAgentOutputSchema.parse({
    blockPlans: [
      {
        nodeId: 'heading',
        ordinal: 0,
        nodeType: 'paragraph',
        sourceText: '技术方案：',
        reason: '方案标题。',
        data: null,
      },
      {
        nodeId: 'content',
        ordinal: 1,
        nodeType: 'paragraph',
        sourceText: '',
        reason: '生成技术方案。',
        data: {
          kind: 'fill_paragraph',
          text: '这里是完整的技术方案正文。',
        },
      },
    ],
    warnings: [],
  });

  const normalized = normalizeFieldSlotPlans(output);

  assert.equal(normalized.blockPlans[0].data, null);
  assert.deepEqual(normalized.blockPlans[1].data, {
    kind: 'fill_paragraph',
    text: '这里是完整的技术方案正文。',
  });
});

test('FillData prompt carries real table cell context for a table Block', () => {
  const documentPath = 'C:/data/documents/doc-1/sample.docx';
  const result = groupingResult(documentPath, ['table-1']);
  const table = block(0, 'table-1', '姓名联系方式地址', 'table');

  const prompt = buildFillDataPrompt(result, result.groups[0], {
    blocks: [table],
    tables: [
      {
        tableNodeId: 'table-1',
        ordinal: 0,
        rows: 1,
        columns: 3,
        cells: [
          {
            cellNodeId: 'cell-name',
            rowIndex: 0,
            columnIndex: 0,
            text: '姓名',
          },
          {
            cellNodeId: 'cell-phone',
            rowIndex: 0,
            columnIndex: 1,
            text: '联系方式',
          },
          {
            cellNodeId: 'cell-address',
            rowIndex: 0,
            columnIndex: 2,
            text: '地址',
          },
        ],
      },
    ],
  });

  assert.match(prompt, /"tableNodeId":"table-1"/);
  assert.match(prompt, /"cellNodeId":"cell-name"/);
  assert.match(prompt, /姓名/);
  assert.match(prompt, /cell-phone/);
});

test('FillData writes the first Group only and covers every Block', async () => {
  await withTempDir(async (dir) => {
    const documentPath = path.join(dir, 'sample.docx');
    const blocks = [block(0, 'b0', '项目名称：'), block(1, 'b1', '')];
    const result = groupingResult(documentPath, ['b0', 'b1']);
    await writeFile(
      path.join(dir, 'blocks.json'),
      JSON.stringify({ total: blocks.length, blocks, tables: [] }),
      'utf8',
    );
    const { runs, events, finished } = fakeRuns();
    let calls = 0;
    const fillDataAgent = {
      generate: async () => {
        calls += 1;
        // 模拟真实 LLM：warnings 没有内容时可能直接省略该字段。
        return { object: { blockPlans: outputFor(blocks).blockPlans } };
      },
    } as unknown as Agent;

    const step = createFillDataStep({ runs, fillDataAgent });
    const output = await step.execute!({ inputData: result } as never);

    assert.equal(calls, 1);
    assert.deepEqual(output, result);
    const fillPath = path.join(dir, 'fill-data', 'grp_000_001.json');
    const fillData = JSON.parse(await readFile(fillPath, 'utf8')) as {
      groupId: string;
      blockPlans: Array<{ nodeId: string; data: { kind: string } | null }>;
      warnings: string[];
    };
    assert.equal(fillData.groupId, 'grp_000_001');
    assert.deepEqual(fillData.warnings, []);
    assert.deepEqual(
      fillData.blockPlans.map((plan) => [plan.nodeId, plan.data?.kind ?? null]),
      [
        ['b0', 'fill_slot'],
        ['b1', null],
      ],
    );
    assert.deepEqual(
      events.map((entry) => entry.event.type),
      ['step_started', 'step_completed'],
    );
    assert.deepEqual(finished, ['run-1']);
    assert.match(events[1].event.message, /fill-data.*grp_000_001\.json/);
    await assert.rejects(() => readFile(path.join(dir, 'fill-data', 'grp_002_002.json')));
  });
});

test('FillData requires every Block to have a data value or explicit null', () => {
  const blocks = [block(0, 'b0', '项目名称：'), block(1, 'b1', '')];
  const result = groupingResult('C:/data/sample.docx', ['b0', 'b1']);
  const incomplete = FillDataAgentOutputSchema.parse({
    blockPlans: [outputFor(blocks).blockPlans[0]],
    warnings: [],
  });

  assert.throws(
    () => validateFillDataCoverage(result.groups[0], { blocks }, incomplete),
    /未覆盖全部 Block/,
  );
});

test('table cell data belongs to the table Block and uses real cell coordinates', () => {
  const table = block(0, 'tbl-1', '表头数据', 'table');
  const result = groupingResult('C:/data/sample.docx', ['tbl-1']);
  const output = FillDataAgentOutputSchema.parse({
    blockPlans: [
      {
        nodeId: 'tbl-1',
        ordinal: 0,
        nodeType: 'table',
        sourceText: '表头数据',
        reason: '测试表格单元格填充。',
        data: {
          kind: 'fill_table_cell',
          tableNodeId: 'tbl-1',
          cells: [
            {
              cellNodeId: 'cell-1',
              rowIndex: 1,
              columnIndex: 2,
              sourceText: '',
              value: '第12页',
            },
          ],
        },
      },
    ],
    warnings: [],
  });

  assert.deepEqual(
    validateFillDataCoverage(
      result.groups[0],
      {
        blocks: [table],
        tables: [
          {
            tableNodeId: 'tbl-1',
            ordinal: 0,
            rows: 2,
            columns: 3,
            cells: [
              {
                cellNodeId: 'cell-1',
                rowIndex: 1,
                columnIndex: 2,
                text: '',
              },
            ],
          },
        ],
      },
      output,
    ),
    output,
  );
});

test('table row data targets the table Block and matches its column count', () => {
  const table = block(0, 'tbl-1', '表头数据', 'table');
  const result = groupingResult('C:/data/sample.docx', ['tbl-1']);
  const output = FillDataAgentOutputSchema.parse({
    blockPlans: [
      {
        nodeId: 'tbl-1',
        ordinal: 0,
        nodeType: 'table',
        sourceText: '表头数据',
        reason: '模板行不足，新增一行测试数据。',
        data: {
          kind: 'fill_table_rows',
          tableNodeId: 'tbl-1',
          rowIndex: 2,
          rows: [['小王', '139232322222', '北京市宣武区大明路23号']],
        },
      },
    ],
    warnings: [],
  });

  assert.deepEqual(
    validateFillDataCoverage(
      result.groups[0],
      {
        blocks: [table],
        tables: [
          {
            tableNodeId: 'tbl-1',
            ordinal: 0,
            rows: 2,
            columns: 3,
            cells: [],
          },
        ],
      },
      output,
    ),
    output,
  );
});

test('FillData rejects stale sourceText before any data is accepted', () => {
  const currentBlock = block(0, 'b0', '当前文本');
  const result = groupingResult('C:/data/sample.docx', ['b0']);
  const output = FillDataAgentOutputSchema.parse({
    blockPlans: [
      {
        nodeId: 'b0',
        ordinal: 0,
        nodeType: 'paragraph',
        sourceText: '旧文本',
        reason: '测试旧文本保护。',
        data: null,
      },
    ],
    warnings: [],
  });

  assert.throws(
    () => validateFillDataCoverage(result.groups[0], { blocks: [currentBlock] }, output),
    /sourceText 与 blocks\.json 不一致/,
  );
});

test('FillData supports option selection without an operation field', () => {
  const currentBlock = block(
    0,
    'b0',
    '我单位 非联合体投标 / 为联合体投标（附联合体协议）',
  );
  const result = groupingResult('C:/data/sample.docx', ['b0']);
  const output = FillDataAgentOutputSchema.parse({
    blockPlans: [
      {
        nodeId: 'b0',
        ordinal: 0,
        nodeType: 'paragraph',
        sourceText: currentBlock.text,
        reason: '测试二选一业务数据。',
        data: {
          kind: 'option_selection',
          options: ['非联合体投标', '为联合体投标（附联合体协议）'],
          selectedOptionIndex: 0,
        },
      },
    ],
    warnings: [],
  });

  assert.equal(
    validateFillDataCoverage(result.groups[0], { blocks: [currentBlock] }, output)
      .blockPlans[0].data?.kind,
    'option_selection',
  );
  assert.throws(
    () =>
      FillDataAgentOutputSchema.parse({
        blockPlans: [
          {
            ...output.blockPlans[0],
            operations: [],
          },
        ],
        warnings: [],
      }),
    /Unrecognized key\(s\) in object: 'operations'/,
  );
});
