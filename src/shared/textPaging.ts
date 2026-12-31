import { splitIntoParts } from './clip.ts';

export const REPEAT_MIN_RUN = 4;
export const REPEAT_MAX_UNIT_WORDS = 64;
export const REPEAT_MAX_PASSES = 4;

export const HAS_LETTER = /\p{L}/u;
export const PRICE_LIKE = /[€$£¥₹]\s?\d|\d\s?(?:[€$£¥₹]|EUR\b|USD\b|GBP\b|CHF\b|CAD\b|AUD\b|Euro\b)/i;
export const DELIVERY_LIKE = /\b(?:shipping|shipment\w*|deliver\w*|arriv\w*|versand\w*|liefer\w*|werktag\w*|business days?|working days?|porto)\b/i;

export interface CollapseOptions {
  lossy?: boolean;
}

export function collapseRepeatedRunsOnce(text: string, options: CollapseOptions = {}): string {
  const lossy = options.lossy !== false;
  const matchLead = text.match(/^\s*/);
  const lead = matchLead ? matchLead[0] : '';
  const words: Array<string> = [];
  const gaps: Array<string> = [];
  for (const [, word, gap] of text.matchAll(/(\S+)(\s*)/g)) {
    words.push(word);
    gaps.push(gap);
  }
  const n = words.length;
  if (n < REPEAT_MIN_RUN) return text;
  const shapes = lossy ? words.map((word) => word.replaceAll(/\d+/g, '#')) : words;

  const sameShape = (a: number, b: number, size: number) => {
    for (let t = 0; t < size; t++) {
      if (shapes[a + t] !== shapes[b + t]) return false;
    }
    return true;
  };

  const unitText = (start: number, size: number) => {
    let out = '';
    for (let t = 0; t < size; t++) {
      out += words[start + t] + (t < size - 1 ? gaps[start + t] : '');
    }
    return out;
  };

  const runAt = (i: number) => {
    let best = { size: 0, count: 0 };
    let skip = 0;
    const longest = Math.min(REPEAT_MAX_UNIT_WORDS, Math.floor((n - i) / REPEAT_MIN_RUN));
    for (let size = 1; size <= longest; size++) {
      let count = 1;
      while (i + (count + 1) * size <= n && sameShape(i, i + count * size, size)) count++;
      if (count < REPEAT_MIN_RUN) continue;
      if (!HAS_LETTER.test(unitText(i, size))) {
        skip = Math.max(skip, size * count);
      } else if (size * count > best.size * best.count) {
        best = { size, count };
      }
    }
    return { ...best, skip };
  };

  const out = [lead];
  let i = 0;
  while (i < n) {
    const { size, count, skip } = runAt(i);
    if (size === 0) {
      const stay = Math.max(1, skip);
      for (let t = 0; t < stay; t++) out.push(words[i + t], gaps[i + t]);
      i += stay;
      continue;
    }

    const end = i + size * count;
    const first = unitText(i, size);
    let identical = true;
    for (let u = 1; u < count && identical; u++) {
      identical = unitText(i + u * size, size) === first;
    }

    let summary: string | null = null;
    if (identical) {
      summary = `${first} (repeated ${count} times)`;
    } else if (lossy && !PRICE_LIKE.test(first) && !DELIVERY_LIKE.test(first)) {
      summary = `${first} ... ${unitText(end - size, size)} (${count} similar entries)`;
    }

    let runLength = words[end - 1].length;
    for (let t = i; t < end - 1; t++) runLength += words[t].length + gaps[t].length;
    if (summary !== null && summary.length < runLength) {
      out.push(summary, gaps[end - 1]);
    } else {
      for (let t = i; t < end; t++) out.push(words[t], gaps[t]);
    }
    i = end;
  }
  return out.join('');
}

export function collapseRepeatedRuns(text: string, options: CollapseOptions = {}): string {
  let current = text;
  for (let pass = 0; pass < REPEAT_MAX_PASSES; pass++) {
    const next = collapseRepeatedRunsOnce(current, options);
    if (next === current) break;
    current = next;
  }
  return current;
}

export function normalizePageText(text: string): string {
  return text
    .split(/\r?\n|\r/)
    .map((line) => {
      const cells = line.replace(/^\t/, '').split('\t').map((cell) => cell.replaceAll(/[\s\u00a0]+/g, ' ').trim());
      return cells.some(Boolean) ? cells.join(' | ') : '';
    })
    .filter(Boolean)
    .join('\n');
}

export const PAGE_TEXT_PART = 8000;

export interface PageTextPart { text: string; note: string; last: boolean; count: number; number: number; start: number; end: number }

export function clampPageChars(maxChars?: number): number {
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars)) return PAGE_TEXT_PART;
  return Math.min(24_000, Math.max(500, Math.floor(maxChars)));
}

export function pageTextPart(text: string, number: number, nextTool = 'read_page', maxChars = PAGE_TEXT_PART): PageTextPart {
  const parts = splitIntoParts(text, clampPageChars(maxChars));
  const i = Math.min(Math.max(0, Math.floor(number) - 1), parts.length - 1);
  const { start, end } = parts[i];
  const last = i === parts.length - 1;
  const next = last ? 'end of the text' : `next: ${nextTool} with part ${i + 2}`;
  const chars = text.length === 0 ? '0 chars' : `chars ${start + 1}-${end} of ${text.length}`;
  return { text: text.slice(start, end), note: `part ${i + 1} of ${parts.length}, ${chars}, ${next}`, last, count: parts.length, number: i + 1, start, end };
}

export function partCount(text: string, maxChars = PAGE_TEXT_PART): number {
  return splitIntoParts(text, clampPageChars(maxChars)).length;
}
