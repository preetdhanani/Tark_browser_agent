
import { describeRestrictedUrl } from './tabs.ts';
import { checkWebUrl } from '../research/urlPolicy.ts';
import { inputDispatcher } from './input.ts';
import type { ActionPayload, DispatchOptions, DispatchResult } from './input.ts';
import type { FramePort } from './frames.ts';
import { isJsonObject, readJsonString } from '../../shared/json.ts';
import type { JsonValue } from '../../shared/json.ts';
import type { ExecResult, RunRuntime } from '../runner/runtimeRegistry.ts';
import type { EffectDetail, OneShot } from '../types.ts';

export interface DispatchActionResult {
  success: boolean;
  message?: string;
  error?: string;
  label?: string | null;
  submitted?: boolean;
  result?: JsonValue;
  results?: JsonValue;
  pageText?: string;
  via?: 'cdp' | 'synthetic' | 'background';
  effect?: string;
  urlAfter?: string;
  stale?: boolean;
  obscuredBy?: string;
  syntheticReason?: string;
  effectDetail?: EffectDetail;
  fieldText?: string | null;
  securityRefusal?: boolean;
}

export interface ExecuteActionDeps {
  runRuntime?: RunRuntime;
  docId?: string;
  signal?: AbortSignal;
  dispatchAction?: (tabId: number, action: ActionPayload, opts: DispatchOptions) => Promise<DispatchActionResult>;
  tabInfo?: (tabId: number) => Promise<{ url: string; title: string; windowId: number; groupId: number; status: string } | null>;
  waitForTabComplete?: (tabId: number, ms: number, signal?: AbortSignal) => Promise<void>;
  watchLoadStart?: (tabId: number, ms: number, signal?: AbortSignal) => Promise<boolean>;
  waitDomQuiet?: (tabId: number, quietMs: number, maxMs: number) => Promise<void>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  actionDelayMs?: number;
  beginProbe?: (tabId: number) => Promise<void>;
  readProbe?: (tabId: number) => Promise<EffectDetail | null>;
  isTabInScope?: (tabId: number) => Promise<boolean>;
  frames?: FramePort;
}

export const LOAD_START_WINDOW_MS = 500;

export const LOAD_COMPLETE_MAX_MS = 10_000;

export function stillLoadingNote(timedOut: boolean | undefined): string {
  return timedOut ? ` (page was still loading after ${Math.round(LOAD_COMPLETE_MAX_MS / 1000)}s)` : '';
}

export const SETTLE_QUIET_MAX_MS = 1500;

export const WAIT_POLL_MS = 2000;

const WAIT_EARLY_WAKE_CHARS = 8;

export function watchLoadStartWithChrome(tabId: number, ms: number, signal?: AbortSignal): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.onUpdated) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(listener); } catch { done = true; }
      resolve(value);
    };
    const listener = (updatedTabId: number, changeInfo: { status?: string; url?: string }) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'loading') finish(true);
    };
    const timer = setTimeout(() => finish(false), ms);
    chrome.tabs.onUpdated.addListener(listener);
    signal?.addEventListener('abort', () => finish(false), { once: true });
  });
}

const OBSERVED_VERBS = new Set(['click', 'click_at', 'hover', 'hover_at', 'type', 'press_key', 'scroll']);

export function tabGoneText(tabId: number): string {
  return `The target tab [${tabId}] no longer exists (it was probably closed). Open the page you want automated and start the task again.`;
}

function toEffect(raw: string | undefined, fallback: ExecResult['effect']): ExecResult['effect'] {
  switch (raw) {
    case 'url_changed':
    case 'dom_changed':
    case 'value_set':
    case 'focus_changed':
    case 'none':
    case 'unknown':
      return raw;
    default:
      return fallback;
  }
}

export async function executeAction(
  tabId: number,
  action: ActionPayload,
  deps: ExecuteActionDeps
): Promise<ExecResult> {
  const signal = deps.signal ?? deps.runRuntime?.control.stepSignal();
  const verb = typeof action.action === 'string' ? action.action : '';

  if (signal?.aborted) {
    return {
      success: false,
      error: 'Action aborted',
      via: verb === 'navigate' || verb === 'go_back' || verb === 'go_forward' ? 'background' : 'cdp',
      effect: 'none',
    };
  }

  const runtimeBrowser = deps.runRuntime?.browser;
  const readTab = deps.tabInfo ?? (runtimeBrowser ? (tId: number) => runtimeBrowser.tabInfo(tId) : null);
  let initialTabUrl = '';
  if (readTab) {
    const tabInfo = await readTab(tabId).catch(() => null);
    if (!tabInfo) {
      return { success: false, error: tabGoneText(tabId), via: 'background', effect: 'none' };
    }
    initialTabUrl = tabInfo.url ?? '';
    const restricted = describeRestrictedUrl(tabInfo.url ?? '');
    if (restricted) {
      return { success: false, error: `Refused by security policy: ${restricted}`, via: 'background', effect: 'none' };
    }
    const scopeCheck = deps.isTabInScope ?? (runtimeBrowser ? (tId: number) => runtimeBrowser.isTabInScope(tId) : null);
    if (scopeCheck && !(await scopeCheck(tabId).catch(() => false))) {
      return {
        success: false,
        error: 'Refused by security policy: that tab is outside this run\'s scope (it is not in the run\'s tab sandbox), so no action was sent to it.',
        via: 'background',
        effect: 'none',
      };
    }
  }

  if (verb === 'navigate' && action?.url) {
    const restriction = describeRestrictedUrl(action.url);
    if (restriction) {
      return {
        success: false,
        error: restriction,
        via: 'background',
        effect: 'none',
      };
    }

    const checked = checkWebUrl(action.url);
    if (!checked.ok) {
      return {
        success: false,
        error: `Navigate target refused: ${checked.error}`,
        via: 'background',
        effect: 'none',
      };
    }
  }

  const getTabUrl = async (tId: number): Promise<string> => {
    if (!readTab) return '';
    const info = await readTab(tId).catch(() => null);
    return info?.url ?? '';
  };

  const waitComplete = async (tId: number, ms: number): Promise<boolean> => {
    try {
      if (deps.waitForTabComplete) {
        await deps.waitForTabComplete(tId, ms, signal);
      } else if (deps.runRuntime) {
        await deps.runRuntime.browser.waitForTabComplete(tId, ms, { signal, throwOnTimeout: true });
      }
      return false;
    } catch {
      return !signal?.aborted;
    }
  };

  const waitQuiet = async (tId: number, quietMs: number, maxMs: number): Promise<void> => {
    if (deps.waitDomQuiet) {
      await deps.waitDomQuiet(tId, quietMs, maxMs).catch(() => undefined);
    } else if (deps.runRuntime) {
      await deps.runRuntime.browser.waitDomQuiet(tId, quietMs, maxMs).catch(() => undefined);
    }
  };

  if (verb === 'wait') {
    const urlBefore = initialTabUrl || (await getTabUrl(tabId));
    const starter = deps.beginProbe ?? (deps.dispatchAction ? null : (tId: number) => inputDispatcher.beginProbe(tId));
    if (starter) await starter(tabId).catch(() => undefined);
    const rawWait = Number(action.amount ?? action.seconds ?? 1);
    const waitSec = Number.isFinite(rawWait) ? Math.min(30, Math.max(1, rawWait)) : 1;
    const sleepFn =
      deps.sleep ??
      ((ms: number, sig?: AbortSignal) =>
        deps.runRuntime?.clock ? deps.runRuntime.clock.sleep(ms, sig) : new Promise<void>((r) => { setTimeout(r, ms); }));
    const reader = deps.readProbe ?? (deps.dispatchAction ? null : (tId: number) => inputDispatcher.readProbe(tId));
    const totalMs = waitSec * 1000;
    const canPoll = Boolean(readTab || reader) && totalMs > WAIT_POLL_MS;
    let sleptMs = 0;
    let afterInfo: { url: string; title: string; windowId: number; groupId: number; status: string } | null = null;
    let effectDetail: EffectDetail | null = null;
    let wokeEarly = false;
    while (sleptMs < totalMs) {
      const chunkMs = canPoll ? Math.min(WAIT_POLL_MS, totalMs - sleptMs) : totalMs - sleptMs;
      try {
        await sleepFn(chunkMs, signal);
      } catch (error) {
        if (signal?.aborted) {
          return { success: false, error: 'Action aborted', via: 'background', effect: 'none' };
        }
        throw error;
      }
      if (signal?.aborted) {
        return { success: false, error: 'Action aborted', via: 'background', effect: 'none' };
      }
      sleptMs += chunkMs;
      afterInfo = readTab ? await readTab(tabId).catch(() => null) : null;
      const currentUrl = afterInfo?.url ?? '';
      const urlMoved = Boolean(currentUrl && urlBefore && currentUrl !== urlBefore);
      if (afterInfo?.status === 'loading' || urlMoved) {
        wokeEarly = sleptMs < totalMs;
        break;
      }
      effectDetail = reader ? await reader(tabId).catch(() => null) : null;
      const earlyDomChange = Boolean(
        effectDetail
        && (effectDetail.base === false
          || effectDetail.scrollChanged === true
          || (effectDetail.textChanged === true && effectDetail.changedChars >= WAIT_EARLY_WAKE_CHARS))
      );
      if (earlyDomChange) {
        wokeEarly = sleptMs < totalMs;
        break;
      }
    }
    const waitedSec = Math.max(1, Math.round(sleptMs / 1000));
    const earlyNote = wokeEarly ? ' (page updated early)' : '';
    let urlAfter = afterInfo?.url ?? '';
    let loadTimedOut = false;
    if (afterInfo?.status === 'loading' || (urlAfter && urlBefore && urlAfter !== urlBefore)) {
      loadTimedOut = await waitComplete(tabId, LOAD_COMPLETE_MAX_MS);
      await waitQuiet(tabId, 300, SETTLE_QUIET_MAX_MS);
      urlAfter = (await getTabUrl(tabId)) || urlAfter;
    }
    const timeoutNote = stillLoadingNote(loadTimedOut);
    if (urlAfter && urlBefore && urlAfter !== urlBefore) {
      const urlResult: ExecResult = { success: true, message: `Waited ${waitedSec}s${earlyNote}${timeoutNote}`, via: 'background', effect: 'url_changed', urlAfter };
      if (loadTimedOut) urlResult.loadTimedOut = true;
      return urlResult;
    }
    const changed = Boolean(effectDetail && (effectDetail.base === false || effectDetail.textChanged || effectDetail.focusChanged || effectDetail.scrollChanged));
    const waitResult: ExecResult = {
      success: true,
      message: `Waited ${waitedSec}s${earlyNote}${timeoutNote}`,
      via: 'background',
      effect: changed ? 'dom_changed' : 'none',
    };
    if (loadTimedOut) waitResult.loadTimedOut = true;
    if (effectDetail) waitResult.effectDetail = effectDetail;
    return waitResult;
  }

  const loadStarted = async (tId: number, urlBefore: string): Promise<boolean> => {
    const info = deps.tabInfo
      ? await deps.tabInfo(tId).catch(() => null)
      : deps.runRuntime
        ? await deps.runRuntime.browser.tabInfo(tId).catch(() => null)
        : null;
    if (info?.status === 'loading') return true;
    if (info?.url && urlBefore && info.url !== urlBefore) return info.status !== 'complete';
    const watch = deps.watchLoadStart ?? watchLoadStartWithChrome;
    return await watch(tId, LOAD_START_WINDOW_MS, signal).catch(() => false);
  };

  const doSleep = async (ms: number): Promise<void> => {
    if (deps.sleep) {
      await deps.sleep(ms, signal).catch(() => undefined);
    } else if (deps.runRuntime?.clock) {
      await deps.runRuntime.clock.sleep(ms, signal).catch(() => undefined);
    } else {
      await new Promise<void>((r) => { setTimeout(r, ms); });
    }
  };

  const isInteractive = verb === 'click' || verb === 'click_at' || verb === 'type' || verb === 'press_key';
  if (isInteractive) deps.runRuntime?.markInteractionStart?.(tabId);
  try {
    const urlBefore = await getTabUrl(tabId);
    const isNav = verb === 'navigate' || verb === 'go_back' || verb === 'go_forward';

    const dispatchBrowserNav = async (): Promise<DispatchResult | null> => {
      const browser = deps.runRuntime?.browser;
      if (deps.dispatchAction || !browser) return null;
      if (verb === 'navigate' && typeof browser.navigate === 'function') {
        await browser.navigate(tabId, String(action.url));
        return { success: true, message: `Navigating to ${String(action.url)}`, via: 'background', effect: 'none' };
      }
      if (verb === 'go_back' && typeof browser.goBack === 'function') {
        await browser.goBack(tabId);
        return { success: true, message: 'Going back', via: 'background', effect: 'none' };
      }
      if (verb === 'go_forward' && typeof browser.goForward === 'function') {
        await browser.goForward(tabId);
        return { success: true, message: 'Going forward', via: 'background', effect: 'none' };
      }
      return null;
    };

    const dispatchOpts: DispatchOptions = {
      docId: deps.docId,
      signal,
      sleep:
        deps.sleep ??
        ((ms, s) =>
          deps.runRuntime?.clock
            ? deps.runRuntime.clock.sleep(ms, s)
            : new Promise<void>((r) => { setTimeout(r, ms); })),
      control: deps.runRuntime
        ? {
            stopRequested: deps.runRuntime.control.stopRequested,
            pauseRequested: deps.runRuntime.control.pauseRequested,
            signal,
          }
        : undefined,
    };
    if (deps.frames) dispatchOpts.frames = deps.frames;

    const navRes = isNav ? await dispatchBrowserNav() : null;
    const res: DispatchActionResult = navRes
      ?? (deps.dispatchAction
        ? await deps.dispatchAction(tabId, action, { docId: deps.docId, signal })
        : await inputDispatcher.dispatchAction(tabId, action, dispatchOpts));

    const viaSynthetic = res.via === 'synthetic';
    let effect = toEffect(res.effect, res.success && !viaSynthetic ? 'dom_changed' : 'none');
    if (verb === 'find_element' || verb === 'read_page' || verb === 'query_table') effect = 'none';
    const isClick = verb === 'click' || verb === 'click_at';
    const isTypeSubmit = verb === 'type' && (res.submitted || Boolean(action?.submit));
    const isPressNav = verb === 'press_key' && effect === 'url_changed';

    let urlAfter = '';
    let loadTimedOut = false;
    if (res.success && (isNav || isClick || isTypeSubmit || isPressNav)) {
      if (!action?.expected_outcome && await loadStarted(tabId, urlBefore)) {
        loadTimedOut = await waitComplete(tabId, LOAD_COMPLETE_MAX_MS);
      }
      urlAfter = await getTabUrl(tabId);
      if (urlAfter && urlBefore !== urlAfter) {
        effect = 'url_changed';
      } else if (isNav) {
        effect = 'none';
      }
    }

    if (res.success && (isNav || isClick || isTypeSubmit || verb === 'scroll' || verb === 'press_key' || verb === 'hover' || verb === 'hover_at')) {
      await waitQuiet(tabId, 300, SETTLE_QUIET_MAX_MS);
    }

    let effectDetail: EffectDetail | undefined = res.effectDetail;
    if (res.success && OBSERVED_VERBS.has(verb)) {
      const reader = deps.readProbe ?? (deps.dispatchAction ? null : (tId: number) => inputDispatcher.readProbe(tId));
      const settled = reader ? await reader(tabId).catch(() => null) : null;
      if (settled) effectDetail = settled;
    }

    const isReadOnly = verb === 'read_page' || verb === 'find_element' || verb === 'query_table';
    const delay = deps.actionDelayMs ?? 0;
    if (res.success && !isReadOnly && delay > 0) {
      await doSleep(delay);
    }

    let oneShot: OneShot | undefined = undefined;
    if (verb === 'read_page' && res.success) {
      const resultObj = isJsonObject(res.result) ? res.result : null;
      const pageText = (resultObj ? readJsonString(resultObj, 'pageText') : undefined) ?? res.pageText ?? res.message ?? '';
      const rawNote = resultObj ? readJsonString(resultObj, 'note') : undefined;
      const note = rawNote || undefined;
      oneShot = { label: note ? `Page Text (${note})` : 'Page Text', text: pageText, step: action.step ?? 0 };
      if (note) oneShot.note = note;
    }

    const timeoutSuffix = stillLoadingNote(loadTimedOut);
    const findMessage = res.message ? `${res.message}${timeoutSuffix}` : (timeoutSuffix ? timeoutSuffix.trim() : res.message);
    if (verb === 'find_element' && res.success) {
      oneShot = { label: 'Element Matches', text: findMessage ?? '', step: action.step ?? 0 };
    }

    const out: ExecResult = {
      success: res.success,
      message: findMessage,
      error: res.error,
      label: res.label ?? undefined,
      submitted: res.submitted,
      result: res.result ?? res.results ?? undefined,
      resultData: res.result ?? res.results ?? undefined,
      via: isNav ? 'background' : (res.via ?? 'cdp'),
      effect,
      urlAfter: urlAfter || res.urlAfter || undefined,
      syntheticReason: res.syntheticReason,
      oneShot,
    };
    if (loadTimedOut) out.loadTimedOut = true;
    if (res.stale) out.stale = res.stale;
    if (res.obscuredBy) out.obscuredBy = res.obscuredBy;
    if (res.securityRefusal) out.securityRefusal = res.securityRefusal;
    if (effectDetail) out.effectDetail = effectDetail;
    if (res.fieldText !== undefined) out.fieldText = res.fieldText;
    return out;
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      via: verb === 'navigate' || verb === 'go_back' || verb === 'go_forward' ? 'background' : 'synthetic',
      effect: 'none',
    };
  } finally {
    if (isInteractive) deps.runRuntime?.markInteractionEnd?.(tabId);
  }
}
