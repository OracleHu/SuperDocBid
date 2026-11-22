# 标书分组后自动填充 Workflow 开发计划

日期：2026-11-20

状态：待实施

## 1. 目标

在现有“解析 DOCX → Block 分组”的基础上，增加按 Group 类型路由到专用 Agent、生成统一 FillPlan、校验修改计划、执行 DOCX 修改并保存结果的完整流程。

核心原则：

- Agent 只生成结构化修改计划，不直接写文件。
- 后端负责统一校验、执行、审计和失败恢复。
- 原始 DOCX 永不覆盖，生成独立的填充结果文件。
- 任何无法安全定位或无法获得证据的修改进入人工确认，不自动写入。

## 2. 当前基础

当前 workflow 位于 server/workflow/steps.ts，流程为：

~~~
parse-document -> group-blocks -> groups.json
~~~

当前已有能力：

- 使用 SuperDoc SDK 读取原始 Block。
- blockGroupingAgent 按连续 ordinal 生成 Group。
- 服务端校验 nodeId、ordinal、连续区间和全量覆盖。
- groups.json 保存 groupId、title、blockIds、category、ordinal 区间和 reason。

当前缺少：

- 三个填充 Agent。
- Group 到 Agent 的路由。
- 填充计划契约。
- 修改计划校验器。
- DOCX 写入/导出适配器。
- 修改前预览、人工确认、执行审计和回滚。

## 3. 分类路由

### 3.1 固定路由

| category | route | Agent |
| --- | --- | --- |
| COVER | slot_replace | slotReplaceAgent |
| BID_LETTER | slot_replace | slotReplaceAgent |
| LEGAL_AUTHORIZATION | slot_replace | slotReplaceAgent |
| COMPANY_PROFILE | slot_replace | slotReplaceAgent |
| DECLARATION | slot_replace | slotReplaceAgent |
| QUALIFICATION | slot_replace | slotReplaceAgent |
| PRICE | structured_table | structuredTableAgent |
| PRODUCT_LIST | structured_table | structuredTableAgent |
| SCORING_EVIDENCE_TABLE | structured_table | structuredTableAgent |
| COMMERCIAL_RESPONSE | narrative_response | narrativeResponseAgent |
| TECHNICAL_RESPONSE | narrative_response | narrativeResponseAgent |
| TECHNICAL_SCHEME | narrative_response | narrativeResponseAgent |

### 3.2 特殊分类

- DOCUMENT_INDEX：默认不调用填充 Agent。目录更新需要独立的目录生成能力，暂不纳入本期自动填充。
- SUPPLEMENTARY_BID_MATERIALS：补充标书材料，需要根据 Group 内容二次路由。
  - 以表格、表头、数据行为主：structuredTableAgent。
  - 以业绩证明、补充证明、进度计划、售后服务、质量保证期承诺等正文为主：narrativeResponseAgent。
  - 无法判断时进入 manual_review，不自动写入。
- “附件”只表示文档结构，不独立构成业务分类；主技术方案内部的售后、进度、质保章节仍归 TECHNICAL_SCHEME。
- OTHER：进入 manual_review，不自动调用填充 Agent。

由于当前不使用 sub，SUPPLEMENTARY_BID_MATERIALS 的二次路由必须由服务端根据 Block 结构、nodeType、文本特征和表格上下文判断，不能依赖 LLM 自由决定。

## 4. 统一 FillPlan

三个 Agent 都输出统一的 FillPlan，区别只体现在允许的操作类型和业务校验规则。

~~~ts
type FillPlan = {
  version: 1;
  runId: string;
  groupId: string;
  category: GroupCategory;
  route: 'slot_replace' | 'structured_table' | 'narrative_response';
  status: 'ready' | 'needs_review' | 'rejected';
  operations: FillOperation[];
  warnings: FillWarning[];
};
~~~

每个操作必须包含：

~~~ts
type OperationTarget = {
  nodeId: string;
  ordinal: number;
  sourceText?: string;
};
~~~

第一期支持四类操作：

~~~ts
type FillOperation =
  | {
      action: 'replace_placeholder';
      target: OperationTarget;
      placeholder: string;
      value: string;
    }
  | {
      action: 'append_after_text';
      target: OperationTarget;
      anchorText: string;
      text: string;
    }
  | {
      action: 'set_block_text';
      target: OperationTarget;
      text: string;
    }
  | {
      action: 'fill_table_cell';
      target: OperationTarget;
      value: string;
      columnKey?: string;
      rowKey?: string;
    };
~~~

设计要求：

- nodeId 和 ordinal 必须同时返回。
- sourceText 用于记录生成计划时的原文，防止文档在生成计划后被修改。
- replace_placeholder 必须保留占位符原文，不能只返回替换后的值。
- set_block_text 默认禁止用于固定法律声明，除非明确标记为人工确认。
- fill_table_cell 必须指向具体单元格，不允许只指向整张表。
- 一个操作只修改一个明确目标。
- 不允许 Agent 输出任意脚本、HTML、OOXML 或 JavaScript。

## 5. slotReplaceAgent

### 5.1 职责

负责固定文书、封面和精确占位符填充：

- COVER
- BID_LETTER
- LEGAL_AUTHORIZATION
- COMPANY_PROFILE
- DECLARATION
- QUALIFICATION

### 5.2 输入

- Group 元数据。
- Group 对应的原始 Blocks。
- 用户提供的项目基础信息、投标人信息和授权信息。
- 已识别的占位符。
- 必要的文档上下文，用于判断标题、落款和表格归属。

### 5.3 输出

优先输出：

- replace_placeholder
- fill_table_cell
- append_after_text

只有在明确确认目标 Block 是可编辑模板内容时，才允许输出 set_block_text。

缺少数据时：

~~~text
【待补充：项目名称】
~~~

### 5.4 强约束

- 不改写法律声明、承诺正文和固定备注。
- 不删除原有固定文字。
- 不根据猜测补充法人、资质、日期或金额。
- 同一占位符存在多个候选值时进入 needs_review。
- 占位符无法精确定位时不得生成模糊操作。

### 5.5 模型与重试

- 温度：0 至 0.1。
- 使用严格 Zod structured output。
- 单个 Group 最多重试一次。
- 生成失败或 Schema 不合法时进入 rejected，不自动修改文件。

## 6. structuredTableAgent

### 6.1 职责

负责结构化表格和数值核算：

- PRICE
- PRODUCT_LIST
- SCORING_EVIDENCE_TABLE
- SUPPLEMENTARY_BID_MATERIALS 中的业绩表、合同清单和验收清单。

### 6.2 输入

- Group 元数据和完整 Block。
- 表格块、行、单元格文本。
- 价格库、物料库、产品参数库、合同台账。
- 用户明确提供的数量、单价、税率和金额。

### 6.3 输出

优先输出：

- fill_table_cell
- 必要时 replace_placeholder

每个表格操作应包含：

- 目标单元格 nodeId、ordinal。
- 识别出的列含义。
- 行标识或行文本。
- 要写入的值。
- 计算依据或数据来源。

### 6.4 数值规则

- 单价 × 数量 = 合价。
- 明细合计 = 汇总金额。
- 税率、税额和含税/不含税金额保持一致。
- 阿拉伯数字与中文大写金额一致。
- 数值精度和舍入规则必须显式配置。
- 无数据时输出待补充标记或 needs_review，不得猜测。

### 6.5 表格保护

- 不修改固定表头。
- 不增删列。
- 不改变表格行顺序。
- 不把整张表替换为纯文本。
- 表头含义无法识别时停止自动填充。

### 6.6 工具

工具以只读查询为主：

- priceCatalog.lookup
- productCatalog.lookup
- contractLedger.lookup
- calculation.validate

工具返回的数据必须保留来源标识，写入 FillPlan.warnings 或审计记录。

## 7. narrativeResponseAgent

### 7.1 职责

负责商务、技术应答和方案正文：

- COMMERCIAL_RESPONSE
- TECHNICAL_RESPONSE
- TECHNICAL_SCHEME
- SUPPLEMENTARY_BID_MATERIALS 中的业绩证明、补充证明、进度计划、售后服务和质量保证期承诺正文。

### 7.2 输入

- Group 对应 Blocks。
- 招标要求或评分标准。
- 企业技术文档、产品参数和服务能力知识库。
- 可引用的证据片段及来源。

### 7.3 输出

优先输出：

- set_block_text
- append_after_text
- 必要时 fill_table_cell

每个生成结论必须绑定证据：

- 招标要求定位。
- 企业知识库文档 ID。
- 证据片段。
- 证据是否足以支持结论。

### 7.4 应答规则

- 逐条对照招标要求。
- 只在有证据时判定“满足”或“正偏离”。
- 无证据时标记风险，不承诺满足。
- 对负偏离保持事实准确，不得通过改写掩盖。
- 技术参数不能超出企业资料支持范围。
- 方案正文不能覆盖原有固定条款。

### 7.5 模型与重试

- 温度：0.2 至 0.4。
- 使用 RAG 检索结果作为限定上下文。
- 检索无结果时允许生成风险提示，但不允许生成无依据承诺。
- 失败时重试一次；仍失败则进入 needs_review。

## 8. validate fill plans

校验器分为通用校验、路由校验、操作校验和业务校验四层。

### 8.1 通用结构校验

- FillPlan 符合 Zod schema。
- version 是支持的版本。
- groupId 存在且属于当前分析结果。
- category 与当前 Group 一致。
- route 与选中的 Agent 一致。
- status、operations、warnings 类型正确。
- 不允许未知字段、未知 action 或空目标。

### 8.2 Group 范围校验

- 每个操作的 nodeId 必须存在于该 Group。
- ordinal 必须与 nodeId 的原始 ordinal 一致。
- 操作不能引用其他 Group 的 Block。
- 目标 ordinal 必须位于 Group 的起止区间内。
- 不允许跨 Group 操作。

### 8.3 文档一致性校验

- 重新读取当前文档状态。
- 对比 sourceText 与当前 Block 文本。
- 文档 revision 未变化，或变化后重新生成计划。
- 目标 Block 类型符合 action：
  - 文本操作不能作用于 image。
  - 表格单元格操作必须作用于 tableCell。
  - 不能把 table、tableRow 当作单元格目标。
- 同一目标的多个操作必须明确排序且不能互相覆盖。

### 8.4 操作安全校验

- replace_placeholder 的 placeholder 必须真实存在。
- append_after_text 的 anchorText 必须唯一或提供明确定位。
- set_block_text 必须通过固定文本保护检查。
- 禁止修改系统生成的固定表头、法律声明和不可编辑备注。
- 禁止注入 HTML、OOXML、脚本或未声明的格式指令。
- 禁止空字符串覆盖已有内容，除非操作类型明确允许清空。
- 相同目标不能出现互相冲突的写操作。
- 操作需要具备幂等性，重复执行不能无限追加内容。

### 8.5 分类与路由校验

- COVER 等固定文书类型只能由 slotReplaceAgent 生成。
- PRICE、PRODUCT_LIST、SCORING_EVIDENCE_TABLE 只能由 structuredTableAgent 生成。
- COMMERCIAL_RESPONSE、TECHNICAL_RESPONSE、TECHNICAL_SCHEME 只能由 narrativeResponseAgent 生成。
- DOCUMENT_INDEX 和 OTHER 不允许自动执行。
- SUPPLEMENTARY_BID_MATERIALS 必须记录二次路由原因。

### 8.6 表格和数值校验

- 目标单元格属于预期表格。
- 行列定位与解析出的表头一致。
- 固定表头未被修改。
- 数量、单价、合价计算一致。
- 汇总金额与明细金额一致。
- 大写金额与数字金额一致。
- 数值格式符合目标单元格要求。
- 缺失数据、单位不一致或计算冲突时进入 needs_review。

### 8.7 证据和叙事校验

- 每个技术/商务结论有证据来源。
- 证据来源可追溯。
- 生成内容没有超出证据范围。
- 未检索到证据时必须生成风险警告。
- 负偏离和未知项不能被自动改写成满足。

### 8.8 校验结果

校验结果分三类：

- ready：所有检查通过，可以进入人工确认或自动执行。
- needs_review：存在风险、缺证据或无法唯一定位，不自动写入。
- rejected：结构、安全或目标校验失败，必须重新生成计划。

## 9. DOCX 执行器

### 9.1 前置技术验证

当前 SuperdocApi 主要封装 open、listBlocks、close、readBlocks，尚未形成写入接口。实施前必须做 SDK write spike，确认：

- Block 文本替换 API。
- 指定 nodeId 的文本插入 API。
- 表格单元格写入 API。
- DOCX 保存或导出 API。
- 修改后重新读取并验证 Block 的能力。
- Windows SDK 进程的并发和文档锁行为。

不能在验证前假设 nodeId 可以直接作为所有写操作的目标。

### 9.2 执行流程

~~~
读取原文 revision
  -> validate FillPlan
  -> 按文档顺序排序 operations
  -> 执行单个操作
  -> 每步读取/检查结果
  -> 保存到 output.docx
  -> 重新解析 output.docx
  -> 校验目标内容
  -> 写入 audit.json
~~~

### 9.3 文件保护

- 原始上传文件只读保留。
- 输出文件写入独立路径，例如 filled/{runId}.docx。
- 使用临时文件和原子 rename。
- 执行失败时删除未完成输出或标记为无效。
- 保存前记录原始文件 hash，保存后记录输出文件 hash。

### 9.4 回滚

第一期采用“原文件不变 + 重新生成输出文件”的回滚方式，不在原文上做逆向修改。后续如需交互式撤销，再增加 operation-level inverse plan。

## 10. Workflow 结构调整

建议最终流程：

~~~
parse-document
  -> blockGroupingAgent
  -> build-group-contexts
  -> route-groups
  -> foreach generate-fill-plan
  -> validate-fill-plans
  -> await-user-confirmation（可配置）
  -> apply-fill-plans
  -> verify-output-document
  -> finalize
~~~

### 10.1 build-group-contexts

将 Group 元数据与原始 Block 合并，生成 Agent 输入：

- Group 基础信息。
- 原始 Block 列表。
- 文本和表格上下文。
- 项目输入数据。
- 当前文档 revision。

不要让 Agent 重新从全量文档中猜测自己的范围。

### 10.2 route-groups

使用确定性代码完成路由。只有 SUPPLEMENTARY_BID_MATERIALS 需要内容判断；判断不明确时返回 manual_review。

路由结果需要保存：

~~~ts
{
  groupId: string;
  category: GroupCategory;
  route: string;
  reason: string;
}
~~~

### 10.3 generate-fill-plan

使用 Mastra foreach 并发处理独立 Group，但写入阶段必须串行或按文档顺序执行，避免多个计划同时修改同一文档会话。

建议：

- Agent 生成可以有限并发。
- 计划校验可以并发。
- DOCX 修改必须单文档串行。

### 10.4 validate-fill-plans

聚合每个 Group 的校验结果：

- 全部 ready：进入确认或执行。
- 存在 needs_review：输出待确认清单。
- 存在 rejected：不执行有问题的计划，保留错误信息。

### 10.5 apply-fill-plans

只接收已通过校验和确认的计划。执行器不再调用 LLM，确保写入过程可重复、可测试、可审计。

## 11. 配置和依赖注入

createMastraAgents 需要从只创建 blockGroupingAgent 扩展为创建：

- blockGroupingAgent
- slotReplaceAgent
- structuredTableAgent
- narrativeResponseAgent

每个 Agent 的模型可以共用 provider，但生成参数独立：

| Agent | temperature |
| --- | --- |
| blockGroupingAgent | 由分组策略配置 |
| slotReplaceAgent | 0 至 0.1 |
| structuredTableAgent | 0.1 |
| narrativeResponseAgent | 0.2 至 0.4 |

如果后续三个 Agent 使用不同模型，再扩展独立 provider/model 配置；第一期不必复制现有配置体系。

依赖注入应保持可替换，测试中使用 fake Agent 和 fake Superdoc writer。

## 12. 持久化和运行状态

每次 run 建议保存：

~~~
data/documents/{documentId}/
  original.docx
  blocks.json
  groups.json
  routes.json
  fill-plans.json
  validation.json
  audit.json
  filled-{runId}.docx
~~~

文件内容：

- routes.json：Group 到 route 的映射。
- fill-plans.json：Agent 原始输出和生成时间。
- validation.json：每项检查、错误和警告。
- audit.json：实际执行的操作、前后文本和结果。

原始 Agent 输出和后端归一化结果分开保存，便于定位模型问题和执行器问题。

## 13. API 和用户交互

第一期建议保留现有上传和聊天入口，不新增复杂前端页面，但需要增加运行事件：

- route_started
- fill_plan_generated
- fill_plan_validation_failed
- awaiting_confirmation
- document_apply_started
- document_apply_completed
- document_apply_failed

确认模式建议支持配置：

- preview：只生成和校验 FillPlan，不写 DOCX。
- confirm：生成预览，用户确认后执行。
- auto：仅对全部通过安全校验的计划自动执行。

涉及法律声明、报价金额或未知证据的计划，即使是 auto 模式也必须进入人工确认。

## 14. 测试计划

### 14.1 契约测试

- 三个 Agent 的输出符合统一 FillPlan schema。
- 未知 action、缺少 target、错误 category 被拒绝。
- 计划不允许额外未定义字段。

### 14.2 路由测试

- 每个固定 category 路由到正确 Agent。
- DOCUMENT_INDEX 进入跳过/人工处理。
- OTHER 不自动执行。
- SUPPLEMENTARY_BID_MATERIALS 的表格和正文分别路由。
- 混合且无法判断的 Group 进入人工确认。

### 14.3 通用校验测试

- nodeId 不存在。
- ordinal 与 nodeId 不匹配。
- 目标不属于 Group。
- sourceText 已变化。
- 两个操作修改同一目标。
- 替换占位符不存在。
- 修改固定表头或法律声明。
- 非法脚本/OOXML 注入。
- 空值覆盖已有内容。

### 14.4 业务校验测试

- 单价 × 数量不一致。
- 汇总金额不一致。
- 大写金额不一致。
- 技术参数没有证据。
- 负偏离被错误判定为满足。
- 业绩表格与业绩说明的路由差异。

### 14.5 执行器测试

- fake writer 执行四类操作。
- 操作顺序稳定。
- 执行失败不破坏原文件。
- 输出文件可重新解析。
- 修改后的 nodeId、ordinal 和目标文本一致。
- 重复执行不会重复追加正文。

### 14.6 端到端测试

~~~
上传 DOCX
  -> 解析
  -> 分组
  -> 路由
  -> 生成 FillPlan
  -> 校验
  -> 确认
  -> 写入副本
  -> 重新解析验证
  -> 查询运行结果
~~~

## 15. 分阶段实施

### Phase 0：写入能力 Spike

- 验证 SuperDoc SDK 的文本、表格、保存和导出能力。
- 明确 nodeId 是否可以稳定定位写入目标。
- 产出最小 DOCX 样例和执行器接口。
- 如果 SDK 无法满足表格改单元格要求，评估 OOXML fallback，但不能让 Agent 直接生成 OOXML。

验收：可以对测试 DOCX 完成文本替换、段落插入、表格增行和单元格写入，并重新读取验证。

当前实现：

- `server/superdoc.ts` 按 Document API 的查询 → target → mutation → receipt 模型提供文本替换、段落插入、表格增行、单元格写入和独立输出保存。
- 文本替换使用唯一文本命中的 range；段落插入使用唯一锚点 block；表格增行后重新查询新行的 cell nodeId，再逐格写入。
- 所有 Phase 0 写入数据使用 `#FFFF00` 黄色底色；输出保存后重新打开并核对文本内容。
- `scripts/spike-superdoc-write.ts` 提供基础手工验收命令；`scripts/spike-superdoc-scenarios.ts` 提供三类业务场景的完整验收命令。
- `scripts/spike-superdoc-scenarios.ts` 覆盖项目名称、投标人名称、技术方案段落和三列表格增行的完整场景；`scripts/make-phase0-scenario-fixture.ts` 用 SDK 生成测试 DOCX。

Phase 0 验收状态：已完成（2026-11-21）。

- 已对测试 DOCX 完成投标人名称替换、项目名称替换、技术方案段落插入和三列表格增行。
- 技术方案实际写入 668 字，满足不少于 300 字的要求。
- 所有新增数据均使用黄色背景；输出 XML 检测到文本范围 3 处、表格单元格 3 处正确黄色填充，未出现错误的前景色写法。
- 输出文件重新打开后已验证全部写入文本；`npm test` 通过 67 个测试，`npm run typecheck` 通过。
- 用户已人工打开并核对 `phase0-output-300.docx`，验收通过。
- Phase 1 尚未开始，后续需在本阶段验收通过的基础上再启动。

手工核对命令：

~~~powershell
npm run spike:superdoc:write -- input.docx output.docx 旧文本 新文本 单元格文本
npm run fixture:superdoc:phase0 -- phase0-input.docx
npm run spike:superdoc:scenarios -- phase0-input.docx phase0-output.docx
~~~

### Phase 1：FillPlan 契约和校验器

- 增加 FillPlan Zod schema。
- 增加四类操作 schema。
- 实现通用校验、目标校验和冲突检测。
- 完成单元测试。

验收：非法计划全部被拒绝，合法计划能被归一化。

### Phase 2：路由和三个 Agent

- 创建三个 Agent。
- 完成分类路由。
- 完成 SUPPLEMENTARY_BID_MATERIALS 二次路由。
- 为每个 Agent 写系统提示词和 structured output schema。
- 接入温度和模型配置。

验收：fake Agent 能根据 Group category 生成合法 FillPlan。

### Phase 3：只读预览模式

- 生成 routes.json、fill-plans.json、validation.json。
- 聊天中展示待填项、风险和校验结果。
- 不修改 DOCX。

验收：用户可以审阅所有计划，且原文件 hash 不变。

### Phase 4：DOCX 执行器

- 实现文本和表格操作。
- 输出独立 DOCX。
- 重新解析输出并验证。
- 保存 audit.json。

验收：测试文档修改结果稳定、可重复、可追溯。

### Phase 5：确认和自动执行策略

- 增加 preview、confirm、auto 模式。
- 高风险操作强制确认。
- 增加失败恢复和结果下载/查询接口。

验收：确认前不写文件，拒绝计划不会产生有效输出文件。

## 16. 风险与决策点

1. SuperDoc 写入 API 风险：必须先完成 Phase 0，否则不能承诺完整自动填充。
2. 表格结构信息不足：当前 blocks.list 是扁平 Block，可能无法可靠提供行列关系，需要补充表格上下文读取。
3. 固定文书安全风险：法律声明和固定备注必须默认保护。
4. 性能风险：每个 Group 调用 Agent 会增加耗时和 token，需要设置并发上限和 Group 文本上限。
5. 知识库证据风险：RAG 无结果时不能自动生成满足性承诺。
6. 同一文档并发写入风险：所有实际 DOCX 修改必须串行。
7. 分类边界风险：SUPPLEMENTARY_BID_MATERIALS 和 OTHER 不应强行自动处理。

## 17. 第一阶段建议范围

建议第一期只实现：

- slotReplaceAgent 的精确占位符替换。
- structuredTableAgent 的简单单元格写入和基础金额校验。
- narrativeResponseAgent 的预览计划，不立即写入复杂正文。
- 全部计划先经过人工确认。

暂不自动处理：

- 复杂表格增行、删行、合并单元格。
- 自动更新文档目录。
- 法律声明正文改写。
- 无证据的技术参数承诺。
- OTHER 和无法判定的 SUPPLEMENTARY_BID_MATERIALS。
