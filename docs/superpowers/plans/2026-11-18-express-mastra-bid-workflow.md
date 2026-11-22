# Express + Mastra 标书分析 Workflow — 任务清单

> 设计文档：[2026-11-18-express-mastra-bid-workflow-design.md](../specs/2026-11-18-express-mastra-bid-workflow-design.md)

## 状态标记

- `[ ]` 未开始
- `[~]` 进行中 / 待真实环境复测
- `[x]` 完成

## 阶段 0：Spike

- [x] **T0.1 SuperDoc SDK 无头解析**
  - `@superdoc/sdk` 精确锁 `2.28.0`（2.29.0 缺 Windows 平台包）。
  - 样例 `C:\Users\wuyc\Documents\公开.docx`：262 块 / 189 非空块，耗时 ~3.4s。
  - 记录分析快照字段：`ordinal / nodeId / nodeType / text / isEmpty / styleId / headingLevel / numbering / tabCount`；删除重复的 `textPreview`。
- [~] **T0.2 Mastra + DeepSeek 结构化输出**
  - `@mastra/core@1.84.0` + `@ai-sdk/openai-compatible@3.0.93` 导入与 Agent 构造通过。
  - 脚本 `npm run spike:mastra` 在占位 Key 时跳过调用。
  - 待办：填入有效 `DEEPSEEK_API_KEY` 后运行真实结构化输出。
- [x] **T0.3 自定义 AG-UI Agent 文本流**
  - `scripts/spike-agui.ts` 验证 `/info` 与 `/agent/default/run` SSE。
  - 事件序列 `RUN_STARTED → TEXT_MESSAGE_* → RUN_FINISHED` 正常。

## 阶段 1：契约、配置与目录

- [x] T1.1 `shared/contracts.ts`：GroupDecision / BidAnalysisResult / 上传类型（block 结构不共享，走 SDK 原始类型）。
- [x] T1.2 `server/config.ts` + 7 个测试（provider、缺 Key、vLLM 模型、数值校验）。
- [x] T1.3 目录迁移：`server/` 分层；删除旧 `server.ts`、DocumentToolsBridge、documentTools；前端类型目录清理。
- [x] T1.4 `package.json`、`tsconfig*.json`、`vite.config.ts`（proxy）、`.gitignore`（data/）、`.env.example`。

## 阶段 2：服务与路由

- [x] T2.1 `server/lib/atomicJson.ts` + 4 个测试（原子写、并发、缺文件、非法 JSON）。
- [x] T2.2 独立 SuperDoc API `server/superdoc/index.ts` + 7 个测试。
- [x] T2.2b Mastra tool 适配层（`createSuperdocTools`，同一文件）+ 2 个测试。
- [x] T2.3 上传路由 + DocumentRegistry + 6 个测试。
- [x] T2.4 RunRegistry + 6 个测试。
- [x] T2.5 `GET /api/runs/:id` + health 路由 + 5 个测试。
- [x] 验收：上传样例 DOCX 成功；`data/uploads/` 落盘；health 返回 provider 与 warning。

## 阶段 3：Mastra workflow

- [x] T3.1 `server/mastra.ts`（模型 + Agent）+ 3 个测试。
- [x] T3.2 `server/workflow/prompts.ts` + 4 个测试。
- [x] T3.3 `server/workflow/grouping.ts` + 单测（严格校验未知/重复/空组/遗漏、组文本截断）。
- [x] T3.4 `server/workflow/steps.ts`（四个 step）+ `bidWorkflow.ts` + 9 个测试（含完整编排）。
- [x] T3.5 `server/mastra.ts`（`createBidRuntime` + `createWorkflowStarter`）。
- [x] 验收：fake SuperDoc/Agents 完整跑通 parse → group → judge → finalize。

## 阶段 4：AG-UI Agent + CopilotKit runtime

- [x] T4.1 `server/copilot.ts`（`BidWorkflowAgent`）+ 5 个测试（状态流、缺文档、缺要求、失败、clone）。
- [x] T4.2 `server/copilot.ts`（`createCopilotRouter`）+ 2 个集成测试（/info + /agent/default/run）。
- [x] T4.3 `server/app.ts` + `server/index.ts`（路由顺序、错误处理、优雅关闭）。
- [x] 验收：占位 Key 下端到端冒烟通过，聊天流包含解析/分组/判断/汇总。

## 阶段 5：前端

- [x] T5.1 `App.vue`：threadId 持久化、相对 runtimeUrl、移除旧 Bridge。
- [x] T5.2 `ChatPane.vue`：上传按钮、文件 chip、错误提示、`thread-id`。
- [x] T5.3 `src/api/client.ts`：上传与 run 查询。
- [x] T5.4 `styles.css` 上传相关样式。
- [x] 验收：`npm run build` 通过。
- [ ] 浏览器手动检查：上传、聊天、编辑器打开/导出、<960px 布局。
- [ ] 填入真实 DeepSeek Key 后复测决策质量。

## 阶段 6：测试、文档与清理

- [x] T6.1 71 个后端测试全部通过。
- [x] T6.2 本期设计文档。
- [x] T6.3 本任务清单。
- [x] T6.4 README 重写。
- [x] T6.5 旧任务清单标记「已被取代」；`data/`、`dist/` 已 gitignore。

## 阶段 7：验收

- [x] `npm run typecheck`
- [x] `npm test`（71/71）
- [x] `npm run build`
- [x] `npm run spike:superdoc`
- [x] `npm run spike:agui`
- [~] `npm run spike:mastra`（真实调用待 Key）
- [x] 后端 E2E 冒烟（上传 → 解析 → 分组 → 判断降级 → 落盘；分组 fallback 已移除）
- [x] Vite dev server 与 `/api` 代理联通（本次 5174 被占用，实际验证在 5175）
- [ ] 浏览器 E2E + 真实 LLM 结果质量

## 进度记录

| 日期 | 任务 | 结果 | 验证 / 备注 |
| --- | --- | --- | --- |
| 2026-11-18 | 需求确认与设计 | 完成 | Express + Mastra + CopilotKit AG-UI + 独立 SuperDoc API |
| 2026-11-18 | T0.1 | 通过 | SDK 2.28.0，262 块；2.29.0 缺 Windows 包 |
| 2026-11-18 | T0.2 | 结构验证 | 无真实 Key，live 调用跳过 |
| 2026-11-18 | T0.3 | 通过 | CopilotKit Express SSE 正常 |
| 2026-11-18 | T1–T4 | 完成 | 当时 64 个测试通过 |
| 2026-11-18 | T5 | 完成 | typecheck/build 通过；浏览器手动验证待做 |
| 2026-11-18 | 后端 E2E 冒烟 | 通过 | 占位 Key 下走分组/降级并落盘（fallback 已移除） |
| 2026-11-18 | Vite + 代理 | 通过 | `/` 200，`/api/health` 经代理 200（5175） |
| 2026-11-19 | 分组严格校验 | 完成 | 未知/重复/空组/遗漏块直接终止 |
| 2026-11-19 | 服务端重构 | 完成 | 非测试文件 27 → 14，测试文件 14 → 10；71/71 通过 |
| 2026-11-19 | 提交 | 待执行 | 代码已落盘；Bash 写操作被权限模式阻断，需切回权限模式后提交 |

## 服务端重构（2026-11-19）

### 结果

- 非测试文件 27 → 14，测试文件 14 → 10。
- `npm test` 71/71 通过；`npm run typecheck`、`npm run build` 通过。
- 合并：
  - `server/mastra.ts` ← 模型 + Agent + workflow 启动器
  - `server/services.ts` ← DocumentRegistry + RunRegistry
  - `server/routes.ts` ← health + documents + runs
  - `server/copilot.ts` ← CopilotRuntime + BidWorkflowAgent
  - `server/superdoc/index.ts` ← types + schemas + API + Mastra tool
  - `server/workflow/steps.ts` ← parse / group / judge / finalize
- 简化：
  - `GroupPlan` 去掉与 `JudgeInput` 重复的 `groupId / blockIds`，在 `buildJudgeInputs` 统一生成；
  - `RunRecord` 去掉 `StoredRun` 别名、事件 `data` 和未使用的 error `code`；
  - 移除未使用的 `Mastra` 实例与 `AppDependencies.superdocApi`；
  - SuperDoc Zod schema 只保留 workflow 用到的字段，其余字段由 `.passthrough()` 原样保留。

### 已修复

1. **workflow 失败信息 `[object Object]`**
   - `server/mastra.ts` 的 `createWorkflowStarter` 把 failed result 的 `error` 归一化为 `Error`；
   - `server/copilot.ts` 的 `errorMessage` 再做一层兜底；
   - 新增测试覆盖非 Error 对象，聊天显示真实报错。
2. **finalize 最终事件被丢弃**
   - 改为先 `emit` 再 `runs.finish`；
   - 新增 `finalize emits the completion event before persisting` 回归测试。

### 待确认 / 后续

1. 严格覆盖仍包含空块；真实文档中 LLM 若省略空段落会终止，需要确认是否排除 `isEmpty` 块。
2. `superdoc_list_blocks` Mastra tool 仍未注册；如果近期不用，可按 YAGNI 删除。
3. 三个 `scripts/spike-*.ts` 和根目录 block JSON 属于临时验证/调试产物，可按需清理。
4. 浏览器 E2E + 真实 DeepSeek Key 的决策质量复测仍未完成。
