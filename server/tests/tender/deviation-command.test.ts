import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDeviationCommand } from '../../../shared/deviation-command';

test('regenerate, confirm and abort are distinct deviation commands', () => {
  assert.equal(parseDeviationCommand('重新生成当前标书的偏离对照表。').type, 'rerun');
  assert.deepEqual(parseDeviationCommand('把 REQ-005 改为无偏离，确认当前偏离表并继续往下执行。'), {
    type: 'approve',
    continueWorkflow: true,
    updates: [
      {
        itemId: 'REQ-005',
        complianceStatus: 'compliant',
        finalResponseStrategy: '按无偏离响应。',
      },
    ],
  });
  assert.equal(parseDeviationCommand('核心废标项无法满足，终止当前标书工作流。').type, 'reject');
  assert.equal(parseDeviationCommand('把 REQ-005 改为无偏离').type, 'clarify');
  assert.equal(parseDeviationCommand('帮我看看第三章写什么').type, 'none');
});
