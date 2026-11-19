/**
 * 文件：config.ts
 * 职责：环境变量读取与校验，产出全局唯一的 AppConfig。
 */
import path from 'node:path';

export type LlmProvider = 'deepseek' | 'vllm';

export interface AppConfig {
  port: number;
  dataDir: string;
  uploadsDir: string;
  runsDir: string;
  groupProvider: LlmProvider;
  judgeProvider: LlmProvider;
  deepseek: {
    apiKey: string;
    baseURL: string;
    model: string;
    keyLooksPlaceholder: boolean;
  };
  vllm: {
    baseURL: string;
    apiKey: string;
    model: string;
  };
  maxGroupChars: number;
  judgeConcurrency: number;
  uploadMaxMb: number;
  warnings: string[];
}

const PROVIDERS: readonly LlmProvider[] = ['deepseek', 'vllm'];

/** 读取环境变量并 trim，空值回退到默认值。 */
function readString(
  env: Record<string, string | undefined>,
  name: string,
  fallback = '',
): string {
  return (env[name] ?? fallback).trim();
}

/** 校验 provider 只能是 deepseek 或 vllm。 */
function parseProvider(
  env: Record<string, string | undefined>,
  name: string,
  fallback: LlmProvider,
): LlmProvider {
  const raw = readString(env, name, fallback);
  if (!PROVIDERS.includes(raw as LlmProvider)) {
    throw new Error(`${name} 只能是 deepseek 或 vllm，当前值：${raw || '(empty)'}`);
  }
  return raw as LlmProvider;
}

/** 校验整数配置在允许范围内。 */
function parseInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  options: { min: number; max: number },
): number {
  const raw = readString(env, name);
  if (raw === '') {
    return fallback;
  }

  const value = Number(raw);
  if (
    !Number.isInteger(value) ||
    value < options.min ||
    value > options.max
  ) {
    throw new Error(
      `${name} 必须是 ${options.min} 到 ${options.max} 之间的整数，当前值：${raw}`,
    );
  }
  return value;
}

/** 返回 provider 对应的模型名。 */
export function modelNameFor(config: AppConfig, provider: LlmProvider): string {
  return provider === 'deepseek' ? config.deepseek.model : config.vllm.model;
}

/** 判断密钥是否明显是占位值。 */
export function isPlaceholderSecret(value: string): boolean {
  return /your[-_]?|placeholder|example|xxx/i.test(value);
}

/**
 * 配置的唯一入口：端口、数据目录、provider 路由、并发与 token 预算。
 * 测试可传入自定义 env；服务端使用 process.env。
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const port = parseInteger(env, 'PORT', 8200, { min: 1, max: 65_535 });
  const groupProvider = parseProvider(env, 'GROUP_PROVIDER', 'deepseek');
  const judgeProvider = parseProvider(env, 'JUDGE_PROVIDER', 'deepseek');

  const deepseekApiKey = readString(env, 'DEEPSEEK_API_KEY');
  const deepseekBaseURL = readString(
    env,
    'DEEPSEEK_BASE_URL',
    'https://api.deepseek.com',
  );
  const deepseekModel = readString(env, 'DEEPSEEK_MODEL', 'deepseek-flash');

  const vllmBaseURL = readString(env, 'VLLM_BASE_URL', 'http://localhost:8000/v1');
  const vllmApiKey = readString(env, 'VLLM_API_KEY', 'EMPTY') || 'EMPTY';
  const vllmModel = readString(env, 'VLLM_MODEL');

  const usesDeepSeek = groupProvider === 'deepseek' || judgeProvider === 'deepseek';
  const usesVllm = groupProvider === 'vllm' || judgeProvider === 'vllm';

  if (usesDeepSeek && deepseekApiKey === '') {
    throw new Error('使用 DeepSeek 时必须设置 DEEPSEEK_API_KEY。');
  }
  if (usesVllm && vllmModel === '') {
    throw new Error('使用 vLLM 时必须设置 VLLM_MODEL（vLLM 实际加载的模型名）。');
  }

  const warnings: string[] = [];
  const keyLooksPlaceholder =
    deepseekApiKey !== '' && isPlaceholderSecret(deepseekApiKey);
  if (usesDeepSeek && keyLooksPlaceholder) {
    warnings.push(
      'DEEPSEEK_API_KEY 看起来仍是占位值；在工作流调用 LLM 前请填入真实 Key。',
    );
  }

  const dataDir = path.resolve(process.cwd(), readString(env, 'DATA_DIR', 'data'));

  return {
    port,
    dataDir,
    uploadsDir: path.join(dataDir, 'uploads'),
    runsDir: path.join(dataDir, 'runs'),
    groupProvider,
    judgeProvider,
    deepseek: {
      apiKey: deepseekApiKey,
      baseURL: deepseekBaseURL,
      model: deepseekModel,
      keyLooksPlaceholder,
    },
    vllm: {
      baseURL: vllmBaseURL,
      apiKey: vllmApiKey,
      model: vllmModel,
    },
    maxGroupChars: parseInteger(env, 'MAX_GROUP_CHARS', 8_000, {
      min: 500,
      max: 200_000,
    }),
    judgeConcurrency: parseInteger(env, 'JUDGE_CONCURRENCY', 2, {
      min: 1,
      max: 8,
    }),
    uploadMaxMb: parseInteger(env, 'UPLOAD_MAX_MB', 25, { min: 1, max: 200 }),
    warnings,
  };
}

let cachedConfig: AppConfig | undefined;

/** 读取并缓存进程环境配置。 */
export function getConfig(): AppConfig {
  cachedConfig ??= loadConfig();
  return cachedConfig;
}
