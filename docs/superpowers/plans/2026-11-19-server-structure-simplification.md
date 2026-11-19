# Server 结构简化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `server/` 从 14 个非测试文件、10 个分散测试文件，精简为 10 个按职责命名的源文件和 8 个集中在 `server/tests/` 的测试文件，并补齐逐文件说明与中文注释。

**Architecture:** 按职责合并：HTTP 层 (`http.ts`)、状态层 (`state.ts`)、SuperDoc 封装 (`superdoc.ts`)、聊天层 (`chat.ts`)、分析组装层 (`analysis.ts`)、workflow 三个文件 (`steps.ts` / `grouping.ts` / `schemas.ts`)。删除未注册的 SuperDoc Mastra tool、parse 步骤的调试落盘、重复的手写类型。行为、HTTP 契约、环境变量和 Mastra workflow 编排保持不变。

**Tech Stack:** Node 24、TypeScript、Express 5、Mastra、CopilotKit AG-UI、SuperDoc SDK、Zod、Node test runner (`tsx --test`)。

**设计文档:** [2026-11-19-server-structure-simplification-design.md](../specs/2026-11-19-server-structure-simplification-design.md)

---

## 执行前提

- 当前会话 Bash 不可用；执行前必须切换到允许 Bash 的权限模式。
- 仓库目前没有任何 commit，Task 0 先建立基线，再创建重构分支。
- 每个 Task 结束时都应保持 `npm test`、`npm run typecheck` 通过；不通过不要进入下一个 Task。
- 所有 commit 信息结尾附上：

  ```
  Co-Authored-By: Claude Code <noreply@anthropic.com>
  ```

## 文件结构总览

创建/重命名后的最终结构：

```
server/
  index.ts
  config.ts
  http.ts
  state.ts
  superdoc.ts
  chat.ts
  analysis.ts
  workflow/
    steps.ts
    grouping.ts
    schemas.ts
server/tests/
  config.test.ts
  http.test.ts
  state.test.ts
  superdoc.test.ts
  chat.test.ts
  analysis.test.ts
  workflow/
    steps.test.ts
    grouping.test.ts
```

---

### Task 0: 建立基线提交与重构分支

**Files:**
- Modify: 无（仅 git 操作）

- [ ] **Step 1: 确认待提交内容与忽略项**

Run:

```bash
git status --short
```

Expected: 只列出源码、配置、文档（`.env`、`data/`、`dist/`、`.claude/`、根目录 `*.blocks.json`、`*.docx` 不出现）。

- [ ] **Step 2: 建立基线提交**

Run:

```bash
git add -A
git commit -m "chore: baseline before server structure simplification" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: commit 创建成功。

- [ ] **Step 3: 创建重构分支**

Run:

```bash
git switch -c refactor/server-structure
```

Expected: 当前分支变为 `refactor/server-structure`。

---

### Task 1: 测试文件集中到 `server/tests/`

**Files:**
- Move:
  - `server/config.test.ts` → `server/tests/config.test.ts`
  - `server/routes.test.ts` → `server/tests/http.test.ts`
  - `server/services.test.ts` → `server/tests/state.test.ts`
  - `server/lib/atomicJson.test.ts` → `server/tests/atomicJson.test.ts`
  - `server/superdoc/index.test.ts` → `server/tests/superdoc.test.ts`
  - `server/copilot.test.ts` → `server/tests/chat.test.ts`
  - `server/mastra.test.ts` → `server/tests/analysis.test.ts`
  - `server/workflow/grouping.test.ts` → `server/tests/workflow/grouping.test.ts`
  - `server/workflow/steps.test.ts` → `server/tests/workflow/steps.test.ts`
  - `server/workflow/prompts.test.ts` → `server/tests/workflow/prompts.test.ts`

本 Task 只移动测试并修正相对路径，源文件名保持不变，保证测试仍然通过。

- [ ] **Step 1: 移动测试文件**

Run:

```bash
mkdir -p server/tests/workflow
git mv server/config.test.ts server/tests/config.test.ts
git mv server/routes.test.ts server/tests/http.test.ts
git mv server/services.test.ts server/tests/state.test.ts
git mv server/lib/atomicJson.test.ts server/tests/atomicJson.test.ts
git mv server/superdoc/index.test.ts server/tests/superdoc.test.ts
git mv server/copilot.test.ts server/tests/chat.test.ts
git mv server/mastra.test.ts server/tests/analysis.test.ts
git mv server/workflow/grouping.test.ts server/tests/workflow/grouping.test.ts
git mv server/workflow/steps.test.ts server/tests/workflow/steps.test.ts
git mv server/workflow/prompts.test.ts server/tests/workflow/prompts.test.ts
```

- [ ] **Step 2: 修正 import 路径**

对每个文件做且只做下列替换：

`server/tests/config.test.ts`
- `from './config'` → `from '../config'`

`server/tests/http.test.ts`
- `from '../shared/contracts'` → `from '../../shared/contracts'`
- `from './config'` → `from '../config'`
- `from './routes'` → `from '../routes'`
- `from './services'` → `from '../services'`

`server/tests/state.test.ts`
- `from '../shared/contracts'` → `from '../../shared/contracts'`
- `from './services'` → `from '../services'`

`server/tests/atomicJson.test.ts`
- `from './atomicJson'` → `from '../lib/atomicJson'`

`server/tests/superdoc.test.ts`
- `from './index'` → `from '../superdoc'`

`server/tests/chat.test.ts`
- `from '../shared/contracts'` → `from '../../shared/contracts'`
- `from './services'` → `from '../services'`
- `from './copilot'` → `from '../copilot'`
- `from './workflow/schemas'` → `from '../workflow/schemas'`

`server/tests/analysis.test.ts`
- `from './config'` → `from '../config'`
- `from './mastra'` → `from '../mastra'`

`server/tests/workflow/grouping.test.ts`
- `from '../superdoc'` → `from '../../superdoc'`
- `from './grouping'` → `from '../../workflow/grouping'`

`server/tests/workflow/steps.test.ts`
- `from '../../shared/contracts'` → `from '../../../shared/contracts'`
- `from '../services'` → `from '../../services'`
- `from '../superdoc'` → `from '../../superdoc'`
- `from './bidWorkflow'` → `from '../../workflow/bidWorkflow'`
- `from './schemas'` → `from '../../workflow/schemas'`
- `from './steps'` → `from '../../workflow/steps'`

`server/tests/workflow/prompts.test.ts`
- `from '../superdoc'` → `from '../../superdoc'`
- `from './prompts'` → `from '../../workflow/prompts'`

- [ ] **Step 3: 运行测试**

Run:

```bash
npm test
```

Expected: `tests 71`、`pass 71`、`fail 0`。

- [ ] **Step 4: 运行类型检查**

Run:

```bash
npm run typecheck
```

Expected: 退出码 0，无错误输出。

- [ ] **Step 5: 提交**

Run:

```bash
git add -A
git commit -m "test: move server tests into server/tests" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 合并 `services.ts` + `lib/atomicJson.ts` → `state.ts`

**Files:**
- Move: `server/services.ts` → `server/state.ts`
- Modify: `server/state.ts`（合并原子 JSON 读写、更新文件头、补注释）
- Modify: `server/workflow/steps.ts`（删除调试落盘与相关 import）
- Modify: `server/app.ts`、`server/copilot.ts`、`server/mastra.ts`、`server/workflow/bidWorkflow.ts`、`server/index.ts`
- Modify: `scripts/parse-blocks.ts`
- Move: `server/tests/state.test.ts`（合并 `server/tests/atomicJson.test.ts` 内容）
- Delete: `server/lib/atomicJson.ts`、`server/tests/atomicJson.test.ts`

- [ ] **Step 1: 先把测试改为导入新模块（预期失败）**

把 `server/tests/state.test.ts` 的 import 改为：

```ts
import { RunRegistry, type RunEvent } from '../state';
```

把 `server/tests/http.test.ts` 的 `from '../services'` 改为 `from '../state'`。
把 `server/tests/chat.test.ts` 的 `from '../services'` 改为 `from '../state'`。
把 `server/tests/workflow/steps.test.ts` 的 `from '../../services'` 改为 `from '../../state'`。

Run:

```bash
npx tsx --test server/tests/state.test.ts
```

Expected: FAIL，提示找不到模块 `../state`。

- [ ] **Step 2: 重命名源文件**

Run:

```bash
git mv server/services.ts server/state.ts
```

- [ ] **Step 3: 把原子 JSON 读写合并进 `state.ts`**

`server/state.ts` 顶部 import 改为：

```ts
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { BidAnalysisResult } from '../shared/contracts';
```

删除原有的：

```ts
import { readJson, writeJsonAtomic } from './lib/atomicJson';
```

文件头替换为：

```ts
/**
 * 文件：state.ts
 * 职责：文档与运行状态的内存注册表，以及运行结果的原子 JSON 持久化。
 * 数据流：上传绑定 thread → 文档；workflow 事件 → 订阅者；最终结果 → data/runs/{id}.json。
 */
```

把原 `server/lib/atomicJson.ts` 的以下内容原样追加到 `state.ts` 末尾：

```ts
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
```

Run:

```bash
git rm server/lib/atomicJson.ts
```

- [ ] **Step 4: 更新所有 import**

- `server/app.ts`：`from './services'` → `from './state'`
- `server/copilot.ts`：`from './services'` → `from './state'`
- `server/mastra.ts`：`from './services'` → `from './state'`
- `server/workflow/bidWorkflow.ts`：`from '../services'` → `from '../state'`
- `server/workflow/steps.ts`：`from '../services'` → `from '../state'`
- `server/index.ts`：`from './services'` → `from './state'`
- `scripts/parse-blocks.ts`：`from '../server/lib/atomicJson'` → `from '../server/state'`

- [ ] **Step 5: 删除 parse 步骤的调试落盘**

在 `server/workflow/steps.ts` 中删除：

```ts
import path from 'node:path';
```

```ts
import { writeJsonAtomic } from '../lib/atomicJson';
```

并把：

```ts
      // 临时调试：把 SDK 原始结果原样写到当前工作目录。
      const blocksDir = path.resolve('.');
      const blocksFile = path.join(blocksDir, `${runId}.blocks.json`);
      await writeJsonAtomic(blocksFile, result);
      const displayPath = path
        .relative(blocksDir, blocksFile)
        .split(path.sep)
        .join('/');

      runs.emit(runId, {
        type: 'step_completed',
        message: `解析完成：${blocks.length} 个块（block JSON：${displayPath}）`,
      });
```

替换为：

```ts
      runs.emit(runId, {
        type: 'step_completed',
        message: `解析完成：${blocks.length} 个块`,
      });
```

- [ ] **Step 6: 合并原子 JSON 测试**

把 `server/tests/atomicJson.test.ts` 的 4 个测试追加到 `server/tests/state.test.ts` 末尾，并把：

```ts
import { RunRegistry, type RunEvent } from '../state';
```

合并为：

```ts
import {
  RunRegistry,
  readJson,
  writeJsonAtomic,
  type RunEvent,
} from '../state';
```

同时把 `server/tests/state.test.ts` 顶部的 `node:fs/promises` import 扩展为：

```ts
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
```

删除：

```bash
git rm server/tests/atomicJson.test.ts
```

- [ ] **Step 7: 运行测试**

Run:

```bash
npx tsx --test server/tests/state.test.ts
npm test
```

Expected: state 测试通过；全量 `tests 71`、`pass 71`、`fail 0`。

- [ ] **Step 8: 类型检查**

Run:

```bash
npm run typecheck
```

Expected: 退出码 0。

- [ ] **Step 9: 提交**

Run:

```bash
git add -A
git commit -m "refactor: merge services and atomic json into state" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 合并 `app.ts` + `routes.ts` → `http.ts`

**Files:**
- Move: `server/routes.ts` → `server/http.ts`
- Modify: `server/http.ts`（追加 `createApp`、合并 import、文件头）
- Modify: `server/index.ts`
- Delete: `server/app.ts`
- Modify: `server/tests/http.test.ts`

- [ ] **Step 1: 先把测试改为导入新模块（预期失败）**

在 `server/tests/http.test.ts` 中把 `from '../routes'` 改为 `from '../http'`。

Run:

```bash
npx tsx --test server/tests/http.test.ts
```

Expected: FAIL，提示找不到模块 `../http`。

- [ ] **Step 2: 重命名并合并**

Run:

```bash
git mv server/routes.ts server/http.ts
git rm server/app.ts
```

`server/http.ts` 的 import 替换为：

```ts
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import express, {
  Router,
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import multer from 'multer';
import type {
  BidAnalysisResult,
  UploadedDocumentInfo,
} from '../shared/contracts';
import { createCopilotRouter } from './copilot';
import { modelNameFor, type AppConfig } from './config';
import type { DocumentRegistry, RunRegistry } from './state';
import type { WorkflowInput } from './workflow/schemas';
```

文件头替换为：

```ts
/**
 * 文件：http.ts
 * 职责：Express 应用装配与 HTTP 路由（health、DOCX 上传、run 查询）。
 * 数据流：浏览器请求 → CopilotKit/上传/查询路由 → workflow 与 RunRegistry。
 */
```

把原 `server/app.ts` 的 `createApp` 追加到 `http.ts` 末尾：

```ts
export interface AppDependencies {
  config: AppConfig;
  documents: DocumentRegistry;
  runs: RunRegistry;
  startWorkflow: (input: WorkflowInput) => Promise<BidAnalysisResult>;
}

/**
 * 数据流：浏览器请求 → CopilotKit/上传/查询路由 → workflow/RunRegistry。
 */
export function createApp(deps: AppDependencies): Express {
  const app = express();

  // CopilotKit 必须先于 express.json 挂载，避免提前消费 AG-UI 请求体。
  app.use(
    createCopilotRouter({
      documents: deps.documents,
      runs: deps.runs,
      startWorkflow: deps.startWorkflow,
    }),
  );

  app.use(express.json({ limit: '1mb' }));

  app.use(
    '/api/health',
    createHealthRouter({ config: deps.config, superdoc: 'ready' }),
  );

  app.use(
    '/api/documents',
    createDocumentsRouter({
      uploadsDir: deps.config.uploadsDir,
      uploadMaxMb: deps.config.uploadMaxMb,
      registry: deps.documents,
    }),
  );

  app.use('/api/runs', createRunsRouter({ runs: deps.runs }));

  app.use((_request: Request, response: Response) => {
    response.status(404).json({ code: 'NOT_FOUND', message: '接口不存在。' });
  });

  app.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      _next: NextFunction,
    ) => {
      const message =
        error instanceof Error ? error.message : '服务器内部错误。';
      response.status(500).json({ code: 'INTERNAL_ERROR', message });
    },
  );

  return app;
}
```

- [ ] **Step 3: 更新入口**

`server/index.ts`：

```ts
import { createApp } from './http';
```

- [ ] **Step 4: 运行测试**

Run:

```bash
npx tsx --test server/tests/http.test.ts
npm test
```

Expected: `tests 71`、`pass 71`、`fail 0`。

- [ ] **Step 5: 类型检查并提交**

Run:

```bash
npm run typecheck
git add -A
git commit -m "refactor: merge express assembly and routes into http" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 拍平 `superdoc/` 并删除未注册的 Mastra tool

**Files:**
- Move: `server/superdoc/index.ts` → `server/superdoc.ts`
- Modify: `server/superdoc.ts`（删除 tool、两个 schema、更新文件头）
- Modify: `server/tests/superdoc.test.ts`（删除 tool 测试与相关 helper）
- Delete: 空目录 `server/superdoc/`

- [ ] **Step 1: 先删测试（预期测试数减少）**

在 `server/tests/superdoc.test.ts` 中：

- import 改为：

  ```ts
  import {
    createSuperdocApi,
    type ListBlocksParams,
    type SuperdocApi,
    type SuperdocBlocksListResult,
    type SuperdocSdkClient,
    type SuperdocSdkDocument,
  } from '../superdoc';
  ```

- 删除从 `/* Mastra tool */` 分隔注释开始到文件末尾的全部内容（包含 `ParseableSchema`、`createFakeApi` 与两个 tool 测试）。

Run:

```bash
npx tsx --test server/tests/superdoc.test.ts
```

Expected: 通过（此时源文件尚未删除 tool，测试只少了 2 个）。

- [ ] **Step 2: 拍平并删除 tool 实现**

Run:

```bash
git mv server/superdoc/index.ts server/superdoc.ts
rmdir server/superdoc
```

在 `server/superdoc.ts` 中：

- 删除 `import { createTool } from '@mastra/core/tools';`
- 删除 `ListBlocksResultSchema` 定义（以 `export const ListBlocksResultSchema` 开始的对象）
- 删除 `ListBlocksParamsSchema` 定义（以 `export const ListBlocksParamsSchema` 开始的对象）
- 删除从 `/* Mastra tool 适配层（本期未注册） */` 到文件末尾的全部内容

文件头替换为：

```ts
/**
 * 文件：superdoc.ts
 * 职责：SuperDoc SDK 的 Node 无头封装，串行执行 open → blocks.list → close。
 * 数据流：DOCX 路径 → SDK 原始 block 列表（不做改写/过滤）。
 */
```

- [ ] **Step 3: 运行测试**

Run:

```bash
npx tsx --test server/tests/superdoc.test.ts
npm test
```

Expected: `tests 69`、`pass 69`、`fail 0`。

- [ ] **Step 4: 类型检查并提交**

Run:

```bash
npm run typecheck
git add -A
git commit -m "refactor: flatten superdoc api and remove unused tool adapter" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: `copilot.ts` → `chat.ts`

**Files:**
- Move: `server/copilot.ts` → `server/chat.ts`
- Modify: `server/http.ts`
- Modify: `server/tests/chat.test.ts`

- [ ] **Step 1: 先把测试改为导入新模块（预期失败）**

在 `server/tests/chat.test.ts` 中把 `from '../copilot'` 改为 `from '../chat'`。

Run:

```bash
npx tsx --test server/tests/chat.test.ts
```

Expected: FAIL，提示找不到模块 `../chat`。

- [ ] **Step 2: 重命名并更新引用**

Run:

```bash
git mv server/copilot.ts server/chat.ts
```

- `server/http.ts`：`from './copilot'` → `from './chat'`
- 文件头替换为：

  ```ts
  /**
   * 文件：chat.ts
   * 职责：CopilotKit runtime 与自定义 AG-UI Agent，把 workflow 事件写成聊天文本流。
   * 数据流：threadId → 上传文档 + 最后一条用户消息 → workflow → 文本流/汇总表。
   */
  ```

- [ ] **Step 3: 运行测试**

Run:

```bash
npx tsx --test server/tests/chat.test.ts
npm test
```

Expected: `tests 69`、`pass 69`、`fail 0`。

- [ ] **Step 4: 类型检查并提交**

Run:

```bash
npm run typecheck
git add -A
git commit -m "refactor: rename copilot module to chat" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: 合并 `mastra.ts` + `workflow/bidWorkflow.ts` → `analysis.ts`

**Files:**
- Move: `server/mastra.ts` → `server/analysis.ts`
- Modify: `server/analysis.ts`（追加 `createBidWorkflow`、合并 import）
- Modify: `server/index.ts`
- Modify: `server/tests/analysis.test.ts`
- Modify: `server/tests/workflow/steps.test.ts`
- Delete: `server/workflow/bidWorkflow.ts`

- [ ] **Step 1: 先把测试改为导入新模块（预期失败）**

- `server/tests/analysis.test.ts`：`from '../mastra'` → `from '../analysis'`
- `server/tests/workflow/steps.test.ts`：`from '../../workflow/bidWorkflow'` → `from '../../analysis'`

Run:

```bash
npx tsx --test server/tests/analysis.test.ts
```

Expected: FAIL，提示找不到模块 `../analysis`。

- [ ] **Step 2: 重命名并合并**

Run:

```bash
git mv server/mastra.ts server/analysis.ts
git rm server/workflow/bidWorkflow.ts
```

在 `server/analysis.ts` 顶部补充：

```ts
import { createWorkflow } from '@mastra/core/workflows';
import {
  createFinalizeStep,
  createGroupBlocksStep,
  createJudgeGroupStep,
  createParseDocumentStep,
} from './workflow/steps';
```

把原有的：

```ts
import { createBidWorkflow } from './workflow/bidWorkflow';
```

和：

```ts
import type { WorkflowInput } from './workflow/schemas';
```

合并为：

```ts
import {
  WorkflowInputSchema,
  WorkflowOutputSchema,
  type WorkflowInput,
} from './workflow/schemas';
```

在文件末尾追加（内容来自原 `bidWorkflow.ts`）：

```ts
export interface BidWorkflowDeps {
  config: AppConfig;
  runs: RunRegistry;
  superdocApi: SuperdocApi;
  groupingAgent: Agent;
  judgeAgent: Agent;
}

/**
 * 数据流：DOCX → 块 → 分组 → 逐组决策 → 统计/落盘。
 *
 * 步骤依赖通过闭包注入，便于单测替换为 fake；Mastra 只负责编排与并发。
 */
export function createBidWorkflow(deps: BidWorkflowDeps) {
  const parseStep = createParseDocumentStep({
    runs: deps.runs,
    superdocApi: deps.superdocApi,
  });
  const groupStep = createGroupBlocksStep({
    runs: deps.runs,
    groupingAgent: deps.groupingAgent,
    config: deps.config,
  });
  const judgeStep = createJudgeGroupStep({
    runs: deps.runs,
    judgeAgent: deps.judgeAgent,
  });
  const finalizeStep = createFinalizeStep({ runs: deps.runs });

  return createWorkflow({
    id: 'bid-analysis',
    inputSchema: WorkflowInputSchema,
    outputSchema: WorkflowOutputSchema,
  })
    .then(parseStep)
    .then(groupStep)
    .foreach(judgeStep, { concurrency: deps.config.judgeConcurrency })
    .then(finalizeStep)
    .commit();
}
```

文件头替换为：

```ts
/**
 * 文件：analysis.ts
 * 职责：模型与 Agent 创建、标书分析 workflow 组装、workflow 启动器。
 * 数据流：provider 配置 → 模型 → Agent → Mastra workflow → BidAnalysisResult。
 */
```

- [ ] **Step 3: 更新入口**

`server/index.ts`：

```ts
import { createBidRuntime, createWorkflowStarter } from './analysis';
```

- [ ] **Step 4: 运行测试**

Run:

```bash
npx tsx --test server/tests/analysis.test.ts
npm test
```

Expected: `tests 69`、`pass 69`、`fail 0`。

- [ ] **Step 5: 类型检查并提交**

Run:

```bash
npm run typecheck
git add -A
git commit -m "refactor: merge workflow assembly into analysis" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: 合并 `workflow/prompts.ts` → `workflow/steps.ts`

**Files:**
- Modify: `server/workflow/steps.ts`（移入提示词常量与构造器、删除 import）
- Delete: `server/workflow/prompts.ts`
- Move/merge: `server/tests/workflow/prompts.test.ts` → `server/tests/workflow/steps.test.ts`

- [ ] **Step 1: 先把提示词测试改为导入 steps（预期失败）**

把 `server/tests/workflow/prompts.test.ts` 中的测试与 `blocks` fixture 追加到 `server/tests/workflow/steps.test.ts`，并做：

- fixture 改名为 `promptBlocks`，避免与现有变量重名。
- import 改为从同一文件导入：

  ```ts
  import {
    buildGroupingPrompt,
    buildJudgePrompt,
    GROUPING_SYSTEM_PROMPT,
    JUDGE_SYSTEM_PROMPT,
  } from '../../workflow/steps';
  ```

- 删除：

  ```bash
  git rm server/tests/workflow/prompts.test.ts
  ```

Run:

```bash
npx tsx --test server/tests/workflow/steps.test.ts
```

Expected: FAIL，提示 `steps.ts` 未导出 `buildGroupingPrompt` 等。

- [ ] **Step 2: 把提示词实现移入 `steps.ts`**

把 `server/workflow/prompts.ts` 的以下内容原样移到 `server/workflow/steps.ts` 的 import 之后、`/* parse-document */` 分隔注释之前：

- `GROUPING_SYSTEM_PROMPT`
- `JUDGE_SYSTEM_PROMPT`
- `buildGroupingPrompt`
- `buildJudgePrompt`

删除 `server/workflow/steps.ts` 中的：

```ts
import { buildGroupingPrompt, buildJudgePrompt } from './prompts';
```

Run:

```bash
git rm server/workflow/prompts.ts
```

- [ ] **Step 3: 运行测试**

Run:

```bash
npx tsx --test server/tests/workflow/steps.test.ts
npm test
```

Expected: `tests 69`、`pass 69`、`fail 0`。

- [ ] **Step 4: 类型检查并提交**

Run:

```bash
npm run typecheck
git add -A
git commit -m "refactor: merge prompts into workflow steps" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: 删除重复的手写类型

**Files:**
- Modify: `server/workflow/schemas.ts`
- Modify: `server/workflow/grouping.ts`
- Modify: `server/workflow/steps.ts`

- [ ] **Step 1: 在 `schemas.ts` 增加派生类型**

在 `export type GroupingOutput = ...;` 之后追加：

```ts
/** 分组 LLM 的单个原始分组，类型由 GroupingOutputSchema 派生。 */
export type RawGroup = GroupingOutput['groups'][number];
```

- [ ] **Step 2: 删除 `grouping.ts` 的手写接口**

删除：

```ts
export interface RawGroup {
  title: string;
  blockIds: string[];
}
```

和：

```ts
export interface JudgeInput {
  runId: string;
  requirements: string;
  groupId: string;
  title: string;
  blockIds: string[];
  text: string;
}
```

并补充 import：

```ts
import type { JudgeInput, RawGroup } from './schemas';
```

保留 `GroupPlan`。

- [ ] **Step 3: 调整 `steps.ts` 的 import**

把：

```ts
import {
  buildJudgeInputs,
  normalizeGroups,
  type RawGroup,
} from './grouping';
```

改为：

```ts
import { buildJudgeInputs, normalizeGroups } from './grouping';
import type { RawGroup } from './schemas';
```

- [ ] **Step 4: 运行测试与类型检查**

Run:

```bash
npm test
npm run typecheck
```

Expected: `tests 69`、`pass 69`、`fail 0`；typecheck 退出码 0。

- [ ] **Step 5: 提交**

Run:

```bash
git add -A
git commit -m "refactor: derive workflow types from zod schemas" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: 为所有源码文件补文件说明与 JSDoc

**Files:**
- Modify: `server/index.ts`
- Modify: `server/config.ts`
- Modify: `server/http.ts`
- Modify: `server/state.ts`
- Modify: `server/superdoc.ts`
- Modify: `server/chat.ts`
- Modify: `server/analysis.ts`
- Modify: `server/workflow/steps.ts`
- Modify: `server/workflow/grouping.ts`
- Modify: `server/workflow/schemas.ts`

- [ ] **Step 1: 确认文件头**

每个文件顶部使用以下说明块（已存在的保持一致）：

`server/index.ts`
```ts
/**
 * 文件：index.ts
 * 职责：服务启动入口——读取配置、准备目录、组装依赖、启动 HTTP 服务并处理关闭信号。
 */
```

`server/config.ts`
```ts
/**
 * 文件：config.ts
 * 职责：环境变量读取与校验，产出全局唯一的 AppConfig。
 */
```

`server/http.ts`、`server/state.ts`、`server/superdoc.ts`、`server/chat.ts`、`server/analysis.ts`、`server/workflow/steps.ts`、`server/workflow/grouping.ts`、`server/workflow/schemas.ts` 的文件头已在 Task 2–8 中写入，核对与设计文档一致即可。

- [ ] **Step 2: 补齐缺失的导出函数 JSDoc**

按下表为每个导出函数补一行中文 JSDoc（已有更详细说明的保留原样）：

`server/config.ts`
```ts
/** 读取环境变量并 trim，空值回退到默认值。 */
function readString(...)

/** 校验 provider 只能是 deepseek 或 vllm。 */
function parseProvider(...)

/** 校验整数配置在允许范围内。 */
function parseInteger(...)

/** 返回 provider 对应的模型名。 */
export function modelNameFor(...)

/** 判断密钥是否明显是占位值。 */
export function isPlaceholderSecret(...)

/** 读取并缓存进程环境配置。 */
export function getConfig(...)
```

`server/http.ts`
```ts
/** health 路由：返回 provider、模型、SuperDoc 状态与配置警告。 */
export function createHealthRouter(...)

/** 上传路由：接收 multipart DOCX 并绑定到 threadId。 */
export function createDocumentsRouter(...)

/** run 查询路由：优先读内存，进程重启后回退读取落盘结果。 */
export function createRunsRouter(...)
```

`server/state.ts`
```ts
/** 绑定一个新上传文档，并覆盖该 thread 的旧绑定。 */
bind(...)

/** 按 documentId 查询文档。 */
get(...)

/** 按 threadId 查询当前绑定的文档。 */
getForThread(...)

/** 创建一个 running 状态的运行记录。 */
create(...)

/** 读取内存中的运行记录。 */
get(...)

/** 写入一条运行事件并通知订阅者。 */
emit(...)

/** 订阅运行事件，返回取消订阅函数。 */
subscribe(...)

/** 标记运行完成并原子落盘。 */
async finish(...)

/** 标记运行失败并原子落盘。 */
async fail(...)

/** 从 data/runs/{id}.json 读取已完成结果。 */
async readPersisted(...)
```

`server/superdoc.ts`
```ts
/** 创建一个串行执行 SuperDoc RPC 的 API 实例。 */
export function createSuperdocApi(...)
```

`server/chat.ts`
```ts
/** CopilotKit runtime 需要的依赖。 */
export interface CopilotDeps

/** 把 workflow 事件转换为 AG-UI 聊天文本流。 */
export class BidWorkflowAgent

/** 创建挂载在 /api/copilotkit 的 Express handler。 */
export function createCopilotRouter(...)
```

`server/analysis.ts`
```ts
/** 一次分析所需的两个 Agent。 */
export interface MastraWorkflowAgents

/** 组装 workflow 所需的依赖。 */
export interface CreateBidRuntimeOptions

/** workflow 编排的依赖。 */
export interface BidWorkflowDeps
```

`server/workflow/steps.ts`
```ts
/** 分组阶段的系统提示词。 */
export const GROUPING_SYSTEM_PROMPT

/** 判断阶段的系统提示词。 */
export const JUDGE_SYSTEM_PROMPT

/** parse-document 步骤的依赖。 */
export interface ParseDocumentDeps

/** group-blocks 步骤的依赖。 */
export interface GroupBlocksDeps

/** judge-group 步骤的依赖。 */
export interface JudgeGroupDeps

/** finalize 步骤的依赖。 */
export interface FinalizeDeps
```

`server/workflow/grouping.ts`
```ts
/** 校验并排序后的一个分组。 */
export interface GroupPlan
```

`server/workflow/schemas.ts`
```ts
/** foreach 的输入：GroupDecision 列表。 */
export const GroupDecisionListSchema

/** workflow 最终输出：BidAnalysisResult。 */
export const WorkflowOutputSchema
```

- [ ] **Step 3: 运行测试与类型检查**

Run:

```bash
npm test
npm run typecheck
```

Expected: `tests 69`、`pass 69`、`fail 0`；typecheck 退出码 0。

- [ ] **Step 4: 提交**

Run:

```bash
git add -A
git commit -m "docs: add file headers and jsdoc to server modules" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 10: 为测试文件补文件说明

**Files:**
- Modify: `server/tests/config.test.ts`
- Modify: `server/tests/http.test.ts`
- Modify: `server/tests/state.test.ts`
- Modify: `server/tests/superdoc.test.ts`
- Modify: `server/tests/chat.test.ts`
- Modify: `server/tests/analysis.test.ts`
- Modify: `server/tests/workflow/steps.test.ts`
- Modify: `server/tests/workflow/grouping.test.ts`

- [ ] **Step 1: 在每个测试文件顶部加说明块**

```ts
/** 文件：config.test.ts；覆盖：环境变量校验、provider 路由、占位 Key 警告。 */
```

```ts
/** 文件：http.test.ts；覆盖：health、上传、run 查询与错误映射。 */
```

```ts
/** 文件：state.test.ts；覆盖：文档/运行注册表、事件订阅、原子 JSON 读写。 */
```

```ts
/** 文件：superdoc.test.ts；覆盖：SuperDoc 封装与 SDK 原始参数透传。 */
```

```ts
/** 文件：chat.test.ts；覆盖：AG-UI 事件流、缺失文档/要求、失败与 clone。 */
```

```ts
/** 文件：analysis.test.ts；覆盖：模型选择、Agent 创建、workflow 启动器错误归一化。 */
```

```ts
/** 文件：steps.test.ts；覆盖：四个步骤、提示词构造与完整 workflow 编排。 */
```

```ts
/** 文件：grouping.test.ts；覆盖：分组严格校验、排序与 JudgeInput 构造。 */
```

- [ ] **Step 2: 运行测试**

Run:

```bash
npm test
```

Expected: `tests 69`、`pass 69`、`fail 0`。

- [ ] **Step 3: 提交**

Run:

```bash
git add -A
git commit -m "docs: add headers to server test files" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 11: 更新 README 与最终验证

**Files:**
- Modify: `README.md`
- Modify: `docs/superpowers/specs/2026-11-19-server-structure-simplification-design.md`

- [ ] **Step 1: 更新 README 中的文件引用**

做以下替换：

- 第 42 行附近：

  ```
  - `server/superdoc/` 是独立的 SuperDoc API 封装，workflow 只依赖 `SuperdocApi` 接口；`createSuperdocTools()` 已提供 Mastra tool 适配层，本期未注册。
  ```

  改为：

  ```
  - `server/superdoc.ts` 是独立的 SuperDoc API 封装，workflow 只依赖 `SuperdocApi` 接口。
  ```

- 第 129 行附近：`server/superdoc/` → `server/superdoc.ts`

- 目录树（第 145–166 行附近）整体替换为：

  ```
  server/
    index.ts              # 启动入口
    config.ts             # env 校验、provider/model 名称
    http.ts               # Express 装配 + health / documents / runs 路由
    state.ts              # DocumentRegistry + RunRegistry + 原子 JSON 落盘
    superdoc.ts           # 独立 SuperDoc API 封装
    chat.ts               # CopilotKit runtime + 自定义 AG-UI Agent
    analysis.ts           # 模型、Agent、workflow 组装与启动器
    workflow/
      steps.ts            # parse / group / judge / finalize + 提示词
      schemas.ts          # workflow Zod schema
      grouping.ts         # 分组校验、JudgeInput 构造
  server/tests/           # 后端测试（镜像源码结构）
  shared/contracts.ts     # 前后端共享的决策/结果契约
  src/                    # Vue 前端
  scripts/                # Spike 与调试脚本
  data/                   # 上传文件与运行结果（gitignored）
  ```

- `npm test` 说明中的 `（71 个测试）` → `（69 个测试）`
- 验证状态中的 `71/71` → `69/69`

- [ ] **Step 2: 更新设计文档状态**

把 `docs/superpowers/specs/2026-11-19-server-structure-simplification-design.md` 顶部的：

```md
> 状态：已确认，待实现
```

改为：

```md
> 状态：已实现
```

- [ ] **Step 3: 全量验证**

Run:

```bash
npm test
```

Expected: `tests 69`、`pass 69`、`fail 0`。

Run:

```bash
npm run typecheck
```

Expected: 退出码 0。

Run:

```bash
npm run build
```

Expected: Vite 构建成功，退出码 0。

- [ ] **Step 4: 手动冒烟**

Run:

```bash
npm run dev:server
```

另开终端：

```bash
npm run dev
```

检查：

- `GET http://localhost:8200/api/health` 返回 200 且 `ok: true`；
- 在聊天面板上传一个 `.docx`，返回 201 和 `documentId`；
- 输入招标要求发送，聊天面板出现“正在解析文档…”等事件；
- 工作目录不再新增 `*.blocks.json`；
- `data/runs/{runId}.json` 在运行结束后存在（若 LLM Key 为占位值，分组阶段报错属预期）。

- [ ] **Step 5: 提交**

Run:

```bash
git add -A
git commit -m "docs: update readme for simplified server structure" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## 完成标准

- `server/` 非测试文件为 10 个，测试文件为 8 个，名称与结构总览一致。
- 每个文件（含测试）都有文件说明块；导出函数都有中文 JSDoc。
- `npm test` 69/69、`npm run typecheck`、`npm run build` 全部通过。
- 仓库根目录不再生成 `*.blocks.json`。
- `server/superdoc.ts` 不再包含 `createSuperdocTools`。
