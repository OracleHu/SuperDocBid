import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  backfillPageRefs,
  buildBidDocx,
  buildCheckReport,
  displayPage,
  planDeliverables,
} from '../../tender/export-docx';
import { exportBidStep } from '../../tender/export-bid-step';
import type { TenderEnv } from '../../tender/env';
import { EMPTY_FORMAT_SPEC, EMPTY_SCORING_MATRIX, type OutlineNode, type ProjectRow, type TenderSpecJson } from '../../tender/types';

const env = { step7: { timeoutMs: 1_000, sofficeBin: 'soffice' } } as TenderEnv;

function node(nodeId: string, title: string, children: OutlineNode[] = []): OutlineNode {
  return {
    nodeId,
    title,
    sectionNumber: '',
    sourceType: 'tender_mandated',
    writingGuidance: '',
    mappedRequirementIds: [],
    mappedScoringIds: [],
    mappedDeviationIds: [],
    attachmentRefs: [],
    children,
  };
}

test('page offset and docx backfill keep the draft placeholder out of the calculation', async () => {
  assert.equal(displayPage(6, 5), 2);
  assert.equal(displayPage(1, 1), 1);
  const source = '详见 {{PAGE_REF:tnd_step7:tech-body}}，另有 {{PAGE_REF:missing}}。';
  const built = await buildBidDocx([
    { sectionId: 'tnd_step7:tech-body', nodeId: 'tech-body', title: '冗余电源', level: 2, markdown: source },
  ], []);
  const zip = await JSZip.loadAsync(built.docx);
  const xml = await zip.file('word/document.xml')?.async('string');
  assert.match(xml ?? '', /_SEC_/);
  assert.match(xml ?? '', /PAGE_REF:tnd_step7:tech-body/);
  const filled = backfillPageRefs(xml ?? '', { 'tnd_step7:tech-body': 8 });
  assert.match(filled.xml, /详见 8/);
  assert.deepEqual(filled.unresolved, ['missing']);
  assert.equal(source.includes('{{PAGE_REF:tnd_step7:tech-body}}'), true);
});

test('another package marker is an isolation error and a lone page placeholder is only a warning', () => {
  const plans = planDeliverables([
    node('tech', '包1 技术应答书', [node('tech-body', '冗余电源')]),
    node('biz', '包2 商务应答书', [node('biz-body', '报价说明')]),
  ], 'tnd_step7', new Map([
    ['tnd_step7:tech-body', '服务器须支持冗余电源。正文误写入包2 商务应答书。'],
    ['tnd_step7:biz-body', '投标人须提供近三年业绩。'],
  ]));
  const technical = plans.find((item) => item.volumeType === 'technical');
  assert.ok(technical);
  assert.equal(technical?.forbiddenKeywords.includes('包2 商务应答书'), true);
  const report = buildCheckReport({
    mode: 'batch_export',
    checkedAt: '2026-12-01T00:00:00.000Z',
    text: technical?.sections.map((section) => section.markdown).join('\n') ?? '',
    unresolved: ['tnd_step7:tech-body'],
    forbiddenKeywords: technical?.forbiddenKeywords ?? [],
    attachments: [],
    sectionNodeIds: technical?.sections.map((section) => section.nodeId) ?? [],
    deviations: [],
  });
  assert.equal(report.passed, false);
  assert.equal(report.findings.some((item) => item.code === 'ISOLATION_BREACH'), true);
  assert.equal(report.findings.some((item) => item.code === 'PAGE_REF_UNRESOLVED'), true);
});

test('batch export completes with warnings and does not rewrite the draft', async () => {
  const markdown = '详见 {{PAGE_REF:tnd_step7:tech-body}}。';
  let row = project();
  const objects = new Map<string, Buffer>();
  const output = await exportBidStep(
    { tenderId: row.id, workflowRunId: 'run_step7', mode: 'manual', exportMode: 'batch_export' },
    {
      env,
      now: () => '2026-12-01T09:00:00.000Z',
      async renderPages() {
        return { 'tnd_step7:tech-body': 4 };
      },
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExport() {
          return false;
        },
        async listLatestDrafts() {
          return [{ sectionId: 'tnd_step7:tech-body', nodeId: 'tech-body', title: '冗余电源', markdown, version: 1 }];
        },
        async markExportCompleted(update) {
          row = { ...row, parseStatus: 'completed', tenderSpecJson: { ...row.tenderSpecJson, deliverables: update.deliverables, exportBatch: update.exportBatch } };
          return true;
        },
        async markExportFailed() {
          row = { ...row, parseStatus: 'export_failed' };
        },
        async holdBatchExport() {
          return false;
        },
        async saveDeliverables() {
          return false;
        },
      },
      storage: {
        async putObject(key, body) {
          objects.set(key, body);
        },
        async getObject(key) {
          const body = objects.get(key);
          if (!body) {
            throw new Error('missing');
          }
          return body;
        },
      },
    },
  );

  assert.equal(output.status, 'completed');
  assert.equal(row.parseStatus, 'completed');
  assert.equal(markdown, '详见 {{PAGE_REF:tnd_step7:tech-body}}。');
  const deliverable = output.deliverables?.[0];
  assert.equal(deliverable?.tabStatus, 'passed');
  assert.equal(deliverable?.sectionPages['tnd_step7:tech-body'], 4);
  const docx = objects.get(deliverable?.docxObjectKey ?? '');
  const xml = await JSZip.loadAsync(docx ?? Buffer.alloc(0)).then((zip) => zip.file('word/document.xml')?.async('string'));
  assert.match(xml ?? '', /详见 4/);
  assert.equal((xml ?? '').includes('{{PAGE_REF:'), false);
  assert.equal(objects.has(row.tenderSpecJson.exportBatch?.manifestObjectKey ?? ''), true);
});

test('a single document check does not render again', async () => {
  let rendered = 0;
  const row = project('completed');
  row.tenderSpecJson.deliverables = [{
    deliverableId: 'deliv_pkg-1_technical',
    tabTitle: '包1 技术应答书',
    packageCode: 'PKG-1',
    volumeType: 'technical',
    isolationScope: { allowedSectionIds: ['tnd_step7:tech-body'], forbiddenKeywords: [] },
    bodyStartPdfPage: 1,
    docVersion: 2,
    tabStatus: 'passed',
    docxObjectKey: 'tenders/tnd_step7/deliverables/deliv_pkg-1_technical/v2/final.docx',
    sectionPages: {},
    checkReport: null,
  }];
  const output = await exportBidStep(
    {
      tenderId: row.id,
      workflowRunId: 'run_step7',
      mode: 'manual',
      exportMode: 'single_doc_check_only',
      deliverableId: 'deliv_pkg-1_technical',
    },
    {
      env,
      now: () => '2026-12-01T09:00:00.000Z',
      async renderPages() {
        rendered += 1;
        return {};
      },
      projects: {
        async get() {
          return row;
        },
        async markProgress() {
          return undefined;
        },
        async beginChainedExport() {
          return false;
        },
        async listLatestDrafts() {
          return [{ sectionId: 'tnd_step7:tech-body', nodeId: 'tech-body', title: '冗余电源', markdown: '正文', version: 1 }];
        },
        async markExportCompleted() {
          return false;
        },
        async markExportFailed() {
          return undefined;
        },
        async holdBatchExport() {
          return false;
        },
        async saveDeliverables(update) {
          row.tenderSpecJson.deliverables = update.deliverables;
          return true;
        },
      },
      storage: {
        async putObject() {
          return undefined;
        },
        async getObject() {
          const built = await buildBidDocx([{ sectionId: 'tnd_step7:tech-body', nodeId: 'tech-body', title: '冗余电源', level: 2, markdown: '正文' }], []);
          return built.docx;
        },
      },
    },
  );
  assert.equal(rendered, 0);
  assert.equal(output.status, 'completed');
  assert.equal(row.parseStatus, 'completed');
  assert.equal(output.deliverables?.[0]?.docVersion, 2);
});

function project(status: ProjectRow['parseStatus'] = 'exporting_bid'): ProjectRow {
  const spec: TenderSpecJson = {
    projectMeta: { projectName: '数字机柜采购', tenderNo: null, bidDeadline: null, volumeHints: [] },
    disqualificationClauses: [],
    sections: [],
    disqualificationRules: [],
    formatSpec: EMPTY_FORMAT_SPEC,
    scoringMatrix: EMPTY_SCORING_MATRIX,
    requirements: [],
    bidOutline: [node('tech', '包1 技术应答书', [node('tech-body', '冗余电源')])],
  };
  return {
    id: 'tnd_step7',
    projectName: '数字机柜采购',
    tenderNo: null,
    deadline: null,
    originalFilename: '招标.docx',
    originalObjectKey: 'tenders/tnd_step7/original/招标.docx',
    parsedObjectKey: 'tenders/tnd_step7/parsed/docling.md',
    sourceFileSha256: null,
    fileSize: 10,
    parseStatus: status,
    errorCode: null,
    errorMessage: null,
    tenderSpecJson: spec,
    runProgress: null,
    workflowRunId: 'run_step7',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}
