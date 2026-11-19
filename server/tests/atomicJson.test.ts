import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readJson, writeJsonAtomic } from '../lib/atomicJson';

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
