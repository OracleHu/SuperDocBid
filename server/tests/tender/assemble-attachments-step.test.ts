import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptUploadedAttachment,
  assembleAttachmentsStep,
  collectAttachmentTasks,
  readImageMeta,
} from '../../tender/assemble-attachments-step';
import type { TenderEnv } from '../../tender/env';
import {
  EMPTY_FORMAT_SPEC,
  EMPTY_SCORING_MATRIX,
  type AttachmentAssemblySummary,
  type OutlineNode,
  type ProjectRow,
  type TenderSpecJson,
} from '../../tender/types';

const env = {
  step6: { concurrency: 2, timeoutMs: 1_000, minImageDimensionPx: 400 },
} as TenderEnv;

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  bytes[0] = 0x89;
  bytes.write('PNG', 1, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function licenseNode(): OutlineNode {
  return {
    nodeId: 'vol-1',
    sectionNumber: '1',
    title: '资格文件',
    sourceType: 'tender_mandated',
    writingGuidance: '',
    mappedRequirementIds: [],
    mappedScoringIds: [],
    mappedDeviationIds: [],
    attachmentRefs: [
      {
        refType: 'business_license',
        label: '营业执照',
        datasetId: 'ds-1',
        chunkId: 'ch-1',
        imageId: 'img-license',
        needsManualCheck: false,
      },
      {
        refType: 'legal_id_card',
        label: '法人身份证',
        datasetId: 'ds-1',
        chunkId: 'ch-2',
        needsManualCheck: true,
      },
    ],
    children: [],
  };
}

function spec(): TenderSpecJson {
  return {
    projectMeta: { projectName: '数字机柜采购', tenderNo: null, bidDeadline: null, volumeHints: [] },
    disqualificationClauses: [],
    sections: [],
    disqualificationRules: [],
    formatSpec: EMPTY_FORMAT_SPEC,
    scoringMatrix: EMPTY_SCORING_MATRIX,
    requirements: [],
    bidOutline: [licenseNode()],
  };
}

function project(status: ProjectRow['parseStatus'] = 'assembling_attachments'): ProjectRow {
  return {
    id: 'tnd_step6',
    projectName: '数字机柜采购',
    tenderNo: null,
    deadline: null,
    originalFilename: '招标.docx',
    originalObjectKey: 'tenders/tnd_step6/original/招标.docx',
    parsedObjectKey: 'tenders/tnd_step6/parsed/docling.md',
    sourceFileSha256: null,
    fileSize: 10,
    parseStatus: status,
    errorCode: null,
    errorMessage: null,
    tenderSpecJson: spec(),
    runProgress: null,
    workflowRunId: 'run_step6',
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  };
}

test('png header reports pixel size', () => {
  assert.deepEqual(readImageMeta(png(800, 600)), {
    mimeType: 'image/png',
    ext: 'png',
    widthPx: 800,
    heightPx: 600,
  });
  assert.equal(collectAttachmentTasks(spec()).map((item) => item.title).join(','), '营业执照,法人身份证');
});

test('step 6 stores a clear license and marks a missing mandatory card', async () => {
  let row = project();
  const objects = new Map<string, Buffer>();
  const fetched: string[] = [];
  const output = await assembleAttachmentsStep(
    { tenderId: row.id, workflowRunId: 'run_step6', mode: 'manual' },
    {
      env,
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedAssemble() {
          return false;
        },
        async beginManualAssemble() {
          throw new Error('manual claim already happened');
        },
        async markAttachmentsReady(update) {
          row = { ...row, parseStatus: 'attachments_ready', tenderSpecJson: { ...row.tenderSpecJson, attachmentAssembly: update.attachmentAssembly } };
          return true;
        },
        async markAttachmentsFailed() {
          throw new Error('should not fail the step');
        },
        async saveAttachmentAssembly() {
          return false;
        },
      },
      storage: {
        async putObject(key, body) {
          objects.set(key, body);
        },
        async exists() {
          return false;
        },
      },
      ragflow: {
        async fetchImage(imageId) {
          fetched.push(imageId);
          return png(800, 600);
        },
        async retrieve() {
          return [];
        },
      },
      now: () => '2026-11-30T02:00:00.000Z',
    },
  );

  assert.equal(output.status, 'attachments_ready');
  assert.deepEqual(fetched, ['img-license']);
  assert.equal(output.summary?.readyCount, 1);
  assert.equal(output.summary?.missingCount, 1);
  assert.equal(output.summary?.items[1]?.warnings[0], '缺少必备证照，需人工上传补充');
  assert.equal(objects.has('tenders/tnd_step6/attachments/att-vol-1-img-license.png'), true);
  assert.equal(row.parseStatus, 'attachments_ready');
});

test('a small image is kept and marked for review, and a ready file is reused', async () => {
  const ready = {
    refId: 'att-vol-1-img-license',
    docType: 'business_license',
    title: '营业执照',
    targetSectionIds: ['vol-1'],
    isMandatory: true,
    sourceImageId: 'img-license',
    sourceDatasetId: 'ds-1',
    status: 'ready' as const,
    objectKey: 'tenders/tnd_step6/attachments/att-vol-1-img-license.png',
    mimeType: 'image/png',
    widthPx: 800,
    heightPx: 600,
    fileSizeBytes: 24,
    caption: '营业执照',
    warnings: [],
    updatedAt: '2026-11-29T00:00:00.000Z',
  };
  let row = project();
  row = {
    ...row,
    tenderSpecJson: {
      ...row.tenderSpecJson,
      bidOutline: [{
        ...licenseNode(),
        attachmentRefs: [licenseNode().attachmentRefs[0]!],
      }],
      attachmentAssembly: {
        totalCount: 1,
        readyCount: 1,
        missingCount: 0,
        needsCheckCount: 0,
        failedCount: 0,
        items: [ready],
        assembledAt: ready.updatedAt,
      },
    },
  };
  let fetches = 0;
  const reused = await assembleAttachmentsStep(
    { tenderId: row.id, workflowRunId: 'run_step6', mode: 'manual' },
    {
      env,
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedAssemble() {
          return false;
        },
        async beginManualAssemble() {
          return false;
        },
        async markAttachmentsReady(update) {
          row = { ...row, tenderSpecJson: { ...row.tenderSpecJson, attachmentAssembly: update.attachmentAssembly } };
          return true;
        },
        async markAttachmentsFailed() {
          return undefined;
        },
        async saveAttachmentAssembly() {
          return false;
        },
      },
      storage: {
        async putObject() {
          throw new Error('should reuse');
        },
        async exists() {
          return true;
        },
      },
      ragflow: {
        async fetchImage() {
          fetches += 1;
          return png(10, 10);
        },
        async retrieve() {
          return [];
        },
      },
    },
  );
  assert.equal(fetches, 0);
  assert.equal(reused.summary?.items[0]?.status, 'ready');

  row = {
    ...project(),
    tenderSpecJson: {
      ...spec(),
      bidOutline: [{
        ...licenseNode(),
        attachmentRefs: [{ ...licenseNode().attachmentRefs[0]!, imageId: 'img-small' }],
      }],
    },
  };
  const blurry = await assembleAttachmentsStep(
    { tenderId: row.id, workflowRunId: 'run_step6', mode: 'manual' },
    {
      env,
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedAssemble() {
          return false;
        },
        async beginManualAssemble() {
          return false;
        },
        async markAttachmentsReady(update) {
          row = { ...row, parseStatus: 'attachments_ready', tenderSpecJson: { ...row.tenderSpecJson, attachmentAssembly: update.attachmentAssembly } };
          return true;
        },
        async markAttachmentsFailed() {
          return undefined;
        },
        async saveAttachmentAssembly(update) {
          row = { ...row, tenderSpecJson: { ...row.tenderSpecJson, attachmentAssembly: update.attachmentAssembly } };
          return true;
        },
      },
      storage: {
        async putObject() {
          return undefined;
        },
        async exists() {
          return false;
        },
      },
      ragflow: {
        async fetchImage() {
          return png(120, 80);
        },
        async retrieve() {
          return [];
        },
      },
    },
  );
  assert.equal(blurry.summary?.needsCheckCount, 1);
  const uploaded = await acceptUploadedAttachment(
    { tenderId: row.id, refId: blurry.summary?.items[0]?.refId ?? '', bytes: png(900, 700) },
    {
      env,
      projects: {
        async get() {
          return row;
        },
        async saveAttachmentAssembly(update: {
          tenderId: string;
          workflowRunId: string;
          attachmentAssembly: AttachmentAssemblySummary;
        }) {
          row = { ...row, tenderSpecJson: { ...row.tenderSpecJson, attachmentAssembly: update.attachmentAssembly } };
          return true;
        },
      } as never,
      storage: {
        async putObject() {
          return undefined;
        },
      } as never,
    },
  );
  assert.equal(uploaded.summary?.items[0]?.status, 'ready');
  assert.equal(uploaded.summary?.items[0]?.widthPx, 900);
});

test('step 6 does not start when the directory is not locked for this run', async () => {
  const output = await assembleAttachmentsStep(
    { tenderId: 'tnd_step6', workflowRunId: 'run_step6', mode: 'manual' },
    {
      env,
      projects: {
        async get() {
          return project('outline_confirmed');
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedAssemble() {
          return false;
        },
        async beginManualAssemble() {
          return false;
        },
        async markAttachmentsReady() {
          throw new Error('should not finish');
        },
        async markAttachmentsFailed() {
          throw new Error('should not fail');
        },
        async saveAttachmentAssembly() {
          return false;
        },
      },
      storage: {
        async putObject() {
          return undefined;
        },
        async exists() {
          return false;
        },
      },
      ragflow: {
        async fetchImage() {
          return png(800, 600);
        },
        async retrieve() {
          return [];
        },
      },
    },
  );
  assert.equal(output.status, 'skipped');
});
