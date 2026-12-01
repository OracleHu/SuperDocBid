/**
 * 文件：deviation-review-text.ts
 * 职责：把待确认的偏离条目写成对话里能看懂的说明，而不只列出编号。
 */

export interface DeviationReviewLine {
  itemId: string;
  source: 'disqualification' | 'scoring' | 'requirement';
  clauseRef: string;
  requirementSummary: string;
  companyCapabilitySummary: string;
  suggestedResponse: string;
  complianceStatus: string;
}

export interface DeviationReviewSummary {
  total: number;
  negativeCount: number;
  pendingCount: number;
  pendingIds: string[];
  reviewItems?: DeviationReviewLine[];
  errorMessage?: string;
}

function sourceLabel(source: DeviationReviewLine['source']): string {
  if (source === 'disqualification') {
    return '废标';
  }
  if (source === 'scoring') {
    return '评分';
  }
  return '需求';
}

function lineText(item: DeviationReviewLine, index: number): string {
  const where = item.clauseRef.trim() ? `（${item.clauseRef.trim()}）` : '';
  return [
    `${index + 1}. ${item.itemId} ${sourceLabel(item.source)}${where}`,
    `招标要求：${item.requirementSummary.trim() || '未写明'}`,
    `企业侧：${item.companyCapabilitySummary.trim() || '没有可用证据'}`,
    `建议：${item.suggestedResponse.trim() || '需人工确认能否响应。'}`,
  ].join('\n');
}

function section(title: string, items: DeviationReviewLine[]): string {
  if (items.length === 0) {
    return '';
  }
  return `${title}\n${items.map((item, index) => lineText(item, index)).join('\n\n')}`;
}

export function describeDeviationReview(summary: DeviationReviewSummary): string {
  const items = summary.reviewItems ?? [];
  const pending = items.filter((item) => item.complianceStatus === 'pending_decision');
  const negative = items.filter((item) => item.complianceStatus === 'negative_deviation');
  const pendingFallback =
    pending.length === 0 && summary.pendingIds.length > 0
      ? `待决策编号：${summary.pendingIds.join('、')}`
      : '';
  return [
    `偏离草案已生成，等待确认。共 ${summary.total} 条，负偏离 ${summary.negativeCount} 条，待决策 ${summary.pendingCount} 条。`,
    section('待决策', pending),
    section('负偏离', negative),
    pendingFallback,
    summary.errorMessage ?? '',
    '可以回复「确认偏离表并继续」，或「终止当前标书」。要改某一条，可以说「把 SC-001 改为无偏离，并确认偏离表」。',
  ]
    .filter((part) => part.trim() !== '')
    .join('\n\n');
}
