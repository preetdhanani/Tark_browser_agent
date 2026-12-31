import { compareValues, parseDateValue, parseNumericValue, roundAggregate } from './tableValues.ts';
import type { AggregateOp, FilterOp } from './tableValues.ts';

export interface TableData {
  index?: number;
  label?: string;
  columns: Array<string>;
  rows: Array<Array<string>>;
  paginationHint?: string;
  truncated?: boolean;
}

export interface TableSummary {
  index: number;
  label: string;
  columns: Array<string>;
  loadedRows: number;
  paginationHint?: string;
  sampleRows: Array<Array<string>>;
}

export interface TableFilter {
  column: string;
  op: FilterOp;
  value?: string;
}

export interface TableAggregate {
  op: AggregateOp;
  column?: string;
  as?: string;
}

export interface TableQuery {
  columns?: Array<string>;
  filter?: Array<TableFilter>;
  group_by?: string;
  aggregate?: Array<TableAggregate>;
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  limit?: number;
}

export interface TableQueryResult {
  label?: string;
  columns: Array<string>;
  rows: Array<Array<string>>;
  totalRows: number;
  matchedRows: number;
  shownRows: number;
  paginationHint?: string;
  truncated?: boolean;
  error?: string;
}

type ColResolution = { ok: true; index: number } | { ok: false; error: string };

function resolveColumn(columns: Array<string>, requested: string): ColResolution {
  const req = requested.trim();
  if (!req) return { ok: false, error: `Column name cannot be empty. Available columns: ${columns.join(', ')}` };
  const exact: Array<number> = [];
  const ci: Array<number> = [];
  const lower = req.toLowerCase();
  for (let i = 0; i < columns.length; i++) {
    if (columns[i] === req) exact.push(i);
    if (columns[i].trim().toLowerCase() === lower) ci.push(i);
  }
  if (exact.length === 1) return { ok: true, index: exact[0] };
  if (exact.length > 1) return { ok: false, error: `Ambiguous column "${req}". Available columns: ${columns.join(', ')}` };
  if (ci.length === 1) return { ok: true, index: ci[0] };
  if (ci.length > 1) {
    const matched = ci.map((i) => columns[i]).join(', ');
    return { ok: false, error: `Ambiguous column "${req}" (matches ${matched}). Available columns: ${columns.join(', ')}` };
  }
  return { ok: false, error: `Unknown column "${req}". Available columns: ${columns.join(', ')}` };
}

function valuesEqual(cell: string, val: string): boolean {
  const nc = parseNumericValue(cell);
  const nv = parseNumericValue(val);
  if (nc !== null && nv !== null) return nc === nv;
  const dc = parseDateValue(cell);
  const dv = parseDateValue(val);
  if (dc !== null && dv !== null) return dc === dv;
  return cell.trim().toLowerCase() === val.trim().toLowerCase();
}

function matchesFilter(cell: string, op: FilterOp, val: string): boolean {
  if (op === 'empty') return cell.trim() === '';
  if (op === 'not_empty') return cell.trim() !== '';
  if (op === 'eq') return valuesEqual(cell, val);
  if (op === 'neq') return !valuesEqual(cell, val);
  if (op === 'contains') return cell.toLowerCase().includes(val.toLowerCase());
  if (cell.trim() === '') return false;
  const nv = parseNumericValue(val);
  const nc = parseNumericValue(cell);
  if (nv !== null) {
    if (nc === null) return false;
    return op === 'gt' ? nc > nv : op === 'gte' ? nc >= nv : op === 'lt' ? nc < nv : nc <= nv;
  }
  const dv = parseDateValue(val);
  const dc = parseDateValue(cell);
  if (dv !== null) {
    if (dc === null) return false;
    return op === 'gt' ? dc > dv : op === 'gte' ? dc >= dv : op === 'lt' ? dc < dv : dc <= dv;
  }
  const cmp = compareValues(cell, val);
  return op === 'gt' ? cmp > 0 : op === 'gte' ? cmp >= 0 : op === 'lt' ? cmp < 0 : cmp <= 0;
}

function computeAggCell(groupRows: Array<Array<string>>, op: AggregateOp, colIdx: number | null): string {
  if (op === 'count') {
    if (colIdx === null) return String(groupRows.length);
    let count = 0;
    for (const r of groupRows) if ((r[colIdx] ?? '').trim() !== '') count++;
    return String(count);
  }
  if (colIdx === null) return '';
  if (op === 'sum' || op === 'avg') {
    let total = 0;
    let count = 0;
    for (const r of groupRows) {
      const n = parseNumericValue(r[colIdx] ?? '');
      if (n !== null) {
        total += n;
        count++;
      }
    }
    if (op === 'sum') return String(roundAggregate(total));
    return count > 0 ? String(roundAggregate(total / count)) : '';
  }
  let best: string | null = null;
  for (const r of groupRows) {
    const cell = (r[colIdx] ?? '').trim();
    if (!cell) continue;
    if (best === null) {
      best = r[colIdx] ?? '';
      continue;
    }
    const cmp = compareValues(r[colIdx] ?? '', best);
    if ((op === 'min' && cmp < 0) || (op === 'max' && cmp > 0)) best = r[colIdx] ?? '';
  }
  return best ?? '';
}

function errorResult(data: TableData, error: string): TableQueryResult {
  return {
    label: data.label,
    columns: data.columns,
    rows: [],
    totalRows: data.rows.length,
    matchedRows: 0,
    shownRows: 0,
    paginationHint: data.paginationHint,
    truncated: data.truncated,
    error,
  };
}

export function runTableQuery(data: TableData, query: TableQuery = {}): TableQueryResult {
  let activeCols = [...data.columns];
  let rows = data.rows.map((r) => activeCols.map((_, i) => r[i] ?? ''));

  for (const f of query.filter ?? []) {
    const res = resolveColumn(activeCols, f.column);
    if (!res.ok) return errorResult(data, res.error);
    const val = f.value ?? '';
    rows = rows.filter((r) => matchesFilter(r[res.index] ?? '', f.op, val));
  }

  const defaultAgg: Array<TableAggregate> = [{ op: 'count', as: 'count' }];
  const aggs = query.aggregate && query.aggregate.length > 0
    ? query.aggregate
    : query.group_by
      ? defaultAgg
      : [];

  if (aggs.length > 0) {
    let groupIdx: number | null = null;
    if (query.group_by) {
      const res = resolveColumn(activeCols, query.group_by);
      if (!res.ok) return errorResult(data, res.error);
      groupIdx = res.index;
    }
    const resolvedAggs: Array<{ op: AggregateOp; colIdx: number | null; name: string }> = [];
    for (const agg of aggs) {
      let colIdx: number | null = null;
      let colName = '';
      if (agg.column) {
        const res = resolveColumn(activeCols, agg.column);
        if (!res.ok) return errorResult(data, res.error);
        colIdx = res.index;
        colName = activeCols[colIdx];
      } else if (agg.op !== 'count') {
        return errorResult(data, `Aggregate "${agg.op}" requires a column.`);
      }
      const name = agg.as && agg.as.trim() ? agg.as.trim() : colName ? `${agg.op}(${colName})` : agg.op;
      resolvedAggs.push({ op: agg.op, colIdx, name });
    }

    const nextCols = groupIdx !== null
      ? [activeCols[groupIdx], ...resolvedAggs.map((a) => a.name)]
      : resolvedAggs.map((a) => a.name);

    if (groupIdx !== null) {
      const groups = new Map<string, Array<Array<string>>>();
      for (const r of rows) {
        const key = r[groupIdx] ?? '';
        const bucket = groups.get(key);
        if (bucket) bucket.push(r);
        else groups.set(key, [r]);
      }
      rows = Array.from(groups.entries()).map(([key, bucket]) => [
        key,
        ...resolvedAggs.map((a) => computeAggCell(bucket, a.op, a.colIdx)),
      ]);
    } else {
      rows = [resolvedAggs.map((a) => computeAggCell(rows, a.op, a.colIdx))];
    }
    activeCols = nextCols;
  }

  if (query.sort_by) {
    const res = resolveColumn(activeCols, query.sort_by);
    if (!res.ok) return errorResult(data, res.error);
    const dir = query.sort_dir === 'desc' ? -1 : 1;
    const idx = res.index;
    rows = [...rows].sort((ra, rb) => {
      const a = ra[idx] ?? '';
      const b = rb[idx] ?? '';
      if (a.trim() === '' && b.trim() === '') return 0;
      if (a.trim() === '') return 1;
      if (b.trim() === '') return -1;
      return compareValues(a, b) * dir;
    });
  }

  if (query.columns && query.columns.length > 0) {
    const indices: Array<number> = [];
    for (const col of query.columns) {
      const res = resolveColumn(activeCols, col);
      if (!res.ok) return errorResult(data, res.error);
      indices.push(res.index);
    }
    activeCols = indices.map((i) => activeCols[i]);
    rows = rows.map((r) => indices.map((i) => r[i] ?? ''));
  }

  const rawLimit = query.limit ?? 25;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 25;
  const matchedRows = rows.length;
  const sliced = rows.slice(0, limit);

  return {
    label: data.label,
    columns: activeCols,
    rows: sliced,
    totalRows: data.rows.length,
    matchedRows,
    shownRows: sliced.length,
    paginationHint: data.paginationHint,
    truncated: data.truncated,
  };
}

function escapePipeCell(val: string): string {
  return val.replaceAll(/\s*\n+\s*/g, ' ').replaceAll('|', String.raw`\|`);
}

export function formatTableQuery(result: TableQueryResult): string {
  if (result.error) return `Error: ${result.error}`;
  const labelPart = result.label ? ` "${result.label}"` : '';
  const rowWord = result.matchedRows === 1 ? 'row' : 'rows';
  const truncPart = result.truncated ? ' [DOM scan truncated at limit]' : '';
  const pagePart = result.paginationHint ? ` | Pagination: ${result.paginationHint}` : '';
  const head = `Table${labelPart}: showing ${result.shownRows} of ${result.matchedRows} matched ${rowWord} (${result.totalRows} loaded)${truncPart}${pagePart}`;
  if (result.columns.length === 0) return head;
  const lines = [
    head,
    `| ${result.columns.map(escapePipeCell).join(' | ')} |`,
    `| ${result.columns.map(() => '---').join(' | ')} |`,
  ];
  if (result.rows.length === 0) {
    lines.push('(no matching rows)');
  } else {
    for (const row of result.rows) {
      lines.push(`| ${row.map((c) => escapePipeCell(c ?? '')).join(' | ')} |`);
    }
  }
  return lines.join('\n');
}

export function formatTableList(tables: Array<TableSummary>): string {
  const lines = [`Found ${tables.length} tables on this page. Specify table (1-${tables.length}) to query one:`];
  for (const t of tables) {
    const rowWord = t.loadedRows === 1 ? 'row' : 'rows';
    const pagePart = t.paginationHint ? ` (${t.paginationHint})` : '';
    lines.push(
      `[${t.index}] "${t.label}" - ${t.loadedRows} loaded ${rowWord}${pagePart}`,
      `  Columns: ${t.columns.join(', ')}`
    );
    for (const sample of t.sampleRows.slice(0, 2)) {
      lines.push(`  Sample: [${sample.map(escapePipeCell).join(' | ')}]`);
    }
  }
  return lines.join('\n');
}
