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
      open?: () => void;
      find?: (query: string) => void;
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

/** 在 SuperDoc 编辑器中搜索并高亮定位指定关键词（用于校验问题点击定位）。 */
export async function locateTextInEditor(
  instance: SuperDocInstance | null,
  query: string,
): Promise<boolean> {
  const keyword = query.trim();
  if (!instance || keyword === '') {
    return false;
  }
  const host = instance as unknown as SuperDocLike;
  try {
    if (host.ui?.search?.find) {
      host.ui.search.open?.();
      host.ui.search.find(keyword);
      return true;
    }
  } catch {
    // 回退 authoring.setSelectionByText
  }
  try {
    if (host.activeEditor?.authoring?.setSelectionByText) {
      await host.activeEditor.authoring.setSelectionByText({ text: keyword, focus: true });
      return true;
    }
  } catch {
    return false;
  }
  return false;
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
