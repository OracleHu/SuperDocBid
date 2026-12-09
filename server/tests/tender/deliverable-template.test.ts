import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  DocVersionKeyConflictError,
  assignSegmentsToDeliverables,
  bindCustomUploadedTemplate,
  evaluateTemplateReadiness,
  fillMasterDocx,
  hasStep5MappingImpact,
  initDeliverableTemplates,
  normalizeDocVersionAndKey,
  prepareBatchExportDeliverables,
  stripNamedTables,
} from '../../tender/deliverable-template';
import { packageCodeOf, volumeTypeOf } from '../../tender/export-docx';
import type { BidDeliverable, OutlineNode, TemplateSpec } from '../../tender/types';

function node(nodeId: string, title: string): OutlineNode {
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
    children: [],
  };
}

function deliverable(partial: Partial<BidDeliverable> & Pick<BidDeliverable, 'deliverableId' | 'tabTitle'>): BidDeliverable {
  return {
    packageCode: '',
    volumeType: 'technical',
    isolationScope: { allowedSectionIds: [], forbiddenKeywords: [] },
    bodyStartPdfPage: 1,
    docVersion: 0,
    tabStatus: 'draft',
    docxObjectKey: null,
    sectionPages: {},
    checkReport: null,
    ...partial,
  };
}

test('package and volume titles stay on the tender volume, not the prose around it', () => {
  assert.equal(volumeTypeOf('技术服务费用'), 'technical');
  assert.equal(volumeTypeOf('第一册 报价文件'), 'price');
  assert.equal(packageCodeOf('第一包 商务文件', 0), 'PKG-1');
  assert.equal(packageCodeOf('投标文件包2', 0), 'PKG-2');
  assert.equal(packageCodeOf('说明里包含1处分包1要求', 3), 'VOL-4');
});

test('商务、技术和报价切片按册类归入对应母版', () => {
  const { assigned, unmatched } = assignSegmentsToDeliverables(
    [
      { id: 'biz', volumeTitle: '第一部分 商务部分' },
      { id: 'tech', volumeTitle: '第二部分 技术部分' },
      { id: 'price', volumeTitle: '第三部分 报价部分' },
    ],
    [
      { deliverableId: 'biz-doc', packageCode: 'VOL-1', title: '商务响应文件', volumeType: 'commercial' },
      { deliverableId: 'tech-doc', packageCode: 'VOL-2', title: '技术与服务方案', volumeType: 'technical' },
      { deliverableId: 'price-doc', packageCode: 'VOL-3', title: '报价文件', volumeType: 'price' },
    ],
  );
  assert.deepEqual(assigned.get('biz-doc')?.map((item) => item.id), ['biz']);
  assert.deepEqual(assigned.get('tech-doc')?.map((item) => item.id), ['tech']);
  assert.deepEqual(assigned.get('price-doc')?.map((item) => item.id), ['price']);
  assert.equal(unmatched.length, 0);
});

test('一整套投标文件格式套到每一册，对不上的其他切片仍不归册', () => {
  const { assigned, unmatched } = assignSegmentsToDeliverables(
    [{ id: 'format', volumeTitle: '第五部分 投标文件格式' }],
    [
      { deliverableId: 'biz-doc', packageCode: 'VOL-1', title: '商务响应分册', volumeType: 'commercial' },
      { deliverableId: 'tech-doc', packageCode: 'VOL-2', title: '技术方案分册', volumeType: 'technical' },
      { deliverableId: 'svc-doc', packageCode: 'VOL-3', title: '项目实施与服务分册', volumeType: 'technical' },
    ],
  );
  assert.deepEqual(assigned.get('tech-doc')?.map((item) => item.id), ['format']);
  assert.equal(assigned.get('biz-doc')?.length, 1);
  assert.equal(assigned.get('svc-doc')?.length, 1);
  assert.equal(unmatched.length, 0);
});

test('a segment is unmatched when two volumes could claim it', () => {
  const { assigned, unmatched } = assignSegmentsToDeliverables(
    [{ id: 'seg-tech', volumeTitle: '技术' }],
    [
      { deliverableId: 'a', title: '第一包技术标', volumeType: 'technical', packageCode: 'PKG-1' },
      { deliverableId: 'b', title: '第二包技术标', volumeType: 'technical', packageCode: 'PKG-2' },
    ],
  );
  assert.equal(unmatched.length, 1);
  assert.equal(assigned.get('a')?.length, 0);
  assert.equal(assigned.get('b')?.length, 0);
});

test('version 0 cannot keep an exported file pointer', () => {
  assert.throws(
    () => normalizeDocVersionAndKey({ docVersion: 2, docxObjectKey: 'tenders/a/final.docx' }, { docVersion: 0 }),
    DocVersionKeyConflictError,
  );
  assert.deepEqual(
    normalizeDocVersionAndKey({ docVersion: 2, docxObjectKey: 'keep.docx' }, {}),
    { docVersion: 2, docxObjectKey: 'keep.docx' },
  );
});

test('step 5 reruns only when section or column sets change', () => {
  const prev = { sectionMapKeys: ['a', 'b'], rosterColumns: ['姓名'], deviationColumns: ['条款'] };
  assert.equal(hasStep5MappingImpact(prev, { ...prev, sectionMapKeys: ['b', 'a'] }), false);
  assert.equal(hasStep5MappingImpact(prev, { ...prev, deviationColumns: ['条款', '说明'] }), true);
});

test('outline lock creates unready deliverables and a later ready template is kept', () => {
  const ready = deliverable({
    deliverableId: 'deliv_pkg-1_technical',
    tabTitle: '第1包 技术方案',
    packageCode: 'PKG-1',
    volumeType: 'technical',
    templateReady: true,
    templateSpec: {
      templateVersion: 1,
      sourceType: 'custom_uploaded',
      baseTemplateObjectKey: 'tenders/p/templates/deliv_pkg-1_technical/custom_v1.docx',
      bodyStartPdfPage: 1,
      sectionBlockMap: {},
      requiredTables: [],
      slots: [],
    },
  });
  const created = initDeliverableTemplates({
    projectId: 'p',
    outline: [node('tech', '第1包 技术方案')],
    existing: [ready],
    segments: [],
    formatFacts: { hasSubmissionSpec: false, hasRequiredTables: false, hasValidFormatDocx: false },
  });
  assert.equal(created.deliverables[0]?.templateReady, true);
  assert.equal(created.deliverables[0]?.templateSpec?.baseTemplateObjectKey?.includes('custom_v1'), true);
});

test('an unready custom template does not replace a ready master', () => {
  const current = deliverable({
    deliverableId: 'd1',
    tabTitle: '技术',
    templateReady: true,
    templateSpec: {
      templateVersion: 1,
      sourceType: 'custom_uploaded',
      baseTemplateObjectKey: 'master.docx',
      bodyStartPdfPage: 1,
      sectionBlockMap: {},
      requiredTables: [],
      slots: [],
    },
  });
  const incoming: TemplateSpec = {
    templateVersion: 2,
    sourceType: 'custom_uploaded',
    baseTemplateObjectKey: 'next.docx',
    bodyStartPdfPage: 1,
    sectionBlockMap: {},
    requiredTables: [],
    slots: [{
      slotKey: 'BODY',
      targetType: 'placeholder',
      targetLocator: 'BODY',
      fillType: '整段',
      required: true,
      status: 'pending_confirmation',
    }],
  };
  const kept = bindCustomUploadedTemplate(current, incoming);
  assert.equal(kept.templateSpec?.baseTemplateObjectKey, 'master.docx');
  assert.equal(kept.templateReady, true);
  assert.equal(evaluateTemplateReadiness(current).ready, true);
});

test('batch export keeps a legacy deliverable and skips one that is waiting for a template', () => {
  const legacy = deliverable({ deliverableId: 'old', tabTitle: '旧应答书' });
  const waiting = deliverable({
    deliverableId: 'new',
    tabTitle: '新技术',
    templateReady: false,
    tabStatus: 'awaiting_custom_template',
  });
  const prepared = prepareBatchExportDeliverables([legacy, waiting]);
  assert.deepEqual(prepared.ready.map((item) => item.deliverableId), ['old']);
  assert.deepEqual(prepared.skipped.map((item) => item.deliverableId), ['new']);
});

test('master fill keeps the template and does not pick the first choice', async () => {
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document><w:t>{{SLOT:BODY}}</w:t><w:t>{{SLOT:CHOICE}}</w:t><w:t>偏离表</w:t></w:document>');
  const master = await zip.generateAsync({ type: 'nodebuffer' });
  const filled = await fillMasterDocx(master, {
    templateVersion: 1,
    sourceType: 'custom_uploaded',
    baseTemplateObjectKey: 'master.docx',
    bodyStartPdfPage: 1,
    sectionBlockMap: {},
    requiredTables: [{ tableId: 'dev', title: '偏离表', columns: ['条款'] }],
    slots: [
      {
        slotKey: 'BODY',
        targetType: 'placeholder',
        targetLocator: 'BODY',
        fillType: '整段',
        required: true,
        status: 'ready',
        mappedSectionId: 'sec-1',
      },
      {
        slotKey: 'CHOICE',
        targetType: 'choice_group',
        targetLocator: 'CHOICE',
        fillType: '二选一',
        required: false,
        status: 'pending_confirmation',
        options: ['满足', '不满足'],
      },
    ],
  }, [{
    sectionId: 'sec-1',
    nodeId: 'sec-1',
    title: '响应',
    markdown: '正文说明\n\n偏离表\n| 条款 | 响应 |\n| --- | --- |\n| 电源 | 满足 |',
  }]);
  const xml = await JSZip.loadAsync(filled.docx).then((loaded) => loaded.file('word/document.xml')?.async('string'));
  assert.match(xml ?? '', /正文说明/);
  assert.equal((xml ?? '').includes('| 条款 |'), false);
  assert.match(xml ?? '', /\{\{SLOT:CHOICE\}\}/);
  assert.equal(filled.choiceWarnings.length, 1);
  assert.equal(stripNamedTables('偏离表\n| 条款 |', ['偏离表']).includes('|'), false);
});
