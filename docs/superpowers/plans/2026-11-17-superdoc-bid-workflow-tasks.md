# 商务标书逐节更新 Workflow — 开发任务清单

> **已被取代**：2026-11-18 起采用 [2026-11-18-express-mastra-bid-workflow.md](./2026-11-18-express-mastra-bid-workflow.md)。本文件仅保留历史参考。
>
> 设计文档：[2026-11-17-superdoc-vue3-copilotkit-design.md](../specs/2026-11-17-superdoc-vue3-copilotkit-design.md)
> 现有实现计划：[2026-11-17-superdoc-vue3-copilotkit.md](./2026-11-17-superdoc-vue3-copilotkit.md)
> 本清单是执行入口；每完成一项勾选并记录验收结果。

## 执行规则

1. 严格按阶段顺序执行；每个任务完成后勾选，并运行该任务的验收命令。
2. **阶段 0 的三个 Spike 是硬门槛**：任一失败，先停下来修改设计，不进入阶段 1。
3. 每完成一个阶段，停下来汇报结果（改了什么、验证输出、下一步），确认后继续。
4. 当前权限模式无法运行 `npm install` / `npm run *`；开始前需切换权限模式或由用户手动执行。
5. 每个任务在「进度记录」里留一行：任务号、结果、验证命令/输出、下一步。

## 状态标记

- `[ ]` 未开始
- `[~]` 进行中
- `[x]` 完成
- `[!]` 阻塞 / 需决策

---

## 阶段 0：验证性 Spike（先做，失败即停）

- [ ] **T0.1 隐藏 SuperDoc 解析招标 DOCX**
  - 离屏容器中创建独立 SuperDoc 实例，读取 `blocks.list({includeText:true})`，并用 `tables.get` / `tables.getCells` / `getNode` 还原表格矩阵与 rowspan/colspan。
  - 产出样例 `TenderModel`；记录耗时与内存；确认主编辑器不受影响，实例能销毁。
  - 验收：一份含标题、合并单元格表格的招标 DOCX 能正确输出章节/表格/合并区域。
- [ ] **T0.2 Mastra + DeepSeek 结构化输出与挂起/恢复**
  - 最小 Mastra 实例 + `LibSQLStore` + 一个 `Agent.generate(..., { structuredOutput: { schema } })`。
  - 一个 suspend 步骤；用 `createRun` / `run.start` / `run.resume` 验证审批恢复；重启服务后按 runId 恢复。
  - 验收：`response.object` 通过 Zod；重启后 `run.suspendPayload` 仍可读并用 `resumeData` 完成。
- [ ] **T0.3 表格复制 API 验证**
  - 在真实编辑器里验证：`create.table`（tracked）→ `setCellText`（tracked）→ `mergeCells`（tracked）；检查 `appliedChangeMode`、修订列表、合并结果、多段单元格塌缩。
  - 验收：新建 3×4 表、合并 2 格、逐格填文本，编辑器显示修订；记录不受支持的组合。

---

## 阶段 1：共享契约与工程基础

- [ ] **T1.1 共享类型与 Zod schema**
  - 新增 `src/shared/workflow.ts`：`TenderModel`、`BidModel`、`SectionPlan`、`SectionPatch`、`PatchOp`、`RunState`、`Requirement`、`TableTask`、API 请求/响应。
  - 验收：`npm run typecheck` 通过；前后端都只从该文件导入契约。
- [ ] **T1.2 工程配置**
  - `tsconfig.node.json` include 增加 `server/**/*.ts`、`src/shared/**/*.ts`；`package.json` 的 `test` 脚本显式列出测试文件；`.gitignore` 增加 `data/`；`.env.example` 增加 RAGFlow、Mastra、workflow 配置。
  - 验收：`npm run typecheck`；`npm test` 仍跑通现有 5 个测试。
- [ ] **T1.3 服务端配置与原子文件存储**
  - `server/workflow/config.ts`（env 校验、缺 Key 时明确报错）、`atomicJson.ts`（临时文件 + rename）。
  - 验收：单测覆盖缺变量、非法 JSON、并发写不产生半文件。

---

## 阶段 2：服务端基础

- [ ] **T2.1 RAGFlow client**
  - `server/workflow/ragflow.ts`：`POST /api/v1/retrieval`，Bearer；超时 20s、5xx/网络错误重试一次；归一化字段别名。
  - 验收：mock fetch 单测覆盖成功、code≠0、超时、重试；不打印 Key。
- [ ] **T2.2 RunStore + RunContext**
  - 创建运行、读写 `run.json`、读写 `context.json`、按 `documentSignature` 查找；内存 Map 懒加载。
  - 验收：单测覆盖创建/更新/重启后懒加载/签名匹配；原子写。
- [ ] **T2.3 server.ts 路由分流**
  - `/api/copilotkit*` 走现有 listener；`/api/workflow/*` 走新路由；本地 CORS + OPTIONS；JSON 8 MB 限制；`GET /api/workflow/health`。
  - 验收：启动后 health 200；CopilotKit 聊天仍可用；非法 JSON 返回 400。
- [ ] **T2.4 招标模型接收与要求抽取**
  - `POST /api/workflow/tenders` 接收 `TenderModel`，分块调用 LLM 抽取 `requirements[]`，合并去重；`GET /tenders/:id`。
  - 验收：样例招标文本返回结构化要求；超长文本分块；失败重试一次；结果落盘。
- [ ] **T2.5 运行生命周期路由**
  - `POST /runs`、`GET /runs/:id`、`GET /runs?signature=`；状态机初始 `pending`。
  - 验收：路由单测/集成测试；非法 tenderId、签名不匹配返回明确错误。

---

## 阶段 3：Mastra workflow

- [ ] **T3.1 Mastra 实例与模型**
  - `workflow.ts`：`new Mastra({ agents, workflows, storage: new LibSQLStore(...) })`；DeepSeek 内联模型；三个 agent（要求抽取/分析/起草）。
  - 验收：最小调用连通；`data/mastra.db` 生成 `mastra_workflow_snapshot` 表。
- [ ] **T3.2 提示词**
  - `prompts.ts`：分析（来源路由、noChange、表格任务）与起草（严格复制原表、扩展列、证据）两套 system prompt。
  - 验收：用固定输入得到符合 schema 的输出；无证据时返回空 ops。
- [ ] **T3.3 六个步骤实现**
  - `prefetch`（招标候选 + RAGFlow）→ `analyze`（SectionPlan）→ `resolve`（额外查询）→ `draft`（SectionPatch）→ `validate`（共享校验器）→ `review`（suspend/resume）。
  - 验收：每步单测；workflow 能停在 `review` 并带 patch。
- [ ] **T3.4 `/prepare` 路由**
  - 创建/恢复该节 workflow；返回 `awaiting_review` + patch + evidence + plan 摘要；已有挂起 run 时不重复生成。
  - 验收：首次调用生成 patch；再次调用返回同一 patch；服务重启后仍能返回。
- [ ] **T3.5 `/decision`、`/applied`、`/retry`**
  - 审批/拒绝/跳过；应用回执推进；失败章节重置；状态机非法转换返回 409。
  - 验收：状态转换单测；拒绝/跳过不产生 `ready_to_apply`。
- [ ] **T3.6 Schema 与保真校验**
  - `validateSectionPlan` / `validatePatch`：目标存在、标题只读、表格原始列逐格一致、扩展列越界、证据 ID、before 文本。
  - 验收：单测覆盖每类拒绝原因；错误信息可展示。

---

## 阶段 4：前端基础

- [ ] **T4.1 招标解析器**
  - `tenderParser.ts`：复用 T0.1；返回 `TenderModel`；30s 超时；销毁实例；失败提示仅支持 DOCX。
  - 验收：样例 DOCX 输出章节 + 表格 + 合并；大文件不阻塞主线程过久。
- [ ] **T4.2 章节索引**
  - `sections.ts`：从 `blocks.list` 构建 `BidModel.sections`；标题层级选择、标题前内容忽略、超大节阻止。
  - 验收：H1/H2、无标题、表格归属、超大节单测。
- [ ] **T4.3 本节快照**
  - `snapshot.ts`：读取当前节块 + 表格单元格 + merges；注入只读标记。
  - 验收：fake Document API 单测；快照 ID 与 blockId 一致。
- [ ] **T4.4 API client**
  - `api.ts`：typed fetch、超时、错误归一化（`{code,message,details}`）。
  - 验收：错误分支单测；网络失败有可读提示。

---

## 阶段 5：补丁校验与应用

- [ ] **T5.1 五类补丁的 preflight**
  - 重新读取目标并比对 `before`；表格复制校验行/列/合并/原始单元格；失败中止并报告差异。
  - 验收：单测覆盖 before 不一致、目标消失、表格被改。
- [ ] **T5.2 段落与单元格应用**
  - replace_paragraph / insert_paragraphs_after / delete_paragraph / replace_table_cell，统一 tracked。
  - 验收：fake doc 断言调用参数与顺序；部分失败停止。
- [ ] **T5.3 表格复制应用**
  - `create.table` → `getCells` → 逐格 `setCellText` → `mergeCells`；收集每一步回执。
  - 验收：fake doc 断言行优先填格、合并区域；tracked 参数。
- [ ] **T5.4 应用结果与警告**
  - 多段单元格塌缩警告、样式不复制提示、tracked 不支持时失败；回执结构。
  - 验收：UI 可展示已应用/未应用清单。

---

## 阶段 6：UI

- [ ] **T6.1 RightPane 双标签**
  - 新增 `RightPane.vue`；聊天保持挂载（`v-show`）；`App.vue` 接入；样式。
  - 验收：切换标签不丢聊天状态；<960px 仍可用。
- [ ] **T6.2 准备与要求审核**
  - 上传招标 DOCX、解析进度、章节/表格摘要、要求勾选/编辑、标题层级。
  - 验收：解析失败提示；要求为空时禁止开始。
- [ ] **T6.3 运行视图**
  - 章节列表状态、来源徽标、依据面板、段落 diff、表格预览（原列只读/扩展列高亮）、单条操作勾选与 `after` 编辑。
  - 验收：可批准/拒绝/跳过/重试；应用后状态推进。
- [ ] **T6.4 状态与错误处理**
  - 加载、空态、失败、只读、RAGFlow 断开；复用 banner 风格。
  - 验收：每条错误有下一步提示。
- [ ] **T6.5 响应式与样式**
  - 双标签、diff、表格预览在小屏可用；不挤压编辑器。
  - 验收：960px/640px 两档截图检查。

---

## 阶段 7：持久化与恢复

- [ ] **T7.1 文档快照**
  - 每次应用后 `export({triggerDownload:false})` → Blob 存 IndexedDB；记录时间。
  - 验收：刷新后能读回 Blob；导出内容含修订。
- [ ] **T7.2 运行绑定**
  - localStorage 存 lastRunId；挂载时查找运行；`sectionsSignature` 校验。
  - 验收：签名不一致提示；一致可继续。
- [ ] **T7.3 恢复文档**
  - Blob 转 File 载入编辑器；等待 ready；重新索引；继续当前节。
  - 验收：刷新/重启服务两个场景。
- [ ] **T7.4 边界核对**
  - `savedAt` 与运行 `updatedAt` 比较；提示可能丢失的最后一次应用。
  - 验收：模拟快照落后场景。

---

## 阶段 8：文档与验收

- [ ] **T8.1 仓库 task list 文件**
  - 本文件即仓库 task list；后续勾选以本文件为准。
- [ ] **T8.2 README / .env.example**
  - 配置、启动、RAGFlow dataset、Mastra 存储、表格复制限制、恢复边界。
- [ ] **T8.3 全量验证**
  - `npm run typecheck`、`npm test`、`npm run build`；记录输出。
- [ ] **T8.4 手工 E2E**
  - 按设计文档"手工端到端"9 步执行并记录；失败项回到对应阶段修复。

---

## 进度记录

| 日期 | 任务 | 结果 | 验证 / 备注 |
| --- | --- | --- | --- |
| 2026-11-17 | 创建 task list | 完成 | 来源于 `.claude/plans/client-server-server-unbuntu-clien-win-distributed-taco.md` |
|  | T0.1 |  |  |
|  | T0.2 |  |  |
|  | T0.3 |  |  |
