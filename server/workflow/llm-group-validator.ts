/**
 * 文件：llm-group-validator.ts
 * 职责：校验 LLM 返回的 RawGroup，并将其映射为与真实 SuperDoc blocks 关联的 GroupPlan。
 * 数据流：step2-group-generation.ts 收到 LLM 的 RawGroup[]
 * → 本文件校验 ID/ordinal/覆盖范围并关联真实 blocks → GroupPlan[] → groups.json。
 * 文件边界：本文件不调用 Agent、不读写文件、不发送进度，只做确定性的校验和映射。
 */
import type { SuperdocBlock } from '../superdoc';
import type { RawGroup } from './schemas';

/** 校验并排序后的一个分组。 */
export interface GroupPlan {
  groupId: string;
  title: string;
  category: RawGroup['category'];
  startOrdinal: number;
  endOrdinal: number;
  reason: string;
  blocks: SuperdocBlock[];
}

/** 读取分析快照中的唯一正文文本；不修改原始对象。 */
function blockText(block: SuperdocBlock): string {
  return block.text ?? '';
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
 * 数据流：LLM RawGroup[] + 原始 SuperdocBlock[] → 校验并映射为 GroupPlan[]。
 *
 * 分组是硬步骤：未知 ID、重复 ID、空分组、遗漏块、ordinal 不连续、
 * 边界不匹配都会直接抛错；这里不补齐、不丢弃、不去重、不修正模型输出。
 */
export function validateAndMapLlmGroups(
  blocks: SuperdocBlock[],
  rawGroups: RawGroup[],
): GroupPlan[] {
  if (rawGroups.length === 0) {
    throw new Error('LLM 未返回任何分组结果。');
  }

  const orderedBlocks = [...blocks].sort((a, b) => a.ordinal - b.ordinal);
  const known = new Map<string, SuperdocBlock>();
  const byOrdinal = new Map<number, SuperdocBlock>();
  for (const block of orderedBlocks) {
    if (known.has(block.nodeId)) {
      throw new Error(`输入包含重复的 block ID：${block.nodeId}`);
    }
    if (byOrdinal.has(block.ordinal)) {
      throw new Error(`输入包含重复的 ordinal：${block.ordinal}`);
    }
    known.set(block.nodeId, block);
    byOrdinal.set(block.ordinal, block);
  }

  for (let index = 1; index < orderedBlocks.length; index += 1) {
    const previous = orderedBlocks[index - 1];
    const current = orderedBlocks[index];
    if (current.ordinal !== previous.ordinal + 1) {
      throw new Error(
        `输入 Block 的 ordinal 不连续：${previous.ordinal} 后为 ${current.ordinal}`,
      );
    }
  }

  const seenGroupIds = new Set<string>();
  const seen = new Set<string>();
  const collected: Array<{
    raw: RawGroup;
    blocks: SuperdocBlock[];
  }> = [];

  for (const [index, raw] of rawGroups.entries()) {
    if (seenGroupIds.has(raw.group_id)) {
      throw new Error(`LLM 返回了重复的 group_id：${raw.group_id}`);
    }
    seenGroupIds.add(raw.group_id);

    if (raw.start_ordinal > raw.end_ordinal) {
      throw new Error(`LLM 分组 ordinal 边界无效：${raw.group_id}`);
    }
    const groupBlocks: SuperdocBlock[] = [];

    for (const blockId of raw.node_ids) {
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
        `LLM 返回了空分组：${raw.group_name.trim() || `第 ${index + 1} 组`}`,
      );
    }

    const expectedCount = raw.end_ordinal - raw.start_ordinal + 1;
    if (groupBlocks.length !== expectedCount) {
      throw new Error(
        `LLM 分组区间与 node_ids 数量不一致：${raw.group_id}`,
      );
    }

    for (const [offset, block] of groupBlocks.entries()) {
      const expectedOrdinal = raw.start_ordinal + offset;
      if (
        block.ordinal !== expectedOrdinal ||
        byOrdinal.get(expectedOrdinal)?.nodeId !== block.nodeId
      ) {
        throw new Error(
          `LLM 分组不是连续切片：${raw.group_id}（期望 ordinal ${expectedOrdinal}）`,
        );
      }
    }

    collected.push({
      raw,
      blocks: groupBlocks,
    });
  }

  collected.sort((a, b) => a.raw.start_ordinal - b.raw.start_ordinal);

  let nextOrdinal = orderedBlocks[0]?.ordinal;
  for (const group of collected) {
    if (group.raw.start_ordinal !== nextOrdinal) {
      throw new Error(
        `LLM 分组未形成完整连续区间：期望 ordinal ${nextOrdinal}，实际为 ${group.raw.start_ordinal}`,
      );
    }
    nextOrdinal = group.raw.end_ordinal + 1;
  }

  const uncovered = orderedBlocks.filter((block) => !seen.has(block.nodeId));
  if (
    uncovered.length > 0 ||
    nextOrdinal !== (orderedBlocks.at(-1)?.ordinal ?? -1) + 1
  ) {
    const preview = uncovered
      .slice(0, 5)
      .map((block) => block.nodeId)
      .join(', ');
    const suffix = uncovered.length > 5 ? ' 等' : '';
    throw new Error(
      `LLM 分组未覆盖全部块：${uncovered.length} 个块未分组（${preview}${suffix}）`,
    );
  }

  return collected.map((group, index) => ({
    groupId: group.raw.group_id,
    title:
      group.raw.group_name.trim() ||
      titleForBlocks(group.blocks, index),
    category: group.raw.category,
    startOrdinal: group.raw.start_ordinal,
    endOrdinal: group.raw.end_ordinal,
    reason: group.raw.reason.trim(),
    blocks: group.blocks,
  }));
}
