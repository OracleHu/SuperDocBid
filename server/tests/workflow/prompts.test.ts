import assert from 'node:assert/strict';
import test from 'node:test';
import type { SuperdocBlock } from '../../superdoc';
import {
  buildGroupingPrompt,
  buildJudgePrompt,
  GROUPING_SYSTEM_PROMPT,
  JUDGE_SYSTEM_PROMPT,
} from '../../workflow/prompts';

const blocks: SuperdocBlock[] = [
  {
    ordinal: 1,
    nodeId: 'h1',
    nodeType: 'heading',
    text: '技术方案',
    textPreview: '技术方案',
    isEmpty: false,
    headingLevel: 1,
    numbering: { marker: '1', path: [1], kind: 'ordered' },
  },
  {
    ordinal: 2,
    nodeId: 'p1',
    nodeType: 'paragraph',
    text: 'x'.repeat(2000),
    textPreview: 'x'.repeat(100),
    isEmpty: false,
  },
];

test('buildGroupingPrompt includes every nodeId and full block text', () => {
  const prompt = buildGroupingPrompt(blocks);

  assert.match(prompt, /"nodeId":"h1"/);
  assert.match(prompt, /"nodeId":"p1"/);
  assert.match(prompt, /"headingLevel":1/);
  assert.match(prompt, /"numbering":\{"marker":"1"/);
  assert.ok(
    prompt.includes('x'.repeat(2000)),
    'full block text must be sent, not truncated',
  );
  assert.match(prompt, /请对整个文档的块分组/);
});

test('buildJudgePrompt includes requirements, group content and action definitions', () => {
  const prompt = buildJudgePrompt({
    requirements: '必须提供三年质保。',
    title: '售后服务',
    text: '提供一年质保。',
    blockIds: ['a1', 'a2'],
  });

  assert.match(prompt, /三年质保/);
  assert.match(prompt, /售后服务/);
  assert.match(prompt, /提供一年质保/);
  assert.match(prompt, /a1, a2/);
  assert.match(prompt, /modify\|fill\|noop/);
});

test('system prompts define the three actions', () => {
  assert.match(GROUPING_SYSTEM_PROMPT, /nodeId/);
  assert.match(JUDGE_SYSTEM_PROMPT, /modify/);
  assert.match(JUDGE_SYSTEM_PROMPT, /fill/);
  assert.match(JUDGE_SYSTEM_PROMPT, /noop/);
});
