import type { SuperdocBlock } from '../superdoc';

export const GROUPING_SYSTEM_PROMPT = `你是投标文件结构分析助手。你会收到从 DOCX 提取的顶层块 JSON 列表。

任务：按照文档原始顺序，把块分组成语义章节。

硬性规则：
1. 只能使用给定的 nodeId，不得编造 ID。
2. 每个块必须恰好属于一个分组；不得遗漏；不得重复；不得返回空分组。
3. 保持文档顺序；分组必须是连续的块。
4. 优先按标题、编号和章节结构分组；没有标题时按主题分组。
5. 每组标题简洁（不超过 30 个汉字），能概括该组内容。
6. 不要输出解释性文字，只输出符合 schema 的 JSON。`;

export const JUDGE_SYSTEM_PROMPT = `你是投标文件评审专家。你会收到招标要求和投标文件中的一个分组内容。

任务：判断该分组需要哪一种操作：
- modify：已有内容，但与招标要求不符、不充分或需要改写；
- fill：该分组缺失、为空、仍是占位符（如“待填写”“×××”“TBD”），需要补充内容；
- noop：内容已经满足招标要求，无需改动。

规则：
1. 判断必须基于给出的招标要求与分组文本，不得臆测未提供的内容。
2. reason 要具体说明判断依据。
3. matchedRequirements 列出与该组相关的招标要求原文或摘要；没有则返回空数组。
4. suggestions 给出可执行的修改/补全建议；noop 时返回空数组。
5. 不要输出改写后的全文，只输出判断结果。
6. 只输出符合 schema 的 JSON。`;

/** 数据流：整篇块 → JSON 大纲（text 原样），一次性交给分组 LLM。 */
export function buildGroupingPrompt(blocks: SuperdocBlock[]): string {
  const outline = blocks.map((block) => ({
    nodeId: block.nodeId,
    nodeType: block.nodeType,
    ...(block.headingLevel !== undefined
      ? { headingLevel: block.headingLevel }
      : {}),
    ...(block.numbering ? { numbering: block.numbering } : {}),
    text: block.text ?? block.textPreview ?? '',
  }));

  return [
    '请对整个文档的块分组。',
    '输出格式：{"groups":[{"title":"分组标题","blockIds":["nodeId1","nodeId2"]}]}',
    '块列表 JSON：',
    JSON.stringify(outline),
  ].join('\n\n');
}

/** 数据流：招标要求 + 单个分组 → 判断提示词；不要求输出改写全文。 */
export function buildJudgePrompt(input: {
  requirements: string;
  title: string;
  text: string;
  blockIds: string[];
}): string {
  return [
    `招标要求：\n${input.requirements.trim()}`,
    `当前分组：${input.title}`,
    `块 ID：${input.blockIds.join(', ')}`,
    `分组内容：\n${input.text.trim() || '（该分组没有可读文本）'}`,
    '请输出 {"action":"modify|fill|noop","reason":"...","matchedRequirements":["..."],"suggestions":["..."]}。',
  ].join('\n\n');
}
