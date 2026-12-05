/** 覆盖：新上传校验、对象存储补偿、Docling 重试、摘要兜底和 Step 1 状态回写。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DoclingClient } from '../../tender/docling';
import { checkTenderFile, originalObjectKey, parsedObjectKey } from '../../tender/file-check';
import { createTenderId, createWorkflowRunId } from '../../tender/ids';
import { parseTenderStep } from '../../tender/parse-tender-step';
import {
  appendReasoningText,
  buildExtractionView,
  buildFallbackSummary,
  calibrateSections,
  sectionsFromHeadings,
} from '../../tender/summary';
import type { TenderEnv } from '../../tender/env';
import { EMPTY_FORMAT_SPEC, EMPTY_SCORING_MATRIX, type ParseTenderInput, type ProjectRow, type RunProgress, type TenderSpecJson } from '../../tender/types';
import { acceptTenderUpload } from '../../tender/upload-service';
import { modelFailureNotice } from '../../../shared/failure-notices';

const now = new Date('2026-11-24T01:02:03Z');
const emptySpec: TenderSpecJson = {
  projectMeta: {
    projectName: null,
    tenderNo: null,
    bidDeadline: null,
    volumeHints: [],
  },
  disqualificationClauses: [],
  sections: [],
  disqualificationRules: [],
  formatSpec: EMPTY_FORMAT_SPEC,
  scoringMatrix: EMPTY_SCORING_MATRIX,
  requirements: [],
};

function pdfBytes(): Buffer {
  return Buffer.from('%PDF-1.7\n1 0 obj\nendobj\n');
}

function docxBytes(): Buffer {
  return Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
}

test('ids stay within the documented alphabet', () => {
  assert.match(createTenderId(now, 'x7k2m9'), /^tnd_20261124_x7k2m9$/);
  assert.match(createWorkflowRunId(now, '4m9p2x'), /^run_20261124_4m9p2x$/);
});

test('file check accepts a DOCX header and rejects PDF and anything else', () => {
  const docx = checkTenderFile('标书.docx', docxBytes(), 25);
  assert.equal(docx.extension, '.docx');
  assert.equal(docx.safeName, '标书.docx');
  assert.equal(originalObjectKey('tnd_20261124_x7k2m9', docx.safeName),
    'tenders/tnd_20261124_x7k2m9/original/标书.docx');

  assert.throws(() => checkTenderFile('招标 文件.pdf', pdfBytes(), 25), /仅支持 \.docx/);
  assert.throws(() => checkTenderFile('notes.txt', pdfBytes(), 25), /仅支持/);
  assert.throws(() => checkTenderFile('empty.docx', Buffer.alloc(0), 25), /空的/);
  assert.throws(() => checkTenderFile('bad.docx', Buffer.from('hello'), 25), /文件头无效/);
});

test('Docling retries transient HTTP 503 and reads md_content', async () => {
  let calls = 0;
  const client = new DoclingClient({
    baseUrl: 'http://docling.test',
    convertPath: '/v1/convert/file',
    timeoutMs: 1000,
    maxRetries: 2,
    baseDelayMs: 0,
    jitterMs: 0,
    outputFormat: 'md',
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) {
        return new Response('busy', { status: 503 });
      }
      return new Response(
        JSON.stringify({ document: { md_content: '# 第一章\n正文' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const result = await client.convertToMarkdown({
    fileBuffer: pdfBytes(),
    filename: 'tender.pdf',
  });
  assert.equal(calls, 3);
  assert.match(result.markdown, /第一章/);
});

test('Docling does not retry a corrupted file', async () => {
  let calls = 0;
  const client = new DoclingClient({
    baseUrl: 'http://docling.test',
    convertPath: '/v1/convert/file',
    timeoutMs: 1000,
    maxRetries: 2,
    baseDelayMs: 0,
    jitterMs: 0,
    outputFormat: 'md',
    fetchImpl: async () => {
      calls += 1;
      return new Response('encrypted', { status: 422 });
    },
  });

  await assert.rejects(
    () => client.convertToMarkdown({ fileBuffer: pdfBytes(), filename: 'tender.pdf' }),
    /文件无法解析/,
  );
  assert.equal(calls, 1);
});

test('heading fallback numbers sections and marks tables', () => {
  const markdown = ['# 第一章 投标人须知', '说明', '## 1.1 废标条款', '| 项 | 值 |', '|---|---|', '# 第二章'].join('\n');
  const sections = sectionsFromHeadings(markdown);
  assert.equal(sections[0]?.sectionId, 'sec-1');
  assert.equal(sections[1]?.sectionId, 'sec-1.1');
  assert.equal(sections[1]?.hasTables, true);
  assert.equal(sections[2]?.sectionId, 'sec-2');
  assert.match(buildExtractionView(markdown), /废标条款/);

  const calibrated = calibrateSections(
    [{ sectionId: 'bad', title: '第二章', level: 9, startLine: 999 }],
    markdown,
  );
  assert.equal(calibrated[0]?.startLine, 6);
  assert.equal(calibrated[0]?.level, 1);
  assert.equal(buildFallbackSummary(markdown).volumeHints.length, 0);
});

test('invalid upload does not touch the database or object storage', async () => {
  let inserts = 0;
  let puts = 0;
  await assert.rejects(
    () =>
      acceptTenderUpload(
        { filename: 'bad.docx', bytes: Buffer.from('hello') },
        {
          projects: {
            async ensureSchema() {},
            async insertUploading() {
              inserts += 1;
            },
            async deleteById() {},
            async markParsing() {},
          },
          storage: {
            async ensureBucket() {},
            async putObject() {
              puts += 1;
            },
            async deleteObject() {},
          },
          trigger() {},
          maxMb: 25,
        },
      ),
    /文件头无效/,
  );
  assert.equal(inserts, 0);
  assert.equal(puts, 0);
});

test('storage failure removes the project row', async () => {
  const deleted: string[] = [];
  await assert.rejects(
    () =>
      acceptTenderUpload(
        { filename: '招标.docx', bytes: docxBytes() },
        {
          projects: {
            async ensureSchema() {},
            async insertUploading() {},
            async deleteById(id: string) {
              deleted.push(id);
            },
            async markParsing() {
              throw new Error('should not mark parsing');
            },
          },
          storage: {
            async ensureBucket() {},
            async putObject() {
              throw new Error('s3 down');
            },
            async deleteObject() {},
          },
          trigger() {
            throw new Error('should not trigger');
          },
          maxMb: 25,
          now: () => now,
          newTenderId: () => 'tnd_20261124_x7k2m9',
        },
      ),
    /写入对象存储失败/,
  );
  assert.deepEqual(deleted, ['tnd_20261124_x7k2m9']);
});

test('successful upload returns parsing and triggers step 1 asynchronously', async () => {
  const triggered: ParseTenderInput[] = [];
  const result = await acceptTenderUpload(
    { filename: '招标.docx', bytes: docxBytes() },
    {
      projects: {
        async ensureSchema() {},
        async insertUploading() {},
        async deleteById() {},
        async markParsing() {},
      },
      storage: {
        async ensureBucket() {},
        async putObject() {},
        async deleteObject() {},
      },
      trigger(input) {
        triggered.push(input);
      },
      maxMb: 25,
      now: () => now,
      newTenderId: () => 'tnd_20261124_x7k2m9',
      newWorkflowRunId: () => 'run_20261124_4m9p2x',
    },
  );

  assert.deepEqual(result, {
    tenderId: 'tnd_20261124_x7k2m9',
    workflowRunId: 'run_20261124_4m9p2x',
    objectKey: 'tenders/tnd_20261124_x7k2m9/original/招标.docx',
    status: 'parsing',
  });
  assert.equal(triggered[0]?.forceReparse, false);
  assert.equal(triggered[0]?.stopAfterParse, false);
});

function memoryProject(initial?: Partial<ProjectRow>) {
  let row: ProjectRow | undefined = {
        id: 'tnd_20261124_x7k2m9',
        projectName: null,
        tenderNo: null,
        deadline: null,
        originalFilename: '招标.pdf',
        originalObjectKey: 'tenders/tnd_20261124_x7k2m9/original/招标.pdf',
        parsedObjectKey: null,
        sourceFileSha256: null,
        fileSize: 10,
        parseStatus: 'parsing',
        errorCode: null,
        errorMessage: null,
        tenderSpecJson: emptySpec,
        runProgress: null,
        workflowRunId: 'run_20261124_4m9p2x',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        ...initial,
      };
  const actions: RunProgress[] = [];
  return {
    row: () => row,
    actions,
    projects: {
      async markParsing(tenderId: string, workflowRunId: string) {
        if (!row) {
          return;
        }
        row = {
          ...row,
          id: tenderId,
          workflowRunId,
          parseStatus: 'parsing',
          errorCode: null,
          errorMessage: null,
          runProgress: null,
        };
      },
      async markProgress(_tenderId: string, progress: RunProgress) {
        actions.push(progress);
        if (row) {
          row = { ...row, runProgress: progress };
        }
      },
      async markParsed(update: {
        tenderId: string;
        parsedObjectKey: string;
        projectName: string | null;
        tenderSpecJson: TenderSpecJson;
        notice?: { code: string; message: string } | null;
      }) {
        if (!row) {
          return;
        }
        row = {
          ...row,
          parseStatus: 'parsed',
          parsedObjectKey: update.parsedObjectKey,
          projectName: update.projectName,
          tenderSpecJson: update.tenderSpecJson,
          errorCode: update.notice?.code ?? null,
          errorMessage: update.notice?.message ?? null,
          runProgress: null,
        };
      },
      async recordNotice(_tenderId: string, errorCode: string, errorMessage: string) {
        if (!row) {
          return;
        }
        row = { ...row, errorCode, errorMessage };
      },
      async markFailed(
        _tenderId: string,
        _workflowRunId: string,
        errorCode: string,
        errorMessage: string,
      ) {
        if (!row || (row.parseStatus !== 'parsing' && row.parseStatus !== 'uploading')) {
          return;
        }
        row = { ...row, parseStatus: 'parse_failed', errorCode, errorMessage };
      },
      async get() {
        return row;
      },
    },
  };
}

const env = { summaryModel: { provider: 'none' } } as TenderEnv;

test('step 1 stores markdown and marks the project parsed', async () => {
  const objects = new Map<string, Buffer>();
  const state = memoryProject();
  const input: ParseTenderInput = {
    tenderId: 'tnd_20261124_x7k2m9',
    workflowRunId: 'run_20261124_4m9p2x',
    objectKey: 'tenders/tnd_20261124_x7k2m9/original/招标.pdf',
    forceReparse: true,
  };
  objects.set(input.objectKey, pdfBytes());

  const output = await parseTenderStep(input, {
    env: { summaryModel: { provider: 'deepseek' } } as TenderEnv,
    projects: state.projects,
    storage: {
      async putObject(key: string, body: Buffer) {
        objects.set(key, body);
      },
      async getObject(key: string) {
        const body = objects.get(key);
        if (!body) {
          throw new Error('NoSuchKey');
        }
        return body;
      },
      async exists(key: string) {
        return objects.has(key);
      },
    },
    docling: {
      async convertToMarkdown() {
        return { markdown: '# 招标公告\n项目名称：数字机柜采购\n', elapsedMs: 1 };
      },
    },
    async summarize() {
      return {
        needsManualReview: false,
        summary: {
          projectName: '数字机柜采购',
          volumeHints: [],
          disqualificationClauses: [],
          sections: [{ sectionId: 'sec-1', title: '招标公告', level: 1, startLine: 1 }],
        },
      };
    },
  });

  assert.equal(output.status, 'parsed');
  assert.equal(output.parsedObjectKey, parsedObjectKey(input.tenderId));
  assert.equal(objects.has(output.parsedObjectKey), true);
  assert.equal(state.row()?.parseStatus, 'parsed');
  assert.equal(state.row()?.projectName, '数字机柜采购');
  assert.deepEqual(
    state.actions.map((item) => item.action),
    ['读取原文件', 'Docling 转写', '保存解析稿', '提炼项目信息'],
  );
  assert.equal(state.actions.at(-1)?.ai, true);
  assert.equal(state.actions.at(-1)?.thinking, null);
});

test('step 1 records a docling failure without pretending the parse succeeded', async () => {
  const state = memoryProject();
  let summarized = 0;
  const output = await parseTenderStep(
    {
      tenderId: 'tnd_20261124_x7k2m9',
      workflowRunId: 'run_20261124_4m9p2x',
      objectKey: 'tenders/tnd_20261124_x7k2m9/original/招标.pdf',
      forceReparse: true,
    },
    {
      env,
      projects: state.projects,
      storage: {
        async putObject() {
          throw new Error('should not store markdown');
        },
        async getObject() {
          return pdfBytes();
        },
        async exists() {
          return false;
        },
      },
      docling: {
        async convertToMarkdown() {
          const { DoclingParseError } = await import('../../tender/docling');
          throw new DoclingParseError('Docling 解析超过 180 秒超时', 'DOCLING_TIMEOUT', true);
        },
      },
      async summarize() {
        summarized += 1;
        return { needsManualReview: true, summary: buildFallbackSummary('') };
      },
    },
  );

  assert.equal(output.status, 'parse_failed');
  assert.equal(state.row()?.errorCode, 'DOCLING_TIMEOUT');
  assert.equal(output.errorMessage, 'Docling 解析超时，请稍后重新解析。');
  assert.equal(summarized, 0);
  assert.deepEqual(
    state.actions.map((item) => item.action),
    ['读取原文件', 'Docling 转写'],
  );
});

function storedPdf() {
  return {
    async putObject() {
      return undefined;
    },
    async getObject() {
      return pdfBytes();
    },
    async exists() {
      return false;
    },
  };
}

test('step 1 records a database failure instead of the raw driver error', async () => {
  const state = memoryProject();
  const output = await parseTenderStep(
    {
      tenderId: 'tnd_20261124_x7k2m9',
      workflowRunId: 'run_20261124_4m9p2x',
      objectKey: 'tenders/tnd_20261124_x7k2m9/original/招标.pdf',
      forceReparse: true,
    },
    {
      env,
      projects: {
        ...state.projects,
        async markParsing() {
          throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
        },
      },
      storage: storedPdf(),
      docling: {
        async convertToMarkdown() {
          return { markdown: '# 招标公告', elapsedMs: 1 };
        },
      },
    },
  );

  assert.equal(output.status, 'parse_failed');
  assert.equal(output.errorMessage, '数据库连接失败，请确认数据库已启动后重试。');
  assert.equal(state.row()?.errorCode, 'DATABASE_FAILED');
});

test('step 1 keeps the model failure notice when headings are used instead', async () => {
  const state = memoryProject();
  const output = await parseTenderStep(
    {
      tenderId: 'tnd_20261124_x7k2m9',
      workflowRunId: 'run_20261124_4m9p2x',
      objectKey: 'tenders/tnd_20261124_x7k2m9/original/招标.pdf',
      forceReparse: true,
      stopAfterParse: true,
    },
    {
      env,
      projects: state.projects,
      storage: storedPdf(),
      docling: {
        async convertToMarkdown() {
          return { markdown: '# 招标公告', elapsedMs: 1 };
        },
      },
      async summarize() {
        return {
          needsManualReview: true,
          summary: buildFallbackSummary('# 招标公告'),
          notice: modelFailureNotice(new Error('request timeout'), true),
        };
      },
    },
  );

  assert.equal(output.status, 'parsed');
  assert.equal(output.errorMessage, '大模型响应超时，已改用标题规则继续。');
  assert.equal(state.row()?.errorCode, 'MODEL_FAILED');
  assert.equal(state.row()?.parseStatus, 'parsed');
});

test('step 5 records a ragflow failure without discarding the parsed document', async () => {
  const state = memoryProject();
  const output = await parseTenderStep(
    {
      tenderId: 'tnd_20261124_x7k2m9',
      workflowRunId: 'run_20261124_4m9p2x',
      objectKey: 'tenders/tnd_20261124_x7k2m9/original/招标.pdf',
      forceReparse: true,
    },
    {
      env,
      projects: state.projects,
      storage: storedPdf(),
      docling: {
        async convertToMarkdown() {
          return { markdown: '# 招标公告', elapsedMs: 1 };
        },
      },
      async summarize() {
        return { needsManualReview: true, summary: buildFallbackSummary('# 招标公告') };
      },
      async retrieve() {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9380');
      },
    },
  );

  assert.equal(output.status, 'parsed');
  assert.equal(output.errorMessage, '知识库服务无法连接，请确认 RAGFlow 已启动。');
  assert.equal(state.row()?.parseStatus, 'parsed');
  assert.equal(state.row()?.errorCode, 'RAGFLOW_FAILED');
  assert.equal(state.actions.at(-1)?.step, 5);
  assert.equal(state.actions.at(-1)?.action, '检索企业知识库');
});

test('reasoning deltas are appended and other chunks are ignored', () => {
  const first = appendReasoningText('', {
    type: 'reasoning-delta',
    payload: { text: '先看项目名称' },
  });
  const second = appendReasoningText(first, { type: 'text-delta', payload: { text: '忽略' } });
  assert.equal(appendReasoningText(second, { type: 'reasoning-delta', payload: { text: '。' } }), '先看项目名称。');
});
