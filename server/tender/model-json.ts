/**
 * 文件：model-json.ts
 * 职责：从任意兼容模型的原文里取出 JSON。不识别厂商，也不校验业务字段。
 */

export function parseLooseJson(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (trimmed === '') {
    return undefined;
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = (fenced?.[1] ?? trimmed).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return undefined;
  }
  const slice = body.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(slice) as unknown;
  } catch {
    return undefined;
  }
}
