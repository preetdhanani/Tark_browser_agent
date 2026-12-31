import type { JsonValue } from '../shared/json.ts';
import { isJsonObject } from '../shared/json.ts';
import { formatTableList, formatTableQuery, runTableQuery } from '../shared/tableQuery.ts';
import type { TableAggregate, TableData, TableFilter, TableQuery, TableQueryResult, TableSummary } from '../shared/tableQuery.ts';
import type { AggregateOp, FilterOp } from '../shared/tableValues.ts';
import { visibleText } from './pageText.ts';
import { computeFieldKind, MASKED_FIELD_KINDS } from './perception.ts';
import { REDACTED_MARKER } from './screenshotPrivacy.ts';

export const MAX_DOM_TABLES = 20;
export const MAX_DOM_ROWS = 2000;
export const MAX_DOM_CELLS = 20_000;

const CONTROL_SELECTOR = 'input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"]';
const PAGINATION_PATTERNS: Array<RegExp> = [
  /\b\d[\d,]*\s+records?\s+found\b/i,
  /\bshowing\s+\d[\d,]*\s*(?:to|-)\s*\d[\d,]*\s+of\s+\d[\d,]*(?:\s+[a-z]+)?/i,
  /\b\d[\d,]*\s*-\s*\d[\d,]*\s+of\s+\d[\d,]*(?:\s+[a-z]+)?/i,
  /\bpage\s+\d[\d,]*\s+of\s+\d[\d,]*/i,
  /\bof\s+\d[\d,]*(?:\s+(?:records?|items?|rows?|results?|entries|orders?|pages?))?\b/i,
];

export interface TableExtractResult {
  tables: Array<TableData>;
  truncated: boolean;
}

export interface TableActionResultData {
  tableCount: number;
  tables?: Array<TableSummary>;
  query?: TableQueryResult;
}

function attrOf(el: Element, name: string): string {
  return typeof el.getAttribute === 'function' ? (el.getAttribute(name) || '') : '';
}

function isTableRoot(el: Element): boolean {
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'TABLE') return true;
  const role = attrOf(el, 'role').toLowerCase();
  return role === 'table' || role === 'grid';
}

function closestTableRoot(el: Element): Element | null {
  let cur: Element | null = el.parentElement;
  for (let i = 0; cur && i < 64; i++) {
    if (isTableRoot(cur)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

function isInsideTag(el: Element, stopAt: Element, tagUpper: string): boolean {
  let cur: Element | null = el.parentElement;
  for (let i = 0; cur && cur !== stopAt && i < 32; i++) {
    if ((cur.tagName || '').toUpperCase() === tagUpper) return true;
    cur = cur.parentElement;
  }
  return false;
}

function isTarkOverlay(el: Element): boolean {
  if (el.id && el.id.startsWith('tark-')) return true;
  if (attrOf(el, 'data-tark-ui') === '1') return true;
  return /\btark-/.test(attrOf(el, 'class'));
}

function isElementHidden(el: Element, win?: Window | null): boolean {
  let cur: Element | null = el;
  for (let i = 0; cur && i < 64; i++) {
    if (isTarkOverlay(cur)) return true;
    if (typeof cur.getAttribute === 'function') {
      if (cur.getAttribute('hidden') !== null) return true;
      if (cur.getAttribute('aria-hidden') === 'true') return true;
      const inline = cur.getAttribute('style') || '';
      if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(inline)) return true;
    }
    if ('style' in cur && cur.style && typeof cur.style === 'object') {
      const st = cur.style;
      if ('display' in st && st.display === 'none') return true;
      if ('visibility' in st && st.visibility === 'hidden') return true;
    }
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(cur);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      } catch {
        return false;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

interface MaskedCheck {
  masked: boolean;
  populated: boolean;
}

function isMaskedPopulated(ctrl: Element): MaskedCheck {
  const tag = (ctrl.tagName || '').toLowerCase();
  const type = tag === 'input'
    ? (attrOf(ctrl, 'type') || ('type' in ctrl && typeof ctrl.type === 'string' ? ctrl.type : '')).toLowerCase()
    : '';
  const kind = computeFieldKind(ctrl, tag, type);
  if (!kind || !MASKED_FIELD_KINDS.has(kind)) return { masked: false, populated: false };
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    const val = 'value' in ctrl && typeof ctrl.value === 'string' ? ctrl.value : attrOf(ctrl, 'value');
    return { masked: true, populated: val.trim().length > 0 };
  }
  return { masked: true, populated: (ctrl.textContent || '').trim().length > 0 };
}

function matchesControlSelector(el: Element): boolean {
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') !== null) return true;
  const role = attrOf(el, 'role').toLowerCase();
  return role === 'textbox' || role === 'combobox';
}

function extractCellText(cell: Element, doc: Document | null): string {
  const controls: Array<Element> = [];
  if (matchesControlSelector(cell)) controls.push(cell);
  if (typeof cell.querySelectorAll === 'function') {
    for (const c of Array.from(cell.querySelectorAll(CONTROL_SELECTOR))) controls.push(c);
  }
  let sawMasked = false;
  for (const ctrl of controls) {
    const check = isMaskedPopulated(ctrl);
    if (check.masked) {
      sawMasked = true;
      if (check.populated) return REDACTED_MARKER;
    }
  }
  let raw = visibleText(cell, doc).trim();
  const tagUpper = (cell.tagName || '').toUpperCase();
  if ((tagUpper === 'TD' || tagUpper === 'TH') && raw.endsWith(' |')) {
    raw = raw.slice(0, -2).trim();
  }
  if (sawMasked && !raw) return '';
  const wrapped = /^\[(?:value|selected):\s*([\s\S]*)\]$/.exec(raw);
  return wrapped ? wrapped[1].trim() : raw;
}

function adjacentSibling(el: Element, dir: -1 | 1): Element | null {
  const parent = el.parentElement;
  if (parent && parent.children) {
    const list = Array.from(parent.children);
    const idx = list.indexOf(el);
    if (idx >= 0) return list[idx + dir] ?? null;
  }
  return dir === -1
    ? ('previousElementSibling' in el ? el.previousElementSibling : null)
    : ('nextElementSibling' in el ? el.nextElementSibling : null);
}

function resolveTableLabel(tableEl: Element, doc: Document | null, index: number): string {
  if (typeof tableEl.querySelector === 'function') {
    const cap = tableEl.querySelector('caption');
    if (cap) {
      const capText = visibleText(cap, doc).trim();
      if (capText) return capText.slice(0, 120);
    }
  }
  const aria = attrOf(tableEl, 'aria-label').trim();
  if (aria) return aria.slice(0, 120);
  const labelledBy = attrOf(tableEl, 'aria-labelledby').trim();
  if (labelledBy && doc && typeof doc.getElementById === 'function') {
    const parts = labelledBy.split(/\s+/).map((id) => {
      const node = doc.getElementById(id);
      return node ? visibleText(node, doc).trim() : '';
    }).filter(Boolean);
    if (parts.length) return parts.join(' ').slice(0, 120);
  }
  let cur: Element | null = tableEl;
  for (let depth = 0; cur && depth < 3; depth++) {
    const prev = adjacentSibling(cur, -1);
    if (prev && /^H[1-6]$/.test((prev.tagName || '').toUpperCase())) {
      const h = visibleText(prev, doc).trim();
      if (h) return h.slice(0, 120);
    }
    const parent: Element | null = cur.parentElement;
    if (parent && parent.children) {
      for (const sibling of Array.from(parent.children)) {
        if (sibling === cur) break;
        if (/^H[1-6]$/.test((sibling.tagName || '').toUpperCase())) {
          const h = visibleText(sibling, doc).trim();
          if (h) return h.slice(0, 120);
        }
      }
    }
    cur = parent;
  }
  return `Table ${index}`;
}

function findPaginationHint(tableEl: Element, doc: Document | null): string | undefined {
  const candidates: Array<Element> = [];
  if (typeof tableEl.querySelector === 'function') {
    const tfoot = tableEl.querySelector('tfoot');
    if (tfoot) candidates.push(tfoot);
  }
  const pushSiblingChrome = (el: Element | null | undefined) => {
    if (!el) return;
    const prev = adjacentSibling(el, -1);
    if (prev && !isTableRoot(prev)) candidates.push(prev);
    const next = adjacentSibling(el, 1);
    if (next && !isTableRoot(next)) candidates.push(next);
  };
  pushSiblingChrome(tableEl);
  pushSiblingChrome(tableEl.parentElement);
  for (const el of candidates) {
    const text = visibleText(el, doc).replaceAll(/\s+/g, ' ').trim();
    if (!text || text.length > 300) continue;
    for (const pattern of PAGINATION_PATTERNS) {
      const match = pattern.exec(text);
      if (match) return match[0].trim();
    }
  }
  return undefined;
}

function directCellsOfRow(row: Element, isNativeTable: boolean): Array<Element> {
  const selector = isNativeTable ? 'th, td' : '[role="columnheader"], [role="cell"], [role="gridcell"]';
  const raw = typeof row.querySelectorAll === 'function' ? Array.from(row.querySelectorAll(selector)) : [];
  return raw.filter((cell) => {
    let cur = cell.parentElement;
    while (cur && cur !== row) {
      const tag = (cur.tagName || '').toUpperCase();
      const role = attrOf(cur, 'role').toLowerCase();
      if (tag === 'TR' || role === 'row') return false;
      cur = cur.parentElement;
    }
    return true;
  });
}

function isHeaderRow(row: Element, tableEl: Element, isNativeTable: boolean): boolean {
  if (isNativeTable) {
    if (isInsideTag(row, tableEl, 'THEAD')) return true;
    const cells = directCellsOfRow(row, true);
    return cells.length > 0 && cells.every((c) => (c.tagName || '').toUpperCase() === 'TH' || attrOf(c, 'role').toLowerCase() === 'columnheader');
  }
  const cells = directCellsOfRow(row, false);
  return cells.length > 0 && cells.some((c) => attrOf(c, 'role').toLowerCase() === 'columnheader');
}

export function extractTablesFromDocument(
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: Window | null = typeof window !== 'undefined' ? window : null
): TableExtractResult {
  if (!doc || typeof doc.querySelectorAll !== 'function') return { tables: [], truncated: false };
  const roots = Array.from(doc.querySelectorAll('table, [role="table"], [role="grid"]'));
  const tables: Array<TableData> = [];
  let totalRows = 0;
  let totalCells = 0;
  let truncated = false;

  for (const root of roots) {
    if (tables.length >= MAX_DOM_TABLES) {
      truncated = true;
      break;
    }
    if (isElementHidden(root, win)) continue;
    const isNative = (root.tagName || '').toUpperCase() === 'TABLE';
    const rowSelector = isNative ? 'tr' : '[role="row"]';
    const allRows = Array.from(root.querySelectorAll(rowSelector)).filter((r) => {
      if (closestTableRoot(r) !== root) return false;
      if (isNative && isInsideTag(r, root, 'TFOOT')) return false;
      return !isElementHidden(r, win);
    });
    if (allRows.length === 0) continue;

    let headerRow: Element | null = null;
    const dataRows: Array<Element> = [];
    for (const r of allRows) {
      if (isHeaderRow(r, root, isNative)) {
        headerRow = r;
      } else {
        dataRows.push(r);
      }
    }
    if (dataRows.length === 0) continue;
    if (!headerRow && dataRows.length < 2) continue;

    const extractedRows: Array<Array<string>> = [];
    let tableTruncated = false;
    let maxCols = 0;
    const rawHeaders = headerRow ? directCellsOfRow(headerRow, isNative).map((c) => extractCellText(c, doc)) : [];
    maxCols = Math.max(maxCols, rawHeaders.length);

    for (const dr of dataRows) {
      if (totalRows >= MAX_DOM_ROWS || totalCells >= MAX_DOM_CELLS) {
        truncated = true;
        tableTruncated = true;
        break;
      }
      const cells = directCellsOfRow(dr, isNative);
      if (cells.length === 0) continue;
      if (totalCells + cells.length > MAX_DOM_CELLS) {
        truncated = true;
        tableTruncated = true;
        break;
      }
      const values = cells.map((c) => extractCellText(c, doc));
      maxCols = Math.max(maxCols, values.length);
      extractedRows.push(values);
      totalRows += 1;
      totalCells += values.length;
    }

    if (extractedRows.length === 0 || maxCols === 0) continue;
    const columns: Array<string> = [];
    for (let i = 0; i < maxCols; i++) {
      const h = (rawHeaders[i] ?? '').trim();
      columns.push(h || `Col ${i + 1}`);
    }
    const paddedRows = extractedRows.map((r) => columns.map((_, i) => r[i] ?? ''));
    const index = tables.length + 1;
    const label = resolveTableLabel(root, doc, index);
    const paginationHint = findPaginationHint(root, doc);
    tables.push({
      index,
      label,
      columns,
      rows: paddedRows,
      paginationHint,
      truncated: tableTruncated || undefined,
    });
    if (tableTruncated) break;
  }

  return { tables, truncated };
}

function asFilterOp(v: JsonValue | undefined): FilterOp | null {
  switch (v) {
    case 'eq':
    case 'neq':
    case 'contains':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
    case 'empty':
    case 'not_empty':
      return v;
    default:
      return null;
  }
}

function asAggOp(v: JsonValue | undefined): AggregateOp | null {
  switch (v) {
    case 'count':
    case 'sum':
    case 'avg':
    case 'min':
    case 'max':
      return v;
    default:
      return null;
  }
}

export interface TableQueryPayload {
  action?: JsonValue;
  table?: JsonValue;
  columns?: JsonValue;
  filter?: JsonValue;
  group_by?: JsonValue;
  aggregate?: JsonValue;
  sort_by?: JsonValue;
  sort_dir?: JsonValue;
  limit?: JsonValue;
}

function queryFromPayload(payload: TableQueryPayload): TableQuery {
  const q: TableQuery = {};
  if (Array.isArray(payload.columns)) {
    q.columns = payload.columns.filter((c): c is string => typeof c === 'string' && c.trim() !== '');
  }
  if (Array.isArray(payload.filter)) {
    const filters: Array<TableFilter> = [];
    for (const item of payload.filter) {
      if (!isJsonObject(item) || typeof item.column !== 'string') continue;
      const op = asFilterOp(item.op);
      if (!op) continue;
      filters.push({
        column: item.column,
        op,
        value: typeof item.value === 'string' ? item.value : item.value !== undefined && item.value !== null ? String(item.value) : undefined,
      });
    }
    if (filters.length) q.filter = filters;
  }
  if (typeof payload.group_by === 'string' && payload.group_by.trim()) {
    q.group_by = payload.group_by.trim();
  }
  if (Array.isArray(payload.aggregate)) {
    const aggs: Array<TableAggregate> = [];
    for (const item of payload.aggregate) {
      if (!isJsonObject(item)) continue;
      const op = asAggOp(item.op);
      if (!op) continue;
      aggs.push({
        op,
        column: typeof item.column === 'string' ? item.column : undefined,
        as: typeof item.as === 'string' ? item.as : undefined,
      });
    }
    if (aggs.length) q.aggregate = aggs;
  }
  if (typeof payload.sort_by === 'string' && payload.sort_by.trim()) {
    q.sort_by = payload.sort_by.trim();
  }
  if (payload.sort_dir === 'asc' || payload.sort_dir === 'desc') {
    q.sort_dir = payload.sort_dir;
  }
  if (typeof payload.limit === 'number' && Number.isFinite(payload.limit)) {
    q.limit = payload.limit;
  }
  return q;
}

function summarizeTables(tables: Array<TableData>): Array<TableSummary> {
  return tables.map((t, i) => ({
    index: t.index ?? i + 1,
    label: t.label || `Table ${i + 1}`,
    columns: t.columns,
    loadedRows: t.rows.length,
    paginationHint: t.paginationHint,
    sampleRows: t.rows.slice(0, 2),
  }));
}

export interface TableActionOutcome {
  success: boolean;
  message?: string;
  error?: string;
  result?: TableActionResultData;
}

export function executeTableQuery(
  payload: TableQueryPayload,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: Window | null = typeof window !== 'undefined' ? window : null
): TableActionOutcome {
  const { tables, truncated } = extractTablesFromDocument(doc, win);
  if (tables.length === 0) {
    return {
      success: true,
      message: 'No data tables or grids found on this page. Use read_page instead.',
      result: { tableCount: 0 },
    };
  }

  const summaries = summarizeTables(tables);
  const rawTable = payload.table;
  const hasTableIndex = rawTable !== undefined && rawTable !== null && rawTable !== '';
  const query = queryFromPayload(payload);
  const hasQueryParams = Boolean(
    query.columns?.length
    || query.filter?.length
    || query.group_by
    || query.aggregate?.length
    || query.sort_by
  );

  let targetIndex: number;
  if (hasTableIndex) {
    const n = Number(rawTable);
    if (!Number.isInteger(n) || n < 1 || n > tables.length) {
      return {
        success: false,
        error: `Invalid table ${JSON.stringify(rawTable)}. Choose 1..${tables.length}:\n${formatTableList(summaries)}`,
      };
    }
    targetIndex = n - 1;
  } else if (tables.length === 1) {
    targetIndex = 0;
  } else if (hasQueryParams) {
    return {
      success: false,
      error: `This page has ${tables.length} tables. Pass table (1..${tables.length}) so the query targets the right one:\n${formatTableList(summaries)}`,
    };
  } else {
    return {
      success: true,
      message: `${formatTableList(summaries)}${truncated ? '\n[DOM scan truncated at limit]' : ''}`,
      result: { tableCount: tables.length, tables: summaries },
    };
  }

  const target = tables[targetIndex];
  const result = runTableQuery({ ...target, truncated: target.truncated || truncated }, query);
  if (result.error) {
    return { success: false, error: result.error };
  }
  return {
    success: true,
    message: formatTableQuery(result),
    result: { tableCount: tables.length, query: result },
  };
}
