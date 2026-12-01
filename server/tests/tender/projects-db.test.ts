/**
 * 覆盖：ProjectStore 连接 .env 中的 PostgreSQL，并读写 bid.projects。
 * 测试行使用 tnd_dbtest_ 前缀，运行结束后保留在表中。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createProjectStore } from '../../tender/db';
import { loadTenderEnv } from '../../tender/env';

function loadDotEnv(filePath: string): void {
  const text = readFileSync(filePath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const separator = trimmed.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

test('ProjectStore inserts and reads a row in bid.projects', async () => {
  loadDotEnv(path.resolve(process.cwd(), '.env'));
  const env = loadTenderEnv();
  const { pool, projects } = createProjectStore(env);
  const tenderId = `tnd_dbtest_${Date.now()}`;
  const objectKey = `tenders/${tenderId}/original/db-test.pdf`;

  try {
    await projects.insertUploading({
      id: tenderId,
      originalFilename: 'db-test.pdf',
      originalObjectKey: objectKey,
      sourceFileSha256: 'abc123',
      fileSize: 128,
    });

    const inserted = await projects.get(tenderId);
    assert.ok(inserted, '插入后应能从 bid.projects 读到该行');
    assert.equal(inserted.id, tenderId);
    assert.equal(inserted.parseStatus, 'uploading');
    assert.equal(inserted.originalFilename, 'db-test.pdf');
    assert.equal(inserted.originalObjectKey, objectKey);
    assert.equal(inserted.fileSize, 128);
    assert.deepEqual(inserted.tenderSpecJson.projectMeta.volumeHints, []);

    await projects.markParsing(tenderId, 'run_dbtest_1');
    const parsing = await projects.get(tenderId);
    assert.equal(parsing?.parseStatus, 'parsing');
    assert.equal(parsing?.workflowRunId, 'run_dbtest_1');
    console.log(`[projects-db] 已保留测试行：${tenderId}`);
  } finally {
    await pool.end();
  }
});
