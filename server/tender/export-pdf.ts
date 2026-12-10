/**
 * 文件：export-pdf.ts
 * 职责：用本机 LibreOffice 把 docx 转成 PDF，再从大纲或书签读出章节页码。
 * soffice 和后端在同一台机器上。转换使用独立用户配置，避免并行任务抢同一个配置目录。
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { displayPage } from './export-docx';

const execFileAsync = promisify(execFile);

export interface PdfPageText {
  /** PDF 1-based 物理页码 */
  pdfPage: number;
  /** 从页眉/页脚识别出的显示页码（识别不到时为 null） */
  printedPage: number | null;
  /** 本页全部文本 */
  text: string;
}

interface PdfOutlineItem {
  title?: string;
  dest?: unknown;
  items?: PdfOutlineItem[];
}

interface PdfTextContentItem {
  str?: string;
  transform?: number[];
}

interface PdfPageProxy {
  getViewport(params: { scale: number }): { height: number; width: number };
  getTextContent(): Promise<{ items: PdfTextContentItem[] }>;
}

interface PdfDocument {
  numPages?: number;
  getPage?(pageNumber: number): Promise<PdfPageProxy>;
  getOutline(): Promise<PdfOutlineItem[] | null>;
  getDestination(dest: string): Promise<unknown>;
  getPageIndex(ref: unknown): Promise<number>;
  getDestinations?: () => Promise<Map<string, unknown> | Record<string, unknown>>;
  destroy?: () => Promise<void> | void;
}

export async function convertDocxToPdf(
  docxPath: string,
  outDir: string,
  sofficeBin: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  await mkdir(outDir, { recursive: true });
  const profileDir = path.join(os.tmpdir(), 'bid-soffice', `${process.pid}-${Date.now()}`);
  await mkdir(profileDir, { recursive: true });
  try {
    await execFileAsync(sofficeBin, [
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      '--headless',
      '--norestore',
      '--convert-to',
      'pdf',
      '--outdir',
      outDir,
      docxPath,
    ], { timeout: timeoutMs, windowsHide: true, signal });
  } finally {
    await rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }).catch(() => undefined);
  }
  const pdfPath = path.join(outDir, `${path.basename(docxPath, path.extname(docxPath))}.pdf`);
  await readFile(pdfPath);
  return pdfPath;
}

function parseFooterHeaderPageNumber(bandText: string, maxPage: number): number | null {
  const cleaned = bandText.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned === '' || cleaned.length > 60) {
    return null;
  }
  const patterns = [
    /第\s*(\d{1,4})\s*页(?:\s*[/／共]\s*第?\s*\d{1,4}\s*页?)?/,
    /(?:^|\s)Page\s+(\d{1,4})(?:\s+of\s+\d{1,4})?(?:\s|$)/i,
    /^[-—–·•\s]*(\d{1,4})[-—–·•\s]*$/,
    /(?:^|\s)(\d{1,4})\s*[/／]\s*\d{1,4}(?:\s|$)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(cleaned);
    if (!match) {
      continue;
    }
    const num = Number(match[1]);
    if (Number.isInteger(num) && num >= 1 && num <= maxPage) {
      return num;
    }
  }
  return null;
}

/** 读取 PDF 每一页的全部文本，并尝试识别页眉/页脚中印刷的显示页码。 */
export async function extractPdfPageTexts(pdfPath: string, signal?: AbortSignal): Promise<PdfPageText[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as {
    getDocument: (source: { data: Uint8Array; disableWorker?: boolean; verbosity?: number }) => { promise: Promise<PdfDocument> };
  };
  const data = new Uint8Array(await readFile(pdfPath));
  const doc = await pdfjs.getDocument({ data, disableWorker: true, verbosity: 0 }).promise;
  try {
    const total = doc.numPages ?? 0;
    const pages: PdfPageText[] = [];
    for (let pageNum = 1; pageNum <= total; pageNum += 1) {
      if (signal?.aborted) {
        throw new Error('已停止操作');
      }
      if (!doc.getPage) {
        break;
      }
      const page = await doc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1 });
      const height = viewport.height || 842;
      const content = await page.getTextContent();
      const allParts: string[] = [];
      const footerParts: string[] = [];
      const headerParts: string[] = [];

      for (const item of content.items) {
        const str = (item.str ?? '').trim();
        if (str === '') {
          continue;
        }
        allParts.push(str);
        const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number'
          ? item.transform[5]
          : null;
        if (y !== null) {
          if (y <= height * 0.12) {
            footerParts.push(str);
          } else if (y >= height * 0.9) {
            headerParts.push(str);
          }
        }
      }

      const printedPage = parseFooterHeaderPageNumber(footerParts.join(' '), total)
        ?? parseFooterHeaderPageNumber(headerParts.join(' '), total);

      pages.push({
        pdfPage: pageNum,
        printedPage,
        text: allParts.join(' ').replace(/\s+/g, ' ').trim(),
      });
    }
    return pages;
  } finally {
    await doc.destroy?.();
  }
}

const STALE_TEMP_AGE_MS = 30 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
let lastCleanupAt = 0;

/** 兜底清理异常退出/强杀遗留超过 30 分钟的临时 PDF 与 soffice 配置目录，防止服务器磁盘累积。 */
async function cleanupStalePdfTempDirs(): Promise<void> {
  const now = Date.now();
  if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) {
    return;
  }
  lastCleanupAt = now;
  const tmpRoot = os.tmpdir();
  try {
    const entries = await readdir(tmpRoot);
    await Promise.all(
      entries
        .filter((name) => name.startsWith('bid-validate-pdf-') || name.startsWith('bid-export-'))
        .map(async (name) => {
          const full = path.join(tmpRoot, name);
          const info = await stat(full).catch(() => null);
          if (info && now - info.mtimeMs > STALE_TEMP_AGE_MS) {
            await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
          }
        }),
    );
    const sofficeRoot = path.join(tmpRoot, 'bid-soffice');
    const profiles = await readdir(sofficeRoot).catch(() => []);
    await Promise.all(
      profiles.map(async (name) => {
        const full = path.join(sofficeRoot, name);
        const info = await stat(full).catch(() => null);
        if (info && now - info.mtimeMs > STALE_TEMP_AGE_MS) {
          await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
        }
      }),
    );
  } catch {
    // 兜底清理失败不影响主流程。
  }
}

/** 把内存中的 .docx 转为临时 PDF 并提取逐页文本（用完立即删除临时目录，并定期清理异常遗留目录）。 */
export async function convertDocxBytesToPdfPages(
  docxBytes: Buffer,
  sofficeBin: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PdfPageText[]> {
  if (signal?.aborted) {
    throw new Error('已停止操作');
  }
  void cleanupStalePdfTempDirs();
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'bid-validate-pdf-'));
  try {
    const docxPath = path.join(workDir, 'response.docx');
    await writeFile(docxPath, docxBytes);
    const pdfPath = await convertDocxToPdf(docxPath, workDir, sofficeBin, timeoutMs, signal);
    return await extractPdfPageTexts(pdfPath, signal);
  } finally {
    await rm(workDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }).catch(() => undefined);
  }
}

export async function extractSectionPagesFromPdf(
  pdfPath: string,
  bodyStartPdfPage: number,
  bookmarks: Record<string, string>,
  titles: Array<{ sectionId: string; title: string }>,
): Promise<Record<string, number>> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as {
    getDocument: (source: { data: Uint8Array; disableWorker?: boolean; verbosity?: number }) => { promise: Promise<PdfDocument> };
  };
  const data = new Uint8Array(await readFile(pdfPath));
  const doc = await pdfjs.getDocument({ data, disableWorker: true, verbosity: 0 }).promise;
  try {
    const pages: Record<string, number> = {};
    const remember = (label: string, pdfPage: number) => {
      const sectionId = bookmarks[label] ?? titles.find((item) => item.title === label)?.sectionId;
      if (!sectionId || pages[sectionId]) {
        return;
      }
      pages[sectionId] = displayPage(pdfPage, bodyStartPdfPage);
    };
    await walkOutline(await doc.getOutline(), async (item) => {
      const title = (item.title ?? '').trim();
      const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
      const page = await pageNumber(doc, dest);
      if (title && page) {
        remember(title, page);
      }
    });
    if (doc.getDestinations) {
      const destinations = await doc.getDestinations();
      const entries = destinations instanceof Map ? destinations.entries() : Object.entries(destinations);
      for (const [name, dest] of entries) {
        const page = await pageNumber(doc, dest);
        if (page) {
          remember(name, page);
        }
      }
    }
    return pages;
  } finally {
    await doc.destroy?.();
  }
}

async function walkOutline(items: PdfOutlineItem[] | null, visit: (item: PdfOutlineItem) => Promise<void>): Promise<void> {
  if (!items) {
    return;
  }
  for (const item of items) {
    await visit(item);
    if (item.items && item.items.length > 0) {
      await walkOutline(item.items, visit);
    }
  }
}

async function pageNumber(doc: PdfDocument, dest: unknown): Promise<number | undefined> {
  if (!Array.isArray(dest) || !dest[0]) {
    return undefined;
  }
  const index = await doc.getPageIndex(dest[0]);
  return index + 1;
}
