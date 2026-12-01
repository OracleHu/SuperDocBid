import assert from 'node:assert/strict';
import test from 'node:test';
import type { TenderEnv } from '../../tender/env';
import {
  generateSectionsStep,
  selectGenerationTargets,
  step5DraftObjectKey,
  type SectionStore,
} from '../../tender/generate-sections-step';
import { parseSectionRewrite } from '../../../shared/section-rewrite';
import {
  EMPTY_FORMAT_SPEC,
  type FlatSection,
  type OutlineNode,
  type ProjectSectionRow,
  type SectionDraftMeta,
  type SectionsSummary,
  type TenderSpecJson,
} from '../../tender/types';

const env = {
  summaryModel: { provider: 'none', baseURL: '', apiKey: '', model: '' },
  ragflow: { baseUrl: '', apiKey: '', cacheTtlMs: 0, timeoutMs: 1_000, topK: 3, minScore: 0.25 },
  step5: { timeoutMs: 5_000, concurrency: 2, maxRetries: 0, ragflowTopK: 8 },
} as TenderEnv;

function leaf(nodeId: string, title: string, volumeName: string, extras: Partial<OutlineNode> = {}): OutlineNode {
  return {
    nodeId,
    volumeName,
    sectionNumber: nodeId,
    title,
    sourceType: 'scoring_driven',
    writingGuidance: '写清楚响应。',
    mappedRequirementIds: [],
    mappedScoringIds: [],
    mappedDeviationIds: [],
    attachmentRefs: [],
    requiredTables: [],
    children: [],
    ...extras,
  };
}

function spec(): TenderSpecJson {
  const outline: OutlineNode[] = [
    {
      nodeId: 'VOL1',
      volumeName: '第一册 商务文件',
      sectionNumber: '1',
      title: '商务文件',
      sourceType: 'tender_mandated',
      writingGuidance: '按册组织。',
      mappedRequirementIds: [],
      mappedScoringIds: [],
      mappedDeviationIds: [],
      attachmentRefs: [],
      requiredTables: [],
      children: [
        leaf('CH1', '营业执照', '第一册 商务文件', {
          mappedRequirementIds: ['REQ-1'],
          attachmentRefs: [
            {
              refType: 'business_license',
              label: '营业执照',
              datasetId: 'ds',
              chunkId: 'lic-1',
              imageId: 'img-1',
              needsManualCheck: false,
            },
          ],
        }),
      ],
    },
    {
      nodeId: 'VOL2',
      volumeName: '第二册 技术方案',
      sectionNumber: '2',
      title: '技术方案',
      sourceType: 'scoring_driven',
      writingGuidance: '按册组织。',
      mappedRequirementIds: [],
      mappedScoringIds: [],
      mappedDeviationIds: [],
      attachmentRefs: [],
      requiredTables: [],
      children: [
        leaf('CH2', '系统总体架构设计', '第二册 技术方案', {
          mappedRequirementIds: ['REQ-1'],
          mappedScoringIds: ['SC-1'],
          mappedDeviationIds: ['DEV-1'],
        }),
      ],
    },
  ];
  return {
    projectMeta: { projectName: '机柜采购', tenderNo: null, bidDeadline: null, volumeHints: [] },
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
    requirements: [
      {
        requirementId: 'REQ-1',
        summary: '★支持双机热备',
        category: 'technical',
        matchStatus: 'deviation',
        sectionId: 'sec',
        sectionTitle: '需求',
        sourceQuote: '★双机热备',
        ragflowRefs: [],
      },
    ],
    deviationMatrix: {
      items: [
        {
          itemId: 'DEV-1',
          source: 'requirement',
          clauseRef: '3.1',
          requirementSummary: '双机热备',
          companyCapabilitySummary: '单机',
          matchStatus: 'deviation',
          complianceStatus: 'negative_deviation',
          deviationType: 'negative',
          riskLevel: 'high',
          suggestedResponse: '本项为负偏离，按单机供货并说明差异。',
          evidenceQuote: '',
          confirmStatus: 'confirmed',
          finalResponseStrategy: '本项为负偏离，按单机供货并说明差异。',
        },
      ],
      summary: { total: 1, negativeCount: 1, pendingCount: 0, pendingIds: [] },
    },
    bidOutline: outline,
  };
}

interface Memory {
  status: string;
  runId: string;
  spec: TenderSpecJson;
  sections: Map<string, ProjectSectionRow>;
  drafts: Array<{ sectionId: string; version: number; sourceType: string; markdown: string; meta: SectionDraftMeta }>;
  failedMessage?: string;
  summary?: SectionsSummary;
  objectKey?: string | null;
}

function memoryStore(initial: Memory): { projects: SectionStore; read: () => Memory } {
  const box = initial;
  const projects: SectionStore = {
    async get() {
      return { parseStatus: box.status, workflowRunId: box.runId, tenderSpecJson: box.spec };
    },
    async markProgress() {
      return;
    },
    async beginChainedSections(_tenderId, workflowRunId) {
      if (box.status !== 'outline_confirmed' || box.runId !== workflowRunId) {
        return false;
      }
      box.status = 'generating_sections';
      return true;
    },
    async syncProjectSections(_projectId, workflowRunId, sections: FlatSection[], targetSectionIds) {
      const selected = targetSectionIds === null ? null : new Set(targetSectionIds);
      for (const section of sections) {
        const current = box.sections.get(section.id);
        const regenerate = section.isLeaf && (selected === null || selected.has(section.id));
        box.sections.set(section.id, {
          id: section.id,
          projectId: _projectId,
          parentId: section.parentId,
          nodeId: section.nodeId,
          volumeName: section.volumeName,
          sectionNumber: section.sectionNumber,
          title: section.title,
          sortOrder: section.sortOrder,
          isLeaf: section.isLeaf,
          status: regenerate || !current ? 'pending' : current.status,
          currentDraftId: current?.currentDraftId ?? null,
          latestVersion: current?.latestVersion ?? null,
          wordCount: current?.wordCount ?? null,
          errorMessage: regenerate ? null : current?.errorMessage ?? null,
          workflowRunId,
          requiredTables: section.requiredTables,
        });
      }
    },
    async listProjectSections() {
      return [...box.sections.values()];
    },
    async markSectionGenerating(sectionId, _projectId, workflowRunId) {
      const row = box.sections.get(sectionId);
      if (row) {
        box.sections.set(sectionId, { ...row, status: 'generating', workflowRunId, errorMessage: null });
      }
    },
    async saveSectionDraft(update) {
      const row = box.sections.get(update.sectionId);
      if (!row) {
        return null;
      }
      const version = (row.latestVersion ?? 0) + 1;
      box.drafts.push({
        sectionId: update.sectionId,
        version,
        sourceType: update.sourceType,
        markdown: update.markdown,
        meta: update.meta,
      });
      box.sections.set(update.sectionId, {
        ...row,
        status: 'drafted',
        currentDraftId: update.draftId,
        latestVersion: version,
        wordCount: update.wordCount,
        workflowRunId: update.workflowRunId,
        errorMessage: null,
      });
      return { draftId: update.draftId, version };
    },
    async markSectionFailed(sectionId, _projectId, workflowRunId, message) {
      const row = box.sections.get(sectionId);
      if (row) {
        box.sections.set(sectionId, { ...row, status: 'failed', errorMessage: message, workflowRunId });
      }
    },
    async markSectionsDrafted(update) {
      if (box.status !== 'generating_sections' || box.runId !== update.workflowRunId) {
        return false;
      }
      box.status = 'sections_drafted';
      box.summary = update.summary;
      box.objectKey = update.objectKey;
      return true;
    },
    async markSectionsFailed(_tenderId, workflowRunId, message) {
      if (box.status !== 'generating_sections' || box.runId !== workflowRunId) {
        return false;
      }
      box.status = 'sections_failed';
      box.failedMessage = message;
      return true;
    },
  };
  return { projects, read: () => box };
}

const ragflow = {
  async listDatasets() {
    return [];
  },
  async retrieve() {
    return [];
  },
};

test('目录未锁定时不生成正文', async () => {
  const store = memoryStore({
    status: 'parsed',
    runId: 'run-1',
    spec: spec(),
    sections: new Map(),
    drafts: [],
  });
  const result = await generateSectionsStep(
    { tenderId: 'tnd_sec', workflowRunId: 'run-1', mode: 'chained' },
    { env, projects: store.projects, storage: { async putObject() {} }, ragflow },
  );
  assert.equal(result.status, 'skipped');
  assert.equal(store.read().drafts.length, 0);
});

test('串联生成叶子章节，保留偏离口径和证照锚点', async () => {
  const saved: { key?: string; body?: string } = {};
  const store = memoryStore({
    status: 'outline_confirmed',
    runId: 'run-1',
    spec: spec(),
    sections: new Map(),
    drafts: [],
  });
  const result = await generateSectionsStep(
    { tenderId: 'tnd_sec', workflowRunId: 'run-1', mode: 'chained' },
    {
      env,
      projects: store.projects,
      storage: {
        async putObject(key, body) {
          saved.key = key;
          saved.body = body.toString('utf8');
        },
      },
      ragflow,
    },
  );
  assert.equal(result.status, 'sections_drafted');
  assert.equal(saved.key, step5DraftObjectKey('tnd_sec'));
  assert.equal(store.read().drafts.length, 2);
  assert.equal(store.read().drafts.every((item) => item.sourceType === 'ai_step5_auto'), true);
  const architecture = store.read().drafts.find((item) => item.markdown.includes('系统总体架构设计'));
  assert.ok(architecture);
  assert.match(architecture.markdown, /本项为负偏离，按单机供货并说明差异/);
  assert.match(architecture.markdown, /★支持双机热备/);
  const license = store.read().drafts.find((item) => item.markdown.includes('营业执照'));
  assert.match(license?.markdown ?? '', /\{\{ATTACHMENT_REF:lic-1\}\}/);
  assert.equal(store.read().summary?.drafted, 2);
  assert.equal(store.read().summary?.failed, 0);
  assert.doesNotMatch(saved.body ?? '', /data:image/);
});

test('指定章节重写只追加该章新版本', async () => {
  const specJson = spec();
  const store = memoryStore({
    status: 'generating_sections',
    runId: 'run-2',
    spec: specJson,
    sections: new Map([
      [
        'tnd_sec:CH1',
        {
          id: 'tnd_sec:CH1',
          projectId: 'tnd_sec',
          parentId: 'tnd_sec:VOL1',
          nodeId: 'CH1',
          volumeName: '第一册 商务文件',
          sectionNumber: 'CH1',
          title: '营业执照',
          sortOrder: 1,
          isLeaf: true,
          status: 'drafted',
          currentDraftId: 'dft-old',
          latestVersion: 1,
          wordCount: 20,
          errorMessage: null,
          workflowRunId: 'run-1',
          requiredTables: [],
        },
      ],
    ]),
    drafts: [],
  });
  const result = await generateSectionsStep(
    { tenderId: 'tnd_sec', workflowRunId: 'run-2', mode: 'manual', sectionQuery: '《系统总体架构设计》' },
    { env, projects: store.projects, storage: { async putObject() {} }, ragflow },
  );
  assert.equal(result.status, 'sections_drafted');
  assert.equal(store.read().drafts.length, 1);
  assert.equal(store.read().drafts[0]?.sourceType, 'ai_step5_rerun');
  assert.equal(store.read().sections.get('tnd_sec:CH1')?.latestVersion, 1);
  assert.equal(store.read().sections.get('tnd_sec:CH2')?.latestVersion, 1);
  assert.equal(result.summary?.kept, 1);
});

test('模型结果不合法时改用目录底稿，并丢掉重复标题', async () => {
  const store = memoryStore({
    status: 'outline_confirmed',
    runId: 'run-1',
    spec: spec(),
    sections: new Map(),
    drafts: [],
  });
  const result = await generateSectionsStep(
    { tenderId: 'tnd_sec', workflowRunId: 'run-1', mode: 'chained' },
    {
      env: { ...env, summaryModel: { ...env.summaryModel, provider: 'deepseek' } },
      projects: store.projects,
      storage: { async putObject() {} },
      ragflow,
      completeSection: async (prompt) => {
        if (prompt.includes('系统总体架构设计')) {
          return '{"markdownContent":"# 系统总体架构设计\\n\\n按确认口径响应。","coveredRequirementIds":["REQ-1","GHOST"],"coveredScoringIds":["SC-1"],"usedAttachmentRefIds":[],"missingInfoHints":[]}';
        }
        return '不是 JSON';
      },
    },
  );
  assert.equal(result.status, 'sections_drafted');
  const architecture = store.read().drafts.find((item) => item.sectionId.endsWith('CH2'));
  assert.ok(architecture);
  assert.doesNotMatch(architecture.markdown, /^#\s*系统总体架构设计/);
  assert.deepEqual(architecture.meta.coveredRequirementIds, ['REQ-1']);
  assert.match(architecture.markdown, /负偏离/);
  assert.match(store.read().drafts.find((item) => item.sectionId.endsWith('CH1'))?.meta.missingInfoHints.join(' ') ?? '', /模型结果未通过校验/);
});

test('没被点名的章节不留表格，点名的偏离表和评分索引按原数据填', async () => {
  const base = spec();
  const chapter = base.bidOutline?.[1]?.children[0];
  if (chapter) {
    chapter.requiredTables = [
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
    ];
  }
  const store = memoryStore({
    status: 'outline_confirmed',
    runId: 'run-1',
    spec: base,
    sections: new Map(),
    drafts: [],
  });
  const result = await generateSectionsStep(
    { tenderId: 'tnd_sec', workflowRunId: 'run-1', mode: 'chained' },
    {
      env: { ...env, summaryModel: { ...env.summaryModel, provider: 'deepseek' } },
      projects: store.projects,
      storage: { async putObject() {} },
      ragflow,
      completeSection: async (prompt) => {
        if (prompt.includes('营业执照')) {
          assert.match(prompt, /未规定任何表格/);
          return '{"markdownContent":"| 随便 |\\n| --- |\\n| 造表 |","coveredRequirementIds":[],"coveredScoringIds":[],"usedAttachmentRefIds":[],"missingInfoHints":[]}';
        }
        return '{"markdownContent":"按确认口径写引导语。","coveredRequirementIds":["REQ-1"],"coveredScoringIds":["SC-1"],"usedAttachmentRefIds":[],"missingInfoHints":[]}';
      },
    },
  );
  assert.equal(result.status, 'sections_drafted');
  const license = store.read().drafts.find((item) => item.sectionId.endsWith('CH1'));
  assert.ok(license);
  assert.doesNotMatch(license.markdown, /造表/);
  assert.doesNotMatch(license.markdown, /\| --- \|/);
  assert.equal(license.meta.generatedTableCount, 0);
  const architecture = store.read().drafts.find((item) => item.sectionId.endsWith('CH2'));
  assert.ok(architecture);
  assert.match(architecture.markdown, /技术规格偏离表/);
  assert.match(architecture.markdown, /本项为负偏离，按单机供货并说明差异。/);
  assert.match(architecture.markdown, /详见 系统总体架构设计（第 \{\{PAGE_REF:tnd_sec:CH2\}\} 页）/);
  assert.equal(architecture.meta.generatedTableCount, 2);
  assert.deepEqual(architecture.meta.pageRefPlaceholders, ['{{PAGE_REF:tnd_sec:CH2}}']);
});

test('按书名、分册和编号选择章节', () => {
  const outline = spec().bidOutline ?? [];
  const quoted = selectGenerationTargets(outline, 'tnd_sec', { sectionQuery: '重写第二册第三章《系统总体架构设计》' });
  assert.equal(quoted.ok, true);
  if (quoted.ok) {
    assert.deepEqual(quoted.targets.map((item) => item.nodeId), ['CH2']);
  }
  const volume = selectGenerationTargets(outline, 'tnd_sec', { sectionQuery: '第一册' });
  assert.equal(volume.ok, true);
  if (volume.ok) {
    assert.deepEqual(volume.targets.map((item) => item.nodeId), ['CH1']);
  }
  const missing = selectGenerationTargets(outline, 'tnd_sec', { targetSectionIds: ['不存在'] });
  assert.equal(missing.ok, false);
});

test('重写说法只接整本或点名章节', () => {
  assert.equal(parseSectionRewrite('按确认好的目录结构，重新生成整本标书的正文草稿。').type, 'all');
  assert.deepEqual(parseSectionRewrite('重写《系统总体架构设计》'), {
    type: 'query',
    query: '《系统总体架构设计》',
  });
  assert.equal(parseSectionRewrite('帮我看看第三章写什么').type, 'none');
  assert.equal(parseSectionRewrite('重新生成一个摘要').type, 'none');
  assert.equal(parseSectionRewrite('重新生成当前选中的这一节').type, 'clarify');
});
