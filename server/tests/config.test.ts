/** 文件：config.test.ts；覆盖：环境变量校验、provider 路由、占位 Key 警告。 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../config';

const baseEnv = {
  DEEPSEEK_API_KEY: 'sk-test-key',
  DATA_DIR: './data',
};

test('loadConfig applies defaults', () => {
  const config = loadConfig(baseEnv);

  assert.equal(config.port, 8200);
  assert.equal(config.groupProvider, 'deepseek');
  assert.equal(config.judgeProvider, 'deepseek');
  assert.equal(config.deepseek.baseURL, 'https://api.deepseek.com');
  assert.equal(config.deepseek.model, 'deepseek-flash');
  assert.equal(config.vllm.baseURL, 'http://localhost:8000/v1');
  assert.equal(config.vllm.apiKey, 'EMPTY');
  assert.equal(config.maxGroupChars, 8_000);
  assert.equal(config.judgeConcurrency, 2);
  assert.equal(config.uploadMaxMb, 25);
  assert.equal(config.dataDir, path.resolve(process.cwd(), 'data'));
  assert.equal(config.uploadsDir, path.resolve(process.cwd(), 'data', 'uploads'));
  assert.equal(config.runsDir, path.resolve(process.cwd(), 'data', 'runs'));
  assert.deepEqual(config.warnings, []);
});

test('loadConfig rejects a missing DeepSeek key when DeepSeek is used', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, DEEPSEEK_API_KEY: '' }),
    /DEEPSEEK_API_KEY/,
  );
});

test('loadConfig reports a placeholder DeepSeek key but still starts', () => {
  const config = loadConfig({ ...baseEnv, DEEPSEEK_API_KEY: 'sk-your-deepseek-key' });

  assert.equal(config.deepseek.keyLooksPlaceholder, true);
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /DEEPSEEK_API_KEY/);
});

test('loadConfig requires VLLM_MODEL when vLLM is selected', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, JUDGE_PROVIDER: 'vllm', VLLM_MODEL: '' }),
    /VLLM_MODEL/,
  );

  const config = loadConfig({
    ...baseEnv,
    JUDGE_PROVIDER: 'vllm',
    VLLM_MODEL: 'Qwen/Qwen3-32B',
  });
  assert.equal(config.judgeProvider, 'vllm');
  assert.equal(config.vllm.model, 'Qwen/Qwen3-32B');
});

test('loadConfig does not require a DeepSeek key when both stages use vLLM', () => {
  const config = loadConfig({
    GROUP_PROVIDER: 'vllm',
    JUDGE_PROVIDER: 'vllm',
    VLLM_MODEL: 'Qwen/Qwen3-32B',
    DEEPSEEK_API_KEY: '',
  });

  assert.equal(config.groupProvider, 'vllm');
  assert.equal(config.judgeProvider, 'vllm');
  assert.equal(config.deepseek.apiKey, '');
});

test('loadConfig rejects an unknown provider', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, GROUP_PROVIDER: 'openai' }),
    /GROUP_PROVIDER/,
  );
});

test('loadConfig parses numeric settings and rejects invalid values', () => {
  const config = loadConfig({
    ...baseEnv,
    PORT: '9123',
    MAX_GROUP_CHARS: '4000',
    JUDGE_CONCURRENCY: '3',
    UPLOAD_MAX_MB: '10',
  });

  assert.equal(config.port, 9123);
  assert.equal(config.maxGroupChars, 4_000);
  assert.equal(config.judgeConcurrency, 3);
  assert.equal(config.uploadMaxMb, 10);

  assert.throws(() => loadConfig({ ...baseEnv, PORT: 'abc' }), /PORT/);
  assert.throws(() => loadConfig({ ...baseEnv, JUDGE_CONCURRENCY: '0' }), /JUDGE_CONCURRENCY/);
});
