/** 文件：grouping.test.ts；覆盖：分组严格校验与排序。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { SuperdocBlock } from '../../superdoc';
import { normalizeGroups } from '../../workflow/grouping';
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

function rawGroup(
  groupId: string,
  startOrdinal: number,
  endOrdinal: number,
  nodeIds: string[],
  overrides: Partial<RawGroup> = {},
): RawGroup {
  return {
    group_id: groupId,
    group_name: '组',
    category: 'COVER',
    start_ordinal: startOrdinal,
    end_ordinal: endOrdinal,
    node_ids: nodeIds,
    reason: '按文档连续区间分组',
    ...overrides,
  };
}

test('normalizeGroups sorts groups by document order', () => {
  const blocks = [block(0, 'a'), block(1, 'b'), block(2, 'c'), block(3, 'd')];
  const raw: RawGroup[] = [
    rawGroup('g2', 2, 3, ['b2', 'b3'], { group_name: '第二组' }),
    rawGroup('g1', 0, 1, ['b0', 'b1'], { group_name: '第一组' }),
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
    () => normalizeGroups(blocks, [rawGroup('g1', 0, 0, ['missing'])]),
    /不存在的 block ID：missing/,
  );
});
test('normalizeGroups rejects duplicate block ids', () => {
  const blocks = [block(0, 'a'), block(1, 'b')];

  assert.throws(
    () =>
      normalizeGroups(blocks, [
        rawGroup('g1', 0, 1, ['b0', 'b0', 'b1']),
      ]),
    /重复引用了 block ID：b0/,
  );
});
test('normalizeGroups rejects uncovered blocks', () => {
  const blocks = [block(0, 'a'), block(1, 'b'), block(2, 'c')];

  assert.throws(
    () =>
      normalizeGroups(blocks, [
        rawGroup('g1', 0, 0, ['b0'], { group_name: '第一组' }),
      ]),
    /未覆盖全部块：2 个块未分组/,
  );
});

test('normalizeGroups rejects empty groups', () => {
  const blocks = [block(0, 'a')];

  assert.throws(
    () => normalizeGroups(blocks, [rawGroup('g1', 0, 0, [], { group_name: '空组' })]),
    /空分组：空组/,
  );
});

test('normalizeGroups falls back to heading text for an empty title', () => {
  const blocks = [heading(0, '技术方案'), block(1, '内容')];

  const groups = normalizeGroups(
    blocks,
    [rawGroup('g1', 0, 1, ['b0', 'b1'], { group_name: '   ' })],
  );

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

test('normalizeGroups rejects non-contiguous block slices', () => {
  const blocks = [block(0, 'a'), block(1, 'b'), block(2, 'c')];

  assert.throws(
    () =>
      normalizeGroups(
        blocks,
        [rawGroup('g1', 0, 1, ['b0', 'b2'], { group_name: '跳号组' })],
      ),
    /不是连续切片/,
  );
});

test('normalizeGroups rejects inconsistent ordinal boundaries', () => {
  const blocks = [block(0, 'a'), block(1, 'b')];

  assert.throws(
    () =>
      normalizeGroups(
        blocks,
        [rawGroup('g1', 0, 0, ['b0', 'b1'], { group_name: '边界错误组' })],
      ),
    /区间与 node_ids 数量不一致/,
  );
});

