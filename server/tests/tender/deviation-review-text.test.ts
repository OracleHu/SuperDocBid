import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDeviationReview } from '../../../shared/deviation-review-text';

test('pending decisions include the clause, evidence and suggested response', () => {
  const text = describeDeviationReview({
    total: 2,
    negativeCount: 1,
    pendingCount: 1,
    pendingIds: ['SC-001'],
    reviewItems: [
      {
        itemId: 'SC-001',
        source: 'scoring',
        clauseRef: '评标办法',
        requirementSummary: '技术部分 40 分。',
        companyCapabilitySummary: '知识库没有足够引用。',
        suggestedResponse: '证据不足，需人工确认能否响应。',
        complianceStatus: 'pending_decision',
      },
      {
        itemId: 'DQ-001',
        source: 'disqualification',
        clauseRef: '投标人须知',
        requirementSummary: '出现无效投标的，按废标处理。',
        companyCapabilitySummary: '现有证明低于招标要求。',
        suggestedResponse: '需说明偏离或放弃该项。',
        complianceStatus: 'negative_deviation',
      },
    ],
  });

  assert.match(text, /SC-001 评分（评标办法）/);
  assert.match(text, /招标要求：技术部分 40 分。/);
  assert.match(text, /企业侧：知识库没有足够引用。/);
  assert.match(text, /建议：证据不足，需人工确认能否响应。/);
  assert.match(text, /DQ-001 废标（投标人须知）/);
  assert.doesNotMatch(text, /待决策编号：SC-001/);
});
