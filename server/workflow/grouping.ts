/**
 * 文件：grouping.ts
 * 职责：校验 LLM 分组结果，输出按文档顺序排列的章节分组。
 * 数据流：RawGroup[] + SuperdocBlock[] → GroupPlan[]。
 */
import type { SuperdocBlock } from '../superdoc';
import type { RawGroup } from './schemas';

/** 校验并排序后的一个分组。 */
export interface GroupPlan {
  title: string;
  blocks: SuperdocBlock[];
}

/** 读取 block 的展示文本；不修改原始对象。 */
function blockText(block: SuperdocBlock): string {
  return block.text ?? block.textPreview ?? '';
}

function isHeading(block: SuperdocBlock): boolean {
  return block.nodeType === 'heading';
}

function titleForBlocks(
  blocks: SuperdocBlock[],
  fallbackIndex: number,
): string {
  const heading = blocks.find(
    (block) => isHeading(block) && blockText(block).trim() !== '',
  );
  if (heading) {
    return blockText(heading).trim().slice(0, 60);
  }

  const firstText = blocks.find((block) => blockText(block).trim() !== '');
  return firstText
    ? blockText(firstText).trim().slice(0, 30)
    : `分组 ${fallbackIndex + 1}`;
}

/**
 * 数据流：LLM 原始分组 + 原始块 → 严格校验后的 GroupPlan[]。
 *
 * 分组是硬步骤：未知 ID、重复 ID、空分组、遗漏块都会直接抛错，
 * 由上层终止 workflow 并把错误发送到聊天；这里不补齐、不丢弃、不去重。
 */
export function normalizeGroups(
  blocks: SuperdocBlock[],
  rawGroups: RawGroup[],
): GroupPlan[] {
  if (rawGroups.length === 0) {
    throw new Error('LLM 未返回任何分组结果。');
  }

  const known = new Map(blocks.map((block) => [block.nodeId, block]));
  const seen = new Set<string>();
  const collected: Array<{
    title: string;
    blocks: SuperdocBlock[];
    firstOrdinal: number;
  }> = [];

  for (const [index, raw] of rawGroups.entries()) {
    const groupBlocks: SuperdocBlock[] = [];

    for (const blockId of raw.blockIds ?? []) {
      const block = known.get(blockId);
      if (!block) {
        throw new Error(`LLM 返回了不存在的 block ID：${blockId}`);
      }
      if (seen.has(blockId)) {
        throw new Error(`LLM 重复引用了 block ID：${blockId}`);
      }
      seen.add(blockId);
      groupBlocks.push(block);
    }

    if (groupBlocks.length === 0) {
      throw new Error(
        `LLM 返回了空分组：${raw.title?.trim() || `第 ${index + 1} 组`}`,
      );
    }

    groupBlocks.sort((a, b) => a.ordinal - b.ordinal);
    collected.push({
      title: raw.title?.trim() || titleForBlocks(groupBlocks, collected.length),
      blocks: groupBlocks,
      firstOrdinal: groupBlocks[0].ordinal,
    });
  }

  const uncovered = blocks.filter((block) => !seen.has(block.nodeId));
  if (uncovered.length > 0) {
    const preview = uncovered
      .slice(0, 5)
      .map((block) => block.nodeId)
      .join(', ');
    const suffix = uncovered.length > 5 ? ' 等' : '';
    throw new Error(
      `LLM 分组未覆盖全部块：${uncovered.length} 个块未分组（${preview}${suffix}）`,
    );
  }

  collected.sort((a, b) => a.firstOrdinal - b.firstOrdinal);

  return collected.map((group) => ({
    title: group.title,
    blocks: group.blocks,
  }));
}
