import type { JsonObject, JsonValue } from '../../../shared/json.ts';

export function cleanTabText(value: string): string {
  return String(value || '').replaceAll(/[\r\n]+/g, ' ').trim();
}

export function parseTabId(raw: number | string | null | undefined): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function readPagePart(raw: JsonValue | undefined): number | null {
  if (raw === undefined || raw === null) return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function textHash(text: string): string {
  let h = 2_166_136_261 >>> 0;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16_777_619) >>> 0;
  return `${h.toString(16)}:${text.length}`;
}

export function elementLinesById(elementsText: string): Map<number, string> {
  const lines = new Map<number, string>();
  for (const line of String(elementsText || '').split('\n')) {
    const match = line.match(/^\s*\[(\d+)\]/);
    if (match) lines.set(Number(match[1]), line);
  }
  return lines;
}

export function elementIdOf(args: JsonObject): number | string | undefined {
  const value = args.element_id;
  return typeof value === 'number' || typeof value === 'string' ? value : undefined;
}

export function safeOriginOf(url: string): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}
