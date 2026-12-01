/**
 * 文件：ids.ts
 * 职责：生成 tender_id 与 workflow_run_id。字符只含字母、数字和下划线。
 */
import { randomBytes } from 'node:crypto';

function formatYmd(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

export function randomIdSuffix(length = 6): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(length);
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join('');
}

export function createTenderId(now = new Date(), suffix = randomIdSuffix()): string {
  return `tnd_${formatYmd(now)}_${suffix}`;
}

export function createDraftId(now = new Date(), suffix = randomIdSuffix()): string {
  return `dft_${formatYmd(now)}_${suffix}`;
}

export function createWorkflowRunId(
  now = new Date(),
  suffix = randomIdSuffix(),
): string {
  return `run_${formatYmd(now)}_${suffix}`;
}
