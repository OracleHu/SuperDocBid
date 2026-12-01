/**
 * 文件：deviation-command.ts
 * 职责：识别步骤三的聊天说法：重新生成偏离表、确认并继续、终止投标。
 */

export interface DeviationItemUpdate {
  itemId: string;
  complianceStatus?: 'compliant' | 'positive_deviation' | 'negative_deviation' | 'pending_decision';
  finalResponseStrategy?: string;
}

export type DeviationCommand =
  | { type: 'rerun' }
  | { type: 'approve'; updates: DeviationItemUpdate[]; continueWorkflow: boolean }
  | { type: 'reject'; reason: string }
  | { type: 'clarify'; message: string }
  | { type: 'none' };

function normalize(input: string): string {
  return input
    .trim()
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xff10 + 0x30))
    .replace(/[\s　]+/g, '')
    .replace(/[。．.！!？?，,、；;：:]+$/g, '');
}

function complianceOf(text: string): DeviationItemUpdate['complianceStatus'] | undefined {
  if (text.includes('无偏离') || text.includes('完全符合')) {
    return 'compliant';
  }
  if (text.includes('正偏离')) {
    return 'positive_deviation';
  }
  if (text.includes('负偏离')) {
    return 'negative_deviation';
  }
  if (text.includes('待决策') || text.includes('待定')) {
    return 'pending_decision';
  }
  return undefined;
}

function itemUpdates(text: string): DeviationItemUpdate[] {
  const updates: DeviationItemUpdate[] = [];
  const pattern = /((?:REQ|DQ|SC)-\d{1,4})([\s\S]*?)(?=(?:REQ|DQ|SC)-\d{1,4}|$)/gi;
  for (const match of text.matchAll(pattern)) {
    const itemId = match[1]?.toUpperCase();
    const tail = match[2] ?? '';
    if (!itemId) {
      continue;
    }
    const complianceStatus = complianceOf(tail);
    if (!complianceStatus) {
      continue;
    }
    updates.push({
      itemId,
      complianceStatus,
      finalResponseStrategy: complianceStatus === 'compliant' ? '按无偏离响应。' : undefined,
    });
  }
  return updates;
}

export function parseDeviationCommand(input: string): DeviationCommand {
  const text = normalize(input);
  if (!text) {
    return { type: 'none' };
  }
  if (/终止(?:当前)?(?:标书|投标)|无法满足.*终止|终止当前标书工作流/.test(text)) {
    return { type: 'reject', reason: input.trim() };
  }
  if (/重新生成(?:当前标书的)?偏离|重跑偏离|重新评估.*偏离/.test(text)) {
    return { type: 'rerun' };
  }
  const updates = itemUpdates(text);
  const confirms = /确认(?:当前)?偏离表|审批通过|核对无误|确认继续/.test(text);
  const continues = /继续(?:往下|生成|执行)?|往下执行/.test(text);
  if (updates.length > 0 && !confirms && !continues) {
    return {
      type: 'clarify',
      message: '已看到偏离修改。请同时说明确认偏离表，或说明终止当前标书。',
    };
  }
  if (confirms || (updates.length > 0 && continues)) {
    return { type: 'approve', updates, continueWorkflow: continues };
  }
  return { type: 'none' };
}
