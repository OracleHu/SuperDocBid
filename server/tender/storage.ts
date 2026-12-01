/**
 * 文件：storage.ts
 * 职责：把招标原件和 Docling Markdown 写到 S3 兼容对象存储。
 */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { TenderEnv } from './env';

function statusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const meta = (error as { $metadata?: { httpStatusCode?: number } }).$metadata;
  return meta?.httpStatusCode;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : '';
}

function isMissing(error: unknown): boolean {
  const name = errorName(error);
  return (
    statusCode(error) === 404 ||
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    name === 'NoSuchBucket'
  );
}

function bucketAlreadyExists(error: unknown): boolean {
  const name = errorName(error);
  return (
    statusCode(error) === 409 ||
    name === 'BucketAlreadyOwnedByYou' ||
    name === 'BucketAlreadyExists'
  );
}

export class ObjectStorage {
  private readonly client: S3Client;

  constructor(
    private readonly bucket: string,
    options: {
      endpoint: string;
      region: string;
      forcePathStyle: boolean;
      accessKey: string;
      secretKey: string;
    },
  ) {
    this.client = new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle,
      credentials: {
        accessKeyId: options.accessKey,
        secretAccessKey: options.secretKey,
      },
    });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch (createError) {
        if (!bucketAlreadyExists(createError)) {
          throw createError;
        }
      }
    }
  }

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
    await this.client.send(
      new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      { abortSignal: AbortSignal.timeout(30_000) },
    );
  }

  async getObject(key: string, timeoutMs = 30_000): Promise<Buffer> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { abortSignal: AbortSignal.timeout(timeoutMs) },
    );
    const bytes = await response.Body?.transformToByteArray();
    if (!bytes || bytes.length === 0) {
      throw new Error(`对象存储中的文件是空的：${key}`);
    }
    return Buffer.from(bytes);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
        { abortSignal: AbortSignal.timeout(30_000) },
      );
      return true;
    } catch (error) {
      if (isMissing(error)) {
        return false;
      }
      throw error;
    }
  }

  async deleteObject(key: string): Promise<void> {
    await this.client
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
      .catch(() => undefined);
  }
}

export function createObjectStorage(env: TenderEnv): ObjectStorage {
  return new ObjectStorage(env.storage.bucket, {
    endpoint: env.storage.endpoint,
    region: env.storage.region,
    forcePathStyle: env.storage.forcePathStyle,
    accessKey: env.storage.accessKey,
    secretKey: env.storage.secretKey,
  });
}
