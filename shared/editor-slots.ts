/**
 * 文件：editor-slots.ts
 * 职责：根据光标所在段落，找到母版里的 BM_SEC_ 书签槽。
 */

export interface SlotBookmark {
  name: string;
  from: { blockId: string; offset: number };
  to: { blockId: string; offset: number };
}

export function bookmarkAtCaret(
  bookmarks: SlotBookmark[],
  blockId: string,
  offset: number,
): SlotBookmark | null {
  const sameBlock = bookmarks.filter((item) => item.name.startsWith('BM_SEC_') && item.from.blockId === blockId);
  const containing = sameBlock.filter((item) => offset >= item.from.offset && offset <= item.to.offset);
  if (containing.length > 0) {
    return [...containing].sort((left, right) => (left.to.offset - left.from.offset) - (right.to.offset - right.from.offset))[0] ?? null;
  }
  const collapsed = sameBlock.filter((item) => item.from.offset === item.to.offset && item.from.offset <= offset);
  return collapsed.sort((left, right) => right.from.offset - left.from.offset)[0] ?? null;
}

export function caretFromSelection(selection: unknown): { blockId: string; offset: number } | null {
  if (!selection || typeof selection !== 'object') {
    return null;
  }
  const record = selection as Record<string, unknown>;
  const selectionTarget = record.selectionTarget;
  if (selectionTarget && typeof selectionTarget === 'object') {
    const start = (selectionTarget as { start?: unknown }).start;
    if (start && typeof start === 'object' && (start as { kind?: string }).kind === 'text') {
      const point = start as { blockId?: unknown; offset?: unknown };
      if (typeof point.blockId === 'string' && typeof point.offset === 'number') {
        return { blockId: point.blockId, offset: point.offset };
      }
    }
  }
  const target = record.target;
  if (target && typeof target === 'object') {
    const segments = (target as { segments?: unknown }).segments;
    const first = Array.isArray(segments) ? segments[0] : null;
    if (first && typeof first === 'object') {
      const blockId = (first as { blockId?: unknown }).blockId;
      const range = (first as { range?: { start?: unknown } }).range;
      if (typeof blockId === 'string' && typeof range?.start === 'number') {
        return { blockId, offset: range.start };
      }
    }
  }
  return null;
}

export function bookmarksFromList(result: unknown): SlotBookmark[] {
  const items = Array.isArray(result)
    ? result
    : result && typeof result === 'object' && Array.isArray((result as { items?: unknown }).items)
      ? (result as { items: unknown[] }).items
      : [];
  const bookmarks: SlotBookmark[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const name = (item as { name?: unknown }).name;
    const range = (item as { range?: { from?: { blockId?: unknown; offset?: unknown }; to?: { blockId?: unknown; offset?: unknown } } }).range;
    if (typeof name !== 'string' || !range?.from || !range.to) {
      continue;
    }
    if (typeof range.from.blockId !== 'string' || typeof range.from.offset !== 'number') {
      continue;
    }
    if (typeof range.to.blockId !== 'string' || typeof range.to.offset !== 'number') {
      continue;
    }
    bookmarks.push({
      name,
      from: { blockId: range.from.blockId, offset: range.from.offset },
      to: { blockId: range.to.blockId, offset: range.to.offset },
    });
  }
  return bookmarks;
}

export function textOfNode(node: unknown): string {
  if (!node || typeof node !== 'object') {
    return '';
  }
  const record = node as Record<string, unknown>;
  for (const key of ['inlines', 'content', 'children']) {
    if (Array.isArray(record[key])) {
      return (record[key] as unknown[]).map((item) => textOfNode(item)).join('');
    }
  }
  if (typeof record.text === 'string') {
    return record.text;
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = textOfNode(value);
      if (nested !== '') {
        return nested;
      }
    }
  }
  return '';
}
