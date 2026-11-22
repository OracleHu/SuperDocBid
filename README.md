# SuperDoc × Mastra 标书分析

Vue 3 + SuperDoc 编辑器 + CopilotKit 聊天 + Express/Mastra 分析工作流。

用户在聊天面板上传 DOCX 后，后端会自动：

1. 用 `@superdoc/sdk` 无头解析文档，调用 `document.blocks.list({ includeText: true })`；
2. 让 LLM 按章节/语义对块分组；
3. 只为第一个 Group 调用填充 Agent，并为 Group 内每个 Block 生成带位置的业务填充数据；
4. 把上传文件、解析结果 `blocks.json`、分组结果 `groups.json` 与首个 Group 的 FillData 保存到 `data/documents/{documentId}/`；
5. 通过 CopilotKit 聊天实时汇报进度，不发送中间结果。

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
├─ POST /api/documents          multipart 上传，写入 data/documents/{documentId}/
├─ GET  /api/runs/:id           返回分组结果 JSON
├─ GET  /api/health             health + provider 配置
└─ /api/copilotkit              CopilotKit runtime（AG-UI）
      └─ BidWorkflowAgent：workflow 事件 → 聊天文本流
            ▼
      Mastra workflow
      parse-document-with-superdoc
        → group-blocks-with-block-grouping-agent
        → groups.json
        → generate-fill-data-for-first-group
        → fill-data/{groupId}.json
```

关键点：

- 上传成功后，前端自动触发一次聊天 run；聊天中只出现“开始分析”和各步骤进度，不发送 block/分组明细。
- 状态不另开 SSE/WebSocket。CopilotKit 与 runtime 本身走 AG-UI 流式协议；自定义 `AbstractAgent` 在 workflow 运行期间持续发送 `TEXT_MESSAGE_*`，聊天气泡实时更新。
- `server/superdoc.ts` 是独立的 SuperDoc API 封装，workflow 只依赖 `SuperdocApi` 接口。
- LLM 分组通过 `structuredOutput` 输出 Zod 校验后的对象；分组失败重试一次，仍失败或分组结果不合法（未知/重复 ID、空分组、遗漏块）会终止整轮分析。
- 填充 Agent 当前只处理第一个 Group；必须覆盖该 Group 的全部 Block。需要填充时输出 `data`，不需要填充时输出 `data: null`，结果写入 `fill-data/{groupId}.json`，不会修改 DOCX。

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

UPLOAD_MAX_MB=25
```

- 分组 provider 可选 `deepseek` 或 `vllm`；vLLM 的 `baseURL` 必须包含 `/v1`。
- 当前默认走 DeepSeek；vLLM 就绪后改 `GROUP_PROVIDER` 即可。
- `DEEPSEEK_API_KEY` 仍是占位值时服务能启动，health 会给出 warning；实际调用 LLM 会失败。

## 使用方式

1. 在聊天面板点击「上传 DOCX」，选择待分析的 `.docx`；
2. 上传完成后自动开始解析、分组和首个 Group 的填充数据生成，无需输入招标要求；
3. 聊天中会实时出现：开始分析 → 解析进度 → 分组进度 → 填充数据进度 → 完成提示；
4. 上传文件保存到 `data/documents/{documentId}/{原文件名}`，解析结果保存到同目录的 `blocks.json`，分组结果保存到 `groups.json`，填充数据保存到 `fill-data/{groupId}.json`；
5. 运行记录同时落盘到 `data/runs/{runId}.json`，可通过 `GET /api/runs/{runId}` 查询。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 分组 provider、模型、SuperDoc 状态与配置 warning |
| `POST` | `/api/documents` | multipart：`file` + `threadId`，返回 `documentId` |
| `GET` | `/api/runs/:id` | 内存中或落盘的运行结果 |
| `POST` | `/api/copilotkit/agent/default/run` | CopilotKit / AG-UI 聊天 run（SSE） |
| `GET` | `/api/copilotkit/info` | runtime agent 信息 |

## 独立 SuperDoc API

`server/superdoc.ts` 不向 workflow 暴露 SDK 类型：

```ts
const api = createSuperdocApi();
const result = await api.readBlocks('/absolute/path.docx', {
  includeText: true,
});
```

- `readBlocks`：open → `blocks.list()` → close；
- `listBlocks`：原样透传 SDK 参数 `nodeIds`、`nodeTypes`、`offset`、`limit`、`includeText`、`reviewMode`、`in`；
- 返回值和 block 对象保持 SDK 原始结构：不改 `ordinal`、不重命名 `numbering.marker`、不 trim、不过滤空块；`includeText` 默认 `true`。

## 目录

```
server/
  index.ts              # 启动入口
  config.ts             # env 校验、provider/model 名称
  http.ts               # Express 装配 + health / documents / runs 路由
  state.ts              # DocumentRegistry + RunRegistry + 原子 JSON 落盘
  superdoc.ts           # 独立 SuperDoc API 封装
  chat.ts               # CopilotKit runtime + 自定义 AG-UI Agent
  workflow/
    runtime.ts          # workflow 运行时：模型之外的编排、步骤串联与启动器
    agents.ts           # Agent 实例、系统提示词入口、provider → model 选择
    step1-document-parse.ts # 第一步：SuperDoc 解析并写入 blocks.json
    step2-group-generation.ts # 第二步：Agent 分组并写入 groups.json
    step3-fill-data-generation.ts # 第三步：第一个 Group 的每 Block 业务填充数据
    schemas.ts          # workflow Zod schema
    llm-group-validator.ts # LLM 分组结果校验与 GroupPlan 映射
server/tests/           # 后端测试（镜像源码结构）
shared/contracts.ts     # 前后端共享的分组结果契约（不含 block 结构）
src/                    # Vue 前端
scripts/                # Spike 与调试脚本
data/
  documents/            # 每个文档一个目录：原 DOCX + blocks.json + groups.json + fill-data/
  runs/                 # 运行记录（gitignored）
```

## 脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | Vite（5174） |
| `npm run dev:server` | Express + Mastra（8200，watch + `.env`） |
| `npm test` | 后端 Node test runner（76 个测试） |
| `npm run typecheck` | `vue-tsc` + 服务端 `tsc` |
| `npm run build` | 前端生产构建 |
| `npm run spike:superdoc` | T0.1：SDK 无头解析样例 DOCX |
| `npm run spike:mastra` | T0.2：Mastra + DeepSeek 结构化输出（无 Key 时跳过） |
| `npm run spike:agui` | T0.3：自定义 AG-UI Agent 文本流 |
| `npm run parse:blocks` | 临时调试：解析指定 DOCX 并生成去除重复 `textPreview` 的分析快照，输出到 `data/*.blocks.json` |

## 验证状态

- ✅ T0.1：`@superdoc/sdk@2.28.0` 在 Windows / Node 24 解析样例 DOCX 成功（262 块，189 个非空块）。
- ✅ T0.3：自定义 AG-UI Agent 通过 CopilotKit Express 适配器输出 SSE 文本流。
- ⏳ T0.2：Mastra / AI SDK 导入与 Agent 构造通过；真实 DeepSeek 结构化输出需要有效 Key。
- ✅ `npm test`：76/76 通过。
- ✅ `npm run typecheck`、`npm run build` 通过。
- ✅ 端到端冒烟：上传 → 解析 → 分组 → `data/documents/{documentId}/groups.json`。
- ✅ Vite dev server 与 `/api` 代理联通（`/` 200，`/api/health` 经代理 200）。
- ⏳ 浏览器手动检查：上传控件、聊天流、编辑器打开/导出、响应式布局。
- ⏳ 真实 LLM 分组质量：需填入有效 `DEEPSEEK_API_KEY` 后复测。

## 已知限制

- run 状态在内存；服务重启后已完成结果仍可从 `data/runs/` 读取，进行中的 run 会丢失；上传文档与 thread 绑定也需重新上传。
- `blocks.json` 同时保存 SuperDoc 返回的 `tables[].cells` 明细；第三步会把当前 Group 内表格的行列、cell ID、合并信息和原文传给 FillData Agent。当前只生成第一个 Group 的填充数据，尚未执行 DOCX 写入。
- 整篇 block list 一次性提交给分组 LLM；超大文档可能超出模型上下文；分组调用失败或输出不合法（未知/重复 ID、空分组、遗漏块）都会中止整轮分析，错误信息发送到聊天。
- 上传后的自动触发依赖前端聊天 runtime；若 runtime 不可用，文件已上传但不会自动分组。
- 左侧编辑器与分组结果尚未联动。
- `superdoc` / `@superdoc/sdk` 为 AGPL-3.0，`@superdoc/docx-engine` 有独立许可；分发前确认授权。

## 设计文档

- 本期设计/计划：`docs/superpowers/specs/2026-11-18-express-mastra-bid-workflow-design.md`
- 本期任务清单：`docs/superpowers/plans/2026-11-18-express-mastra-bid-workflow.md`
- Server 结构简化：`docs/superpowers/specs/2026-11-19-server-structure-simplification-design.md`、`docs/superpowers/plans/2026-11-19-server-structure-simplification.md`
- 旧 CopilotKit 原型：`docs/superpowers/specs/2026-11-17-superdoc-vue3-copilotkit-design.md`
