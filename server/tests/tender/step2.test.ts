import assert from 'node:assert/strict';
import test from 'node:test';
import { buildExtractionPrompt, chunkForModel, chunkNeedsModel, extractChunkHeuristic, extractionFieldNames, extractRequirementsStep, isHeadingFragment, isLayoutNoise, isListLeadIn, isRespondableRequirement, isTableFragment, plainClauseText, scoringRetrievalText, splitPackedExtraction, supplementEmptyDimensions } from '../../tender/extract-requirements-step';
import { inferDatasetDomains, selectTargetDatasetIds } from '../../tender/ragflow';
import { packChunks, sliceTenderMarkdown, type TenderChunk } from '../../tender/step2-slice';
import type { TenderEnv } from '../../tender/env';
import {
  EMPTY_FORMAT_SPEC,
  EMPTY_SCORING_MATRIX,
  type ProjectRow,
  type TenderSpecJson,
} from '../../tender/types';

const MARKDOWN = `# 投标人须知
出现无效投标的，按废标处理。
出现无效投标的，按废标处理。

# 评标办法
技术部分 40 分。

# 投标文件格式
正本 1 份，副本 2 份，须签章密封。

# 采购需求
服务器须支持冗余电源。
`;

const spec: TenderSpecJson = {
  projectMeta: { projectName: null, tenderNo: null, bidDeadline: null, volumeHints: [] },
  disqualificationClauses: [],
  sections: [],
  disqualificationRules: [],
  formatSpec: EMPTY_FORMAT_SPEC,
  scoringMatrix: EMPTY_SCORING_MATRIX,
  requirements: [],
};

const env = {
  summaryModel: { provider: 'none', baseURL: '', apiKey: '', model: '' },
  step2: { timeoutMs: 5_000, concurrency: 2, maxRetries: 0, chunkMaxTokens: 7_000 },
  ragflow: { baseUrl: '', apiKey: '', cacheTtlMs: 0, timeoutMs: 1_000, topK: 3, minScore: 0.25 },
} as TenderEnv;

function project(status: ProjectRow['parseStatus'] = 'parsed'): ProjectRow {
  return {
    id: 'tnd_step2',
    projectName: null,
    tenderNo: null,
    deadline: null,
    originalFilename: '招标.pdf',
    originalObjectKey: 'tenders/tnd_step2/original/招标.pdf',
    parsedObjectKey: 'tenders/tnd_step2/parsed/docling.md',
    sourceFileSha256: null,
    fileSize: 10,
    parseStatus: status,
    errorCode: null,
    errorMessage: null,
    tenderSpecJson: spec,
    runProgress: null,
    workflowRunId: 'run_step2',
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
  };
}

test('adjacent short chapters share one model call and a long chapter stays alone', () => {
  const short = Array.from({ length: 10 }, (_value, index) => ({
    sectionId: `s${index}`,
    sectionTitle: `第${index}章`,
    breadcrumb: `第${index}章`,
    text: '投标人须具备相关资质。',
    dimensions: ['requirements' as const],
  }));
  const packed = packChunks(short, 7_000);
  assert.ok(packed.length < short.length);
  assert.equal(packed.flatMap((pack) => pack.members).length, short.length);
  const alone = packChunks(
    [
      {
        sectionId: 'long',
        sectionTitle: '长章',
        breadcrumb: '长章',
        text: '甲'.repeat(20_000),
        dimensions: ['requirements'],
      },
      {
        sectionId: 'short',
        sectionTitle: '短章',
        breadcrumb: '短章',
        text: '服务器须支持冗余电源。',
        dimensions: ['requirements'],
      },
    ],
    7_000,
  );
  assert.equal(alone.length, 2);
  assert.equal(alone[0]?.members.length, 1);
});

test('a packed model result keeps each quote on its own chapter', () => {
  const members: TenderChunk[] = [
    {
      sectionId: 'a',
      sectionTitle: '采购需求',
      breadcrumb: '采购需求',
      text: '服务器须支持冗余电源。',
      dimensions: ['requirements'],
    },
    {
      sectionId: 'b',
      sectionTitle: '商务要求',
      breadcrumb: '商务要求',
      text: '投标人须提供近三年业绩。',
      dimensions: ['requirements'],
    },
  ];
  const parts = splitPackedExtraction(members, {
    requirements: [
      { summary: '服务器须支持冗余电源。', sourceQuote: '服务器须支持冗余电源。', sectionId: 'a' },
      { summary: '投标人须提供近三年业绩。', sourceQuote: '投标人须提供近三年业绩。', sectionId: 'b' },
    ],
  });
  assert.equal(parts[0]?.requirements.some((item) => item.sectionId === 'a'), true);
  assert.equal(parts[1]?.requirements.some((item) => item.sectionId === 'b'), true);
  assert.equal(parts[0]?.requirements.some((item) => item.sectionId === 'b'), false);
});

function chunk(title: string, text: string, dimensions: TenderChunk['dimensions']): TenderChunk {
  return { sectionId: title, sectionTitle: title, breadcrumb: title, text, dimensions };
}

test('local chapters stay off the model and obligation chapters still go', () => {
  assert.equal(chunkNeedsModel(chunk('封面', '项目名称：数字机柜采购', ['requirements'])), false);
  assert.equal(chunkNeedsModel(chunk('目录', '第一章 投标人须知 ...... 3', ['requirements'])), false);
  assert.equal(chunkNeedsModel(chunk('法律依据', '根据《中华人民共和国招标投标法》制定本办法。', ['requirements'])), false);
  assert.equal(chunkNeedsModel(chunk('报名', '投标人须登录交易平台完成注册并缴费。', ['requirements'])), false);
  assert.equal(chunkNeedsModel(chunk('开标', '开标时间：2026年8月19日13时30分。开标地点：采购中心。', ['requirements'])), false);
  assert.equal(chunkNeedsModel(chunk('格式', '正本 1 份，副本 2 份，须签章密封。', ['format'])), false);
  assert.equal(chunkNeedsModel(chunk('采购需求', '服务器须支持冗余电源。', ['requirements'])), true);
  assert.equal(chunkNeedsModel(chunk('资格', '投标人须提供近三年业绩。', ['requirements'])), true);
  assert.equal(chunkNeedsModel(chunk('废标', '投标文件未经投标人盖章和单位负责人签字的；', ['disqualification'])), true);
  assert.equal(chunkNeedsModel(chunk('评分', '技术部分 40 分。', ['scoring'])), true);
});

test('a format chapter that also states an obligation keeps the requirement field', () => {
  const prepared = chunkForModel(chunk('格式', '投标人须对技术参数逐条响应。', ['format']));
  assert.deepEqual(prepared.dimensions, ['format', 'requirements']);
  assert.deepEqual(extractionFieldNames(prepared.dimensions), ['copies', 'binding', 'seal', 'medium', 'formatNotes', 'requirements']);
  assert.deepEqual(extractionFieldNames(['scoring']), ['scoring']);
});

test('extraction prompt names only the requested fields and disables thinking on vllm', () => {
  const pack = {
    members: [chunk('评分', '技术部分 40 分。', ['scoring'])],
    dimensions: ['scoring' as const],
    text: '技术部分 40 分。',
  };
  const vllm = buildExtractionPrompt(pack, 'vllm');
  assert.match(vllm, /只填写这些字段：scoring/);
  assert.doesNotMatch(vllm, /requirements/);
  assert.match(vllm, /\/no_think$/);
  const deepseek = buildExtractionPrompt(pack, 'deepseek');
  assert.doesNotMatch(deepseek, /\/no_think/);
});

test('chapters route to disqualification, scoring, format and requirements', () => {
  const chunks = sliceTenderMarkdown(MARKDOWN, [], 7_000);
  const byTitle = new Map(chunks.map((chunk) => [chunk.sectionTitle, chunk.dimensions]));
  assert.deepEqual(byTitle.get('投标人须知'), ['disqualification']);
  assert.deepEqual(byTitle.get('评标办法'), ['scoring', 'requirements']);
  assert.ok(byTitle.get('投标文件格式')?.includes('format'));
  assert.ok(byTitle.get('采购需求')?.includes('requirements'));
});

test('dataset selection follows name and description, not a fixed id', () => {
  const datasets = [
    { id: 'law-1', name: '招标法规', description: '采购法', domains: inferDatasetDomains('招标法规', '采购法') },
    { id: 'staff-1', name: '员工花名册', description: '项目经理', domains: inferDatasetDomains('员工花名册', '项目经理') },
  ];
  assert.deepEqual(selectTargetDatasetIds(datasets, 'disqualification'), ['law-1']);
  assert.deepEqual(selectTargetDatasetIds(datasets, 'personnel'), ['staff-1']);
  assert.deepEqual(selectTargetDatasetIds([], 'scoring'), []);
  const unrelated = [{ id: 'misc', name: '杂项资料', description: '笔记', domains: inferDatasetDomains('杂项资料', '笔记') }];
  assert.deepEqual(unrelated[0]?.domains, ['general']);
  assert.deepEqual(selectTargetDatasetIds(unrelated, 'requirement'), []);
});

test('supply, acceptance and contract chapters still enter requirements', () => {
  const markdown = `# 供货范围
设备供货及安装。

# 验收条件
到货后组织验收。

# 履约约定
按期完成履约。

# 资格条件
投标人须具备相应资格。

# 合同包
第一包为机柜。

# 交货安排
投标人须在十日内完成交货并提供清单。
`;
  const chunks = sliceTenderMarkdown(markdown, [], 7_000);
  for (const title of ['供货范围', '验收条件', '履约约定', '资格条件', '合同包', '交货安排']) {
    assert.ok(chunks.find((chunk) => chunk.sectionTitle === title)?.dimensions.includes('requirements'), title);
  }
});

test('scoring retrieval carries the standard, the score and the source text', () => {
  const text = scoringRetrievalText({
    item: '同类业绩',
    criteria: '每提供一份类似业绩得1分',
    maxScore: 6,
    sourceQuote: '同类业绩 | 6分 | 每提供一份类似业绩得1分',
  });
  assert.match(text, /同类业绩/);
  assert.match(text, /每提供一份类似业绩得1分/);
  assert.match(text, /分值6分/);
});

test('step 2 stores rules and keeps the parsed document when knowledge search fails', async () => {
  let row = project();
  const objects = new Map<string, string>();
  const output = await extractRequirementsStep(
    {
      tenderId: row.id,
      workflowRunId: row.workflowRunId ?? '',
      parsedObjectKey: row.parsedObjectKey ?? '',
      mode: 'chained',
      stopAfterStep2: true,
    },
    {
      env: {
        ...env,
        ragflow: { ...env.ragflow, baseUrl: 'http://localhost:9380', apiKey: 'test-key' },
      },
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExtract() {
          row = { ...row, parseStatus: 'extracting_requirements' };
          return true;
        },
        async markRequirementsExtracted(update) {
          row = {
            ...row,
            parseStatus: 'requirements_extracted',
            errorCode: update.errorCode,
            errorMessage: update.errorMessage,
            tenderSpecJson: {
              ...row.tenderSpecJson,
              disqualificationRules: update.disqualificationRules,
              scoringMatrix: update.scoringMatrix,
              formatSpec: update.formatSpec,
              requirements: update.requirements,
              step2SpecObjectKey: update.step2SpecObjectKey,
            },
          };
          return true;
        },
        async markExtractFailed(_tenderId, _workflowRunId, errorCode, errorMessage) {
          row = { ...row, parseStatus: 'extract_failed', errorCode, errorMessage };
        },
      },
      storage: {
        async getObject() {
          return Buffer.from(MARKDOWN);
        },
        async putObject(key, body) {
          objects.set(key, body.toString('utf8'));
        },
      },
      ragflow: {
        async listDatasets() {
          return [{ id: 'co-1', name: '企业资质', description: '资质', domains: ['company', 'general'] }];
        },
        async retrieve() {
          throw new Error('timeout');
        },
      },
    },
  );

  assert.equal(output.status, 'requirements_extracted');
  assert.match(output.errorMessage ?? '', /RAGFlow/);
  assert.equal(row.parseStatus, 'requirements_extracted');
  assert.equal(row.tenderSpecJson.disqualificationRules.length, 1);
  assert.equal(row.tenderSpecJson.disqualificationRules[0]?.ruleId, 'DQ-001');
  assert.equal(row.tenderSpecJson.disqualificationRules[0]?.matchStatus, 'unverified');
  assert.equal(row.tenderSpecJson.scoringMatrix.items[0]?.itemId, 'SC-001');
  assert.equal(row.tenderSpecJson.requirements[0]?.requirementId, 'REQ-001');
  assert.match(row.tenderSpecJson.formatSpec.copies ?? '', /份/);
  assert.equal(objects.has('tenders/tnd_step2/parsed/step2_spec.json'), true);
});

test('step 2 does not overwrite a run that no longer owns the project', async () => {
  let reads = 0;
  const output = await extractRequirementsStep(
    {
      tenderId: 'tnd_step2',
      workflowRunId: 'run_step2',
      parsedObjectKey: 'tenders/tnd_step2/parsed/docling.md',
      mode: 'chained',
      stopAfterStep2: true,
    },
    {
      env,
      projects: {
        async get() {
          return project();
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExtract() {
          return false;
        },
        async markRequirementsExtracted() {
          throw new Error('should not save');
        },
        async markExtractFailed() {
          throw new Error('should not fail the row');
        },
      },
      storage: {
        async getObject() {
          reads += 1;
          return Buffer.from(MARKDOWN);
        },
        async putObject() {
          throw new Error('should not store');
        },
      },
      ragflow: {
        async listDatasets() {
          return [];
        },
        async retrieve() {
          return [];
        },
      },
    },
  );

  assert.equal(output.status, 'skipped');
  assert.equal(reads, 0);
});

const TABLE_CHUNK: TenderChunk = {
  sectionId: 'sec-score',
  sectionTitle: '商务评分标准',
  breadcrumb: '评标办法 / 商务评分标准',
  dimensions: ['scoring', 'disqualification'],
  text: `# 商务评分标准
| 评分项目 | 分值 | 类别 | 评分标准 |
| --- | --- | --- | --- |
| 同类业绩 | 6分 | 客观分 | 每提供一份类似业绩得1分 |
| 财务状况 | 3分 | 客观分 | 提供近三年审计报告 |

# 否决投标
##### ★有下列情形之一的，评标委员会应当否决投标人投标，其投标无效：
- （1） 投标文件未经投标人盖章和单位负责人签字的；
- （2） 投标报价高于最高投标限价的；
`,
};

test('an empty model extraction is filled from scoring tables and disqualification lists', () => {
  const filled = supplementEmptyDimensions(TABLE_CHUNK, {
    rules: [],
    scoring: [],
    format: {},
    requirements: [{
      sectionId: 'sec-score',
      sectionTitle: '商务评分标准',
      sourceQuote: '服务器须支持冗余电源',
      summary: '服务器须支持冗余电源',
      category: 'technical',
    }],
  });

  assert.deepEqual(filled.scoring.map((item) => [item.item, item.maxScore, item.dimension]), [
    ['同类业绩', 6, 'commercial'],
    ['财务状况', 3, 'commercial'],
  ]);
  assert.deepEqual(filled.rules.map((rule) => rule.summary), [
    '投标文件未经投标人盖章和单位负责人签字的；',
    '投标报价高于最高投标限价的；',
  ]);
  assert.equal(filled.requirements[0]?.summary, '服务器须支持冗余电源');
  const separated = supplementEmptyDimensions(TABLE_CHUNK, {
    rules: [],
    scoring: [],
    format: {},
    requirements: [
      {
        sectionId: 'sec-score',
        sectionTitle: '商务评分标准',
        sourceQuote: '评标基准价为所有有效投标报价的平均价格，偏差率0%<C≤1%时扣除0.6分。',
        summary: '评标基准价为所有有效投标报价的平均价格，偏差率0%<C≤1%时扣除0.6分。',
        category: 'commercial',
      },
      {
        sectionId: 'sec-score',
        sectionTitle: '商务评分标准',
        sourceQuote: '投标文件未经投标人盖章和单位负责人签字的；',
        summary: '投标文件未经投标人盖章和单位负责人签字的；',
        category: 'commercial',
      },
    ],
  });
  assert.equal(separated.requirements.length, 0);
  assert.equal(separated.scoring.length, 2);
  assert.equal(separated.rules.length, 2);
});

test('a partial model score list does not replace the scoring table', () => {
  const filled = supplementEmptyDimensions(TABLE_CHUNK, {
    rules: [{
      sectionId: 'sec-score',
      sectionTitle: '商务评分标准',
      sourceQuote: '模型废标',
      summary: '模型废标',
      severity: 'blocking',
    }],
    scoring: [{
      sectionId: 'sec-score',
      sectionTitle: '商务评分标准',
      sourceQuote: '商务评分标准（本表满分20分）',
      item: '商务评分标准（本表满分20分）',
      dimension: 'commercial',
      maxScore: 20,
      criteria: '商务评分标准（本表满分20分）',
    }],
    format: {},
    requirements: [],
  });

  assert.deepEqual(filled.scoring.map((item) => [item.item, item.maxScore]), [
    ['同类业绩', 6],
    ['财务状况', 3],
  ]);
  assert.equal(filled.rules.length, 1);
  assert.equal(filled.rules[0]?.summary, '模型废标');
});

test('score captions and non-clauses are left out of the cabinet-style tables', () => {
  const chunk: TenderChunk = {
    sectionId: 'sec-cabinet',
    sectionTitle: '商务评分标准',
    breadcrumb: '评标标准 / 商务评分标准',
    dimensions: ['scoring', 'disqualification'],
    text: `商务评分标准（本表满分20分）
| **序号** | **评分项目** | **分值** | **类别** | **评分标准** |
| 同类业绩 | 6分 | 客观分 | 每提供一份有效业绩得1分 |
| 财务状况 | 3分 | 客观分 | 根据审计报告评审 |
| 进度安排 | 3分 | 主观分 | 进度安排合理得2到3分 |
| 生产能力及经营场地 | 4分 | 客观分 | 具有生产产地和服务网点 |
| 人力资源及售后服务 | 4分 | 主观分 | 根据售后服务方案综合评价 |

#### 6.5.4 无效投标情形
##### 6.5.4.1 ★有下列情形之一的，评标委员会应当否决投标人投标，其投标无效：
- （1） 投标文件未经投标人盖章和单位负责人签字的；
- （2） 投标报价高于招标文件设定的最高投标限价的；
##### 6.5.4.5 评标委员会不得将招标文件未明确的内容作为无效投标的判定依据。
投标人应仔细对照评分标准，如未能全面响应有可能导致投标无效。
我单位承诺诚实守信，否则自行承担按无效投标处理的后果。
`,
  };
  const filled = supplementEmptyDimensions(chunk, {
    rules: [],
    scoring: [{
      sectionId: 'sec-cabinet',
      sectionTitle: '商务评分标准',
      sourceQuote: '商务评分标准（本表满分20分）',
      item: '商务评分标准（本表满分20分）',
      dimension: 'commercial',
      maxScore: 20,
      criteria: '满分',
    }],
    format: {},
    requirements: [],
  });
  assert.deepEqual(filled.scoring.map((item) => item.item), [
    '同类业绩',
    '财务状况',
    '进度安排',
    '生产能力及经营场地',
    '人力资源及售后服务',
  ]);
  assert.deepEqual(filled.rules.map((rule) => rule.summary), [
    '投标文件未经投标人盖章和单位负责人签字的；',
    '投标报价高于招标文件设定的最高投标限价的；',
  ]);
});

test('step 2 keeps table scores and listed invalid-bid clauses when the model is unavailable', async () => {
  let saved: ProjectRow['tenderSpecJson'] | undefined;
  const markdown = `# 商务评分标准
| 评分项目 | 分值 | 类别 | 评分标准 |
| 同类业绩 | 6分 | 客观分 | 每提供一份类似业绩得1分 |
| 财务状况 | 3分 | 客观分 | 提供近三年审计报告 |

# 否决投标情形
★有下列情形之一的，评标委员会应当否决投标人投标，其投标无效：
- （1） 投标文件未经投标人盖章和单位负责人签字的；
- （2） 投标报价高于最高投标限价的；
`;
  const output = await extractRequirementsStep(
    {
      tenderId: 'tnd_step2',
      workflowRunId: 'run_step2',
      parsedObjectKey: 'tenders/tnd_step2/parsed/docling.md',
      mode: 'chained',
      stopAfterStep2: true,
    },
    {
      env,
      projects: {
        async get() {
          return project();
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExtract() {
          return true;
        },
        async markRequirementsExtracted(update) {
          saved = {
            ...spec,
            disqualificationRules: update.disqualificationRules,
            scoringMatrix: update.scoringMatrix,
          };
          return true;
        },
        async markExtractFailed() {
          throw new Error('should not fail');
        },
      },
      storage: {
        async getObject() {
          return Buffer.from(markdown);
        },
        async putObject() {
          return undefined;
        },
      },
      ragflow: {
        async listDatasets() {
          return [];
        },
        async retrieve() {
          return [];
        },
      },
    },
  );

  assert.equal(output.status, 'requirements_extracted');
  assert.deepEqual(saved?.scoringMatrix.items.map((item) => item.item), ['同类业绩', '财务状况']);
  assert.equal(saved?.disqualificationRules.length, 2);
  assert.match(saved?.disqualificationRules[0]?.summary ?? '', /盖章/);
});

test('bare score cells, review tables and alternate invalid-bid lists are recovered', () => {
  const chunk: TenderChunk = {
    sectionId: 'sec-mix',
    sectionTitle: '评审办法前附表',
    breadcrumb: '评审办法 / 评审办法前附表',
    dimensions: ['scoring', 'disqualification'],
    text: `| 条款号 | 评审因素 | 评审标准 |
| 1 | 评审方法 | □最低报价法 ■综合评分法 |
| 2.1.1 | 形式评审标准 | 供应商名称 | 与营业执照、资质证书一致 |
| 条款号 | 评分因素 | 分值 | 评分标准 |
| 3.2.4（1） | 商务部分评分标准 | 商务部分评分标准 | 业绩 | 业绩 | 8 | 8 | 每份业绩得1分，最多得2分 |
| | 商务部分评分标准 | 团队配置 | 团队配置 | 2 | 2 | 技术负责人得2分 |
| 3.2.4（3） | 价格评分标准 | 最终报价得分 | 最终报价得分 | 50 | 相等得60分 |
| 3.2.4（4） | 其他因素评分标准 | / | / |

3.2.1 分值构成
（1）乙方以自有设备、技术和劳力，独立完成全部加工制造工作，不得分包或转包；

为避免应答被否决，重点关注以下拒收和否决条款：
- 1　应答文件未按要求密封的，采购单位将予以拒收。
- 2　偏差超出范围的，将作为否决处理。

如出现下列情况之一的，其投标将被拒绝或中标无效：
（1）供应商未提供投标保证金或投标保证金金额不足的；
（2）投标文件未按招标文件的要求加盖公章的；
（3）投标有效期短于招标文件要求的；
（4）投标文件中提供虚假或失实资料谋取中标的；
（5）不能满足招标文件中任何一条实质性要求的；
（6）围标或陪标的；
`,
  };
  const filled = supplementEmptyDimensions(chunk, {
    rules: [],
    scoring: [],
    format: {},
    requirements: [],
  });

  assert.deepEqual(filled.scoring.map((item) => [item.item, item.maxScore, item.dimension]), [
    ['业绩', 8, 'commercial'],
    ['团队配置', 2, 'commercial'],
    ['最终报价得分', 50, 'price'],
  ]);
  assert.equal(filled.rules.some((rule) => rule.summary.startsWith('供应商名称：')), true);
  assert.equal(filled.rules.some((rule) => /未按要求密封/.test(rule.summary)), true);
  assert.equal(filled.rules.some((rule) => /加盖公章/.test(rule.summary)), true);
  assert.equal(filled.rules.some((rule) => /围标或陪标/.test(rule.summary)), true);
  assert.equal(filled.rules.some((rule) => /不得分包/.test(rule.summary)), false);
  assert.equal(filled.scoring.some((item) => /不得分包|综合评分法|分值构成/.test(item.item)), false);
});

test('blank attachment tables are not treated as requirements', () => {
  const chunk: TenderChunk = {
    sectionId: 'sec-7.1.12',
    sectionTitle: '7.1.12 商务评审相关附件',
    breadcrumb: '商务评审相关附件',
    dimensions: ['requirements'],
    text: `# 7.1.12 商务评审相关附件
|金额合计（万元）|金额合计（万元）|金额合计（万元）|金额合计（万元）|
||||||
投标人须提供近三年同类合同。
`,
  };
  const extracted = extractChunkHeuristic(chunk);
  assert.equal(isTableFragment('|金额合计（万元）|金额合计（万元）|\n||||||'), true);
  assert.equal(extracted.requirements.some((item) => item.summary.includes('金额合计')), false);
  assert.equal(extracted.requirements.some((item) => item.summary.includes('同类合同')), true);
});

test('a bold heading is not stored as a requirement', () => {
  const chunk: TenderChunk = {
    sectionId: 'sec-5',
    sectionTitle: '5 拟订立合同的主要条款',
    breadcrumb: '合同条款',
    dimensions: ['requirements'],
    text: `# 5 拟订立合同的主要条款
**订货合同**
甲方：
乙方：____________
地址：
丙方：（盖章）
买卖双方应按照招标文件约定签订书面合同，合同文本以招标人提供的版本为准。
`,
  };
  const extracted = extractChunkHeuristic(chunk);
  assert.equal(extracted.requirements.some((item) => item.summary.includes('订货合同') && !item.summary.includes('书面合同')), false);
  assert.equal(extracted.requirements.some((item) => item.summary.includes('**')), false);
  assert.equal(extracted.requirements.some((item) => /甲方|乙方|地址|丙方/.test(item.summary)), false);
  assert.equal(extracted.requirements.some((item) => item.summary.includes('书面合同')), true);
  for (const sample of ['甲方：', '乙方：____________', '地址：', '丙方：（盖章）', '采购人：']) {
    assert.equal(isHeadingFragment(sample), true, sample);
  }
  assert.equal(isHeadingFragment('投标人须满足下列条件：'), false);
  assert.equal(isTableFragment('| 条款号 | 条款名称 | 内容 |'), true);
  assert.equal(isLayoutNoise('* (这段只是括号里的符号说明，不单独响应。) *'), true);
  assert.equal(isLayoutNoise('**注：符号含义见正文，不单列成条款。**'), true);
  assert.equal(isLayoutNoise('**出现无效投标的，按废标处理。**'), false);
  const tableRow = '|| 具有健全的财务会计制度。 | 近三个年度的审计报告应当随投标文件提交。';
  assert.equal(isTableFragment(tableRow), false);
  assert.equal(plainClauseText(tableRow).includes('|'), false);
  assert.match(plainClauseText(tableRow), /财务会计制度/);
  assert.equal(plainClauseText('偏差率0%&lt;C≤1%时，扣除0.6分'), '偏差率0%<C≤1%时，扣除0.6分');
});

test('scalar values never become requirements on either path', () => {
  const chunk: TenderChunk = {
    sectionId: 'sec-id',
    sectionTitle: '专用册',
    breadcrumb: '专用册',
    dimensions: ['requirements'],
    text: `0710264904190288
0701-264904190288
2026-01-01
第 3 页
100 万元
110101199001011234
13800138000
| 项目编号 | 设备 | 要求 |
| --- | --- | --- |
| 0710264904190288 | 服务器 | 须支持冗余电源 |
| 100万元 |  |  |
投标人须提供近三年业绩。
`,
  };
  const scalars = [
    '0710264904190288',
    '0701-264904190288',
    '2026-01-01',
    '第 3 页',
    '第3页',
    '100 万元',
    '100万元',
    '110101199001011234',
    '13800138000',
  ];
  const extracted = extractChunkHeuristic(chunk);
  const summaries = extracted.requirements.map((item) => item.summary);
  for (const sample of scalars) {
    assert.equal(summaries.includes(sample), false, sample);
  }
  assert.equal(summaries.some((item) => item.includes('服务器') && item.includes('须支持冗余电源') && item.includes('项目编号')), true);
  assert.equal(summaries.some((item) => item.includes('近三年业绩')), true);

  const fromModel = supplementEmptyDimensions(chunk, {
    rules: [],
    scoring: [],
    format: {},
    requirements: [...scalars, '服务器须支持冗余电源'].map((summary) => ({
      sectionId: 'sec-id',
      sectionTitle: '专用册',
      sourceQuote: summary,
      summary,
      category: 'technical' as const,
    })),
  });
  assert.deepEqual(fromModel.requirements.map((item) => item.summary), ['服务器须支持冗余电源']);
});

test('portal registration and schedule lines are not requirements', () => {
  const portal = '投标人须登录电子交易平台完成注册、报名并缴纳平台使用费。';
  const schedule = '开标时间：2026年8月19日13时30分，开标地点：示例市公共资源交易中心。';
  const pending = '投标人须响应本项目。';
  const chunk: TenderChunk = {
    sectionId: 'sec-portal',
    sectionTitle: '投标人须知',
    breadcrumb: '投标人须知',
    dimensions: ['requirements'],
    text: `${portal}
${schedule}
${pending}
服务器须支持冗余电源。
投标人须提供近三年业绩。
`,
  };
  assert.equal(isRespondableRequirement(portal), false);
  assert.equal(isRespondableRequirement(schedule), false);
  assert.equal(isRespondableRequirement(pending), false);
  assert.equal(isRespondableRequirement('服务器须支持冗余电源。'), true);
  const extracted = extractChunkHeuristic(chunk);
  const summaries = extracted.requirements.map((item) => item.summary);
  assert.equal(summaries.some((item) => item.includes('注册')), false);
  assert.equal(summaries.some((item) => item.includes('开标')), false);
  assert.equal(summaries.some((item) => item.includes('响应本项目')), false);
  assert.equal(summaries.some((item) => item.includes('冗余电源')), true);
  assert.equal(extracted.requirements.find((item) => item.summary.includes('业绩'))?.category, 'personnel');
  assert.equal(extracted.procedureNotices?.some((item) => item.summary.includes('平台使用费')), true);
  assert.equal(extracted.scheduleContacts?.some((item) => item.summary.includes('开标地点')), true);
  assert.equal(extracted.pendingClassification?.some((item) => item.summary.includes('响应本项目')), true);

  const fromModel = supplementEmptyDimensions(chunk, {
    rules: [],
    scoring: [],
    format: {},
    requirements: [portal, '服务器须支持冗余电源', schedule, pending].map((summary) => ({
      sectionId: 'sec-portal',
      sectionTitle: '投标人须知',
      sourceQuote: summary,
      summary,
      category: 'technical' as const,
    })),
  });
  assert.deepEqual(fromModel.requirements.map((item) => item.summary), ['服务器须支持冗余电源']);
  assert.equal(fromModel.procedureNotices?.some((item) => item.summary.includes('缴纳平台使用费')), true);
  assert.equal(fromModel.scheduleContacts?.some((item) => item.summary.includes('开标时间')), true);
  assert.equal(fromModel.pendingClassification?.some((item) => item.summary.includes('响应本项目')), true);
});

test('a list lead-in stays with each following item on either path', () => {
  const leadIn = '3.2 供应商不得存在下列情形之一：';
  const chunk: TenderChunk = {
    sectionId: 'sec-3.2',
    sectionTitle: '3 供应商资格要求',
    breadcrumb: '供应商资格要求',
    dimensions: ['requirements'],
    text: `${leadIn}
（1）被责令停业的；
（2）财产被接管或冻结的；
投标人须提供近三年业绩。
`,
  };
  assert.equal(isListLeadIn(leadIn), true);
  assert.equal(isRespondableRequirement(leadIn), false);
  const summaries = extractChunkHeuristic(chunk).requirements.map((item) => item.summary);
  assert.equal(summaries.some((item) => item === leadIn), false);
  assert.equal(summaries.some((item) => item.includes('不得存在下列情形之一') && item.includes('被责令停业')), true);
  assert.equal(summaries.some((item) => item.includes('财产被接管或冻结')), true);
  assert.equal(summaries.some((item) => item.includes('近三年业绩')), true);

  const fromModel = supplementEmptyDimensions(chunk, {
    rules: [],
    scoring: [],
    format: {},
    requirements: [{
      sectionId: 'sec-3.2',
      sectionTitle: '3 供应商资格要求',
      sourceQuote: leadIn,
      summary: leadIn,
      category: 'technical',
    }],
  });
  const modelSummaries = fromModel.requirements.map((item) => item.summary);
  assert.equal(modelSummaries.includes(leadIn), false);
  assert.equal(modelSummaries.some((item) => item.includes('被责令停业')), true);
  assert.equal(modelSummaries.some((item) => item.includes('财产被接管或冻结')), true);
});

test('step 2 keeps heuristic results when the model budget is already gone', async () => {
  let row = project();
  const output = await extractRequirementsStep(
    {
      tenderId: row.id,
      workflowRunId: row.workflowRunId ?? '',
      parsedObjectKey: row.parsedObjectKey ?? '',
      mode: 'chained',
      stopAfterStep2: true,
    },
    {
      env: {
        ...env,
        summaryModel: { provider: 'deepseek', baseURL: 'http://127.0.0.1:9', apiKey: 'test', model: 'deepseek-flash' },
        step2: { ...env.step2, timeoutMs: 0 },
      },
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExtract() {
          row = { ...row, parseStatus: 'extracting_requirements' };
          return true;
        },
        async markRequirementsExtracted(update) {
          row = { ...row, parseStatus: 'requirements_extracted', errorMessage: update.errorMessage };
          return true;
        },
        async markExtractFailed() {
          row = { ...row, parseStatus: 'extract_failed' };
        },
      },
      storage: {
        async getObject() {
          return Buffer.from(MARKDOWN);
        },
        async putObject() {
          return undefined;
        },
      },
      ragflow: {
        async listDatasets() {
          return [];
        },
        async retrieve() {
          return [];
        },
      },
    },
  );
  assert.equal(output.status, 'requirements_extracted');
  assert.match(output.errorMessage ?? '', /已按原文整理/);
  assert.equal(row.parseStatus, 'requirements_extracted');
});

test('step 2 searches every extracted clause instead of stopping at eight', async () => {
  const lines = Array.from({ length: 10 }, (_, index) => `（${index + 1}）第${index + 1}项证明材料缺失的按无效投标处理。`);
  const markdown = `# 无效投标
有下列情形之一的，投标无效：
${lines.join('\n')}

# 采购需求
服务器须支持冗余电源并提供三年质保服务。
`;
  const questions: string[] = [];
  let saved = spec;
  const output = await extractRequirementsStep(
    {
      tenderId: 'tnd_step2',
      workflowRunId: 'run_step2',
      parsedObjectKey: 'tenders/tnd_step2/parsed/docling.md',
      mode: 'chained',
      stopAfterStep2: true,
    },
    {
      env: {
        ...env,
        ragflow: { ...env.ragflow, baseUrl: 'http://localhost:9380', apiKey: 'test-key' },
      },
      projects: {
        async get() {
          return project();
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExtract() {
          return true;
        },
        async markRequirementsExtracted(update) {
          saved = {
            ...spec,
            disqualificationRules: update.disqualificationRules,
            scoringMatrix: update.scoringMatrix,
            requirements: update.requirements,
          };
          return true;
        },
        async markExtractFailed() {
          throw new Error('should not fail');
        },
      },
      storage: {
        async getObject() {
          return Buffer.from(markdown);
        },
        async putObject() {
          return undefined;
        },
      },
      ragflow: {
        async listDatasets() {
          return [{ id: 'co-1', name: '企业资质', description: '资质', domains: inferDatasetDomains('企业资质', '资质') }];
        },
        async retrieve(question: string) {
          questions.push(question);
          return [];
        },
      },
    },
  );
  assert.equal(output.status, 'requirements_extracted');
  assert.ok(saved.disqualificationRules.length >= 10);
  assert.equal(
    questions.length,
    saved.disqualificationRules.length + saved.requirements.length + saved.scoringMatrix.items.length,
  );
  for (const line of lines) {
    assert.ok(questions.some((question) => question.includes(`第${line.match(/\d+/)?.[0]}项证明材料缺失`)));
  }
  assert.ok(saved.disqualificationRules.every((rule) => rule.matchStatus === 'unverified'));
});

test('step 2 marks a clause not retrieved when no dataset belongs to its domain', async () => {
  const markdown = `# 采购需求
服务器须支持冗余电源并提供三年质保服务。
`;
  let calls = 0;
  let saved = spec;
  const output = await extractRequirementsStep(
    {
      tenderId: 'tnd_step2',
      workflowRunId: 'run_step2',
      parsedObjectKey: 'tenders/tnd_step2/parsed/docling.md',
      mode: 'chained',
      stopAfterStep2: true,
    },
    {
      env: {
        ...env,
        ragflow: { ...env.ragflow, baseUrl: 'http://localhost:9380', apiKey: 'test-key' },
      },
      projects: {
        async get() {
          return project();
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExtract() {
          return true;
        },
        async markRequirementsExtracted(update) {
          saved = { ...spec, requirements: update.requirements };
          return true;
        },
        async markExtractFailed() {
          throw new Error('should not fail');
        },
      },
      storage: {
        async getObject() {
          return Buffer.from(markdown);
        },
        async putObject() {
          return undefined;
        },
      },
      ragflow: {
        async listDatasets() {
          return [{ id: 'law-1', name: '招标法规', description: '采购法', domains: inferDatasetDomains('招标法规', '采购法') }];
        },
        async retrieve() {
          calls += 1;
          return [];
        },
      },
    },
  );
  assert.equal(output.status, 'requirements_extracted');
  assert.equal(calls, 0);
  assert.equal(saved.requirements[0]?.matchStatus, 'not_retrieved');
});

test('step 2 retrieves up to eight clauses at once and starts before later chapters finish', async () => {
  const markdown = ['甲', '乙', '丙', '丁'].map((title) => `# ${title}\n按无效投标处理。`).join('\n\n');
  let active = 0;
  let maxActive = 0;
  let firstRetrieveAt = 0;
  let lastExtractAt = 0;
  const output = await extractRequirementsStep(
    {
      tenderId: 'tnd_step2',
      workflowRunId: 'run_step2',
      parsedObjectKey: 'tenders/tnd_step2/parsed/docling.md',
      mode: 'chained',
      stopAfterStep2: true,
    },
    {
      env: {
        ...env,
        ragflow: { ...env.ragflow, baseUrl: 'http://localhost:9380', apiKey: 'test-key' },
      },
      projects: {
        async get() {
          return project();
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExtract() {
          return true;
        },
        async markRequirementsExtracted() {
          return true;
        },
        async markExtractFailed() {
          throw new Error('should not fail');
        },
      },
      storage: {
        async getObject() {
          return Buffer.from(markdown);
        },
        async putObject() {
          return undefined;
        },
      },
      ragflow: {
        async listDatasets() {
          return [{ id: 'co-1', name: '企业资质', description: '资质', domains: inferDatasetDomains('企业资质', '资质') }];
        },
        async retrieve() {
          if (firstRetrieveAt === 0) {
            firstRetrieveAt = Date.now();
          }
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 40));
          active -= 1;
          return [];
        },
      },
      async extractChunk(chunk) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        lastExtractAt = Date.now();
        return {
          rules: Array.from({ length: 10 }, (_, index) => ({
            sectionId: chunk.sectionId,
            sectionTitle: chunk.sectionTitle,
            sourceQuote: `${chunk.sectionTitle}-${index}`,
            summary: `${chunk.sectionTitle}第${index}项证明材料缺失的按无效投标处理。`,
            severity: 'high' as const,
          })),
          scoring: [],
          format: {},
          requirements: [],
        };
      },
    },
  );
  assert.equal(output.status, 'requirements_extracted');
  assert.ok(firstRetrieveAt > 0 && firstRetrieveAt < lastExtractAt);
  assert.ok(maxActive > 4 && maxActive <= 8);
});
