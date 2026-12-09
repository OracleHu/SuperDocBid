import assert from 'node:assert/strict';
import test from 'node:test';
import { bookmarkAtCaret, caretFromSelection, textOfNode, type SlotBookmark } from '../../../shared/editor-slots';

const marks: SlotBookmark[] = [
  {
    name: 'BM_SEC_tech',
    from: { blockId: 'p1', offset: 0 },
    to: { blockId: 'p1', offset: 0 },
  },
  {
    name: 'BM_SEC_price',
    from: { blockId: 'p2', offset: 0 },
    to: { blockId: 'p2', offset: 12 },
  },
];

test('光标落在书签段落里时找到对应槽', () => {
  assert.equal(bookmarkAtCaret(marks, 'p1', 4)?.name, 'BM_SEC_tech');
  assert.equal(bookmarkAtCaret(marks, 'p2', 3)?.name, 'BM_SEC_price');
  assert.equal(bookmarkAtCaret(marks, 'p9', 0), null);
});

test('从选区读出段落和偏移', () => {
  assert.deepEqual(caretFromSelection({
    selectionTarget: { start: { kind: 'text', blockId: 'p2', offset: 3 } },
  }), { blockId: 'p2', offset: 3 });
  assert.equal(textOfNode({ paragraph: { inlines: [{ text: '已手写' }] } }), '已手写');
});
