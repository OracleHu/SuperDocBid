/**
 * 文件：upload-service.ts
 * 职责：校验通过后写入 bid.projects 和对象存储，再异步触发 Step 1。
 * 校验失败或双写失败时不留下数据库记录和对象。
 */
import { createHash } from 'node:crypto';
import { databaseFailureNotice } from '../../shared/failure-notices';
import { checkTenderFile, originalObjectKey } from './file-check';
import { createTenderId, createWorkflowRunId } from './ids';
import type { ProjectStore } from './db';
import type { ObjectStorage } from './storage';
import { TenderHttpError, type ParseTenderInput } from './types';

export interface TenderUploadResult {
  tenderId: string;
  workflowRunId: string;
  objectKey: string;
  status: 'parsing';
}

export interface AcceptTenderUploadDeps {
  projects: Pick<ProjectStore, 'ensureSchema' | 'insertUploading' | 'deleteById' | 'markParsing'>;
  storage: Pick<ObjectStorage, 'ensureBucket' | 'putObject' | 'deleteObject'>;
  trigger: (input: ParseTenderInput) => void;
  maxMb: number;
  now?: () => Date;
  newTenderId?: (now: Date) => string;
  newWorkflowRunId?: (now: Date) => string;
}

async function compensate(
  deps: AcceptTenderUploadDeps,
  tenderId: string,
  objectKey: string,
  removeObject: boolean,
): Promise<void> {
  if (removeObject) {
    await deps.storage.deleteObject(objectKey).catch(() => undefined);
  }
  await deps.projects.deleteById(tenderId).catch(() => undefined);
}

export async function acceptTenderUpload(
  file: { filename: string; bytes: Buffer },
  deps: AcceptTenderUploadDeps,
): Promise<TenderUploadResult> {
  const checked = checkTenderFile(file.filename, file.bytes, deps.maxMb);
  const now = (deps.now ?? (() => new Date()))();
  const tenderId = (deps.newTenderId ?? createTenderId)(now);
  const objectKey = originalObjectKey(tenderId, checked.safeName);
  const sha256 = createHash('sha256').update(file.bytes).digest('hex');

  await deps.projects.ensureSchema();
  await deps.storage.ensureBucket();

  try {
    await deps.projects.insertUploading({
      id: tenderId,
      originalFilename: checked.safeName,
      originalObjectKey: objectKey,
      sourceFileSha256: sha256,
      fileSize: file.bytes.length,
    });
  } catch (error) {
    throw new TenderHttpError(databaseFailureNotice(error).message, 500, 'UPLOAD_FAILED');
  }

  try {
    await deps.storage.putObject(objectKey, file.bytes, checked.contentType);
  } catch (error) {
    await compensate(deps, tenderId, objectKey, true);
    throw new TenderHttpError(
      `写入对象存储失败：${error instanceof Error ? error.message : '存储错误'}`,
      500,
      'UPLOAD_FAILED',
    );
  }

  const workflowRunId = (deps.newWorkflowRunId ?? createWorkflowRunId)(now);
  try {
    await deps.projects.markParsing(tenderId, workflowRunId);
  } catch (error) {
    await compensate(deps, tenderId, objectKey, true);
    throw new TenderHttpError(databaseFailureNotice(error).message, 500, 'UPLOAD_FAILED');
  }

  deps.trigger({
    tenderId,
    workflowRunId,
    objectKey,
    forceReparse: false,
    stopAfterParse: false,
  });

  return {
    tenderId,
    workflowRunId,
    objectKey,
    status: 'parsing',
  };
}
