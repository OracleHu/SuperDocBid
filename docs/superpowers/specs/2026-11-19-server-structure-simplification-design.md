# Server 结构简化设计

> 状态：已确认，待实现
> 日期：2026-11-19
> 范围：仅 `server/` 内部结构、文件命名、注释与测试目录；不改前端、HTTP 契约、环境变量和 workflow 编排。

## 背景

当前 `server/` 有 14 个非测试文件和 10 个测试文件。文件按技术层拆分，文件名多为框架名（`mastra.ts`、`copilot.ts`）或泛化名（`services.ts`、`app.ts`、`steps.ts`），无法直接表达职责；同时存在未注册的 SuperDoc tool 适配层、无条件调试落盘、重复的输入类型等额外复杂度。

本次重构目标：

1. 按职责合并文件，非测试文件 14 → 10；
2. 文件名表达职责，不再使用框架/产品名；
3. 统一中文注释规范；
4. 测试集中到独立目录，测试文件 10 → 8；
5. 删除明确无用的代码，不改变现有行为。

## 目标结构

```
server/
  index.ts        启动入口：配置 → 目录 → 依赖 → createApp → listen → 关闭
  config.ts       环境变量读取与校验
  http.ts         Express 装配 + health/上传/runs 路由
  state.ts        文档注册表 + 运行注册表 + 原子 JSON 读写
  superdoc.ts     SuperDoc 无头解析封装
  chat.ts         CopilotKit runtime + AG-UI Agent + 聊天文案
  analysis.ts     provider→模型、两个 Agent、workflow 组装、启动器
  workflow/
    steps.ts      四个步骤 + 分组/判断提示词
    grouping.ts   分组校验 + JudgeInput 构造
    schemas.ts    workflow 输入/输出与 LLM 结构化输出契约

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

## 合并与命名映射

| 现在 | 之后 | 说明 |
| --- | --- | --- |
| `app.ts` + `routes.ts` | `http.ts` | Express 装配与三个路由放在同一 HTTP 层文件 |
| `services.ts` + `lib/atomicJson.ts` | `state.ts` | 注册表与持久化同属状态层 |
| `superdoc/index.ts` | `superdoc.ts` | 目录拍平为单文件，导入路径 `./superdoc` 不变 |
| `copilot.ts` | `chat.ts` | 名称表达聊天职责，而非 CopilotKit 产品名 |
| `mastra.ts` + `workflow/bidWorkflow.ts` | `analysis.ts` | 模型、Agent、workflow 组装、启动器同属分析组装层 |
| `workflow/steps.ts` + `workflow/prompts.ts` | `workflow/steps.ts` | 提示词只服务于对应步骤，随步骤合并 |
| `superdoc/index.test.ts` | `tests/superdoc.test.ts` | 测试目录迁移 |
| `routes.test.ts` | `tests/http.test.ts` | 测试目录迁移 |
| `services.test.ts` + `lib/atomicJson.test.ts` | `tests/state.test.ts` | 测试按新模块合并 |
| `copilot.test.ts` | `tests/chat.test.ts` | 测试目录迁移 |
| `mastra.test.ts` | `tests/analysis.test.ts` | 测试目录迁移 |
| `config.test.ts` | `tests/config.test.ts` | 测试目录迁移 |
| `workflow/steps.test.ts` + `workflow/prompts.test.ts` | `tests/workflow/steps.test.ts` | 测试按新模块合并 |
| `workflow/grouping.test.ts` | `tests/workflow/grouping.test.ts` | 测试目录迁移 |

命名规则：

- 文件名只表达职责，不使用框架/产品名（Mastra、CopilotKit）。
- `index.ts` 只做启动，不放业务逻辑。
- `workflow/schemas.ts` 只放 Zod 契约与派生类型。

## 删除项

1. `createSuperdocTools`、`superdoc_list_blocks`、`ListBlocksParamsSchema`、`ListBlocksResultSchema` 及其 2 个测试。
   - 该适配层本期未注册给任何 Agent，属于死代码；删除后测试数 71 → 69。
   - `SuperdocBlockSchema` 仍被 workflow 使用，保留。
2. parse 步骤中把 `<runId>.blocks.json` 无条件写入进程工作目录的调试逻辑。
   - 调试用途由 `scripts/parse-blocks.ts` 承担，且该脚本输出到 `data/`。
   - 删除后 parse 步骤不再产生副作用，也不再依赖工作目录可写。
3. 手写 `RawGroup` / `JudgeInput` 接口改为从 Zod schema 派生，消除重复数据结构。
4. `steps.ts` 内重复的两处 unknown-error 提取合并为一个本地函数，不新增文件。

## 逐文件说明与注释要求

每个文件（含测试文件）顶部必须有文件说明块；每个导出函数必须有中文 JSDoc。

### `server/index.ts`

- 职责：启动入口。
- 主要内容：读取配置、创建数据目录、组装依赖、创建 app、监听端口、处理 SIGINT/SIGTERM。
- 注释要点：启动顺序；为什么先关闭 HTTP 再释放 SuperDoc；第二次信号不强杀的原因。

### `server/config.ts`

- 职责：环境变量读取与校验，产出 `AppConfig`。
- 主要导出：`AppConfig`、`LlmProvider`、`loadConfig`、`getConfig`、`modelNameFor`、`isPlaceholderSecret`。
- 注释要点：`loadConfig` 可注入 env（便于测试）；`parseProvider` / `parseInteger` 的校验规则；warning 的产生条件（占位 Key）。

### `server/http.ts`

- 职责：Express 装配与 HTTP 路由。
- 主要导出：`createApp`、`createHealthRouter`、`createDocumentsRouter`、`createRunsRouter`。
- 注释要点：中间件顺序（CopilotKit 先于 `express.json`）；上传数据流 multipart → `data/uploads/{uuid}.docx` → registry → 201；文件类型/大小校验与错误码映射。

### `server/state.ts`

- 职责：文档与运行状态的内存存储 + 持久化。
- 主要导出：`DocumentRegistry`、`RunRegistry`、`StoredDocument`、`RunRecord`、`RunEvent`、`readJson`、`writeJsonAtomic`。
- 注释要点：thread → 文档绑定与覆盖规则；运行事件 → 订阅者 → 聊天的数据流；`finish` 先落盘再替换内存的原因；原子写（同目录临时文件 + rename）与 `SAFE_RUN_ID` 的用途。

### `server/superdoc.ts`

- 职责：SuperDoc SDK 的无头解析封装。
- 主要导出：`SuperdocApi`、`createSuperdocApi`、`SuperdocBlock`、`SuperdocBlocksListResult`、`ListBlocksParams`、`SuperdocBlockSchema`。
- 注释要点：`readBlocks` 的 open → blocks.list → close 流程；RPC 队列串行化的原因（内嵌 host 一次只处理一个操作）；open 失败重置 client 的原因；schema 只校验 workflow 用到的字段、其余 passthrough。

### `server/chat.ts`

- 职责：CopilotKit runtime + 自定义 AG-UI Agent。
- 主要导出：`BidWorkflowAgent`、`createCopilotRouter`、`CopilotDeps`。
- 注释要点：AG-UI 事件序列 `RUN_STARTED → TEXT_MESSAGE_* → RUN_FINISHED/RUN_ERROR`；threadId → 文档、最后一条用户消息 → 招标要求、RunRegistry 事件 → 文本增量的数据流；`clone()` 必须复制依赖的原因。

### `server/analysis.ts`

- 职责：模型与 Agent 创建、workflow 组装、workflow 启动器。
- 主要导出：`modelForProvider`、`modelForStage`、`createMastraAgents`、`createBidRuntime`、`createWorkflowStarter`、`BidAnalysisWorkflow`。
- 注释要点：provider → 模型的路由规则；AG-UI 请求 → Mastra run → `BidAnalysisResult` 的数据流；`toError` 为什么要兼容普通对象（Mastra failed 结果）。

### `server/workflow/steps.ts`

- 职责：四个 workflow 步骤 + 分组/判断提示词。
- 主要导出：`createParseDocumentStep`、`createGroupBlocksStep`、`createJudgeGroupStep`、`createFinalizeStep`、`GROUPING_SYSTEM_PROMPT`、`JUDGE_SYSTEM_PROMPT`、`buildGroupingPrompt`、`buildJudgePrompt`。
- 注释要点：每个 step 的输入输出与失败语义；LLM 失败重试一次的原因；单组判断失败降级为 `noop` 的原因；finalize 先发事件再落盘的原因。

### `server/workflow/grouping.ts`

- 职责：分组结果校验与 `JudgeInput` 构造。
- 主要导出：`normalizeGroups`、`buildJudgeInputs`、`GroupPlan`。
- 注释要点：未知 ID、重复 ID、空分组、遗漏块的严格校验边界；组内按 ordinal 排序、组间按首块排序；超长文本截断规则；不改写原始 block 对象的原因。

### `server/workflow/schemas.ts`

- 职责：workflow 与 LLM 结构化输出的 Zod 契约。
- 主要导出：`WorkflowInputSchema`、`ParseOutputSchema`、`GroupingOutputSchema`、`JudgeInputSchema`、`JudgeOutputSchema`、`GroupDecisionListSchema`、`WorkflowOutputSchema` 及派生类型。
- 注释要点：每个 schema 的用途；所有类型从 `z.infer` 派生，不再手写重复接口。

### `server/tests/*`

- 职责：对应模块的回归测试。
- 注释要点：每个文件顶部说明被测模块与覆盖范围；复杂 fixture 注明构造意图；不逐行解释断言。

## 注释规范

- 文件说明块统一格式：

  ```ts
  /**
   * 文件：http.ts
   * 职责：Express 装配与 HTTP 路由。
   * 数据流：浏览器请求 → CopilotKit/上传/查询路由 → workflow/RunRegistry。
   */
  ```

- 每个导出函数：中文 JSDoc，说明做什么、关键输入与输出。
- 关键数据流保留 `// 数据流：…` 注释：
  - 上传 → 解析 → 分组 → 逐组判断 → 汇总 → 落盘；
  - RunRegistry 事件 → AG-UI 文本流 → 聊天；
  - 注册表变更 → 原子 JSON 落盘。
- 不逐行注释；复杂分支说明“为什么”，不复述代码。

## 测试组织

- 测试统一放在 `server/tests/`，镜像源码结构（`tests/workflow/`）。
- 测试文件命名沿用 `<模块>.test.ts`。
- `package.json` 的 `tsx --test server/**/*.test.ts` 仍能匹配新目录，无需修改。
- `tsconfig.node.json` 的 `include: ["server/**/*.ts", ...]` 已覆盖新目录，无需修改。
- 迁移时只改 import 路径与合并后的测试组织，不改断言与测试数据。

## 保持不变

- HTTP 路径、请求/响应结构、错误码。
- 环境变量名称、默认值、校验规则。
- Mastra workflow 的步骤顺序、并发配置、事件文案。
- 前端代码与 `shared/contracts.ts`。

## 验证

1. `npm test`：69 个测试全部通过（原 71 个，删除 SuperDoc tool 的 2 个）。
2. `npm run typecheck`。
3. `npm run build`。
4. 手动冒烟：启动服务 → 上传 DOCX → 发聊天请求，确认聊天流与落盘结果正常。

## 风险与注意事项

- 合并后 `workflow/steps.ts` 约 380 行，是本次最大的单文件；这是“提示词随步骤合并”的直接结果，仍可接受。
- `http.ts` 约 280 行、`state.ts` 约 300 行，均低于单文件 400 行的可读性上限。
- 测试迁移会同时更新 import 路径；若遗漏，`npm test` 或 `npm run typecheck` 会直接报错。
- 本次不修 UI、不修 health 状态、不改 CORS 配置，这些问题单独处理。

## 验收标准

- `server/` 非测试文件与测试文件数量、名称与本文结构一致。
- 每个文件（含测试）都有文件说明块；每个导出函数都有中文 JSDoc，抽查无遗漏。
- 仓库根目录不再因运行 workflow 生成 `*.blocks.json`。
- `server/superdoc.ts` 不再导出 `createSuperdocTools`。
- 71 → 69 个测试全部通过，typecheck 与 build 通过。
