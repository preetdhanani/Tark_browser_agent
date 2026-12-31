export type FilterOp =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'empty'
  | 'not_empty';

export type AggregateOp = 'count' | 'sum' | 'avg' | 'min' | 'max';

const CURRENCY_SYM_RE = /^[$€£¥₹]/;
const TRAILING_SYM_RE = /(?:%|[$€£¥₹])$/;
const TRAILING_ISO_RE = /\s+([A-Z]{3})$/;
const NON_CURRENCY_3 = new Set([
  'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC',
  'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN',
]);
const NUM_BODY_RE = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$|^\.\d+$/;
const MONTH_RE = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;

export function parseNumericValue(raw: string): number | null {
  let s = String(raw ?? '').trim();
  if (!s) return null;

  let neg = false;
  let signed = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    neg = true;
    signed = true;
    s = s.slice(1, -1).trim();
  }
  if (!signed && (s.startsWith('-') || s.startsWith('+'))) {
    neg = s.startsWith('-');
    s = s.slice(1).trim();
  }
  if (CURRENCY_SYM_RE.test(s)) {
    s = s.slice(1).trim();
  }
  if (!signed && (s.startsWith('-') || s.startsWith('+'))) {
    neg = s.startsWith('-');
    s = s.slice(1).trim();
  }
  if (TRAILING_SYM_RE.test(s)) {
    s = s.slice(0, -1).trim();
  } else {
    const iso = TRAILING_ISO_RE.exec(s);
    if (iso && !NON_CURRENCY_3.has(iso[1])) {
      s = s.slice(0, iso.index).trim();
    }
  }
  if (!NUM_BODY_RE.test(s)) return null;
  const n = Number(s.replaceAll(',', ''));
  if (!Number.isFinite(n)) return null;
  return n === 0 ? 0 : neg ? -n : n;
}

export function parseDateValue(raw: string): number | null {
  const s = String(raw ?? '').trim();
  if (!s || parseNumericValue(s) !== null) return null;
  const hasMonth = MONTH_RE.test(s);
  if (!hasMonth && !/[-/:]/.test(s)) return null;
  if (!hasMonth && !/\b\d{4}\b/.test(s) && !/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(s) && !/\d{1,2}:\d{2}/.test(s)) {
    return null;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

export function compareValues(a: string, b: string): number {
  const na = parseNumericValue(a);
  const nb = parseNumericValue(b);
  if (na !== null && nb !== null) return na - nb;
  const da = parseDateValue(a);
  const db = parseDateValue(b);
  if (da !== null && db !== null) return da - db;
  const al = a.trim().toLowerCase();
  const bl = b.trim().toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function roundAggregate(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const rounded = Number(n.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}
