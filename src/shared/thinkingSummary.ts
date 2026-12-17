export const REASONING_HISTORY_MAX_CHARS = 1200;
export const THINKING_PREVIEW_MAX_CHARS = 220;
export const PHASE_MAX_CHARS = 96;

export interface ThinkingDisplay {
  preview: string;
  full: string;
  truncated: boolean;
}

function capWords(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  const slice = text.slice(0, maxChars - 1);
  const spaceAt = slice.lastIndexOf(' ');
  const cutAt = spaceAt >= Math.floor(maxChars * 0.6) ? spaceAt : maxChars - 1;
  return `${slice.slice(0, cutAt).trimEnd()}…`;
}

function collapseSpaces(raw: string): string {
  return String(raw ?? '').replaceAll(/\s+/g, ' ').trim();
}

function stripLeadingFiller(text: string): string {
  const stripped = text.replace(/^(?:okay|alright|let me see|let's see|wait|hmm|so)[,:\s]+/i, '').trim();
  return stripped.length >= 20 ? stripped : text;
}

function excerptOf(raw: string, maxChars: number): string {
  const clean = stripLeadingFiller(collapseSpaces(raw));
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const head = clean.slice(0, maxChars);
  let lastEnd = -1;
  let sentences = 0;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 === head.length || /\s/.test(head[i + 1]))) {
      if (ch === '.' && i > 0 && /\d/.test(head[i - 1]) && (i === 1 || /[\s:(]/.test(head[i - 2]))) continue;
      sentences += 1;
      lastEnd = i + 1;
      if (sentences >= 2 && lastEnd >= 48) break;
    }
  }
  if (lastEnd >= 40) return head.slice(0, lastEnd).trim();
  return capWords(clean, maxChars);
}

export function capReasoning(raw: string, maxChars = REASONING_HISTORY_MAX_CHARS): string {
  const normalized = String(raw ?? '')
    .replaceAll(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replaceAll(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  return capWords(normalized, maxChars);
}

export function summarizeThinking(thought: string, reasoning = ''): ThinkingDisplay {
  const cleanThought = collapseSpaces(thought);
  const cleanReasoning = capReasoning(reasoning);
  if (!cleanThought && !cleanReasoning) {
    return { preview: '', full: '', truncated: false };
  }

  let full: string;
  let preview: string;

  if (cleanThought && cleanReasoning) {
    const tLow = cleanThought.toLowerCase();
    const rLow = collapseSpaces(cleanReasoning).toLowerCase();
    if (rLow.includes(tLow)) {
      full = cleanReasoning;
      preview = excerptOf(cleanReasoning, THINKING_PREVIEW_MAX_CHARS);
    } else if (tLow.includes(rLow)) {
      full = cleanThought;
      preview = excerptOf(cleanThought, THINKING_PREVIEW_MAX_CHARS);
    } else {
      full = `${cleanThought}\n\n${cleanReasoning}`;
      const thoughtPart = excerptOf(cleanThought, 120);
      const room = THINKING_PREVIEW_MAX_CHARS - thoughtPart.length - 3;
      if (room >= 40) {
        const reasonPart = excerptOf(cleanReasoning, room);
        preview = reasonPart ? `${thoughtPart} - ${reasonPart}` : thoughtPart;
      } else {
        preview = excerptOf(cleanThought, THINKING_PREVIEW_MAX_CHARS);
      }
    }
  } else if (cleanReasoning) {
    full = cleanReasoning;
    preview = excerptOf(cleanReasoning, THINKING_PREVIEW_MAX_CHARS);
  } else {
    full = cleanThought;
    preview = excerptOf(cleanThought, THINKING_PREVIEW_MAX_CHARS);
  }

  const fullFlat = collapseSpaces(full);
  const previewFlat = collapseSpaces(preview);
  const truncated = fullFlat.length > previewFlat.length + 8;
  return { preview, full, truncated };
}

export function phasePreview(text: string, maxChars = PHASE_MAX_CHARS): string {
  const clean = stripLeadingFiller(collapseSpaces(text));
  if (!clean) return '';
  return capWords(clean, maxChars);
}
