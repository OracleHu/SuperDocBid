import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isStepRunnable,
  parseStepIntent,
  planStepRun,
} from '../../../shared/step-command';

test('只执行步骤一，以及从这一步重新执行', () => {
  assert.deepEqual(parseStepIntent('只执行步骤一'), {
    type: 'run',
    step: 1,
    mode: 'only',
  });
  assert.deepEqual(parseStepIntent('从步骤一开始重新执行'), {
    type: 'run',
    step: 1,
    mode: 'from',
  });
  assert.deepEqual(planStepRun(1, 'only'), {
    step: 1,
    mode: 'only',
    fromStep: 1,
    toStep: 1,
  });
  assert.deepEqual(planStepRun(1, 'from'), {
    step: 1,
    mode: 'from',
    fromStep: 1,
    toStep: undefined,
  });
});

test('步骤二到步骤七使用同样的两种说法', () => {
  assert.deepEqual(parseStepIntent('单独执行第2步'), {
    type: 'run',
    step: 2,
    mode: 'only',
  });
  assert.deepEqual(parseStepIntent('单纯跑第三步'), {
    type: 'run',
    step: 3,
    mode: 'only',
  });
  assert.deepEqual(parseStepIntent('从第4步开始重新执行工作流'), {
    type: 'run',
    step: 4,
    mode: 'from',
  });
  assert.deepEqual(parseStepIntent('从步骤七开始跑整个工作流'), {
    type: 'run',
    step: 7,
    mode: 'from',
  });
  assert.equal(isStepRunnable(1), true);
  assert.equal(isStepRunnable(2), true);
  assert.equal(isStepRunnable(3), true);
  assert.equal(isStepRunnable(4), true);
  assert.equal(isStepRunnable(5), true);
  assert.equal(isStepRunnable(6), true);
  assert.equal(isStepRunnable(7), true);
});

test('说法不完整时要求明确是单步还是从该步开始', () => {
  assert.deepEqual(parseStepIntent('重新解析'), { type: 'clarify', step: null });
  assert.deepEqual(parseStepIntent('执行步骤二'), { type: 'clarify', step: 2 });
  assert.deepEqual(parseStepIntent('只执行步骤八'), { type: 'clarify', step: null });
});

test('普通聊天不当成步骤指令', () => {
  assert.deepEqual(parseStepIntent('帮我看看第三章写什么'), { type: 'none' });
  assert.deepEqual(parseStepIntent(''), { type: 'none' });
});
