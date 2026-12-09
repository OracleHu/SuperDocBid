import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { generateAssistDraft, searchKnowledgeBase } from '../../tender/assist';
import type { TenderEnv } from '../../tender/env';
import {
  EMPTY_FORMAT_SPEC,
  EMPTY_SCORING_MATRIX,
  type TenderSpecJson,
} from '../../tender/types';
import { parseChineseAmount, parseDocxStructure, validateResponseDocx } from '../../tender/validate-docx';

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function makeDocx(blocks: Array<{ type: 'p'; text: string; heading?: boolean } | { type: 'tbl'; rows: string[][] }>): Promise<Buffer> {
  const body = blocks.map((block) => {
    if (block.type === 'p') {
      const pPr = block.heading ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : '';
      return `<w:p>${pPr}<w:r><w:t>${xmlEscape(block.text)}</w:t></w:r></w:p>`;
    }
    const rows = block.rows
      .map((row) => `<w:tr>${row.map((cell) => `<w:tc><w:p><w:r><w:t>${xmlEscape(cell)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`)
      .join('');
    return `<w:tbl>${rows}</w:tbl>`;
  }).join('');

  const zip = new JSZip();
  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

function sampleSpec(): TenderSpecJson {
  return {
    projectMeta: {
      projectName: '智慧校园算力平台采购项目',
      tenderNo: 'ZB-2026-0088',
      bidDeadline: '2026-12-30',
      volumeHints: ['技术标'],
    },
    disqualificationClauses: [],
    sections: [],
    disqualificationRules: [
      {
        ruleId: 'RULE-001',
        summary: '投标人须提供有效营业执照并支持双路冗余电源',
        severity: 'blocking',
        sectionId: 'S1',
        sectionTitle: '资格要求',
        sourceQuote: '须提供有效营业执照并支持双路冗余电源',
        matchStatus: 'unverified',
        ragflowRefs: [],
      },
    ],
    scoringMatrix: {
      items: [
        {
          itemId: 'SCORE-001',
          item: '售后服务响应方案',
          dimension: 'technical',
          maxScore: 8,
          criteria: '提供7x24小时热线及2小时现场响应承诺',
          sectionId: 'S2',
          sectionTitle: '评标办法',
          sourceQuote: '售后服务响应方案8分',
          matchStatus: 'unverified',
          ragflowRefs: [],
        },
        {
          itemId: 'SCORE-002',
          item: '类似高校算力项目业绩',
          dimension: 'commercial',
          maxScore: 12,
          criteria: '近三年承担过高校算力集群建设项目并提供合同复印件',
          sectionId: 'S2',
          sectionTitle: '评标办法',
          sourceQuote: '类似高校算力项目业绩12分',
          matchStatus: 'unverified',
          ragflowRefs: [],
        },
      ],
    },
    formatSpec: {
      ...EMPTY_FORMAT_SPEC,
      requiredTables: [
        {
          tableId: 'TBL-001',
          tableTitle: '技术偏离表',
          tableType: 'deviation_tech',
          sourceEvidence: '按技术偏离表格式填写',
          isMandatory: true,
          targetScopeHint: '技术标',
          columns: ['序号', '招标要求', '投标响应', '偏离情况'],
          rowSourceStrategy: 'from_deviation_matrix',
        },
        {
          tableId: 'TBL-002',
          tableTitle: '评分索引表',
          tableType: 'scoring_index',
          sourceEvidence: '填写评分索引表',
          isMandatory: true,
          targetScopeHint: '技术标',
          columns: ['评分项', '响应摘要', '页码'],
          rowSourceStrategy: 'from_scoring_matrix',
        },
        {
          tableId: 'TBL-003',
          tableTitle: '项目人员一览表',
          tableType: 'personnel_list',
          sourceEvidence: '应附项目人员一览表',
          isMandatory: true,
          targetScopeHint: '商务标',
          columns: ['姓名', '岗位', '证书编号'],
          rowSourceStrategy: 'from_ragflow_retrieval',
        },
      ],
    },
    requirements: [
      {
        requirementId: 'REQ-001',
        summary: '交付周期不超过30个自然日',
        category: 'commercial',
        sectionId: 'S3',
        sectionTitle: '商务需求',
        sourceQuote: '交付周期不超过30个自然日',
        matchStatus: 'unverified',
        ragflowRefs: [],
      },
    ],
  };
}

test('parseDocxStructure extracts paragraphs, headings, tables and placeholders', async () => {
  const docx = await makeDocx([
    { type: 'p', text: '第一章 技术响应', heading: true },
    { type: 'p', text: '本项目为智慧校园算力平台采购项目（招标编号：ZB-2026-0088）。' },
    { type: 'p', text: '技术偏离表' },
    {
      type: 'tbl',
      rows: [
        ['序号', '招标要求', '投标响应', '偏离情况'],
        ['1', '双路冗余电源', '完全满足，支持双路冗余电源', '无偏离'],
      ],
    },
  ]);
  const parsed = await parseDocxStructure(docx);
  assert.equal(parsed.paragraphs.length, 3);
  assert.equal(parsed.paragraphs[0]?.isHeading, true);
  assert.equal(parsed.tables.length, 1);
  assert.equal(parsed.tables[0]?.titleHint, '技术偏离表');
  assert.deepEqual(parsed.tables[0]?.headers, ['序号', '招标要求', '投标响应', '偏离情况']);
  assert.equal(parsed.tables[0]?.rows.length, 1);
});

test('validateResponseDocx catches placeholders, tenderNo conflicts, missing scoring items and table gaps', async () => {
  const docx = await makeDocx([
    { type: 'p', text: '智慧校园算力平台采购项目投标文件', heading: true },
    { type: 'p', text: '招标编号：OLD-2024-9999，投标人：XX公司，联系人：[待人工补充：姓名]' },
    { type: 'p', text: '我方提供有效营业执照，设备支持双路冗余电源，承诺交付周期不超过30个自然日。' },
    { type: 'p', text: '售后服务响应方案', heading: true },
    { type: 'p', text: '我方提供7x24小时热线及2小时现场响应承诺。' },
    { type: 'p', text: '技术偏离表' },
    {
      type: 'tbl',
      rows: [
        ['序号', '招标要求', '投标响应', '偏离情况'],
        ['1', '双路冗余电源', '', '无偏离'],
      ],
    },
    { type: 'p', text: '评分索引表' },
    {
      type: 'tbl',
      rows: [
        ['评分项', '响应摘要', '页码'],
        ['售后服务响应方案', '详见售后章节', '{{PAGE_REF:sec1}}'],
      ],
    },
  ]);

  const report = await validateResponseDocx({
    docxBytes: docx,
    filename: '应答书模板.docx',
    spec: sampleSpec(),
    useAi: false,
  });

  // 文字校验：抓出占位符 + 招标编号冲突
  assert.ok(report.textChecks.some((item) => item.kind === 'placeholder' && item.status === 'error'));
  assert.ok(report.textChecks.some((item) => item.id === 'TEXT-META-NO-CONFLICT' && item.status === 'error'));

  // 评分点校验：全部评分项都检查（包括 8 分的 SCORE-001）
  assert.equal(report.scoringChecks.length, 2);
  const s1 = report.scoringChecks.find((item) => item.itemId === 'SCORE-001');
  const s2 = report.scoringChecks.find((item) => item.itemId === 'SCORE-002');
  assert.equal(s1?.inScoringTable, true);
  assert.equal(s1?.scoringTablePageOk, false);
  assert.equal(s1?.status, 'warning');
  assert.equal(s2?.status, 'error');

  // 表格项校验：技术偏离表响应列为空报错；评分索引表有占位符报错；项目人员一览表缺失报错
  const t1 = report.tableChecks.find((item) => item.id === 'TBL-001');
  const t2 = report.tableChecks.find((item) => item.id === 'TBL-002');
  const t3 = report.tableChecks.find((item) => item.id === 'TBL-003');
  assert.equal(t1?.found, true);
  assert.equal(t1?.status, 'error');
  assert.equal(t2?.found, true);
  assert.equal(t2?.status, 'error');
  assert.equal(t3?.found, false);
  assert.equal(t3?.status, 'error');
  assert.equal(report.summary.passed, false);
});

test('searchKnowledgeBase and generateAssistDraft return references and usable suggestions', async () => {
  const env = {
    summaryModel: { provider: 'none', baseURL: '', apiKey: '', model: '' },
    ragflow: { baseUrl: 'http://ragflow.local', apiKey: 'test-key', cacheTtlMs: 0, timeoutMs: 2_000, topK: 5, minScore: 0.45 },
  } as TenderEnv;

  const ragflow = {
    async listDatasets() {
      return [{ id: 'ds1', name: '企业业绩库', domains: ['contracts' as const] }];
    },
    async retrieve() {
      return [
        {
          datasetId: 'ds1',
          datasetName: '',
          chunkId: 'ck1',
          score: 0.86,
          quote: '2025年承担某高校千卡算力集群建设项目，按期通过验收。',
        },
      ];
    },
  };

  const searched = await searchKnowledgeBase({ query: '高校算力业绩' }, { env, ragflow });
  assert.equal(searched.configured, true);
  assert.equal(searched.hits.length, 1);
  assert.equal(searched.hits[0]?.datasetName, '企业业绩库');

  const drafted = await generateAssistDraft(
    {
      instruction: '起草一段业绩响应说明',
      clauseText: '近三年高校算力项目业绩',
      useKnowledge: true,
    },
    { env, ragflow },
  );
  assert.equal(drafted.usedModel, false);
  assert.equal(drafted.references.length, 1);
  assert.ok(drafted.suggestion.includes('千卡算力集群'));
});

test('validateResponseDocx skips items unchecked by user (enabled: false)', async () => {
  const spec = sampleSpec();
  spec.disqualificationRules[0]!.enabled = false;
  spec.scoringMatrix.items[1]!.enabled = false;
  spec.requirements[0]!.enabled = false;
  spec.formatSpec.requiredTables![2]!.enabled = false;

  const docx = await makeDocx([
    { type: 'p', text: '智慧校园算力平台采购项目（招标编号：ZB-2026-0088）' },
    { type: 'p', text: '售后服务响应方案：我方提供7x24小时热线及2小时现场响应承诺。' },
    { type: 'p', text: '技术偏离表' },
    {
      type: 'tbl',
      rows: [
        ['序号', '招标要求', '投标响应', '偏离情况'],
        ['1', '通用要求', '完全响应', '无偏离'],
      ],
    },
    { type: 'p', text: '评分索引表' },
    {
      type: 'tbl',
      rows: [
        ['评分项', '响应摘要', '页码'],
        ['售后服务响应方案', '详见第2章', '12'],
      ],
    },
  ]);

  const report = await validateResponseDocx({
    docxBytes: docx,
    filename: '应答书.docx',
    spec,
    useAi: false,
  });

  assert.equal(report.textChecks.some((item) => item.id === 'RULE-001'), false);
  assert.equal(report.textChecks.some((item) => item.id === 'REQ-001'), false);
  assert.equal(report.scoringChecks.length, 1);
  assert.equal(report.scoringChecks[0]?.itemId, 'SCORE-001');
  assert.equal(report.tableChecks.some((item) => item.id === 'TBL-003'), false);
  assert.equal(report.summary.passed, true);
});

test('parseChineseAmount parses RMB uppercase amounts accurately', () => {
  assert.equal(parseChineseAmount('壹拾贰万捌仟元整'), 128000);
  assert.equal(parseChineseAmount('叁佰伍拾万元整'), 3500000);
  assert.equal(parseChineseAmount('壹万零伍拾元伍角叁分'), 10050.53);
  assert.equal(parseChineseAmount('无效文字'), null);
});

test('validateResponseDocx detects consistency conflicts, evidence gaps, mandatory negative conflicts and blank deviation status columns', async () => {
  const spec = sampleSpec();
  spec.requirements.push({
    requirementId: 'REQ-MUST',
    summary: '系统必须支持国产操作系统信创适配',
    category: 'technical',
    sectionId: 'S3',
    sectionTitle: '技术需求',
    sourceQuote: '系统必须支持国产操作系统信创适配',
    matchStatus: 'unverified',
    ragflowRefs: [],
  });

  const docx = await makeDocx([
    { type: 'p', text: '智慧校园算力平台采购项目（招标编号：ZB-2026-0088）' },
    { type: 'p', text: '投标人：星河科技有限公司。工期：30日历天。质保期：3年。' },
    { type: 'p', text: '投标总价小写：¥128,000.00元，大写：壹拾叁万元整。' },
    { type: 'p', text: '分项汇总说明：投标单位：星辰信息技术有限公司，交货期：45日历天，免费质保：1年，投标总价：135,000.00元。' },
    { type: 'p', text: '关于国产操作系统信创适配，本方案暂不支持（负偏离）。' },
    { type: 'p', text: '高校算力项目业绩：我司具备丰富的高校算力集群建设经验。' },
    { type: 'p', text: '技术偏离表' },
    {
      type: 'tbl',
      rows: [
        ['序号', '招标要求', '投标响应', '偏离情况'],
        ['1', '双路冗余电源', '完全满足，支持双路冗余电源', ''],
      ],
    },
  ]);

  const report = await validateResponseDocx({
    docxBytes: docx,
    filename: '冲突测试.docx',
    spec,
    useAi: false,
  });

  // 关键信息一致性冲突
  assert.ok(report.textChecks.some((item) => item.id === 'TEXT-CONSISTENCY-BIDDER' && item.status === 'error'));
  assert.ok(report.textChecks.some((item) => item.id === 'TEXT-CONSISTENCY-DURATION' && item.status === 'error'));
  assert.ok(report.textChecks.some((item) => item.id === 'TEXT-CONSISTENCY-WARRANTY' && item.status === 'error'));
  assert.ok(report.textChecks.some((item) => item.id.startsWith('TEXT-CONSISTENCY-AMOUNT-') && item.status === 'error'));
  assert.ok(report.textChecks.some((item) => item.id === 'TEXT-CONSISTENCY-TOTAL-PRICE' && item.status === 'error'));

  // 实质性要求负偏离冲突
  const reqMust = report.textChecks.find((item) => item.id === 'REQ-MUST');
  assert.equal(reqMust?.status, 'error');

  // 评分点缺少支撑材料声明提醒
  const score2 = report.scoringChecks.find((item) => item.itemId === 'SCORE-002');
  assert.equal(score2?.status, 'warning');
  assert.ok(score2?.detail.includes('支撑/证明材料'));

  // 技术偏离表：投标响应已填，但「偏离情况」列漏填仍能准确报错
  const techDevTable = report.tableChecks.find((item) => item.id === 'TBL-001');
  assert.equal(techDevTable?.status, 'error');
  assert.ok(techDevTable?.detail.includes('偏离情况'));
});

test('validateResponseDocx treats equivalent warranty periods (1年 vs 12个月) as consistent', async () => {
  const docx = await makeDocx([
    { type: 'p', text: '投标人：星河科技有限公司。工期：30天。质保期：1年。投标总价：¥128,000.00，大写：壹拾贰万捌仟元整。' },
    { type: 'p', text: '售后服务承诺：投标单位：星河科技有限公司，免费质保：12个月，交付周期：30自然日。' },
  ]);

  const report = await validateResponseDocx({
    docxBytes: docx,
    filename: '一致测试.docx',
    spec: {
      ...sampleSpec(),
      disqualificationRules: [],
      scoringMatrix: EMPTY_SCORING_MATRIX,
      requirements: [],
      formatSpec: EMPTY_FORMAT_SPEC,
    },
    useAi: false,
  });

  const consistency = report.textChecks.filter((item) => item.kind === 'consistency');
  assert.equal(consistency.length, 1);
  assert.equal(consistency[0]?.status, 'pass');
});
