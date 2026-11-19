/**
 * 文件：superdoc.ts
 * 职责：SuperDoc SDK 的 Node 无头封装，串行执行 open → blocks.list → close。
 * 数据流：DOCX 路径 → SDK 原始 block 列表（不做改写/过滤）。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { SuperDocClient } from '@superdoc/sdk';
import type { BoundDocApi } from '@superdoc/sdk';
import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* SDK 原始类型                                                        */
/* ------------------------------------------------------------------ */

export type SuperdocBlocksListResult = Awaited<
  ReturnType<BoundDocApi['blocks']['list']>
>;
export type SuperdocBlock = SuperdocBlocksListResult['blocks'][number];
export type SuperdocBlockType = SuperdocBlock['nodeType'];
export type ListBlocksParams = NonNullable<
  Parameters<BoundDocApi['blocks']['list']>[0]
>;

export interface SuperdocDocumentHandle {
  readonly id: string;
  readonly path: string;
}

export interface SuperdocApi {
  open(input: {
    path: string;
    sessionId?: string;
  }): Promise<SuperdocDocumentHandle>;
  listBlocks(
    handle: SuperdocDocumentHandle,
    options?: ListBlocksParams,
  ): Promise<SuperdocBlocksListResult>;
  close(handle: SuperdocDocumentHandle): Promise<void>;
  readBlocks(
    path: string,
    options?: ListBlocksParams,
  ): Promise<SuperdocBlocksListResult>;
  dispose(): Promise<void>;
}

/** 内部 SDK 类型：仅用于依赖注入与测试替身。 */
export interface SuperdocSdkDocument {
  blocks: {
    list(options?: ListBlocksParams): Promise<SuperdocBlocksListResult>;
  };
  close(): Promise<unknown> | unknown;
}

export interface SuperdocSdkClient {
  open(params: {
    doc: string;
    sessionId: string;
  }): Promise<SuperdocSdkDocument>;
  dispose(): Promise<void> | void;
}

export type SuperdocClientFactory = () => SuperdocSdkClient;

/* ------------------------------------------------------------------ */
/* Zod schema                                                         */
/* ------------------------------------------------------------------ */

export const SuperdocBlockTypeSchema = z.enum([
  'paragraph',
  'heading',
  'listItem',
  'table',
  'tableRow',
  'tableCell',
  'tableOfContents',
  'image',
  'sdt',
]);

/** 只校验 workflow 会用到的字段；其余字段由 passthrough 原样保留。 */
export const SuperdocBlockSchema = z
  .object({
    ordinal: z.number().int().nonnegative(),
    nodeId: z.string(),
    nodeType: SuperdocBlockTypeSchema,
    textPreview: z.string().nullable().optional(),
    text: z.string().nullable().optional(),
    isEmpty: z.boolean().optional(),
    styleId: z.string().nullable().optional(),
    headingLevel: z.number().int().positive().optional(),
    paragraphNumbering: z
      .object({
        numId: z.number().optional(),
        level: z.number().optional(),
      })
      .passthrough()
      .optional(),
    numbering: z
      .object({
        marker: z.string(),
        path: z.array(z.number()),
        kind: z.enum(['ordered', 'bullet']),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/* ------------------------------------------------------------------ */
/* 独立 API 实现                                                       */
/* ------------------------------------------------------------------ */

const defaultClientFactory: SuperdocClientFactory = () =>
  new SuperDocClient() as unknown as SuperdocSdkClient;

interface OpenDocument {
  handle: SuperdocDocumentHandle;
  document: SuperdocSdkDocument;
}

export interface CreateSuperdocApiOptions {
  createClient?: SuperdocClientFactory;
}

/** 创建一个串行执行 SuperDoc RPC 的 API 实例。 */
export function createSuperdocApi(
  options: CreateSuperdocApiOptions = {},
): SuperdocApi {
  const createClient = options.createClient ?? defaultClientFactory;
  const documents = new Map<string, OpenDocument>();
  let client: SuperdocSdkClient | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  // 串行化所有 SDK RPC：内嵌 host 一次只处理一个操作。
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = queue.then(run, run);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function ensureClient(): SuperdocSdkClient {
    client ??= createClient();
    return client;
  }

  async function resetClient(): Promise<void> {
    const existing = client;
    client = undefined;
    if (existing) {
      await Promise.resolve(existing.dispose()).catch(() => undefined);
    }
  }

  async function open(input: {
    path: string;
    sessionId?: string;
  }): Promise<SuperdocDocumentHandle> {
    if (!input.path || input.path.trim() === '') {
      throw new Error('文档路径不能为空。');
    }

    return enqueue(async () => {
      const absolutePath = path.resolve(input.path);
      const sdkClient = ensureClient();

      try {
        const document = await sdkClient.open({
          doc: absolutePath,
          sessionId: input.sessionId?.trim() || randomUUID(),
        });
        const handle: SuperdocDocumentHandle = {
          id: randomUUID(),
          path: absolutePath,
        };
        documents.set(handle.id, { handle, document });
        return handle;
      } catch (error) {
        await resetClient();
        throw error;
      }
    });
  }

  async function listBlocks(
    handle: SuperdocDocumentHandle,
    options: ListBlocksParams = {},
  ): Promise<SuperdocBlocksListResult> {
    return enqueue(async () => {
      const entry = documents.get(handle.id);
      if (!entry) {
        throw new Error('文档句柄不存在或已关闭。');
      }

      // 数据流：SDK 原始参数 → blocks.list() → 原始结果直接返回。
      return entry.document.blocks.list({
        includeText: true,
        ...options,
      });
    });
  }

  async function close(handle: SuperdocDocumentHandle): Promise<void> {
    await enqueue(async () => {
      const entry = documents.get(handle.id);
      if (!entry) {
        return;
      }
      documents.delete(handle.id);
      await entry.document.close();
    });
  }

  // workflow 入口：open → list → close，list 抛错也会执行 close。
  async function readBlocks(
    filePath: string,
    options: ListBlocksParams = {},
  ): Promise<SuperdocBlocksListResult> {
    const handle = await open({ path: filePath });
    try {
      return await listBlocks(handle, options);
    } finally {
      await close(handle).catch(() => undefined);
    }
  }

  async function dispose(): Promise<void> {
    await enqueue(async () => {
      for (const [id, entry] of documents) {
        documents.delete(id);
        await Promise.resolve(entry.document.close()).catch(() => undefined);
      }
      await resetClient();
    });
  }

  return { open, listBlocks, close, readBlocks, dispose };
}
