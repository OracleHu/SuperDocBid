/**
 * 文件：state.ts
 * 职责：管理上传文档与 workflow 运行状态，并以原子方式持久化最终运行结果。
 * 数据流：http.ts 上传 → DocumentRegistry；chat.ts 创建 RunRecord
 * → workflow 步骤 emit 事件 → 前端订阅者；workflow 完成/失败 → data/runs/{runId}.json。
 */
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { GroupingResult } from '../shared/contracts';

export interface StoredDocument {
  documentId: string;
  threadId: string;
  path: string;
  originalName: string;
  size: number;
  uploadedAt: string;
}

export type BindDocumentInput = StoredDocument;

/**
 * 内存中的 thread → 上传文档绑定。
 * 同一 thread 新上传会覆盖绑定；旧文件保留用于审计/调试。
 */
export class DocumentRegistry {
  private readonly byId = new Map<string, StoredDocument>();
  private readonly byThread = new Map<string, string>();

  /**
   * 绑定一个新上传文档，并覆盖该 thread 的旧绑定。
   * 后续 chat.ts 只拿 threadId 查询，不需要在聊天请求中重新传文件路径。
   */
  bind(stored: BindDocumentInput): StoredDocument {
    this.byId.set(stored.documentId, stored);
    this.byThread.set(stored.threadId, stored.documentId);
    return stored;
  }

  /** 按 documentId 查询文档。 */
  get(documentId: string): StoredDocument | undefined {
    return this.byId.get(documentId);
  }

  /** 按 threadId 查询当前绑定的文档。 */
  getForThread(threadId: string): StoredDocument | undefined {
    const documentId = this.byThread.get(threadId);
    return documentId ? this.byId.get(documentId) : undefined;
  }
}

export type RunStatus = 'running' | 'completed' | 'failed';

export type RunEventType = 'step_started' | 'step_completed';

export interface RunEvent {
  type: RunEventType;
  message: string;
  at: string;
}

export interface RunRecord {
  runId: string;
  threadId: string;
  documentId: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  events: RunEvent[];
  result?: GroupingResult;
  error?: { message: string };
}

export interface RunRegistryOptions {
  runsDir: string;
  now?: () => Date;
}

export interface CreateRunInput {
  threadId: string;
  documentId: string;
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

  /**
   * 创建一个 running 状态的运行记录。
   * runId 是本次解析/分组的主键，workflow 每个步骤事件和最终 groups.json 结果都关联它。
   */
  create(input: CreateRunInput): RunRecord {
    const record: RunRecord = {
      runId: randomUUID(),
      threadId: input.threadId,
      documentId: input.documentId,
      status: 'running',
      startedAt: this.now().toISOString(),
      events: [],
    };

    this.runs.set(record.runId, record);
    return record;
  }

  /** 读取内存中的运行记录。 */
  get(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  /**
   * 写入一条运行事件并通知订阅者。
   * step1-document-parse.ts 和 step2-group-generation.ts 调用本方法；
   * chat.ts 的订阅者将事件转换为 AG-UI 聊天文本。
   */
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

  /** 订阅运行事件，返回取消订阅函数。 */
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

  /**
   * 标记运行完成并原子落盘。
   * result 已包含 groups.json 路径和分组摘要；这里额外保存 data/runs/{runId}.json，供查询接口读取。
   */
  async finish(runId: string, result: GroupingResult): Promise<void> {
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

  /** 标记运行失败并原子落盘。 */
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

  /** 从 data/runs/{id}.json 读取已完成结果。 */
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

/**
 * Windows 下对同一目标并发 rename 会报 EPERM。
 * 因此在进程内串行化同一路径的写入；读方仍只会看到完整文件。
 */
const writeLocks = new Map<string, Promise<void>>();

async function withWriteLock<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = writeLocks.get(key) ?? Promise.resolve();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = previous.then(() => gate);
  writeLocks.set(key, next);

  await previous.catch(() => undefined);
  try {
    return await run();
  } finally {
    release();
    if (writeLocks.get(key) === next) {
      writeLocks.delete(key);
    }
  }
}

/**
 * 先写入同目录临时文件，再 rename 到目标路径，
 * 保证读方不会看到写了一半的 JSON。
 */
export async function writeJsonAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  await withWriteLock(filePath, async () => {
    const directory = path.dirname(filePath);
    await mkdir(directory, { recursive: true });

    const temporary = path.join(
      directory,
      `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );

    try {
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      await rename(temporary, filePath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  });
}

export async function readJson<T>(filePath: string): Promise<T | undefined> {
  try {
    const text = await readFile(filePath, 'utf8');
    return JSON.parse(text) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
