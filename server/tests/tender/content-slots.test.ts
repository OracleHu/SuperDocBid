import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseCandidate, slotViews, withCandidates, writeSlot } from '../../tender/content-slots';
import type { BidDeliverable } from '../../tender/types';

test('新候选不替换已经选定的正文', () => {
  const next = withCandidates(
    {
      slotKey: 'BM_SEC_plan',
      sectionId: 'tnd:plan',
      title: '技术方案与功能实现',
      status: 'selected',
      candidates: [{ candidateId: 'old', markdown: '旧稿' }],
      selectedCandidateId: 'old',
      selectedMarkdown: '已选定稿',
    },
    { slotKey: 'BM_SEC_plan', sectionId: 'tnd:plan', title: '技术方案与功能实现' },
    [{ candidateId: 'new', markdown: '新候选' }],
  );
  assert.equal(next.status, 'selected');
  assert.equal(next.selectedMarkdown, '已选定稿');
  assert.deepEqual(next.candidates.map((item) => item.candidateId), ['new']);
  assert.equal(chooseCandidate(next, 'new').selectedMarkdown, '新候选');
});

test('手写成为选定稿，母版书签才会出现在正文列表', () => {
  const written = writeSlot({
    slotKey: 'BM_SEC_plan',
    sectionId: 'tnd:plan',
    title: '技术方案与功能实现',
    status: 'empty',
    candidates: [],
  }, '  手写方案  ');
  assert.equal(written.status, 'selected');
  assert.equal(written.selectedMarkdown, '手写方案');
  const deliverable = {
    deliverableId: 'deliv',
    templateSpec: {
      slots: [
        { slotKey: 'BM_SEC_plan', targetType: 'bookmark', mappedSectionId: 'tnd:VOL2-CH01', fillType: '整段', required: true, targetLocator: 'BM_SEC_plan', status: 'ready' },
        { slotKey: 'CHOICE_1', targetType: 'choice_group', fillType: '二选一', required: false, targetLocator: '', status: 'ready' },
      ],
    },
    contentSlots: [written],
  } as unknown as BidDeliverable;
  const views = slotViews(deliverable, [{
    nodeId: 'VOL2-CH01',
    title: '技术方案与功能实现',
    sectionNumber: '1',
    sourceType: 'scoring_driven',
    writingGuidance: '',
    mappedRequirementIds: [],
    mappedScoringIds: [],
    mappedDeviationIds: [],
    attachmentRefs: [],
    children: [],
  }], 'tnd');
  assert.equal(views.length, 1);
  assert.equal(views[0]?.title, '技术方案与功能实现');
  assert.equal(views[0]?.status, 'selected');
});
