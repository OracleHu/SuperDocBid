import assert from 'node:assert/strict';
import test from 'node:test';
import { extractChunkHeuristic } from '../../tender/extract-requirements-step';
import {
  acceptModelTables,
  extractRequiredTablesFromChunk,
  groundRagflowTable,
  mountRequiredTables,
  renderDeviationTable,
  renderScoringTable,
  stripMarkdownTables,
} from '../../tender/required-tables';
import { EMPTY_FORMAT_SPEC, EMPTY_SCORING_MATRIX, type OutlineNode, type TenderSpecJson } from '../../tender/types';
import type { TenderChunk } from '../../tender/step2-slice';

test('只提取点名要填的表，不把评分办法和普通条款当成表', () => {
  const form = extractRequiredTablesFromChunk({
    sectionId: 'sec-form',
    sectionTitle: '投标文件格式',
    text: `附件4 技术规格偏离表
投标人应按下列格式填写。
| 序号 | 招标文件条目号 | 招标规格要求 | 投标响应情况 | 偏离状态 | 偏离说明 |
| --- | --- | --- | --- | --- | --- |
`,
  });
  assert.equal(form.length, 1);
  assert.equal(form[0]?.tableTitle, '技术规格偏离表');
  assert.equal(form[0]?.rowSourceStrategy, 'from_deviation_matrix');
  assert.deepEqual(form[0]?.columns.slice(0, 3), ['序号', '招标文件条目号', '招标规格要求']);

  const scoreSheet = extractRequiredTablesFromChunk({
    sectionId: 'sec-score',
    sectionTitle: '商务评分标准',
    text: `| 评分项目 | 分值 | 类别 | 评分标准 |
| --- | --- | --- | --- |
| 同类业绩 | 6分 | 客观分 | 每提供一份类似业绩得1分 |`,
  });
  assert.deepEqual(scoreSheet, []);

  const prose = extractRequiredTablesFromChunk({
    sectionId: 'sec-tech',
    sectionTitle: '技术要求',
    text: '须支持冗余电源，连续供电不少于30分钟。',
  });
  assert.deepEqual(prose, []);
});

test('模型报出的表必须能在原文里对上，评分表头不会被收进来', () => {
  const chunk = {
    sectionId: 'sec',
    sectionTitle: '投标文件格式',
    text: '附件7 近三年类似项目业绩一览表。投标人应按下列格式填写。',
  };
  const accepted = acceptModelTables(chunk, [
    {
      tableTitle: '近三年类似项目业绩一览表',
      sourceEvidence: '近三年类似项目业绩一览表。投标人应按下列格式填写。',
      columns: ['序号', '项目名称', '合同金额（万元）'],
      rowSourceStrategy: 'from_deviation_matrix',
    },
    {
      tableTitle: '电源要求',
      sourceEvidence: '须支持冗余电源',
      columns: ['参数', '响应'],
    },
  ]);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0]?.rowSourceStrategy, 'from_ragflow_retrieval');
  assert.equal(accepted[0]?.tableType, 'qualification_list');
});

test('启发式提取不会把评标表写成必填表', () => {
  const chunk: TenderChunk = {
    sectionId: 'sec-score',
    sectionTitle: '商务评分标准',
    breadcrumb: '评分',
    dimensions: ['scoring'],
    text: `| 评分项目 | 分值 | 类别 | 评分标准 |
| --- | --- | --- | --- |
| 同类业绩 | 6分 | 客观分 | 每提供一份类似业绩得1分 |`,
  };
  assert.equal((extractChunkHeuristic(chunk).format.requiredTables ?? []).length, 0);
});

test('技术偏离表挂到技术方案，确认前需要人工看列', () => {
  const outline: OutlineNode[] = [
    {
      nodeId: 'VOL1',
      volumeName: '第一册 商务文件',
      sectionNumber: '1',
      title: '商务文件',
      sourceType: 'tender_mandated',
      writingGuidance: '',
      mappedRequirementIds: [],
      mappedScoringIds: [],
      mappedDeviationIds: [],
      attachmentRefs: [],
      requiredTables: [],
      children: [
        {
          nodeId: 'CH1',
          sectionNumber: '1.1',
          title: '营业执照',
          sourceType: 'tender_mandated',
          writingGuidance: '',
          mappedRequirementIds: [],
          mappedScoringIds: [],
          mappedDeviationIds: [],
          attachmentRefs: [],
          requiredTables: [],
          children: [],
        },
      ],
    },
    {
      nodeId: 'VOL2',
      volumeName: '第二册 技术方案',
      sectionNumber: '2',
      title: '技术方案',
      sourceType: 'scoring_driven',
      writingGuidance: '',
      mappedRequirementIds: [],
      mappedScoringIds: [],
      mappedDeviationIds: [],
      attachmentRefs: [],
      requiredTables: [],
      children: [
        {
          nodeId: 'CH2',
          sectionNumber: '2.1',
          title: '总体架构',
          sourceType: 'scoring_driven',
          writingGuidance: '',
          mappedRequirementIds: [],
          mappedScoringIds: ['SC-1'],
          mappedDeviationIds: [],
          attachmentRefs: [],
          requiredTables: [],
          children: [],
        },
      ],
    },
  ];
  const mounted = mountRequiredTables(outline, [
    {
      tableId: 'TBL-001',
      tableTitle: '技术规格偏离表',
      tableType: 'deviation_tech',
      sourceEvidence: '附件4',
      isMandatory: true,
      targetScopeHint: '技术响应分卷',
      columns: ['序号', '招标规格要求', '投标响应情况'],
      rowSourceStrategy: 'from_deviation_matrix',
    },
  ]);
  assert.deepEqual(mounted[0]?.children[0]?.requiredTables, []);
  assert.equal(mounted[1]?.children[0]?.requiredTables?.[0]?.tableId, 'TBL-001');
  assert.equal(mounted[1]?.children[0]?.requiredTables?.[0]?.confirmed, false);
});

test('偏离表按已确认口径直出，评分索引写入页码占位符', () => {
  const spec: TenderSpecJson = {
    projectMeta: { projectName: null, tenderNo: null, bidDeadline: null, volumeHints: [] },
    disqualificationClauses: [],
    sections: [],
    disqualificationRules: [],
    formatSpec: EMPTY_FORMAT_SPEC,
    scoringMatrix: {
      items: [
        {
          itemId: 'SC-1',
          item: '架构设计',
          dimension: 'technical',
          maxScore: 15,
          criteria: '说明高可用',
          matchStatus: 'matched',
          sectionId: 'sec',
          sectionTitle: '评分',
          sourceQuote: '架构',
          ragflowRefs: [],
        },
      ],
    },
    requirements: [],
    deviationMatrix: {
      items: [
        {
          itemId: 'DEV-1',
          source: 'requirement',
          clauseRef: '3.1',
          requirementSummary: '双机热备',
          companyCapabilitySummary: '',
          matchStatus: 'deviation',
          complianceStatus: 'negative_deviation',
          deviationType: 'negative',
          riskLevel: 'high',
          suggestedResponse: '待确认',
          evidenceQuote: '',
          confirmStatus: 'confirmed',
          finalResponseStrategy: '本项为负偏离，按单机供货并说明差异。',
        },
        {
          itemId: 'DEV-2',
          source: 'requirement',
          clauseRef: '3.2',
          requirementSummary: '未确认条款',
          companyCapabilitySummary: '',
          matchStatus: 'unverified',
          complianceStatus: 'pending_decision',
          deviationType: 'clarification',
          riskLevel: 'medium',
          suggestedResponse: '不要写入表格',
          evidenceQuote: '',
          confirmStatus: 'unconfirmed',
        },
      ],
      summary: { total: 2, negativeCount: 1, pendingCount: 1, pendingIds: ['DEV-2'] },
    },
    bidOutline: [
      {
        nodeId: 'CH2',
        sectionNumber: '2.1',
        title: '系统总体架构设计',
        sourceType: 'scoring_driven',
        writingGuidance: '',
        mappedRequirementIds: [],
        mappedScoringIds: ['SC-1'],
        mappedDeviationIds: [],
        attachmentRefs: [],
        requiredTables: [],
        children: [],
      },
    ],
  };
  const deviation = renderDeviationTable(
    {
      tableId: 'TBL-001',
      tableTitle: '技术规格偏离表',
      tableType: 'deviation_tech',
      sourceEvidence: '附件4',
      isMandatory: true,
      targetScopeHint: '技术',
      columns: ['序号', '招标规格要求', '投标响应情况', '偏离状态'],
      rowSourceStrategy: 'from_deviation_matrix',
    },
    spec,
  );
  assert.match(deviation, /本项为负偏离，按单机供货并说明差异。/);
  assert.match(deviation, /负偏离/);
  assert.doesNotMatch(deviation, /不要写入表格/);

  const scoring = renderScoringTable(
    {
      tableId: 'TBL-002',
      tableTitle: '评分标准响应索引表',
      tableType: 'scoring_index',
      sourceEvidence: '第三章',
      isMandatory: true,
      targetScopeHint: '评分',
      columns: ['评分项', '分值', '对应章节及页码'],
      rowSourceStrategy: 'from_scoring_matrix',
    },
    spec,
    'tnd_sec',
  );
  assert.match(scoring.markdown, /详见 系统总体架构设计（第 \{\{PAGE_REF:tnd_sec:CH2\}\} 页）/);
  assert.deepEqual(scoring.placeholders, ['{{PAGE_REF:tnd_sec:CH2}}']);
  assert.equal(spec.scoringMatrix, spec.scoringMatrix);
  assert.equal(EMPTY_SCORING_MATRIX.items.length, 0);
});

test('检索填表只保留上下文里有的单元格', () => {
  const grounded = groundRagflowTable(
    {
      tableId: 'TBL-003',
      tableTitle: '近三年类似项目业绩一览表',
      tableType: 'qualification_list',
      sourceEvidence: '附件7',
      isMandatory: true,
      targetScopeHint: '商务',
      columns: ['项目名称', '合同金额（万元）'],
      rowSourceStrategy: 'from_ragflow_retrieval',
    },
    `| 项目名称 | 合同金额（万元） |
| --- | --- |
| 城市轨道 | 999 |`,
    '项目名称：城市轨道。采购人：地铁公司。',
  );
  assert.match(grounded.markdown, /城市轨道/);
  assert.match(grounded.markdown, /\{\{MISSING:合同金额（万元）\}\}/);
  assert.doesNotMatch(grounded.markdown, /999/);
});

test('未要求表格时去掉模型画出的表', () => {
  const stripped = stripMarkdownTables('先写一段响应。\n\n| 随便 | 造的 |\n| --- | --- |\n| 1 | 2 |\n\n再写一段。');
  assert.match(stripped, /先写一段响应/);
  assert.match(stripped, /再写一段/);
  assert.doesNotMatch(stripped, /\|/);
});
