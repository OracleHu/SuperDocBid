import assert from 'node:assert/strict';
import test from 'node:test';
import {
  databaseFailureNotice,
  doclingFailureNotice,
  modelFailureNotice,
  ragflowFailureNotice,
} from '../../../shared/failure-notices';

test('database failures distinguish connection, login, and statement errors', () => {
  assert.equal(
    databaseFailureNotice(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })).message,
    '数据库连接失败，请确认数据库已启动后重试。',
  );
  assert.equal(
    databaseFailureNotice(Object.assign(new Error('password authentication failed'), { code: '28P01' })).message,
    '数据库登录失败，请检查数据库账号。',
  );
  assert.match(databaseFailureNotice(new Error('column "x" does not exist')).message, /^数据库操作失败：/);
});

test('docling failures keep the public error code and replace the raw message', () => {
  const timeout = doclingFailureNotice({ code: 'DOCLING_TIMEOUT', message: 'Docling 解析超过 180 秒超时' });
  assert.equal(timeout.code, 'DOCLING_TIMEOUT');
  assert.equal(timeout.message, 'Docling 解析超时，请稍后重新解析。');
  assert.equal(doclingFailureNotice({ code: 'DOCLING_EMPTY_OUTPUT' }).code, 'EMPTY_OUTPUT');
  assert.equal(doclingFailureNotice({ code: 'DOCLING_UNSUPPORTED_OR_CORRUPTED' }).code, 'CORRUPTED_FILE');
});

test('ragflow failures name the knowledge service', () => {
  assert.match(ragflowFailureNotice(new Error('connect ECONNREFUSED')).message, /RAGFlow 已启动/);
  assert.match(ragflowFailureNotice(new Error('401 unauthorized')).message, /密钥/);
  assert.match(ragflowFailureNotice(new Error('dataset missing')).message, /^知识库检索失败：/);
});

test('model failures say the step continued when the heading fallback is used', () => {
  assert.equal(modelFailureNotice(new Error('request timeout')).message, '大模型响应超时，请稍后重试。');
  assert.equal(
    modelFailureNotice(new Error('request timeout'), true).message,
    '大模型响应超时，已改用标题规则继续。',
  );
  assert.match(modelFailureNotice('摘要结构不合法', true).message, /已改用标题规则继续。$/);
});
