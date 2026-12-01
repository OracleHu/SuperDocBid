/**
 * 文件：model-messages.ts
 * 职责：把各厂商的模型消息收成标准文本，并从已经读过的回复里抽出 JSON。
 * 不把上一次的原始回复整段塞回下一轮。
 */

export interface StandardMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ModelChunk {
  type?: string;
  text?: string;
  payload?: { text?: string };
}

export function sanitizeModelText(text: string): string {
  return text
    .replace(/\u0000/g, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|[^|>]{0,40}\|>/g, '')
    .trim();
}

export function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      if (!part || typeof part !== 'object' || !('text' in part) || typeof part.text !== 'string') {
        return '';
      }
      const kind = 'type' in part ? part.type : undefined;
      if (kind === 'reasoning' || kind === 'thinking' || kind === 'tool-call') {
        return '';
      }
      return part.text;
    })
    .filter((part) => part.trim() !== '')
    .join('\n');
}

/** 丢掉空消息、未知角色，以及已经单独处理过的思考和工具片段。 */
export function toStandardMessages(value: unknown): StandardMessage[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const messages: StandardMessage[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const role = (item as { role?: unknown }).role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      continue;
    }
    const content = sanitizeModelText(messageText((item as { content?: unknown }).content));
    if (content === '') {
      continue;
    }
    messages.push({ role, content });
  }
  return messages;
}

export function absorbModelChunk(
  state: { reasoning: string; text: string },
  chunk: ModelChunk,
): { reasoning: string; text: string } {
  const text = chunk.payload?.text ?? chunk.text ?? '';
  if (typeof text !== 'string' || text === '') {
    return state;
  }
  if (chunk.type === 'reasoning-delta' || chunk.type === 'reasoning') {
    return { reasoning: state.reasoning + text, text: state.text };
  }
  if (chunk.type === 'text-delta' || chunk.type === 'text' || chunk.type === 'response.output_text.delta') {
    return { reasoning: state.reasoning, text: state.text + text };
  }
  return state;
}

export function clipModelError(error: unknown, max = 180): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '模型输出未通过校验';
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function repairJson(text: string): string {
  return text.replace(/,\s*([}\]])/g, '$1');
}

function balancedSlices(text: string): Array<{ start: number; end: number; text: string }> {
  const slices: Array<{ start: number; end: number; text: string }> = [];
  for (let start = 0; start < text.length; start += 1) {
    const opener = text[start];
    if (opener !== '{' && opener !== '[') {
      continue;
    }
    const closer = opener === '{' ? '}' : ']';
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === '"') {
          quoted = false;
        }
        continue;
      }
      if (char === '"') {
        quoted = true;
        continue;
      }
      if (char === opener) {
        depth += 1;
      } else if (char === closer) {
        depth -= 1;
        if (depth === 0) {
          slices.push({ start, end: index + 1, text: text.slice(start, index + 1) });
          break;
        }
      }
    }
  }
  return slices;
}

function jsonCandidates(text: string): string[] {
  const located: Array<{ start: number; text: string }> = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const body = match[1]?.trim() ?? '';
    if (body !== '' && match.index !== undefined) {
      located.push({ start: match.index, text: body });
    }
  }
  const slices = balancedSlices(text);
  for (const slice of slices) {
    if (!slices.some((other) => other.start < slice.start && other.end > slice.end)) {
      located.push({ start: slice.start, text: slice.text });
    }
  }
  located.sort((left, right) => right.start - left.start);
  return [...located.map((item) => item.text), text.trim()].filter((item) => item !== '');
}

/** 从已经生成完的模型文本里取最后一个能解析的 JSON。前后说明和思考标记都不算正文。 */
export function parseModelJson(text: string): unknown {
  const cleaned = sanitizeModelText(text);
  let lastError: unknown;
  for (const candidate of jsonCandidates(cleaned)) {
    try {
      return JSON.parse(repairJson(candidate)) as unknown;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new Error('模型没有返回可解析的 JSON。');
}
