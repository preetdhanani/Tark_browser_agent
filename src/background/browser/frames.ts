
import { describeRestrictedUrl } from './tabs.ts';
import { FRAME_AGENT_FILE } from './contentFiles.ts';
import { isJsonObject, readJsonBoolean, readJsonString } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { raceTimeout } from '../timing.ts';

export const TOP_FRAME = { frameId: 0 } as const;


export const FRAME_ANSWER_MS = 4000;

export interface EmbeddedFrame {
  frameId: number;
  documentId?: string;
  depth: number;
  path: string;
  agent: boolean;
  href: string;
}

export interface FrameProbeResult {
  depth: number;
  path: string;
  agent: boolean;
  href: string;
}

export interface FrameInfoRow {
  frameId: number;
  documentId?: string;
  result: FrameProbeResult | null | undefined;
}

export interface FrameTextEntry {
  origin: string;
  text: string;
  links?: Array<JsonValue>;
}

export interface MaskedFrameEntry {
  frameId: number;
  documentId?: string;
  path?: string;
}

export interface FramePort {
  inAllFrames(tabId: number): Promise<Array<FrameInfoRow>>;
  injectAgent(tabId: number, frameIds: Array<number>): Promise<void>;
  send(tabId: number, target: { frameId: number; documentId?: string }, message: JsonObject, timeoutMs: number): Promise<JsonObject | null>;
}

export function chromeFramePort(signal?: AbortSignal): FramePort {
  return {
    async inAllFrames(tabId) {
      if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript || signal?.aborted) return [];
      const results = await raceTimeout<Array<chrome.scripting.InjectionResult<FrameProbeResult>>>(
        FRAME_ANSWER_MS,
        signal,
        (finish, fail) => {
          void (async () => {
            try {
              finish(await Promise.resolve(chrome.scripting.executeScript({
                target: { tabId, allFrames: true },
                func: (): FrameProbeResult => {
                  interface FrameWindow {
                    top?: FrameWindow;
                    parent?: FrameWindow;
                    length?: number;
                    location?: { href?: string };
                    __tarkFrameAgent?: boolean;
                    [index: number]: FrameWindow | undefined;
                  }
                  const isFrameWin = (w: FrameWindow | typeof globalThis | undefined): w is FrameWindow =>
                    Boolean(w && typeof w === 'object' && 'location' in w);
                  const page: FrameWindow | typeof globalThis = globalThis;
                  if (!isFrameWin(page)) return { depth: -1, path: '', agent: false, href: '' };
                  const path: Array<number> = [];
                  let w: FrameWindow = page;
                  try {
                    while (w.top && w !== w.top && path.length < 32) {
                      const parent = w.parent;
                      if (!parent) return { depth: -1, path: '', agent: false, href: '' };
                      const len = typeof parent.length === 'number' ? parent.length : 0;
                      let index = -1;
                      for (let i = 0; i < len; i++) {
                        if (parent[i] === w) {
                          index = i;
                          break;
                        }
                      }
                      if (index < 0) return { depth: -1, path: '', agent: false, href: '' };
                      path.unshift(index);
                      w = parent;
                    }
                  } catch {
                    return { depth: -1, path: '', agent: false, href: '' };
                  }
                  let href: string;
                  try {
                    href = page.location?.href ? String(page.location.href) : '';
                  } catch {
                    href = '';
                  }
                  return { depth: path.length, path: path.join('.'), agent: page.__tarkFrameAgent === true, href };
                }
              })));
            } catch (error) {
              fail(error instanceof Error ? error : new Error(String(error)));
            }
          })();
        },
        () => new Error('Frame probe timed out')
      );
      return (results || []).map((r) => ({ frameId: r.frameId, documentId: r.documentId, result: r.result ?? null }));
    },
    async injectAgent(tabId, frameIds) {
      if (!frameIds.length || typeof chrome === 'undefined' || !chrome.scripting?.executeScript || signal?.aborted) return;
      await raceTimeout<void>(
        FRAME_ANSWER_MS,
        signal,
        (finish, fail) => {
          void (async () => {
            try {
              await Promise.resolve(chrome.scripting.executeScript({ target: { tabId, frameIds }, files: [FRAME_AGENT_FILE] }));
              finish(undefined);
            } catch (error) {
              fail(error instanceof Error ? error : new Error(String(error)));
            }
          })();
        },
        () => new Error('Frame agent injection timed out')
      );
    },
    async send(tabId, target, message, timeoutMs) {
      if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage || signal?.aborted) return null;
      const options = target.documentId ? { documentId: target.documentId } : { frameId: target.frameId };
      return await raceTimeout<JsonObject | null>(
        timeoutMs,
        signal,
        (finish) => {
          try {
            chrome.tabs.sendMessage(tabId, message, options, (response: JsonValue | undefined) => {
              if (chrome.runtime?.lastError) {
                finish(null);
                return;
              }
              finish(isJsonObject(response) ? response : null);
            });
          } catch {
            finish(null);
          }
        },
        () => new Error('Frame message timed out')
      ).catch(() => null);
    }
  };
}

export function isScriptableFrameUrl(href: string): boolean {
  if (/^about:(srcdoc|blank)(?:[?#].*)?$/i.test(String(href || '').trim())) return true;
  return !describeRestrictedUrl(href);
}

export async function embeddedFrames(tabId: number, port: FramePort = chromeFramePort()): Promise<Array<EmbeddedFrame>> {
  const list = async (): Promise<Array<EmbeddedFrame>> => {
    const rows = await port.inAllFrames(tabId).catch(() => []);
    const out: Array<EmbeddedFrame> = [];
    for (const r of rows) {
      if (!r || r.frameId === 0 || !r.result) continue;
      const depth = Number(r.result.depth);
      if (!(depth > 0)) continue;
      out.push({
        frameId: r.frameId,
        documentId: r.documentId,
        depth,
        path: String(r.result.path || ''),
        agent: r.result.agent === true,
        href: String(r.result.href || '')
      });
    }
    return out;
  };
  let frames = await list();
  const missing = frames.filter((f) => !f.agent && isScriptableFrameUrl(f.href)).map((f) => f.frameId);
  if (missing.length) {
    await port.injectAgent(tabId, missing).catch(() => undefined);
    frames = await list();
  }
  return frames;
}

export async function readFrameTextsDetailed(
  tabId: number,
  port: FramePort = chromeFramePort()
): Promise<{ texts: Array<FrameTextEntry>; timedOutCount: number }> {
  const frames = (await embeddedFrames(tabId, port)).filter((f) => f.agent && isScriptableFrameUrl(f.href));
  const answers = await Promise.all(frames.map((f) => port.send(tabId, f, { action: 'FRAME_TEXT' }, FRAME_ANSWER_MS)));
  const texts: Array<FrameTextEntry> = [];
  let timedOutCount = 0;
  answers.forEach((a) => {
    if (!a) {
      timedOutCount++;
      return;
    }
    const rawText = readJsonBoolean(a, 'success') ? readJsonString(a, 'text') : undefined;
    const text = rawText ? rawText.trim() : '';
    if (text) {
      const entry: FrameTextEntry = { origin: readJsonString(a, 'origin') || 'another site', text };
      if (Array.isArray(a.links) && a.links.length) entry.links = a.links;
      texts.push(entry);
    }
  });
  return { texts, timedOutCount };
}

export async function readFrameTexts(tabId: number, port: FramePort = chromeFramePort()): Promise<Array<FrameTextEntry>> {
  return (await readFrameTextsDetailed(tabId, port)).texts;
}

export interface FrameMasks {
  shownFramePaths: Array<string>;
  masked: Array<MaskedFrameEntry>;
}

export async function maskEmbeddedFrames(tabId: number, port: FramePort = chromeFramePort()): Promise<FrameMasks> {
  const frames = (await embeddedFrames(tabId, port)).filter((f) => f.agent);
  const confirmed: Array<string> = [];
  const masked: Array<MaskedFrameEntry> = [];
  const depths = [...new Set(frames.map((f) => f.depth))].sort((a, b) => b - a);
  for (const depth of depths) {
    const level = frames.filter((f) => f.depth === depth);
    const shownFramePaths = [...confirmed];
    const answers = await Promise.all(level.map((f) => port.send(tabId, f, { action: 'FRAME_MASK', payload: { shownFramePaths } }, FRAME_ANSWER_MS)));
    level.forEach((f, i) => {
      const answer = answers[i];
      const rawPath = answer && readJsonBoolean(answer, 'success') === true ? readJsonString(answer, 'path') : undefined;
      const path = rawPath && rawPath !== '' ? rawPath : null;
      const item: MaskedFrameEntry = { frameId: f.frameId, documentId: f.documentId };
      if (path) item.path = path;
      masked.push(item);
      if (path) confirmed.push(path);
    });
  }
  return { shownFramePaths: confirmed, masked };
}

export async function frameMasksHold(tabId: number, masks: FrameMasks, port: FramePort = chromeFramePort()): Promise<boolean> {
  const confirmed = masks.masked.filter((m) => m.path && masks.shownFramePaths.includes(m.path));
  if (masks.shownFramePaths.length > 0 && confirmed.length < masks.shownFramePaths.length) return false;
  const answers = await Promise.all(confirmed.map((m) => port.send(tabId, m, { action: 'FRAME_MASK_CHECK', payload: { path: m.path } }, FRAME_ANSWER_MS)));
  return answers.every((a) => Boolean(a && readJsonBoolean(a, 'success') === true));
}

export async function unmaskEmbeddedFrames(tabId: number, masks: FrameMasks, port: FramePort = chromeFramePort()): Promise<void> {
  await Promise.all(masks.masked.map((m) => port.send(tabId, { frameId: m.frameId }, { action: 'FRAME_UNMASK' }, FRAME_ANSWER_MS).catch(() => null)));
}

export async function frameIdAtPath(tabId: number, path: string, port: FramePort = chromeFramePort()): Promise<number | null> {
  const frame = (await embeddedFrames(tabId, port)).find((f) => f.agent && f.path === path);
  return frame ? frame.frameId : null;
}
