import assert from 'node:assert/strict';
import test from 'node:test';
import { runFromExtract } from '../../tender/continue-workflow';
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
  step3: { timeoutMs: 5_000, batchSize: 15, concurrency: 2 },
  ragflow: { baseUrl: '', apiKey: '', cacheTtlMs: 0, timeoutMs: 1_000, topK: 3, minScore: 0.25 },
} as TenderEnv;

function project(): ProjectRow {
  return {
    id: 'tnd_chain',
    projectName: null,
    tenderNo: null,
    deadline: null,
    originalFilename: '招标.pdf',
    originalObjectKey: 'tenders/tnd_chain/original/招标.pdf',
    parsedObjectKey: 'tenders/tnd_chain/parsed/docling.md',
    sourceFileSha256: null,
    fileSize: 10,
    parseStatus: 'parsed',
    errorCode: null,
    errorMessage: null,
    tenderSpecJson: structuredClone(spec),
    runProgress: null,
    workflowRunId: 'run_chain',
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  };
}

test('chained extract continues into the deviation draft', async () => {
  let row = project();
  let deviationStarts = 0;
  await runFromExtract(
    {
      tenderId: row.id,
      workflowRunId: row.workflowRunId ?? '',
      parsedObjectKey: row.parsedObjectKey ?? '',
      mode: 'chained',
      stopAfterStep2: false,
    },
    {
      extract: {
        env,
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
              tenderSpecJson: {
                ...row.tenderSpecJson,
                disqualificationRules: update.disqualificationRules,
                scoringMatrix: update.scoringMatrix,
                formatSpec: update.formatSpec,
                requirements: update.requirements,
              },
            };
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
      deviation: {
        env,
        projects: {
          async get() {
            return row;
          },
          async markProgress() {
            return undefined;
          },
          async beginChainedDeviation() {
            deviationStarts += 1;
            if (row.parseStatus !== 'requirements_extracted') {
              return false;
            }
            row = { ...row, parseStatus: 'generating_deviation' };
            return true;
          },
          async markDeviationAwaiting() {
            row = { ...row, parseStatus: 'awaiting_deviation_review' };
            return true;
          },
          async saveAwaitingDeviation() {
            return true;
          },
          async confirmDeviation() {
            return false;
          },
          async abortDeviation() {
            return false;
          },
          async markDeviationFailed() {
            row = { ...row, parseStatus: 'deviation_failed' };
          },
        },
        storage: {
          async putObject() {
            return undefined;
          },
        },
      },
    },
  );

  assert.equal(deviationStarts, 1);
  assert.equal(row.parseStatus, 'awaiting_deviation_review');
});

test('stopping after step 2 does not start the deviation draft', async () => {
  let row = project();
  let deviationStarts = 0;
  await runFromExtract(
    {
      tenderId: row.id,
      workflowRunId: row.workflowRunId ?? '',
      parsedObjectKey: row.parsedObjectKey ?? '',
      mode: 'manual',
      stopAfterStep2: true,
    },
    {
      extract: {
        env,
        projects: {
          async get() {
            return { ...row, parseStatus: 'extracting_requirements' };
          },
          async markProgress() {
            return undefined;
          },
          async beginChainedExtract() {
            return false;
          },
          async markRequirementsExtracted(update) {
            row = {
              ...row,
              parseStatus: 'requirements_extracted',
              tenderSpecJson: {
                ...row.tenderSpecJson,
                requirements: update.requirements,
                disqualificationRules: update.disqualificationRules,
              },
            };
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
      deviation: {
        env,
        projects: {
          async get() {
            return row;
          },
          async markProgress() {
            return undefined;
          },
          async beginChainedDeviation() {
            deviationStarts += 1;
            return false;
          },
          async markDeviationAwaiting() {
            return false;
          },
          async saveAwaitingDeviation() {
            return false;
          },
          async confirmDeviation() {
            return false;
          },
          async abortDeviation() {
            return false;
          },
          async markDeviationFailed() {
            return undefined;
          },
        },
        storage: {
          async putObject() {
            return undefined;
          },
        },
      },
    },
  );

  assert.equal(deviationStarts, 0);
  assert.equal(row.parseStatus, 'requirements_extracted');
});
