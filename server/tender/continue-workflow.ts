/**
 * 文件：continue-workflow.ts
 * 职责：步骤二完成后，按现有步骤三继续生成偏离草案。
 * 「只执行步骤二」时 stopAfterStep2 为 true，不再进入步骤三。
 */
import {
  deviationReviewStep,
  type DeviationReviewDeps,
} from './deviation-review-step';
import {
  extractRequirementsStep,
  type ExtractRequirementsDeps,
  type ExtractRequirementsInput,
} from './extract-requirements-step';

export async function runFromExtract(
  input: ExtractRequirementsInput,
  deps: {
    extract: ExtractRequirementsDeps;
    deviation: DeviationReviewDeps;
  },
): Promise<void> {
  const extracted = await extractRequirementsStep(input, deps.extract);
  if (extracted.status !== 'requirements_extracted' || input.stopAfterStep2) {
    return;
  }
  await deviationReviewStep(
    {
      tenderId: input.tenderId,
      workflowRunId: input.workflowRunId,
      mode: 'chained',
      stopAfterStep3: false,
    },
    deps.deviation,
  );
}
