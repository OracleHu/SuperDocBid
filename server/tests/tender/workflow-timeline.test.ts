import assert from 'node:assert/strict';
import test from 'node:test';
import {
  step1Result,
  step2Result,
  step3DraftResult,
  step3LockedResult,
  step4DraftResult,
  step4LockedResult,
  step6Result,
  step7Result,
  stepAbortedResult,
  stepFailedResult,
} from '../../../shared/workflow-timeline';

test('时间线结果不因单独执行或连续执行改变说法', () => {
  assert.equal(step1Result({ projectName: '机柜采购', sectionCount: 12 }), '步骤一已完成：机柜采购。共 12 个章节');
  assert.match(step1Result({ sectionCount: 0, needsManualReview: true }), /基础元信息未完整提取/);
  assert.equal(
    step2Result({ requirementCount: 4, scoringCount: 2, disqualificationCount: 1 }),
    '步骤二已完成。需求 4 条，评分项 2 条，废标条款 1 条。',
  );
  assert.match(step3DraftResult({ total: 8, negativeCount: 1, pendingCount: 3 }), /待确认。共 8 条/);
  assert.match(step3DraftResult({ total: 56, negativeCount: 0, pendingCount: 0 }), /没有待选择的条目，正在锁定/);
  assert.doesNotMatch(step3DraftResult({ total: 56, negativeCount: 0, pendingCount: 0 }), /请在卡片上逐条选择/);
  assert.equal(step3LockedResult({ total: 8, negativeCount: 1 }), '步骤三已完成。偏离表已锁定，共 8 条，负偏离 1 条。');
  assert.match(step4DraftResult({ reviewCount: 2 }), /还有 2 条需要确认/);
  assert.match(step4DraftResult({ reviewCount: 0 }), /锁定目录/);
  assert.equal(step4LockedResult({ volumeCount: 2, sectionCount: 9 }), '步骤四已完成。目录已锁定，共 2 册、9 节。');
  assert.equal(
    step6Result({ totalCount: 2, readyCount: 1, missingCount: 1, needsCheckCount: 0, missingTitles: ['营业执照'] }),
    '步骤六已完成。证照 2 张，就绪 1 张，缺失 1 张，待复核 0 张。缺失：营业执照。',
  );
  assert.equal(
    step7Result({ total: 2, passed: 1, warning: 1, failed: 0 }),
    '步骤七已完成。应答书 2 份，通过 1 份，有警告 1 份，未通过 0 份。',
  );
  assert.equal(stepFailedResult('步骤二', '提取失败。'), '步骤二未完成。提取失败。');
  assert.equal(stepAbortedResult('步骤三', '已终止。'), '步骤三已终止。已终止。');
});
