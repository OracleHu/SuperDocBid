/**
 * 文件：file-check.ts
 * 职责：在写入数据库和对象存储之前，校验上传文件的扩展名、大小和文件头。
 */
import path from 'node:path';
import { TenderHttpError } from './types';

const PDF_MIME = 'application/pdf';
const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export interface CheckedTenderFile {
  safeName: string;
  extension: '.pdf' | '.docx';
  contentType: string;
}

export function safeTenderFilename(originalName: string): string {
  const base = path
    .basename(originalName)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  const extension = path.extname(base).toLowerCase();
  if (extension !== '.pdf' && extension !== '.docx') {
    throw new TenderHttpError('仅支持 .pdf 或 .docx 文件。', 400, 'INVALID_FILE');
  }
  const stem = base.slice(0, -extension.length).slice(0, 120) || 'tender';
  return `${stem}${extension}`;
}

function hasPdfHeader(bytes: Buffer): boolean {
  return bytes.subarray(0, 5).toString('utf8').startsWith('%PDF-');
}

function hasZipHeader(bytes: Buffer): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

/** 完整接收后的校验。失败时调用方不得写库、不得写对象存储。 */
export function checkTenderFile(
  originalName: string,
  bytes: Buffer,
  maxMb: number,
): CheckedTenderFile {
  if (bytes.length === 0) {
    throw new TenderHttpError('文件是空的。', 400, 'EMPTY_FILE');
  }
  if (bytes.length > maxMb * 1024 * 1024) {
    throw new TenderHttpError(`文件超过 ${maxMb} MB 限制。`, 413, 'FILE_TOO_LARGE');
  }

  const safeName = safeTenderFilename(originalName);
  const extension = path.extname(safeName).toLowerCase() as '.pdf' | '.docx';
  if (extension === '.pdf') {
    if (!hasPdfHeader(bytes)) {
      throw new TenderHttpError('PDF 文件头无效或文件已损坏。', 400, 'CORRUPTED_FILE');
    }
    return { safeName, extension, contentType: PDF_MIME };
  }

  if (!hasZipHeader(bytes)) {
    throw new TenderHttpError('DOCX 文件头无效或文件已损坏。', 400, 'CORRUPTED_FILE');
  }
  return { safeName, extension, contentType: DOCX_MIME };
}

export function originalObjectKey(tenderId: string, safeName: string): string {
  return `tenders/${tenderId}/original/${safeName}`;
}

export function parsedObjectKey(tenderId: string): string {
  return `tenders/${tenderId}/parsed/docling.md`;
}
