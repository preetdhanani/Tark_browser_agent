import type { JsonObject } from '../../../shared/json.ts';
import { isJsonObject } from '../../../shared/json.ts';
import { readFrameTextsDetailed } from '../../browser/frames.ts';
import type { ActionPayload } from '../../browser/input.ts';
import { takeSnapshot } from '../../browser/snapshot.ts';
import { sourceOf, wrapUntrusted } from '../untrusted.ts';
import { elementIdOf, elementLinesById, readPagePart, textHash } from './args.ts';
import type { ToolHandler } from './types.ts';

export const SAME_TEXT_NOTE = 'Same text as your last read.';

export const EDITOR_LINES_NOTE = 'Note: a code editor here draws only the lines near the view (editor may hide off-screen lines). Scroll it into view to read the rest.';

export const readPage: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  const part = readPagePart(args?.part);
  if (part === null) return { text: `Error: part must be a whole number from 1 up, got ${JSON.stringify(args?.part)}.`, isError: true };
  const argElementId = elementIdOf(args);
  const hasId = argElementId !== undefined;
  const frameRead = hasId ? { texts: [], timedOutCount: 0 } : await readFrameTextsDetailed(tabId).catch(() => ({ texts: [], timedOutCount: 0 }));
  const frames = frameRead.texts;
  const rawMaxChars = Number(args?.max_chars);
  const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0 ? Math.min(24_000, Math.max(500, Math.floor(rawMaxChars))) : undefined;
  const readAction: ActionPayload = { action: 'read_page', part };
  if (maxChars !== undefined) readAction.max_chars = maxChars;
  if (hasId) readAction.element_id = argElementId;
  if (frames.length) {
    const frameItems: Array<JsonObject> = [];
    for (const f of frames) {
      const item: JsonObject = { origin: f.origin, text: f.text };
      if (f.links) item.links = f.links;
      frameItems.push(item);
    }
    readAction.frames = frameItems;
  }
  const outcome = await ctx.run(tabId, readAction, rt);
  if (!outcome.ok) return outcome.result;
  const read = isJsonObject(outcome.exec?.result) ? outcome.exec.result : {};
  const text = typeof read.pageText === 'string' && read.pageText ? read.pageText : '(no text)';
  const body = typeof read.links === 'string' && read.links ? `${text}\n\n${read.links}` : text;
  const editorNote = read.hidesLines ? `\n${EDITOR_LINES_NOTE}` : '';
  const frameTimeoutNote = frameRead.timedOutCount > 0
    ? `\nNote: ${frameRead.timedOutCount} embedded frame${frameRead.timedOutCount === 1 ? '' : 's'} timed out while reading text.`
    : '';
  const noteText = typeof read.note === 'string' && read.note ? read.note : `part ${part}`;
  const idStr = hasId ? String(argElementId) : '';
  const head = `${hasId ? `Text of element [${idStr}]` : 'Page text'} (${noteText}):${editorNote}${frameTimeoutNote}`;
  const url = (await rt.browser.tabInfo(tabId).catch(() => null))?.url || '';
  const hash = textHash(`${url}\n${idStr}\n${part}\n${body}`);
  const same = ctx.lastTextHash.get(tabId) === hash;
  ctx.lastTextHash.set(tabId, hash);
  return { text: `${same ? `${SAME_TEXT_NOTE}\n` : ''}${head}\n${wrapUntrusted(sourceOf(url), body)}` };
};

export const getPageElements: ToolHandler = async (input, ctx) => {
  const { tabId, rt } = input;
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  const prevDocId = ctx.docIds.get(tabId);
  const prevLines = ctx.elementLines.get(tabId);
  const snapshot = await takeSnapshot(tabId, { showBadges: false, maxElements: 100 }, {
    isTabInScope: (id) => ctx.tabInScope(id, rt),
    sleep: (ms) => rt.clock.sleep(ms),
    signal: rt.control.stepSignal?.()
  });
  const nextLines = elementLinesById(snapshot.elementsText || '');
  if (prevLines && prevDocId && snapshot.docId && prevDocId === snapshot.docId && Array.isArray(snapshot.refs)) {
    for (const [id, line] of prevLines) {
      if (!nextLines.has(id) && snapshot.refs.includes(id)) nextLines.set(id, line);
    }
  }
  ctx.elementLines.set(tabId, nextLines);
  if (snapshot.docId) ctx.docIds.set(tabId, snapshot.docId);
  ctx.staleDocIds?.delete(tabId);
  return { text: snapshot.elementsText || '(no interactive elements found)' };
};

export const find: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  const query = String(args?.query ?? '').trim();
  if (!query) return { text: 'Error: find needs a query: the plain words to look for, such as "next page".', isError: true };
  const outcome = await ctx.run(tabId, { action: 'find_element', query }, rt);
  if (!outcome.ok) return outcome.result;
  const found = isJsonObject(outcome.exec?.result) ? outcome.exec.result : {};
  if (typeof found.docId === 'string' && found.docId) ctx.docIds.set(tabId, found.docId);
  ctx.staleDocIds?.delete(tabId);
  const known = ctx.elementLines.get(tabId) ?? new Map<number, string>();
  for (const m of Array.isArray(found.matches) ? found.matches : []) {
    if (isJsonObject(m) && Number.isFinite(Number(m.id)) && typeof m.line === 'string') known.set(Number(m.id), m.line);
  }
  ctx.elementLines.set(tabId, known);
  return { text: outcome.exec?.message || `No element on this page matches "${query}".` };
};

export const takeScreenshot: ToolHandler = async (input, ctx) => {
  return await ctx.takeScreenshot(input.tabId, input.signal);
};
