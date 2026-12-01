import assert from 'node:assert/strict';
import test from 'node:test';
import { absorbModelChunk, parseModelJson, toStandardMessages } from '../../../shared/model-messages';

test('already handled model parts keep only the text that should be parsed', () => {
  const messages = toStandardMessages([
    { role: 'system', content: [{ type: 'text', text: '只返回 JSON。' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '先想一下' }, { type: 'text', text: '{"ok":true}' }] },
    { role: 'tool', content: 'ignore' },
    { role: 'user', content: '<think>旧思考</think><|im_start|>请重答' },
  ]);
  assert.deepEqual(messages.map((item) => item.content), ['只返回 JSON。', '{"ok":true}', '请重答']);
});

test('json is taken from the last answer, not the prose or an earlier fence', () => {
  const text = '说明如下。\n```json\n{"items":[{"itemId":"REQ-001"}]}\n```\n<think>再看一眼</think>\n最终：{"items":[{"itemId":"DQ-001"}]}';
  assert.deepEqual(parseModelJson(text), { items: [{ itemId: 'DQ-001' }] });
});

test('trailing commas and text deltas are recoverable after the stream was read', () => {
  let state = { reasoning: '', text: '' };
  state = absorbModelChunk(state, { type: 'reasoning-delta', payload: { text: '想' } });
  state = absorbModelChunk(state, { type: 'text-delta', payload: { text: '{"ok": true,}' } });
  state = absorbModelChunk(state, { type: 'tool-call', payload: { text: 'skip' } });
  assert.equal(state.reasoning, '想');
  assert.deepEqual(parseModelJson(state.text), { ok: true });
});
