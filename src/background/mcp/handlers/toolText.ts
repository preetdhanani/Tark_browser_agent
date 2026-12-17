import { isJsonObject } from '../../../shared/json.ts';
import type { JsonValue } from '../../../shared/json.ts';
import type { FinishTable } from './types.ts';

export const FINISH_TABLE_ERROR = 'Error: finish needs table as {"columns": ["Header"], "rows": [["cell"]]}: columns a list of header strings, rows a list of rows where every cell is a string. Call finish again with the same answer and the table in that shape, or without table.';

export function finishTableOf(table: JsonValue | undefined): FinishTable | null | string {
  if (table === undefined || table === null) return null;
  if (!isJsonObject(table)) return FINISH_TABLE_ERROR;
  const cols = table.columns;
  const rowsRaw = table.rows;
  if (!Array.isArray(cols) || cols.length === 0 || !cols.every((c): c is string => typeof c === 'string')) {
    return FINISH_TABLE_ERROR;
  }
  if (!Array.isArray(rowsRaw)) return FINISH_TABLE_ERROR;
  const rows: Array<Array<string>> = [];
  for (const row of rowsRaw) {
    if (!Array.isArray(row) || !row.every((cell): cell is string => typeof cell === 'string')) {
      return FINISH_TABLE_ERROR;
    }
    rows.push(row);
  }
  return { columns: cols, rows };
}

export const REDACTED_FIELD_MARKER = '[REDACTED: populated]';

export function isRedactedFieldText(text: JsonValue | undefined): boolean {
  return typeof text === 'string' && text.startsWith('[REDACTED');
}

export function fieldReadBack(fieldText: string | null | undefined, typed: string): string {
  if (isRedactedFieldText(fieldText)) {
    return '\nThis is a sensitive field (a password, card or one-time code field), so Tark does not read its content back. The field holds a value.';
  }
  if (typeof fieldText !== 'string') return '\nThe field could not be read back, so it is not known what it holds now.';
  const norm = (t: string) => t.replaceAll(/\s+/g, ' ').trim();
  if (typed.includes('\n')) {
    const fLines = fieldText.split('\n').map((l) => l.replaceAll('\u00A0', ' '));
    const nonEmptyField = fLines.filter((l) => l.trim() !== '');
    const nonEmptyTyped = typed.split('\n').filter((l) => l.trim() !== '');
    const lastNonEmpty = nonEmptyField.at(-1);
    const previewLines = nonEmptyField.length <= 3 || !lastNonEmpty
      ? nonEmptyField.map((l) => l.trim())
      : [nonEmptyField[0].trim(), nonEmptyField[1].trim(), '...', lastNonEmpty.trim()];
    const head = previewLines.join(' | ').slice(0, 160);
    const normField = norm(fieldText);
    const normTyped = norm(typed);
    const headTyped = nonEmptyTyped.slice(0, Math.min(nonEmptyTyped.length, 4)).map(norm).join(' ');
    const tailTyped = nonEmptyTyped.slice(-2).map(norm).join(' ');
    const holds = !normTyped
      || normField.includes(normTyped.slice(0, 1000))
      || (Boolean(headTyped) && normField.includes(headTyped))
      || (Boolean(tailTyped) && normField.includes(tailTyped));
    const maxIndent = (lines: Array<string>) => lines.reduce((m, l) => Math.max(m, (/^[ \t]*/.exec(l)?.[0] || '').length), 0);
    const maxFieldIndent = maxIndent(nonEmptyField);
    const maxTypedIndent = maxIndent(nonEmptyTyped);
    const indentWarn = maxFieldIndent > maxTypedIndent + 16 && maxFieldIndent >= 24
      ? `\nNote: editor indentation grew unexpectedly (up to ${maxFieldIndent} spaces). Check the code formatting.`
      : '';
    return `\nField now starts with: "${head}"${holds ? '' : '\nNote: the field does not contain the text you typed: the page may have refused or changed it.'}${indentWarn}`;
  }
  const head = fieldText.replaceAll(/\s+/g, ' ').trim().slice(0, 120);
  const want = norm(typed);
  const holds = !want || norm(fieldText).includes(want.slice(0, 1000));
  return `\nField now starts with: "${head}"${holds ? '' : '\nNote: the field does not contain the text you typed: the page may have refused or changed it.'}`;
}

export function linkNotOpenedNote(elementLine: string): string {
  const path = /\(.*?\bhref="([^"]+)"/.exec(elementLine)?.[1];
  return path
    ? `\nNote: the link did not open its page (${path}) in this tab: it may have opened in a new tab, or something may be blocking clicks, such as a cookie or consent banner. Answer a banner first if there is one, or navigate to the link's address.`
    : '';
}

export interface ScrollMeasurement {
  moved: number;
  label: string;
  direction?: 'up' | 'down' | 'top' | 'bottom';
  top: number;
  max: number;
  atTop: boolean;
  atBottom: boolean;
  fallback?: boolean;
  grew?: boolean;
}

export function parseScrollMeasurement(raw: JsonValue | undefined): ScrollMeasurement | null {
  if (!isJsonObject(raw) || typeof raw.moved !== 'number') return null;
  return {
    moved: raw.moved,
    label: typeof raw.label === 'string' ? raw.label : '',
    top: typeof raw.top === 'number' ? raw.top : 0,
    max: typeof raw.max === 'number' ? raw.max : 0,
    atTop: raw.atTop === true,
    atBottom: raw.atBottom === true,
    fallback: raw.fallback === true,
    grew: raw.grew === true,
  };
}

export function scrollResultText(direction: 'up' | 'down' | 'top' | 'bottom', m: ScrollMeasurement | null | undefined): string {
  if (!m || typeof m.moved !== 'number') return `Scrolled ${direction}, but the page did not say how far, so whether anything moved is unknown.`;
  const label = m.label || 'the page';
  const goingDown = direction === 'down' || direction === 'bottom';
  if (m.moved === 0) {
    const edge = goingDown ? m.atBottom : m.atTop;
    return edge
      ? `Did not move: already at the ${goingDown ? 'bottom' : 'top'} of ${label}.`
      : `Did not move: ${label} did not scroll. Give scroll an element_id inside the area you want to move, or x and y on it from a screenshot.`;
  }
  const where = goingDown && m.grew ? ', and more content loaded below' : m.atBottom ? ', the bottom' : m.atTop ? ', the top' : '';
  const how = m.fallback ? ' (the mouse wheel did not move it, so it was scrolled directly)' : '';
  return `Scrolled ${label} ${m.moved > 0 ? 'down' : 'up'} ${Math.abs(m.moved)}px, now at ${m.top} of ${m.max}px${where}${how}.`;
}
