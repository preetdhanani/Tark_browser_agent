import type { JsonValue } from '../../shared/json.ts';

export const REDACTED_FIELD_MARKER = '[REDACTED: populated]';

export function isRedactedFieldText(text: JsonValue | undefined): boolean {
  return typeof text === 'string' && text.startsWith('[REDACTED');
}

function normFieldText(t: string): string {
  return t.replaceAll(/\s+/g, ' ').trim();
}

export function fieldHoldsTypedText(fieldText: string, typed: string): boolean {
  const normTyped = normFieldText(typed);
  if (!normTyped) return true;
  const normField = normFieldText(fieldText);
  if (normField.includes(normTyped.slice(0, 1000))) return true;
  if (!typed.includes('\n')) return false;
  const nonEmptyTyped = typed.split('\n').filter((l) => l.trim() !== '');
  const headTyped = nonEmptyTyped.slice(0, Math.min(nonEmptyTyped.length, 4)).map(normFieldText).join(' ');
  const tailTyped = nonEmptyTyped.slice(-2).map(normFieldText).join(' ');
  return (Boolean(headTyped) && normField.includes(headTyped))
    || (Boolean(tailTyped) && normField.includes(tailTyped));
}

export function pasteDidLand(beforeText: string | null, afterText: string | null | undefined, typed: string): boolean {
  if (typeof afterText !== 'string' || isRedactedFieldText(afterText)) return true;
  const normTyped = normFieldText(typed);
  if (!normTyped) return true;
  if (beforeText !== null && afterText === beforeText) {
    return normFieldText(afterText).includes(normTyped.slice(0, 1000));
  }
  return fieldHoldsTypedText(afterText, typed);
}
