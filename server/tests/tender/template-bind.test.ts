import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmTailOrder } from '../../tender/template-bind-step';
import type { BidDeliverable, ProjectRow, TemplateSpec } from '../../tender/types';

test('确认文末顺序时，已有母版且没有人工切片也能保存', async () => {
  const spec: TemplateSpec = {
    templateVersion: 1,
    sourceType: 'tender_extracted',
    baseTemplateObjectKey: 'templates/tnd/deliv/base_v1.docx',
    bodyStartPdfPage: 1,
    sectionBlockMap: { 'tnd:power': 'BM_SEC_power' },
    requiredTables: [],
    slots: [
      {
        slotKey: 'BM_SEC_power',
        targetType: 'bookmark',
        targetLocator: 'BM_SEC_power',
        fillType: '整段',
        required: true,
        tailFallback: true,
        mappedSectionId: 'tnd:power',
        status: 'pending_confirmation',
      },
    ],
  };
  const technical: BidDeliverable = {
    deliverableId: 'deliv_vol2_technical',
    tabTitle: '第二册 技术方案',
    packageCode: 'VOL-2',
    volumeType: 'technical',
    isolationScope: { allowedSectionIds: [], forbiddenKeywords: [] },
    bodyStartPdfPage: 1,
    docVersion: 0,
    tabStatus: 'needs_check',
    docxObjectKey: null,
    sectionPages: {},
    checkReport: null,
    templateSpec: spec,
    templateReady: false,
    pendingSegments: [],
    lastError: '文末章节顺序还没确认',
  };
  let savedStatus = '';
  const project = {
    id: 'tnd',
    workflowRunId: 'run_1',
    parseStatus: 'awaiting_template_review',
    tenderSpecJson: { deliverables: [technical], pendingSegments: [] },
  } as unknown as ProjectRow;
  const result = await confirmTailOrder(
    { tenderId: 'tnd', workflowRunId: 'run_1', deliverableId: technical.deliverableId },
    {
      projects: {
        async get() {
          return project;
        },
        async markTemplatePhase(update) {
          savedStatus = update.status;
          const saved = update.deliverables[0];
          assert.equal(saved?.tabStatus, 'draft');
          assert.equal(saved?.templateReady, true);
          assert.equal(saved?.tailOrderConfirmed, true);
          assert.equal(saved?.templateSpec?.slots[0]?.status, 'ready');
          return true;
        },
      },
      storage: {
        async getObject() {
          return Buffer.from('');
        },
        async putObject() {
          return undefined;
        },
      },
    },
  );
  assert.equal(result.status, 'templates_ready');
  assert.equal(savedStatus, 'templates_ready');
});
