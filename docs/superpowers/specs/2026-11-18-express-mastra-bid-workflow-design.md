# Express + Mastra 标书分析 Workflow 设计

日期：2026-11-18
状态：已实施（真实 LLM 质量待 Key 复测）

## 1. 背景

原原型是「SuperDoc Vue 3 × CopilotKit」：浏览器编辑器 + CopilotKit runtime + DeepSeek，AI 通过 7 个前端工具直接改文档。

新需求：

1. Express 轻量后端，集成 Mastra；LLM 支持 DeepSeek 与 vLLM。
2. 后端 workflow：读取上传的 DOCX → 块 JSON 交给 LLM 分组 → 每组判断 `modify / fill / noop`。
3. 状态实时推进前端聊天对话框。
4. SuperDoc API 独立封装，后续可转 Mastra tool。
5. 整理目录结构。

## 2. 关键决策

| 议题 | 决策 |
| --- | --- |
| 解析位置 | 后端 Node 进程，使用 `@superdoc/sdk` 无头解析 |
| DOCX 来源 | 聊天面板上传，绑定当前 threadId；不依赖左侧编辑器 |
| 招标依据 | 用户在上传后输入/粘贴要求文本（本期不接 RAGFlow） |
| 落地范围 | 只输出分组 + 决策 + 理由/建议，不改文档 |
| 聊天 | 保留 CopilotKit；Express 挂 CopilotRuntime + 自定义 AG-UI Agent |
| 实时状态 | AG-UI `TEXT_MESSAGE_*` 流；不额外开 SSE/WebSocket |
| 模型路由 | `GROUP_PROVIDER` / `JUDGE_PROVIDER` 分别选择 deepseek 或 vllm |
| 持久化 | run 状态内存；上传文件与最终结果落盘；不做重启恢复 |
| 旧文档工具 | 删除 DocumentToolsBridge、documentTools 及测试 |
| 编辑器 | 保留左侧 SuperDoc 编辑器，本期不参与 workflow |

## 3. 技术事实

- `superdoc` 是浏览器编辑器包；Node 必须用 `@superdoc/sdk`（官方 README 明确说明）。
- 实际 API 是 `document.blocks.list()`（复数 `blocks`），官方参考：
  https://docs.superdoc.dev/document-api/reference/blocks/list/
- 本机验证：`@superdoc/sdk@2.28.0` + `@superdoc/sdk-windows-x64@2.28.0` 可用；
  `2.29.0` 的 Windows 平台包未发布，因此精确锁 `2.28.0`。
- 解析快照字段：`ordinal / nodeId / nodeType / text / isEmpty / styleId / headingLevel / numbering / tabCount`；`textPreview` 与 `text` 重复，不落盘。
- 表格块 `nodeId` 形如 `tbl:...`，`includeText: true` 时 `text` 为单元格拼接文本。

## 4. 架构

```
Vue ChatPane → /api/copilotkit（AG-UI） → CopilotRuntime
  → BidWorkflowAgent → Mastra workflow
      parse-document → group-blocks → foreach judge-group → finalize
  → RunRegistry 事件 → TEXT_MESSAGE_CONTENT → 聊天气泡

Vue ChatPane → POST /api/documents → data/uploads/{uuid}.docx
  → DocumentRegistry（threadId → document）
```

Express 路由：

- `POST /api/documents`：multipart，`file` + `threadId`；
- `GET /api/runs/:id`：内存优先，回退 `data/runs/{id}.json`；
- `GET /api/health`：provider、模型、SuperDoc、warning；
- `/api/copilotkit`：CopilotKit runtime。

## 5. 共享契约

`shared/contracts.ts` 只放**前后端都需要**的决策/结果契约：

- `GroupDecision`：`groupId`、`title`、`action`、`reason`、`matchedRequirements`、`suggestions`、`blockIds`、`error?`；
- `BidAnalysisResult`：`runId`、`documentId`、起止时间、`counts`、`decisions`；
- `UploadedDocumentInfo` / `ApiError`。

**block 结构不放进 shared。** block 只在后端流转（前端只上传文件、看聊天状态、查最终结果），
把它抽成共享 `DocBlock` 会带来不必要的耦合，并诱使后端做 `ordinal → index`、
`numbering.marker → numberingMarker` 这类有损改名。现在 SDK 原始 block 原样透传。

## 6. 独立 SuperDoc API

`server/superdoc/index.ts` 是唯一边界：

- 从 SDK `BoundDocApi` 推导 `SuperdocBlock` / `ListBlocksParams`，不手写近似结构；
- Zod schema 只校验 workflow 用到的字段，使用 `.passthrough()` 保留 SDK 新增字段；
- `createSuperdocApi()`：单例 `SuperDocClient` + Promise 队列，提供 `open / listBlocks / close / readBlocks / dispose`；
- `createSuperdocTools()`：封装 `superdoc_list_blocks` Mastra tool，本期未注册。

`listBlocks` 默认 `includeText: true`，其余参数原样透传；返回 SDK 原始
`{ total, blocks, revision, reviewMode }`，**不 trim、不改字段名、不过滤 block**。
workflow 只调用 `superdocApi.readBlocks(path, { includeText: true })`，拿到什么就用什么。

## 7. Workflow

Mastra：

```ts
createWorkflow({ id: 'bid-analysis', inputSchema, outputSchema })
  .then(parseStep)
  .then(groupStep)                 // 输出 JudgeInput[]
  .foreach(judgeStep, { concurrency })
  .then(finalizeStep)
  .commit()
```

### parse-document

`readBlocks` → 原样保留 SDK `block[]`；空文档抛错；emit 解析进度。

### group-blocks

1. 整篇 block list 一次性调用 grouping agent，`structuredOutput` 输出 `{ groups: [{ title, blockIds }] }`；
2. 失败重试一次；仍失败则抛出错误，workflow 失败，错误通过 `RUN_ERROR` 发送到聊天；
3. `normalizeGroups` 严格校验：未知 ID、重复 ID、空分组、遗漏块都会抛错，不做补齐/去重/丢弃；合法分组按文档顺序排序；
4. `buildJudgeInputs`：拼接组文本，按 `MAX_GROUP_CHARS` 截断并标注。

### judge-group（foreach）

- 输入一个 `JudgeInput`；
- 判断 LLM 输出 `{ action, reason, matchedRequirements, suggestions }`；
- 服务端补齐 `groupId / title / blockIds`；
- 失败重试一次；仍失败返回 `action: 'noop'` + `error`，不中断 workflow。

### finalize

- 统计 `modify / fill / noop`；
- `RunRegistry.finish` 原子写 `data/runs/{runId}.json`；
- 返回 `BidAnalysisResult`。

## 8. AG-UI Agent

`BidWorkflowAgent extends AbstractAgent`：

- 从 `input.threadId` 找上传文档；
- 最后一条 user 消息作为招标要求；
- `RunRegistry.create` → 订阅事件 → 启动 workflow；
- 每个事件转成 `TEXT_MESSAGE_CONTENT` 增量；
- 完成后追加 Markdown 汇总表，发送 `RUN_FINISHED`；
- 失败时 `RunRegistry.fail`，发送 `RUN_ERROR`；
- `clone()` 复制依赖与消息状态（CopilotKit runtime 会 clone）。

## 9. 持久化与错误处理

- 上传文件：`data/uploads/{uuid}.docx`；
- 最终结果：`data/runs/{runId}.json`（原子写）；
- run 事件只在内存；
- 服务重启：已完成结果可查询，进行中的 run 丢失；thread 文档绑定丢失需重新上传；
- 上传错误：`INVALID_FILE` / `MISSING_THREAD_ID` / `FILE_TOO_LARGE` 等；
- LLM 错误：分组错误直接终止 workflow，错误信息进入聊天；单组判断错误降级为 `noop` 并记录 `error`。

## 10. 验证

- 71 个后端测试通过；
- `npm run typecheck`、`npm run build` 通过；
- T0.1 / T0.3 Spike 通过；
- 占位 Key 下端到端冒烟通过（当时 fallback + 降级 + 落盘；fallback 已移除）；
- 真实 DeepSeek 决策质量待有效 Key 复测；
- 浏览器 UI 手动检查待执行。

## 11. 限制

- 表格只使用扁平文本，未提取单元格/合并结构；
- 分组是硬步骤：未知/重复 ID、空分组、遗漏块都会终止整轮分析；
- 严格覆盖会把空块也算入；真实文档中 LLM 若省略空段落会终止，需后续确认是否排除 `isEmpty` 块；
- 单组失败降级为 noop 并带 error，不代表真的无需修改；
- 大文档会截断组文本；
- 左侧编辑器与 workflow 结果未联动；
- `superdoc` / `@superdoc/sdk` 为 AGPL-3.0，分发前确认授权。
