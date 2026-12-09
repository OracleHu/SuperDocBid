import assert from 'node:assert/strict';
import test from 'node:test';
import { deviationReviewStep } from '../../tender/deviation-review-step';
import type { TenderEnv } from '../../tender/env';
import {
  EMPTY_FORMAT_SPEC,
  EMPTY_SCORING_MATRIX,
  type DeviationMatrix,
  type ProjectRow,
  type TenderSpecJson,
} from '../../tender/types';

const env = {
  summaryModel: { provider: 'none', baseURL: '', apiKey: '', model: '' },
  step3: { timeoutMs: 5_000, batchSize: 15, concurrency: 2 },
} as TenderEnv;

const spec: TenderSpecJson = {
  projectMeta: { projectName: '数字机柜采购', tenderNo: null, bidDeadline: null, volumeHints: [] },
  disqualificationClauses: [],
  sections: [],
  disqualificationRules: [
    {
      ruleId: 'DQ-001',
      sectionId: 'sec-1',
      sectionTitle: '投标人须知',
      sourceQuote: '出现无效投标的，按废标处理。',
      summary: '无效投标按废标处理',
      severity: 'blocking',
      matchStatus: 'unverified',
      ragflowRefs: [],
    },
  ],
  formatSpec: EMPTY_FORMAT_SPEC,
  scoringMatrix: EMPTY_SCORING_MATRIX,
  requirements: [
    {
      requirementId: 'REQ-005',
      sectionId: 'sec-4',
      sectionTitle: '采购需求',
      sourceQuote: '服务器须支持冗余电源。',
      summary: '服务器须支持冗余电源',
      category: 'technical',
      matchStatus: 'partial',
      ragflowRefs: [{ datasetId: 'co', datasetName: '企业资质', chunkId: 'c1', score: 0.4, quote: '具备冗余电源产品。' }],
    },
  ],
};

function project(status: ProjectRow['parseStatus'], current = spec): ProjectRow {
  return {
    id: 'tnd_step3',
    projectName: '数字机柜采购',
    tenderNo: null,
    deadline: null,
    originalFilename: '招标.pdf',
    originalObjectKey: 'tenders/tnd_step3/original/招标.pdf',
    parsedObjectKey: 'tenders/tnd_step3/parsed/docling.md',
    sourceFileSha256: null,
    fileSize: 10,
    parseStatus: status,
    errorCode: null,
    errorMessage: null,
    tenderSpecJson: current,
    runProgress: null,
    workflowRunId: 'run_step3',
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
  };
}

function harness(initial: ProjectRow) {
  let row = initial;
  const objects = new Map<string, string>();
  return {
    row: () => row,
    objects,
    deps: {
      env,
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedDeviation() {
          return false;
        },
        async markDeviationAwaiting(update: { deviationMatrix: DeviationMatrix; errorMessage: string | null }) {
          row = {
            ...row,
            parseStatus: 'awaiting_deviation_review',
            errorMessage: update.errorMessage,
            tenderSpecJson: { ...row.tenderSpecJson, deviationMatrix: update.deviationMatrix },
          };
          return true;
        },
        async saveAwaitingDeviation(_tenderId: string, _workflowRunId: string, matrix: DeviationMatrix) {
          row = {
            ...row,
            parseStatus: 'awaiting_deviation_review',
            tenderSpecJson: { ...row.tenderSpecJson, deviationMatrix: matrix },
          };
          return true;
        },
        async confirmDeviation(update: { deviationMatrix: DeviationMatrix; reviewerId: string }) {
          row = {
            ...row,
            parseStatus: 'deviation_confirmed',
            tenderSpecJson: {
              ...row.tenderSpecJson,
              deviationMatrix: update.deviationMatrix,
              deviationConfirmedBy: update.reviewerId,
            },
          };
          return true;
        },
        async abortDeviation(_tenderId: string, _workflowRunId: string, message: string) {
          row = { ...row, parseStatus: 'aborted_by_user', errorMessage: message };
          return true;
        },
        async markDeviationFailed(_tenderId: string, _workflowRunId: string, errorCode: string, errorMessage: string) {
          row = { ...row, parseStatus: 'deviation_failed', errorCode, errorMessage };
        },
      },
      storage: {
        async putObject(key: string, body: Buffer) {
          objects.set(key, body.toString('utf8'));
        },
      },
    },
  };
}

test('clauses are locked as compliant and are not left for a manual choice', async () => {
  const state = harness(project('generating_deviation'));
  const output = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: true,
    },
    {
      ...state.deps,
      async completeBatch() {
        return '{"items":[{"itemId":"DQ-001","complianceStatus":"pending_decision"}]}';
      },
    },
  );

  assert.equal(output.status, 'deviation_confirmed');
  const matrix = state.row().tenderSpecJson.deviationMatrix;
  assert.equal(matrix?.items.every((item) => item.complianceStatus === 'compliant'), true);
  assert.equal(matrix?.summary.pendingCount, 0);
  assert.equal(state.objects.has('tenders/tnd_step3/parsed/step3_deviation_draft.json'), true);
});

test('a draft with nothing left to decide locks and continues only when the run should', async () => {
  const ready = project('generating_deviation', {
    ...spec,
    disqualificationRules: [],
    requirements: [
      {
        ...spec.requirements[0],
        matchStatus: 'matched',
      },
    ],
  });
  const state = harness(ready);
  let continued = 0;
  const stopped = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: true,
    },
    {
      ...state.deps,
      onDeviationConfirmed: () => {
        continued += 1;
      },
    },
  );
  assert.equal(stopped.status, 'deviation_confirmed');
  assert.equal(continued, 0);
  assert.equal(state.row().parseStatus, 'deviation_confirmed');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.complianceStatus, 'compliant');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.confirmStatus, 'confirmed');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.summary.pendingCount, 0);

  const again = harness(project('generating_deviation', ready.tenderSpecJson));
  const chained = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: false,
    },
    {
      ...again.deps,
      onDeviationConfirmed: () => {
        continued += 1;
      },
    },
  );
  assert.equal(chained.status, 'deviation_confirmed');
  assert.equal(continued, 1);
});

test('approval locks the edited item and rejection aborts without deleting the draft', async () => {
  const waiting = project('awaiting_deviation_review');
  waiting.tenderSpecJson = {
    ...spec,
    deviationMatrix: {
      items: [
        {
          itemId: 'REQ-005',
          source: 'requirement',
          clauseRef: '采购需求',
          requirementSummary: '服务器须支持冗余电源',
          companyCapabilitySummary: '具备冗余电源产品。',
          matchStatus: 'partial',
          complianceStatus: 'pending_decision',
          deviationType: 'clarification',
          riskLevel: 'medium',
          suggestedResponse: '待确认',
          evidenceQuote: '具备冗余电源产品。',
          confirmStatus: 'unconfirmed',
        },
      ],
      summary: { total: 1, negativeCount: 0, pendingCount: 1, pendingIds: ['REQ-005'] },
    },
  };
  const state = harness(waiting);
  const approved = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: false,
    },
    state.deps,
    {
      decision: 'approved',
      reviewerId: 'chat',
      updatedItems: [{ itemId: 'REQ-005', complianceStatus: 'compliant', finalResponseStrategy: '按无偏离响应。' }],
    },
  );
  assert.equal(approved.status, 'deviation_confirmed');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.confirmStatus, 'confirmed');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.complianceStatus, 'compliant');

  const again = harness(project('awaiting_deviation_review', waiting.tenderSpecJson));
  const rejected = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: true,
    },
    again.deps,
    { decision: 'rejected', comment: '核心废标项无法满足' },
  );
  assert.equal(rejected.status, 'aborted_by_user');
  assert.equal(again.row().errorMessage, '核心废标项无法满足');
  assert.equal(again.row().tenderSpecJson.deviationMatrix?.items.length, 1);
});

test('step 3 lets the model drop text that is not a response obligation', async () => {
  const noisy = project('generating_deviation', {
    ...spec,
    disqualificationRules: [
      ...spec.disqualificationRules,
      {
        ruleId: 'DQ-006',
        sectionId: 'sec-4',
        sectionTitle: '4 技术要求',
        sourceQuote: '* (这段只是括号里的符号说明，不单独响应。) *',
        summary: '* (这段只是括号里的符号说明，不单独响应。) *',
        severity: 'blocking',
        matchStatus: 'unverified',
        ragflowRefs: [],
      },
    ],
    scoringMatrix: {
      items: [
        {
          itemId: 'SC-003',
          sectionId: 'sec-3',
          sectionTitle: '3.2 商务评分标准',
          sourceQuote: '进度安排',
          item: '进度安排',
          dimension: 'commercial',
          maxScore: 3,
          criteria: '进度安排',
          matchStatus: 'unverified',
          ragflowRefs: [],
        },
        {
          itemId: 'SC-004',
          sectionId: 'sec-3',
          sectionTitle: '3.2 商务评分标准',
          sourceQuote: '根据进度计划是否完整进行评分。',
          item: '供货周期',
          dimension: 'commercial',
          maxScore: 4,
          criteria: '根据进度计划是否完整、节点是否明确进行评分。',
          matchStatus: 'unverified',
          ragflowRefs: [],
        },
      ],
    },
    requirements: [
      {
        requirementId: 'REQ-004',
        sectionId: 'sec-5',
        sectionTitle: '5 拟订立合同的主要条款',
        sourceQuote: '**订货合同**',
        summary: '**订货合同**',
        category: 'commercial',
        matchStatus: 'unverified',
        ragflowRefs: [],
      },
      {
        requirementId: 'REQ-HEADER',
        sectionId: 'sec-2',
        sectionTitle: '2 投标人须知前附表',
        sourceQuote: '| 条款号 | 条款名称 | 内容 |',
        summary: '| 条款号 | 条款名称 | 内容 |',
        category: 'commercial',
        matchStatus: 'unverified',
        ragflowRefs: [],
      },
      spec.requirements[0] as TenderSpecJson['requirements'][number],
    ],
  });
  const state = harness(noisy);
  const output = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: true,
    },
    {
      ...state.deps,
      async completeBatch() {
        return JSON.stringify({
          items: [
            { itemId: 'DQ-006', actionable: false },
            { itemId: 'SC-003', actionable: false },
            { itemId: 'REQ-004', actionable: false },
            { itemId: 'REQ-HEADER', actionable: false },
            {
              itemId: 'SC-004',
              actionable: true,
              requirementText: '供货周期：根据进度计划是否完整、节点是否明确进行评分。',
              complianceStatus: 'pending_decision',
              deviationType: 'clarification',
              riskLevel: 'medium',
              suggestedResponse: '需补充进度计划。',
              evidenceQuote: '',
            },
            {
              itemId: 'REQ-005',
              actionable: true,
              requirementText: '服务器须支持冗余电源。',
              complianceStatus: 'compliant',
              deviationType: 'none',
              riskLevel: 'low',
              suggestedResponse: '按证明响应。',
              evidenceQuote: '具备冗余电源产品。',
            },
            {
              itemId: 'DQ-001',
              actionable: true,
              complianceStatus: 'pending_decision',
              deviationType: 'clarification',
              riskLevel: 'blocking',
              suggestedResponse: '缺少企业证明。',
              evidenceQuote: '',
            },
          ],
        });
      },
    },
  );
  assert.equal(output.status, 'deviation_confirmed');
  const ids = state.row().tenderSpecJson.deviationMatrix?.items.map((item) => item.itemId) ?? [];
  assert.ok(ids.includes('SC-004'));
  assert.ok(ids.includes('REQ-005'));
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items.every((item) => item.complianceStatus === 'compliant'), true);
});

test('step 3 puts unresolved scoring items into the manual review', async () => {
  const withScore = project('generating_deviation', {
    ...spec,
    scoringMatrix: {
      items: [
        {
          itemId: 'SC-010',
          sectionId: 'sec-3',
          sectionTitle: '商务评分',
          sourceQuote: '每提供一份类似业绩得1分',
          item: '同类业绩',
          dimension: 'commercial',
          maxScore: 6,
          criteria: '每提供一份类似业绩得1分',
          matchStatus: 'not_retrieved',
          ragflowRefs: [],
        },
        {
          itemId: 'SC-011',
          sectionId: 'sec-3',
          sectionTitle: '商务评分',
          sourceQuote: '已有充分证明',
          item: '财务状况',
          dimension: 'commercial',
          maxScore: 3,
          criteria: '提供近三年审计报告',
          matchStatus: 'matched',
          ragflowRefs: [],
        },
      ],
    },
  });
  const state = harness(withScore);
  const output = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: true,
    },
    state.deps,
  );
  assert.equal(output.status, 'deviation_confirmed');
  const items = state.row().tenderSpecJson.deviationMatrix?.items ?? [];
  const score = items.find((item) => item.itemId === 'SC-010');
  assert.equal(score?.source, 'scoring');
  assert.equal(score?.complianceStatus, 'compliant');
  assert.match(score?.requirementSummary ?? '', /同类业绩/);
  assert.match(score?.requirementSummary ?? '', /满分6分/);
  assert.equal(items.some((item) => item.itemId === 'SC-011'), false);
});

test('step 3 does not invent a matrix before step 2 has clauses', async () => {
  const empty = project('generating_deviation', {
    ...spec,
    disqualificationRules: [],
    requirements: [],
  });
  const state = harness(empty);
  const output = await deviationReviewStep(
    {
      tenderId: 'tnd_step3',
      workflowRunId: 'run_step3',
      mode: 'manual',
      stopAfterStep3: true,
    },
    state.deps,
  );
  assert.equal(output.status, 'deviation_failed');
  assert.match(output.errorMessage ?? '', /步骤二/);
});

test('each pending item is chosen on its own and the matrix locks only after the last one', async () => {
  const item = (itemId: string) => ({
    itemId,
    source: 'requirement' as const,
    clauseRef: '采购需求',
    requirementSummary: `${itemId} 的招标要求`,
    companyCapabilitySummary: '知识库没有足够引用。',
    matchStatus: 'unverified' as const,
    complianceStatus: 'pending_decision' as const,
    deviationType: 'clarification' as const,
    riskLevel: 'medium' as const,
    suggestedResponse: '证据不足，需人工确认能否响应。',
    evidenceQuote: '',
    confirmStatus: 'unconfirmed' as const,
  });
  const waiting = project('awaiting_deviation_review');
  waiting.tenderSpecJson = {
    ...spec,
    deviationMatrix: {
      items: [item('REQ-001'), item('REQ-002')],
      summary: { total: 2, negativeCount: 0, pendingCount: 2, pendingIds: ['REQ-001', 'REQ-002'] },
    },
  };
  const state = harness(waiting);
  const input = {
    tenderId: 'tnd_step3',
    workflowRunId: 'run_step3',
    mode: 'manual' as const,
    stopAfterStep3: false,
  };
  const first = await deviationReviewStep(input, state.deps, {
    decision: 'approved',
    updatedItems: [{ itemId: 'REQ-001', complianceStatus: 'negative_deviation' }],
  });
  assert.equal(first.status, 'awaiting_deviation_review');
  assert.equal(state.row().parseStatus, 'awaiting_deviation_review');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.complianceStatus, 'negative_deviation');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.confirmStatus, 'unconfirmed');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[1]?.complianceStatus, 'pending_decision');

  const second = await deviationReviewStep(input, state.deps, {
    decision: 'approved',
    updatedItems: [{ itemId: 'REQ-002', complianceStatus: 'compliant', finalResponseStrategy: '按无偏离响应。' }],
  });
  assert.equal(second.status, 'deviation_confirmed');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.complianceStatus, 'negative_deviation');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[0]?.confirmStatus, 'confirmed');
  assert.equal(state.row().tenderSpecJson.deviationMatrix?.items[1]?.confirmStatus, 'confirmed');
});
