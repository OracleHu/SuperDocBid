import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSuperdocApi,
  createSuperdocTools,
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

/* ------------------------------------------------------------------ */
/* Mastra tool                                                         */
/* ------------------------------------------------------------------ */

type ParseableSchema<T> = { parse: (value: unknown) => T };

function createFakeApi() {
  const calls: Array<{ path: string; options?: ListBlocksParams }> = [];
  const result = {
    total: 2,
    blocks: [
      {
        ordinal: 0,
        nodeId: 'a',
        nodeType: 'paragraph',
        textPreview: '',
        text: '\n',
        isEmpty: true,
      },
      {
        ordinal: 1,
        nodeId: 'b',
        nodeType: 'paragraph',
        textPreview: '内容',
        text: '  内容  ',
        isEmpty: false,
      },
    ],
    reviewMode: 'final',
    revision: '0',
  } as unknown as SuperdocBlocksListResult;

  const api: SuperdocApi = {
    open: async () => {
      throw new Error('open should not be called');
    },
    listBlocks: async () => {
      throw new Error('listBlocks should not be called');
    },
    close: async () => undefined,
    readBlocks: async (path, options) => {
      calls.push({ path, options });
      return result;
    },
    dispose: async () => undefined,
  };

  return { api, calls, result };
}

test('createSuperdocTools exposes includeText default true', () => {
  const { api } = createFakeApi();
  const tools = createSuperdocTools(api);
  const tool = tools.superdoc_list_blocks;

  assert.equal(tool.id, 'superdoc_list_blocks');
  assert.match(tool.description ?? '', /original SuperDoc structure/i);

  const parsed = (
    tool.inputSchema as unknown as ParseableSchema<{ includeText: boolean }>
  ).parse({ path: 'C:/tmp/sample.docx' });
  assert.equal(parsed.includeText, true);
});

test('the tool forwards path and raw SDK params to readBlocks', async () => {
  const { api, calls, result } = createFakeApi();
  const tool = createSuperdocTools(api).superdoc_list_blocks;

  const output = (await tool.execute!(
    {
      path: 'C:/tmp/sample.docx',
      includeText: true,
      nodeTypes: ['heading', 'paragraph'],
      offset: 1,
      limit: 20,
      reviewMode: 'final',
    },
    {} as never,
  )) as SuperdocBlocksListResult;

  assert.deepEqual(calls, [
    {
      path: 'C:/tmp/sample.docx',
      options: {
        includeText: true,
        nodeTypes: ['heading', 'paragraph'],
        offset: 1,
        limit: 20,
        reviewMode: 'final',
      },
    },
  ]);
  // Mastra 会按 outputSchema 解析出新的对象，因此比较结构而不是引用。
  assert.deepEqual(output, result);
  assert.equal(output.blocks[0].text, '\n', 'tool must not trim/filter blocks');

  const validated = (
    tool.outputSchema as unknown as ParseableSchema<SuperdocBlocksListResult>
  ).parse(output);
  assert.equal(validated.blocks.length, 2);
  assert.equal(validated.blocks[0].nodeId, 'a');
});
