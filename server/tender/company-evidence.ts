/**
 * 文件：company-evidence.ts
 * 职责：判断知识库片段能不能当作某一条招标要求的企业证据。
 * 模板、测试稿，以及对不上这条要求的封面和开头，不进入企业侧。
 */

const GENERIC = [
  '投标文件',
  '招标文件',
  '投标人',
  '招标人',
  '供应商',
  '投标',
  '招标',
  '采购',
  '项目',
  '文件',
  '条款',
  '要求',
  '响应',
  '处理',
  '应当',
  '必须',
  '不得',
  '可以',
  '需要',
  '按照',
  '进行',
  '提供',
  '符合',
  '满足',
  '支持',
  '具备',
  '单位',
  '公司',
  '全部',
  '所有',
  '视为',
  '未经',
  '未能',
  '其中',
  '对于',
  '关于',
  '根据',
  '其他',
  '相关',
  '以及',
  '或者',
  '如果',
  '一个',
];

/** 从条款里留下能用来对证据的词，去掉投标套话。 */
export function specificTerms(requirement: string): string[] {
  let rest = requirement.replace(/\s+/g, '');
  const words = [...GENERIC].sort((left, right) => right.length - left.length);
  for (const word of words) {
    rest = rest.split(word).join('\n');
  }
  rest = rest.replace(/[的和及与或且并]/g, '\n');
  const terms = new Set<string>();
  for (const piece of rest.split(/[^\u4e00-\u9fff★▲]+/)) {
    if (piece.length < 2 || GENERIC.includes(piece)) {
      continue;
    }
    if (piece.length < 4) {
      continue;
    }
    terms.add(piece);
    for (let index = 0; index <= piece.length - 4; index += 1) {
      const term = piece.slice(index, index + 4);
      if (!GENERIC.includes(term)) {
        terms.add(term);
      }
    }
  }
  return [...terms];
}

/** 填空模板、测试稿、示例稿不能当企业证明。 */
export function isBoilerplateKnowledge(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  const placeholders = compact.match(/【[^】]{1,24}】/g) ?? [];
  if (placeholders.length >= 2) {
    return true;
  }
  if (/可复制模板|占位符须|实际情况修改/.test(compact)) {
    return true;
  }
  if (/测试用|模拟文件|测试样例|示例市/.test(compact)) {
    return true;
  }
  return /v\d+(?:\.\d+)?-test|\bdemo\b|\btest\b/i.test(compact);
}

/**
 * 取出能对上这条要求的一句。对不上、或整段是模板和测试稿时返回空字符串。
 */
export function focusKnowledgeQuote(requirement: string, content: string): string {
  const text = content.replace(/\s+/g, ' ').trim();
  if (text === '' || isBoilerplateKnowledge(text)) {
    return '';
  }
  const terms = specificTerms(requirement);
  if (terms.length === 0) {
    return '';
  }
  const sentences = sentencesOf(text);
  const picked = sentences.find((sentence) => terms.some((term) => sentence.includes(term)));
  if (!picked) {
    return '';
  }
  const term = terms.find((item) => picked.includes(item)) ?? '';
  return clipAround(picked, term, 80);
}

function sentencesOf(text: string): string[] {
  const sentences = text.split(/(?<=[。；！？])/).map((sentence) => sentence.trim()).filter((sentence) => sentence !== '');
  return sentences.length > 0 ? sentences : [text];
}

function clipAround(text: string, term: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) {
    return clean;
  }
  const at = term === '' ? 0 : clean.indexOf(term);
  const start = at <= 0 ? 0 : Math.max(0, at - Math.floor((limit - term.length) / 2));
  const end = Math.min(clean.length, start + limit);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

/** 检索结果只保留对得上问题的一句。对不上就不进入上下文。 */
export function knowledgeQuote(question: string, content: string): string {
  return focusKnowledgeQuote(question, content);
}
