/**
 * 文件：superdoc-editor.ts
 * 职责：封装 SuperDoc v2 编辑器的实时导出、选区读取、光标插入和全文定位，
 * 不依赖 BM_SEC_* 书签，支持任意用户上传的 .docx 模板。
 */
import type { SuperDocInstance } from '@superdoc/vue';

interface ActiveEditorLike {
  doc?: {
    selection?: {
      current: (input?: { includeText?: boolean }) => Promise<unknown> | unknown;
    };
    insert?: (input: unknown, options?: unknown) => Promise<unknown> | unknown;
    replace?: (input: unknown, options?: unknown) => Promise<unknown> | unknown;
    create?: {
      image?: (input: unknown, options?: unknown) => Promise<unknown> | unknown;
    };
    query?: {
      match?: (input: unknown) => Promise<unknown> | unknown;
    };
    blocks?: {
      findText?: (input: { text: string; limit?: number }) => Promise<unknown> | unknown;
    };
  } | null;
  authoring?: {
    pastePlainText?: (input: { text: string; target?: unknown; mode?: 'direct' | 'tracked' }) => Promise<unknown> | unknown;
    replaceSelection?: (input: { target?: unknown; replacement?: string; mode?: 'direct' | 'tracked' }) => Promise<unknown> | unknown;
    replaceTextByText?: (input: { findText: string; replacement: string; mode?: 'direct' | 'tracked' }) => Promise<unknown> | unknown;
    setSelectionByText?: (input: { text: string; focus?: boolean }) => Promise<unknown> | unknown;
    focusEditable?: () => void;
  } | null;
}

export interface CapturedSelection {
  text: string;
  selectionTarget: unknown;
  empty: boolean;
}

interface SuperDocLike {
  activeEditor?: ActiveEditorLike | null;
  export?: (params?: Record<string, unknown>) => Promise<Blob>;
  exportEditorsToDOCX?: (options?: Record<string, unknown>) => Promise<Blob[]>;
  ui?: {
    search?: {
      open?: () => unknown;
      find?: (query: string, options?: Record<string, unknown>) => { total?: number; activeIndex?: number } | undefined;
      next?: () => unknown;
      observe?: (listener: (snapshot: { query?: string; total?: number; activeIndex?: number }) => void) => () => void;
    };
    viewport?: {
      scrollIntoView?: (input: {
        target: unknown;
        block?: 'start' | 'center' | 'end' | 'nearest';
        behavior?: 'auto' | 'instant' | 'smooth';
      }) => Promise<{ success?: boolean }>;
    };
    selection?: {
      apply?: (target: unknown) => unknown;
      applyAndWait?: (target: unknown) => Promise<unknown>;
    };
    commands?: {
      executeAsync?: (id: string, payload?: unknown) => Promise<unknown>;
      execute?: (id: string, payload?: unknown) => unknown;
    };
  };
}

/** 从左侧 SuperDoc 编辑器实时导出当前编辑中的 .docx 二进制 Blob（不触发浏览器下载）。 */
export async function exportLiveDocx(instance: SuperDocInstance): Promise<Blob> {
  const host = instance as unknown as SuperDocLike;
  if (typeof host.export === 'function') {
    const blob = await host.export({
      exportType: ['docx'] as const,
      triggerDownload: false,
    });
    if (blob instanceof Blob && blob.size > 0) {
      return blob;
    }
  }
  if (typeof host.exportEditorsToDOCX === 'function') {
    const blobs = await host.exportEditorsToDOCX({});
    const first = blobs?.[0];
    if (first instanceof Blob && first.size > 0) {
      return first;
    }
  }
  throw new Error('当前编辑器暂无法导出 DOCX 快照。');
}

/** 捕获编辑器当前选区或光标位置（含 selectionTarget 与文本），避免焦点移到右侧面板后丢失位置。 */
export async function captureEditorSelection(
  instance: SuperDocInstance | null,
): Promise<CapturedSelection | null> {
  if (!instance) {
    return null;
  }
  const host = instance as unknown as SuperDocLike;
  try {
    const current = await host.activeEditor?.doc?.selection?.current({ includeText: true });
    if (current && typeof current === 'object') {
      const record = current as { text?: unknown; selectionTarget?: unknown; target?: unknown; empty?: unknown };
      const text = typeof record.text === 'string' ? record.text.trim() : '';
      const selectionTarget = record.selectionTarget ?? record.target ?? null;
      const empty = record.empty === true || text === '';
      if (selectionTarget || text !== '') {
        return { text, selectionTarget, empty };
      }
    }
  } catch {
    // 回退 DOM Selection
  }
  const domText = window.getSelection()?.toString().trim() ?? '';
  if (domText !== '') {
    return { text: domText, selectionTarget: null, empty: false };
  }
  return null;
}

/** 读取编辑器当前选中的文字（无选区时返回空字符串）。 */
export async function readSelectedText(instance: SuperDocInstance | null): Promise<string> {
  const captured = await captureEditorSelection(instance);
  return captured?.text ?? '';
}

/** 将文本插入到当前光标/选区位置（支持回退使用点击右侧前暂存的 savedTarget）。 */
export async function insertTextAtCursor(
  instance: SuperDocInstance | null,
  text: string,
  savedTarget?: unknown,
): Promise<boolean> {
  const clean = text.trim();
  if (!instance || clean === '') {
    return false;
  }
  const host = instance as unknown as SuperDocLike;
  const editor = host.activeEditor;
  if (!editor) {
    return false;
  }
  let selectionTarget: unknown = savedTarget ?? undefined;
  try {
    const sel = await editor.doc?.selection?.current();
    if (sel && typeof sel === 'object') {
      const liveTarget = (sel as { selectionTarget?: unknown }).selectionTarget;
      if (liveTarget) {
        selectionTarget = liveTarget;
      }
    }
  } catch {
    // 沿用 savedTarget
  }

  try {
    if (editor.authoring?.pastePlainText) {
      await editor.authoring.pastePlainText({
        text: clean,
        ...(selectionTarget ? { target: selectionTarget } : {}),
        mode: 'direct',
      });
      editor.authoring.focusEditable?.();
      return true;
    }
  } catch {
    // 尝试 doc.insert
  }

  try {
    if (editor.doc?.insert) {
      await editor.doc.insert(
        selectionTarget
          ? { target: selectionTarget, value: clean, type: 'text' }
          : { value: clean, type: 'text' },
        {},
      );
      editor.authoring?.focusEditable?.();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** 精准替换编辑器中已选中的文本区域（绝不改写整篇文档）。 */
export async function replaceSelectionInEditor(
  instance: SuperDocInstance | null,
  text: string,
  savedSelection?: CapturedSelection | null,
): Promise<boolean> {
  const clean = text.trim();
  if (!instance || clean === '') {
    return false;
  }
  const host = instance as unknown as SuperDocLike;
  const editor = host.activeEditor;
  if (!editor) {
    return false;
  }

  const live = await captureEditorSelection(instance);
  const target = (!live?.empty && live?.selectionTarget)
    ? live.selectionTarget
    : (!savedSelection?.empty && savedSelection?.selectionTarget)
      ? savedSelection.selectionTarget
      : null;
  const originalText = (live?.text || savedSelection?.text || '').trim();

  if (target && editor.doc?.replace) {
    try {
      await editor.doc.replace({ target, text: clean }, {});
      editor.authoring?.focusEditable?.();
      return true;
    } catch {
      // 尝试 authoring.replaceSelection
    }
  }

  if (target && editor.authoring?.replaceSelection) {
    try {
      await editor.authoring.replaceSelection({ target, replacement: clean, mode: 'direct' });
      editor.authoring.focusEditable?.();
      return true;
    } catch {
      // 尝试按原文本替换
    }
  }

  if (originalText !== '' && editor.authoring?.replaceTextByText) {
    try {
      await editor.authoring.replaceTextByText({
        findText: originalText,
        replacement: clean,
        mode: 'direct',
      });
      editor.authoring.focusEditable?.();
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

/** 从可能含 Markdown 表格竖线/符号的原文摘录中，拆出可在 Word 单元格/段落中命中的干净候选词组（优先长特征短语，短通用词兜底）。 */
export function buildLocateCandidates(rawInputs: Array<string | undefined | null>): string[] {
  const collected: Array<{ text: string; order: number; priority: number }> = [];
  const seen = new Set<string>();
  let order = 0;

  const push = (value: string, bonus = 0) => {
    const clean = value.replace(/\s+/g, ' ').trim();
    const isUnderlinePlaceholder = /^_{4,}$/.test(clean);
    if (
      clean.length < 2
      || (!isUnderlinePlaceholder && /^[\d.\-—_|:/%分项第章节（）()]+$/.test(clean))
      || seen.has(clean)
    ) {
      return;
    }
    seen.add(clean);
    // 6~22 字的连续短语辨识度最高（如「投标报价超过采购预算」），2~4 字通用词（如「价格」「服务」）降权放到最后兜底
    const lenScore = clean.length >= 8 && clean.length <= 22
      ? 30
      : clean.length >= 6
        ? 22
        : clean.length >= 4
          ? 10
          : 1;
    collected.push({ text: clean, order: order++, priority: lenScore + bonus });
  };

  for (let inputIdx = 0; inputIdx < rawInputs.length; inputIdx += 1) {
    const raw = rawInputs[inputIdx];
    if (!raw || raw.trim() === '') {
      continue;
    }
    const stripped = raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[*#`_~>]+/g, ' ')
      .replace(/^\s*[-:]{3,}\s*$/gm, ' ');

    const parts = stripped
      .split(/[|\n\r]+/)
      .map((part) => part.replace(/\s+/g, ' ').trim())
      .filter((part) => part.length >= 2 && !/^[:\-\s]+$/.test(part));

    const inputBonus = inputIdx === 0 ? 4 : inputIdx === 1 ? 2 : 0;

    for (const part of parts) {
      // 去掉行首编号（如 "1." "（1）"）得到更易命中正文/单元格的纯文本
      const noLeadingNum = part.replace(/^(?:[（(]?[\d一二三四五六七八九十]+[）).、．]\s*)+/, '').trim();
      const work = noLeadingNum.length >= 4 ? noLeadingNum : part;

      if (work.length <= 22) {
        push(work, inputBonus);
      } else {
        // 长句按标点切出最有辨识度的短语
        const subparts = work
          .split(/[。；;，,：:]+/)
          .map((item) => item.trim())
          .filter((item) => item.length >= 5);
        for (const sub of subparts.slice(0, 4)) {
          const cleanSub = sub.replace(/^(?:[（(]?[\d一二三四五六七八九十]+[）).、．]\s*)+/, '').trim();
          if (cleanSub.length >= 5) {
            push(cleanSub.slice(0, 20), inputBonus + 2);
          }
        }
        push(work.slice(0, 20), inputBonus);
      }
    }
  }

  return collected
    .sort((a, b) => (b.priority - a.priority) || (a.order - b.order))
    .map((item) => item.text)
    .slice(0, 14);
}

function contextTokensOf(rawInputs: Array<string | undefined | null>): string[] {
  const joined = rawInputs.filter(Boolean).join(' ');
  const tokens = joined
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ')
    .split(/\s+/)
    .flatMap((part) => {
      if (part.length < 2) {
        return [];
      }
      if (part.length <= 6) {
        return [part.toLowerCase()];
      }
      const grams: string[] = [];
      for (let i = 0; i <= part.length - 4; i += 3) {
        grams.push(part.slice(i, i + 4).toLowerCase());
      }
      return grams;
    });
  return Array.from(new Set(tokens)).slice(0, 24);
}

async function waitForSearchMatch(
  search: NonNullable<NonNullable<SuperDocLike['ui']>['search']>,
  query: string,
  timeoutMs = 700,
): Promise<boolean> {
  const initial = search.find?.(query, { caseSensitive: false });
  if (initial && (initial.total ?? 0) > 0) {
    if ((initial.activeIndex ?? -1) < 0) {
      search.next?.();
    }
    return true;
  }
  if (!search.observe) {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let unsub: (() => void) | undefined;
    const finish = (matched: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(timer);
      unsub?.();
      resolve(matched);
    };
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    unsub = search.observe!((snapshot) => {
      if (snapshot.query === query && (snapshot.total ?? 0) > 0) {
        if ((snapshot.activeIndex ?? -1) < 0) {
          search.next?.();
        }
        finish(true);
      }
    });
  });
}

export interface LocateOptions {
  /** 是否优先命中表格内的条目（如评分点、表格要求）。 */
  preferTable?: boolean;
}

/**
 * 在 SuperDoc 编辑器中定位并滚动显示指定关键词（兼容只读 viewing 模式与跨页虚拟渲染）。
 * 支持传入单个关键词或候选列表；返回实际命中的关键词，未命中返回 null。
 */
export async function locateTextInEditor(
  instance: SuperDocInstance | null,
  queryOrCandidates: string | Array<string | undefined | null>,
  options: LocateOptions = {},
): Promise<string | null> {
  const rawList = Array.isArray(queryOrCandidates) ? queryOrCandidates : [queryOrCandidates];
  const candidates = buildLocateCandidates(rawList);
  if (!instance || candidates.length === 0) {
    return null;
  }
  const contextTokens = contextTokensOf(rawList);
  const host = instance as unknown as SuperDocLike;
  const editor = host.activeEditor;

  for (const keyword of candidates) {
    // 1. 优先通过 Document API query.match 拿到全部匹配，按上下文重合度 + 表格优先选出最准确的那一条再滚动
    if (editor?.doc?.query?.match) {
      try {
        const res = await editor.doc.query.match({
          kind: 'text',
          text: keyword,
          caseSensitive: false,
        });
        type MatchCandidate = {
          target?: unknown;
          snippet?: string;
          address?: { nodeType?: string };
          blocks?: Array<{ blockId?: string; nodeType?: string; range?: { start: number; end: number } }>;
        };
        const items = (res && typeof res === 'object' && Array.isArray((res as { items?: unknown }).items))
          ? (res as { items: MatchCandidate[] }).items
          : [];

        if (items.length > 0) {
          const scoreMatch = (item: MatchCandidate): number => {
            const snippet = (item.snippet ?? '').toLowerCase();
            let score = 0;
            for (const token of contextTokens) {
              if (snippet.includes(token)) {
                score += token.length >= 4 ? 3 : 1;
              }
            }
            const nodeType = item.blocks?.[0]?.nodeType ?? item.address?.nodeType ?? '';
            const inTable = /table/i.test(nodeType);
            if (options.preferTable) {
              if (inTable) {
                score += 12;
              }
              if (/分值|得分|评分|评审|基准价|满分|\d+\s*分/.test(snippet)) {
                score += 6;
              }
            }
            return score;
          };

          let bestIndex = 0;
          let bestScore = -1;
          items.forEach((item, index) => {
            const s = scoreMatch(item);
            if (s > bestScore) {
              bestScore = s;
              bestIndex = index;
            }
          });

          const best = items[bestIndex];
          const firstBlock = best?.blocks?.[0];
          if (best && firstBlock?.blockId && firstBlock.range) {
            const textAddress = {
              kind: 'text',
              blockId: firstBlock.blockId,
              range: firstBlock.range,
            };

            // 若当前候选本身非常唯一（或命中第 1 条），顺便打开搜索高亮；再执行精确滚动，避免搜索框把页面拉回第 1 处
            if (host.ui?.search?.find && (items.length === 1 || bestIndex === 0)) {
              try {
                host.ui.search.open?.();
                host.ui.search.find(keyword, { caseSensitive: false });
              } catch {
                // 忽略高亮异常
              }
            } else if (host.ui?.search?.find) {
              try {
                host.ui.search.open?.();
                await waitForSearchMatch(host.ui.search, keyword, 400);
                for (let step = 0; step < bestIndex; step += 1) {
                  host.ui.search.next?.();
                }
              } catch {
                // 下面仍会用 viewport.scrollIntoView 精准滚动
              }
            }

            if (host.ui?.viewport?.scrollIntoView) {
              await host.ui.viewport.scrollIntoView({
                target: textAddress,
                block: 'center',
                behavior: 'smooth',
              }).catch(() => undefined);
            }
            if (best.target && host.ui?.selection?.apply) {
              try {
                host.ui.selection.apply(best.target);
              } catch {
                // 只读模式忽略选区异常
              }
            }
            return keyword;
          }
        }
      } catch {
        // 回退到 blocks.findText / ui.search
      }
    }

    // 2. 回退通过 blocks.findText 找到包含文本的块并滚动
    if (editor?.doc?.blocks?.findText && host.ui?.viewport?.scrollIntoView) {
      try {
        const found = await editor.doc.blocks.findText({ text: keyword, limit: 10 });
        const matches = (found && typeof found === 'object' && Array.isArray((found as { matches?: unknown }).matches))
          ? (found as { matches: Array<{ nodeId?: string; nodeType?: string; preview?: string }> }).matches
          : [];
        if (matches.length > 0) {
          const picked = [...matches].sort((a, b) => {
            const scoreOf = (m: { nodeType?: string; preview?: string }) => {
              const p = (m.preview ?? '').toLowerCase();
              let s = contextTokens.filter((t) => p.includes(t)).length * 2;
              if (options.preferTable && /table/i.test(m.nodeType ?? '')) {
                s += 10;
              }
              return s;
            };
            return scoreOf(b) - scoreOf(a);
          })[0];
          if (picked?.nodeId) {
            await host.ui.viewport.scrollIntoView({
              target: { kind: 'text', blockId: picked.nodeId, range: { start: 0, end: 1 } },
              block: 'center',
              behavior: 'smooth',
            }).catch(() => undefined);
            if (host.ui?.search?.find) {
              host.ui.search.open?.();
              await waitForSearchMatch(host.ui.search, keyword, 400);
            }
            return keyword;
          }
        }
      } catch {
        // 继续尝试 ui.search
      }
    }

    // 3. 通过 ui.search.find + observe 等待异步匹配并跳转到第一条
    if (host.ui?.search?.find) {
      try {
        host.ui.search.open?.();
        const matched = await waitForSearchMatch(host.ui.search, keyword, 600);
        if (matched) {
          return keyword;
        }
      } catch {
        // 继续下一条候选
      }
    }

    // 4. 最后回退 authoring.setSelectionByText
    if (editor?.authoring?.setSelectionByText) {
      try {
        const res = await editor.authoring.setSelectionByText({ text: keyword, focus: true });
        if (res && (res as { ok?: boolean; success?: boolean }).ok !== false && (res as { success?: boolean }).success !== false) {
          return keyword;
        }
      } catch {
        // 继续下一条候选
      }
    }
  }

  return null;
}

function readBlobAsDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('图片编码失败'));
      }
    };
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });
}

async function decodeImageAsPng(blob: Blob): Promise<{
  pngBlob: Blob;
  dataUri: string;
  width: number;
  height: number;
}> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败'));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || 420;
    const height = img.naturalHeight || 300;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(img, 0, 0, width, height);
      const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (pngBlob) {
        const dataUri = await readBlobAsDataUri(pngBlob);
        return { pngBlob, dataUri, width, height };
      }
    }
    const fallbackUri = await readBlobAsDataUri(blob);
    return { pngBlob: blob, dataUri: fallbackUri, width, height };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function imageLocationFromTarget(selectionTarget: unknown): unknown | null {
  if (!selectionTarget || typeof selectionTarget !== 'object') {
    return null;
  }
  const start = (selectionTarget as { start?: unknown }).start;
  if (start && typeof start === 'object') {
    const blockId = (start as { blockId?: unknown }).blockId;
    const offset = (start as { offset?: unknown }).offset;
    if (typeof blockId === 'string' && blockId !== '') {
      return {
        kind: 'inParagraph',
        target: { kind: 'block', nodeType: 'paragraph', nodeId: blockId },
        ...(typeof offset === 'number' ? { offset } : {}),
      };
    }
  }
  return null;
}

/** 将远程/代理证照图片复制为 PNG 到系统剪贴板。 */
export async function copyImageToClipboard(imageUrl: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    return false;
  }
  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error(`图片加载失败（HTTP ${response.status}）`);
  }
  const blob = await response.blob();
  const { pngBlob } = await decodeImageAsPng(blob);
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
  return true;
}

/** 将证照图片插入到 SuperDoc 编辑器当前光标处（使用 doc.create.image 或 ui.commands('image')）。 */
export async function insertImageAtCursor(
  instance: SuperDocInstance | null,
  imageUrl: string,
  options: { alt?: string; title?: string; savedTarget?: unknown } = {},
): Promise<boolean> {
  if (!instance) {
    return false;
  }
  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error(`图片加载失败（HTTP ${response.status}）`);
  }
  const blob = await response.blob();
  const { dataUri, width, height } = await decodeImageAsPng(blob);

  const maxWidth = 460;
  const scale = width > maxWidth ? maxWidth / width : 1;
  const size = {
    width: Math.max(80, Math.round(width * scale)),
    height: Math.max(60, Math.round(height * scale)),
    unit: 'px' as const,
  };

  const host = instance as unknown as SuperDocLike;
  const editor = host.activeEditor;
  let selectionTarget: unknown = options.savedTarget ?? null;
  try {
    const sel = await editor?.doc?.selection?.current();
    if (sel && typeof sel === 'object') {
      const liveTarget = (sel as { selectionTarget?: unknown }).selectionTarget;
      if (liveTarget) {
        selectionTarget = liveTarget;
      }
    }
  } catch {
    // 沿用 savedTarget
  }

  const at = imageLocationFromTarget(selectionTarget);
  const basePayload = {
    src: dataUri,
    alt: options.alt || '企业证照图片',
    title: options.title || options.alt || '企业证照图片',
    size,
  };

  if (editor?.doc?.create?.image) {
    try {
      const res = await editor.doc.create.image({
        ...basePayload,
        at: at ?? { kind: 'documentEnd' },
      }, { changeMode: 'direct' });
      if (!res || (res as { success?: boolean }).success !== false) {
        editor.authoring?.focusEditable?.();
        return true;
      }
    } catch {
      // 尝试 ui.commands
    }
  }

  if (host.ui?.commands?.executeAsync) {
    try {
      await host.ui.commands.executeAsync('image', basePayload);
      editor?.authoring?.focusEditable?.();
      return true;
    } catch {
      // 尝试回退插入到文末
    }
  }

  if (editor?.doc?.create?.image && at) {
    try {
      const res = await editor.doc.create.image({
        ...basePayload,
        at: { kind: 'documentEnd' },
      }, { changeMode: 'direct' });
      if (!res || (res as { success?: boolean }).success !== false) {
        editor.authoring?.focusEditable?.();
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}
