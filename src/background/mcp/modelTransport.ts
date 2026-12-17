import { coordinateWords } from '../llm/coordinates.ts';
import type { CoordinateSpace } from '../llm/coordinates.ts';
import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import type { ToolDef } from './tools.ts';
import type { FinishFile } from './historyEntries.ts';

export const PROVIDER_RETRY_DELAYS_MS = [2000, 6000, 15_000, 30_000];

export const RECORDS_MAX = 500;
export const RECORDS_MAX_CHARS = 200_000;

export const FILES_MAX = 3;
export const FILES_MAX_CHARS = 20_000;

const FILE_NAME = /^[A-Za-z0-9][\w\- .]{0,79}\.(json|csv|tsv|md|txt|xml|yaml|yml)$/i;

export interface ErrorShape {
  tark?: string;
  name?: string;
  status?: number | string;
  message?: string;
  kind?: string;
  retryAfterMs?: number;
}

export function readErrorShape(err: unknown): ErrorShape {
  if (!err || typeof err !== 'object') return {};
  const out: ErrorShape = {};
  if ('tark' in err && typeof err.tark === 'string') out.tark = err.tark;
  if ('name' in err && typeof err.name === 'string') out.name = err.name;
  if ('status' in err && (typeof err.status === 'number' || typeof err.status === 'string')) out.status = err.status;
  if ('message' in err && typeof err.message === 'string') out.message = err.message;
  if ('kind' in err && typeof err.kind === 'string') out.kind = err.kind;
  if ('retryAfterMs' in err && typeof err.retryAfterMs === 'number') out.retryAfterMs = err.retryAfterMs;
  return out;
}

export function isTransientProviderError(err: unknown): boolean {
  const info = readErrorShape(err);
  if (!err || info.tark === 'user' || info.name === 'AbortError' || info.name === 'ProviderTimeoutError') return false;
  const status = Number(info.status);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  return info.name === 'TypeError' && /fetch|network/i.test(String(info.message || ''));
}

export function normalizeToolName(rawName: string, allowedNames: ReadonlyArray<string>): string {
  const trimmed = String(rawName ?? '').trim();
  if (!trimmed) return rawName;
  if (allowedNames.includes(trimmed)) return trimmed;
  const stripped = trimmed.replace(/^(?:functions|default_api)\./, '');
  return allowedNames.includes(stripped) ? stripped : rawName;
}

export function clickToolFor(tool: ToolDef, space: CoordinateSpace): ToolDef {
  if (space === 'pixels') return tool;
  const words = coordinateWords(space);
  const base = tool.description.replace(/pixel coordinates[^.]*\./i, 'a point of the last take_screenshot picture.');
  return {
    ...tool,
    description: `${base} ${words.rule}.`,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        x: { type: 'number', description: words.x },
        y: { type: 'number', description: words.y }
      }
    }
  };
}

export function looksLikeImageRejection(message: string): boolean {
  if (!message) return false;
  const mentionsImage = /image|image_url|vision|multimodal|picture/i.test(message);
  if (!mentionsImage) return false;

  return /\b400\b|\b422\b|not support|unsupported|invalid|does not support|cannot.*(?:image|picture)/i.test(message);
}

function parseJsonObjectRaw(raw: string): JsonObject | null {
  const parsed: unknown = JSON.parse(raw);
  return isJsonObject(parsed) ? parsed : null;
}

export type ParseToolArgumentsResult =
  | { ok: true; args: JsonObject }
  | { ok: false; error: string };

export function parseToolArguments(
  raw: string | JsonValue | null | undefined
): ParseToolArgumentsResult {
  if (raw === undefined || raw === null) return { ok: true, args: {} };
  if (typeof raw === 'object') {
    if (Array.isArray(raw)) return { ok: false, error: 'expected a JSON object, got an array' };
    return { ok: true, args: { ...raw } };
  }
  if (typeof raw !== 'string') return { ok: false, error: 'expected a JSON object' };
  if (!raw.trim()) return { ok: true, args: {} };
  try {
    const parsed = parseJsonObjectRaw(raw);
    if (!parsed) {
      return { ok: false, error: 'expected a JSON object' };
    }
    return { ok: true, args: { ...parsed } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function toolArguments(raw: JsonValue | undefined): JsonObject {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = parseJsonObjectRaw(raw);
    return parsed ?? {};
  } catch {

    return {};
  }
}

const CONTEXT_OVERFLOW_RE = /context.{0,20}(?:length|window)|maximum context|too many (?:input )?tokens|prompt is too long|input length exceeds|exceeds the context|reduce the length|token limit/i;

export function looksLikeContextOverflow(err: { kind?: string; message?: string } | null | undefined): boolean {
  if (err?.kind === 'context') return true;
  const msg = err instanceof Error ? err.message : String(err?.message || err || '');
  return CONTEXT_OVERFLOW_RE.test(msg);
}

function recordKey(record: JsonObject): string {
  return JSON.stringify(Object.keys(record).sort().map((k) => [k, record[k]]));
}

function csvCell(value: JsonValue | undefined): string {
  const text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function recordsCsv(records: Array<JsonObject>): string {
  const fields: Array<string> = [];
  for (const r of records) for (const k of Object.keys(r)) if (!fields.includes(k)) fields.push(k);
  return [fields.map(csvCell).join(','), ...records.map((r) => fields.map((f) => csvCell(r[f])).join(','))].join('\n');
}

interface MimeMap {
  [ext: string]: string | undefined;
}

const MIME_BY_EXT: MimeMap = {
  json: 'application/json',
  csv: 'text/csv',
  md: 'text/markdown',
  txt: 'text/plain',
  xml: 'application/xml',
  tsv: 'text/tab-separated-values',
  yaml: 'text/yaml',
  yml: 'text/yaml',
};

export function mimeOf(name: string): string {
  const ext = name.toLowerCase().split('.').pop() || '';
  return MIME_BY_EXT[ext] || 'text/plain';
}

export function jsonProblem(text: string): string | null {
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const at = /position (\d+)/.exec(msg);
    if (!at) return msg || 'it does not parse';
    const line = text.slice(0, Number(at[1])).split('\n').length;
    return `it does not parse at line ${line} (${msg.replace(/\s*\(line.*$/, '')})`;
  }
}

export function loggableArguments(name: string, args: JsonObject): JsonObject {
  if (name === 'type') {
    const { text, ...rest } = args || {};
    return { ...rest, textLength: typeof text === 'string' ? text.length : String(text ?? '').length };
  }
  if (name === 'save_data' && Array.isArray(args?.records)) {
    const chars = JSON.stringify(args.records).length;
    return chars > 2000 ? { ...args, records: `${args.records.length} records, ${chars} chars (first: ${JSON.stringify(args.records[0]).slice(0, 300)})` } : args;
  }
  if (name !== 'finish' || !Array.isArray(args?.files)) return args;
  const files: Array<JsonObject> = args.files.map((f) => ({
    name: isJsonObject(f) ? f.name : undefined,
    chars: isJsonObject(f) && typeof f.content === 'string' ? f.content.length : 0,
  }));
  return { ...args, files };
}

export function buildFinishFiles(args: JsonObject, records: Array<JsonObject>): Array<FinishFile> | string {
  const files: Array<FinishFile> = [];
  if (args.records_file !== undefined && args.records_file !== null && args.records_file !== '') {
    const name = String(args.records_file).trim();
    if (!FILE_NAME.test(name) || !/\.(json|csv)$/i.test(name)) return `Error: records_file must be a file name ending in .json or .csv, got ${JSON.stringify(name)}. Call finish again with a valid name.`;
    if (!records.length) return 'Error: records_file needs saved records, and none were saved this run. Save them with save_data first, or finish without records_file.';
    const content = /\.csv$/i.test(name) ? recordsCsv(records) : JSON.stringify(records, null, 2);
    files.push({ name, mime: mimeOf(name), content });
  }
  if (args.files !== undefined && args.files !== null) {
    if (!Array.isArray(args.files)) return 'Error: files must be a list of {name, content}. Call finish again.';
    if (args.files.length > FILES_MAX) return `Error: finish takes at most ${FILES_MAX} files. Call finish again with fewer.`;
    let chars = 0;
    for (const [i, f] of args.files.entries()) {
      const fileObj = isJsonObject(f) ? f : null;
      const name = String(fileObj?.name ?? '').trim();
      if (!FILE_NAME.test(name)) return `Error: files[${i}].name must be a plain file name (letters, digits, dot, dash, underscore) ending in .json, .csv, .tsv, .md, .txt, .xml, .yaml or .yml, got ${JSON.stringify(name)}. Call finish again.`;
      if (!fileObj || typeof fileObj.content !== 'string') return `Error: files[${i}].content must be the text of the file. Call finish again.`;
      chars += fileObj.content.length;
      if (/\.json$/i.test(name)) {
        const problem = jsonProblem(fileObj.content);
        if (problem) return `Error: files[${i}] (${name}) is not valid JSON: ${problem}. Call finish again with valid JSON.`;
      }
      files.push({ name, mime: mimeOf(name), content: fileObj.content });
    }
    if (chars > FILES_MAX_CHARS) return `Error: the files you wrote are ${Math.round(chars / 1000)} KB; finish takes at most ${FILES_MAX_CHARS / 1000} KB of them. For many records, save them with save_data and use records_file.`;
  }
  const names = files.map((f) => f.name.toLowerCase());
  if (new Set(names).size !== names.length) return 'Error: two files have the same name. Call finish again with different names.';
  return files;
}

export interface SaveRecordsResult {
  text: string;
  isError?: boolean;
  saved?: number;
}

export function saveRecords(store: Array<JsonObject>, args: JsonObject): SaveRecordsResult {
  const given = Array.isArray(args.records) ? args.records : null;
  if (!given || !given.length) return { text: 'Error: save_data needs records: a list of objects, for example [{"name": "...", "url": "..."}].', isError: true };
  const records = given.filter((r): r is JsonObject => isJsonObject(r) && Object.keys(r).length > 0);
  if (records.length !== given.length) return { text: 'Error: every record must be an object with at least one field, for example {"name": "...", "url": "..."}. Nothing was saved.', isError: true };
  const known = new Set(store.map(recordKey));
  const fresh: Array<JsonObject> = [];
  for (const record of records) {
    const key = recordKey(record);
    if (known.has(key) || fresh.some((r) => recordKey(r) === key)) continue;
    fresh.push(record);
  }
  const savedBatch: Array<JsonObject> = [];
  for (const candidate of fresh) {
    if (store.length + savedBatch.length + 1 > RECORDS_MAX) break;
    if (JSON.stringify([...store, ...savedBatch, candidate]).length > RECORDS_MAX_CHARS) break;
    savedBatch.push(candidate);
  }
  if (savedBatch.length === 0 && fresh.length > 0) {
    const why = store.length >= RECORDS_MAX
      ? `a run keeps at most ${RECORDS_MAX} records and ${store.length} are saved`
      : `the saved records would pass ${RECORDS_MAX_CHARS / 1000} KB`;
    return { text: `Error: ${why}. Nothing was saved: finish with what you have.`, isError: true };
  }
  store.push(...savedBatch);
  const { fields, empty: emptyCounts } = recordFields(store);
  const empty = emptyCounts.map(([f, n]) => `${f} in ${n} record${n === 1 ? '' : 's'}`);
  const dupes = records.length - fresh.length;
  const skipped = fresh.length - savedBatch.length;
  const countText = skipped > 0
    ? `Saved ${savedBatch.length} of ${fresh.length} new record${fresh.length === 1 ? '' : 's'} (${store.length} in total); cap reached so ${skipped} could not fit.`
    : `Saved ${savedBatch.length} new record${savedBatch.length === 1 ? '' : 's'} (${store.length} in total).`;
  return {
    text: `${countText}${dupes ? ` ${dupes} ${dupes === 1 ? 'was' : 'were'} already saved.` : ''} Fields: ${fields.join(', ')}.${empty.length ? ` Empty: ${empty.join(', ')}.` : ''}`,
    saved: savedBatch.length
  };
}

export interface RecordFieldsResult {
  fields: Array<string>;
  empty: Array<[string, number]>;
}

export function recordFields(records: Array<JsonObject>): RecordFieldsResult {
  const fields: Array<string> = [];
  for (const r of records) for (const k of Object.keys(r)) if (!fields.includes(k)) fields.push(k);
  const empty: Array<[string, number]> = [];
  for (const f of fields) {
    const n = records.filter((r) => r[f] === undefined || r[f] === null || String(r[f]).trim() === '').length;
    if (n > 0) empty.push([f, n]);
  }
  return { fields, empty };
}
