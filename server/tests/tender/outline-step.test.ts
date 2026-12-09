import assert from 'node:assert/strict';
import test from 'node:test';
import type { TenderEnv } from '../../tender/env';
import { applyOutlineChoice, bidOutlineStep, collectOutlineIssues, readableSectionTitle } from '../../tender/outline-step';
import {
  EMPTY_FORMAT_SPEC,
  EMPTY_SCORING_MATRIX,
  type OutlineNode,
  type ProjectRow,
  type TenderSpecJson,
} from '../../tender/types';

const env = {
  summaryModel: { provider: 'none', baseURL: '', apiKey: '', model: '' },
  ragflow: { baseUrl: '', apiKey: '', cacheTtlMs: 0, timeoutMs: 1_000, topK: 3, minScore: 0.25 },
  step4: { timeoutMs: 5_000, maxOutlineDepth: 4 },
} as TenderEnv;

function spec(overrides: Partial<TenderSpecJson> = {}): TenderSpecJson {
  return {
    projectMeta: {
      projectName: '机柜采购',
      tenderNo: null,
      bidDeadline: null,
      volumeHints: ['商务标', '技术标'],
    },
    disqualificationClauses: [],
    sections: [],
    disqualificationRules: [],
    formatSpec: { ...EMPTY_FORMAT_SPEC, notes: ['投标文件组成不得增删'] },
    scoringMatrix: {
      items: [
        {
          itemId: 'SC-1',
          item: '实施方案',
          dimension: 'technical',
          maxScore: 20,
          criteria: '完整',
          matchStatus: 'matched',
          sectionId: 'sec',
          sectionTitle: '评分',
          sourceQuote: '实施方案 20 分',
          ragflowRefs: [],
        },
      ],
    },
    requirements: [
      {
        requirementId: 'REQ-1',
        summary: '冗余电源',
        category: 'technical',
        matchStatus: 'matched',
        sectionId: 'sec',
        sectionTitle: '需求',
        sourceQuote: '须支持冗余电源',
        ragflowRefs: [],
      },
    ],
    deviationMatrix: {
      items: [
        {
          itemId: 'REQ-1',
          source: 'requirement',
          clauseRef: '3.1',
          requirementSummary: '冗余电源',
          companyCapabilitySummary: '单电源',
          matchStatus: 'deviation',
          complianceStatus: 'negative_deviation',
          deviationType: 'negative',
          riskLevel: 'high',
          suggestedResponse: '说明差异',
          evidenceQuote: '',
          confirmStatus: 'confirmed',
        },
      ],
      summary: { total: 1, negativeCount: 1, pendingCount: 0, pendingIds: [] },
    },
    ...overrides,
  };
}

function harness(initial: TenderSpecJson, status: ProjectRow['parseStatus'] = 'deviation_confirmed') {
  let row: ProjectRow = {
    id: 'tnd_outline',
    projectName: '机柜采购',
    tenderNo: null,
    deadline: null,
    originalFilename: 'a.pdf',
    originalObjectKey: 'tenders/tnd_outline/original/a.pdf',
    parsedObjectKey: 'tenders/tnd_outline/parsed/docling.md',
    sourceFileSha256: null,
    fileSize: 1,
    parseStatus: status,
    errorCode: null,
    errorMessage: null,
    tenderSpecJson: initial,
    runProgress: null,
    workflowRunId: 'run-1',
    createdAt: '',
    updatedAt: '',
  };
  const saved: { key?: string; needsLock?: boolean } = {};
  const projects = {
    async get() {
      return row;
    },
    async markProgress() {
      return;
    },
    async beginChainedOutline(_tenderId: string, workflowRunId: string) {
      if (row.parseStatus !== 'deviation_confirmed' || row.workflowRunId !== workflowRunId) {
        return false;
      }
      row = { ...row, parseStatus: 'planning_bid_structure' };
      return true;
    },
    async markOutlineAwaiting(update: {
      structureMode: NonNullable<TenderSpecJson['structureMode']>;
      bidOutline: OutlineNode[];
      attachmentRefs: NonNullable<TenderSpecJson['attachmentRefs']>;
      step4DraftObjectKey: string;
      outlineNeedsLock: boolean;
    }) {
      row = {
        ...row,
        parseStatus: 'awaiting_outline_review',
        tenderSpecJson: {
          ...row.tenderSpecJson,
          structureMode: update.structureMode,
          bidOutline: update.bidOutline,
          attachmentRefs: update.attachmentRefs,
          step4DraftObjectKey: update.step4DraftObjectKey,
          outlineNeedsLock: update.outlineNeedsLock,
        },
      };
      saved.key = update.step4DraftObjectKey;
      saved.needsLock = update.outlineNeedsLock;
      return true;
    },
    async saveAwaitingOutline(_id: string, _run: string, outline: OutlineNode[], attachments: NonNullable<TenderSpecJson['attachmentRefs']>) {
      row = {
        ...row,
        tenderSpecJson: { ...row.tenderSpecJson, bidOutline: outline, attachmentRefs: attachments, outlineNeedsLock: false },
      };
      return true;
    },
    async confirmOutline(_update: { bidOutline: OutlineNode[] }) {
      row = { ...row, parseStatus: 'outline_confirmed', tenderSpecJson: { ...row.tenderSpecJson, bidOutline: _update.bidOutline } };
      return true;
    },
    async abortOutline() {
      return true;
    },
    async markOutlineFailed() {
      row = { ...row, parseStatus: 'outline_failed' };
    },
  };
  return { projects, saved, read: () => row };
}

test('未确认偏离时不规划目录，确认后负偏离会进入逐条确认', async () => {
  const early = harness(spec(), 'parsed');
  const skipped = await bidOutlineStep(
    { tenderId: 'tnd_outline', workflowRunId: 'run-1', mode: 'chained' },
    { env, projects: early.projects, storage: { async putObject() {} }, ragflow: { async listDatasets() { return []; }, async retrieve() { return []; } } },
  );
  assert.equal(skipped.status, 'skipped');

  const ready = harness(spec());
  const result = await bidOutlineStep(
    { tenderId: 'tnd_outline', workflowRunId: 'run-1', mode: 'chained' },
    { env, projects: ready.projects, storage: { async putObject() {} }, ragflow: { async listDatasets() { return []; }, async retrieve() { return []; } } },
  );
  assert.equal(result.status, 'awaiting_outline_review');
  assert.equal(ready.read().tenderSpecJson.structureMode, 'hybrid');
  assert.equal(ready.saved.key, 'tenders/tnd_outline/parsed/step4_outline_draft.json');
  assert.equal(result.reviewItems?.some((item) => item.kind === 'constraint'), true);
});

test('模型多段输出只采用最后一段 JSON，并丢掉未知编号', async () => {
  const ready = harness(spec());
  const prompts: string[] = [];
  const result = await bidOutlineStep(
    { tenderId: 'tnd_outline', workflowRunId: 'run-1', mode: 'chained' },
    {
      env,
      projects: ready.projects,
      storage: { async putObject() {} },
      ragflow: { async listDatasets() { return []; }, async retrieve() { return []; } },
      completeOutline: async (prompt) => {
        prompts.push(prompt);
        if (prompts.length === 1) {
          return '先看这一段 {"volumes":[{"title":"坏册","sections":[{"title":"坏章","requirementIds":["GHOST"]}]}]} 再看正式结果 {"structureMode":"ai_planned","volumes":[{"title":"技术方案","sections":[{"title":"电源响应","requirementIds":["REQ-1","GHOST"],"scoringIds":["SC-9"]}]}]}';
        }
        return '{"volumes":[]}';
      },
    },
  );
  assert.equal(prompts.length, 1);
  assert.equal(result.status, 'awaiting_outline_review');
  const titles = JSON.stringify(ready.read().tenderSpecJson.bidOutline);
  assert.match(titles, /电源响应/);
  assert.doesNotMatch(titles, /GHOST/);
  assert.equal(ready.read().tenderSpecJson.structureMode, 'ai_planned');
  const issues = collectOutlineIssues(ready.read().tenderSpecJson);
  assert.equal(issues.some((item) => item.itemId === 'SC-1' && item.kind === 'unmapped'), true);
});

test('模型把分册写成 directory、章节写成 children 时仍采用这些标题', async () => {
  const ready = harness(spec());
  const result = await bidOutlineStep(
    { tenderId: 'tnd_outline', workflowRunId: 'run-1', mode: 'chained' },
    {
      env,
      projects: ready.projects,
      storage: { async putObject() {} },
      ragflow: { async listDatasets() { return []; }, async retrieve() { return []; } },
      completeOutline: async () => JSON.stringify({
        structureMode: 'hybrid',
        directory: [{
          title: '第一卷 资格与商务文件',
          children: [{ title: '供应商资格与财务审计报告', requirementIds: ['REQ-1'], scoringIds: ['SC-1'] }],
        }],
      }),
    },
  );
  assert.equal(result.status, 'awaiting_outline_review');
  const saved = JSON.stringify(ready.read().tenderSpecJson.bidOutline);
  assert.match(saved, /第一卷 资格与商务文件/);
  assert.match(saved, /供应商资格与财务审计报告/);
  assert.match(saved, /REQ-1/);
  assert.match(saved, /SC-1/);
});

test('模型没有给出可用章节时停止，不保存本地目录', async () => {
  const ready = harness(spec());
  let stored = false;
  const result = await bidOutlineStep(
    { tenderId: 'tnd_outline', workflowRunId: 'run-1', mode: 'chained' },
    {
      env,
      projects: ready.projects,
      storage: {
        async putObject() {
          stored = true;
        },
      },
      ragflow: { async listDatasets() { return []; }, async retrieve() { return []; } },
      completeOutline: async () => '{"structureMode":"hybrid","volumes":[{"title":"第二册","sections":[]}]}',
    },
  );
  assert.equal(result.status, 'outline_failed');
  assert.match(result.errorMessage ?? '', /没有可用的章节标题/);
  assert.equal(ready.read().parseStatus, 'outline_failed');
  assert.equal(ready.read().tenderSpecJson.bidOutline, undefined);
  assert.equal(stored, false);
});

test('blank table rows are not listed as uncovered outline items', () => {
  const issues = collectOutlineIssues(spec({
    requirements: [
      {
        requirementId: 'REQ-023',
        summary: '||||||||',
        category: 'commercial',
        matchStatus: 'unverified',
        sectionId: 'sec-7',
        sectionTitle: '商务评审相关附件',
        sourceQuote: '||||||||',
        ragflowRefs: [],
      },
      {
        requirementId: 'REQ-024',
        summary: '|金额合计（万元）|金额合计（万元）|金额合计（万元）|金额合计（万元）|\n||||||',
        category: 'commercial',
        matchStatus: 'unverified',
        sectionId: 'sec-7',
        sectionTitle: '商务评审相关附件',
        sourceQuote: '|金额合计（万元）|',
        ragflowRefs: [],
      },
      {
        requirementId: 'REQ-1',
        summary: '冗余电源',
        category: 'technical',
        matchStatus: 'matched',
        sectionId: 'sec',
        sectionTitle: '需求',
        sourceQuote: '须支持冗余电源',
        ragflowRefs: [],
      },
    ],
    bidOutline: [],
  }));
  assert.equal(issues.some((item) => item.itemId === 'REQ-023'), false);
  assert.equal(issues.some((item) => item.itemId === 'REQ-024'), false);
  assert.equal(issues.some((item) => item.itemId === 'REQ-1'), true);
});

test('目录一次只处理一条，最后一条处理完才锁定', async () => {
  const outline: OutlineNode[] = [
    {
      nodeId: 'VOL1',
      sectionNumber: '1',
      title: '商务册',
      sourceType: 'tender_mandated',
      writingGuidance: '',
      mappedRequirementIds: [],
      mappedScoringIds: ['SC-1'],
      mappedDeviationIds: ['REQ-1'],
      attachmentRefs: [],
      children: [
        {
          nodeId: 'CH1',
          sectionNumber: '1',
          title: '电源',
          sourceType: 'tender_mandated',
          writingGuidance: '',
          mappedRequirementIds: [],
          mappedScoringIds: [],
          mappedDeviationIds: [],
          attachmentRefs: [],
          constraintWarning: '需确认写法',
          children: [],
        },
      ],
    },
  ];
  const current = spec({
    bidOutline: outline,
    scoringMatrix: EMPTY_SCORING_MATRIX,
    requirements: [
      {
        requirementId: 'REQ-2',
        summary: '售后',
        category: 'service',
        matchStatus: 'unverified',
        sectionId: 'sec',
        sectionTitle: '需求',
        sourceQuote: '售后',
        ragflowRefs: [],
      },
    ],
    deviationMatrix: {
      items: [],
      summary: { total: 0, negativeCount: 0, pendingCount: 0, pendingIds: [] },
    },
  });
  const box = harness(current, 'awaiting_outline_review');
  const deps = {
    env,
    projects: box.projects,
    storage: { async putObject() {} },
    ragflow: { async listDatasets() { return []; }, async retrieve() { return []; } },
  };
  const first = await applyOutlineChoice(
    { tenderId: 'tnd_outline', workflowRunId: 'run-1', mode: 'manual' },
    deps,
    { itemId: 'CH1', action: 'keep' },
  );
  assert.equal(first.status, 'awaiting_outline_review');
  assert.equal(box.read().parseStatus, 'awaiting_outline_review');
  assert.equal(first.reviewItems?.some((item) => item.itemId === 'REQ-2'), true);

  const second = await applyOutlineChoice(
    { tenderId: 'tnd_outline', workflowRunId: 'run-1', mode: 'manual' },
    deps,
    { itemId: 'REQ-2', action: 'accept_gap' },
  );
  assert.equal(second.status, 'outline_confirmed');
  assert.equal(box.read().parseStatus, 'outline_confirmed');
  assert.equal(box.read().tenderSpecJson.bidOutline?.[0]?.mappedRequirementIds.includes('REQ-2'), true);
  assert.equal(box.read().tenderSpecJson.bidOutline?.[0]?.mappedScoringIds.includes('REQ-2'), false);
});

test('a table row used as a chapter name becomes a readable title', () => {
  const raw = '| 6.2.1 | 招标文件 的询问与答疑 | 1. 投标人对招标文件中不明确的地方可以提出询问 |';
  assert.equal(readableSectionTitle(raw), '6.2.1 招标文件的询问与答疑');
  assert.equal(readableSectionTitle(raw.slice(0, 40)), '6.2.1 招标文件的询问与答疑');
});
