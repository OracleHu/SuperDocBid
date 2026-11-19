# SuperDoc Vue 3 + CopilotKit MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `C:\Users\wuyc\Documents\SuperdocVue3` 构建一个可运行的 Vue 3 原型：`@superdoc/vue` 编辑 DOCX，右侧 CopilotKit Vue 聊天，通过 7 个前端工具调用 SuperDoc Document API，runtime 接 DeepSeek。

**Architecture:** Vite Vue SPA（:5174）+ 独立 Node CopilotKit runtime（:8200）。编辑器实例通过 `shallowRef` 暴露给 `useFrontendTool`；runtime 用 `BuiltInAgent` 走 DeepSeek 的 OpenAI 兼容端点。

**Tech Stack:** Vue 3.5、Vite 8、TypeScript 5.9、`@superdoc/vue` 2.x、`@copilotkit/vue` 1.85、`@copilotkit/runtime` 1.85、Zod 3、tsx、Node 24。

---

### Task 1: 项目骨架与依赖

**Files:**
- Create: `package.json`, `index.html`, `vite.config.ts`, `tsconfig.json`, `tsconfig.node.json`, `.env.example`, `.gitignore`, `src/vite-env.d.ts`

- [x] 写 `package.json`：scripts `dev`、`dev:server`、`test`、`build`、`preview`；依赖见设计文档第 3 节。
- [x] 写 `index.html`：`#app`、`window.process` shim（SuperDoc docx-engine 需要）。
- [x] 写 `vite.config.ts`：`@vitejs/plugin-vue`、`define['process.env']`、端口 5174。
- [x] 写 `tsconfig.json`（include `src`，`allowImportingTsExtensions`）与 `tsconfig.node.json`（include `server.ts`）。
- [x] `npm install`，确认 `@superdoc/vue` / `superdoc` peer 安装成功；否则用 `npm view` 对齐版本后更新 `package.json`。

### Task 2: 文档类型与工具（TDD）

**Files:**
- Create: `src/document/types.ts`, `src/document/documentTools.ts`, `src/document/documentTools.test.ts`

- [x] 写失败测试 `documentTools.test.ts`：用 fake `BrowserDocumentApi` 覆盖
  - 无文档时 `read_document` 抛「编辑器尚未就绪」；
  - `viewing` 模式 `replace_text` 抛只读错误；
  - `read_document` 按 `maxChars` 截断；
  - `search_text` 输出匹配数量；
  - `replace_text` 在 `suggesting` 模式传 `changeMode: 'tracked'`。
- [x] Run: `npm test`，Expected: FAIL（模块不存在）。
- [x] 写 `types.ts`：`EditorMode`、`DocumentAccess`、`DocumentToolContext`、`DocumentFrontendTool`。
- [x] 写 `documentTools.ts`：移植现有 React 项目 7 个工具，`zod` schema，处理器返回字符串。
- [x] Run: `npm test`，Expected: PASS。
- [x] `git add` + `git commit`（若目录已初始化 git）。目录未初始化 git，跳过。

### Task 3: CopilotKit runtime（DeepSeek）

**Files:**
- Create: `server.ts`, `.env.example`

- [x] `server.ts`：在创建 runtime 前映射 `DEEPSEEK_BASE_URL` 到 `OPENAI_BASE_URL`，`DEEPSEEK_API_KEY` 直接作为 `BuiltInAgent.apiKey` 传入。
- [x] `new BuiltInAgent({ model: process.env.COPILOT_MODEL ?? 'openai:deepseek-flash', prompt: DOCUMENT_AGENT_SYSTEM_PROMPT, maxSteps: 12 })`。
- [x] `createCopilotNodeListener({ runtime, basePath: '/api/copilotkit', cors: true })` 监听 8200。
- [x] Run: `npx tsc -p tsconfig.node.json`，Expected: exit 0。

### Task 4: Vue 编辑器与页面骨架

**Files:**
- Create: `src/main.ts`, `src/App.vue`, `src/components/EditorPane.vue`, `src/components/ChatPane.vue`, `src/components/DocumentToolsBridge.vue`, `src/lib/errors.ts`

- [x] `main.ts`：导入 SuperDoc / CopilotKit 样式和 `styles.css`，挂载 App。
- [x] `EditorPane.vue`：`SuperDocEditor` + 精简 `ui` 工具栏；`@ready` 抛出实例；`defineExpose({ getInstance })`。
- [x] `App.vue`：`CopilotKitProvider` 包住 header + workspace；文档状态、模式切换、打开/新建/导出、AI 助手开关、错误/提示 banner；`getDoc()` 读 `activeEditor.doc`。
- [x] `ChatPane.vue`：右侧面板内 `<CopilotChat :labels="...">`，填满高度。
- [x] `DocumentToolsBridge.vue`：`createDocumentTools` + 循环 `useFrontendTool`，无可见 UI。
- [x] `lib/errors.ts`：`toErrorMessage`。
- [x] 写 `styles.css`：复用现有 React 版布局/配色；`min-width: 0` 约束 SuperDoc；聊天面板 360–520px；<960px 上下堆叠。

### Task 5: README 与验证

**Files:**
- Create: `README.md`
- Update: `docs/superpowers/specs/2026-11-17-superdoc-vue3-copilotkit-design.md`（若实施有偏差）

- [x] README 写安装、`.env` 配置、两个启动命令、DeepSeek 模型说明、验证清单。
- [x] Run: `npm run test`，Expected: PASS。
- [x] Run: `npm run build`，Expected: `vue-tsc --noEmit` + `vite build` 退出码 0。
- [ ] Run: `npm run dev`，用浏览器检查：编辑器加载、右侧聊天、模式切换、打开/导出 DOCX。
- [ ] Run: `npm run dev:server` + 真实 DeepSeek Key，发送「总结这份文档」，确认工具调用。
- [x] 记录未能验证的项目（无 Key、浏览器人工检查）到 README「验证状态」。

## Self-Review

- 覆盖设计第 2 节全部 MVP 功能：打开/新建/导出、三种模式、右侧聊天、7 个工具、修订/只读规则。
- 不包含完整 Word 菜单/工具栏、会话持久化、Copilot Cloud，符合范围。
- 文件路径、脚本名、类型名前后一致。
- 每个任务都有可执行的验证命令。
