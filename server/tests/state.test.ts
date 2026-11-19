/** 文件：state.test.ts；覆盖：文档/运行注册表、事件订阅、原子 JSON 读写。 */
import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { GroupingResult } from '../../shared/contracts';
import {
  RunRegistry,
  readJson,
  writeJsonAtomic,
  type RunEvent,
} from '../state';

const NOW = '2026-11-18T12:00:00.000Z';

async function withRegistry(
  run: (registry: RunRegistry, runsDir: string) => Promise<void>,
): Promise<void> {
  const runsDir = await mkdtemp(path.join(tmpdir(), 'superdoc-runs-'));
  const registry = new RunRegistry({
    runsDir,
    now: () => new Date(NOW),
  });

  try {
    await run(registry, runsDir);
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
}

function createRun(registry: RunRegistry) {
  return registry.create({
    threadId: 'thread-1',
    documentId: 'doc-1',
  });
}

test('create returns a running record', async () => {
  await withRegistry(async (registry) => {
    const record = createRun(registry);

    assert.equal(record.status, 'running');
    assert.equal(record.startedAt, NOW);
    assert.equal(record.threadId, 'thread-1');
    assert.equal(record.documentId, 'doc-1');
    assert.deepEqual(record.events, []);
    assert.equal(registry.get(record.runId)?.runId, record.runId);
  });
});

test('emit notifies subscribers until they unsubscribe', async () => {
  await withRegistry(async (registry) => {
    const record = createRun(registry);
    const received: RunEvent[] = [];
    const second: RunEvent[] = [];

    const unsubscribe = registry.subscribe(record.runId, (event) =>
      received.push(event),
    );
    registry.subscribe(record.runId, (event) => second.push(event));

    registry.emit(record.runId, { type: 'step_started', message: '解析中' });
    unsubscribe();
    registry.emit(record.runId, { type: 'step_completed', message: '解析完成' });

    assert.deepEqual(
      received.map((event) => event.message),
      ['解析中'],
    );
    assert.deepEqual(
      second.map((event) => event.message),
      ['解析中', '解析完成'],
    );
    assert.equal(registry.get(record.runId)?.events.length, 2);
    assert.equal(received[0].at, NOW);
  });
});

test('emit rejects an unknown run', async () => {
  await withRegistry(async (registry) => {
    assert.throws(
      () => registry.emit('missing', { type: 'step_started', message: 'x' }),
      /不存在/,
    );
  });
});

test('finish persists the result and stops accepting events', async () => {
  await withRegistry(async (registry, runsDir) => {
    const record = createRun(registry);
    const result: GroupingResult = {
      runId: record.runId,
      documentId: 'doc-1',
      originalName: 'sample.docx',
      documentPath: 'C:/data/documents/doc-1/sample.docx',
      groupsPath: 'C:/data/documents/doc-1/groups.json',
      startedAt: NOW,
      finishedAt: NOW,
      groups: [
        { groupId: 'g1', title: '技术方案', blockIds: ['b1', 'b2'] },
        { groupId: 'g2', title: '公司简介', blockIds: ['b3'] },
      ],
    };

    await registry.finish(record.runId, result);

    assert.equal(registry.get(record.runId)?.status, 'completed');
    assert.equal(registry.get(record.runId)?.finishedAt, NOW);
    assert.deepEqual(registry.get(record.runId)?.result, result);

    const persistedText = await readFile(
      path.join(runsDir, `${record.runId}.json`),
      'utf8',
    );
    const persisted = JSON.parse(persistedText) as {
      status: string;
      result: GroupingResult;
      events: RunEvent[];
    };
    assert.equal(persisted.status, 'completed');
    assert.deepEqual(persisted.result, result);
    assert.deepEqual(persisted.events, []);

    registry.emit(record.runId, { type: 'step_started', message: 'late' });
    assert.equal(registry.get(record.runId)?.events.length, 0);

    assert.deepEqual(await registry.readPersisted(record.runId), {
      ...registry.get(record.runId),
    });
  });
});

test('fail persists an error record', async () => {
  await withRegistry(async (registry, runsDir) => {
    const record = createRun(registry);

    await registry.fail(record.runId, new Error('LLM 超时'));

    const updated = registry.get(record.runId);
    assert.equal(updated?.status, 'failed');
    assert.equal(updated?.error?.message, 'LLM 超时');
    assert.equal(updated?.finishedAt, NOW);

    const persisted = await registry.readPersisted(record.runId);
    assert.equal(persisted?.status, 'failed');
    assert.equal(persisted?.error?.message, 'LLM 超时');
    assert.ok(runsDir);
  });
});

test('readPersisted returns undefined for missing or unsafe ids', async () => {
  await withRegistry(async (registry) => {
    assert.equal(await registry.readPersisted('missing'), undefined);
    assert.equal(await registry.readPersisted('../../etc/passwd'), undefined);
  });
});

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'superdoc-atomic-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('writeJsonAtomic writes JSON that readJson can read back', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'nested', 'result.json');
    const payload = { runId: 'r1', decisions: [{ action: 'noop' }] };

    await writeJsonAtomic(file, payload);

    assert.deepEqual(await readJson(file), payload);
    const text = await readFile(file, 'utf8');
    assert.match(text, /\n$/);
  });
});

test('writeJsonAtomic overwrites an existing file', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'result.json');

    await writeJsonAtomic(file, { version: 1 });
    await writeJsonAtomic(file, { version: 2 });

    assert.deepEqual(await readJson(file), { version: 2 });
  });
});

test('concurrent writes leave one valid JSON file and no temp files', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'result.json');

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        writeJsonAtomic(file, { index, pad: 'x'.repeat(1024) }),
      ),
    );

    const parsed = await readJson<{ index: number }>(file);
    assert.ok(parsed);
    assert.ok(parsed.index >= 0 && parsed.index < 20);

    const entries = await readdir(dir);
    assert.deepEqual(entries, ['result.json']);
  });
});

test('readJson returns undefined for a missing file and throws on invalid JSON', async () => {
  await withTempDir(async (dir) => {
    assert.equal(await readJson(path.join(dir, 'missing.json')), undefined);

    const invalid = path.join(dir, 'invalid.json');
    await writeFile(invalid, '{ nope', 'utf8');
    await assert.rejects(() => readJson(invalid), SyntaxError);
  });
});
