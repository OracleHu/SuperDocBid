/**
 * 文件：step-command.ts
 * 职责：把聊天里的一句话识别成「只执行某一步」或「从某一步开始重新执行工作流」。
 * 步骤一到步骤七都走同一套说法，也都可以真正启动。
 */

export type StepRunMode = 'only' | 'from';

export interface WorkflowStepDefinition {
  step: number;
  title: string;
}

export const WORKFLOW_STEPS: readonly WorkflowStepDefinition[] = [
  { step: 1, title: '招标书结构化解析' },
  { step: 2, title: '需求拆解与规则提取' },
  { step: 3, title: '偏离表生成与确认' },
  { step: 4, title: '标书目录规划' },
  { step: 5, title: '分章节正文生成' },
  { step: 6, title: '证照与素材组装' },
  { step: 7, title: '标书整合导出' },
];

export interface StepRunPlan {
  step: number;
  mode: StepRunMode;
  fromStep: number;
  /** 含本步。缺省表示一直执行到工作流最后一步。 */
  toStep?: number;
}

export type StepIntent =
  | { type: 'run'; step: number; mode: StepRunMode }
  | { type: 'clarify'; step: number | null }
  | { type: 'none' };

const STEP_DIGITS = '1-7一二三四五六七';
const STEP_TOKEN = '([0-9一二三四五六七八九十]+)';
const ONLY_STEP = new RegExp(
  `^(?:只|单独|单纯)(?:执行|运行|跑)(?:步骤([${STEP_DIGITS}])|第([${STEP_DIGITS}])步)$`,
);
const FROM_STEP = new RegExp(
  `^从(?:步骤([${STEP_DIGITS}])|第([${STEP_DIGITS}])步)(?:开始)?(?:重新)?(?:执行|运行|跑)?(?:整个|整条)?(?:工作流)?$`,
);
const STEP_MENTION = new RegExp(`步骤${STEP_TOKEN}|第${STEP_TOKEN}步`);
const VAGUE_RERUN = /^(?:重新解析|重新运行|重新执行|再跑一次|再运行一次)$/;
const COMMAND_PREFIX = /^(?:只|单独|单纯)(?:执行|运行|跑)|^(?:从步骤|从第)/;

const CHINESE_DIGITS: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
};

export function stepDefinition(step: number): WorkflowStepDefinition | undefined {
  return WORKFLOW_STEPS.find((item) => item.step === step);
}

export function stepLabel(step: number): string {
  return ['一', '二', '三', '四', '五', '六', '七'][step - 1] ?? String(step);
}

/** 已接入、可以真正启动的步骤。 */
export function isStepRunnable(step: number): boolean {
  return step >= 1 && step <= 7;
}

export function planStepRun(step: number, mode: StepRunMode): StepRunPlan | null {
  if (!stepDefinition(step)) {
    return null;
  }
  return {
    step,
    mode,
    fromStep: step,
    toStep: mode === 'only' ? step : undefined,
  };
}

export function parseStepIntent(input: string): StepIntent {
  const text = normalize(input);
  if (!text) {
    return { type: 'none' };
  }

  const only = ONLY_STEP.exec(text);
  if (only) {
    const step = toStepNumber(only[1] ?? only[2] ?? '');
    return step ? { type: 'run', step, mode: 'only' } : { type: 'clarify', step: null };
  }

  const from = FROM_STEP.exec(text);
  if (from) {
    const step = toStepNumber(from[1] ?? from[2] ?? '');
    return step ? { type: 'run', step, mode: 'from' } : { type: 'clarify', step: null };
  }

  if (VAGUE_RERUN.test(text) || COMMAND_PREFIX.test(text) || STEP_MENTION.test(text)) {
    const mention = STEP_MENTION.exec(text);
    const step = toStepNumber(mention?.[1] ?? mention?.[2] ?? '');
    return { type: 'clarify', step };
  }

  return { type: 'none' };
}

function normalize(input: string): string {
  return input
    .trim()
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xff10 + 0x30))
    .replace(/[\s　]+/g, '')
    .replace(/[。．.！!？?，,、；;：:]+$/g, '');
}

function toStepNumber(token: string): number | null {
  if (!token) {
    return null;
  }
  const numeric = Number(token);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 7) {
    return numeric;
  }
  const chinese = CHINESE_DIGITS[token];
  return chinese ?? null;
}
