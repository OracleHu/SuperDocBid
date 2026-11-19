# SuperDoc × Mastra 标书分析

Vue 3 + SuperDoc 编辑器 + CopilotKit 聊天 + Express/Mastra 分析工作流。

用户在聊天面板上传 DOCX、输入招标要求后，后端会：

1. 用 `@superdoc/sdk` 无头解析文档，调用 `document.blocks.list({ includeText: true })`；
2. 让 LLM 按章节/语义对块分组；
3. 逐组判断操作：`modify`（修改）/ `fill`（填充）/ `noop`（不动）；
4. 把每一步状态实时写进 CopilotKit 聊天，并把最终决策落盘。

左侧 SuperDoc 编辑器保留为独立功能，本期不参与分析流程。

## 架构

```
浏览器 (Vite :5174)
┌────────────────────────────────────────────────────────────┐
│ App.vue                                                     │
│  CopilotKitProvider                                         │
│  ┌──────────────────────┐   ┌────────────────────────────┐  │
│  │ EditorPane           │   │ ChatPane                   │  │
│  │ SuperDoc（独立）      │   │ 上传按钮 + CopilotChat      │  │
│  └──────────────────────┘   └─────────────┬──────────────┘  │
└────────────────────────────────────────────┼─────────────────┘
                                             │ /api（Vite proxy）
                                             ▼
Express :8200 (server/index.ts)
├─ POST /api/documents          multipart 上传，写入 data/uploads/
├─ GET  /api/runs/:id           返回最终结果 JSON
├─ GET  /api/health             health + provider 配置
└─ /api/copilotkit              CopilotKit runtime（AG-UI）
      └─ BidWorkflowAgent：workflow 事件 → 聊天文本流
            ▼
      Mastra workflow
      parse-document → group-blocks → foreach judge-group → finalize
```

关键点：

- 状态不另开 SSE/WebSocket。CopilotKit 与 runtime 本身走 AG-UI 流式协议；自定义 `AbstractAgent` 在 workflow 运行期间持续发送 `TEXT_MESSAGE_*`，聊天气泡实时更新。
- `server/superdoc/` 是独立的 SuperDoc API 封装，workflow 只依赖 `SuperdocApi` 接口；`createSuperdocTools()` 已提供 Mastra tool 适配层，本期未注册。
- LLM 阶段通过 `structuredOutput` 输出 Zod 校验后的对象；分组失败重试一次，仍失败或分组结果不合法（未知/重复 ID、空分组、遗漏块）会终止整轮分析；单组判断失败会降级为 `noop` 并记录错误。

## 技术栈

| 包 | 用途 |
| --- | --- |
| `vue` / `vite` | 前端 |
| `@superdoc/vue` / `superdoc` | 左侧浏览器编辑器 |
| `@superdoc/sdk` `2.28.0` | Node 无头解析 DOCX（`blocks.list`） |
| `@copilotkit/vue` / `@copilotkit/runtime` | 聊天 UI 与 AG-UI runtime |
| `@ag-ui/client` / `@ag-ui/core` | 自定义 Agent 与事件协议 |
| `@mastra/core` | workflow、Agent、结构化输出 |
| `@ai-sdk/openai-compatible` | DeepSeek / vLLM 模型接入 |
| `express` / `multer` | HTTP 服务与上传 |
| `zod` | 共享结果契约与结构化输出 schema |

> `@superdoc/sdk` 精确锁在 `2.28.0`：`2.29.0` 的 `@superdoc/sdk-windows-x64` 平台包尚未发布，升级前先确认平台包版本。

## 快速开始

```bash
cd C:\Users\wuyc\Documents\SuperdocVue3
npm install
copy .env.example .env
```

编辑 `.env`，至少填入真实的 `DEEPSEEK_API_KEY`。

启动两个进程：

```bash
# 终端 1：Express + Mastra，:8200
npm run dev:server

# 终端 2：Vite，:5174
npm run dev
```

打开 http://localhost:5174/。

## 环境变量

```dotenv
PORT=8200
DATA_DIR=./data

DEEPSEEK_API_KEY=sk-your-deepseek-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-flash

VLLM_BASE_URL=http://localhost:8000/v1
VLLM_API_KEY=EMPTY
VLLM_MODEL=

GROUP_PROVIDER=deepseek      # deepseek | vllm
JUDGE_PROVIDER=deepseek      # deepseek | vllm

MAX_GROUP_CHARS=8000
JUDGE_CONCURRENCY=2
UPLOAD_MAX_MB=25
```

- 分组和逐组判断可以分别选择 provider；vLLM 的 `baseURL` 必须包含 `/v1`。
- 当前默认都走 DeepSeek；vLLM 就绪后改 `GROUP_PROVIDER` / `JUDGE_PROVIDER` 即可。
- `DEEPSEEK_API_KEY` 仍是占位值时服务能启动，health 会给出 warning；实际调用 LLM 会失败。

## 使用方式

1. 在聊天面板点击「上传 DOCX」，选择待分析的 `.docx`；
2. 在聊天框输入招标要求，例如：
   > 请对照招标要求，检查技术方案与服务承诺章节；缺失的补全，不符合的改写，满足的保持不动。
3. 聊天中会实时出现：解析 → 分组 → 逐组判断 → 最终汇总表；
4. 结果同时落盘到 `data/runs/{runId}.json`，可通过 `GET /api/runs/{runId}` 查询。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | provider、模型、SuperDoc 状态与配置 warning |
| `POST` | `/api/documents` | multipart：`file` + `threadId`，返回 `documentId` |
| `GET` | `/api/runs/:id` | 内存中或落盘的运行结果 |
| `POST` | `/api/copilotkit/agent/default/run` | CopilotKit / AG-UI 聊天 run（SSE） |
| `GET` | `/api/copilotkit/info` | runtime agent 信息 |

## 独立 SuperDoc API

`server/superdoc/` 不向 workflow 暴露 SDK 类型：

```ts
const api = createSuperdocApi();
const result = await api.readBlocks('/absolute/path.docx', {
  includeText: true,
});
```

- `readBlocks`：open → `blocks.list()` → close；
- `listBlocks`：原样透传 SDK 参数 `nodeIds`、`nodeTypes`、`offset`、`limit`、`includeText`、`reviewMode`、`in`；
- 返回值和 block 对象保持 SDK 原始结构：不改 `ordinal`、不重命名 `numbering.marker`、不 trim、不过滤空块；`includeText` 默认 `true`；
- `createSuperdocTools(api)` 返回 `superdoc_list_blocks` Mastra tool，输入/输出同样是原始 block 结构，后续可直接注册给 Agent。

## 目录

```
server/
  index.ts              # 启动、优雅关闭
  app.ts                # Express 装配
  config.ts             # env 校验、provider/model 名称
  services.ts           # DocumentRegistry + RunRegistry
  routes.ts             # health / documents / runs
  mastra.ts             # 模型、Agent、workflow 启动器
  copilot.ts            # CopilotRuntime + 自定义 AG-UI Agent
  superdoc/index.ts     # 独立 SuperDoc API + Mastra tool 适配层
  workflow/
    bidWorkflow.ts      # workflow 编排
    steps.ts            # parse / group / judge / finalize
    schemas.ts          # workflow Zod schema
    prompts.ts          # 分组/判断提示词
    grouping.ts         # 分组校验、JudgeInput 构造
  lib/atomicJson.ts     # 原子 JSON 写入
shared/contracts.ts     # 前后端共享的决策/结果契约（不含 block 结构）
src/                    # Vue 前端
scripts/                # Spike 与调试脚本
data/                   # 上传文件与运行结果（gitignored）
```

## 脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | Vite（5174） |
| `npm run dev:server` | Express + Mastra（8200，watch + `.env`） |
| `npm test` | 后端 Node test runner（71 个测试） |
| `npm run typecheck` | `vue-tsc` + 服务端 `tsc` |
| `npm run build` | 前端生产构建 |
| `npm run spike:superdoc` | T0.1：SDK 无头解析样例 DOCX |
| `npm run spike:mastra` | T0.2：Mastra + DeepSeek 结构化输出（无 Key 时跳过） |
| `npm run spike:agui` | T0.3：自定义 AG-UI Agent 文本流 |
| `npm run parse:blocks` | 临时调试：解析指定 DOCX 的原始 block list，输出到 `data/*.blocks.json` |

## 验证状态

- ✅ T0.1：`@superdoc/sdk@2.28.0` 在 Windows / Node 24 解析样例 DOCX 成功（262 块，189 个非空块）。
- ✅ T0.3：自定义 AG-UI Agent 通过 CopilotKit Express 适配器输出 SSE 文本流。
- ⏳ T0.2：Mastra / AI SDK 导入与 Agent 构造通过；真实 DeepSeek 结构化输出需要有效 Key。
- ✅ `npm test`：71/71 通过。
- ✅ `npm run typecheck`、`npm run build` 通过。
- ✅ 端到端冒烟：上传 → 解析 → 分组 → 逐组判断（占位 Key 下降级）→ 汇总表 → `data/runs/*.json`（当时分组走了已移除的 fallback；当前版本分组失败会终止）。
- ✅ Vite dev server 与 `/api` 代理联通（`/` 200，`/api/health` 经代理 200）。
- ⏳ 浏览器手动检查：上传控件、聊天流、编辑器打开/导出、响应式布局。
- ⏳ 真实 LLM 决策质量：需填入有效 `DEEPSEEK_API_KEY` 后复测。

## 已知限制

- run 状态在内存；服务重启后已完成结果仍可从 `data/runs/` 读取，进行中的 run 会丢失；上传文档与 thread 绑定也需重新上传。
- 表格只通过 `blocks.list` 的扁平文本参与分析；表格单元格结构/合并信息未单独提取。
- 单组判断失败会降级为 `noop` 并带 `error` 字段，不代表该组真的无需修改。
- 整篇 block list 一次性提交给分组 LLM；超大文档可能超出模型上下文；分组调用失败或输出不合法（未知/重复 ID、空分组、遗漏块）都会中止整轮分析，错误信息发送到聊天；逐组判断的组文本仍按 `MAX_GROUP_CHARS` 截断并标注。
- 左侧编辑器与 workflow 结果尚未联动。
- `superdoc` / `@superdoc/sdk` 为 AGPL-3.0，`@superdoc/docx-engine` 有独立许可；分发前确认授权。

## 设计文档

- 本期设计/计划：`docs/superpowers/specs/2026-11-18-express-mastra-bid-workflow-design.md`
- 本期任务清单：`docs/superpowers/plans/2026-11-18-express-mastra-bid-workflow.md`
- 旧 CopilotKit 原型：`docs/superpowers/specs/2026-11-17-superdoc-vue3-copilotkit-design.md`
