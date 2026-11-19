// 内存注册表：上传文档与运行状态/事件。
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { BidAnalysisResult } from '../shared/contracts';
import { readJson, writeJsonAtomic } from './lib/atomicJson';

export interface StoredDocument {
  documentId: string;
  threadId: string;
  path: string;
  originalName: string;
  size: number;
  uploadedAt: string;
}

export type BindDocumentInput = Omit<StoredDocument, 'documentId'>;

/**
 * 内存中的 thread → 上传文档绑定。
 * 同一 thread 新上传会覆盖绑定；旧文件保留用于审计/调试。
 */
export class DocumentRegistry {
  private readonly byId = new Map<string, StoredDocument>();
  private readonly byThread = new Map<string, string>();

  bind(input: BindDocumentInput): StoredDocument {
    const stored: StoredDocument = {
      documentId: randomUUID(),
      ...input,
    };

    this.byId.set(stored.documentId, stored);
    this.byThread.set(stored.threadId, stored.documentId);
    return stored;
  }

  get(documentId: string): StoredDocument | undefined {
    return this.byId.get(documentId);
  }

  getForThread(threadId: string): StoredDocument | undefined {
    const documentId = this.byThread.get(threadId);
    return documentId ? this.byId.get(documentId) : undefined;
  }
}

export type RunStatus = 'running' | 'completed' | 'failed';

export type RunEventType =
  | 'step_started'
  | 'step_completed'
  | 'group_started'
  | 'group_completed'
  | 'warning';

export interface RunEvent {
  type: RunEventType;
  message: string;
  at: string;
}

export interface RunRecord {
  runId: string;
  threadId: string;
  documentId: string;
  requirements: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  events: RunEvent[];
  result?: BidAnalysisResult;
  error?: { message: string };
}

export interface RunRegistryOptions {
  runsDir: string;
  now?: () => Date;
}

export interface CreateRunInput {
  threadId: string;
  documentId: string;
  requirements: string;
}

type RunListener = (event: RunEvent) => void;

const SAFE_RUN_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 内存中的运行状态 + 事件总线。只有最终结果落盘，
 * 因此进程重启后保留已完成结果，但会丢失进行中的运行。
 */
export class RunRegistry {
  private readonly runs = new Map<string, RunRecord>();
  private readonly listeners = new Map<string, Set<RunListener>>();
  private readonly runsDir: string;
  private readonly now: () => Date;

  constructor(options: RunRegistryOptions) {
    this.runsDir = options.runsDir;
    this.now = options.now ?? (() => new Date());
  }

  create(input: CreateRunInput): RunRecord {
    const record: RunRecord = {
      runId: randomUUID(),
      threadId: input.threadId,
      documentId: input.documentId,
      requirements: input.requirements,
      status: 'running',
      startedAt: this.now().toISOString(),
      events: [],
    };

    this.runs.set(record.runId, record);
    return record;
  }

  get(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  emit(runId: string, event: Omit<RunEvent, 'at'>): void {
    const record = this.requireRun(runId);
    if (record.status !== 'running') {
      return;
    }

    const withTimestamp: RunEvent = {
      ...event,
      at: this.now().toISOString(),
    };
    record.events.push(withTimestamp);

    for (const listener of this.listeners.get(runId) ?? []) {
      try {
        listener(withTimestamp);
      } catch {
        // 单个订阅者异常不能中断 workflow。
      }
    }
  }

  subscribe(runId: string, listener: RunListener): () => void {
    this.requireRun(runId);
    let listeners = this.listeners.get(runId);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(runId, listeners);
    }
    listeners.add(listener);

    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) {
        this.listeners.delete(runId);
      }
    };
  }

  async finish(runId: string, result: BidAnalysisResult): Promise<void> {
    const record = this.requireRun(runId);
    if (record.status !== 'running') {
      return;
    }

    // 先原子落盘，再替换内存记录，避免写失败却显示成功。
    const finished: RunRecord = {
      ...record,
      status: 'completed',
      finishedAt: this.now().toISOString(),
      result,
    };

    await this.persist(finished);
    this.runs.set(runId, finished);
  }

  async fail(runId: string, error: Error): Promise<void> {
    const record = this.requireRun(runId);
    if (record.status !== 'running') {
      return;
    }

    const failed: RunRecord = {
      ...record,
      status: 'failed',
      finishedAt: this.now().toISOString(),
      error: { message: error.message },
    };

    await this.persist(failed);
    this.runs.set(runId, failed);
  }

  async readPersisted(runId: string): Promise<RunRecord | undefined> {
    if (!SAFE_RUN_ID.test(runId)) {
      return undefined;
    }
    return readJson<RunRecord>(this.filePath(runId));
  }

  private requireRun(runId: string): RunRecord {
    const record = this.runs.get(runId);
    if (!record) {
      throw new Error(`分析运行不存在：${runId}`);
    }
    return record;
  }

  private filePath(runId: string): string {
    return path.join(this.runsDir, `${runId}.json`);
  }

  private async persist(record: RunRecord): Promise<void> {
    await writeJsonAtomic(this.filePath(record.runId), record);
  }
}
