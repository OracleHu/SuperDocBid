# SuperDoc Vue 3 + CopilotKit Vue 原型设计

日期：2026-11-17
状态：已确认（方案 A）
目标目录：`C:\Users\wuyc\Documents\SuperdocVue3`

## 1. 背景与目标

在现有 React 项目（`C:\Users\wuyc\Documents\Superdoc`）之外，新建一个独立的 Vue 3 原型，验证以下技术栈：

- `@superdoc/vue`：SuperDoc 官方 Vue 3 编辑器封装。
- `@copilotkit/vue`：CopilotKit 官方 Vue 3 SDK。
- `@copilotkit/runtime`：本地 Node runtime，默认接 DeepSeek（OpenAI 兼容端点）。
- SuperDoc Document API：AI 通过前端工具直接读写当前 DOCX。

不改动现有 React 项目的源码、依赖或 `node_modules`。

## 2. 范围（MVP）

首版只验证核心链路，不做完整 Word 菜单/工具栏：

- 打开本地 `.docx`、新建空白文档、导出 DOCX。
- 编辑 / 修订 / 只读三种模式。
- 左侧 SuperDoc 编辑区，右侧 CopilotKit 聊天面板。
- 7 个文档工具：读取、搜索、替换、追加、删除、批注、编辑器状态。
- 修订模式下写入自动记录为 tracked change；只读模式拒绝写入。
- 不实现：完整 Word 菜单栏、全部内置工具栏按钮、页码/水印/目录/角标、图片上传、快捷键体系、会话持久化。

## 3. 技术栈与版本

| 类别 | 包 | 版本 |
| --- | --- | --- |
| 框架 | `vue` | `^3.5.44` |
| 构建 | `vite` | `^8.3.8` |
| Vue 插件 | `@vitejs/plugin-vue` | `^6.0.10` |
| 类型检查 | `vue-tsc` | `^3.3.4` |
| TypeScript | `typescript` | `^5.9.3` |
| 编辑器 | `@superdoc/vue` / `superdoc` | `^2.0.0`（安装后按 peer 锁定） |
| 聊天 | `@copilotkit/vue` | `^1.85.0` |
| Runtime | `@copilotkit/runtime` | `^1.85.0` |
| 工具参数 | `zod` | `^3.25.76` |
| Runtime 运行器 | `tsx` | `^4.23.13` |
| Node 类型 | `@types/node` | `^24.0.0` |

Node.js 20.19+（推荐 22+）。DeepSeek 通过 OpenAI 兼容端点接入，不引入 `@ai-sdk/*` 直接依赖，避免与 runtime 内部版本错配。

## 4. 架构（方案 A：双进程）

```
浏览器 (Vite, :5174)
┌───────────────────────────────────────────────┐
│ App.vue                                       │
│ ┌─────────────────────┐  ┌──────────────────┐ │
│ │ EditorPane          │  │ ChatPane         │ │
│ │ @superdoc/vue       │  │ CopilotChat      │ │
│ │ SuperDocEditor      │  │                  │ │
│ └─────────┬───────────┘  └────────┬─────────┘ │
│           │ getDoc()             │ AG-UI     │
│           ▼                      ▼           │
│ DocumentToolsBridge     CopilotKitProvider    │
└───────────────────────────────────────────────┘
                              │ HTTP :8200
                              ▼
                 server.ts (Node)
                 @copilotkit/runtime/v2
                 BuiltInAgent → DeepSeek
```

- 编辑器与聊天 UI 在同一 Vue 应用内。
- 文档工具是前端工具（`useFrontendTool`），在浏览器内执行，直接调用 `superdoc.activeEditor.doc`。
- 模型调用只在 Node runtime 侧发生，DeepSeek Key 不进入前端 bundle。

## 5. 目录结构

```
SuperdocVue3/
├─ package.json
├─ index.html
├─ vite.config.ts
├─ tsconfig.json
├─ tsconfig.node.json
├─ .env.example
├─ .gitignore
├─ server.ts
├─ README.md
├─ docs/superpowers/specs/2026-11-17-superdoc-vue3-copilotkit-design.md
└─ src/
   ├─ main.ts
   ├─ App.vue
   ├─ styles.css
   ├─ vite-env.d.ts
   ├─ components/
   │  ├─ EditorPane.vue
   │  ├─ ChatPane.vue
   │  └─ DocumentToolsBridge.vue
   └─ document/
      ├─ documentTools.ts
      └─ types.ts
```

## 6. SuperDoc Vue 集成

- `main.ts` 引入 `@superdoc/vue/style.css`、`@copilotkit/vue/styles.css` 和项目 `styles.css`。
- `EditorPane.vue`：

```vue
<SuperDocEditor
  ref="editorRef"
  class="editor-embed"
  :document="documentFile"
  :document-mode="documentMode"
  :user="EDITOR_USER"
  :ui="EDITOR_UI"
  contained
  @ready="onReady"
  @content-error="onContentError"
  @exception="onException"
/>
```

- 实例用 `shallowRef<SuperDocInstance | null>` 保存；官方明确禁止放入 `ref`/`reactive`。
- `onReady(event)` 优先使用 `event.superdoc`，否则 `editorRef.value?.getInstance()`。
- 打开文件：`documentFile = file`；新建：`null`；导出：
  `getInstance()?.export({ exportType: ['docx'], exportedName, triggerDownload: true })`。
- `document-mode` 使用 `v-model:document-mode`，取值为 `editing` / `suggesting` / `viewing`。
- `ui` 仅启用一个精简的 SuperDoc 内置工具栏（撤销/重做、文档模式、字体/字号、粗体/斜体/下划线、对齐、列表、查找、缩放），不复制现有 React 版的完整菜单。
- 错误事件通过顶部 banner 呈现。

## 7. CopilotKit Vue 集成

`App.vue` 根部：

```vue
<CopilotKitProvider runtime-url="http://localhost:8200/api/copilotkit">
  <header>…</header>
  <main class="workspace">
    <EditorPane … />
    <ChatPane />
    <DocumentToolsBridge :get-doc="getDoc" :get-mode="getMode" />
  </main>
</CopilotKitProvider>
```

- `ChatPane.vue` 内使用 `<CopilotChat />`；它填满父容器，父容器给定固定高度/弹性高度。
- 聊天标题、输入框占位符等通过 `labels` 配置为中文。
- 右侧面板宽度约 `clamp(360px, 34%, 520px)`；窗口 < 960px 时上下堆叠。
- 头部提供「AI 助手」按钮切换聊天面板显示/隐藏；隐藏时用 CSS 保持组件挂载，保留会话状态。
- `DocumentToolsBridge.vue` 不渲染 UI，只在 `setup` 中调用 `useFrontendTool` 注册工具。

## 8. 文档工具（`src/document/documentTools.ts`）

从现有 React 项目的 `src/pi/documentTools.ts` 移植，去掉 pi-agent-core 的 `AgentTool` / pi-ai `Type` 依赖，改为：

```ts
export interface DocumentToolContext {
  getDoc: () => BrowserDocumentApi | null;
  getMode: () => EditorMode;
}

export interface DocumentFrontendTool {
  name: string;
  description: string;
  parameters: z.ZodTypeAny;
  handler: (args: any) => Promise<unknown>;
}

export function createDocumentTools(context: DocumentToolContext): DocumentFrontendTool[];
```

工具清单与行为：

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `read_document` | `format?`, `maxChars?` | `doc.getMarkdown()` / `doc.getText()`，默认 20k 字符截断 |
| `search_text` | `query`, `all?`, `caseSensitive?`, `wholeWord?`, `regex?` | `doc.query.match()`，最多 20 条摘要 |
| `replace_text` | `find`, `replacement`, `all?`, `tracked?` | 先搜索再 `doc.replace()`；修订模式默认 tracked |
| `insert_text` | `text`, `format?`, `tracked?` | 文档末尾 `doc.insert()` |
| `delete_text` | `find`, `all?`, `tracked?` | 先搜索再 `doc.delete()` |
| `add_comment` | `find`, `comment` | 搜索后 `doc.comments.create()` |
| `get_editor_state` | 无 | `doc.info()` + 当前模式 |

规则：

- `requireDoc` / `requireEditableDoc` 与现有实现一致，只读模式抛出中文错误。
- 批量替换/删除最多 200 次，且批量替换时禁止 replacement 包含 find 的循环风险。
- 工具通过 `useFrontendTool({ name, description, parameters, handler })` 注册；handler 在浏览器内执行。

系统提示词从现有 `src/pi/prompts.ts` 移植，保留「先读取/搜索再修改」「修订模式」「只读解释」「中文回答」等规则。

## 9. Runtime 与 DeepSeek

`server.ts`：

```ts
import { createServer } from 'node:http';
import { BuiltInAgent, CopilotRuntime } from '@copilotkit/runtime/v2';
import { createCopilotNodeListener } from '@copilotkit/runtime/v2/node';

const runtime = new CopilotRuntime({
  agents: {
    default: new BuiltInAgent({
      model: process.env.COPILOT_MODEL ?? 'openai:deepseek-flash',
      prompt: DOCUMENT_AGENT_SYSTEM_PROMPT,
    }),
  },
});

const port = Number(process.env.COPILOT_PORT ?? 8200);
createServer(
  createCopilotNodeListener({ runtime, basePath: '/api/copilotkit', cors: true }),
).listen(port, () => {
  console.log(`CopilotKit runtime: http://localhost:${port}/api/copilotkit`);
});
```

`.env.example`：

```dotenv
# DeepSeek 使用 OpenAI 兼容端点
OPENAI_API_KEY=sk-your-deepseek-key
OPENAI_BASE_URL=https://api.deepseek.com
COPILOT_MODEL=openai:deepseek-flash
COPILOT_PORT=8200
```

说明：

- 2026-11 DeepSeek 官方模型为 `deepseek-flash` 与 `deepseek-v4-pro`；旧别名 `deepseek-chat` / `deepseek-reasoner` 已于 2026-07-24 退役。
- runtime 通过 `createCopilotNodeListener` 监听 8200，`cors: true` 允许 Vite 5174 跨域调用。
- API Key 只在 Node 进程，不放入 `VITE_*` 变量。

## 10. 样式与布局

- 复用现有 React 项目的视觉语言：浅灰工作区、白色页面、左侧编辑区 + 右侧聊天卡片。
- `App.vue` 头部：项目名、文档名、三种模式切换、新建/打开/导出、AI 助手显示开关。
- 编辑器容器约束 `min-width: 0; max-width: 100%`，避免 SuperDoc 工具栏撑宽布局（现有项目已验证的坑）。
- 聊天面板 `display: none` 用于隐藏，保持 ChatPanel 挂载。

## 11. 错误处理

- SuperDoc `content-error` / `exception` → 顶部错误条，可关闭。
- 文档未就绪时工具抛出「编辑器尚未就绪」；只读模式抛出只读提示。
- CopilotKit runtime 连接失败 / DeepSeek 401 / 429 → 聊天面板显示错误；`DocumentToolsBridge` 无法获取文档时工具返回明确错误。
- 导出失败 → 顶部错误条。

## 12. 验证

```bash
cd C:\Users\wuyc\Documents\SuperdocVue3
npm install
copy .env.example .env    # 填入 DeepSeek Key
npm run dev:server        # 终端 1，:8200
npm run dev               # 终端 2，:5174
npm run build             # vue-tsc --noEmit && vite build
```

手工检查：

1. 首页加载，左右布局正常，右侧聊天可用。
2. 新建空白文档，输入文字；打开 DOCX；导出 DOCX 可下载。
3. 模式切换生效；只读模式下工具拒绝写入。
4. 对 AI 说「总结这份文档」→ 触发 `read_document`，回复基于真实内容。
5. 修订模式下说「把 X 替换成 Y」→ 文档出现 tracked change。
6. 窗口 < 960px 时聊天面板堆叠到下方。

## 13. 不在本期范围

- 完整 Word 菜单栏/工具栏、页码、水印、目录、角标、图片上传、查找替换面板、快捷键。
- 会话持久化、多会话管理、Copilot Cloud、生产部署、Electron/Cherry Studio 集成。
- 自动化测试（首版以手工验证为主）。

## 14. 风险与待确认

- `@superdoc/vue` 与 `superdoc` 的 npm 版本线需在安装后确认 peer 一致；若不一致，按 `npm view @superdoc/vue version peerDependencies` 对齐。
- CopilotKit 1.85 的 Vue SDK 较新，`useFrontendTool` 类型与 `CopilotChat` 插槽 API 以安装版本为准。
- DeepSeek 模型名以账号可用列表为准；若 `deepseek-flash` 不可用，改 `.env` 中 `COPILOT_MODEL`。
- 本会话 Bash 被权限模式拦截，无法执行安装/构建/启动；代码完成后需在本地验证。

## 15. 参考

- CopilotKit Vue quickstart: https://docs.copilotkit.ai/vue
- useFrontendTool (Vue): https://docs.copilotkit.ai/reference/vue/hooks/useFrontendTool
- CopilotKit custom model / factory: https://docs.copilotkit.ai/backend/custom-agent
- SuperDoc @superdoc/vue README: https://github.com/superdoc/docx-editor/blob/d725b9b84a972f5c01d4dab6981fd4b1ad673cdc/packages/vue/README.md
- DeepSeek models: https://api-docs.deepseek.com/api/list-models.md
