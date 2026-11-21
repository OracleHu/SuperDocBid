/** 文件：superdoc.test.ts；覆盖：SuperDoc 封装与 SDK 原始参数透传。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSuperdocApi,
  type ListBlocksParams,
  type SuperdocApi,
  type SuperdocBlocksListResult,
  type SuperdocSdkClient,
  type SuperdocSdkDocument,
} from '../superdoc';

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

const rawResult = {
  total: 3,
  blocks: [
    {
      ordinal: 0,
      nodeId: 'a',
      nodeType: 'paragraph',
      textPreview: '',
      text: '\n',
      isEmpty: true,
      styleId: null,
      paragraphNumbering: { numId: 1, level: 1 },
      numbering: { marker: '1.1', path: [1, 1], kind: 'ordered' },
      extraField: 'keep-me',
    },
    {
      ordinal: 1,
      nodeId: 'b',
      nodeType: 'heading',
      textPreview: '标题',
      text: '  标题  ',
      isEmpty: false,
      styleId: '2',
      headingLevel: 2,
      numbering: { marker: '1.2', path: [1, 2], kind: 'ordered' },
    },
    {
      ordinal: 2,
      nodeId: 'tbl:1',
      nodeType: 'table',
      textPreview: null,
      text: '单元格内容',
      isEmpty: false,
    },
  ],
  reviewMode: 'final',
  revision: '1',
} as unknown as SuperdocBlocksListResult;

type FakeState = {
  createClientCalls: number;
  disposeCalls: number;
  openCalls: Array<{ doc: string; sessionId: string }>;
  listCalls: unknown[];
  closeCalls: number;
  failOpen: boolean;
  failList: boolean;
};

function createFake() {
  const state: FakeState = {
    createClientCalls: 0,
    disposeCalls: 0,
    openCalls: [],
    listCalls: [],
    closeCalls: 0,
    failOpen: false,
    failList: false,
  };

  const document: SuperdocSdkDocument = {
    blocks: {
      list: async (options) => {
        state.listCalls.push(options);
        if (state.failList) {
          throw new Error('list failed');
        }
        return rawResult;
      },
    },
    close: async () => {
      state.closeCalls += 1;
      return { closed: true };
    },
  };

  const createClient = (): SuperdocSdkClient => {
    state.createClientCalls += 1;
    return {
      open: async (params) => {
        state.openCalls.push(params);
        if (state.failOpen) {
          throw new Error('open failed');
        }
        return document;
      },
      dispose: async () => {
        state.disposeCalls += 1;
      },
    };
  };

  return { state, createClient };
}

test('readBlocks defaults to includeText and returns the SDK result unchanged', async () => {
  const fake = createFake();
  const api = createSuperdocApi({ createClient: fake.createClient });

  const result = await api.readBlocks('C:/tmp/sample.docx');

  assert.deepEqual(fake.state.listCalls, [{ includeText: true }]);
  assert.equal(result, rawResult);
  assert.equal(result.blocks.length, 3, 'empty blocks must not be filtered');
  assert.equal(result.blocks[0].text, '\n', 'text must not be trimmed');
  assert.equal(result.blocks[1].text, '  标题  ', 'text must not be trimmed');
  assert.equal(result.blocks[0].nodeId, 'a', 'ordinal must not be renamed');
  assert.deepEqual(result.blocks[0].paragraphNumbering, {
    numId: 1,
    level: 1,
  });
  assert.deepEqual(result.blocks[0].numbering, {
    marker: '1.1',
    path: [1, 1],
    kind: 'ordered',
  });
  assert.equal(
    (result.blocks[0] as unknown as { extraField: string }).extraField,
    'keep-me',
    'unknown SDK fields must survive',
  );
  assert.equal(fake.state.closeCalls, 1);
});

test('Phase 0 写入 API 使用 range、表格单元格 target 和黄色底色', async () => {
  // 使用可记录调用参数的假文档，验证封装没有绕过 Document API target。
  const calls = {
    list: 0,
    replace: [] as unknown[],
    textShading: [] as unknown[],
    cellText: [] as unknown[],
    cellShading: [] as unknown[],
    save: [] as unknown[],
  };
  const document = {
    blocks: {
      list: async () => ({
        total: 2,
        blocks: [
          {
            ordinal: 0,
            nodeId: 'p1',
            nodeType: 'paragraph',
            text: '原始文本',
            textPreview: '原始文本',
            isEmpty: false,
          },
          {
            ordinal: 1,
            nodeId: 'tbl1',
            nodeType: 'table',
            text: '表格内容',
            textPreview: '表格内容',
            isEmpty: false,
          },
        ],
        reviewMode: 'final',
        revision: `r${++calls.list}`,
      }),
    },
    replace: async (params: unknown) => {
      calls.replace.push(params);
      return { success: true };
    },
    format: {
      shading: async (params: unknown) => {
        calls.textShading.push(params);
        return { success: true };
      },
    },
    tables: {
      getCells: async () => ({
        nodeId: 'tbl1',
        address: { kind: 'block', nodeType: 'table', nodeId: 'tbl1' },
        rows: 1,
        columns: 1,
        cells: [
          {
            nodeId: 'cell1',
            address: {
              kind: 'block',
              nodeType: 'tableCell',
              nodeId: 'cell1',
            },
            rowIndex: 0,
            columnIndex: 0,
            colspan: 1,
            rowspan: 1,
          },
        ],
      }),
      setCellText: async (params: unknown) => {
        calls.cellText.push(params);
        return { success: true };
      },
      setShading: async (params: unknown) => {
        calls.cellShading.push(params);
        return { success: true };
      },
    },
    save: async (params: unknown) => {
      calls.save.push(params);
      return { saved: true };
    },
    close: async () => undefined,
  } as unknown as SuperdocSdkDocument;
  const api = createSuperdocApi({
    createClient: () =>
      ({
        open: async () => document,
        dispose: async () => undefined,
      }) as unknown as SuperdocSdkClient,
  });
  const handle = await api.open({ path: 'C:/tmp/phase0-input.docx' });

  const textResult = await api.replaceText(handle, {
    find: '原始文本',
    replacement: '替换文本',
  });
  const tableResult = await api.writeTableCell(handle, {
    tableNodeId: 'tbl1',
    rowIndex: 0,
    columnIndex: 0,
    text: '表格数据',
  });
  await api.save(handle, 'C:/tmp/phase0-output.docx');

  // 同时核对文本 range、表格单元格地址、黄色底色和独立输出路径。
  assert.equal(textResult.receipts.length, 2);
  assert.deepEqual(calls.replace[0], {
    target: {
      kind: 'selection',
      start: { kind: 'text', blockId: 'p1', offset: 0 },
      end: { kind: 'text', blockId: 'p1', offset: 4 },
    },
    text: '替换文本',
    changeMode: 'direct',
    expectedRevision: 'r1',
  });
  assert.deepEqual(calls.textShading[0], {
    target: {
      kind: 'selection',
      start: { kind: 'text', blockId: 'p1', offset: 0 },
      end: { kind: 'text', blockId: 'p1', offset: 4 },
    },
    value: { fill: '#FFFF00' },
    changeMode: 'direct',
    expectedRevision: 'r2',
  });
  assert.equal(tableResult.receipts.length, 2);
  assert.deepEqual(calls.cellText[0], {
    target: { kind: 'block', nodeType: 'table', nodeId: 'tbl1' },
    rowIndex: 0,
    columnIndex: 0,
    text: '表格数据',
    changeMode: 'direct',
    expectedRevision: 'r3',
  });
  assert.deepEqual(calls.cellShading[0], {
    target: { kind: 'block', nodeType: 'tableCell', nodeId: 'cell1' },
    color: '#FFFF00',
    changeMode: 'direct',
    expectedRevision: 'r4',
  });
  assert.deepEqual(calls.save[0], {
    out: 'C:\\tmp\\phase0-output.docx',
    mode: 'final',
    force: true,
  });

  await api.close(handle, { discard: true });
  await api.dispose();
});

test('Phase 0 支持插入段落和表格行，并为全部新增数据设置黄色底色', async () => {
  // 用递增 revision 模拟真实 SDK 的每次写入版本推进，校验调用方没有复用旧版本。
  let revision = 0;
  const calls = {
    paragraph: [] as unknown[],
    paragraphShading: [] as unknown[],
    rowInsert: [] as unknown[],
    cellText: [] as unknown[],
    cellShading: [] as unknown[],
  };
  const document = {
    blocks: {
      list: async () => ({
        total: 2,
        blocks: [
          {
            ordinal: 0,
            nodeId: 'anchor-1',
            nodeType: 'paragraph',
            text: '这是段落111111111111111111111111，请补充技术方案',
            textPreview: '这是段落111111111111111111111111，请补充技术方案',
            isEmpty: false,
          },
          {
            ordinal: 1,
            nodeId: 'table-1',
            nodeType: 'table',
            text: '姓名 联系方法 地址',
            textPreview: '姓名 联系方法 地址',
            isEmpty: false,
          },
        ],
        reviewMode: 'final',
        revision: `r${++revision}`,
      }),
    },
    create: {
      paragraph: async (params: unknown) => {
        calls.paragraph.push(params);
        return {
          success: true,
          paragraph: {
            kind: 'block',
            nodeType: 'paragraph',
            nodeId: 'paragraph-new-1',
          },
        };
      },
    },
    format: {
      shading: async (params: unknown) => {
        calls.paragraphShading.push(params);
        return { success: true };
      },
    },
    tables: {
      get: async () => ({
        nodeId: 'table-1',
        address: { kind: 'block', nodeType: 'table', nodeId: 'table-1' },
        rows: 1,
        columns: 3,
      }),
      insertRow: async (params: unknown) => {
        calls.rowInsert.push(params);
        return { success: true };
      },
      getCells: async (params: { rowIndex?: number }) => ({
        nodeId: 'table-1',
        address: { kind: 'block', nodeType: 'table', nodeId: 'table-1' },
        cells: (params.rowIndex === 1
          ? ['cell-new-0', 'cell-new-1', 'cell-new-2']
          : ['cell-old-0']
        ).map((nodeId, columnIndex) => ({
          nodeId,
          address: { kind: 'block', nodeType: 'tableCell', nodeId },
          rowIndex: params.rowIndex ?? 0,
          columnIndex,
          colspan: 1,
          rowspan: 1,
        })),
      }),
      setCellText: async (params: unknown) => {
        calls.cellText.push(params);
        return { success: true };
      },
      setShading: async (params: unknown) => {
        calls.cellShading.push(params);
        return { success: true };
      },
    },
    close: async () => undefined,
  } as unknown as SuperdocSdkDocument;
  const api = createSuperdocApi({
    createClient: () =>
      ({
        open: async () => document,
        dispose: async () => undefined,
      }) as unknown as SuperdocSdkClient,
  });
  const handle = await api.open({ path: 'C:/tmp/phase0-scenarios.docx' });

  const paragraphResult = await api.insertParagraphAfter(handle, {
    anchorText: '这是段落111111111111111111111111，请补充技术方案',
    text: '技术方案正式内容',
  });
  const rowResult = await api.insertTableRow(handle, {
    tableNodeId: 'table-1',
    cells: ['小王', '139232322222', '北京市宣武区大明路23号'],
  });

  // 核对段落插入位置、新段落 nodeId、表格追加位置和每个黄色底色调用。
  assert.equal(paragraphResult.receipts.length, 2);
  assert.deepEqual(calls.paragraph[0], {
    at: {
      kind: 'after',
      target: {
        kind: 'block',
        nodeType: 'paragraph',
        nodeId: 'anchor-1',
      },
    },
    text: '技术方案正式内容',
    changeMode: 'direct',
    expectedRevision: 'r1',
  });
  assert.deepEqual(calls.paragraphShading[0], {
    target: {
      kind: 'selection',
      start: { kind: 'text', blockId: 'paragraph-new-1', offset: 0 },
      end: { kind: 'text', blockId: 'paragraph-new-1', offset: 8 },
    },
    value: { fill: '#FFFF00' },
    changeMode: 'direct',
    expectedRevision: 'r2',
  });
  assert.equal(rowResult.receipts.length, 7);
  assert.deepEqual(calls.rowInsert[0], {
    target: { kind: 'block', nodeType: 'table', nodeId: 'table-1' },
    rowIndex: 0,
    position: 'below',
    count: 1,
    changeMode: 'direct',
    expectedRevision: 'r3',
  });
  assert.deepEqual(
    calls.cellText.map((params) => (params as { target: unknown }).target),
    [
      { kind: 'block', nodeType: 'tableCell', nodeId: 'cell-new-0' },
      { kind: 'block', nodeType: 'tableCell', nodeId: 'cell-new-1' },
      { kind: 'block', nodeType: 'tableCell', nodeId: 'cell-new-2' },
    ],
  );
  assert.deepEqual(
    calls.cellShading.map((params) => (params as { color: string }).color),
    ['#FFFF00', '#FFFF00', '#FFFF00'],
  );

  await api.close(handle, { discard: true });
  await api.dispose();
});

test('listBlocks forwards raw SDK options', async () => {
  const fake = createFake();
  const api = createSuperdocApi({ createClient: fake.createClient });
  const handle = await api.open({ path: 'C:/tmp/sample.docx' });

  await api.listBlocks(handle, {
    includeText: true,
    nodeIds: ['a', 'c'],
    nodeTypes: ['paragraph', 'heading'],
    offset: 2,
    limit: 10,
    reviewMode: 'final',
  });

  assert.deepEqual(fake.state.listCalls[0], {
    includeText: true,
    nodeIds: ['a', 'c'],
    nodeTypes: ['paragraph', 'heading'],
    offset: 2,
    limit: 10,
    reviewMode: 'final',
  });

  await api.close(handle);
});

test('includeText: false is passed through without filtering', async () => {
  const fake = createFake();
  const api = createSuperdocApi({ createClient: fake.createClient });

  const result = await api.readBlocks('C:/tmp/sample.docx', {
    includeText: false,
  });

  assert.deepEqual(fake.state.listCalls, [{ includeText: false }]);
  assert.equal(result, rawResult);
});

test('readBlocks closes the document when listing fails', async () => {
  const fake = createFake();
  fake.state.failList = true;
  const api = createSuperdocApi({ createClient: fake.createClient });

  await assert.rejects(
    () => api.readBlocks('C:/tmp/sample.docx'),
    /list failed/,
  );
  assert.equal(fake.state.closeCalls, 1);
});

test('an open failure disposes the host and the next call recreates it', async () => {
  const fake = createFake();
  fake.state.failOpen = true;
  const api = createSuperdocApi({ createClient: fake.createClient });

  await assert.rejects(() => api.readBlocks('C:/tmp/a.docx'), /open failed/);
  assert.equal(fake.state.createClientCalls, 1);
  assert.equal(fake.state.disposeCalls, 1);

  fake.state.failOpen = false;
  await api.readBlocks('C:/tmp/b.docx');
  assert.equal(fake.state.createClientCalls, 2);
});

test('close is idempotent and listBlocks rejects an unknown handle', async () => {
  const fake = createFake();
  const api = createSuperdocApi({ createClient: fake.createClient });
  const handle = await api.open({ path: 'C:/tmp/sample.docx' });

  await api.close(handle);
  await api.close(handle);

  await assert.rejects(() => api.listBlocks(handle), /句柄/);
  assert.equal(fake.state.closeCalls, 1);
});

test('dispose closes open documents and disposes the host', async () => {
  const fake = createFake();
  const api = createSuperdocApi({ createClient: fake.createClient });

  await api.open({ path: 'C:/tmp/a.docx' });
  await api.open({ path: 'C:/tmp/b.docx' });
  await api.dispose();

  assert.equal(fake.state.closeCalls, 2);
  assert.equal(fake.state.disposeCalls, 1);
});
