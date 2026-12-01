/**
 * 文件：export-pdf.ts
 * 职责：用本机 LibreOffice 把 docx 转成 PDF，再从大纲或书签读出章节页码。
 * soffice 和后端在同一台机器上。转换使用独立用户配置，避免并行任务抢同一个配置目录。
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { displayPage } from './export-docx';

const execFileAsync = promisify(execFile);

interface PdfOutlineItem {
  title?: string;
  dest?: unknown;
  items?: PdfOutlineItem[];
}

interface PdfDocument {
  getOutline(): Promise<PdfOutlineItem[] | null>;
  getDestination(dest: string): Promise<unknown>;
  getPageIndex(ref: unknown): Promise<number>;
  getDestinations?: () => Promise<Map<string, unknown> | Record<string, unknown>>;
  destroy?: () => Promise<void> | void;
}

export async function convertDocxToPdf(docxPath: string, outDir: string, sofficeBin: string, timeoutMs: number): Promise<string> {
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
    ], { timeout: timeoutMs, windowsHide: true });
  } finally {
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
  const pdfPath = path.join(outDir, `${path.basename(docxPath, path.extname(docxPath))}.pdf`);
  await readFile(pdfPath);
  return pdfPath;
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
