/** 文件：http.test.ts；覆盖：health、上传、run 查询与错误映射。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { GroupingResult } from '../../shared/contracts';
import { loadConfig } from '../config';
import {
  createDocumentsRouter,
  createHealthRouter,
  createRunsRouter,
} from '../http';
import { DocumentRegistry, RunRegistry } from '../state';

/* ------------------------------------------------------------------ */
/* Health                                                              */
/* ------------------------------------------------------------------ */

async function getHealth(env: Record<string, string | undefined>) {
  const config = loadConfig(env);
  const app = express();
  app.use('/api/health', createHealthRouter({ config, superdoc: 'ready' }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  } finally {
    server.close();
  }
}

test('GET /api/health reports providers, models and SuperDoc state', async () => {
  const { status, body } = await getHealth({
    DEEPSEEK_API_KEY: 'sk-test-key',
    DATA_DIR: './data',
  });

  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.groupProvider, 'deepseek');
  assert.deepEqual(body.models, { group: 'deepseek-flash' });
  assert.equal(body.superdoc, 'ready');
  assert.deepEqual(body.warnings, []);
});

test('GET /api/health surfaces a placeholder key warning', async () => {
  const { body } = await getHealth({
    DEEPSEEK_API_KEY: 'sk-your-deepseek-key',
    DATA_DIR: './data',
  });

  assert.equal(body.deepseekKeyLooksPlaceholder, true);
  assert.equal((body.warnings as string[]).length, 1);
});

/* ------------------------------------------------------------------ */
/* Documents                                                           */
/* ------------------------------------------------------------------ */

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function withUploadServer(
  run: (context: {
    baseURL: string;
    documentsDir: string;
    registry: DocumentRegistry;
  }) => Promise<void>,
): Promise<void> {
  const documentsDir = await mkdtemp(
    path.join(tmpdir(), 'superdoc-documents-'),
  );
  const registry = new DocumentRegistry();
  const app = express();
  app.use(
    '/api/documents',
    createDocumentsRouter({ documentsDir, uploadMaxMb: 1, registry }),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  try {
    await run({
      baseURL: `http://127.0.0.1:${port}`,
      documentsDir,
      registry,
    });
  } finally {
    server.close();
    await rm(documentsDir, { recursive: true, force: true });
  }
}

function formWithFile(
  threadId: string | undefined,
  fileName = 'sample.docx',
  mime = DOCX_MIME,
  size = 8,
): FormData {
  const form = new FormData();
  form.append(
    'file',
    new Blob([Buffer.alloc(size, 1)], { type: mime }),
    fileName,
  );
  if (threadId !== undefined) {
    form.append('threadId', threadId);
  }
  return form;
}

test('POST /api/documents stores a docx and binds it to the thread', async () => {
  await withUploadServer(async ({ baseURL, documentsDir, registry }) => {
    const response = await fetch(`${baseURL}/api/documents`, {
      method: 'POST',
      body: formWithFile('thread-1'),
    });
    const body = (await response.json()) as {
      documentId: string;
      threadId: string;
      originalName: string;
      size: number;
    };

    assert.equal(response.status, 201);
    assert.equal(body.threadId, 'thread-1');
    assert.equal(body.originalName, 'sample.docx');
    assert.equal(body.size, 8);

    const stored = registry.getForThread('thread-1');
    assert.ok(stored);
    assert.equal(stored.documentId, body.documentId);
    await access(stored.path);
    assert.equal(path.basename(stored.path), 'sample.docx');
    assert.equal(
      path.relative(documentsDir, stored.path),
      path.join(body.documentId, 'sample.docx'),
    );
    assert.deepEqual(await readdir(documentsDir), [body.documentId]);
  });
});

test('preserves UTF-8 original filenames', async () => {
  await withUploadServer(async ({ baseURL, registry }) => {
    const response = await fetch(`${baseURL}/api/documents`, {
      method: 'POST',
      body: formWithFile('thread-cn', '天津港标书.docx'),
    });
    const body = (await response.json()) as { originalName: string };

    assert.equal(response.status, 201);
    assert.equal(body.originalName, '天津港标书.docx');
    const stored = registry.getForThread('thread-cn');
    assert.equal(stored?.originalName, '天津港标书.docx');
    assert.equal(path.basename(stored?.path ?? ''), '天津港标书.docx');
  });
});

test('re-uploading for the same thread replaces the binding', async () => {
  await withUploadServer(async ({ baseURL, registry, documentsDir }) => {
    const first = await fetch(`${baseURL}/api/documents`, {
      method: 'POST',
      body: formWithFile('thread-1'),
    });
    const firstBody = (await first.json()) as { documentId: string };

    const second = await fetch(`${baseURL}/api/documents`, {
      method: 'POST',
      body: formWithFile('thread-1'),
    });
    const secondBody = (await second.json()) as { documentId: string };

    assert.notEqual(firstBody.documentId, secondBody.documentId);
    assert.equal(
      registry.getForThread('thread-1')?.documentId,
      secondBody.documentId,
    );
    assert.equal((await readdir(documentsDir)).length, 2);
  });
});

test('rejects non-docx uploads', async () => {
  await withUploadServer(async ({ baseURL, documentsDir }) => {
    const response = await fetch(`${baseURL}/api/documents`, {
      method: 'POST',
      body: formWithFile('thread-1', 'notes.txt', 'text/plain'),
    });
    const body = (await response.json()) as { code: string };

    assert.equal(response.status, 400);
    assert.equal(body.code, 'INVALID_FILE');
    assert.deepEqual(await readdir(documentsDir), []);
  });
});

test('rejects a missing threadId and removes the uploaded file', async () => {
  await withUploadServer(async ({ baseURL, documentsDir }) => {
    const response = await fetch(`${baseURL}/api/documents`, {
      method: 'POST',
      body: formWithFile(undefined),
    });
    const body = (await response.json()) as { code: string };

    assert.equal(response.status, 400);
    assert.equal(body.code, 'MISSING_THREAD_ID');
    assert.deepEqual(await readdir(documentsDir), []);
  });
});

test('rejects files over the configured size limit', async () => {
  await withUploadServer(async ({ baseURL, documentsDir }) => {
    const response = await fetch(`${baseURL}/api/documents`, {
      method: 'POST',
      body: formWithFile('thread-1', 'big.docx', DOCX_MIME, 2 * 1024 * 1024),
    });
    const body = (await response.json()) as { code: string };

    assert.equal(response.status, 413);
    assert.equal(body.code, 'FILE_TOO_LARGE');
    assert.deepEqual(await readdir(documentsDir), []);
  });
});

test('DocumentRegistry exposes documents by id and thread', () => {
  const registry = new DocumentRegistry();
  const stored = registry.bind({
    documentId: 'doc-a',
    threadId: 't1',
    path: 'C:/tmp/a.docx',
    originalName: 'a.docx',
    size: 1,
    uploadedAt: '2026-11-18T00:00:00.000Z',
  });

  assert.equal(registry.get(stored.documentId)?.path, 'C:/tmp/a.docx');
  assert.equal(registry.getForThread('t1')?.documentId, stored.documentId);
  assert.equal(registry.getForThread('missing'), undefined);
  assert.equal(registry.get('missing'), undefined);
});

/* ------------------------------------------------------------------ */
/* Runs                                                                */
/* ------------------------------------------------------------------ */

async function startRunsApp(registry: RunRegistry): Promise<{
  baseURL: string;
  close: () => void;
}> {
  const app = express();
  app.use('/api/runs', createRunsRouter({ runs: registry }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  return {
    baseURL: `http://127.0.0.1:${port}`,
    close: () => server.close(),
  };
}

async function withRunsServer(
  run: (context: {
    baseURL: string;
    registry: RunRegistry;
    runsDir: string;
  }) => Promise<void>,
): Promise<void> {
  const runsDir = await mkdtemp(path.join(tmpdir(), 'superdoc-runs-route-'));
  const registry = new RunRegistry({
    runsDir,
    now: () => new Date('2026-11-18T12:00:00.000Z'),
  });
  const app = await startRunsApp(registry);

  try {
    await run({ ...app, registry, runsDir });
  } finally {
    app.close();
    await rm(runsDir, { recursive: true, force: true });
  }
}

function resultFor(runId: string): GroupingResult {
  return {
    runId,
    documentId: 'doc-1',
    originalName: 'sample.docx',
    documentPath: 'C:/data/documents/doc-1/sample.docx',
    groupsPath: 'C:/data/documents/doc-1/groups.json',
    startedAt: '2026-11-18T12:00:00.000Z',
    finishedAt: '2026-11-18T12:00:00.000Z',
    groups: [{ groupId: 'g1', title: '技术方案', blockIds: ['b1'] }],
  };
}

test('GET /api/runs/:id returns an in-memory run', async () => {
  await withRunsServer(async ({ baseURL, registry }) => {
    const record = registry.create({
      threadId: 't1',
      documentId: 'doc-1',
    });
    await registry.finish(record.runId, resultFor(record.runId));

    const response = await fetch(`${baseURL}/api/runs/${record.runId}`);
    const body = (await response.json()) as {
      status: string;
      result: GroupingResult;
    };

    assert.equal(response.status, 200);
    assert.equal(body.status, 'completed');
    assert.equal(body.result.groups.length, 1);
  });
});

test('GET /api/runs/:id falls back to the persisted result in a cold process', async () => {
  await withRunsServer(async ({ registry, runsDir }) => {
    const record = registry.create({
      threadId: 't1',
      documentId: 'doc-1',
    });
    await registry.finish(record.runId, resultFor(record.runId));

    const coldRegistry = new RunRegistry({ runsDir });
    const coldApp = await startRunsApp(coldRegistry);

    try {
      const response = await fetch(`${coldApp.baseURL}/api/runs/${record.runId}`);
      const body = (await response.json()) as {
        status: string;
        result: GroupingResult;
      };

      assert.equal(response.status, 200);
      assert.equal(body.status, 'completed');
      assert.equal(body.result.runId, record.runId);
    } finally {
      coldApp.close();
    }
  });
});

test('GET /api/runs/:id returns 404 with a typed error for missing runs', async () => {
  await withRunsServer(async ({ baseURL }) => {
    const response = await fetch(`${baseURL}/api/runs/missing`);
    const body = (await response.json()) as { code: string };

    assert.equal(response.status, 404);
    assert.equal(body.code, 'RUN_NOT_FOUND');
  });
});
