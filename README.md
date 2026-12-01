# SuperDoc 标书工作流

聊天里的「上传招标书」走招标书七步：解析、提取条款、偏离表、目录、章节正文、证照、导出。前端是 Vite，后端是 Express。对象和数据库不在本仓库里，按下面准备好再启动。

本地启动：

```bash
npm install
copy .env.example .env
npm run dev:server
npm run dev
```

两个进程要同时开。页面是 http://localhost:5174/ ，后端是 http://localhost:8200/ 。改 `.env` 后要重启后端，`tsx watch` 不会重新加载环境变量。

## 需要安装的外部软件

除 RAGFlow 以外，这台跑后端的机器还要有：

| 软件 | 用途 | 不安装时 |
| --- | --- | --- |
| Node.js 20 或更新 | 跑前端和后端。`npm install` 后用上面的两条命令启动 | 项目不能启动 |
| PostgreSQL | 存项目、章节和正文草稿 | 上传失败 |
| 不另装 MinIO | 对象存储用 RAGFlow 自带的那一个，存招标原件、解析稿、证照和导出的 docx | RAGFlow 的 MinIO 没启动时上传失败 |
| Docker，以及 Docling Serve | 把招标原件转成 Markdown。用仓库里的 `docling-serve.yml` | 步骤一失败 |
| DeepSeek，或本机 vLLM | 步骤二到步骤五的模型。`.env` 里 `GROUP_PROVIDER` 选 `deepseek` 或 `vllm` | 对应步骤改用标题规则继续，或整步失败 |
| LibreOffice | 步骤七用 `soffice` 把 docx 转成 PDF，再回填页码。必须和后端在同一台机器，不在浏览者电脑上 | 应答书仍能导出，页码保持 `{{PAGE_REF:...}}`，该份标成警告 |

LibreOffice 装好后，命令行要能执行 `soffice`。不在 PATH 里时，在 `.env` 增加 `SOFFICE_BIN`，填 `soffice` 的绝对路径。

RAGFlow 负责两件事：步骤二的条款检索、步骤五和步骤六的企业证照图片，以及本项目使用的 MinIO。不要再安装一套 MinIO。`RAGFLOW_BASE_URL` 或 `RAGFLOW_API_KEY` 留空时，检索和证照跳过，其余步骤仍可跑；对象存储仍然走 RAGFlow 里的 MinIO。

## 除 RAGFlow 外要启动的服务

1. PostgreSQL。库名用 `.env` 的 `DB_NAME`，不必新建一个库；本项目只在这个库里建模式 `bid`。
2. RAGFlow 自带的 MinIO。不要单独再装。连它的 API，默认是 `http://localhost:9000`。`9001` 是控制台网页，不能填进 `STORAGE_ENDPOINT`。
3. Docling Serve，监听 `http://localhost:5001`。在项目目录执行：

```bash
docker compose -f docling-serve.yml up -d
```

`docling-serve.yml` 把容器数据卷挂到 `F:/docker_data/Docling`。换机器时改成这台机器上的目录。

4. 模型服务。用 DeepSeek 时只填密钥和 `DEEPSEEK_BASE_URL`。用 vLLM 时，`VLLM_BASE_URL` 必须带 `/v1`。
5. 本项目的两个进程：`npm run dev:server` 和 `npm run dev`。

## MinIO

对象存储就是 RAGFlow 已经带的 MinIO，不需要再安装一个。后端按 `.env` 的 `STORAGE_ENDPOINT` 连接这套 MinIO 的 S3 API：API 一般是 `9000`，控制台是 `9001`。`STORAGE_ACCESS_KEY` 和 `STORAGE_SECRET_KEY` 填 RAGFlow 这套 MinIO 的账号，不要另建一套存储。

要准备的只有一个桶，名字与 `STORAGE_BUCKET` 一致，示例是 `bid-system-storage`。第一次上传时，后端发现桶不存在会自己创建。账号需要列出桶、创建桶、上传、读取和删除对象。

不要在桶里手工建目录，也不要往里面预放文件。程序按项目写入这些路径：

```text
tenders/{项目编号}/original/{原文件名}
tenders/{项目编号}/parsed/docling.md
tenders/{项目编号}/parsed/step2_spec.json
tenders/{项目编号}/parsed/step3_deviation_draft.json
tenders/{项目编号}/parsed/step4_outline_draft.json
tenders/{项目编号}/drafts/step5_sections_draft.json
tenders/{项目编号}/attachments/{证照编号}.png
tenders/{项目编号}/deliverables/{应答书编号}/v{版本}/final.docx
tenders/{项目编号}/exports/{批次}/manifest.json
tenders/{项目编号}/exports/{批次}/bundle_all.zip
```

证照图片也可能是 `.jpg`。删除项目时只删除 `tenders/{项目编号}/` 下的对象。

`.env` 中与存储相关的项：

```dotenv
STORAGE_ENDPOINT=http://localhost:9000
STORAGE_ACCESS_KEY=
STORAGE_SECRET_KEY=
STORAGE_BUCKET=bid-system-storage
STORAGE_REGION=us-east-1
STORAGE_FORCE_PATH_STYLE=true
```

`STORAGE_FORCE_PATH_STYLE` 对 MinIO 保持 `true`。

## 数据库

在 `DB_NAME` 指向的 PostgreSQL 里使用模式 `bid`（由 `DB_SCHEMA` 决定）。三张表：

| 表 | 何时出现 | 存什么 |
| --- | --- | --- |
| `bid.projects` | 第一次上传招标书 | 项目状态、原件与解析稿的对象路径、条款、偏离、目录、证照清单、导出结果。正文不在这张表里 |
| `bid.project_sections` | 第一次执行步骤五 | 一章一行。状态为 `pending`、`generating`、`drafted`、`failed` |
| `bid.section_drafts` | 第一次执行步骤五 | 章节正文版本。`markdown` 保留 `{{PAGE_REF:章节编号}}`。算出的页码只写进导出的 docx |

不需要另建 `doc_comments`、`revision_records`、`deviation_items` 等表，当前步骤不写它们。

第一次上传会执行 `bid.projects` 的建表语句。第一次生成章节正文会执行另外两张表。下面的 DDL 与程序内建表一致，也可以提前执行。

```sql
CREATE SCHEMA IF NOT EXISTS bid;

CREATE TABLE IF NOT EXISTS bid.projects (
  id VARCHAR(64) PRIMARY KEY,
  project_name VARCHAR(255),
  tender_no VARCHAR(120),
  deadline TIMESTAMPTZ,
  original_filename VARCHAR(255),
  original_object_key TEXT NOT NULL,
  parsed_object_key TEXT,
  source_file_sha256 VARCHAR(64),
  file_size BIGINT,
  parse_status VARCHAR(32) NOT NULL,
  error_code VARCHAR(64),
  error_message TEXT,
  tender_spec_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  workflow_run_id VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE bid.projects ADD COLUMN IF NOT EXISTS error_code VARCHAR(64);
ALTER TABLE bid.projects ADD COLUMN IF NOT EXISTS run_progress_json JSONB;

COMMENT ON COLUMN bid.projects.parse_status IS 'uploading：上传中；parsing：正在解析招标书；parsed：Step 1 解析完成；parse_failed：Step 1 解析失败；extracting_requirements：正在提取废标规则、评分矩阵、格式规范与需求清单；requirements_extracted：Step 2 规格已合并写入 tender_spec_json，可进入下一步；extract_failed：Step 2 提取失败；generating_deviation：正在生成偏离对照草案；awaiting_deviation_review：偏离草案已挂起，等待人工确认；deviation_confirmed：偏离表已确认，可进入下一步；deviation_failed：偏离草案生成失败；aborted_by_user：人工审阅后终止当前投标流程；planning_bid_structure：正在规划投标文件目录；awaiting_outline_review：目录草案已挂起，等待逐条确认结构、缺口或证照；outline_confirmed：目录已锁定，可进入下一步；outline_failed：目录规划失败；generating_sections：正在生成分章节正文；sections_drafted：章节正文草稿已生成，可进入证照组装；sections_failed：章节正文生成失败；assembling_attachments：正在拉取证照图片并核验；attachments_ready：证照已归档到对象存储，组装结果在 attachmentAssembly；attachments_failed：证照组装失败；exporting_bid：正在整合应答书、回填页码并做合规检查；completed：应答书已导出，检查结果在 deliverables.checkReport，有警告也不改项目状态；export_failed：应答书导出失败';

COMMENT ON COLUMN bid.projects.tender_spec_json IS '招标规格与后续步骤结果。含项目元信息、条款、评分、偏离表 deviationMatrix，目录 structureMode、bidOutline、attachmentRefs、outlineNeedsLock、continueAfterOutline，步骤五 sectionsSummary，以及步骤六 attachmentAssembly。sectionsSummary 记录章节正文章数、失败数和引用的证照编号，不保存正文。attachmentAssembly.items 记录 refId、证照类型、目标章节、image_id、status（ready/missing/needs_check/failed）、objectKey 和像素尺寸；不保存图片字节。步骤七写入 activeDeliverableId、exportBatch 和 deliverables。deliverables 按应答书记录分册、允许的章节、docVersion、tabStatus、docx 路径、sectionPages 和 checkReport；不保存正文，也不把算好的页码写回 section_drafts。';

CREATE TABLE IF NOT EXISTS bid.project_sections (
  id VARCHAR(160) PRIMARY KEY,
  project_id VARCHAR(64) NOT NULL,
  parent_id VARCHAR(160),
  node_id VARCHAR(120) NOT NULL,
  volume_name TEXT,
  section_number TEXT,
  title TEXT NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  is_leaf BOOLEAN NOT NULL DEFAULT false,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  current_draft_id VARCHAR(160),
  latest_version INT,
  word_count INT,
  error_message TEXT,
  workflow_run_id VARCHAR(128),
  required_tables JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bid.section_drafts (
  id VARCHAR(160) PRIMARY KEY,
  project_id VARCHAR(64) NOT NULL,
  section_id VARCHAR(160) NOT NULL,
  version INT NOT NULL,
  source_type VARCHAR(32) NOT NULL,
  markdown TEXT NOT NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  workflow_run_id VARCHAR(128),
  word_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE bid.project_sections IS '步骤五章节主记录。id 为项目编号加章节节点。status 取 pending、generating、drafted、failed。';
COMMENT ON TABLE bid.section_drafts IS '步骤五章节正文版本。每次生成追加一行。markdown 保留 {{PAGE_REF:章节编号}} 模板。步骤七只在导出的 docx 里回填页码，不把算好的页码写回本表。';
COMMENT ON COLUMN bid.project_sections.required_tables IS '本章招标文件点名要填的表，只存表题、列名和行来源，不存填好的单元格。';
COMMENT ON COLUMN bid.section_drafts.markdown IS '章节正文模板。页码位置保持 {{PAGE_REF:章节编号}}，导出时另算，不在这里写成静态页码。';
COMMENT ON COLUMN bid.section_drafts.meta_json IS '正文元数据：覆盖的需求编号、评分编号、证照锚点、缺项提示和页码占位符。页码占位符只作记录，不是已经确定的页码。';
```

`deadline` 对中文日期经常是空的，日期原文在 `tender_spec_json` 里。

## 旧的文档解析

`POST /api/documents` 仍是原来的三步：SuperDoc 解析、分组、只给第一个分组生成填充数据，结果写在 `data/documents/`。聊天里的「上传招标书」不走这条路径。
