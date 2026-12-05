/**
 * 文件：superdoc.ts
 * 职责：SuperDoc SDK 的 Node 无头封装，串行执行查询、写入、保存和关闭。
 * 数据流：DOCX 路径 → Document API target → mutation receipt → 输出 DOCX。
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
type ReplaceParams = Parameters<BoundDocApi['replace']>[0];
type CreateParagraphParams = Parameters<
  BoundDocApi['create']['paragraph']
>[0];
type FormatShadingParams = Parameters<BoundDocApi['format']['shading']>[0];
type TableInsertRowParams = Parameters<
  BoundDocApi['tables']['insertRow']
>[0];
type TableCellTextParams = Parameters<BoundDocApi['tables']['setCellText']>[0];
type TableShadingParams = Parameters<BoundDocApi['tables']['setShading']>[0];
type TableCellsResult = Awaited<
  ReturnType<BoundDocApi['tables']['getCells']>
>;
type TableResult = Awaited<ReturnType<BoundDocApi['tables']['get']>>;
type SaveParams = Parameters<BoundDocApi['save']>[0];

/** Phase 0 统一使用纯黄色标记所有新写入的数据。 */
const WRITTEN_DATA_COLOR = '#FFFF00';

type TextSelectionTarget = Extract<
  NonNullable<ReplaceParams>['target'],
  { kind: 'selection' }
>;

export interface SuperdocTextReplacementInput {
  find: string;
  replacement: string;
}

/** 在唯一锚点段落之后插入一个新段落。 */
export interface SuperdocParagraphInsertInput {
  anchorText: string;
  text: string;
}

/** 表格写入既支持已知单元格 ID，也支持表格 ID 加行列坐标。 */
export interface SuperdocTableCellWriteInput {
  tableNodeId?: string;
  cellNodeId?: string;
  rowIndex?: number;
  columnIndex?: number;
  text: string;
}

/** 在表格末尾插入一行，并按列顺序写入单元格数据。 */
export interface SuperdocTableRowInsertInput {
  tableNodeId: string;
  cells: string[];
}

/** 写入操作返回目标信息和 SDK receipt，供调用方继续核对。 */
export interface SuperdocWriteResult {
  operation:
    | 'replaceText'
    | 'insertParagraph'
    | 'writeTableCell'
    | 'insertTableRow';
  target: Record<string, unknown>;
  receipts: unknown[];
}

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
  close(
    handle: SuperdocDocumentHandle,
    options?: { discard?: boolean },
  ): Promise<void>;
  readBlocks(
    path: string,
    options?: ListBlocksParams,
  ): Promise<SuperdocBlocksListResult>;
  /** 查找唯一文本并替换，同时给替换后的文本添加黄色底色。 */
  replaceText(
    handle: SuperdocDocumentHandle,
    input: SuperdocTextReplacementInput,
  ): Promise<SuperdocWriteResult>;
  /** 与 replaceText 相同，但不加黄色底色。步骤七填母版时使用。 */
  replaceTextPlain(
    handle: SuperdocDocumentHandle,
    input: SuperdocTextReplacementInput,
  ): Promise<SuperdocWriteResult>;
  /** 在唯一锚点段落之后插入黄色底色的新段落。 */
  insertParagraphAfter(
    handle: SuperdocDocumentHandle,
    input: SuperdocParagraphInsertInput,
  ): Promise<SuperdocWriteResult>;
  /** 与 insertParagraphAfter 相同，但不加黄色底色。 */
  insertParagraphAfterPlain(
    handle: SuperdocDocumentHandle,
    input: SuperdocParagraphInsertInput,
  ): Promise<SuperdocWriteResult>;
  /** 写入一个表格单元格，同时给整个单元格添加黄色底色。 */
  writeTableCell(
    handle: SuperdocDocumentHandle,
    input: SuperdocTableCellWriteInput,
  ): Promise<SuperdocWriteResult>;
  /** 与 writeTableCell 相同，但不加黄色底色。 */
  writeTableCellPlain(
    handle: SuperdocDocumentHandle,
    input: SuperdocTableCellWriteInput,
  ): Promise<SuperdocWriteResult>;
  /** 插入表格行，并将每个新单元格写入为黄色底色。 */
  insertTableRow(
    handle: SuperdocDocumentHandle,
    input: SuperdocTableRowInsertInput,
  ): Promise<SuperdocWriteResult>;
  /** 与 insertTableRow 相同，但不加黄色底色。 */
  insertTableRowPlain(
    handle: SuperdocDocumentHandle,
    input: SuperdocTableRowInsertInput,
  ): Promise<SuperdocWriteResult>;
  /** 将当前会话保存到独立输出文件，保护原始 DOCX 不被覆盖。 */
  save(
    handle: SuperdocDocumentHandle,
    outputPath: string,
  ): Promise<unknown>;
  dispose(): Promise<void>;
}

/** 内部 SDK 类型：仅用于依赖注入与测试替身。 */
export interface SuperdocSdkDocument {
  blocks: {
    list(options?: ListBlocksParams): Promise<SuperdocBlocksListResult>;
  };
  close(options?: { discard?: boolean }): Promise<unknown> | unknown;
  create?: Pick<BoundDocApi['create'], 'paragraph'>;
  replace?: BoundDocApi['replace'];
  format?: Pick<BoundDocApi['format'], 'shading'>;
  tables?: Pick<
    BoundDocApi['tables'],
    | 'get'
    | 'insertRow'
    | 'setCellText'
    | 'setShading'
    | 'getCells'
  >;
  save?: BoundDocApi['save'];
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

type WritableSuperdocDocument = SuperdocSdkDocument & {
  create: Pick<BoundDocApi['create'], 'paragraph'>;
  replace: BoundDocApi['replace'];
  format: Pick<BoundDocApi['format'], 'shading'>;
  tables: Pick<
    BoundDocApi['tables'],
    | 'get'
    | 'insertRow'
    | 'setCellText'
    | 'setShading'
    | 'getCells'
  >;
  save: BoundDocApi['save'];
};

type WritableCapability =
  | 'replace'
  | 'paragraph'
  | 'formatShading'
  | 'tableGet'
  | 'tableInsertRow'
  | 'tableGetCells'
  | 'tableSetCellText'
  | 'tableSetShading';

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

  async function close(
    handle: SuperdocDocumentHandle,
    options: { discard?: boolean } = {},
  ): Promise<void> {
    await enqueue(async () => {
      const entry = documents.get(handle.id);
      if (!entry) {
        return;
      }
      documents.delete(handle.id);
      // 输出副本已保存后，显式丢弃内存会话，避免 SDK 要求再次保存原文。
      await entry.document.close(options);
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
      await close(handle, { discard: true }).catch(() => undefined);
    }
  }

  /** 校验句柄是否具备 Phase 0 所需的写入和保存能力。 */
  function writableDocument(
    handle: SuperdocDocumentHandle,
    capabilities: readonly WritableCapability[] = [
      'replace',
      'paragraph',
      'formatShading',
      'tableGet',
      'tableInsertRow',
      'tableGetCells',
      'tableSetCellText',
      'tableSetShading',
    ],
  ): WritableSuperdocDocument {
    const entry = documents.get(handle.id);
    if (!entry) {
      throw new Error('文档句柄不存在或已关闭。');
    }

    const document = entry.document;
    const supported: Record<WritableCapability, boolean> = {
      replace: Boolean(document.replace),
      paragraph: Boolean(document.create?.paragraph),
      formatShading: Boolean(document.format?.shading),
      tableGet: Boolean(document.tables?.get),
      tableInsertRow: Boolean(document.tables?.insertRow),
      tableGetCells: Boolean(document.tables?.getCells),
      tableSetCellText: Boolean(document.tables?.setCellText),
      tableSetShading: Boolean(document.tables?.setShading),
    };
    const missing = capabilities.find((capability) => !supported[capability]);
    if (missing) {
      throw new Error(`当前 SuperDoc 文档句柄不支持所需写入 API：${missing}。`);
    }

    return document as WritableSuperdocDocument;
  }

  /** 统一读取 block 的完整文本，兼容 SDK 只返回预览文本的情况。 */
  function textOf(block: SuperdocBlock): string {
    return block.text ?? block.textPreview ?? '';
  }

  /** 按 Document API mental model 构造稳定的文本 range target。 */
  function selectionTarget(
    blockId: string,
    start: number,
    end: number,
  ): TextSelectionTarget {
    return {
      kind: 'selection',
      start: { kind: 'text', blockId, offset: start },
      end: { kind: 'text', blockId, offset: end },
    } as TextSelectionTarget;
  }

  /** 文本必须唯一命中，避免把写入误应用到错误的段落。 */
  function requireUniqueTextTarget(
    blocks: SuperdocBlocksListResult['blocks'],
    needle: string,
  ): { blockId: string; nodeType: SuperdocBlockType; start: number; end: number } {
    const matches = blocks.flatMap((block) => {
      const text = textOf(block);
      const start = text.indexOf(needle);
      return start < 0
        ? []
        : [
            {
              blockId: block.nodeId,
              nodeType: block.nodeType,
              start,
              end: start + needle.length,
            },
          ];
    });

    if (matches.length === 0) {
      throw new Error(`未找到待替换文本：${needle}`);
    }
    if (matches.length > 1) {
      throw new Error(`待替换文本不唯一：${needle}`);
    }
    return matches[0];
  }

  /** 校验 SDK 写入 receipt，避免把失败的响应当成成功写入继续执行。 */
  function requireSuccessfulReceipt(
    receipt: unknown,
    operation: string,
  ): void {
    const outer = receipt as
      | { success?: unknown; receipt?: { success?: unknown } }
      | null;
    const success =
      outer?.success === true || outer?.receipt?.success === true;
    if (!success) {
      throw new Error(
        `${operation} 未返回成功 receipt：${JSON.stringify(receipt)}`,
      );
    }
  }

  /** 执行文本替换、重新获取 revision、设置黄色底色并返回两个 receipt。 */
  async function replaceText(
    handle: SuperdocDocumentHandle,
    input: SuperdocTextReplacementInput,
    highlight = true,
  ): Promise<SuperdocWriteResult> {
    if (!input.find) {
      throw new Error('待替换文本不能为空。');
    }
    if (!input.replacement) {
      throw new Error('替换文本不能为空。');
    }

    return enqueue(async () => {
      const document = writableDocument(handle, highlight ? ['replace', 'formatShading'] : ['replace']);
      const before = await document.blocks.list({ includeText: true });
      const match = requireUniqueTextTarget(before.blocks, input.find);
      const target = selectionTarget(match.blockId, match.start, match.end);
      const replacementTarget = selectionTarget(
        match.blockId,
        match.start,
        match.start + input.replacement.length,
      );
      const replaceReceipt = await document.replace({
        target,
        text: input.replacement,
        changeMode: 'direct',
        expectedRevision: before.revision,
      } as ReplaceParams);
      requireSuccessfulReceipt(replaceReceipt, '文本替换');
      const receipts: unknown[] = [replaceReceipt];
      if (highlight) {
        const afterReplace = await document.blocks.list({ includeText: true });
        const shadingReceipt = await document.format.shading({
          target: replacementTarget,
          // 文本背景必须写入 fill；color 只会生成前景颜色，Word 中看不到底色。
          value: { fill: WRITTEN_DATA_COLOR },
          changeMode: 'direct',
          expectedRevision: afterReplace.revision,
        } as FormatShadingParams);
        requireSuccessfulReceipt(shadingReceipt, '文本黄色底色设置');
        receipts.push(shadingReceipt);
      }

      return {
        operation: 'replaceText',
        target: { blockId: match.blockId, start: match.start, end: match.end },
        receipts,
      };
    });
  }

  /** 先解析表格单元格身份，再写入文本并设置整个单元格的黄色底色。 */
  async function writeTableCell(
    handle: SuperdocDocumentHandle,
    input: SuperdocTableCellWriteInput,
    highlight = true,
  ): Promise<SuperdocWriteResult> {
    if (!input.text) {
      throw new Error('表格单元格写入文本不能为空。');
    }
    const hasCell = Boolean(input.cellNodeId);
    const hasCoordinates =
      Boolean(input.tableNodeId) &&
      Number.isInteger(input.rowIndex) &&
      Number.isInteger(input.columnIndex);
    if (!hasCell && !hasCoordinates) {
      throw new Error('表格单元格必须提供 cellNodeId，或提供 tableNodeId、rowIndex、columnIndex。');
    }

    return enqueue(async () => {
      const document = writableDocument(handle, highlight
        ? ['tableGetCells', 'tableSetCellText', 'tableSetShading']
        : ['tableGetCells', 'tableSetCellText']);
      const before = await document.blocks.list({ includeText: true });
      let cellNodeId = input.cellNodeId;
      let textTarget: TableCellTextParams;

      if (cellNodeId) {
        textTarget = {
          target: { kind: 'block', nodeType: 'tableCell', nodeId: cellNodeId },
          text: input.text,
          changeMode: 'direct',
          expectedRevision: before.revision,
        } as TableCellTextParams;
      } else {
        const tableNodeId = input.tableNodeId as string;
        const rowIndex = input.rowIndex as number;
        const columnIndex = input.columnIndex as number;
        const cells = (await document.tables.getCells({
          target: { kind: 'block', nodeType: 'table', nodeId: tableNodeId },
        })) as TableCellsResult;
        const cell = cells.cells.find(
          (entry) =>
            entry.rowIndex === rowIndex && entry.columnIndex === columnIndex,
        );
        if (!cell) {
          throw new Error(`未找到表格单元格：第 ${rowIndex} 行，第 ${columnIndex} 列。`);
        }
        cellNodeId = cell.nodeId;
        textTarget = {
          target: { kind: 'block', nodeType: 'table', nodeId: tableNodeId },
          rowIndex,
          columnIndex,
          text: input.text,
          changeMode: 'direct',
          expectedRevision: before.revision,
        } as TableCellTextParams;
      }

      const textReceipt = await document.tables.setCellText(textTarget);
      requireSuccessfulReceipt(textReceipt, '表格单元格文本写入');
      const receipts: unknown[] = [textReceipt];
      if (highlight) {
        const afterText = await document.blocks.list({ includeText: true });
        const shadingReceipt = await document.tables.setShading({
          target: { kind: 'block', nodeType: 'tableCell', nodeId: cellNodeId },
          color: WRITTEN_DATA_COLOR,
          changeMode: 'direct',
          expectedRevision: afterText.revision,
        } as TableShadingParams);
        requireSuccessfulReceipt(shadingReceipt, '表格单元格黄色底色设置');
        receipts.push(shadingReceipt);
      }

      return {
        operation: 'writeTableCell',
        target: { cellNodeId },
        receipts,
      };
    });
  }

  /** 在唯一锚点之后创建段落，并对新段落的全部文本设置黄色底色。 */
  async function insertParagraphAfter(
    handle: SuperdocDocumentHandle,
    input: SuperdocParagraphInsertInput,
    highlight = true,
  ): Promise<SuperdocWriteResult> {
    if (!input.anchorText) {
      throw new Error('段落插入锚点不能为空。');
    }
    if (!input.text) {
      throw new Error('插入段落文本不能为空。');
    }

    return enqueue(async () => {
      const document = writableDocument(handle, highlight ? ['paragraph', 'formatShading'] : ['paragraph']);
      const before = await document.blocks.list({ includeText: true });
      const anchor = requireUniqueTextTarget(before.blocks, input.anchorText);
      const createReceipt = await document.create.paragraph({
        at: {
          kind: 'after',
          target: {
            kind: 'block',
            nodeType: anchor.nodeType,
            nodeId: anchor.blockId,
          },
        },
        text: input.text,
        changeMode: 'direct',
        expectedRevision: before.revision,
      } as CreateParagraphParams);
      requireSuccessfulReceipt(createReceipt, '段落插入');

      const paragraphNodeId = createReceipt.paragraph.nodeId;
      const receipts: unknown[] = [createReceipt];
      if (highlight) {
        const afterCreate = await document.blocks.list({ includeText: true });
        const shadingReceipt = await document.format.shading({
          target: selectionTarget(
            paragraphNodeId,
            0,
            input.text.length,
          ),
          // 文本背景必须写入 fill；color 只会生成前景颜色，Word 中看不到底色。
          value: { fill: WRITTEN_DATA_COLOR },
          changeMode: 'direct',
          expectedRevision: afterCreate.revision,
        } as FormatShadingParams);
        requireSuccessfulReceipt(shadingReceipt, '插入段落黄色底色设置');
        receipts.push(shadingReceipt);
      }

      return {
        operation: 'insertParagraph',
        target: {
          anchorBlockId: anchor.blockId,
          anchorNodeType: anchor.nodeType,
          paragraphNodeId,
        },
        receipts,
      };
    });
  }

  /** 在表格末尾插入一行，再按 SDK 返回的真实 cell nodeId 写入每个单元格。 */
  async function insertTableRow(
    handle: SuperdocDocumentHandle,
    input: SuperdocTableRowInsertInput,
    highlight = true,
  ): Promise<SuperdocWriteResult> {
    if (!input.tableNodeId) {
      throw new Error('表格 nodeId 不能为空。');
    }
    if (input.cells.length === 0 || input.cells.some((text) => !text)) {
      throw new Error('新增表格行必须包含非空单元格文本。');
    }

    return enqueue(async () => {
      const document = writableDocument(handle, highlight
        ? ['tableGet', 'tableInsertRow', 'tableGetCells', 'tableSetCellText', 'tableSetShading']
        : ['tableGet', 'tableInsertRow', 'tableGetCells', 'tableSetCellText']);
      const before = await document.blocks.list({ includeText: true });
      const table = (await document.tables.get({
        target: {
          kind: 'block',
          nodeType: 'table',
          nodeId: input.tableNodeId,
        },
      })) as TableResult;
      if (table.rows < 1 || table.columns < input.cells.length) {
        throw new Error(
          `表格列数不足：需要 ${input.cells.length} 列，实际 ${table.columns} 列。`,
        );
      }

      // rowIndex 使用当前行数表示追加位置；position=below 让 SDK 明确按末行之后插入。
      const insertReceipt = await document.tables.insertRow({
        target: {
          kind: 'block',
          nodeType: 'table',
          nodeId: input.tableNodeId,
        },
        rowIndex: table.rows - 1,
        position: 'below',
        count: 1,
        changeMode: 'direct',
        expectedRevision: before.revision,
      } as TableInsertRowParams);
      requireSuccessfulReceipt(insertReceipt, '表格行插入');

      await document.blocks.list({ includeText: true });
      const newRowCells = (await document.tables.getCells({
        target: {
          kind: 'block',
          nodeType: 'table',
          nodeId: input.tableNodeId,
        },
        rowIndex: table.rows,
      })) as TableCellsResult;
      const cells = newRowCells.cells
        .filter((cell) => cell.rowIndex === table.rows)
        .sort((left, right) => left.columnIndex - right.columnIndex);
      if (cells.length < input.cells.length) {
        throw new Error(
          `新增表格行单元格数量不足：需要 ${input.cells.length} 个，实际 ${cells.length} 个。`,
        );
      }

      const receipts: unknown[] = [insertReceipt];
      for (const [columnIndex, text] of input.cells.entries()) {
        const cell = cells[columnIndex];
        // 每次变更都会推进 revision；每个单元格写入前都必须读取最新版本。
        const beforeCellText = await document.blocks.list({ includeText: true });
        const textReceipt = await document.tables.setCellText({
          target: {
            kind: 'block',
            nodeType: 'tableCell',
            nodeId: cell.nodeId,
          },
          text,
          changeMode: 'direct',
          expectedRevision: beforeCellText.revision,
        } as TableCellTextParams);
        requireSuccessfulReceipt(textReceipt, '新增表格单元格文本写入');
        receipts.push(textReceipt);

        if (highlight) {
          const afterText = await document.blocks.list({ includeText: true });
          const shadingReceipt = await document.tables.setShading({
            target: {
              kind: 'block',
              nodeType: 'tableCell',
              nodeId: cell.nodeId,
            },
            color: WRITTEN_DATA_COLOR,
            changeMode: 'direct',
            expectedRevision: afterText.revision,
          } as TableShadingParams);
          requireSuccessfulReceipt(shadingReceipt, '新增表格单元格黄色底色设置');
          receipts.push(shadingReceipt);
        }
      }

      return {
        operation: 'insertTableRow',
        target: {
          tableNodeId: input.tableNodeId,
          rowIndex: table.rows,
          cellNodeIds: cells.slice(0, input.cells.length).map((cell) => cell.nodeId),
        },
        receipts,
      };
    });
  }

  /** 保存到新路径，明确禁止 Phase 0 覆盖输入文档。 */
  async function save(
    handle: SuperdocDocumentHandle,
    outputPath: string,
  ): Promise<unknown> {
    if (!outputPath || outputPath.trim() === '') {
      throw new Error('输出文档路径不能为空。');
    }

    return enqueue(async () => {
      const entry = documents.get(handle.id);
      if (!entry) {
        throw new Error('文档句柄不存在或已关闭。');
      }
      if (!entry.document.save) {
        throw new Error('当前 SuperDoc 文档句柄不支持保存 API。');
      }

      const absoluteOutputPath = path.resolve(outputPath);
      if (absoluteOutputPath === entry.handle.path) {
        throw new Error('Phase 0 只能保存到原文之外的输出路径。');
      }
      return entry.document.save({
        out: absoluteOutputPath,
        mode: 'final',
        // 允许重新生成已有输出副本，但前面的路径校验仍禁止覆盖原始 DOCX。
        force: true,
      } as SaveParams);
    });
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

  return {
    open,
    listBlocks,
    close,
    readBlocks,
    replaceText,
    replaceTextPlain: (handle, input) => replaceText(handle, input, false),
    insertParagraphAfter,
    insertParagraphAfterPlain: (handle, input) => insertParagraphAfter(handle, input, false),
    writeTableCell,
    writeTableCellPlain: (handle, input) => writeTableCell(handle, input, false),
    insertTableRow,
    insertTableRowPlain: (handle, input) => insertTableRow(handle, input, false),
    save,
    dispose,
  };
}
