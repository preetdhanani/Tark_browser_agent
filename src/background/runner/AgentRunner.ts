import { read } from '../../shared/archive/database.ts';


import { ArchiveWriter, pictureData } from './archiveWriter.ts';
import { Storage, archive } from '../../shared/storage.ts';
import type { SavedSession } from '../../shared/storage.ts';
import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { BUILD_STAMP } from '../../shared/build.ts';
import { SessionRunnerMeta } from './runnerMeta.ts';
import { CLOSED_TEXT, RunSnapshotStore, fitSnapshot, restoredRun, runSnapshotKey, withRunData } from './runSnapshot.ts';
import type { RunSnapshot } from './runSnapshot.ts';
import { CHAT_MAX_CHARS, ChatSaver } from './chatSaver.ts';
import { runtimeRegistry } from './runtimeRegistry.ts';
import type { ActionConfirmationRequest, BrowserPort, LlmPort, RunControl, RunRuntime } from './runtimeRegistry.ts';
import { generateCompletion } from '../llm/index.ts';
import { cdp } from '../browser/cdp.ts';
import { lastRuntimeError, getTab, describeRestrictedUrl } from '../browser/tabs.ts';
import { TOP_FRAME } from '../browser/frames.ts';
import { ensureTarkGroup, isTabInScope, groupIdForWindow } from '../browser/groups.ts';
import type { GroupContext } from '../browser/groups.ts';
import { openGroupTab, listGroupTabs, closeGroupTab } from '../browser/tabSession.ts';
import type { SwitchTabResult } from '../browser/tabSession.ts';
import { takeSnapshot } from '../browser/snapshot.ts';
import type { SnapshotOptions } from '../browser/snapshot.ts';
import { TarkMCPClient, idleRequestTokens } from '../mcp/client.ts';
import type { CallUsage } from '../mcp/client.ts';
import { STOPPED_TEXT, partialResultEntry } from '../mcp/historyEntries.ts';
import { CHAIN_WINDOW_SHARE, COMPACT_PROMPT, COMPACT_SYSTEM, chainTokens, chainTurns, compactionInput, hasEarlierTurn, lastSummary } from '../mcp/chatChain.ts';
import { normalizeEffort } from '../llm/effort.ts';
import { DEFAULT_CONTEXT_WINDOW, getEffectiveContextWindow } from '../llm/models.ts';
import type { ContextWindow, ContextWindowSource } from '../llm/models.ts';
import { CHARS_PER_TOKEN } from '../../shared/tokens.ts';
import type { RunStatus, HistoryEntry, EffortChoice, EffortProfile, RunStats, Level } from '../types.ts';


export interface ContextState {
  used: number;
  window: number;
  windowSource: ContextWindowSource;
  estimated: boolean;
  summarizedTurns: number;
  hasEarlierTurn: boolean;
  compacting: boolean;
  live?: boolean;
  lastRunPeak?: number;
  runTokensIn?: number;
}


export interface CompactResult {
  success: boolean;
  error?: string;
  summary?: string;
}

export interface AgentRunnerOptions {
  onTabAdopted?: (tabId: number) => void;
  onTabReleased?: (tabId: number) => void;
  isGroupClaimed?: (groupId: number) => boolean;
}


export type PlanStep = {
  text: string;
  status: string;
};

export interface PendingApproval {
  plan: Array<string>;
}

export interface PendingConfirm {
  id: string;
  toolName: string;
  actionSummary: string;
  elementLabel: string;
  variant: string;
  reason: string;
  pageUrl: string;
  detail: { formActionHost?: string };
  tabId: number;
  targetOrigin: string;
  elementId?: number;
}

export interface ActionStatusResult {
  success: boolean;
  error?: string;
}

export interface StateChangePatch {
  paused?: boolean;
  resumed?: boolean;
  stopped?: boolean;
}

export interface AgentRunnerState {
  status: RunStatus;
  stepCount: number;
  task: string;
  history: Array<HistoryEntry>;
  planSteps: Array<PlanStep>;
  currentPhase: string;
  pauseReason: 'user' | null;
  pendingApproval: PendingApproval | null;
  pendingConfirm: PendingConfirm | null;
  stateVersion: number;
  bootId: string;
  tarkGroupId: number | null;
  effort: EffortChoice | null;
  effortProfile: EffortProfile | null;
  runStats: RunStats | null;
  chatId: string;
  archiveWarning?: string;
  context: ContextState;
  paused?: boolean;
  resumed?: boolean;
  stopped?: boolean;
}

function isHistoryEntry(value: JsonValue): value is HistoryEntry {
  return isJsonObject(value) && typeof value.type === 'string';
}

function stepCountOf(history: Array<HistoryEntry>): number {
  let count = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const type = history[i]?.type;
    if (type === 'agent_response') count += 1;
    else if (type === 'user_goal') break;
  }
  return count;
}

export class AgentRunner {
  public threadId: string;
  public ownerTabId: number;
  public sessionId: number | string;
  public windowId: number | 'default';
  public bootId: string;
  public stateVersion = 0;
  public dirty = false;
  public restorePromise: Promise<void>;

  public status: RunStatus = 'idle';
  public stepCount = 0;
  public currentTask = '';
  public history: Array<HistoryEntry> = [];
  public planSteps: Array<PlanStep> = [];
  public currentPhase = '';
  public pendingApproval: PendingApproval | null = null;
  public pendingConfirm: PendingConfirm | null = null;
  public pauseReason: 'user' | null = null;
  public effort: EffortChoice | null = null;
  public effortProfile: EffortProfile | null = null;
  public runStats: RunStats | null = null;


  public contextWindow: ContextWindow = { tokens: DEFAULT_CONTEXT_WINDOW, source: 'default' };

  private contextBase = 0;

  private lastCall: CallUsage | null = null;

  private peakCallTokens = 0;

  private compacting = false;

  private chatGeneration = 0;

  private compactAbort: AbortController | null = null;

  private contextRefreshes = 0;


  public chatId: string = AgentRunner.newChatId();

  private chatTitle = '';

  private runModel: { provider: string; model: string } | null = null;

  private runRecords: Array<JsonObject> = [];

  private runPageUrl = '';

  private chatSaver = new ChatSaver();
  private archiveMode: 'legacy' | 'private' | 'local' = typeof indexedDB === 'undefined' ? 'legacy' : 'private';
  private archiveWarning?: string;
  private writer = new ArchiveWriter((id, message) => {
    this.log.warn('AgentRunner', message);
    if (this.chatId !== id) return;
    this.archiveWarning = message;
    this.stateVersion++;
    this.onStateChangeCb?.(this.getState());
  });

  public tarkGroupIds = new Map<number, number>();
  public sessionTabs = new Set<number>();
  public autoApprovePlan = true;
  private groupAssigned = false;
  private options: AgentRunnerOptions;
  private interactionDepth = 0;
  private interactionTabId: number | null = null;
  private lastInteractionAt = 0;
  private pendingChildTab: { tabId: number; ready: Promise<number | null>; cancel?: () => void } | null = null;
  private unannouncedChildTabs = new Set<number>();

  private taskClaimed = false;
  private stopDuringClaim = false;
  private pauseDuringClaim = false;
  private disposed = false;
  private startupAbort: AbortController | null = null;


  private pauseAfterConfirm = false;

  private confirmResolvers = new Map<string, (approved: boolean) => void>();


  private approvedOrigins = new Set<string>();
  private _activeTabId: number | null = null;
  private onStateChangeCb: ((state: AgentRunnerState) => void) | null = null;

  private meta: SessionRunnerMeta;

  private snapshots: RunSnapshotStore;
  private runtime: RunRuntime;


  private mcpClient: TarkMCPClient | null = null;

  constructor(ownerTabId: number, windowId: number | 'default' = 'default', options: AgentRunnerOptions = {}) {
    this.ownerTabId = ownerTabId;
    this.sessionId = ownerTabId;
    this.threadId = String(ownerTabId);
    this.windowId = windowId;
    this._activeTabId = ownerTabId;
    this.options = options;
    this.sessionTabs.add(ownerTabId);

    this.bootId = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `boot_${Date.now()}_${Math.floor(Math.random() * 1e9)}`;

    this.meta = new SessionRunnerMeta(this.threadId);
    this.snapshots = new RunSnapshotStore(this.threadId);

    this.runtime = this.createRuntime();
    runtimeRegistry.set(this.runtime);

    this.restorePromise = this.restoreState();
    this.log.debug('AgentRunner', `[INIT] Session ${this.sessionId} created (build ${BUILD_STAMP})`);
  }

  get activeTabId(): number | null {
    return this._activeTabId;
  }

  private get log() {
    return Logger.forSession(String(this.ownerTabId));
  }


  async getScreenshot(imageId: string): Promise<{ data: string; mediaType: string } | null> {
    const id = this.chatId;
    const live = await this.mcpClient?.getScreenshot(imageId);
    if (live) return live;
    if (this.archiveMode !== 'local') return null;
    await this.writer.pending;
    const blob = await Storage.getPicture(id, imageId);
    return blob && id === this.chatId ? pictureData(blob) : null;
  }

  set activeTabId(tabId: number | null) {
    this._activeTabId = tabId;
  }

  private groupContext(): GroupContext {
    return {
      windowId: this.windowId,
      groupIds: this.tarkGroupIds,
      persist: () => this.persistState(),
      isGroupClaimed: this.options.isGroupClaimed,
      ownerTabId: this.ownerTabId,
      sessionTabs: this.sessionTabs
    };
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopDuringClaim = true;
    this.taskClaimed = false;
    this.startupAbort?.abort({ tark: 'user', reason: 'user_stop' });
    this.compactAbort?.abort({ tark: 'user', reason: 'user_stop' });
    const ended = this.endRun('stopped', null);
    if (!ended) {
      this.status = 'stopped';
      this.runtime.control.abortStep('user_stop');
      this.mcpClient?.stop();
      this.releasePendingConfirms();
      this.clearPendingChildTab();
      this.unannouncedChildTabs.clear();
      void this.detachAllTabs();
    }
  }

  adoptTab(tabId: number): void {
    if (!tabId || this.sessionTabs.has(tabId)) return;
    this.sessionTabs.add(tabId);
    this.options.onTabAdopted?.(tabId);
    void this.persistState();
  }

  forgetTab(tabId: number): void {
    this.unannouncedChildTabs.delete(tabId);
    if (this.pendingChildTab?.tabId === tabId) this.clearPendingChildTab();
    if (!this.sessionTabs.delete(tabId)) return;
    this.options.onTabReleased?.(tabId);
    void this.persistState();
  }

  fallbackTabId(excludeTabId?: number): number | null {
    if (this.ownerTabId !== excludeTabId && this.sessionTabs.has(this.ownerTabId)) return this.ownerTabId;
    for (const id of this.sessionTabs) {
      if (id !== excludeTabId) return id;
    }
    return null;
  }

  private clearPendingChildTab(): void {
    const pending = this.pendingChildTab;
    this.pendingChildTab = null;
    pending?.cancel?.();
  }

  dropPendingChildTab(): void {
    const dropped = this.pendingChildTab;
    this.pendingChildTab = null;
    if (!dropped) return;
    dropped.cancel?.();
    this.noteUnannouncedChildTab(dropped.tabId);
  }

  markInteractionStart(tabId: number): void {
    this.interactionDepth += 1;
    this.interactionTabId = tabId;
    this.lastInteractionAt = Date.now();
    this.dropPendingChildTab();
  }

  markInteractionEnd(tabId: number): void {
    this.interactionDepth = Math.max(0, this.interactionDepth - 1);
    this.interactionTabId = tabId;
    this.lastInteractionAt = Date.now();
  }

  isExpectingChildTab(openerTabId: number): boolean {
    if (this.status !== 'running' || openerTabId !== this._activeTabId) return false;
    if (this.interactionDepth > 0) return true;
    return this.interactionTabId === openerTabId && Date.now() - this.lastInteractionAt < 1500;
  }

  recordChildTab(tabId: number, ready: Promise<number | null>, cancel?: () => void): void {
    const dropped = this.pendingChildTab;
    this.pendingChildTab = null;
    if (dropped) {
      dropped.cancel?.();
      if (dropped.tabId !== tabId) this.noteUnannouncedChildTab(dropped.tabId);
    }
    this.unannouncedChildTabs.delete(tabId);
    this.pendingChildTab = { tabId, ready, cancel };
  }

  consumeChildTab(): { tabId: number; ready: Promise<number | null>; cancel?: () => void } | null {
    const next = this.pendingChildTab;
    this.pendingChildTab = null;
    return next;
  }

  noteUnannouncedChildTab(tabId: number): void {
    if (tabId > 0 && tabId !== this.ownerTabId && this.sessionTabs.has(tabId)) {
      this.unannouncedChildTabs.add(tabId);
    }
  }

  consumeUnannouncedChildTabs(): Array<number> {
    this.dropPendingChildTab();
    if (this.unannouncedChildTabs.size === 0) return [];
    const ids = Array.from(this.unannouncedChildTabs);
    this.unannouncedChildTabs.clear();
    return ids;
  }

  get tarkGroupId(): number | null {
    return groupIdForWindow(this.groupContext(), this.windowId);
  }

  private createRuntime(): RunRuntime {
    let pauseReq = false;
    let stopReq = false;
    let activeStepAbort: AbortController | null = null;

    const control: RunControl = {
      get pauseRequested() { return pauseReq; },
      set pauseRequested(v: boolean) { pauseReq = v; },
      get stopRequested() { return stopReq; },
      set stopRequested(v: boolean) { stopReq = v; },
      stepSignal: () => {
        activeStepAbort = new AbortController();
        if (pauseReq || stopReq) {
          activeStepAbort.abort({ tark: 'user', reason: stopReq ? 'user_stop' : 'user_pause' });
        }
        return activeStepAbort.signal;
      },
      abortStep: (reason) => {
        if (reason === 'user_pause') pauseReq = true;
        if (reason === 'user_stop') stopReq = true;
        activeStepAbort?.abort({ tark: 'user', reason });
      },
      isUserAbort: (_err, signal) => {
        if (signal?.aborted) {
          if (isJsonObject(signal.reason) && signal.reason.tark === 'user') return true;
        }
        return false;
      },
      snapshot: () => ({ pauseRequested: pauseReq, stopRequested: stopReq })
    };

    const llm: LlmPort = {
      complete: async (req) => {
        const settings = await Storage.getSettings();
        const chatMessages = req.messages.map((m) => ({ role: m.role, content: m.content }));
        const extra = settings.systemInstructions?.trim();
        const systemPrompt = extra ? `${extra}\n\n${req.system}` : req.system;
        const text = await generateCompletion(settings, chatMessages, systemPrompt, {
          signal: req.signal,
          schema: req.schema,
          callbacks: req.callbacks
        });
        return { text, provider: settings.provider, model: settings.model, meta: {} };
      }
    };

    const listTabs = async () => {
      return await listGroupTabs({
        groupIds: this.tarkGroupIds.values(),
        sessionTabs: this.sessionTabs,
        activeTabId: this._activeTabId,
        ownerTabId: this.ownerTabId,
        isTabInScope: (id) => browser.isTabInScope(id)
      });
    };

    const browser: BrowserPort = {
      tabInfo: async (tabId: number) => {
        if (typeof chrome === 'undefined' || !chrome.tabs?.get) return null;
        return new Promise<{ url: string; title: string; windowId: number; groupId: number; status: string; active: boolean } | null>((resolve) => {
          chrome.tabs.get(tabId, (tab) => {
            if (lastRuntimeError() || !tab) resolve(null);
            else resolve({ url: tab.url || tab.pendingUrl || '', title: tab.title ?? '', windowId: tab.windowId, groupId: tab.groupId, status: tab.status ?? 'complete', active: tab.active === true });
          });
        });
      },
      snapshot: async (tabId: number, opts: SnapshotOptions) => {
        return await takeSnapshot(tabId, opts, {
          isTabInScope: async (id) => browser.isTabInScope(id),
          clearBadges: async (id) => browser.clearBadges(id),
          sleep: (ms) => this.runtime.clock.sleep(ms),
          signal: this.runtime.control.stepSignal?.()
        });
      },
      navigate: async (tabId: number, url: string) => {
        if (typeof chrome === 'undefined' || !chrome.tabs?.update) return;
        await chrome.tabs.update(tabId, { url });
      },
      reload: async (tabId: number) => {
        if (typeof chrome === 'undefined' || !chrome.tabs?.reload) return;
        await chrome.tabs.reload(tabId);
      },
      goBack: async (tabId: number) => {
        if (typeof chrome === 'undefined' || !chrome.tabs?.goBack) return;
        try {
          await chrome.tabs.goBack(tabId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (!/history|cannot go back/i.test(msg)) throw error;
        }
      },
      goForward: async (tabId: number) => {
        if (typeof chrome === 'undefined' || !chrome.tabs?.goForward) return;
        try {
          await chrome.tabs.goForward(tabId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (!/history|cannot go forward/i.test(msg)) throw error;
        }
      },
      waitForTabComplete: async (tabId: number, timeoutMs: number, opts?: { requireNonBlankUrl?: boolean; signal?: AbortSignal; throwOnTimeout?: boolean }) => {
        await this.waitForTabComplete(tabId, timeoutMs, opts?.signal ?? control.stepSignal(), opts);
      },
      waitDomQuiet: async (tabId: number, quietMs: number, maxMs: number) => {
        if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) return;
        await new Promise((resolve) => {
          chrome.tabs.sendMessage(tabId, { action: 'WAIT_DOM_QUIET', payload: { quietMs, maxWaitMs: maxMs } }, TOP_FRAME, () => {
            lastRuntimeError();
            resolve(undefined);
          });
        });
      },
      cdp: {
        ensureAttached: async (tabId: number) => {
          try {
            await cdp.attach(tabId);
            return { mode: 'cdp', reason: null };
          } catch (error) {
            return { mode: 'synthetic', reason: error instanceof Error ? error.message : String(error) };
          }
        }
      },
      clearBadges: async (tabId: number) => {
        if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) return;
        return new Promise<void>((resolve) => {
          chrome.tabs.sendMessage(tabId, { action: 'CLEAR_BADGES' }, TOP_FRAME, () => {
            lastRuntimeError();
            resolve();
          });
        });
      },
      isTabInScope: async (tabId: number) => {
        if (tabId === this.ownerTabId && !this.groupAssigned && this.tarkGroupIds.size === 0) return true;
        return await isTabInScope(this.groupContext(), tabId);
      },
      openTab: async (url: string) => {
        const existingTabs = await listTabs();
        const result = await openGroupTab({
          url,
          anchorTabId: this._activeTabId,
          ownerTabId: this.ownerTabId,
          existingTabs,
          ensureGroup: (id, winId) => this.ensureTarkGroup(id, winId)
        });
        if (!result.ok) return result;
        this.adoptTab(result.tab.id);
        this.activeTabId = result.tab.id;
        return result;
      },
      listTabs,
      switchTab: async (tabId: number): Promise<SwitchTabResult> => {
        const tab = await getTab(tabId);
        if (!tab || typeof tab.id !== 'number') {
          return { ok: false, error: `Tab [${tabId}] does not exist (it may have been closed). Call list_tabs to see open tabs.` };
        }
        if (!(await browser.isTabInScope(tabId))) {
          return { ok: false, error: `Refused: tab [${tabId}] is outside this run's Tark tab group. Call list_tabs to see tabs in your group.` };
        }
        const restricted = describeRestrictedUrl(tab.url ?? '');
        if (restricted) {
          return { ok: false, error: restricted };
        }
        this.adoptTab(tabId);
        this.activeTabId = tabId;
        return {
          ok: true,
          tab: {
            id: tabId,
            url: tab.url || tab.pendingUrl || '',
            title: tab.title || '',
            isActive: true,
            isMain: tabId === this.ownerTabId
          }
        };
      },
      closeTab: async (tabId: number) => {
        const result = await closeGroupTab(tabId, {
          groupIds: this.tarkGroupIds.values(),
          sessionTabs: this.sessionTabs,
          activeTabId: this._activeTabId,
          ownerTabId: this.ownerTabId,
          isTabInScope: (id) => browser.isTabInScope(id),
          detachCdp: (id) => cdp.detach(id)
        });
        if (!result.ok) return result;
        this.forgetTab(tabId);
        if (this._activeTabId === tabId) {
          this.activeTabId = result.nextTab?.id ?? this.fallbackTabId(tabId);
        }
        return result;
      }
    };

    const self = this;
    const runtime: RunRuntime = {
      threadId: this.threadId,
      ownerTabId: this.ownerTabId,
      bootId: this.bootId,
      control,
      tabs: {
        get activeTabId() { return self._activeTabId; },
        set activeTabId(value: number | null) { self._activeTabId = value; },
        get ownerTabId() { return self.ownerTabId; },
        set ownerTabId(value: number) { self.ownerTabId = value; },
        sessionTabs: this.sessionTabs
      },
      windowId: this.windowId,
      tarkGroupIds: this.tarkGroupIds,
      resumedAfterRestart: false,
      settings: () => Storage.getSettings(),
      llm,
      browser,
      requestActionConfirmation: (req) => this.requestActionConfirmation(req),
      isOriginApproved: (origin: string) => Boolean(origin) && this.approvedOrigins.has(origin),
      markInteractionStart: (tabId: number) => this.markInteractionStart(tabId),
      markInteractionEnd: (tabId: number) => this.markInteractionEnd(tabId),
      consumeChildTab: () => this.consumeChildTab(),
      dropPendingChildTab: () => this.dropPendingChildTab(),
      noteUnannouncedChildTab: (tabId: number) => this.noteUnannouncedChildTab(tabId),
      consumeUnannouncedChildTabs: () => this.consumeUnannouncedChildTabs(),
      emit: {
        enterNode: (name: string) => {
          this.currentPhase = name;
          this.notifyStateChange();
        },
        setPhase: (text: string) => {
          this.currentPhase = text;
          this.notifyStateChange();
        }
      },
      clock: {
        now: () => Date.now(),
        sleep: async (ms: number, signal?: AbortSignal) => {
          if (signal?.aborted) return;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
        }
      },
      typedTexts: [],
      navigatedFrom: null
    };

    return runtime;
  }


  recordEntry(entry: HistoryEntry): void {
    this.dirty = true;
    if (entry.type === 'user_goal' && this.runModel) Object.assign(entry, this.runModel);
    this.history.push(entry);
    this.stepCount = stepCountOf(this.history);
    this.notifyStateChange(undefined, entry);
  }


  setRunStatus(status: RunStatus, pauseReason: 'user' | null = null): void {
    this.dirty = true;
    this.status = status;
    this.pauseReason = status === 'paused' ? pauseReason : null;
    this.notifyStateChange();
    void this.detachIfDone();
  }


  noteRunData(data: { records?: Array<JsonObject>; pageUrl?: string }): void {
    if (Array.isArray(data.records)) this.runRecords = data.records.slice();
    if (typeof data.pageUrl === 'string' && data.pageUrl) this.runPageUrl = data.pageUrl;
  }


  setPlanSteps(steps: Array<PlanStep>): void {
    this.dirty = true;
    this.planSteps = steps;
    this.notifyStateChange();
  }


  setPendingApproval(value: PendingApproval | null): void {
    this.dirty = true;
    this.pendingApproval = value;
    this.notifyStateChange();
  }


  resolvePendingApproval(status: RunStatus, pauseReason: 'user' | null = null): void {
    this.dirty = true;
    this.pendingApproval = null;
    this.status = status;
    this.pauseReason = status === 'paused' ? pauseReason : null;
    this.notifyStateChange();
    void this.detachIfDone();
  }

  claimForTask() {
    if (this.disposed) {
      return { success: false, error: 'Session closed.' };
    }
    if (this.status === 'running' || this.status === 'paused' || this.taskClaimed) {
      return { success: false, error: 'A task is already active or paused.' };
    }
    this.taskClaimed = true;
    this.stopDuringClaim = false;
    this.pauseDuringClaim = false;
    this.pauseAfterConfirm = false;
    return { success: true };
  }


  releaseTaskClaim() {
    this.taskClaimed = false;
    this.pauseDuringClaim = false;
  }

  async startTask(userPrompt: string, tabId: number, requestedEffort?: string, autoApprove?: boolean) {
    let ownsClaim = true;
    let startup: AbortController | null = null;
    const releaseOwnClaim = () => {
      if (!ownsClaim) return;
      ownsClaim = false;
      this.releaseTaskClaim();
    };
    if (this.disposed) {
      releaseOwnClaim();
      return { success: false, error: 'Session closed.' };
    }
    if (!userPrompt?.trim()) {
      releaseOwnClaim();
      return { success: false, error: 'Cannot start empty prompt.' };
    }


    try {
      await this.restorePromise;
      if (this.disposed) {
        return { success: false, error: 'Session closed.' };
      }
      this.dirty = true;
      this.activeTabId = tabId;
      this.currentTask = userPrompt.trim();

      if (!this.chatTitle || !this.history.some((row) => row.type === 'user_goal')) this.chatTitle = this.currentTask;
      this.log.event('agent', 'AgentRunner', `Started the task "${this.currentTask}" on tab [${tabId}]`, { task: this.currentTask, tabId, autoApprovePlan: autoApprove !== false });

      await this.ensureTarkGroup(tabId);
      if (this.disposed) {
        return { success: false, error: 'Session closed.' };
      }

      startup = new AbortController();
      this.startupAbort = startup;
      await this.refreshContext(startup.signal);
      if (this.disposed) {
        return { success: false, error: 'Session closed.' };
      }
      if (!this.stopDuringClaim) await this.autoCompactIfLong();

      const stopLanded = this.stopDuringClaim || this.disposed;
      const pauseLanded = this.pauseDuringClaim;
      this.stopDuringClaim = false;
      this.pauseDuringClaim = false;
      if (stopLanded) {
        this.status = 'stopped';
        this.currentTask = '';
        this.notifyStateChange({ stopped: true });
        return { success: false, error: this.disposed ? 'Session closed.' : 'Task stopped before it started.' };
      }


      this.status = pauseLanded ? 'paused' : 'running';
      this.pauseReason = pauseLanded ? 'user' : null;
      this.stepCount = 0;
      this.currentPhase = '';


      this.autoApprovePlan = autoApprove !== false;
      this.pendingApproval = null;
      this.runtime.control.stopRequested = false;
      this.runtime.control.pauseRequested = false;


      const settings = await Storage.getSettings();


      if (this.disposed || this.stopDuringClaim || (this.status !== 'running' && this.status !== 'paused')) {
        this.status = 'stopped';
        this.currentTask = '';
        this.notifyStateChange({ stopped: true });
        return { success: false, error: this.disposed ? 'Session closed.' : 'Task stopped before it started.' };
      }
      this.runModel = { provider: String(settings.provider || ''), model: String(settings.providerConfigs?.[settings.provider]?.model || settings.model || '') };
      this.runRecords = [];
      this.runPageUrl = '';
      const level = normalizeEffort(requestedEffort ?? settings.effortDefault);
      this.effort = { requested: level, level, suggestedBy: requestedEffort ? 'user' : 'default' };

      this.lastCall = null;
      this.peakCallTokens = 0;

      this.approvedOrigins.clear();
      const statsLevel: Level = level === 'off' ? 'auto' : level;
      this.runStats = { level: statsLevel, modelCalls: 0, stepsUsed: 0, tokensIn: 0, tokensOut: 0 };
      const client = new TarkMCPClient(this.runtime, this);
      this.mcpClient = client;
      if (this.startupAbort === startup) this.startupAbort = null;
      this.currentPhase = this.status === 'paused' ? '' : 'Inspecting the page...';
      this.notifyStateChange();
      releaseOwnClaim();

      await client.startTask(userPrompt, { startPaused: this.status === 'paused', effort: level });

      return { success: true };
    } finally {
      if (startup && this.startupAbort === startup) this.startupAbort = null;
      releaseOwnClaim();
    }
  }


  async detachAllTabs(): Promise<void> {
    const ids = new Set<number>(this.sessionTabs);
    ids.add(this.ownerTabId);
    if (typeof this._activeTabId === 'number') ids.add(this._activeTabId);
    await Promise.allSettled(Array.from(ids).map((id) => cdp.detach(id)));
  }

  private async detachIfDone(): Promise<void> {
    if (this.status === 'running' || this.status === 'paused') return;
    await this.detachAllTabs();
  }

  pause(): ActionStatusResult {
    if (this.status !== 'running') {


      if (this.confirmResolvers.size > 0) {
        this.pauseAfterConfirm = true;
        this.dirty = true;
        this.notifyStateChange({ paused: true });
        return { success: true };
      }
      if (this.taskClaimed) {
        this.pauseDuringClaim = true;
        this.notifyStateChange({ paused: true });
        return { success: true };
      }
      return { success: false, error: `Cannot pause when status is "${this.status}".` };
    }
    this.dirty = true;
    this.status = 'paused';
    this.pauseReason = 'user';
    this.runtime.control.abortStep('user_pause');
    this.mcpClient?.stop();
    this.notifyStateChange({ paused: true });
    return { success: true };
  }

  resume(): ActionStatusResult {
    if (this.status !== 'paused') {
      return { success: false, error: `Cannot resume when status is "${this.status}".` };
    }
    if (this.confirmResolvers.size > 0) {
      return { success: false, error: 'A confirmation card is waiting. Approve or decline it first.' };
    }
    this.dirty = true;
    this.status = 'running';
    this.pauseReason = null;
    this.runtime.control.pauseRequested = false;
    this.notifyStateChange({ resumed: true });

    this.mcpClient?.resume();
    return { success: true };
  }

  stop(): ActionStatusResult {
    if (!this.endRun('stopped', partialResultEntry(STOPPED_TEXT, 'stopped'))) {
      if (this.taskClaimed) {
        this.stopDuringClaim = true;

        this.startupAbort?.abort({ tark: 'user', reason: 'user_stop' });
        this.compactAbort?.abort({ tark: 'user', reason: 'user_stop' });
        this.notifyStateChange({ stopped: true });
        return { success: true };
      }
      return { success: false, error: 'No task is running or paused.' };
    }

    const ids = new Set<number>(this.sessionTabs);
    ids.add(this.ownerTabId);
    if (typeof this._activeTabId === 'number') ids.add(this._activeTabId);
    for (const id of ids) {
      if (id) void this.runtime.browser.clearBadges(id);
    }
    return { success: true };
  }

  answerQuestion(_answerText: string): ActionStatusResult {
    return { success: false, error: 'Not supported in MCP mode' };
  }

  async approvePlan(decision?: { decision?: string }): Promise<void> {

    if (this.mcpClient) {
      this.mcpClient.handleApprovePlan(decision?.decision === 'approve');
    }
  }


  async requestActionConfirmation(req: ActionConfirmationRequest): Promise<boolean> {
    if (this.status !== 'running') return false;


    if (req.targetOrigin && this.approvedOrigins.has(req.targetOrigin)) return true;
    const id = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `confirm_${Date.now()}_${Math.floor(Math.random() * 1e9)}`;
    this.pendingConfirm = {
      id,
      toolName: req.toolName,
      actionSummary: req.actionSummary,
      elementLabel: req.elementLabel || '',
      variant: req.variant,
      reason: req.reason,
      pageUrl: req.pageUrl,
      detail: req.detail || {},
      tabId: req.tabId,
      targetOrigin: req.targetOrigin,
      elementId: req.elementId,
    };
    this.dirty = true;
    this.status = 'paused';
    this.pauseReason = null;
    this.notifyStateChange();
    const approved = await new Promise<boolean>((resolve) => {
      this.confirmResolvers.set(id, resolve);
    });
    this.confirmResolvers.delete(id);
    if (this.pendingConfirm && this.pendingConfirm.id === id) {
      this.pendingConfirm = null;
    }
    if (!this.isRunLive()) return false;


    if (this.status !== 'paused') return false;


    if (this.pauseAfterConfirm) {
      this.pauseAfterConfirm = false;
      this.dirty = true;
      this.status = 'paused';
      this.pauseReason = 'user';
      this.mcpClient?.stop();
      this.notifyStateChange({ paused: true });
      return false;
    }


    this.status = 'running';
    this.pauseReason = null;
    this.notifyStateChange();
    return approved;
  }


  private isRunLive(): boolean {
    return this.status === 'running' || this.status === 'paused' || this.taskClaimed;
  }


  confirmAction(decision: 'approve' | 'reject', remember?: 'site'): ActionStatusResult {
    const ids = Array.from(this.confirmResolvers.keys());
    const id = ids.at(-1);
    if (!id) return { success: false, error: 'There is no action waiting for a confirmation.' };
    const resolve = this.confirmResolvers.get(id);
    if (!resolve) return { success: false, error: 'There is no action waiting for a confirmation.' };
    this.confirmResolvers.delete(id);
    const card = this.pendingConfirm && this.pendingConfirm.id === id ? this.pendingConfirm : null;
    if (decision === 'approve' && remember === 'site' && card?.targetOrigin) {
      this.approvedOrigins.add(String(card.targetOrigin));
    }
    if (card) {
      const entry: Extract<HistoryEntry, { type: 'confirm_review' }> = {
        type: 'confirm_review',
        variant: String(card.variant || ''),
        actionSummary: String(card.actionSummary || ''),
        decision: decision === 'approve' ? 'approved' : 'denied',
      };
      if (decision === 'approve' && remember === 'site') entry.remembered = true;
      this.recordEntry(entry);
    }
    resolve(decision === 'approve');
    return { success: true };
  }


  private releasePendingConfirms(): void {
    for (const [, resolve] of Array.from(this.confirmResolvers.entries())) {
      resolve(false);
    }
    this.confirmResolvers.clear();
    this.pendingConfirm = null;
    this.pauseAfterConfirm = false;
  }


  endRun(status: 'idle' | 'stopped' | 'error', row: HistoryEntry | null): boolean {
    if (this.status !== 'running' && this.status !== 'paused') return false;
    this.runtime.control.abortStep('user_stop');
    this.mcpClient?.stop();
    this.mcpClient?.releaseTranscript?.();
    this.releasePendingConfirms();
    this.clearPendingChildTab();
    this.unannouncedChildTabs.clear();
    this.dirty = true;


    if (row) this.history.push(withRunData(row, { records: this.runRecords, planSteps: this.planSteps, pageUrl: this.runPageUrl, runStats: this.runStats }));
    this.runRecords = [];
    this.status = status;
    this.currentPhase = '';
    this.pauseReason = null;
    this.pendingApproval = null;
    this.notifyStateChange(status === 'stopped' ? { stopped: true } : undefined);
    void this.detachIfDone();
    return true;
  }

  replaceTab(oldTabId: number, newTabId: number): void {
    if (this.sessionTabs.delete(oldTabId)) this.sessionTabs.add(newTabId);
    if (this.unannouncedChildTabs.delete(oldTabId)) this.unannouncedChildTabs.add(newTabId);
    if (this.pendingChildTab?.tabId === oldTabId) this.pendingChildTab.tabId = newTabId;
    if (this.ownerTabId === oldTabId) {
      this.ownerTabId = newTabId;
      this.runtime.ownerTabId = newTabId;
      this.rekeyThread(newTabId);
    }
    if (this._activeTabId === oldTabId) this.activeTabId = newTabId;
  }


  private rekeyThread(newTabId: number): void {
    const previous = this.threadId;
    const next = String(newTabId);
    if (previous === next) return;
    runtimeRegistry.delete(previous);
    this.threadId = next;
    this.sessionId = newTabId;
    this.runtime.threadId = next;
    runtimeRegistry.set(this.runtime);

    this.snapshots.discard();
    this.meta = new SessionRunnerMeta(next);
    this.snapshots = new RunSnapshotStore(next);
    if (this.archiveMode !== 'private') this.snapshots.save(this.runSnapshot(), true);
    void this.persistState();
    AgentRunner.dropStoredState(previous);
  }

  clearHistory() {

    const ended = this.endRun('idle', null);
    this.releasePendingConfirms();
    this.clearPendingChildTab();
    this.unannouncedChildTabs.clear();


    if (!ended) this.mcpClient?.stop();
    this.mcpClient = null;
    this.dirty = true;

    this.chatGeneration += 1;
    this.archiveWarning = undefined;
    this.lastCall = null;
    this.peakCallTokens = 0;
    this.runStats = null;
    this.approvedOrigins.clear();


    void this.chatSaver.flush();
    this.chatId = AgentRunner.newChatId();
    this.chatTitle = '';
    this.runModel = null;
    this.runRecords = [];
    this.runPageUrl = '';
    this.history = [];
    this.currentTask = '';
    this.currentPhase = '';
    this.planSteps = [];
    this.pendingApproval = null;
    this.status = 'idle';
    this.pauseReason = null;
    this.stepCount = 0;
    if (this.sessionTabs.has(this.ownerTabId)) this.activeTabId = this.ownerTabId;
    this.runtime.typedTexts = [];
    this.runtime.navigatedFrom = null;
    void this.meta.clear();
    void this.snapshots.clear();
    this.notifyStateChange();
  }

  getState(): AgentRunnerState {
    return {
      status: this.status,
      stepCount: this.stepCount,
      task: this.currentTask,
      history: this.history,
      planSteps: this.planSteps,
      currentPhase: this.currentPhase,
      pauseReason: this.pauseReason,
      pendingApproval: this.pendingApproval,
      pendingConfirm: this.pendingConfirm,
      stateVersion: this.stateVersion,
      bootId: this.bootId,
      tarkGroupId: this.tarkGroupId,
      effort: this.effort,
      effortProfile: this.effortProfile,
      runStats: this.runStats,
      chatId: this.chatId,
      archiveWarning: this.archiveWarning,
      context: this.contextState()
    };
  }


  static newChatId(): string {
    const rand = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : Math.floor(Math.random() * 1e9).toString(36);
    return `chat_${Date.now()}_${rand}`;
  }


  async loadChat(chatId: string): Promise<{ success: boolean; error?: string }> {
    await this.restorePromise;
    const busy = () => this.status === 'running' || this.status === 'paused' || this.taskClaimed || this.compacting;
    if (busy()) return { success: false, error: 'Stop the task before you open another chat.' };
    if (this.archiveMode === 'private') return { success: false, error: 'History is unavailable in private tabs.' };
    await this.writer.pending;
    const generation = this.chatGeneration;
    const saved = await Storage.getChat(String(chatId || ''));
    if (this.disposed || generation !== this.chatGeneration) return { success: false, error: 'The current chat changed while opening history.' };
    if (!saved || !Array.isArray(saved.history)) return { success: false, error: 'That chat is no longer saved.' };
    if (busy()) return { success: false, error: 'Stop the task before you open another chat.' };


    this.releasePendingConfirms();
    this.chatGeneration += 1;
    this.archiveWarning = undefined;
    this.mcpClient = null;
    this.pendingApproval = null;
    this.pendingConfirm = null;
    this.lastCall = null;
    this.peakCallTokens = 0;
    this.runStats = null;
    this.approvedOrigins.clear();
    this.runtime.typedTexts = [];
    this.runtime.navigatedFrom = null;

    const planSteps: Array<PlanStep> = [];
    if (Array.isArray(saved.planSteps)) {
      for (const item of saved.planSteps) {
        if (isJsonObject(item)) {
          planSteps.push({
            text: typeof item.text === 'string' ? item.text : '',
            status: typeof item.status === 'string' ? item.status : '',
          });
        }
      }
    }
    let history = saved.history.filter(isHistoryEntry);
    if (saved.status === 'running' || saved.status === 'paused') {
      history = [...history, withRunData(partialResultEntry(CLOSED_TEXT, 'closed'), { records: saved.records, planSteps, pageUrl: saved.pageUrl })];
    }
    this.chatId = saved.id;
    this.chatTitle = saved.task || '';
    this.runModel = saved.model || saved.provider ? { provider: saved.provider || '', model: saved.model || '' } : null;
    this.runRecords = [];
    this.runPageUrl = '';
    this.history = history;
    this.planSteps = planSteps;
    this.currentTask = saved.task || '';
    this.currentPhase = '';
    this.status = 'idle';
    this.pauseReason = null;
    this.stepCount = stepCountOf(this.history);
    if (this.sessionTabs.has(this.ownerTabId)) this.activeTabId = this.ownerTabId;
    this.dirty = true;
    this.log.event('agent', 'AgentRunner', `Opened the saved chat "${this.chatTitle}" on tab [${this.ownerTabId}]`, { chatId: this.chatId, rows: this.history.length, cutOff: saved.status === 'running' || saved.status === 'paused' });
    this.notifyStateChange();
    return { success: true };
  }


  get contextWindowTokens(): number {
    return this.contextWindow.tokens;
  }

  contextState(): ContextState {
    const lastCall = (this.status === 'running' || this.status === 'paused') ? this.lastCall : null;
    const live = lastCall !== null;
    const empty = this.history.length === 0;
    return {
      used: lastCall ? lastCall.promptTokens : empty ? 0 : this.contextBase + chainTokens(this.history, this.contextWindow.tokens),
      window: this.contextWindow.tokens,
      windowSource: this.contextWindow.source,
      estimated: lastCall ? lastCall.estimated : !empty,
      summarizedTurns: lastSummary(this.history)?.summarizedTurns ?? 0,
      hasEarlierTurn: hasEarlierTurn(this.history),
      compacting: this.compacting,
      live,
      lastRunPeak: this.peakCallTokens,
      runTokensIn: this.runStats?.tokensIn ?? 0
    };
  }


  noteUsage(usage: CallUsage): void {
    this.lastCall = { ...usage };
    this.peakCallTokens = Math.max(this.peakCallTokens, usage.promptTokens);
    if (this.runStats) {
      this.runStats = {
        ...this.runStats,
        modelCalls: this.runStats.modelCalls + 1,
        stepsUsed: this.stepCount,
        tokensIn: (this.runStats.tokensIn ?? 0) + usage.promptTokens,
        tokensOut: (this.runStats.tokensOut ?? 0) + usage.outputTokens
      };
    }
    this.dirty = true;
    this.notifyStateChange();
  }


  async refreshContext(signal?: AbortSignal): Promise<void> {
    const mine = ++this.contextRefreshes;
    try {
      const settings = await Storage.getSettings();
      const window = await getEffectiveContextWindow(settings, signal);
      const base = idleRequestTokens({
        instructions: (settings.systemInstructions || '').trim(),
        autoApprovePlan: settings.autoApprove !== false,
        research: settings.research?.enabled !== false
      });
      if (signal?.aborted || mine !== this.contextRefreshes) return;
      const changed = window.tokens !== this.contextWindow.tokens || window.source !== this.contextWindow.source || base !== this.contextBase;
      this.contextWindow = window;
      this.contextBase = base;
      if (changed) this.notifyStateChange();
    } catch (error) {
      this.log.warn('AgentRunner', `[CONTEXT] Could not resolve the context window: ${error instanceof Error ? error.message : String(error)}`);
    }
  }


  async summarizeChat(input: string, signal?: AbortSignal): Promise<string> {
    const settings = await Storage.getSettings();
    return generateCompletion(settings, [{ role: 'user', content: `${COMPACT_PROMPT}\n\n${input}` }], COMPACT_SYSTEM, { signal });
  }


  async compactChat(options: { auto?: boolean; signal?: AbortSignal } = {}): Promise<CompactResult> {
    await this.restorePromise;
    if (this.status === 'running' || this.status === 'paused') return { success: false, error: 'Stop the task before you compact the chat.' };
    if (this.compacting) return { success: false, error: 'The chat is already being compacted.' };
    const turns = chainTurns(this.history);
    if (turns.length === 0) return { success: false, error: 'There is no earlier turn to compact.' };

    const generation = this.chatGeneration;
    const summarizedTurns = (lastSummary(this.history)?.summarizedTurns ?? 0) + turns.length;

    const maxChars = Math.max(8000, Math.floor(this.contextWindow.tokens * CHARS_PER_TOKEN * 0.5));
    const input = compactionInput(this.history, maxChars);
    this.compacting = true;
    this.notifyStateChange();
    try {
      const summary = String(await this.summarizeChat(input, options.signal) || '').trim();
      if (generation !== this.chatGeneration) return { success: false, error: 'The chat was cleared while it was being compacted.' };
      if (options.signal?.aborted) return { success: false, error: 'The compaction was stopped.' };
      if (!summary) return { success: false, error: 'The model gave an empty summary, so the chat is unchanged.' };
      this.compacting = false;
      const compactedEntry: Extract<HistoryEntry, { type: 'chat_compacted' }> = {
        type: 'chat_compacted',
        summary,
        summarizedTurns,
        timestamp: new Date().toLocaleTimeString(),
      };
      if (options.auto) compactedEntry.auto = true;
      this.recordEntry(compactedEntry);
      this.log.event('agent', 'AgentRunner', `Compacted the chat: ${summarizedTurns} turn${summarizedTurns === 1 ? '' : 's'} in a summary of ${summary.length} characters${options.auto ? ' (automatically, the chain was long)' : ''}`, { summarizedTurns, auto: !!options.auto, summary });
      return { success: true, summary };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('AgentRunner', `[COMPACT] The chat could not be compacted: ${message}`);
      return { success: false, error: `The chat could not be compacted: ${message}` };
    } finally {
      if (this.compacting) {
        this.compacting = false;
        this.notifyStateChange();
      }
    }
  }


  private async autoCompactIfLong(): Promise<void> {
    if (!hasEarlierTurn(this.history)) return;
    const tokens = chainTokens(this.history, this.contextWindow.tokens);
    if (tokens <= this.contextWindow.tokens * CHAIN_WINDOW_SHARE) return;
    this.log.info('AgentRunner', `[COMPACT] The chain of this chat is ${tokens} tokens, over ${Math.round(CHAIN_WINDOW_SHARE * 100)}% of the ${this.contextWindow.tokens}-token window: compacting it before the task.`);
    this.compactAbort = new AbortController();
    try {
      const result = await this.compactChat({ auto: true, signal: this.compactAbort.signal });
      if (!result.success && !this.compactAbort.signal.aborted) {
        this.log.warn('AgentRunner', `[COMPACT] The task starts with the whole chain: ${result.error}`);
      }
    } finally {
      this.compactAbort = null;
    }
  }

  async persistState() {
    await this.meta.writeImmediate({
      stateVersion: this.stateVersion,
      tarkGroupIds: Array.from(this.tarkGroupIds.entries()),
      aliases: Array.from(this.sessionTabs).filter((id) => id !== this.ownerTabId),
      groupAssigned: this.groupAssigned,
      pauseDetach: null,
      lastBeatAt: Date.now()
    });
  }


  async ensureTarkGroup(tabId: number, explicitWindowId?: number) {
    const groupId = await ensureTarkGroup(this.groupContext(), tabId, explicitWindowId);
    if (groupId) {
      const wasAssigned = this.groupAssigned;
      this.groupAssigned = true;
      if (!wasAssigned) void this.persistState();
    }
    return groupId;
  }

  async waitForTabComplete(
    tabId: number,
    timeoutMs = 15_000,
    signal?: AbortSignal,
    opts?: { requireNonBlankUrl?: boolean; signal?: AbortSignal; throwOnTimeout?: boolean }
  ): Promise<void> {
    if (signal?.aborted) return;
    if (typeof chrome === 'undefined' || !chrome.tabs?.onUpdated) return;
    const requireUrl = opts?.requireNonBlankUrl === true;
    const ready = (status?: string, url?: string): boolean => {
      if (status !== 'complete') return false;
      if (!requireUrl) return true;
      return Boolean(url) && url !== 'about:blank';
    };
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => finish();
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve();
        };
        const timer = setTimeout(() => finish(new Error('Tab load timeout')), timeoutMs);
        const listener = (updatedTabId: number, changeInfo: { status?: string; url?: string }, tab?: chrome.tabs.Tab) => {
          if (updatedTabId !== tabId) return;
          if (ready(changeInfo.status ?? tab?.status, changeInfo.url ?? tab?.url)) finish();
        };
        chrome.tabs.onUpdated.addListener(listener);
        signal?.addEventListener('abort', onAbort, { once: true });
        chrome.tabs.get?.(tabId, (tab) => {
          if (chrome.runtime?.lastError) return;
          if (ready(tab?.status, tab?.url)) finish();
        });
      });
    } catch (error) {
      if (opts?.throwOnTimeout) throw error;
    }
  }


  setStateChangeCallback(cb: (state: AgentRunnerState) => void) {
    this.onStateChangeCb = cb;
  }


  static forgetSession(sessionId: number | string): void {
    runtimeRegistry.delete(String(sessionId));
    AgentRunner.dropStoredState(sessionId);
  }


  static dropStoredState(threadId: number | string): void {
    if (typeof chrome === 'undefined' || !chrome.storage?.session?.remove) return;
    void chrome.storage.session.remove([runSnapshotKey(threadId), `sf:meta:${threadId}`]).catch(() => { return; });
  }


  groupIdForWindow(windowId: number): number | null {
    return groupIdForWindow(this.groupContext(), windowId);
  }

  private notifyStateChange(extra?: StateChangePatch, entry?: HistoryEntry) {
    this.stateVersion++;
    const resting = this.status !== 'running' || this.pendingApproval !== null;
    if (this.archiveMode !== 'private') this.snapshots.save(this.runSnapshot(), resting);


    if (this.archiveMode === 'legacy') this.chatSaver.save(() => this.savedChat(), resting);
    if (this.archiveMode === 'local' && (entry || resting)) {
      const chat = this.savedChat();
      const imageId = entry && 'imageId' in entry ? entry.imageId : undefined;
      if (chat) this.writer.enqueue(chat, imageId, imageId ? this.mcpClient?.getScreenshot(imageId) : undefined);
    }
    if (this.onStateChangeCb) {
      this.onStateChangeCb({ ...this.getState(), ...extra });
    }
  }

  private runSnapshot(): RunSnapshot {
    return {
      status: this.status,
      task: this.currentTask,
      history: this.history,
      historyCount: this.history.length,
      planSteps: this.planSteps,
      stepCount: this.stepCount,
      pauseReason: this.pauseReason,
      stateVersion: this.stateVersion,
      lastCall: this.lastCall,
      peakCallTokens: this.peakCallTokens,
      runStats: this.runStats,
      chatId: this.chatId,
      chatTitle: this.chatTitle,
      runModel: this.runModel,
      records: this.runRecords,
      pageUrl: this.runPageUrl,
      savedAt: Date.now()
    };
  }


  private savedChat(): SavedSession | null {
    if (!this.history.some((row) => row.type === 'user_goal')) return null;
    const live = this.status === 'running' || this.status === 'paused';
    const history = this.archiveMode === 'local' ? this.history.slice()
      : fitSnapshot({ ...this.runSnapshot(), records: [] }, CHAT_MAX_CHARS).history;
    const session: SavedSession = {
      id: this.chatId,
      task: this.chatTitle || this.currentTask,
      timestamp: new Date().toLocaleString(),
      model: this.runModel?.model || '',
      provider: this.runModel?.provider || '',
      history,
      planSteps: this.planSteps,
      status: this.status,
      savedAt: Date.now(),
    };
    if (live && this.runRecords.length) session.records = this.runRecords.slice();
    if (live && this.runPageUrl) session.pageUrl = this.runPageUrl;
    return session;
  }


  private async restoreGroupMap(entries: Array<[number, number]>): Promise<void> {
    let tabGroupsGet: typeof chrome.tabGroups.get | undefined;
    try { tabGroupsGet = typeof chrome !== 'undefined' ? chrome.tabGroups?.get : undefined; } catch { tabGroupsGet = undefined; }
    let tabsQuery: typeof chrome.tabs.query | undefined;
    try { tabsQuery = typeof chrome !== 'undefined' ? chrome.tabs?.query : undefined; } catch { tabsQuery = undefined; }

    for (const [windowId, groupId] of entries) {
      if (typeof windowId !== 'number' || typeof groupId !== 'number' || this.tarkGroupIds.has(windowId)) {
        continue;
      }
      if (this.options.isGroupClaimed?.(groupId)) continue;
      if (tabGroupsGet) {
        const getGroup = tabGroupsGet;
        const lookup = await new Promise<{ status: 'ok'; group: chrome.tabGroups.TabGroup | null } | { status: 'unavailable' }>((resolve) => {
          try {
            getGroup(groupId, (g) => {
              const err = lastRuntimeError();
              resolve({ status: 'ok', group: err ? null : (g ?? null) });
            });
          } catch {
            resolve({ status: 'unavailable' });
          }
        });
        if (lookup.status === 'ok') {
          const grp = lookup.group;
          if (!grp || grp.windowId !== windowId || (grp.title !== 'Tark' && grp.title !== 'Tarka')) {
            continue;
          }
        }
      }
      if (tabsQuery) {
        const queryTabs = tabsQuery;
        const members = await new Promise<Array<chrome.tabs.Tab> | null>((resolve) => {
          try {
            queryTabs({ groupId }, (list) => {
              lastRuntimeError();
              resolve(Array.isArray(list) ? list : null);
            });
          } catch {
            resolve(null);
          }
        });
        if (members && members.length > 0) {
          const ownsAny = members.some((t) =>
            typeof t.id === 'number' && (t.id === this.ownerTabId || this.sessionTabs.has(t.id))
          );
          if (!ownsAny) continue;
        }
      }
      this.tarkGroupIds.set(windowId, groupId);
    }
  }

  private async restoreState(): Promise<void> {


    try {
      if (typeof indexedDB !== 'undefined') {
        const tab = await getTab(this.ownerTabId);
        if (tab?.incognito !== false) return;
        this.archiveMode = 'local';
      }
      const kept = await this.snapshots.read();
      if (kept) {
        if (kept.chatId && this.archiveMode === 'local') {
          const db = await archive();
          if (await read(db.transaction('metadata').objectStore('metadata').get(['deleted', kept.chatId]))) {
            await this.snapshots.clear();
            return;
          }
          const saved = await Storage.getChat(kept.chatId);
          if (saved?.history) {
            const full = saved.history.filter(isHistoryEntry);
            const missing = (kept.historyCount ?? kept.history.length) - full.length;
            if (missing <= 0) {
              kept.history = full;
              if (saved.status === 'idle' || saved.status === 'error' || saved.status === 'stopped') kept.status = saved.status;
            } else if (missing <= kept.history.length) {
              kept.history = full.concat(kept.history.slice(-missing));
            }
          }
        }
        const run = restoredRun(kept);
        this.status = run.status;
        this.currentTask = run.task || '';
        this.history = Array.isArray(run.history) ? run.history : [];
        this.planSteps = Array.isArray(run.planSteps) ? run.planSteps : [];
        this.stepCount = Number(run.stepCount) || 0;
        this.pauseReason = run.pauseReason ?? null;
        this.stateVersion = Math.max(this.stateVersion, Number(run.stateVersion) || 0);
        this.lastCall = run.lastCall && typeof run.lastCall.promptTokens === 'number' ? run.lastCall : null;
        this.peakCallTokens = typeof run.peakCallTokens === 'number' ? run.peakCallTokens : (this.lastCall?.promptTokens ?? 0);
        this.runStats = run.runStats ?? null;
        if (typeof run.chatId === 'string' && run.chatId) this.chatId = run.chatId;
        this.chatTitle = typeof run.chatTitle === 'string' ? run.chatTitle : '';
        this.runModel = run.runModel ?? null;
        this.runRecords = Array.isArray(run.records) ? run.records : [];
        this.runPageUrl = typeof run.pageUrl === 'string' ? run.pageUrl : '';
        if (run !== kept) {
          this.log.info('AgentRunner', `[RUN_RESTORED] The worker restarted during the run on tab [${this.ownerTabId}]; its steps are kept and the run is marked interrupted.`);
          this.snapshots.save(this.runSnapshot(), true);

          if (this.archiveMode === 'legacy') this.chatSaver.save(() => this.savedChat(), true);
          const chat = this.savedChat();
          if (chat && this.archiveMode === 'local') this.writer.enqueue(chat);
        }
      }
    } catch (error) {
      this.archiveWarning = 'Could not restore the last chat. ' + String(error);
      this.log.warn('AgentRunner', this.archiveWarning);
    }
    try {
      const saved = await this.meta.read();


      if (saved) {
        const aliases = Array.isArray(saved.aliases) ? saved.aliases : [];
        for (const aliasId of aliases) {
          if (typeof aliasId !== 'number' || aliasId === this.ownerTabId || this.sessionTabs.has(aliasId)) continue;
          const liveTab = await getTab(aliasId);
          if (!liveTab) continue;
          this.sessionTabs.add(aliasId);
          this.options.onTabAdopted?.(aliasId);
        }
        const savedGroups = saved.tarkGroupIds ?? saved.tarkaGroupIds ?? [];
        await this.restoreGroupMap(savedGroups);
        if (this.tarkGroupIds.size > 0 || (saved.groupAssigned === true && savedGroups.length === 0)) {
          this.groupAssigned = true;
        }
      }
    } catch (error) {
      this.log.debug('AgentRunner', 'Meta restore skipped', error);
    }
  }
}