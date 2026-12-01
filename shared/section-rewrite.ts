/**
 * 文件：section-rewrite.ts
 * 职责：识别「重写某一章」或「重新生成整本正文」。
 * 普通聊天和步骤一到步骤七的固定说法不在这里处理。
 */

export type SectionRewriteIntent =
  | { type: 'none' }
  | { type: 'all' }
  | { type: 'query'; query: string }
  | { type: 'clarify'; message: string };

export function parseSectionRewrite(input: string): SectionRewriteIntent {
  const text = input
    .trim()
    .replace(/[\s　]+/g, '')
    .replace(/[。．.！!？?，,、；;：:]+$/g, '');
  if (text === '' || !/(?:重写|重新生成)/.test(text)) {
    return { type: 'none' };
  }
  if (/当前选中|这一节|当前这/.test(text)) {
    return { type: 'clarify', message: '请写出要重写的章节标题。例如：重写《系统总体架构设计》。' };
  }
  if (/(?:重新生成|重写)(?:整本|全部|所有|全篇)/.test(text) && /(?:正文|标书|章节)/.test(text)) {
    return { type: 'all' };
  }
  const part = /^(?:请|帮我)?(?:重写|重新生成)(.+)$/.exec(text);
  const query = part?.[1]?.trim() ?? '';
  if (!part || query === '' || !/(?:章|节|册|卷|《)/.test(text)) {
    return { type: 'none' };
  }
  return { type: 'query', query };
}
