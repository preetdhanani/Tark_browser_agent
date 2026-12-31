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
const NON_FILTER_INPUT_TYPES = new Set(['checkbox', 'radio', 'hidden', 'button', 'submit', 'reset', 'image']);
const MAX_SPAN_COLS = 1000;
const MAX_PAGER_TEXT_LEN = 4000;
const MAX_PAGER_ANCESTOR_DEPTH = 4;
const PAGINATION_PATTERNS: Array<RegExp> = [
  /\b\d[\d,]*\s+(?:records?|items?|rows?|results?|entries)\s+found\b/i,
  /\bshowing\s+\d[\d,]*\s*(?:to|[-–])\s*\d[\d,]*\s+of\s+\d[\d,]*(?:\s+(?:records?|items?|rows?|results?|entries|orders?|pages?|products?|customers?|users?|matches?))?\b/i,
  /(?<!\b(?:steps?|lines?|chapters?|sections?|parts?|phases?|days?|weeks?|months?|years?)\s+)\b\d[\d,]*\s*[-–]\s*\d[\d,]*\s+of\s+\d[\d,]*(?:\s+(?:records?|items?|rows?|results?|entries|orders?|pages?|products?|customers?|users?|matches?))?\b/i,
  /\bpage\s+\d[\d,]*\s+of\s+\d[\d,]*\b/i,
  /\[value:\s*\d[\d,]*\]\s*of\s+\d[\d,]*\b/i,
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

function matchPaginationText(el: Element, doc: Document | null): string | undefined {
  const raw = visibleText(el, doc).replaceAll(/\s+/g, ' ').trim();
  if (!raw || raw.length > MAX_PAGER_TEXT_LEN) return undefined;
  const text = raw.replaceAll(/([a-z\d])([A-Z])/g, '$1 $2');
  for (const pattern of PAGINATION_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0].trim();
  }
  return undefined;
}

function isDescendantOf(el: Element, ancestor: Element): boolean {
  let cur: Element | null = el.parentElement;
  for (let i = 0; cur && i < 64; i++) {
    if (cur === ancestor) return true;
    cur = cur.parentElement;
  }
  return false;
}

function containsOtherDataTable(el: Element, dataTableRoots: ReadonlySet<Element>, self: Element): boolean {
  if (el !== self && dataTableRoots.has(el)) return true;
  if (typeof el.querySelectorAll !== 'function') return false;
  for (const nested of Array.from(el.querySelectorAll('table, [role="table"], [role="grid"]'))) {
    if (nested !== self && !isDescendantOf(nested, self) && dataTableRoots.has(nested)) return true;
  }
  return false;
}

function findPaginationHint(
  tableEl: Element,
  doc: Document | null,
  win: Window | null,
  dataTableRoots: ReadonlySet<Element>
): string | undefined {
  if (typeof tableEl.querySelectorAll === 'function') {
    for (const tfoot of Array.from(tableEl.querySelectorAll('tfoot'))) {
      if (closestTableRoot(tfoot) !== tableEl || isElementHidden(tfoot, win)) continue;
      const hint = matchPaginationText(tfoot, doc);
      if (hint) return hint;
    }
  }
  let cur: Element | null = tableEl;
  for (let depth = 0; cur && depth < MAX_PAGER_ANCESTOR_DEPTH; depth++) {
    const curTag = (cur.tagName || '').toUpperCase();
    if (curTag === 'BODY' || curTag === 'HTML') break;
    const parent: Element | null = cur.parentElement;
    if (!parent) break;
    if (parent.children) {
      const siblings = Array.from(parent.children);
      const idx = siblings.indexOf(cur);
      if (idx >= 0) {
        let stopPrev = false;
        let stopNext = false;
        for (let dist = 1; !stopPrev || !stopNext; dist++) {
          const prev = idx - dist >= 0 ? siblings[idx - dist] : null;
          const next = idx + dist < siblings.length ? siblings[idx + dist] : null;
          if (!prev) stopPrev = true;
          if (!next) stopNext = true;
          if (!stopPrev && prev) {
            if (containsOtherDataTable(prev, dataTableRoots, tableEl)) {
              stopPrev = true;
            } else if (!isElementHidden(prev, win)) {
              const hint = matchPaginationText(prev, doc);
              if (hint) return hint;
            }
          }
          if (!stopNext && next) {
            if (containsOtherDataTable(next, dataTableRoots, tableEl)) {
              stopNext = true;
            } else if (!isElementHidden(next, win)) {
              const hint = matchPaginationText(next, doc);
              if (hint) return hint;
            }
          }
        }
      }
    } else {
      const dirs: Array<-1 | 1> = [-1, 1];
      for (const dir of dirs) {
        const sib = adjacentSibling(cur, dir);
        if (!sib || containsOtherDataTable(sib, dataTableRoots, tableEl) || isElementHidden(sib, win)) continue;
        const hint = matchPaginationText(sib, doc);
        if (hint) return hint;
      }
    }
    const parentTag = (parent.tagName || '').toUpperCase();
    if (parentTag === 'BODY' || parentTag === 'HTML' || containsOtherDataTable(parent, dataTableRoots, tableEl)) break;
    cur = parent;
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

function isHeaderCell(cell: Element): boolean {
  return (cell.tagName || '').toUpperCase() === 'TH' || attrOf(cell, 'role').toLowerCase() === 'columnheader';
}

function isAllHeaderCells(row: Element, isNativeTable: boolean): boolean {
  const cells = directCellsOfRow(row, isNativeTable);
  if (cells.length === 0) return false;
  return isNativeTable ? cells.every(isHeaderCell) : cells.some(isHeaderCell);
}

function rowGroupOf(row: Element, root: Element): Element {
  let cur: Element | null = row.parentElement;
  for (let i = 0; cur && cur !== root && i < 32; i++) {
    const tag = (cur.tagName || '').toUpperCase();
    const role = attrOf(cur, 'role').toLowerCase();
    if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT' || role === 'rowgroup') return cur;
    cur = cur.parentElement;
  }
  return root;
}

function groupRowsByRowGroup(rows: Array<Element>, root: Element): Array<Array<Element>> {
  const groups: Array<{ key: Element; rows: Array<Element> }> = [];
  for (const row of rows) {
    const key = rowGroupOf(row, root);
    const prev = groups.at(-1);
    if (prev && prev.key === key) prev.rows.push(row);
    else groups.push({ key, rows: [row] });
  }
  return groups.map((g) => g.rows);
}

function parseSpanAttr(cell: Element, name: string, zeroValue: number): number {
  const match = /^\s*(\d+)/.exec(attrOf(cell, name));
  if (!match) return 1;
  const parsed = Number(match[1]);
  if (!Number.isFinite(parsed) || parsed === 0) return zeroValue;
  return parsed;
}

function isFilterControl(el: Element): boolean {
  if (!matchesControlSelector(el)) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag !== 'input') return true;
  const type = (attrOf(el, 'type') || ('type' in el && typeof el.type === 'string' ? el.type : '')).toLowerCase();
  return !NON_FILTER_INPUT_TYPES.has(type);
}

function rowHasFilterControl(row: Element, isNative: boolean): boolean {
  return directCellsOfRow(row, isNative).some((cell) => {
    if (isFilterControl(cell)) return true;
    if (typeof cell.querySelectorAll !== 'function') return false;
    return Array.from(cell.querySelectorAll(CONTROL_SELECTOR)).some(isFilterControl);
  });
}

interface PartitionedTableRows {
  headerRows: Array<Element>;
  dataRows: Array<Element>;
}

function partitionTableRows(allRows: Array<Element>, root: Element, isNative: boolean): PartitionedTableRows {
  if (isNative) {
    const theadRows = allRows.filter((r) => isInsideTag(r, root, 'THEAD'));
    if (theadRows.length > 0) {
      const dataRows = allRows.filter((r) => !isInsideTag(r, root, 'THEAD'));
      return { headerRows: theadRows, dataRows };
    }
  }
  const headerRows: Array<Element> = [];
  const dataRows: Array<Element> = [];
  let seenData = false;
  for (const row of allRows) {
    if (!seenData && isAllHeaderCells(row, isNative)) {
      headerRows.push(row);
    } else {
      seenData = true;
      dataRows.push(row);
    }
  }
  return { headerRows, dataRows };
}

interface HeaderSlot {
  id: number;
  text: string;
  colCont: boolean;
  ignored: boolean;
}

function buildHeaderLabels(headerRows: Array<Element>, root: Element, isNative: boolean, doc: Document | null): Array<string> {
  if (headerRows.length === 0) return [];
  const rowFlags = headerRows.map((row) => isNative && rowHasFilterControl(row, true));
  const hasNonControlRow = rowFlags.some((flagged) => !flagged);
  const ignoredRowSet = new Set<Element>();
  if (hasNonControlRow) {
    for (let i = 0; i < headerRows.length; i++) {
      if (rowFlags[i]) ignoredRowSet.add(headerRows[i]);
    }
  }
  const groups = groupRowsByRowGroup(headerRows, root);
  const allGridRows: Array<Array<HeaderSlot | undefined>> = [];
  let maxCols = 0;
  let nextId = 1;
  let allocatedSlots = 0;

  for (const group of groups) {
    const grid: Array<Array<HeaderSlot | undefined>> = group.map(() => []);
    for (let r = 0; r < group.length; r++) {
      const cells = directCellsOfRow(group[r], isNative);
      const ignored = ignoredRowSet.has(group[r]);
      let col = 0;
      for (const cell of cells) {
        while (grid[r][col] !== undefined) col += 1;
        const rawRowSpan = isNative ? parseSpanAttr(cell, 'rowspan', 0) : 1;
        const rowSpan = rawRowSpan === 0 ? group.length - r : Math.min(rawRowSpan, group.length - r);
        const colSpan = isNative ? Math.min(parseSpanAttr(cell, 'colspan', 1), MAX_SPAN_COLS) : 1;
        if (rowSpan * colSpan > MAX_DOM_CELLS - allocatedSlots) break;
        const text = ignored ? '' : extractCellText(cell, doc).trim();
        const id = nextId;
        nextId += 1;
        for (let dr = 0; dr < rowSpan; dr++) {
          for (let dc = 0; dc < colSpan; dc++) {
            if (grid[r + dr][col + dc] === undefined) {
              grid[r + dr][col + dc] = { id, text, colCont: dc > 0, ignored };
              allocatedSlots += 1;
            }
          }
        }
        col += colSpan;
        maxCols = Math.max(maxCols, col);
      }
      maxCols = Math.max(maxCols, grid[r].length);
    }
    for (const row of grid) allGridRows.push(row);
  }

  const labels: Array<string> = [];
  for (let c = 0; c < maxCols; c++) {
    const seen = new Set<number>();
    const slots: Array<HeaderSlot> = [];
    for (const row of allGridRows) {
      const slot = row[c];
      if (!slot || slot.ignored || seen.has(slot.id)) continue;
      seen.add(slot.id);
      slots.push(slot);
    }
    const hasDirect = slots.some((s) => !s.colCont && s.text !== '');
    if (!hasDirect) {
      labels.push('');
      continue;
    }
    const parts: Array<string> = [];
    for (const slot of slots) {
      if (!slot.text) continue;
      const prev = parts.at(-1);
      if (prev && prev.toLowerCase() === slot.text.toLowerCase()) continue;
      parts.push(slot.text);
    }
    labels.push(parts.join(' '));
  }
  return labels;
}

export function extractTablesFromDocument(
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: Window | null = typeof window !== 'undefined' ? window : null
): TableExtractResult {
  if (!doc || typeof doc.querySelectorAll !== 'function') return { tables: [], truncated: false };
  const roots = Array.from(doc.querySelectorAll('table, [role="table"], [role="grid"]'));
  const pending: Array<{ root: Element; data: TableData }> = [];
  const dataTableRoots = new Set<Element>();
  let totalRows = 0;
  let totalCells = 0;
  let truncated = false;

  for (const root of roots) {
    if (pending.length >= MAX_DOM_TABLES) {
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

    const { headerRows, dataRows } = partitionTableRows(allRows, root, isNative);
    if (dataRows.length === 0) continue;
    if (headerRows.length === 0 && dataRows.length < 2) continue;

    const rawHeaders = buildHeaderLabels(headerRows, root, isNative, doc);
    const extractedRows: Array<Array<string>> = [];
    let tableTruncated = false;
    let maxCols = rawHeaders.length;
    const baseTotalCells = totalCells;
    let allocatedSlots = totalCells;
    const dataGroups = groupRowsByRowGroup(dataRows, root);

    for (const group of dataGroups) {
      const cellsByRow = group.map((r) => directCellsOfRow(r, isNative));
      const grid: Array<Array<string | undefined>> = group.map(() => []);
      for (let r = 0; r < group.length; r++) {
        if (totalRows >= MAX_DOM_ROWS || totalCells >= MAX_DOM_CELLS) {
          truncated = true;
          tableTruncated = true;
          break;
        }
        const cells = cellsByRow[r];
        if (cells.length === 0 && grid[r].length === 0) continue;
        let col = 0;
        for (const cell of cells) {
          while (grid[r][col] !== undefined) col += 1;
          const rawRowSpan = isNative ? parseSpanAttr(cell, 'rowspan', 0) : 1;
          const maxRowSpan = Math.min(group.length - r, MAX_DOM_ROWS - totalRows);
          const rowSpan = rawRowSpan === 0 ? maxRowSpan : Math.min(rawRowSpan, maxRowSpan);
          const colSpan = isNative ? Math.min(parseSpanAttr(cell, 'colspan', 1), MAX_SPAN_COLS) : 1;
          if (rowSpan * colSpan > MAX_DOM_CELLS - allocatedSlots) {
            truncated = true;
            tableTruncated = true;
            break;
          }
          const text = extractCellText(cell, doc);
          for (let dr = 0; dr < rowSpan; dr++) {
            for (let dc = 0; dc < colSpan; dc++) {
              if (grid[r + dr][col + dc] === undefined) {
                grid[r + dr][col + dc] = dc === 0 ? text : '';
                allocatedSlots += 1;
              }
            }
          }
          col += colSpan;
        }
        if (tableTruncated) break;
        const rowWidth = grid[r].length;
        const nextMaxCols = Math.max(maxCols, rowWidth);
        if (nextMaxCols * (extractedRows.length + 1) > MAX_DOM_CELLS - baseTotalCells) {
          truncated = true;
          tableTruncated = true;
          break;
        }
        const values = Array.from({ length: rowWidth }, (_, i) => grid[r][i] ?? '');
        maxCols = nextMaxCols;
        extractedRows.push(values);
        totalRows += 1;
        totalCells = baseTotalCells + extractedRows.length * maxCols;
      }
      if (tableTruncated) break;
    }

    if (extractedRows.length === 0 || maxCols === 0) {
      if (tableTruncated) break;
      continue;
    }
    const columns: Array<string> = [];
    for (let i = 0; i < maxCols; i++) {
      const h = (rawHeaders[i] ?? '').trim();
      columns.push(h || `Col ${i + 1}`);
    }
    const paddedRows = extractedRows.map((r) => columns.map((_, i) => r[i] ?? ''));
    const index = pending.length + 1;
    const label = resolveTableLabel(root, doc, index);
    pending.push({
      root,
      data: {
        index,
        label,
        columns,
        rows: paddedRows,
        truncated: tableTruncated || undefined,
      },
    });
    dataTableRoots.add(root);
    if (tableTruncated) break;
  }

  const tables = pending.map(({ root, data }) => ({
    ...data,
    paginationHint: findPaginationHint(root, doc, win, dataTableRoots),
  }));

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
