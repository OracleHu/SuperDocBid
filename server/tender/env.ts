/**
 * 文件：env.ts
 * 职责：读取新方案使用的数据库、对象存储和 Docling 配置。
 * 不修改现有 config.ts；旧的分组流程仍走原来的环境变量。
 */
import { TenderHttpError } from './types';

export interface TenderEnv {
  uploadMaxMb: number;
  db: {
    host: string;
    port: number;
    name: string;
    user: string;
    password: string;
    schema: string;
  };
  storage: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    bucket: string;
    region: string;
    forcePathStyle: boolean;
  };
  docling: {
    baseUrl: string;
    healthPath: string;
    convertPath: string;
    timeoutMs: number;
    healthTimeoutMs: number;
    maxRetries: number;
    baseDelayMs: number;
    outputFormat: string;
  };
  summaryModel: {
    provider: 'deepseek' | 'vllm' | 'none';
    baseURL: string;
    apiKey: string;
    model: string;
  };
  step1: {
    modelTimeoutMs: number;
  };
  step2: {
    timeoutMs: number;
    chunkTimeoutMs: number;
    concurrency: number;
    maxRetries: number;
    chunkMaxTokens: number;
  };
  step3: {
    timeoutMs: number;
    batchTimeoutMs: number;
    batchSize: number;
    concurrency: number;
  };
  step4: {
    timeoutMs: number;
    maxOutlineDepth: number;
  };
  step5: {
    timeoutMs: number;
    concurrency: number;
    maxRetries: number;
    ragflowTopK: number;
  };
  step6: {
    concurrency: number;
    timeoutMs: number;
    minImageDimensionPx: number;
  };
  step7: {
    timeoutMs: number;
    sofficeBin: string;
  };
  ragflow: {
    baseUrl: string;
    apiKey: string;
    cacheTtlMs: number;
    timeoutMs: number;
    topK: number;
    minScore: number;
  };
}

function readString(
  env: Record<string, string | undefined>,
  name: string,
  fallback = '',
): string {
  return (env[name] ?? fallback).trim();
}

function readInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = readString(env, name);
  if (raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TenderHttpError(
      `${name} 必须是 ${min} 到 ${max} 之间的整数。`,
      500,
      'INVALID_CONFIG',
    );
  }
  return value;
}

function requireString(
  env: Record<string, string | undefined>,
  name: string,
): string {
  const value = readString(env, name);
  if (value === '') {
    throw new TenderHttpError(`缺少环境变量 ${name}。`, 500, 'INVALID_CONFIG');
  }
  return value;
}

export function loadTenderEnv(
  env: Record<string, string | undefined> = process.env,
): TenderEnv {
  const schema = requireString(env, 'DB_SCHEMA');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new TenderHttpError('DB_SCHEMA 只能包含字母、数字和下划线。', 500, 'INVALID_CONFIG');
  }

  const groupProvider = readString(env, 'GROUP_PROVIDER', 'deepseek');
  const deepseekKey = readString(env, 'DEEPSEEK_API_KEY');
  const vllmModel = readString(env, 'VLLM_MODEL');
  const summaryModel =
    groupProvider === 'vllm' && vllmModel !== ''
      ? {
          provider: 'vllm' as const,
          baseURL: readString(env, 'VLLM_BASE_URL', 'http://localhost:8000/v1'),
          apiKey: readString(env, 'VLLM_API_KEY', 'EMPTY') || 'EMPTY',
          model: vllmModel,
        }
      : deepseekKey !== ''
        ? {
            provider: 'deepseek' as const,
            baseURL: readString(env, 'DEEPSEEK_BASE_URL', 'https://api.deepseek.com'),
            apiKey: deepseekKey,
            model: readString(env, 'DEEPSEEK_MODEL', 'deepseek-flash'),
          }
        : {
            provider: 'none' as const,
            baseURL: '',
            apiKey: '',
            model: '',
          };

  return {
    uploadMaxMb: readInteger(env, 'UPLOAD_MAX_MB', 25, 1, 200),
    db: {
      host: requireString(env, 'DB_HOST'),
      port: readInteger(env, 'DB_PORT', 5432, 1, 65_535),
      name: requireString(env, 'DB_NAME'),
      user: requireString(env, 'DB_USER'),
      password: readString(env, 'DB_PASSWORD'),
      schema,
    },
    storage: {
      endpoint: requireString(env, 'STORAGE_ENDPOINT'),
      accessKey: requireString(env, 'STORAGE_ACCESS_KEY'),
      secretKey: requireString(env, 'STORAGE_SECRET_KEY'),
      bucket: requireString(env, 'STORAGE_BUCKET'),
      region: readString(env, 'STORAGE_REGION', 'us-east-1'),
      forcePathStyle: readString(env, 'STORAGE_FORCE_PATH_STYLE', 'true') !== 'false',
    },
    docling: {
      baseUrl: requireString(env, 'DOCLING_SERVER_URL').replace(/\/$/, ''),
      healthPath: readString(env, 'DOCLING_HEALTH_PATH', '/health'),
      convertPath: readString(env, 'DOCLING_CONVERT_PATH', '/v1/convert/file'),
      timeoutMs: readInteger(env, 'DOCLING_TIMEOUT_MS', 180_000, 1_000, 600_000),
      healthTimeoutMs: readInteger(env, 'DOCLING_HEALTH_TIMEOUT_MS', 5_000, 100, 60_000),
      maxRetries: readInteger(env, 'DOCLING_MAX_RETRIES', 2, 0, 5),
      baseDelayMs: readInteger(env, 'DOCLING_RETRY_BASE_DELAY_MS', 1_000, 0, 60_000),
      outputFormat: readString(env, 'DOCLING_OUTPUT_FORMAT', 'md'),
    },
    summaryModel,
    step1: {
      modelTimeoutMs: readInteger(env, 'STEP1_MODEL_TIMEOUT_MS', 45_000, 1_000, 3_600_000),
    },
    step2: {
      timeoutMs: readInteger(env, 'STEP2_TIMEOUT_MS', 3_600_000, 1_000, 3_600_000),
      chunkTimeoutMs: readInteger(env, 'STEP2_CHUNK_TIMEOUT_MS', 1_800_000, 5_000, 3_600_000),
      concurrency: readInteger(env, 'LLM_EXTRACT_CONCURRENCY', 3, 1, 8),
      maxRetries: readInteger(env, 'LLM_EXTRACT_MAX_RETRIES', 2, 0, 5),
      chunkMaxTokens: readInteger(env, 'LLM_CHUNK_MAX_TOKENS', 7_000, 500, 20_000),
    },
    step3: {
      timeoutMs: readInteger(env, 'STEP3_TIMEOUT_MS', 3_600_000, 1_000, 3_600_000),
      batchTimeoutMs: readInteger(env, 'STEP3_BATCH_TIMEOUT_MS', 1_800_000, 5_000, 3_600_000),
      batchSize: readInteger(env, 'STEP3_BATCH_SIZE', 15, 1, 50),
      concurrency: readInteger(env, 'STEP3_BATCH_CONCURRENCY', 3, 1, 8),
    },
    step4: {
      timeoutMs: readInteger(env, 'STEP4_TIMEOUT_MS', 1_800_000, 1_000, 3_600_000),
      maxOutlineDepth: readInteger(env, 'STEP4_MAX_OUTLINE_DEPTH', 4, 2, 6),
    },
    step5: {
      timeoutMs: readInteger(env, 'STEP5_TIMEOUT_MS', 1_800_000, 1_000, 3_600_000),
      concurrency: readInteger(env, 'STEP5_SECTION_CONCURRENCY', 2, 1, 8),
      maxRetries: readInteger(env, 'STEP5_MAX_RETRIES', 1, 0, 3),
      ragflowTopK: readInteger(env, 'STEP5_RAGFLOW_TOP_K', 8, 1, 20),
    },
    step6: {
      concurrency: readInteger(env, 'STEP6_FETCH_CONCURRENCY', 4, 1, 8),
      timeoutMs: readInteger(env, 'STEP6_FETCH_TIMEOUT_MS', 30_000, 1_000, 120_000),
      minImageDimensionPx: readInteger(env, 'STEP6_MIN_IMAGE_DIMENSION_PX', 400, 1, 4_000),
    },
    step7: {
      timeoutMs: readInteger(env, 'STEP7_TIMEOUT_MS', 600_000, 1_000, 3_600_000),
      sofficeBin: readString(env, 'SOFFICE_BIN', 'soffice'),
    },
    ragflow: {
      baseUrl: readString(env, 'RAGFLOW_BASE_URL').replace(/\/$/, ''),
      apiKey: readString(env, 'RAGFLOW_API_KEY'),
      cacheTtlMs: readInteger(env, 'RAGFLOW_DATASET_CACHE_TTL_MS', 180_000, 0, 3_600_000),
      timeoutMs: readInteger(env, 'RAGFLOW_TIMEOUT_MS', 15_000, 100, 120_000),
      topK: readInteger(env, 'RAGFLOW_TOP_K', 3, 1, 20),
      minScore: readScore(env, 'RAGFLOW_MIN_SCORE', 0.45),
    },
  };
}

function readScore(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = readString(env, name);
  if (raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new TenderHttpError(`${name} 必须是 0 到 1 之间的数字。`, 500, 'INVALID_CONFIG');
  }
  return value;
}
