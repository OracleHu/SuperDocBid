/** 文件：grouping.test.ts；覆盖：分组严格校验、排序与 JudgeInput 构造。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { SuperdocBlock } from '../../superdoc';
import { buildJudgeInputs, normalizeGroups } from '../../workflow/grouping';
import type { RawGroup } from '../../workflow/schemas';

function block(
  ordinal: number,
  text: string,
  overrides: Partial<SuperdocBlock> = {},
): SuperdocBlock {
  return {
    ordinal,
    nodeId: `b${ordinal}`,
    nodeType: 'paragraph',
    text,
    textPreview: text,
    isEmpty: text.trim() === '',
    ...overrides,
  };
}

function heading(index: number, text: string, level = 1): SuperdocBlock {
  return block(index, text, {
    nodeType: 'heading',
    headingLevel: level,
  });
}

test('normalizeGroups sorts groups by document order', () => {
  const blocks = [block(0, 'a'), block(1, 'b'), block(2, 'c'), block(3, 'd')];
  const raw: RawGroup[] = [
    { title: '第二组', blockIds: ['b2', 'b3'] },
    { title: '第一组', blockIds: ['b0', 'b1'] },
  ];

  const groups = normalizeGroups(blocks, raw);

  assert.deepEqual(
    groups.map((group) => ({
      title: group.title,
      blockIds: group.blocks.map((block) => block.nodeId),
    })),
    [
      { title: '第一组', blockIds: ['b0', 'b1'] },
      { title: '第二组', blockIds: ['b2', 'b3'] },
    ],
  );
});

test('normalizeGroups rejects unknown block ids', () => {
  const blocks = [block(0, 'a')];

  assert.throws(
    () => normalizeGroups(blocks, [{ title: '组', blockIds: ['missing'] }]),
    /不存在的 block ID：missing/,
  );
});

test('normalizeGroups rejects duplicate block ids', () => {
  const blocks = [block(0, 'a'), block(1, 'b')];

  assert.throws(
    () =>
      normalizeGroups(blocks, [
        { title: '组', blockIds: ['b0', 'b0', 'b1'] },
      ]),
    /重复引用了 block ID：b0/,
  );
});

test('normalizeGroups rejects uncovered blocks', () => {
  const blocks = [block(0, 'a'), block(1, 'b'), block(2, 'c')];

  assert.throws(
    () =>
      normalizeGroups(blocks, [
        { title: '第一组', blockIds: ['b0'] },
      ]),
    /未覆盖全部块：2 个块未分组/,
  );
});

test('normalizeGroups rejects empty groups', () => {
  const blocks = [block(0, 'a')];

  assert.throws(
    () => normalizeGroups(blocks, [{ title: '空组', blockIds: [] }]),
    /空分组：空组/,
  );
});

test('normalizeGroups falls back to heading text for an empty title', () => {
  const blocks = [heading(0, '技术方案'), block(1, '内容')];

  const groups = normalizeGroups(blocks, [{ title: '   ', blockIds: ['b0', 'b1'] }]);

  assert.equal(groups[0].title, '技术方案');
});

test('normalizeGroups rejects when the LLM returns no groups', () => {
  const blocks = [
    heading(0, '第一节'),
    block(1, 'a'),
    heading(2, '第二节', 2),
    block(3, 'b'),
  ];

  assert.throws(
    () => normalizeGroups(blocks, []),
    /未返回任何分组结果/,
  );
});

test('buildJudgeInputs joins text and truncates it with a note', () => {
  const blocks = [block(0, 'a'.repeat(30)), block(1, 'b'.repeat(30))];
  const groups = normalizeGroups(blocks, [{ title: '组', blockIds: ['b0', 'b1'] }]);

  const inputs = buildJudgeInputs(groups, {
    runId: 'r1',
    requirements: '要求',
    maxChars: 40,
  });

  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].runId, 'r1');
  assert.equal(inputs[0].requirements, '要求');
  assert.equal(inputs[0].groupId, 'g1');
  assert.equal(inputs[0].blockIds.length, 2);
  assert.ok(inputs[0].text.startsWith('a'.repeat(30)));
  assert.match(inputs[0].text, /内容已截断/);
  assert.ok(inputs[0].text.length < 200);
});
