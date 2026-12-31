import { LOAD_COMPLETE_MAX_MS, SETTLE_QUIET_MAX_MS, stillLoadingNote } from '../../browser/execute.ts';
import { MAX_GROUP_TABS } from '../../browser/tabSession.ts';
import { sourceOf, untrustedTitle, wrapUntrusted } from '../untrusted.ts';
import { cleanTabText, parseTabId } from './args.ts';
import { readLiveState, shotKeyOf } from './coordinates.ts';
import type { ToolHandler, ToolOutcome } from './types.ts';

export const navigate: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  const url = typeof args.url === 'string' ? args.url : String(args.url ?? '');
  const outcome = await ctx.run(tabId, { action: 'navigate', url }, rt);
  if (!outcome.ok) return outcome.result;
  ctx.clearPageCache(tabId);
  const loadingNote = stillLoadingNote(outcome.exec?.loadTimedOut);
  const out: ToolOutcome = {
    text: `Navigated to ${url}${reasonSuffix}${loadingNote}${ctx.dialogNote(tabId)}${await ctx.arrivedPageText(tabId, rt)}`
  };
  return await ctx.attachFreshScreenshot(tabId, out, '\nA fresh screenshot of this page is attached.', ctx.backgroundTabNote(tabId));
};

export const openTab: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSentence = typeof args.reason === 'string' && args.reason ? ` Reason: ${args.reason}` : '';
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  if (typeof rt.browser.openTab !== 'function') {
    return { text: 'Error: opening tabs is not supported in this session.', isError: true };
  }
  const opened = await rt.browser.openTab(String(args?.url ?? ''));
  if (!opened.ok) return { text: `Error: ${opened.error}`, isError: true };
  if (opened.reused) {
    const reusedUrl = cleanTabText(opened.tab.url);
    if (opened.tab.id === tabId) {
      return { text: `Did not move: tab [${tabId}] is already on ${reusedUrl}.` };
    }
    ctx.lastShotKey.delete(opened.tab.id);
    const arrived = await ctx.arrivedPageText(opened.tab.id, rt);
    const mainNote = opened.tab.id === rt.ownerTabId
      ? '(this is the main tab)'
      : `(main tab [${rt.ownerTabId}] stays open)`;
    const out: ToolOutcome = {
      text: `Tab [${opened.tab.id}] already has ${reusedUrl} open. Switched active tab to [${opened.tab.id}] instead of opening a duplicate tab ${mainNote}.${reasonSentence}${arrived}`
    };
    return await ctx.attachFreshScreenshot(opened.tab.id, out, '\nA fresh screenshot of this tab is attached.', ctx.backgroundTabNote(opened.tab.id));
  }
  const newTabId = opened.tab.id;
  let loadTimedOut = false;
  try {
    await rt.browser.waitForTabComplete(newTabId, LOAD_COMPLETE_MAX_MS, {
      requireNonBlankUrl: true,
      signal: rt.control.stepSignal?.(),
      throwOnTimeout: true
    });
  } catch {
    if (!rt.control.stepSignal?.()?.aborted) loadTimedOut = true;
  }
  await rt.browser.waitDomQuiet(newTabId, 300, SETTLE_QUIET_MAX_MS).catch(() => undefined);
  const liveInfo = await rt.browser.tabInfo(newTabId).catch(() => null);
  const liveUrl = liveInfo?.url || opened.tab.url;
  const arrived = await ctx.arrivedPageText(newTabId, rt);
  const openCount = opened.openCount ?? rt.tabs.sessionTabs?.size ?? 0;
  const sprawlNote = openCount >= 3
    ? `\nNote: ${openCount} tabs are now open in this Tark group (limit ${MAX_GROUP_TABS}). For repeated items, reuse a temporary tab with navigate or close finished tabs with close_tab.`
    : '';
  const loadingNote = stillLoadingNote(loadTimedOut);
  const out: ToolOutcome = {
    text: `Opened new tab [${newTabId}] at ${liveUrl} (main tab [${rt.ownerTabId}] stays open and untouched). Active tab is now [${newTabId}].${loadingNote}${reasonSentence}${sprawlNote}${arrived}`
  };
  return await ctx.attachFreshScreenshot(newTabId, out, '\nA fresh screenshot of this tab is attached.', ctx.backgroundTabNote(newTabId));
};

export const listTabs: ToolHandler = async (input, ctx) => {
  const { rt } = input;
  if (typeof rt.browser.listTabs !== 'function') {
    return { text: 'Error: listing tabs is not supported in this session.', isError: true };
  }
  const tabs = await rt.browser.listTabs();
  if (!tabs.length) {
    return { text: 'No open tabs found in this run\'s Tark tab group.' };
  }
  const lines = tabs.map((tab) => {
    const flags = [tab.isMain ? 'main' : '', tab.isActive ? 'active' : ''].filter(Boolean);
    const tag = flags.length ? ` (${flags.join(', ')})` : '';
    const title = cleanTabText(tab.title) || 'Untitled';
    const url = cleanTabText(tab.url);
    return `[${tab.id}]${tag} ${title} - ${url}`;
  });
  return {
    text: `Open tabs in Tark group (${tabs.length}):\n${wrapUntrusted('open browser tabs', lines.join('\n'))}`
  };
};

export const switchTab: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSentence = typeof args.reason === 'string' && args.reason ? ` Reason: ${args.reason}` : '';
  const rawTarget = typeof args?.tab_id === 'number' || typeof args?.tab_id === 'string' ? args.tab_id : undefined;
  const targetId = parseTabId(rawTarget);
  if (targetId === null) {
    return { text: `Error: switch_tab needs a positive integer tab_id (from open_tab or list_tabs), got ${JSON.stringify(args?.tab_id)}.`, isError: true };
  }
  if (targetId === tabId) {
    return { text: `Did not move: already on tab [${tabId}].` };
  }
  if (typeof rt.browser.switchTab !== 'function') {
    return { text: 'Error: switching tabs is not supported in this session.', isError: true };
  }
  const switched = await rt.browser.switchTab(targetId);
  if (!switched.ok) return { text: `Error: ${switched.error}`, isError: true };
  ctx.lastShotKey.delete(targetId);
  const preview = await ctx.arrivedPageText(targetId, rt);
  const switchedUrl = cleanTabText(switched.tab.url);
  const switchedTitle = untrustedTitle(switchedUrl, cleanTabText(switched.tab.title) || 'Untitled');
  const out: ToolOutcome = {
    text: `Switched active tab to [${targetId}] (${switchedUrl}). The tab was not reloaded.${reasonSentence}\nTitle:\n${switchedTitle}${preview}`
  };
  return await ctx.attachFreshScreenshot(targetId, out, '\nA fresh screenshot of this tab is attached.', ctx.backgroundTabNote(targetId));
};

export const closeTab: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSentence = typeof args.reason === 'string' && args.reason ? ` Reason: ${args.reason}` : '';
  const hasTarget = args?.tab_id !== undefined && args?.tab_id !== null;
  const rawTarget = typeof args?.tab_id === 'number' || typeof args?.tab_id === 'string' ? args.tab_id : undefined;
  const targetId = hasTarget ? parseTabId(rawTarget) : tabId;
  if (targetId === null) {
    return { text: `Error: close_tab tab_id must be a positive integer, got ${JSON.stringify(args?.tab_id)}.`, isError: true };
  }
  if (typeof rt.browser.closeTab !== 'function') {
    return { text: 'Error: closing tabs is not supported in this session.', isError: true };
  }
  const closed = await rt.browser.closeTab(targetId);
  if (!closed.ok) return { text: `Error: ${closed.error}`, isError: true };
  ctx.dropTabState(targetId);
  const nextUrl = closed.nextTab ? cleanTabText(closed.nextTab.url) : '';
  const nextTitle = closed.nextTab ? untrustedTitle(nextUrl, cleanTabText(closed.nextTab.title) || 'Untitled') : '';
  const nextLine = closed.nextTab
    ? ` Active tab is now [${closed.nextTab.id}] (${nextUrl}).\nTitle:\n${nextTitle}`
    : '';
  if (closed.nextTab && (targetId === tabId || closed.nextTab.id !== tabId)) {
    ctx.lastShotKey.delete(closed.nextTab.id);
    const preview = await ctx.arrivedPageText(closed.nextTab.id, rt);
    const out: ToolOutcome = {
      text: `Closed tab [${targetId}].${nextLine}${reasonSentence}${preview}`
    };
    return await ctx.attachFreshScreenshot(closed.nextTab.id, out, '\nA fresh screenshot of this tab is attached.', ctx.backgroundTabNote(closed.nextTab.id));
  }
  return {
    text: `Closed tab [${targetId}].${nextLine}${reasonSentence}`
  };
};

export const wait: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  const prevFrame = ctx.frames.get(tabId);
  const prevShotKey = ctx.lastShotKey.get(tabId);
  const prevObsHash = ctx.lastObservedTextHash.get(tabId);
  const amount = typeof args.amount === 'number' || typeof args.amount === 'string' ? args.amount : Number(args.amount);
  const outcome = await ctx.run(tabId, { action: 'wait', amount }, rt);
  if (!outcome.ok) return outcome.result;
  const waited = outcome.exec?.message || 'Waited';
  const base = `${waited}${reasonSuffix}`;
  const childOut = await ctx.handlePendingChildTab(tabId, rt, base);
  if (childOut) return childOut;
  const urlChanged = outcome.exec?.effect === 'url_changed';
  let out: ToolOutcome;
  if (urlChanged) {
    ctx.clearPageCache(tabId);
    const arrived = await ctx.arrivedPageText(tabId, rt);
    out = await ctx.observed(tabId, `${base}${arrived}`, outcome.exec, false);
  } else if (outcome.exec?.effectDetail) {
    out = await ctx.observed(tabId, base, outcome.exec, false);
  } else {
    out = { text: base };
  }
  const detail = outcome.exec?.effectDetail;
  const textChangedDuringWait = detail?.textChanged === true;
  const obsHashNow = detail?.textHash;
  const textChangedBeforeWait = Boolean(prevObsHash && obsHashNow && prevObsHash !== obsHashNow);
  if (obsHashNow) ctx.lastObservedTextHash.set(tabId, obsHashNow);
  let shouldUpdate = urlChanged || textChangedDuringWait || textChangedBeforeWait;
  if (!ctx.visionUnavailable && !out.image && !shouldUpdate && (prevFrame || prevShotKey)) {
    const live = await readLiveState(tabId, rt, ctx.screenshotDepsFor(tabId)).catch(() => null);
    if (live) {
      const liveShotKey = shotKeyOf(live.url, live);
      if (prevShotKey && liveShotKey && liveShotKey !== prevShotKey) {
        shouldUpdate = true;
      } else if (prevFrame && (
        prevFrame.url !== live.url
        || Math.abs(prevFrame.scrollX - live.scrollX) > 2
        || Math.abs(prevFrame.scrollY - live.scrollY) > 2
        || (prevFrame.sig?.textHash && live.sig?.textHash && prevFrame.sig.textHash !== live.sig.textHash)
        || (prevFrame.sig?.interactiveHash && live.sig?.interactiveHash && prevFrame.sig.interactiveHash !== live.sig.interactiveHash)
      )) {
        shouldUpdate = true;
      }
    }
  }
  const bgNote = ctx.backgroundTabNote(tabId);
  if (!ctx.visionUnavailable && !out.image && shouldUpdate) {
    out = await ctx.attachFreshScreenshot(tabId, out, '\nThe page updated since your last view: a fresh screenshot is attached.', bgNote);
  }
  const skippedForBackground = out.text.includes(bgNote);
  if (!out.image && !urlChanged && ((ctx.visionUnavailable && textChangedBeforeWait) || (skippedForBackground && shouldUpdate))) {
    const preview = await ctx.pagePreview(tabId).catch(() => '');
    if (preview && !preview.startsWith('Error:')) {
      const info = await rt.browser.tabInfo(tabId).catch(() => null);
      const clipped = preview.length > 1500
        ? `${preview.slice(0, 1500)}\n[preview truncated at 1500 of ${preview.length} chars - call read_page for the full text]`
        : preview;
      out.text += `\nThe page updated since your last view:\n${wrapUntrusted(sourceOf(info?.url || ''), clipped)}`;
    }
  }
  return out;
};

function historyStep(back: boolean): ToolHandler {
  return async (input, ctx) => {
    const { args, tabId, rt } = input;
    const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
    const outcome = await ctx.run(tabId, { action: back ? 'go_back' : 'go_forward' }, rt);
    if (!outcome.ok) return outcome.result;
    if (outcome.exec?.effect !== 'url_changed') {
      return { text: back
        ? 'Did not move: there is no earlier page in this tab\'s history.'
        : 'Did not move: there is no later page in this tab\'s history.' };
    }
    ctx.clearPageCache(tabId);
    const how = back ? 'Went back in history' : 'Went forward in history';
    const loadingNote = stillLoadingNote(outcome.exec?.loadTimedOut);
    const out: ToolOutcome = {
      text: `${how}${reasonSuffix}${loadingNote}${ctx.dialogNote(tabId)}${await ctx.arrivedPageText(tabId, rt)}`
    };
    return await ctx.attachFreshScreenshot(tabId, out, '\nA fresh screenshot of this page is attached.', ctx.backgroundTabNote(tabId));
  };
}

export const goBack: ToolHandler = historyStep(true);

export const goForward: ToolHandler = historyStep(false);
