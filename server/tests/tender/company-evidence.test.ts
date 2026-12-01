/**
 * 文件：company-evidence.test.ts
 * 职责：企业侧只保留对得上条款的一句，模板和测试稿不能当证据。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { focusKnowledgeQuote, knowledgeQuote } from '../../tender/company-evidence';
import { selectTargets } from '../../tender/deviation-review-step';
import { EMPTY_FORMAT_SPEC, EMPTY_SCORING_MATRIX, type TenderSpecJson } from '../../tender/types';

const STAR = '7. 带“★”条款为招标文件实质性要求，投标人应当全部响应，若有一项带“★”条款未响应或不满足，均视为非实质性响应招标文件，按无效投标处理。';
const SEAL = '投标文件未经投标人盖章和单位负责人签字的，且未能限期纠正的；';

test('a fill-in template is not evidence for a star clause', () => {
  const quote = '三、标准符合性响应与承诺（可复制模板）以下为模板文本，须按投标人实际情况修改、删减并加盖公章或签署后使用；方括号占位符须全部替换。3.1 法律依据声明【投标人名称】参加【项目名称】（项目编号：【项目编号】）';
  assert.equal(focusKnowledgeQuote(STAR, quote), '');
});

test('a test document cover is not evidence for a seal clause', () => {
  const quote = '医疗设备产品与技术方案（测试用模拟文件·V1.0-TEST）项目名称：示例市第一人民医院（测试用）医疗设备采购项目 项目编号：TEST-XM-DEMO-001 投标人：示例医疗器械有限公司（模拟）';
  assert.equal(focusKnowledgeQuote(SEAL, quote), '');
});

test('a sentence that names the same product capability is kept', () => {
  assert.equal(
    focusKnowledgeQuote('服务器须支持冗余电源', '封面随便写。具备冗余电源产品。另有说明。'),
    '具备冗余电源产品。',
  );
});

test('a two-character overlap does not keep unrelated evidence', () => {
  assert.equal(focusKnowledgeQuote('投标人须提供供货业绩合同', '本公司合同管理制度健全。'), '');
  assert.equal(knowledgeQuote('服务器须支持冗余电源', '本公司成立于一九九八年，注册地址如下。'), '');
  assert.match(focusKnowledgeQuote('投标人须提供供货业绩合同', '近三年供货业绩满足招标要求。'), /供货业绩/);
});

test('step 3 drops stored template and test quotes from the company side', () => {
  const spec: TenderSpecJson = {
    projectMeta: { projectName: '示例', tenderNo: null, bidDeadline: null, volumeHints: [] },
    disqualificationClauses: [],
    sections: [],
    disqualificationRules: [
      {
        ruleId: 'DQ-006',
        sectionId: 'sec',
        sectionTitle: '6.5.4 无效投标情形',
        sourceQuote: SEAL,
        summary: SEAL,
        severity: 'blocking',
        matchStatus: 'partial',
        ragflowRefs: [{
          datasetId: 'co',
          datasetName: '企业资质',
          chunkId: 'c',
          score: 0.42,
          quote: '医疗设备产品与技术方案（测试用模拟文件·V1.0-TEST）项目名称：示例市第一人民医院',
        }],
      },
    ],
    formatSpec: EMPTY_FORMAT_SPEC,
    scoringMatrix: EMPTY_SCORING_MATRIX,
    requirements: [{
      requirementId: 'REQ-005',
      sectionId: 'sec-4',
      sectionTitle: '采购需求',
      sourceQuote: '服务器须支持冗余电源。',
      summary: '服务器须支持冗余电源',
      category: 'technical',
      matchStatus: 'partial',
      ragflowRefs: [{ datasetId: 'co', datasetName: '企业资质', chunkId: 'c1', score: 0.4, quote: '具备冗余电源产品。' }],
    }],
  };
  const targets = selectTargets(spec);
  assert.equal(targets.find((item) => item.itemId === 'DQ-006')?.evidenceQuote, '');
  assert.equal(targets.find((item) => item.itemId === 'REQ-005')?.evidenceQuote, '具备冗余电源产品。');
});
