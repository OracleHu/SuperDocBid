/**
 * 文件：parse-tender-step.ts
 * 职责：工作流 Step 1。读取对象存储中的招标原件，调用 Docling，提炼摘要并回写 bid.projects。
 * 失败只把当前项目标成 parse_failed，不抛出给上传请求；上传请求在触发前已经返回。
 */
import {
  databaseFailureNotice,
  doclingFailureNotice,
  isDatabaseError,
  ragflowFailureNotice,
} from '../../shared/failure-notices';
import type { DoclingClient } from './docling';
import { parsedObjectKey } from './file-check';
import {
  deadlineOrNull,
  hasReusableSummary,
  summarizeTender,
  summaryFromSpec,
  toTenderSpec,
  type SummaryExtraction,
} from './summary';
import type { TenderEnv } from './env';
import type { ObjectStorage } from './storage';
import type { ProjectStore } from './db';
import type { ParseTenderInput, ParseTenderOutput, RunProgress, TenderSummary } from './types';
import type { SummaryHooks } from './summary';

export interface ParseTenderDeps {
  env: TenderEnv;
  projects: Pick<
    ProjectStore,
    'markParsing' | 'markProgress' | 'markParsed' | 'markFailed' | 'get' | 'recordNotice'
  >;
  storage: Pick<ObjectStorage, 'putObject' | 'getObject' | 'exists'>;
  docling: Pick<DoclingClient, 'convertToMarkdown'>;
  /** 步骤五知识检索。未注入时不调用 RAGFlow。 */
  retrieve?: (input: { tenderId: string; parsedObjectKey: string }) => Promise<void>;
  summarize?: (
    markdown: string,
    env: TenderEnv,
    hooks?: SummaryHooks,
  ) => Promise<SummaryExtraction>;
}

const EMPTY_SUMMARY: TenderSummary = {
  volumeHints: [],
  disqualificationClauses: [],
  sections: [],
};

function failedOutput(
  input: ParseTenderInput,
  message: string,
  key = '',
): ParseTenderOutput {
  return {
    tenderId: input.tenderId,
    workflowRunId: input.workflowRunId,
    parsedObjectKey: key,
    tenderSummary: EMPTY_SUMMARY,
    status: 'parse_failed',
    errorMessage: message,
  };
}

function sourceReadMessage(error: unknown): { code: string; message: string } {
  const text = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return { code: 'SOURCE_READ_FAILED', message: '原始招标文件读取失败：对象存储读取超时。' };
  }
  if (/NoSuchKey|NotFound|不存在|404/i.test(text)) {
    return { code: 'SOURCE_READ_FAILED', message: '原始招标文件读取失败。' };
  }
  return { code: 'SOURCE_READ_FAILED', message: `原始招标文件读取失败：${text}` };
}

async function report(
  deps: ParseTenderDeps,
  tenderId: string,
  progress: RunProgress,
): Promise<void> {
  await deps.projects.markProgress(tenderId, progress).catch((error: unknown) => {
    console.error(`[tender-workflow] ${databaseFailureNotice(error).message}`, error);
  });
}

export async function parseTenderStep(
  input: ParseTenderInput,
  deps: ParseTenderDeps,
): Promise<ParseTenderOutput> {
  const markdownKey = parsedObjectKey(input.tenderId);
  const summarize = deps.summarize ?? summarizeTender;
  try {
    await deps.projects.markParsing(input.tenderId, input.workflowRunId);

    if (input.forceReparse !== true) {
      await report(deps, input.tenderId, {
        step: 1,
        action: '检查已有解析',
        ai: false,
        thinking: null,
      });
      const [markdownExists, project] = await Promise.all([
        deps.storage.exists(markdownKey),
        deps.projects.get(input.tenderId),
      ]);
      if (
        markdownExists &&
        project &&
        hasReusableSummary(project.tenderSpecJson)
      ) {
        const summary = summaryFromSpec(project.tenderSpecJson);
        await report(deps, input.tenderId, {
          step: 1,
          action: '使用已有解析',
          ai: false,
          thinking: null,
        });
        await deps.projects.markParsed({
          tenderId: input.tenderId,
          workflowRunId: input.workflowRunId,
          parsedObjectKey: markdownKey,
          projectName: summary.projectName ?? null,
          tenderNo: summary.tenderNo ?? null,
          deadline: deadlineOrNull(summary.bidDeadline),
          tenderSpecJson: project.tenderSpecJson,
        });
        return {
          tenderId: input.tenderId,
          workflowRunId: input.workflowRunId,
          parsedObjectKey: markdownKey,
          tenderSummary: summary,
          status: 'parsed',
        };
      }
    }

    let source: Buffer;
    try {
      await report(deps, input.tenderId, {
        step: 1,
        action: '读取原文件',
        ai: false,
        thinking: null,
      });
      source = await deps.storage.getObject(input.objectKey, 30_000);
    } catch (error) {
      const mapped = sourceReadMessage(error);
      await deps.projects.markFailed(
        input.tenderId,
        input.workflowRunId,
        mapped.code,
        mapped.message,
      );
      return failedOutput(input, mapped.message);
    }

    const filename = input.objectKey.split('/').pop() || 'tender.bin';
    let converted: { markdown: string };
    try {
      await report(deps, input.tenderId, {
        step: 1,
        action: 'Docling 转写',
        ai: false,
        thinking: null,
      });
      converted = await deps.docling.convertToMarkdown({
        fileBuffer: source,
        filename,
      });
    } catch (error) {
      const notice = doclingFailureNotice(error);
      await deps.projects.markFailed(
        input.tenderId,
        input.workflowRunId,
        notice.code,
        notice.message,
      );
      return failedOutput(input, notice.message);
    }

    await report(deps, input.tenderId, {
      step: 1,
      action: '保存解析稿',
      ai: false,
      thinking: null,
    });
    await deps.storage.putObject(
      markdownKey,
      Buffer.from(converted.markdown, 'utf8'),
      'text/markdown; charset=utf-8',
    );

    const usesModel = deps.env.summaryModel.provider !== 'none';
    await report(deps, input.tenderId, {
      step: 1,
      action: usesModel ? '提炼项目信息' : '整理章节索引',
      ai: usesModel,
      thinking: null,
    });
    const extraction = await summarize(converted.markdown, deps.env, {
      onThinking: (text) =>
        report(deps, input.tenderId, {
          step: 1,
          action: '提炼项目信息',
          ai: true,
          thinking: text,
        }),
    });
    const spec = toTenderSpec(extraction.summary, extraction.needsManualReview);
    await deps.projects.markParsed({
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      parsedObjectKey: markdownKey,
      projectName: extraction.summary.projectName ?? null,
      tenderNo: extraction.summary.tenderNo ?? null,
      deadline: deadlineOrNull(extraction.summary.bidDeadline),
      tenderSpecJson: spec,
      notice: extraction.notice ?? null,
    });

    if (input.stopAfterParse !== true && deps.retrieve) {
      await report(deps, input.tenderId, {
        step: 5,
        action: '检索企业知识库',
        ai: false,
        thinking: null,
      });
      try {
        await deps.retrieve({ tenderId: input.tenderId, parsedObjectKey: markdownKey });
      } catch (error) {
        const notice = ragflowFailureNotice(error);
        await deps.projects
          .recordNotice(input.tenderId, notice.code, notice.message)
          .catch((updateError: unknown) => {
            console.error(`[tender-workflow] ${databaseFailureNotice(updateError).message}`, updateError);
          });
        return {
          tenderId: input.tenderId,
          workflowRunId: input.workflowRunId,
          parsedObjectKey: markdownKey,
          tenderSummary: extraction.summary,
          status: 'parsed',
          errorMessage: notice.message,
        };
      }
    }

    return {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      parsedObjectKey: markdownKey,
      tenderSummary: extraction.summary,
      status: 'parsed',
      errorMessage: extraction.notice?.message,
    };
  } catch (error) {
    const notice = isDatabaseError(error) ? databaseFailureNotice(error) : null;
    const message = notice?.message ?? (error instanceof Error && error.message ? error.message : '招标书解析失败。');
    const code = notice?.code ?? 'PARSE_FAILED';
    await deps.projects
      .markFailed(input.tenderId, input.workflowRunId, code, message)
      .catch((updateError: unknown) => {
        console.error(`[tender-workflow] ${databaseFailureNotice(updateError).message}`, updateError);
      });
    return failedOutput(input, message, markdownKey);
  }
}
