/**
 * 文件：runtime.ts
 * 职责：组装数据库、对象存储、Docling 和 Mastra 工作流。上传后连续执行到步骤四的目录确认，锁定后继续步骤五、步骤六和步骤七。
 */
import { databaseFailureNotice, isDatabaseError } from '../../shared/failure-notices';
import { z } from 'zod';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { DoclingClient } from './docling';
import { createProjectStore, type ProjectStore } from './db';
import { loadTenderEnv, type TenderEnv } from './env';
import { runFromExtract } from './continue-workflow';
import { applyDeviationDecision, deviationReviewStep, type DeviationResume, type DeviationReviewInput } from './deviation-review-step';
import { type ExtractRequirementsInput } from './extract-requirements-step';
import { applyOutlineChoice, bidOutlineStep, type OutlineChoice, type OutlineStepInput } from './outline-step';
import { assembleAttachmentsStep, type AssembleAttachmentsInput } from './assemble-attachments-step';
import { exportBidStep, type ExportBidInput } from './export-bid-step';
import { generateSectionsStep, type GenerateSectionsInput } from './generate-sections-step';
import { parseTenderStep } from './parse-tender-step';
import { RagflowClient } from './ragflow';
import { createObjectStorage, type ObjectStorage } from './storage';
import type { ParseTenderInput, ParseTenderOutput } from './types';

const ParseTenderInputSchema = z.object({
  tenderId: z.string().min(1),
  workflowRunId: z.string().min(1),
  objectKey: z.string().min(1),
  forceReparse: z.boolean().optional(),
  stopAfterParse: z.boolean().optional(),
});

const ParseTenderOutputSchema = z.object({
  tenderId: z.string().min(1),
  workflowRunId: z.string().min(1),
  parsedObjectKey: z.string(),
  tenderSummary: z.object({
    projectName: z.string().optional(),
    tenderNo: z.string().optional(),
    bidDeadline: z.string().optional(),
    volumeHints: z.array(z.string()),
    disqualificationClauses: z.array(z.string()),
    sections: z.array(
      z.object({
        sectionId: z.string(),
        title: z.string(),
        level: z.number(),
        startLine: z.number().optional(),
        endLine: z.number().optional(),
        hasTables: z.boolean().optional(),
      }),
    ),
  }),
  status: z.enum(['parsed', 'parse_failed']),
  errorMessage: z.string().optional(),
});

const DeviationInputSchema = z.object({
  tenderId: z.string().min(1),
  workflowRunId: z.string().min(1),
  mode: z.enum(['chained', 'manual']),
  stopAfterStep3: z.boolean(),
});

const DeviationResumeSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  updatedItems: z
    .array(
      z.object({
        itemId: z.string(),
        complianceStatus: z.enum(['compliant', 'positive_deviation', 'negative_deviation', 'pending_decision']).optional(),
        finalResponseStrategy: z.string().optional(),
      }),
    )
    .optional(),
  reviewerId: z.string().optional(),
  comment: z.string().optional(),
});

const DeviationOutputSchema = z.object({
  tenderId: z.string(),
  workflowRunId: z.string(),
  status: z.enum([
    'awaiting_deviation_review',
    'deviation_confirmed',
    'aborted_by_user',
    'deviation_failed',
    'skipped',
  ]),
  errorMessage: z.string().optional(),
  summary: z
    .object({
      total: z.number(),
      negativeCount: z.number(),
      pendingCount: z.number(),
      pendingIds: z.array(z.string()),
    })
    .optional(),
});

export interface TenderRuntime {
  env: TenderEnv;
  projects: ProjectStore;
  storage: ObjectStorage;
  ragflow: RagflowClient;
  trigger: (input: ParseTenderInput) => void;
  startExtract: (input: ExtractRequirementsInput) => void;
  startDeviation: (input: DeviationReviewInput) => void;
  resumeDeviation: (input: DeviationReviewInput, resume: DeviationResume) => Promise<void>;
  startOutline: (input: OutlineStepInput) => void;
  chooseOutline: (input: OutlineStepInput, choice: OutlineChoice) => ReturnType<typeof applyOutlineChoice>;
  startSections: (input: GenerateSectionsInput & { continueAfter: boolean }) => void;
  startAssemble: (input: AssembleAttachmentsInput & { continueAfter?: boolean }) => void;
  startExport: (input: ExportBidInput) => void;
}

let runtime: TenderRuntime | undefined;

function createRuntime(): TenderRuntime {
  const env = loadTenderEnv();
  const { projects } = createProjectStore(env);
  const storage = createObjectStorage(env);
  const docling = new DoclingClient({
    baseUrl: env.docling.baseUrl,
    convertPath: env.docling.convertPath,
    timeoutMs: env.docling.timeoutMs,
    maxRetries: env.docling.maxRetries,
    baseDelayMs: env.docling.baseDelayMs,
    outputFormat: env.docling.outputFormat,
  });
  const deps = { env, projects, storage, docling };
  const ragflow = new RagflowClient(env.ragflow);
  const outlineStarter: { current?: (input: OutlineStepInput) => void } = {};
  const deviationDeps = {
    env,
    projects,
    storage,
    onDeviationConfirmed: async (confirmed: { tenderId: string; workflowRunId: string }) => {
      const claimed = await projects.beginChainedOutline(confirmed.tenderId, confirmed.workflowRunId);
      if (claimed) {
        outlineStarter.current?.({
          tenderId: confirmed.tenderId,
          workflowRunId: confirmed.workflowRunId,
          mode: 'chained',
        });
      }
    },
  };
  const extractDeps = { env, projects, storage, ragflow };
  const parseStep = createStep({
    id: 'parse-tender',
    description: 'Docling 解析招标书并提炼 tender_spec_json',
    inputSchema: ParseTenderInputSchema,
    outputSchema: ParseTenderOutputSchema,
    execute: async ({ inputData }) => {
      const parsed = await parseTenderStep(inputData, deps);
      if (parsed.status !== 'parsed' || inputData.stopAfterParse === true) {
        return parsed;
      }
      try {
        // 以人为主模式：上传招标书后自动完成解析（Step 1）与基础要求/评分/表格提取（Step 2），
        // 提取完成后即停在 requirements_extracted，交由操作人上传模板、编辑并按需校验。
        await runFromExtract(
          {
            tenderId: inputData.tenderId,
            workflowRunId: inputData.workflowRunId,
            parsedObjectKey: parsed.parsedObjectKey,
            mode: 'chained',
            stopAfterStep2: true,
          },
          { extract: extractDeps, deviation: deviationDeps },
        );
      } catch (error) {
        console.error('[tender-workflow] 步骤一之后没有继续执行', error);
      }
      return parsed;
    },
  });
  const workflow = createWorkflow({
    id: 'tender-preprocess',
    inputSchema: ParseTenderInputSchema,
    outputSchema: ParseTenderOutputSchema,
  })
    .then(parseStep)
    .commit();

  const trigger = (input: ParseTenderInput): void => {
    void workflow
      .createRun()
      .then((run) => run.start({ inputData: input }))
      .then(async (output) => {
        if (output.status === 'success') {
          return;
        }
        const failure = workflowFailure(output.status === 'failed' ? output.error : undefined);
        await projects.markFailed(input.tenderId, input.workflowRunId, failure.code, failure.message);
      })
      .catch(async (error: unknown) => {
        const failure = workflowFailure(error);
        console.error(`[tender-workflow] ${failure.message}`, error);
        await projects
          .markFailed(input.tenderId, input.workflowRunId, failure.code, failure.message)
          .catch(() => undefined);
      });
  };

  const deviationRuns = new Map<
    string,
    {
      run: { resume: (args: { step: string; resumeData: DeviationResume }) => Promise<unknown> };
      input: DeviationReviewInput;
    }
  >();
  const deviationStep = createStep({
    id: 'deviationReviewStep',
    description: '生成偏离草案，挂起等待人工确认后锁定或终止',
    inputSchema: DeviationInputSchema,
    outputSchema: DeviationOutputSchema,
    resumeSchema: DeviationResumeSchema,
    suspendSchema: z.object({
      tenderId: z.string(),
      total: z.number(),
      negativeCount: z.number(),
      pendingCount: z.number(),
    }),
    execute: async ({ inputData, resumeData, suspend, bail }) => {
      if (resumeData) {
        const decided = await applyDeviationDecision(inputData, deviationDeps, resumeData);
        if (decided.status === 'aborted_by_user') {
          return bail(decided);
        }
        return decided;
      }
      const draft = await deviationReviewStep(inputData, deviationDeps);
      if (draft.status === 'awaiting_deviation_review') {
        return suspend({
          tenderId: draft.tenderId,
          total: draft.summary?.total ?? 0,
          negativeCount: draft.summary?.negativeCount ?? 0,
          pendingCount: draft.summary?.pendingCount ?? 0,
        });
      }
      return draft;
    },
  });
  const deviationWorkflow = createWorkflow({
    id: 'tender-deviation',
    inputSchema: DeviationInputSchema,
    outputSchema: DeviationOutputSchema,
  })
    .then(deviationStep)
    .commit();

  const startExtract = (input: ExtractRequirementsInput): void => {
    void runFromExtract(input, { extract: extractDeps, deviation: deviationDeps }).catch(async (error: unknown) => {
      const failure = workflowFailure(error);
      console.error(`[tender-workflow] ${failure.message}`, error);
      await projects
        .markExtractFailed(input.tenderId, input.workflowRunId, failure.code, failure.message)
        .catch(() => undefined);
    });
  };

  const outlineDeps = { env, projects, storage, ragflow };
  const startOutline = (input: OutlineStepInput): void => {
    void bidOutlineStep(input, outlineDeps).catch(async (error: unknown) => {
      const failure = workflowFailure(error);
      console.error(`[tender-workflow] ${failure.message}`, error);
      await projects
        .markOutlineFailed(input.tenderId, input.workflowRunId, failure.code, failure.message)
        .catch(() => undefined);
    });
  };
  outlineStarter.current = startOutline;

  const startDeviation = (input: DeviationReviewInput): void => {
    void deviationWorkflow
      .createRun({ runId: input.workflowRunId })
      .then(async (run) => {
        deviationRuns.set(input.workflowRunId, { run, input });
        const output = await run.start({ inputData: input });
        if (output.status === 'suspended') {
          return;
        }
        deviationRuns.delete(input.workflowRunId);
        if (output.status === 'failed') {
          const failure = workflowFailure(output.error);
          await projects.markDeviationFailed(input.tenderId, input.workflowRunId, failure.code, failure.message);
        }
      })
      .catch(async (error: unknown) => {
        deviationRuns.delete(input.workflowRunId);
        const failure = workflowFailure(error);
        console.error(`[tender-workflow] ${failure.message}`, error);
        await projects
          .markDeviationFailed(input.tenderId, input.workflowRunId, failure.code, failure.message)
          .catch(() => undefined);
      });
  };

  const resumeDeviation = async (input: DeviationReviewInput, resume: DeviationResume): Promise<void> => {
    const active = deviationRuns.get(input.workflowRunId);
    if (!active) {
      await applyDeviationDecision(input, deviationDeps, resume);
      return;
    }
    deviationRuns.delete(input.workflowRunId);
    await active.run.resume({ step: 'deviationReviewStep', resumeData: resume });
  };

  const chooseOutline = (input: OutlineStepInput, choice: OutlineChoice) =>
    applyOutlineChoice(input, outlineDeps, choice);

  const assembleDeps = { env, projects, storage, ragflow };
  const exportDeps = { env, projects, storage };
  const sectionDeps = { env, projects, storage, ragflow };
  const continueExport = async (tenderId: string, workflowRunId: string): Promise<void> => {
    await exportBidStep(
      { tenderId, workflowRunId, mode: 'chained', exportMode: 'batch_export' },
      exportDeps,
    );
  };
  const startSections = (input: GenerateSectionsInput & { continueAfter: boolean }): void => {
    void generateSectionsStep(input, sectionDeps)
      .then(async (output) => {
        if (output.status !== 'sections_drafted' || !input.continueAfter) {
          return;
        }
        const assembled = await assembleAttachmentsStep(
          { tenderId: input.tenderId, workflowRunId: input.workflowRunId, mode: 'chained' },
          assembleDeps,
        );
        if (assembled.status === 'attachments_ready') {
          await continueExport(input.tenderId, input.workflowRunId);
        }
      })
      .catch(async (error: unknown) => {
        const failure = workflowFailure(error);
        console.error(`[tender-workflow] ${failure.message}`, error);
        await projects
          .markSectionsFailed(input.tenderId, input.workflowRunId, failure.message)
          .catch(() => undefined);
      });
  };
  const startAssemble = (input: AssembleAttachmentsInput & { continueAfter?: boolean }): void => {
    void assembleAttachmentsStep(input, assembleDeps)
      .then(async (output) => {
        if (output.status === 'attachments_ready' && input.continueAfter === true) {
          await continueExport(input.tenderId, input.workflowRunId);
        }
      })
      .catch(async (error: unknown) => {
      const failure = workflowFailure(error);
      console.error(`[tender-workflow] ${failure.message}`, error);
      await projects
        .markAttachmentsFailed(input.tenderId, input.workflowRunId, 'ATTACHMENTS_FAILED', failure.message)
        .catch(() => undefined);
    });
  };
  const startExport = (input: ExportBidInput): void => {
    void exportBidStep(input, exportDeps).catch(async (error: unknown) => {
      const failure = workflowFailure(error);
      console.error(`[tender-workflow] ${failure.message}`, error);
      if (input.exportMode === 'batch_export') {
        await projects.markExportFailed(input.tenderId, input.workflowRunId, 'EXPORT_FAILED', failure.message).catch(() => undefined);
      }
    });
  };

  return { env, projects, storage, ragflow, trigger, startExtract, startDeviation, resumeDeviation, startOutline, chooseOutline, startSections, startAssemble, startExport };
}

function workflowFailure(error: unknown): { code: string; message: string } {
  if (isDatabaseError(error)) {
    return databaseFailureNotice(error);
  }
  return {
    code: 'PARSE_FAILED',
    message: error instanceof Error && error.message ? error.message : '招标书解析工作流失败。',
  };
}

export function getTenderRuntime(): TenderRuntime {
  runtime ??= createRuntime();
  return runtime;
}

export type { ParseTenderOutput };
