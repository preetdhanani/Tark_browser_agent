import { isJsonObject } from '../../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../../shared/json.ts';
import { formatTableQuery, runTableQuery } from '../../../shared/tableQuery.ts';
import type { TableAggregate, TableData, TableFilter, TableQuery } from '../../../shared/tableQuery.ts';
import type { AggregateOp, FilterOp } from '../../../shared/tableValues.ts';
import { sourceOf, wrapUntrusted } from '../untrusted.ts';
import type { ToolHandler } from './types.ts';

const FILTER_OPS = new Set<string>(['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'empty', 'not_empty']);
const AGG_OPS = new Set<string>(['count', 'sum', 'avg', 'min', 'max']);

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

function formatSavedCell(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function buildSavedTable(records: Array<JsonObject>): TableData {
  const columns: Array<string> = [];
  for (const r of records) {
    for (const k of Object.keys(r)) {
      if (!columns.includes(k)) columns.push(k);
    }
  }
  const rows = records.map((r) => columns.map((c) => formatSavedCell(r[c])));
  return { index: 1, label: 'Saved records', columns, rows };
}

function parseQueryArgs(args: JsonObject): { ok: true; source: 'page' | 'saved'; table?: number; query: TableQuery } | { ok: false; error: string } {
  const rawSource = args.source;
  if (rawSource !== undefined && rawSource !== 'page' && rawSource !== 'saved') {
    return { ok: false, error: `Error: source must be "page" or "saved", got ${JSON.stringify(rawSource)}.` };
  }
  const source = rawSource === 'saved' ? 'saved' : 'page';

  let table: number | undefined;
  if (args.table !== undefined && args.table !== null) {
    const n = Number(args.table);
    if (!Number.isInteger(n) || n < 1) {
      return { ok: false, error: `Error: table must be a positive integer from 1 up, got ${JSON.stringify(args.table)}.` };
    }
    table = n;
  }

  const query: TableQuery = {};
  if (args.columns !== undefined && args.columns !== null) {
    if (!Array.isArray(args.columns)) {
      return { ok: false, error: 'Error: columns must be an array of non-empty column names.' };
    }
    const cols: Array<string> = [];
    for (const c of args.columns) {
      if (typeof c !== 'string' || !c.trim()) {
        return { ok: false, error: 'Error: columns must be an array of non-empty column names.' };
      }
      cols.push(c.trim());
    }
    query.columns = cols;
  }

  if (args.filter !== undefined && args.filter !== null) {
    if (!Array.isArray(args.filter)) return { ok: false, error: 'Error: filter must be an array of { column, op, value }.' };
    const filters: Array<TableFilter> = [];
    for (const item of args.filter) {
      if (!isJsonObject(item) || typeof item.column !== 'string' || !item.column.trim()) {
        return { ok: false, error: 'Error: every filter item needs a non-empty column string.' };
      }
      const op = asFilterOp(item.op);
      if (!op || !FILTER_OPS.has(op)) {
        return { ok: false, error: `Error: unsupported filter op ${JSON.stringify(item.op)}.` };
      }
      if (op !== 'empty' && op !== 'not_empty' && (item.value === undefined || item.value === null)) {
        return { ok: false, error: `Error: filter op "${op}" requires a value.` };
      }
      filters.push({
        column: item.column,
        op,
        value: typeof item.value === 'string' ? item.value : item.value !== undefined && item.value !== null ? String(item.value) : undefined,
      });
    }
    if (filters.length) query.filter = filters;
  }

  if (args.group_by !== undefined && args.group_by !== null) {
    if (typeof args.group_by !== 'string' || !args.group_by.trim()) {
      return { ok: false, error: 'Error: group_by must be a non-empty column name.' };
    }
    query.group_by = args.group_by.trim();
  }

  if (args.aggregate !== undefined && args.aggregate !== null) {
    if (!Array.isArray(args.aggregate)) return { ok: false, error: 'Error: aggregate must be an array of { op, column, as }.' };
    const aggs: Array<TableAggregate> = [];
    for (const item of args.aggregate) {
      if (!isJsonObject(item)) return { ok: false, error: 'Error: every aggregate item must be an object.' };
      const op = asAggOp(item.op);
      if (!op || !AGG_OPS.has(op)) {
        return { ok: false, error: `Error: unsupported aggregate op ${JSON.stringify(item.op)}.` };
      }
      if (op !== 'count' && (typeof item.column !== 'string' || !item.column.trim())) {
        return { ok: false, error: `Error: aggregate "${op}" requires a column.` };
      }
      aggs.push({
        op,
        column: typeof item.column === 'string' ? item.column.trim() : undefined,
        as: typeof item.as === 'string' ? item.as.trim() : undefined,
      });
    }
    if (aggs.length) query.aggregate = aggs;
  }

  if (args.sort_by !== undefined && args.sort_by !== null) {
    if (typeof args.sort_by !== 'string' || !args.sort_by.trim()) {
      return { ok: false, error: 'Error: sort_by must be a non-empty column name.' };
    }
    query.sort_by = args.sort_by.trim();
  }

  if (args.sort_dir !== undefined && args.sort_dir !== null) {
    if (args.sort_dir !== 'asc' && args.sort_dir !== 'desc') {
      return { ok: false, error: `Error: sort_dir must be "asc" or "desc", got ${JSON.stringify(args.sort_dir)}.` };
    }
    query.sort_dir = args.sort_dir;
  }

  if (args.limit !== undefined && args.limit !== null) {
    const lim = Number(args.limit);
    if (!Number.isInteger(lim) || lim < 1) {
      return { ok: false, error: `Error: limit must be a positive integer, got ${JSON.stringify(args.limit)}.` };
    }
    query.limit = lim;
  }

  return { ok: true, source, table, query };
}

export const queryTable: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const parsed = parseQueryArgs(args);
  if (!parsed.ok) return { text: parsed.error, isError: true };

  if (parsed.source === 'saved') {
    const records = ctx.savedRecords();
    if (!records.length) {
      return { text: 'No records saved with save_data yet in this run.' };
    }
    const result = runTableQuery(buildSavedTable(records), parsed.query);
    if (result.error) return { text: `Error: ${result.error}`, isError: true };
    return { text: formatTableQuery(result) };
  }

  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;

  const actionPayload: JsonObject = { action: 'query_table' };
  if (parsed.table !== undefined) actionPayload.table = parsed.table;
  if (parsed.query.columns) actionPayload.columns = parsed.query.columns;
  if (parsed.query.filter) {
    actionPayload.filter = parsed.query.filter.map((f) => {
      const item: JsonObject = { column: f.column, op: f.op };
      if (f.value !== undefined) item.value = f.value;
      return item;
    });
  }
  if (parsed.query.group_by) actionPayload.group_by = parsed.query.group_by;
  if (parsed.query.aggregate) {
    actionPayload.aggregate = parsed.query.aggregate.map((a) => {
      const item: JsonObject = { op: a.op };
      if (a.column !== undefined) item.column = a.column;
      if (a.as !== undefined) item.as = a.as;
      return item;
    });
  }
  if (parsed.query.sort_by) actionPayload.sort_by = parsed.query.sort_by;
  if (parsed.query.sort_dir) actionPayload.sort_dir = parsed.query.sort_dir;
  if (parsed.query.limit !== undefined) actionPayload.limit = parsed.query.limit;

  const outcome = await ctx.run(tabId, actionPayload, rt);
  if (!outcome.ok) return outcome.result;
  const body = outcome.exec?.message || '';
  const resultObj = isJsonObject(outcome.exec?.result) ? outcome.exec.result : null;
  if (resultObj && resultObj.tableCount === 0) {
    return { text: body || 'No data tables or grids found on this page. Use read_page instead.' };
  }
  const url = (await rt.browser.tabInfo(tabId).catch(() => null))?.url || '';
  return { text: wrapUntrusted(sourceOf(url), body) };
};
