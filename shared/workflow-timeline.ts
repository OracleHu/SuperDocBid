/**
 * 文件：workflow-timeline.ts
 * 职责：大面板时间线文案。每个大步骤结束写一条结果，单独执行和连续执行用同一套说法。
 */

export function step1Result(input: {
  projectName?: string;
  sectionCount: number;
  needsManualReview?: boolean;
  errorMessage?: string;
}): string {
  const review = input.errorMessage
    ? input.errorMessage
    : input.needsManualReview
      ? '基础元信息未完整提取，请人工确认。'
      : '';
  return [
    `步骤一已完成${input.projectName ? `：${input.projectName}` : ''}`,
    `共 ${input.sectionCount} 个章节`,
    review,
  ]
    .filter(Boolean)
    .join('。');
}

export function step2Result(input: {
  requirementCount: number;
  scoringCount: number;
  disqualificationCount: number;
}): string {
  return `步骤二已完成。需求 ${input.requirementCount} 条，评分项 ${input.scoringCount} 条，废标条款 ${input.disqualificationCount} 条。`;
}

export function step3DraftResult(input: {
  total: number;
  negativeCount: number;
  pendingCount: number;
  errorMessage?: string;
}): string {
  const notice = input.errorMessage ? `${input.errorMessage}\n\n` : '';
  if (input.pendingCount === 0) {
    return `${notice}步骤三偏离草案已生成。共 ${input.total} 条，负偏离 ${input.negativeCount} 条，待决策 0 条。没有待选择的条目，正在锁定。`;
  }
  return `${notice}步骤三偏离草案已生成，待确认。共 ${input.total} 条，负偏离 ${input.negativeCount} 条，待决策 ${input.pendingCount} 条。请在卡片上逐条选择。`;
}

export function step3LockedResult(input: { total: number; negativeCount: number }): string {
  return `步骤三已完成。偏离表已锁定，共 ${input.total} 条，负偏离 ${input.negativeCount} 条。`;
}

export function step4DraftResult(input: { reviewCount: number; errorMessage?: string }): string {
  const notice = input.errorMessage ? `${input.errorMessage}\n\n` : '';
  if (input.reviewCount === 0) {
    return `${notice}步骤四目录草案已生成，待确认。没有需要逐条确认的条目，请在卡片上锁定目录。`;
  }
  return `${notice}步骤四目录草案已生成，待确认。还有 ${input.reviewCount} 条需要确认，请在卡片上逐条选择。`;
}

export function step4LockedResult(input: { volumeCount: number; sectionCount: number }): string {
  return `步骤四已完成。目录已锁定，共 ${input.volumeCount} 册、${input.sectionCount} 节。`;
}

export function step5Result(input: { drafted: number; failed: number; totalLeaves: number }): string {
  return `步骤五已完成。正文 ${input.drafted} 章，未成功 ${input.failed} 章，目录叶子共 ${input.totalLeaves} 章。`;
}

export function step6Result(input: {
  totalCount: number;
  readyCount: number;
  missingCount: number;
  needsCheckCount: number;
  missingTitles?: string[];
}): string {
  const missing = input.missingTitles && input.missingTitles.length > 0
    ? `缺失：${input.missingTitles.join('、')}。`
    : '';
  return `步骤六已完成。证照 ${input.totalCount} 张，就绪 ${input.readyCount} 张，缺失 ${input.missingCount} 张，待复核 ${input.needsCheckCount} 张。${missing}`.trim();
}

export function step7Result(input: { total: number; passed: number; warning: number; failed: number }): string {
  return `步骤七已完成。应答书 ${input.total} 份，通过 ${input.passed} 份，有警告 ${input.warning} 份，未通过 ${input.failed} 份。`;
}

export function stepFailedResult(stepName: string, message: string): string {
  return `${stepName}未完成。${message}`;
}

export function stepAbortedResult(stepName: string, message: string): string {
  return `${stepName}已终止。${message}`;
}
