import { pageTextPart } from '../../shared/textPaging.ts';
import { createIdleWatchdog } from '../timing.ts';
import { wrapUntrusted, sourceOf } from '../mcp/untrusted.ts';
import { readHtml } from './htmlText.ts';
import { checkWorkerFetchUrl } from './urlPolicy.ts';

export const FETCH_TIMEOUT_MS = 15_000;
export const FETCH_MAX_BYTES = 2 * 1024 * 1024;

export interface FetchDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  redirects?: 'refuse' | 'follow';
  sameOriginRedirects?: boolean;
  toolName?: string;
  signal?: AbortSignal;
}

export interface Fetched {
  status: number;
  statusText: string;
  ok: boolean;
  finalUrl: string;
  contentType: string;
  text: string;
  bytes: number;
  truncated: boolean;
  binary: boolean;
}

export class FetchFailure extends Error {}

const BINARY_TYPE = /^(image|audio|video|font)\/|^application\/(zip|gzip|x-gzip|x-tar|x-xz|zstd|x-zstd|x-bzip2|x-7z-compressed|pdf|octet-stream|vnd\.|x-msdownload|x-apple-diskimage|wasm|java-archive)/i;

function charsetOf(contentType: string): string {
  return /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1] || 'utf8';
}

function decode(bytes: Uint8Array, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType)).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

async function readCapped(response: Response, maxBytes: number, onChunk?: () => void): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const all = new Uint8Array(await response.arrayBuffer());
    return all.length > maxBytes ? { bytes: all.slice(0, maxBytes), truncated: true } : { bytes: all, truncated: false };
  }
  const reader = body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    onChunk?.();
    if (done) break;
    if (!value) continue;
    const room = maxBytes - total;
    if (value.length > room) {
      chunks.push(value.slice(0, room));
      total += room;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, truncated };
}

export async function fetchCapped(url: string, deps: FetchDeps = {}, accept = '*/*'): Promise<Fetched> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? FETCH_MAX_BYTES;
  const followRedirects = deps.redirects === 'follow';
  const timeoutMessage = `${url} did not answer within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}.`;
  const watchdog = createIdleWatchdog(timeoutMs, deps.signal, () => new FetchFailure(timeoutMessage));
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      credentials: 'omit',

      redirect: followRedirects ? 'follow' : 'manual',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { Accept: accept },
      signal: watchdog.signal
    });
    watchdog.touch();
    if (!followRedirects && response.type === 'opaqueredirect') {
      await response.body?.cancel().catch(() => {});
      if (deps.toolName === 'web_search') {
        throw new FetchFailure(`${url} answered a redirect, and web_search does not follow redirects. Set the final direct URL in Settings > Research, or try again.`);
      }
      throw new FetchFailure(`${url} answered a redirect, and fetch_url does not follow redirects: the worker only calls addresses it has checked. Open the address in the tab with navigate, or find the direct address of the document and fetch that.`);
    }
    const finalUrl = response.url || url;
    if (followRedirects && finalUrl !== url) {
      if (deps.sameOriginRedirects) {
        let same = false;
        try { same = new URL(finalUrl).origin === new URL(url).origin; } catch { same = false; }
        if (!same) {
          await response.body?.cancel().catch(() => {});
          throw new FetchFailure(`${url} redirected to a different origin (${finalUrl}), which is refused.`);
        }
      } else {
        const checkedFinal = checkWorkerFetchUrl(finalUrl);
        if (!checkedFinal.ok) {
          await response.body?.cancel().catch(() => {});
          throw new FetchFailure(`${url} redirected to an address that is refused: ${checkedFinal.error}`);
        }
      }
    }
    const contentType = response.headers.get('content-type') || '';
    const { bytes, truncated } = await readCapped(response, maxBytes, watchdog.touch);
    const sniff = bytes.subarray(0, Math.min(bytes.length, 4096));
    const binary = (BINARY_TYPE.test(contentType) && !/json|xml|text|octet-stream/i.test(contentType)) || sniff.includes(0);
    return {
      status: response.status,
      statusText: response.statusText || '',
      ok: response.ok,
      finalUrl,
      contentType,
      text: binary ? '' : decode(bytes, contentType),
      bytes: bytes.length,
      truncated,
      binary
    };
  } catch (error: unknown) {
    if (error instanceof FetchFailure) throw error;
    if (watchdog.signal.reason instanceof FetchFailure) throw watchdog.signal.reason;
    if (deps.signal?.aborted) throw new FetchFailure('the fetch was stopped.');
    const detail = error instanceof Error ? error.message : String(error);
    throw new FetchFailure(`${url} could not be fetched (${detail.slice(0, 160)}). Check the address, or search for the right one with web_search.`);
  } finally {
    watchdog.stop();
  }
}

export function kindOf(contentType: string, text: string): 'html' | 'json' | 'text' {
  const type = contentType.toLowerCase();
  if (/html|xhtml/.test(type)) return 'html';
  if (/json/.test(type)) return 'json';
  if (type) return 'text';
  const head = text.slice(0, 500).trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html';
  if (head.startsWith('{') || head.startsWith('[')) return 'json';
  return 'text';
}

export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 1);
  } catch {
    return text;
  }
}

function plainText(text: string): string {
  return text.replaceAll(/\r\n?/g, '\n').replaceAll(/[ \t]+$/gm, '').replaceAll(/\n{3,}/g, '\n\n').trim();
}

export function queryWords(query: string): Array<string> {
  return [...new Set(String(query || '').toLowerCase().split(/[^\p{L}\p{N}._/-]+/u).map((w) => w.replaceAll(/^[._/-]+|[._/-]+$/g, '')).filter((w) => w.length >= 2))];
}

export interface LineMatches {
  lines: Array<string>;
  total: number;
}

export function matchingLines(text: string, words: Array<string>): LineMatches {
  const all = text.split('\n');
  const lines: Array<string> = [];
  all.forEach((line, i) => {
    const lower = line.toLowerCase();
    if (line.trim() && words.some((w) => lower.includes(w))) lines.push(`L${i + 1}: ${line}`);
  });
  return { lines, total: all.filter((l) => l.trim()).length };
}

export function fileNameOf(url: string): string {
  try {
    const segment = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(segment);
  } catch {
    return '';
  }
}

function sizeText(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface FetchUrlOutcome {
  text: string;
  isError?: boolean;
  label?: string;
}

export async function fetchUrl(args: { url?: unknown; part?: unknown; query?: unknown }, deps: FetchDeps = {}): Promise<FetchUrlOutcome> {
  const checked = checkWorkerFetchUrl(args?.url);
  if (!checked.ok) return { text: `Error: fetch_url refused: ${checked.error}`, isError: true };
  const part = args?.part === undefined || args?.part === null ? 1 : Number(args.part);
  if (!Number.isInteger(part) || part < 1) return { text: `Error: part must be a whole number from 1 up, got ${JSON.stringify(args.part)}.`, isError: true };
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  const url = checked.url.href;

  let fetched: Fetched;
  try {
    fetched = await fetchCapped(url, deps, 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8');
  } catch (error: unknown) {
    return { text: `Error: ${error instanceof FetchFailure ? error.message : error instanceof Error ? error.message : String(error)}`, isError: true };
  }

  const finalUrl = fetched.finalUrl;
  const type = fetched.contentType.split(';')[0].trim() || 'no content type';
  const file = fileNameOf(finalUrl);
  if (!fetched.ok) {
    return {
      text: `Error: ${finalUrl} answered HTTP ${fetched.status}${fetched.statusText ? ` ${fetched.statusText}` : ''}. The address may be wrong or gone: do not guess another one, find it with web_search or on the site's own pages.`,
      isError: true,
      label: file || undefined
    };
  }
  if (fetched.binary) {
    return {
      text: `Fetched ${finalUrl} (HTTP ${fetched.status}, ${type}): it exists, but it is a binary file, not text, so it cannot be read. ${fetched.truncated ? `It is larger than ${sizeText(fetched.bytes)}; the download was stopped there.` : `Size: ${sizeText(fetched.bytes)}.`}`,
      label: file || undefined
    };
  }

  const kind = kindOf(fetched.contentType, fetched.text);
  const page = kind === 'html' ? readHtml(fetched.text) : null;
  const title = page?.title ?? '';
  let body = page ? page.text : kind === 'json' ? prettyJson(fetched.text) : plainText(fetched.text);
  const label = title || file || new URL(finalUrl).hostname;

  let matchNote = '';
  if (query) {
    const words = queryWords(query);
    const { lines, total } = matchingLines(body, words);
    if (!words.length) return { text: `Error: the query "${query}" has no word to look for. Leave it out to read the whole text in parts.`, isError: true, label };
    if (!lines.length) {
      return {
        text: `Fetched ${finalUrl} (HTTP ${fetched.status}, ${type}). No line of its ${total} lines matches any of: ${words.join(', ')}. Read it in parts without query, or try other words.`,
        label
      };
    }
    matchNote = `\n${lines.length} of ${total} lines match ${words.join(', ')} (only those lines are shown, with their line numbers).`;
    body = lines.join('\n');
  }

  const paged = pageTextPart(body, part, 'fetch_url');
  if (part > paged.count) {
    return { text: `Error: this text has only ${paged.count} part${paged.count === 1 ? '' : 's'}, so there is no part ${part}. Read part 1 to ${paged.count}.`, isError: true, label };
  }
  const cut = fetched.truncated ? ` The document is longer than ${sizeText(fetched.bytes)}; only that much was read.` : '';
  const safeTitle = title ? wrapUntrusted(sourceOf(finalUrl), title.replaceAll(/\s+/g, ' ').trim()) : '';
  const head = `Fetched ${finalUrl} (HTTP ${fetched.status}, ${type}, ${sizeText(fetched.bytes)}).${cut}${safeTitle ? `\nTitle:\n${safeTitle}` : ''}${matchNote}\nText (${paged.note}):`;
  return { text: `${head}\n${wrapUntrusted(sourceOf(finalUrl), paged.text || '(no text)')}`, label };
}
