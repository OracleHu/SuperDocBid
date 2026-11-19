import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BidAnalysisResult } from '../../shared/contracts';
import { RunRegistry, type RunEvent } from '../services';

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
    requirements: '请补全技术方案。',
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
      () => registry.emit('missing', { type: 'warning', message: 'x' }),
      /不存在/,
    );
  });
});

test('finish persists the result and stops accepting events', async () => {
  await withRegistry(async (registry, runsDir) => {
    const record = createRun(registry);
    const result: BidAnalysisResult = {
      runId: record.runId,
      documentId: 'doc-1',
      startedAt: NOW,
      finishedAt: NOW,
      counts: { modify: 1, fill: 0, noop: 1 },
      decisions: [
        {
          groupId: 'g1',
          title: '技术方案',
          action: 'modify',
          reason: '缺少细节',
          matchedRequirements: ['技术方案'],
          suggestions: ['补充架构说明'],
          blockIds: ['b1'],
        },
        {
          groupId: 'g2',
          title: '公司简介',
          action: 'noop',
          reason: '已满足',
          matchedRequirements: [],
          suggestions: [],
          blockIds: ['b2'],
        },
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
      result: BidAnalysisResult;
      events: RunEvent[];
    };
    assert.equal(persisted.status, 'completed');
    assert.deepEqual(persisted.result, result);
    assert.deepEqual(persisted.events, []);
    assert.ok(!persistedText.includes('C:/') && !persistedText.includes('C:\\'));

    registry.emit(record.runId, { type: 'warning', message: 'late' });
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
