import { isJsonObject } from '../shared/json.ts';

import { isGeminiStreamCut } from './boot/rejections.ts';
import { lastRuntimeError, isValidWebTab, isDisposableTab } from './browser/tabs.ts';
import { AgentRunner } from './runner/AgentRunner.ts';
import { partialResultEntry } from './mcp/historyEntries.ts';
import { callProvider, fetchAvailableModels, getFallbackModels } from './llm/index.ts';
import { resolveEffortSupport } from './llm/effort.ts';
import type { EffortLevel } from './llm/effort.ts';
import type { LlmSettings } from './llm/types.ts';
import { getEffectiveContextWindow, DEFAULT_CONTEXT_WINDOW } from './llm/models.ts';
import { timeoutMsOf } from './llm/settings.ts';
import { archive, BUILTIN_PROVIDER_IDS, Storage } from '../shared/storage.ts';
import { Logger } from '../shared/logger.ts';
import { BUILD_STAMP } from '../shared/build.ts';
import { cdp } from './browser/cdp.ts';

self.addEventListener('error', (event: ErrorEvent) => {
  Logger.error('Background', '[UNCAUGHT_ERROR] Uncaught exception in service worker', event.error || event.message);
});
self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
  if (isGeminiStreamCut(event.reason)) {
    event.preventDefault();
    Logger.info('Background', '[GEMINI_STREAM_CUT] Ignored the Google SDK\'s unhandled rejection of a cut stream: the call itself already failed and was logged.');
    return;
  }
  Logger.error('Background', '[UNHANDLED_REJECTION] Unhandled promise rejection in service worker', event.reason);
});

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface DefaultIdleState {
  status: string;
  stepCount: number;
  task: string;
  history: Array<never>;
  planSteps: Array<never>;
  currentPhase: string;
  pauseReason: null;
  pendingApproval: null;
  pendingConfirm: null;
  stateVersion: number;
  bootId: string;
  tarkGroupId: null;
  effort: null;
  effortProfile: null;
  runStats: null;
  chatId: null;
  context: {
    used: number;
    window: number;
    windowSource: string;
    estimated: boolean;
    summarizedTurns: number;
    hasEarlierTurn: boolean;
    compacting: boolean;
  };
}

function defaultIdleState(): DefaultIdleState {
  return {
    status: 'idle',
    stepCount: 0,
    task: '',
    history: [],
    planSteps: [],
    currentPhase: '',
    pauseReason: null,
    pendingApproval: null,
    pendingConfirm: null,
    stateVersion: 0,
    bootId: '',
    tarkGroupId: null,
    effort: null,
    effortProfile: null,
    runStats: null,
    chatId: null,
    context: { used: 0, window: DEFAULT_CONTEXT_WINDOW, windowSource: 'default', estimated: false, summarizedTurns: 0, hasEarlierTurn: false, compacting: false }
  };
}

export interface BackgroundSession {
  engine: AgentRunner;
  ports: Set<chrome.runtime.Port>;
  lastBroadcastHadNoListeners: boolean;
  ownerTabId: number;
}

interface PendingChildTab {
  session: BackgroundSession;
  groupPromise: Promise<number | null>;
  resolve: (tabId: number | null) => void;
  isCancelled: () => boolean;
}

const sessions = new Map<number, BackgroundSession>();
const chatOperations = new Set<string>();

if (typeof chrome !== 'undefined') {
  chrome.runtime?.onInstalled?.addListener(() => {
    void (async () => {
      try {
        await archive();
      } catch (error) {
        Logger.error('Background', 'Could not open history', error);
      }
    })();
  });
}

async function deleteChat(id: string): Promise<void> {
  const all = [...new Set(sessions.values())];
  await Promise.all(all.map(s => s.engine.restorePromise));
  const owner = all.find(s => s.engine.chatId === id)?.engine;
  if (owner && !owner.claimForTask().success) throw new Error('Stop the task before deleting this chat.');
  try {
    await Storage.deleteSession(id);
    if (owner?.chatId === id) owner.clearHistory();
    const snapshots = await chrome.storage.session.get(null);
    const keys = Object.keys(snapshots).filter(key => key.startsWith('sf:run:') && isJsonObject(snapshots[key]) && snapshots[key].chatId === id);
    if (keys.length) await chrome.storage.session.remove(keys);
    const channel = new BroadcastChannel('tark-history');
    channel.postMessage(id);
    channel.close();
  } finally {
    owner?.releaseTaskClaim();
  }
}
const pendingChildTabs = new Map<number, PendingChildTab>();

function settlePendingChild(tabId: number, result: number | null): void {
  const pending = pendingChildTabs.get(tabId);
  if (!pending) return;
  pendingChildTabs.delete(tabId);
  pending.resolve(result);
}

function clearPendingChildrenForSession(session: BackgroundSession): void {
  for (const [tabId, pending] of Array.from(pendingChildTabs.entries())) {
    if (pending.session !== session) continue;
    pendingChildTabs.delete(tabId);
    pending.resolve(null);
  }
}

function adoptTabIntoSession(session: BackgroundSession, tabId?: number | null): void {
  if (!tabId || sessions.get(tabId) === session) return;
  sessions.set(tabId, session);
  Logger.debug('Background', `[SESSION_EXTENDED] Session from tab [${session.ownerTabId}] now also covers tab [${tabId}].`);
}

const START_URL = 'https://www.google.com';

interface SessionRef {
  current: BackgroundSession | undefined;
}

function getOrCreateSession(tabId: number, windowId?: number): BackgroundSession {
  const existing = sessions.get(tabId);
  if (existing) return existing;

  const sessionRef: SessionRef = { current: undefined };
  const engine = new AgentRunner(tabId, windowId, {
    onTabAdopted: (adoptedId) => {
      const current = sessionRef.current;
      if (!current) return;
      adoptTabIntoSession(current, adoptedId);
      setPanelVisibility(adoptedId, true);
    },
    onTabReleased: (releasedId) => {
      const current = sessionRef.current;
      if (!current || releasedId === current.ownerTabId) return;
      if (sessions.get(releasedId) === current) sessions.delete(releasedId);
      setPanelVisibility(releasedId, false);
    },
    isGroupClaimed: (groupId) => {
      const current = sessionRef.current;
      for (const other of new Set(sessions.values())) {
        if (current && other === current) continue;
        for (const gid of other.engine.tarkGroupIds.values()) {
          if (gid === groupId) return true;
        }
      }
      return false;
    }
  });
  const session: BackgroundSession = { engine, ports: new Set<chrome.runtime.Port>(), lastBroadcastHadNoListeners: false, ownerTabId: tabId };
  sessionRef.current = session;
  sessions.set(tabId, session);

  const created = session;
  engine.setStateChangeCallback((state) => {
    broadcastToSession(created, 'STATE_UPDATE', state);
    syncKeepaliveAlarm();
  });

  Logger.debug('Background', `[SESSION_CREATED] New session for tab [${tabId}].`);
  return created;
}

function endSessionForClosedTab(tabId: number): void {
  settlePendingChild(tabId, null);
  const session = sessions.get(tabId);
  if (!session) {
    AgentRunner.dropStoredState(tabId);
    return;
  }
  sessions.delete(tabId);

  if (session.ownerTabId !== tabId) {
    session.engine.forgetTab(tabId);
    if (session.engine.activeTabId === tabId) {
      const nextTabId = session.engine.fallbackTabId(tabId);
      session.engine.activeTabId = nextTabId;
      if (nextTabId !== null) {
        Logger.info('Background', `[TAB_FALLBACK] The working tab [${tabId}] closed. The run continues on tab [${nextTabId}].`);
      }
      void verifyFallbackTab(session, nextTabId);
    }
    Logger.debug('Background', `[SESSION_TAB_CLOSED] Tab [${tabId}] closed, but its session lives on in its owner tab [${session.ownerTabId}].`);
    return;
  }

  clearPendingChildrenForSession(session);
  for (const [otherTabId, other] of Array.from(sessions.entries())) {
    if (other === session) {
      sessions.delete(otherTabId);
      setPanelVisibility(otherTabId, false);
    }
  }

  const ended = session.engine.endRun('stopped', partialResultEntry(TAB_CLOSED_TEXT, 'stopped'));
  session.engine.dispose();
  if (!ended) void session.engine.detachAllTabs();
  AgentRunner.forgetSession(session.engine.sessionId);
  Logger.debug('Background', `[SESSION_CLOSED] Tab [${tabId}] closed. Its session and persisted state are gone.`);
  syncKeepaliveAlarm();
}

const TAB_CLOSED_TEXT = 'The tab of this run was closed, so the run stopped.';

function moveSessionToReplacedTab(addedTabId: number, removedTabId: number): void {
  const session = sessions.get(removedTabId);
  if (!session) return;
  sessions.delete(removedTabId);
  sessions.set(addedTabId, session);
  const pending = pendingChildTabs.get(removedTabId);
  if (pending) {
    pendingChildTabs.delete(removedTabId);
    pending.resolve(null);
  }
  if (session.ownerTabId === removedTabId) session.ownerTabId = addedTabId;
  session.engine.replaceTab(removedTabId, addedTabId);
  Logger.info('Background', `[TAB_REPLACED] Chrome replaced tab [${removedTabId}] with tab [${addedTabId}]; its session moved with it.`);
}

function toTabPromise(result: void | PromiseLike<chrome.tabs.Tab | undefined>): PromiseLike<chrome.tabs.Tab | undefined> | null {
  if (result && typeof result === 'object' && typeof result.then === 'function') {
    return result;
  }
  return null;
}

function tabStillExists(tabId: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.get) {
      resolve(true);
      return;
    }
    const maybePromise = toTabPromise(chrome.tabs.get(tabId, (t: chrome.tabs.Tab | undefined) => {
      resolve(Boolean(t) && !lastRuntimeError());
    }));
    if (maybePromise) {
      maybePromise.then((t: chrome.tabs.Tab | undefined) => resolve(Boolean(t)), () => resolve(false));
    }
  });
}

async function verifyFallbackTab(session: BackgroundSession, candidateId: number | null): Promise<void> {
  if (candidateId === null) return;
  if (await tabStillExists(candidateId)) return;
  session.engine.forgetTab(candidateId);
  if (session.engine.activeTabId === candidateId) {
    session.engine.activeTabId = session.engine.fallbackTabId(candidateId);
  }
}

if (typeof chrome !== 'undefined') {
  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId: number) => {
      void cdp.detach(tabId);
      endSessionForClosedTab(tabId);
    });
  }

  if (chrome.tabs && chrome.tabs.onReplaced) {
    chrome.tabs.onReplaced.addListener((addedTabId: number, removedTabId: number) => {
      void cdp.detach(removedTabId);
      moveSessionToReplacedTab(addedTabId, removedTabId);
    });
  }

  if (chrome.tabGroups && chrome.tabGroups.onRemoved) {
    chrome.tabGroups.onRemoved.addListener((group: chrome.tabGroups.TabGroup) => {
      if (!group) return;
      for (const session of new Set(sessions.values())) {
        for (const [windowId, groupId] of Array.from(session.engine.tarkGroupIds.entries())) {
          if (groupId !== group.id) continue;
          Logger.debug('Background', `[TAB_SANDBOX] Tark tab group [${group.id}] was closed by user (window [${windowId}]).`);
          session.engine.tarkGroupIds.delete(windowId);
          void session.engine.persistState();
        }
      }
    });
  }
}

Logger.setBroadcastCallback((logEntry: unknown) => {
  broadcastToAllSidepanels('LOG_ENTRY', logEntry);
});


function initSidePanelBehavior(): void {
  if (typeof chrome !== 'undefined' && chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch((error: unknown) => {
      Logger.debug('Background', '[SIDEPANEL_BEHAVIOR_ERROR] setPanelBehavior rejected', error);
    });
  }
}

initSidePanelBehavior();

if (typeof chrome !== 'undefined' && chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener((tab: chrome.tabs.Tab) => {
    if (!(tab && tab.id)) return;

    setPanelVisibility(tab.id, true);

    if (chrome.sidePanel && chrome.sidePanel.open) {
      chrome.sidePanel.open({ tabId: tab.id }).catch((error: unknown) => {
        Logger.warn('Background', '[SIDEPANEL_OPEN_FAILED] chrome.sidePanel.open() was rejected', error);
      });
    }

    getOrCreateSession(tab.id, tab.windowId);

  });
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onConnect) {
  chrome.runtime.onConnect.addListener((port: chrome.runtime.Port) => {
    const match = port.name.match(/^(tark_sidepanel(?:_fresh)?)(?::(-?\d+))?$/);
    if (!match) return;
    if (match[2] === undefined) {
      Logger.warn('Background', '[PORT_CONNECT] Sidepanel UI connected without a tab id in the port name; ignoring the port until the panel resolves its tab.');
      return;
    }

    const tabId = Number(match[2]);

    const session = getOrCreateSession(tabId);
    session.ports.add(port);
    session.lastBroadcastHadNoListeners = false;
    Logger.debug('Background', `[PORT_CONNECT] Sidepanel UI connected to tab [${tabId}]. Active ports for this tab: ${session.ports.size}`);

    port.onDisconnect.addListener(() => {
      session.ports.delete(port);
      Logger.debug('Background', `[PORT_DISCONNECT] Sidepanel UI disconnected from tab [${tabId}]. Active ports for this tab: ${session.ports.size}`);
    });

    if (chrome.tabs && chrome.tabs.get) {
      chrome.tabs.get(tabId, (t: chrome.tabs.Tab) => {
        lastRuntimeError();
        if (t && t.windowId !== undefined) session.engine.windowId = t.windowId;
      });
    }

    void (async () => {
      try {
        await session.engine.restorePromise;
      } catch (error) {
        Logger.warn('Background', '[PORT_CONNECT] Session restore failed; proceeding with a clean state', error);
      }

      try {
        port.postMessage({ type: 'STATE_UPDATE', payload: session.engine.getState() });
      } catch (error) {
        Logger.warn('Background', 'Failed sending initial state update on port connect', error);
      }
    })();

    setPanelVisibility(tabId, true);
  });
}

export function broadcastToSession(session: BackgroundSession, type: string, payload: unknown): void {
  if (session.ports.size === 0) {
    if (!session.lastBroadcastHadNoListeners) {
      session.lastBroadcastHadNoListeners = true;
      Logger.debugSilent('Background', `[BROADCAST_DROPPED] No sidepanel connected for tab [${session.engine.sessionId}] - "${type}" updates are being generated but nothing can receive them until that tab's panel reconnects.`);
    }
    return;
  }
  session.lastBroadcastHadNoListeners = false;
  for (const port of Array.from(session.ports)) {
    try {
      port.postMessage({ type, payload });
    } catch (error) {
      session.ports.delete(port);
      const errMsg = errorText(error);
      Logger.debugSilent('Background', `[BROADCAST_ERROR] Dropped a dead sidepanel port for tab [${session.engine.sessionId}] while sending "${type}": ${errMsg}. Active ports for this tab: ${session.ports.size}`);
    }
  }
}

let isBroadcastingToAll = false;

function broadcastToAllSidepanels(type: string, payload: unknown): void {
  if (isBroadcastingToAll) return;
  isBroadcastingToAll = true;
  try {
    for (const session of new Set(sessions.values())) {
      broadcastToSession(session, type, payload);
    }
  } finally {
    isBroadcastingToAll = false;
  }
}

const KEEPALIVE_ALARM_NAME = 'tark_keepalive';
const KEEPALIVE_INTERVAL_MS = 20_000;
let keepaliveIntervalId: ReturnType<typeof setInterval> | null = null;

function anySessionActive(): boolean {
  for (const session of sessions.values()) {
    if (session.engine.status === 'running' || session.engine.status === 'paused') return true;
  }
  return false;
}

function tryUnref(timer: number | { unref?: () => void }): void {
  if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') {
    timer.unref();
  }
}

function syncKeepaliveAlarm(): void {
  const shouldRun = anySessionActive();

  if (shouldRun && keepaliveIntervalId === null) {
    keepaliveIntervalId = setInterval(() => {
      try {
        chrome.runtime.getPlatformInfo(() => { void chrome.runtime.lastError; });
      } catch (error) {
        Logger.warn('Background', '[KEEPALIVE] Idle-timer ping failed', error);
      }
    }, KEEPALIVE_INTERVAL_MS);
    tryUnref(keepaliveIntervalId);
    Logger.debug('Background', '[KEEPALIVE_ON] A task is active somewhere - holding the service worker awake.');
  } else if (!shouldRun && keepaliveIntervalId !== null) {
    clearInterval(keepaliveIntervalId);
    keepaliveIntervalId = null;
    Logger.debug('Background', '[KEEPALIVE_OFF] No task active in any window - releasing the service worker.');
  }

  if (typeof chrome === 'undefined' || !chrome.alarms) return;
  try {
    if (shouldRun) {
      chrome.alarms.get(KEEPALIVE_ALARM_NAME, (alarm: chrome.alarms.Alarm | undefined) => {
        if (chrome.runtime.lastError) {
          Logger.warn('Background', '[KEEPALIVE] Could not read keepalive alarm', chrome.runtime.lastError.message);
          return;
        }
        if (!alarm) void chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
      });
    } else {
      void chrome.alarms.clear(KEEPALIVE_ALARM_NAME);
    }
  } catch (error) {
    Logger.warn('Background', '[KEEPALIVE] Could not sync keepalive alarm', error);
  }
}

function tabsInUse(): Set<number> {
  const ids = new Set<number>();
  for (const session of new Set(sessions.values())) {
    if (session.engine.status !== 'running' && session.engine.status !== 'paused') continue;
    for (const id of session.engine.sessionTabs) ids.add(id);
    const active = session.engine.activeTabId;
    if (typeof active === 'number') ids.add(active);
  }
  return ids;
}

if (typeof chrome !== 'undefined' && chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm: chrome.alarms.Alarm) => {
    if (alarm.name === 'tarka_keepalive') {
      void chrome.alarms.clear('tarka_keepalive');
      return;
    }
    if (alarm.name === KEEPALIVE_ALARM_NAME) {
      void cdp.reconcileLeakedTargets(tabsInUse());
      if (anySessionActive() && keepaliveIntervalId === null) {
        syncKeepaliveAlarm();
      }
    }
  });
}

Logger.debug('Background', `[WORKER_BOOT] Service worker started (build ${BUILD_STAMP}). MV3 restarts the worker frequently - this line marks a fresh incarnation.`);
void cdp.reconcileLeakedTargets(tabsInUse());

function releaseUserTabFromGroup(tab: chrome.tabs.Tab, groupIdForThisWindow?: number): void {
  if (!groupIdForThisWindow || typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.ungroup || typeof tab.id !== 'number') return;
  if (tab.groupId !== groupIdForThisWindow) return;
  chrome.tabs.ungroup(tab.id, () => {
    lastRuntimeError();
    Logger.debug('Background', `[TAB_RELEASED] Chrome auto-added the user's new Tab ID [${tab.id}] to the 'Tark' group [${groupIdForThisWindow}] because it was opened from a grouped tab. Removed it again - the group only ever holds tabs the agent itself opened (window [${tab.windowId}]).`);
  });
}

function finalizePendingChild(
  tabId: number,
  session: BackgroundSession,
  groupPromise: Promise<number | null>,
  resolve: (id: number | null) => void,
  isCancelled: () => boolean
): void {
  void groupPromise.then((gid) => {
    if (isCancelled() || !sessions.has(tabId) || session.engine.status !== 'running') {
      resolve(null);
      return;
    }
    if (gid !== null || session.engine.tarkGroupIds.size === 0) {
      Logger.debug('Background', `[NEW_TAB_DETECTED] Automation switching to newly opened Tab ID [${tabId}]`);
      session.engine.activeTabId = tabId;
      resolve(tabId);
    } else {
      session.engine.forgetTab(tabId);
      resolve(null);
    }
  }, () => resolve(null));
}

if (typeof chrome !== 'undefined' && chrome.tabs) {
  if (chrome.tabs.onCreated) {
    chrome.tabs.onCreated.addListener((tab: chrome.tabs.Tab) => {
      const session = tab.openerTabId !== undefined ? sessions.get(tab.openerTabId) : undefined;
      if (!session) return;

      if (session.engine.windowId !== 'default' && tab.windowId !== session.engine.windowId) return;

      const groupIdForThisWindow = session.engine.groupIdForWindow(tab.windowId);

      const openedByThisSession = tab.openerTabId !== undefined
        && session.engine.isExpectingChildTab(tab.openerTabId);
      if (!openedByThisSession) {
        if (groupIdForThisWindow) {
          Logger.debug('Background', `[TAB_LEFT_ALONE] Tab [${tab.id}] was opened by the user, not by automation - keeping it outside the 'Tark' group (window [${tab.windowId}]).`);
          releaseUserTabFromGroup(tab, groupIdForThisWindow);
        }
        return;
      }

      if (typeof tab.id !== 'number') return;
      const childId = tab.id;
      adoptTabIntoSession(session, childId);
      session.engine.adoptTab(childId);
      setPanelVisibility(childId, true);

      const groupPromise = session.engine.ensureTarkGroup(childId, tab.windowId).catch(() => null);
      const initialUrl = tab.url || tab.pendingUrl || '';
      let cancelled = false;
      let resolveReady: (id: number | null) => void = () => undefined;
      const ready = new Promise<number | null>((resolve) => {
        resolveReady = resolve;
        if (isValidWebTab({ url: initialUrl })) {
          finalizePendingChild(childId, session, groupPromise, resolve, () => cancelled);
        } else {
          pendingChildTabs.set(childId, { session, groupPromise, resolve, isCancelled: () => cancelled });
        }
      });
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        pendingChildTabs.delete(childId);
        resolveReady(null);
      };
      session.engine.recordChildTab(childId, ready, cancel);
    });
  }

  if (chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, updatedTab) => {
      const pending = pendingChildTabs.get(tabId);
      if (!pending) return;
      const url = changeInfo.url || updatedTab?.url || updatedTab?.pendingUrl || '';
      if (isValidWebTab({ url })) {
        pendingChildTabs.delete(tabId);
        finalizePendingChild(tabId, pending.session, pending.groupPromise, pending.resolve, pending.isCancelled);
      } else if (changeInfo.status === 'complete' && url && url !== 'about:blank') {
        pendingChildTabs.delete(tabId);
        pending.session.engine.forgetTab(tabId);
        pending.resolve(null);
      }
    });
  }

  if (chrome.tabs.onAttached) {
    chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
      const session = sessions.get(tabId);
      if (session && session.ownerTabId === tabId && typeof attachInfo?.newWindowId === 'number') {
        session.engine.windowId = attachInfo.newWindowId;
      }
    });
  }

  if (chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener((activeInfo: chrome.tabs.OnActivatedInfo) => {
      setPanelVisibility(activeInfo.tabId, sessions.has(activeInfo.tabId));
    });
  }
}

function setPanelVisibility(tabId: number, shouldShow: boolean): void {
  if (!tabId || typeof chrome === 'undefined' || !chrome.sidePanel || !chrome.sidePanel.setOptions) return;
  const opts = shouldShow
    ? { tabId, path: 'sidepanel/sidepanel.html', enabled: true }
    : { tabId, enabled: false };
  chrome.sidePanel.setOptions(opts, () => {
    lastRuntimeError();
  });
}

if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || (!changes.agent_settings && !changes.models_ctx_cache)) return;
    for (const session of new Set(sessions.values())) void session.engine.refreshContext();
  });
}

interface IncomingPayload extends LlmSettings {
  source?: string;
  message?: string;
  stack?: string;
  forceRefresh?: boolean;
  prompt?: string;
  effort?: EffortLevel;
  autoApprove?: boolean;
  decision?: 'approve' | 'reject';
  remember?: 'site';
  imageId?: string;
  sessionId?: string;
}

interface IncomingMessage {
  action?: string;
  tabId?: number | null;
  payload?: IncomingPayload;
}

interface FetchMeta {
  filteredCount?: number;
}

function errorStatusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

type BackgroundSendResponse = (response?: unknown) => void;

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((request: IncomingMessage | undefined, sender: chrome.runtime.MessageSender, sendResponse: BackgroundSendResponse) => {
    let handled: boolean;
    try {
      handled = routeMessage(request, sender, sendResponse);
    } catch (error) {
      Logger.error('Background', `[MESSAGE_ROUTER_ERROR] Uncaught exception handling action [${request?.action}]`, error);
      try {
        const errMsg = errorText(error);
        sendResponse({ success: false, error: `Internal error: ${errMsg}` });
      } catch {
        return false;
      }
      return false;
    }
    return handled;
  });
}

function routeMessage(
  request: IncomingMessage | undefined,
  sender: chrome.runtime.MessageSender,
  sendResponse: BackgroundSendResponse
): boolean {
  const { action, payload } = request || {};

  if (action === 'CLIENT_ERROR') {
    Logger.error('ClientError', `[${payload?.source || 'unknown'}] ${payload?.message || 'Unspecified client error'}`, payload?.stack || null);
    sendResponse({ success: true });
    return true;
  }

  if (action === 'FETCH_MODELS') {
    const providerId = payload?.provider;
    if (!providerId || (!BUILTIN_PROVIDER_IDS.includes(providerId) && !payload?.customProviders?.[providerId])) {
      sendResponse({ success: false, error: `Provider ${providerId ? `"${providerId}" ` : ''}is not configured for a model fetch. Open Settings and pick or add a provider.`, models: [] });
      return true;
    }
    const forceRefresh = Boolean(payload?.forceRefresh);
    const fetchMeta: FetchMeta = {};
    fetchAvailableModels(payload, forceRefresh, fetchMeta)
      .then((models) => sendResponse({ success: true, models, filteredCount: fetchMeta.filteredCount }))
      .catch((error: unknown) => {
        const savedCustom = payload?.customProviders?.[providerId]?.models;
        const fallbacks = Array.isArray(savedCustom) ? savedCustom : getFallbackModels(providerId);
        sendResponse({ success: false, error: errorText(error), status: errorStatusOf(error), models: fallbacks });
      });
    return true;
  }

  if (action === 'GET_BUILD') {
    sendResponse({ success: true, build: BUILD_STAMP });
    return true;
  }

  if (action === 'GET_EFFORT_SUPPORT') {
    resolveEffortSupport(payload || {})
      .then((support) => sendResponse({ success: true, support }))
      .catch((error: unknown) => sendResponse({ success: false, error: errorText(error) }));
    return true;
  }

  if (action === 'GET_CONTEXT_WINDOW') {
    getEffectiveContextWindow(payload || {})
      .then((window) => sendResponse({ success: true, window }))
      .catch((error: unknown) => sendResponse({ success: false, error: errorText(error) }));
    return true;
  }

  if (action === 'TEST_PROVIDER') {
    const probeSettings: LlmSettings = payload || {};
    const probeTimeoutMs = timeoutMsOf(probeSettings);
    const probeSignal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(probeTimeoutMs) : undefined;
    const startedAt = Date.now();
    callProvider(
      probeSettings.provider ?? 'gemini',
      probeSettings,
      [{ role: 'user', content: 'Reply with the single word: ok' }],
      'You are a connection test. Reply with the single word: ok.',
      { signal: probeSignal }
    )
      .then((reply) => sendResponse({ success: true, reply: reply.slice(0, 200), latencyMs: Date.now() - startedAt }))
      .catch((error: unknown) => sendResponse({ success: false, error: errorText(error), latencyMs: Date.now() - startedAt }));
    return true;
  }

  if (action === 'CLEAR_LOGS') {
    const requestedTabId = request?.tabId;
    if (requestedTabId !== undefined && requestedTabId !== null) {
      Logger.clearSessionLogs(String(requestedTabId));
    } else {
      Logger.clearLogs();
    }
    sendResponse({ success: true });
    return true;
  }

  const TAB_ACTIONS = new Set([
    'GET_AGENT_STATE',
    'START_TASK',
    'PAUSE_TASK',
    'RESUME_TASK',
    'STOP_TASK',
    'APPROVE_PLAN',
    'CONFIRM_ACTION',
    'CLEAR_HISTORY',
    'GET_SCREENSHOT',
    'COMPACT_CHAT',
    'DELETE_CHAT',
    'LOAD_CHAT'
  ]);

  if (action && TAB_ACTIONS.has(action)) {
    const targetTabId: number | null = request?.tabId !== undefined && request?.tabId !== null
      ? request.tabId
      : (sender?.tab?.id !== undefined ? sender.tab.id : (sessions.size > 0 ? (sessions.keys().next().value ?? 0) : null));

    if (targetTabId === null) {
      if (action === 'GET_AGENT_STATE') {
        Logger.logsRestored()
          .then(() => {
            sendResponse({ ...defaultIdleState(), logs: Logger.getLogsHistory() });
          })
          .catch((error: unknown) => {
            Logger.warn('Background', '[GET_AGENT_STATE] logsRestored failed', error);
            sendResponse({ ...defaultIdleState(), logs: Logger.getLogsHistory() });
          });
        return true;
      }
      Logger.warn('Background', `[TAB_ACTION] ${action} without a tab id and without any open session: refused.`);
      sendResponse({ success: false, error: 'No Tark session is open on any tab. Open the panel on a tab first.' });
      return true;
    }

    const session = getOrCreateSession(targetTabId);
    const runner = session.engine;

    if (action === 'GET_AGENT_STATE') {
      Promise.all([Logger.logsRestored(), runner.restorePromise.catch(() => {})])
        .then(() => {
          sendResponse({ ...runner.getState(), logs: Logger.getLogsForSession(String(runner.ownerTabId)) });
          void runner.refreshContext();
        })
        .catch((error: unknown) => {
          Logger.warn('Background', '[GET_AGENT_STATE] restore failed', error);
          sendResponse({ ...runner.getState(), logs: Logger.getLogsForSession(String(runner.ownerTabId)) });
        });
      return true;
    }

    if (action === 'COMPACT_CHAT') {
      const claim = runner.claimForTask();
      if (!claim.success) {
        sendResponse({ success: false, error: 'Stop the task before you compact the chat.' });
        return true;
      }
      runner.compactChat()
        .then((result) => sendResponse(result), (error: unknown) => sendResponse({ success: false, error: errorText(error) }))
        .finally(() => runner.releaseTaskClaim());
      return true;
    }

    if (action === 'START_TASK') {
      const claim = runner.claimForTask();
      if (!claim.success) {
        sendResponse(claim);
        return true;
      }

      getActiveTab(session, targetTabId)
        .then((tab) => {
          if (sessions.get(targetTabId) !== session || runner.isDisposed()) {
            runner.releaseTaskClaim();
            sendResponse({ success: false, error: 'Session closed before task could start.' });
            return;
          }
          if (!tab || typeof tab.id !== 'number') {
            runner.releaseTaskClaim();
            throw new Error('No automatable tab found. Tark cannot script Chrome\'s internal pages (chrome://…) - open a normal website such as https://google.com and try again.');
          }
          runner.startTask(payload?.prompt || '', tab.id, payload?.effort, payload?.autoApprove ?? true).catch((error: unknown) => {
            Logger.error('Background', '[START_TASK_ERROR] Uncaught exception starting task', error);
          });
          sendResponse({ success: true, tabId: tab.id, tabUrl: tab.url, tabTitle: tab.title });
        })
        .catch((error: unknown) => {
          runner.releaseTaskClaim();
          Logger.error('Background', 'Failed to start task', error);
          sendResponse({ success: false, error: errorText(error) });
        });
      return true;
    }

    if (action === 'PAUSE_TASK') {
      sendResponse(runner.pause());
      return true;
    }

    if (action === 'RESUME_TASK') {
      sendResponse(runner.resume());
      return true;
    }

    if (action === 'STOP_TASK') {
      sendResponse(runner.stop());
      return true;
    }

    const replyWhenDone = (work: Promise<unknown>): true => {
      work.then(() => sendResponse({ success: true }), (error: unknown) => sendResponse({ success: false, error: errorText(error) }));
      return true;
    };

    if (action === 'APPROVE_PLAN') return replyWhenDone(runner.approvePlan(payload));
    if (action === 'CONFIRM_ACTION') {
      const decision = payload?.decision === 'approve' ? 'approve' : 'reject';
      return replyWhenDone(Promise.resolve(runner.confirmAction(decision, payload?.remember)));
    }

    if (action === 'GET_SCREENSHOT') {
      runner.getScreenshot(String(payload?.imageId || '')).then((held) => {
        sendResponse(held ? { success: true, data: held.data, mediaType: held.mediaType } : { success: false, error: 'That picture is no longer kept.' });
      }, (error: unknown) => sendResponse({ success: false, error: errorText(error) }));
      return true;
    }

    if (action === 'CLEAR_HISTORY') {
      runner.clearHistory();
      sendResponse({ success: true });
      return true;
    }

    if (action === 'LOAD_CHAT' || action === 'DELETE_CHAT') {
      const chatId = String(payload?.sessionId || '');
      if (!chatId || chatOperations.has(chatId)) {
        sendResponse({ success: false, error: 'Chat unavailable or busy. Try again.' });
        return true;
      }
      if (action === 'DELETE_CHAT') {
        chatOperations.add(chatId);
        void (async () => {
          try {
            await deleteChat(chatId);
            sendResponse({ success: true });
          } catch (error) {
            sendResponse({ success: false, error: errorText(error) });
          } finally {
            chatOperations.delete(chatId);
          }
        })();
        return true;
      }
      const holder = [...new Set(sessions.values())].find((other) => other !== session && other.engine.chatId === chatId && other.engine.history.length > 0);
      if (holder) {
        sendResponse({ success: false, error: 'This chat is open in another tab. Start a new chat there first, or keep working on it in that tab.' });
        return true;
      }
      chatOperations.add(chatId);
      runner.loadChat(chatId).finally(() => chatOperations.delete(chatId)).then(sendResponse, (error: unknown) => sendResponse({ success: false, error: errorText(error) }));
      return true;
    }
  }

  Logger.warn('Background', `[UNKNOWN_ACTION] Received an unrecognised message action: "${action}". Ignoring.`);
  sendResponse({ success: false, error: `Unknown action: ${action}` });
  return true;
}

function activateTab(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.update) {
      resolve();
      return;
    }
    chrome.tabs.update(tabId, { active: true }, () => {
      lastRuntimeError();
      resolve();
    });
  });
}

function sessionTabIds(session: BackgroundSession): Array<number> {
  const ids: Array<number> = [];
  for (const [tabId, s] of sessions.entries()) {
    if (s === session && typeof tabId === 'number') ids.push(tabId);
  }
  return ids;
}

async function getActiveTab(session: BackgroundSession, requestingTabId?: number): Promise<chrome.tabs.Tab | null> {
  if (!session) return null;

  try {
    await session.engine.restorePromise;
  } catch (error) {
    Logger.warn('Background', '[TAB_PICK] Session restore failed; picking a tab from a clean state', error);
  }

  const candidates = await Promise.all(sessionTabIds(session).map((id) => new Promise<chrome.tabs.Tab | null>((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.get) {
      resolve(null);
      return;
    }
    chrome.tabs.get(id, (t) => { lastRuntimeError(); resolve(t || null); });
  })));
  const live = candidates.filter((t): t is chrome.tabs.Tab => Boolean(t));
  const requested = typeof requestingTabId === 'number' ? live.find((t) => t.id === requestingTabId) || null : null;
  const validTab = (requested && isValidWebTab(requested) ? requested : null)
    || live.find((t) => t.active && isValidWebTab(t))
    || live.find((t) => t.id === session.ownerTabId && isValidWebTab(t))
    || live.find((t) => isValidWebTab(t))
    || null;

  if (validTab) {
    return validTab;
  }

  const focused = requested || live.find((t) => t.active) || live.find((t) => t.id === session.ownerTabId) || live[0] || null;

  if (focused && typeof focused.id === 'number' && isDisposableTab(focused) && typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.update) {
    const focusedTabId = focused.id;
    Logger.debug('Background', `[TAB_REUSED] The session's tab [${focusedTabId}] (${focused.url}) is an empty page, so this task runs in it rather than opening another tab beside it.`);
    try {
      await session.engine.ensureTarkGroup(focusedTabId, focused.windowId);
    } catch (error) {
      Logger.warn('Background', '[TAB_SANDBOX_ERROR] Could not group the reused tab', error);
    }
    setPanelVisibility(focusedTabId, true);
    await new Promise<void>((resolve) => {
      chrome.tabs.update(focusedTabId, { url: START_URL }, () => {
        lastRuntimeError();
        resolve();
      });
    });
    await session.engine.waitForTabComplete(focusedTabId, 4000);
    return { ...focused, url: START_URL };
  }

  if (focused) {
    Logger.warn('Background', `[TAB_NOT_AUTOMATABLE] The session's tab (${focused.url || 'unknown URL'}) cannot be automated - browsers block extensions from scripting internal pages. Opening a fresh tab next to it instead.`);
  }
  Logger.info('Background', `[AUTO_CREATE_TAB] Opening a fresh tab to ${START_URL} for this task.`);
  const newTab = await new Promise<chrome.tabs.Tab>((resolve) => {
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
      const createOpts: chrome.tabs.CreateProperties = { url: START_URL, active: false };
      if (focused && typeof focused.windowId === 'number') createOpts.windowId = focused.windowId;
      if (focused && typeof focused.index === 'number') createOpts.index = focused.index + 1;
      chrome.tabs.create(createOpts, (t) => {
        lastRuntimeError();
        resolve(t);
      });
    } else {
      resolve({
        id: 999,
        index: 0,
        windowId: 1,
        highlighted: false,
        active: true,
        pinned: false,
        incognito: false,
        selected: false,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        frozen: false,
        lastAccessed: 0,
        url: START_URL
      } satisfies chrome.tabs.Tab);
    }
  });

  if (typeof newTab.id === 'number') {
    adoptTabIntoSession(session, newTab.id);
    session.engine.adoptTab(newTab.id);
  }

  if (typeof newTab.id === 'number') {
    try {
      await session.engine.ensureTarkGroup(newTab.id, newTab.windowId);
    } catch (error) {
      Logger.warn('Background', '[TAB_SANDBOX_ERROR] Could not group the freshly opened tab', error);
    }
    setPanelVisibility(newTab.id, true);
    await activateTab(newTab.id);
  }

  broadcastToSession(session, 'PANEL_HANDOFF', { tabId: newTab.id, fromTabId: requestingTabId });

  if (typeof newTab.id === 'number') {
    await session.engine.waitForTabComplete(newTab.id, 4000);
  }

  return { ...newTab, url: newTab.url || newTab.pendingUrl || START_URL, active: true };
}
