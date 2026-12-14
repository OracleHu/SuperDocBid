import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { generateAssistDraft, searchKnowledgeBase } from '../../tender/assist';
import type { TenderEnv } from '../../tender/env';
import { estimateTokens, sliceTenderMarkdown } from '../../tender/step2-slice';
import {
  EMPTY_FORMAT_SPEC,
  EMPTY_SCORING_MATRIX,
  type TenderSpecJson,
} from '../../tender/types';
import {
  buildAiReviewExcerpt,
  extractTechTokens,
  parseChineseAmount,
  parseDocxStructure,
  parsePageReferences,
  validateResponseDocx,
  type ValidationProgressEvent,
} from '../../tender/validate-docx';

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

  const queriedIds: string[][] = [];
  const ragflow = {
    async listDatasets() {
      return [
        { id: 'ds1', name: '企业业绩库', domains: ['contracts' as const] },
        { id: 'ds-temp', name: 'TemporaryKB', domains: ['general' as const] },
      ];
    },
    async retrieve(_query: string, datasetIds: string[]) {
      queriedIds.push(datasetIds);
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
  assert.deepEqual(searched.datasets.map((d) => d.name), ['企业业绩库']);
  assert.deepEqual(queriedIds[0], ['ds1']);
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

test('parsePageReferences extracts single pages, ranges, reversed ranges and ignores dates/sections/scores', () => {
  assert.deepEqual(parsePageReferences('38').pages, [38]);
  assert.deepEqual(parsePageReferences('P38').pages, [38]);
  assert.deepEqual(parsePageReferences('第38页').pages, [38]);
  assert.deepEqual(parsePageReferences('P12-P15').pages, [12, 13, 14, 15]);
  assert.deepEqual(parsePageReferences('第10页、12~14页').pages, [10, 12, 13, 14]);
  assert.equal(parsePageReferences('42-38').invalidOrder, true);
  // 忽略日期、章节号与分值
  assert.deepEqual(parsePageReferences('详见3.2.1节（2026-03-01，15分）第25页').pages, [25]);
});

test('validateResponseDocx verifies scoring index table real page numbers and emits staged progress', async () => {
  const spec = sampleSpec();
  const docx = await makeDocx([
    { type: 'p', text: '智慧校园算力平台采购项目（招标编号：ZB-2026-0088）', heading: true },
    { type: 'p', text: '技术评分标准索引表', heading: true },
    {
      type: 'tbl',
      rows: [
        ['序号', '评分项', '响应摘要', '对应页码'],
        ['1', '系统架构与高可用方案', '详见第3章双活架构与故障切换演练方案', 'P2'],
        ['2', '高校算力项目业绩', '详见第4章合同及验收证明复印件', 'P4'],
        ['3', '售后服务响应保障', '详见第5章7×24小时驻场维保方案', 'P2'],
        ['4', '运维备品备件保障', '详见备品备件方案', 'P99'],
        ['5', '质量保证体系认证', '详见ISO9001证书扫描件', '8-5'],
      ],
    },
    { type: 'p', text: '第3章 系统架构与高可用方案：提供双活架构设计和故障切换演练方案。' },
    { type: 'p', text: '第4章 高校算力项目业绩：附 2024 年 2 份高校算力集群合同及验收证明扫描件。' },
    { type: 'p', text: '第5章 售后服务响应保障：7×24小时驻场维保承诺。' },
  ]);

  // 模拟 PDF 排版结果：第 1 页为封面（无页脚页码），第 2 页为评分索引表（页脚 1），正文分布在页脚 2..8（偏移 1 页）
  const pdfPages = [
    { pdfPage: 1, printedPage: null, text: '投标文件 智慧校园算力平台采购项目 封面' },
    {
      pdfPage: 2,
      printedPage: 1,
      text: '技术评分标准索引表 序号 评分项 响应摘要 对应页码 1 系统架构与高可用方案 P2 2 高校算力项目业绩 P4 3 售后服务响应保障 P2 4 运维备品备件保障 P99 5 质量保证体系认证 8-5',
    },
    {
      pdfPage: 3,
      printedPage: 2,
      text: '第3章 系统架构与高可用方案 提供双活架构设计与故障切换演练方案，满足全部业务连续性要求。',
    },
    {
      pdfPage: 4,
      printedPage: 3,
      text: '第4章 高校算力项目业绩 2024 年 2 份高校算力集群建设合同及验收证明复印件附后。',
    },
    {
      pdfPage: 5,
      printedPage: 4,
      text: '其他项目背景与建设目标介绍。',
    },
    {
      pdfPage: 6,
      printedPage: 5,
      text: '其他系统拓扑与机房环境说明。',
    },
    {
      pdfPage: 7,
      printedPage: 6,
      text: '第5章 售后服务响应保障 提供7×24小时驻场维保及备品备件保障方案。',
    },
  ];

  const events: ValidationProgressEvent[] = [];
  const report = await validateResponseDocx({
    docxBytes: docx,
    filename: '页码测试应答书.docx',
    spec,
    useAi: false,
    checkPages: true,
    pdfPagesOverride: pdfPages,
    onProgress: (ev) => events.push(ev),
  });

  // 进度回调必须触发且递增
  assert.ok(events.length >= 4);
  for (let i = 1; i < events.length; i += 1) {
    assert.ok((events[i]?.percent ?? 0) >= (events[i - 1]?.percent ?? 0));
  }

  // 页码核对汇总
  assert.ok(report.pageCheck);
  assert.equal(report.pageCheck.available, true);
  assert.equal(report.pageCheck.totalPdfPages, 7);
  assert.equal(report.pageCheck.pageOffset, 1);
  assert.equal(report.pageCheck.checkedRows, 5);
  assert.equal(report.pageCheck.matchedRows, 1);
  assert.equal(report.pageCheck.driftRows, 1);
  assert.equal(report.pageCheck.mismatchRows, 1);
  assert.equal(report.pageCheck.outOfRangeRows, 2);

  // 表格逐行明细
  const scoreTable = report.tableChecks.find((t) => t.id === 'TBL-002');
  assert.ok(scoreTable?.pageChecks);
  assert.equal(scoreTable.status, 'error');
  const row1 = scoreTable.pageChecks.find((r) => r.rowIndex === 1);
  const row2 = scoreTable.pageChecks.find((r) => r.rowIndex === 2);
  const row3 = scoreTable.pageChecks.find((r) => r.rowIndex === 3);
  const row4 = scoreTable.pageChecks.find((r) => r.rowIndex === 4);
  const row5 = scoreTable.pageChecks.find((r) => r.rowIndex === 5);

  assert.equal(row1?.status, 'pass');
  // Row 2 填 P4，对应 PDF 物理页 4（正文页脚第 3 页），精准识别封面偏移提醒
  assert.equal(row2?.status, 'warning');
  assert.deepEqual(row2?.actualPages, [3]);
  assert.ok(row2?.reason.includes('偏移'));
  // Row 3 填 P2，实际内容在正文第 6 页（相差 4 页），判定为页码不符错误
  assert.equal(row3?.status, 'error');
  assert.deepEqual(row3?.actualPages, [6]);
  assert.ok(row3?.reason.includes('页码不符'));
  // Row 4 超出总页数，Row 5 起止页倒置
  assert.equal(row4?.status, 'error');
  assert.ok(row4?.reason.includes('超出文档总页数'));
  assert.equal(row5?.status, 'error');
  assert.ok(row5?.reason.includes('倒置'));

  // 联动更新到评分点校验
  const sc2 = report.scoringChecks.find((s) => s.itemId === 'SCORE-002');
  assert.equal(sc2?.scoringTablePageOk, false);
  assert.equal(sc2?.status, 'warning');
});

test('parseDocxStructure handles gridSpan, vMerge, title banner rows and multi-row headers accurately', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:tbl>
      <w:tr>
        <w:tc><w:tcPr><w:gridSpan w:val="5"/></w:tcPr><w:p><w:r><w:t>附表二：技术规格偏离表</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>大类</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>招标要求</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:gridSpan w:val="3"/></w:tcPr><w:p><w:r><w:t>投标人响应</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>响应内容</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>偏离情况</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>证明材料页码</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>网络交换机</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>端口速率 ≥10Gbps，防护等级 IP65</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>型号 S5735-L48T4S，支持10Gbps与IP65</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>无偏离</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>P3</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>符合 GB/T 22239 等保三级要求</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>通过 GB/T 22239 测评</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>无偏离</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;
  const zip = new JSZip();
  zip.file('word/document.xml', xml);
  const docxBytes = await zip.generateAsync({ type: 'nodebuffer' });

  const parsed = await parseDocxStructure(docxBytes);
  assert.equal(parsed.tables.length, 1);
  const tbl = parsed.tables[0]!;
  assert.equal(tbl.titleHint, '附表二：技术规格偏离表');
  assert.deepEqual(tbl.headers, ['大类', '招标要求', '投标人响应-响应内容', '投标人响应-偏离情况', '投标人响应-证明材料页码']);
  assert.equal(tbl.rows.length, 2);
  // 纵向合并单元格自动继承，且不计为空单元格
  assert.equal(tbl.rows[1]?.[0], '网络交换机');
  assert.equal(tbl.rows[1]?.[4], 'P3');
  assert.equal(tbl.emptyCellCount, 0);
});

test('validateResponseDocx verifies deviation table page numbers with tech tokens, N/A skipping and ±1-2 page drift alerts', async () => {
  const tokens = extractTechTokens('需符合 GB/T 22239 与 ISO 9001，设备型号 S5735-L48T4S，速率 ≥10Gbps，防护 IP65，可用性 99.99%');
  assert.ok(tokens.includes('gb/t22239'));
  assert.ok(tokens.includes('iso9001'));
  assert.ok(tokens.includes('s5735-l48t4s'));
  assert.ok(tokens.includes('10gbps'));
  assert.ok(tokens.includes('ip65'));
  assert.ok(tokens.includes('99.99%'));

  const spec = sampleSpec();
  const docx = await makeDocx([
    { type: 'p', text: '技术规格偏离表', heading: true },
    {
      type: 'tbl',
      rows: [
        ['序号', '招标要求', '投标响应', '偏离情况', '证明材料页码'],
        ['1', '防护等级 ≥IP65，端口 ≥10Gbps', '型号 S5735-L48T4S，满足 IP65 与 10Gbps', '无偏离', 'P3'],
        ['2', '满足 GB/T 22239 等保要求', '提供 GB/T 22239 测评报告', '无偏离', 'P5'],
        ['3', '可用性 ≥99.99%', '承诺 99.99% 高可用架构', '无偏离', 'P2'],
        ['4', '交货时附带中文操作手册', '完全响应，随货附带中文手册', '无偏离', '不涉及'],
        ['5', '提供原厂质保承诺函', '完全响应', '无偏离', ''],
      ],
    },
  ]);

  const pdfPages = [
    {
      pdfPage: 1,
      printedPage: 1,
      text: '技术规格偏离表 序号 招标要求 投标响应 偏离情况 证明材料页码 1 IP65 10Gbps S5735-L48T4S P3 2 GB/T 22239 P5 3 99.99% P2 4 不涉及',
    },
    { pdfPage: 2, printedPage: 2, text: '商务资质与企业简介目录页。' },
    { pdfPage: 3, printedPage: 3, text: '核心交换机 S5735-L48T4S 产品彩页：整机支持 10Gbps 上行光口，外壳防护等级达到 IP65。' },
    { pdfPage: 4, printedPage: 4, text: '安全合规证明：本平台已通过国家标准 GB/T 22239 三级等保测评，附报告摘要。' },
    { pdfPage: 5, printedPage: 5, text: '项目实施进度计划表。' },
    { pdfPage: 6, printedPage: 6, text: '系统高可用测试说明：集群实测可用性达到 99.99%，满足金融级容灾标准。' },
  ];

  const report = await validateResponseDocx({
    docxBytes: docx,
    filename: '偏离表页码测试.docx',
    spec,
    useAi: false,
    checkPages: true,
    pdfPagesOverride: pdfPages,
  });

  const devTable = report.tableChecks.find((t) => t.id === 'TBL-001');
  assert.ok(devTable?.pageChecks);
  // Row 4（不涉及）和 Row 5（无证明材料关键词的空白页码）被智能跳过，共核对 3 行
  assert.equal(devTable.pageChecks.length, 3);
  assert.equal(report.pageCheck?.checkedRows, 3);
  assert.equal(report.pageCheck?.matchedRows, 1);
  assert.equal(report.pageCheck?.driftRows, 1);
  assert.equal(report.pageCheck?.mismatchRows, 1);

  const r1 = devTable.pageChecks.find((r) => r.rowIndex === 1);
  const r2 = devTable.pageChecks.find((r) => r.rowIndex === 2);
  const r3 = devTable.pageChecks.find((r) => r.rowIndex === 3);

  // Row 1：精确命中第 3 页（IP65 + 10Gbps + S5735-L48T4S）
  assert.equal(r1?.status, 'pass');
  // Row 2：表填 P5，实际在 P4（相差 1 页）→ 判定为疑似排版差异偏移（warning）
  assert.equal(r2?.status, 'warning');
  assert.deepEqual(r2?.actualPages, [4]);
  assert.ok(r2?.reason.includes('疑似排版差异偏移 1 页'));
  // Row 3：表填 P2，实际在 P6（相差 4 页）→ 判定为真正页码不符（error）
  assert.equal(r3?.status, 'error');
  assert.deepEqual(r3?.actualPages, [6]);
  assert.ok(r3?.reason.includes('页码不符'));
});

test('context-window guards: sliceTenderMarkdown splits giant tables with headers, assist clips huge inputs, AI review excerpt covers back of long docs', async () => {
  // 1. 超大无空行 Markdown 表格按单换行切分，每块不超过 maxTokens 且续块保留表头
  const tableRows = [
    '| 序号 | 设备名称 | 核心技术参数要求 |',
    '| --- | --- | --- |',
    ...Array.from({ length: 120 }, (_, i) => `| ${i + 1} | 智能算力节点-${i + 1} | 支持双路冗余电源与 10Gbps 光口，符合 GB/T 22239 三级等保标准要求。 |`),
  ];
  const hugeMd = `# 第三章 技术参数要求\n\n${tableRows.join('\n')}`;
  const chunks = sliceTenderMarkdown(hugeMd, [], 600);
  const tableChunks = chunks.filter((chunk) => chunk.text.includes('智能算力节点'));
  assert.ok(tableChunks.length >= 3, `expected >= 3 table chunks, got ${tableChunks.length}`);
  for (const chunk of tableChunks) {
    assert.ok(estimateTokens(chunk.text) <= 650, `chunk exceeded budget: ${estimateTokens(chunk.text)}`);
    assert.ok(chunk.text.includes('| 序号 | 设备名称 | 核心技术参数要求 |'), 'continuation chunk should keep table header');
  }

  // 无任何换行符的超长单行 HTML 表格也能安全硬切
  const singleLineHtml = `<table>${Array.from({ length: 100 }, (_, i) => `<tr><td>参数项${i + 1}</td><td>必须满足全冗余架构和高可用指标要求。</td></tr>`).join('')}</table>`;
  const htmlChunks = sliceTenderMarkdown(`# 第四章 附件参数\n\n${singleLineHtml}`, [], 500);
  assert.ok(htmlChunks.length >= 3);
  for (const chunk of htmlChunks) {
    assert.ok(estimateTokens(chunk.text) <= 550, `html chunk exceeded budget: ${estimateTokens(chunk.text)}`);
  }

  // 2. AI 局部起草对超长选中文本与多条超长引用进行预算裁剪，不溢出上下文
  const env = {
    summaryModel: { provider: 'deepseek', baseURL: 'http://mock', apiKey: 'k', model: 'm' },
    ragflow: { baseUrl: 'http://ragflow.local', apiKey: 'test-key', cacheTtlMs: 0, timeoutMs: 2_000, topK: 5, minScore: 0.45 },
  } as TenderEnv;
  const ragflow = {
    async listDatasets() {
      return [{ id: 'ds1', name: '技术方案库', domains: ['company' as const] }];
    },
    async retrieve() {
      return Array.from({ length: 5 }, (_, i) => ({
        datasetId: 'ds1',
        datasetName: '技术方案库',
        chunkId: `c${i}`,
        score: 0.9,
        quote: `参考方案${i + 1}：${'详尽技术参数与实施细节说明。'.repeat(250)}`,
      }));
    },
  };
  let capturedPrompt = '';
  const assistOut = await generateAssistDraft(
    {
      instruction: '请润色以下选中段落',
      selectedText: '这是非常长的误全选整篇应答书正文内容。'.repeat(1_000),
      useKnowledge: true,
    },
    {
      env,
      ragflow,
      complete: async (prompt) => {
        capturedPrompt = prompt;
        return '润色后的精简正文。';
      },
    },
  );
  assert.ok(capturedPrompt.length < 11_000, `prompt too long: ${capturedPrompt.length}`);
  assert.ok(assistOut.notice?.includes('自动截取'));

  // 3. 校验 AI 语义复核：超长文档后半段（超过 20000 字之后）的评分响应仍能精准抽入摘录且总长受控
  const fillerParagraphs = Array.from({ length: 200 }, (_, i) => ({
    index: i,
    text: `第 ${i + 1} 段常规项目背景与通用商务说明内容，用于模拟超长标书前半部分。`.repeat(3),
    isHeading: false,
  }));
  const backTargetPara = {
    index: 200,
    text: '第 18 章 信息安全等保与灾备演练：本系统已通过 GB/T 22239 三级等保测评，每季度开展双活切换演练。',
    isHeading: false,
  };
  const excerpt = buildAiReviewExcerpt(
    {
      paragraphs: [...fillerParagraphs, backTargetPara],
      tables: [],
      headerFooterTexts: [],
      fullText: [...fillerParagraphs, backTargetPara].map((p) => p.text).join('\n'),
    },
    [
      {
        itemId: 'S-BACK',
        item: '等保测评与灾备演练方案',
        dimension: 'technical',
        maxScore: 10,
        criteria: '须提供 GB/T 22239 三级等保与双活切换演练说明',
        status: 'error',
        inScoringTable: false,
        scoringTablePageOk: false,
        detail: '疑似遗漏',
      },
    ],
    4_000,
  );
  assert.ok(excerpt.length <= 4_000);
  assert.ok(excerpt.includes('GB/T 22239 三级等保测评'));
});
