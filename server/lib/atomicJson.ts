import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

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
