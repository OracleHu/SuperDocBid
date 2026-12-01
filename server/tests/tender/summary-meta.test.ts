import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFallbackSummary, extractDocumentMeta, metaNeedsReview } from '../../tender/summary';

test('cover tables and cutoff headings fill the basic tender metadata', () => {
  const markdown = `# 专用册
| 项目名称： | 数字机柜采购 |
| 项目编号： | 0701-264904190288 |

#### 1.1.1 项目名称：数字机柜采购

### 1.6 投标截止时间和开标时间、地点

#### 1.6.1 投标截止时间

2026年08月19日13时30分（如有变更，另行通知），逾期送达的投标文件将被拒绝接收。

投标文件应由商务部分、技术部分和价格部分组成。

项目名称：
项目编号：
`;
  const summary = buildFallbackSummary(markdown);
  assert.equal(summary.projectName, '数字机柜采购');
  assert.equal(summary.tenderNo, '0701-264904190288');
  assert.equal(summary.bidDeadline, '2026年08月19日13时30分');
  assert.deepEqual(summary.volumeHints, ['商务部分', '技术部分', '价格部分']);
  assert.equal(metaNeedsReview(summary), false);
});

test('negotiation files and broken dates stay within what the text actually says', () => {
  const negotiation = extractDocumentMeta([
    '**主控制器及背板研制（第二次）**',
    '**采购编号：ZY014-05-HW-GKJT-220962/CNSC-23HDLY000605**',
    '1.1 采购项目名称： 主控制器及背板研制（第二次）',
    '**递交应答文件截止时间（应答截止时间）北京时间： 2023年4月12日13:30。**',
  ].join('\n'));
  assert.equal(negotiation.projectName, '主控制器及背板研制（第二次）');
  assert.equal(negotiation.tenderNo, 'ZY014-05-HW-GKJT-220962/CNSC-23HDLY000605');
  assert.equal(negotiation.bidDeadline, '2023年4月12日13:30');

  const broken = extractDocumentMeta([
    '（一）项目名称：天津港保税区消防救援支队消防装备管理系统项目',
    '（二）项目编号：ZXGP-2022-H-113',
    '（一）投标截至时间：2022年月日上午09:00至09:30提交纸质投标文件并签到。',
    '（三）开标时间：2021年月日上午09:30。',
  ].join('\n'));
  assert.equal(broken.projectName, '天津港保税区消防救援支队消防装备管理系统项目');
  assert.equal(broken.tenderNo, 'ZXGP-2022-H-113');
  assert.equal(broken.bidDeadline, undefined);
  assert.equal(metaNeedsReview({ ...broken, disqualificationClauses: [], sections: [] }), true);
});
