
import { describeRestrictedUrl, getTab } from './tabs.ts';
import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { raceTimeout, sleepAbortable } from '../timing.ts';

async function restrictedReasonFor(tabId: number): Promise<string | null> {
  const tab = await getTab(tabId);
  return tab ? describeRestrictedUrl(tab.url ?? '') : null;
}

export interface AttachedTabInfo {
  attachedAt: number;
  lastUsedAt?: number;
  userDetached?: boolean;
  windowId?: number;
}

export interface HandledDialog {
  type: string;
  message: string;
  accepted: boolean;
  at: number;
}

export interface CDPManagerOptions {
  attachTimeoutMs?: number;
  commandTimeoutMs?: number;
  recentUseGraceMs?: number;
  clockSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type KeepTabs = ReadonlySet<number> | ((tabId: number) => boolean);

const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_RECENT_USE_GRACE_MS = 5 * 60 * 1000;
const FOREIGN_ATTACH_TRIES = 4;
const FOREIGN_ATTACH_BACKOFF_MS = 100;

class CdpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CdpTimeoutError';
  }
}

export class CDPManager {
  private attachedTabs = new Map<number, AttachedTabInfo>();
  private boundDetach = new WeakSet<object>();
  private boundEvent = new WeakSet<object>();
  private recentDialogs = new Map<number, Array<HandledDialog>>();
  private attachTimeoutMs: number;
  private commandTimeoutMs: number;
  private recentUseGraceMs: number;
  private clockSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  private detachedMidAttach = new Map<number, string>();
  private attaching = new Map<number, Promise<void>>();
  private inAttach = new Set<number>();
  private detachSeq = new Map<number, number>();
  private attachControllers = new Map<number, AbortController>();
  private settledWindows = new Set<number>();

  constructor(options: CDPManagerOptions = {}) {
    this.attachTimeoutMs = options.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.recentUseGraceMs = options.recentUseGraceMs ?? DEFAULT_RECENT_USE_GRACE_MS;
    this.clockSleep = options.clockSleep;
    this.setupListeners();
  }

  private hasDebugger(): boolean {
    return typeof chrome !== 'undefined' && 'debugger' in chrome && Boolean(chrome.debugger);
  }

  private setupListeners(): void {
    if (!this.hasDebugger()) return;
    if (chrome.debugger.onDetach && !this.boundDetach.has(chrome.debugger.onDetach)) {
      this.boundDetach.add(chrome.debugger.onDetach);
      chrome.debugger.onDetach.addListener((source, reason) => {
        if (source.tabId !== undefined) {
          this.recentDialogs.delete(source.tabId);
          if (this.attaching.has(source.tabId)) {
            this.detachedMidAttach.set(source.tabId, String(reason));
          }
          const info = this.attachedTabs.get(source.tabId);
          if (info) {
            if (reason === 'canceled_by_user') {
              info.userDetached = true;
            } else {
              this.attachedTabs.delete(source.tabId);
              this.clearSettledWindowIfUnused(info.windowId);
            }
          }
        }
      });
    }
    if (chrome.debugger.onEvent && !this.boundEvent.has(chrome.debugger.onEvent)) {
      this.boundEvent.add(chrome.debugger.onEvent);
      chrome.debugger.onEvent.addListener((source, method, params) => {
        if (source.tabId === undefined || method !== 'Page.javascriptDialogOpening') return;
        const p = params && typeof params === 'object' ? params : null;
        const dialogType = p && 'type' in p && typeof p.type === 'string' ? p.type : 'alert';
        const dialogMessage = p && 'message' in p && typeof p.message === 'string' ? p.message.slice(0, 200) : '';
        const accept = dialogType === 'alert' || dialogType === 'beforeunload';
        const list = this.recentDialogs.get(source.tabId) ?? [];
        list.push({ type: dialogType, message: dialogMessage, accepted: accept, at: Date.now() });
        if (list.length > 5) list.splice(0, list.length - 5);
        this.recentDialogs.set(source.tabId, list);
        try {
          Promise.resolve(chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.handleJavaScriptDialog', { accept })).catch(() => { return; });
        } catch {
          return;
        }
      });
    }
  }

  consumeDialogs(tabId: number): Array<HandledDialog> {
    const list = this.recentDialogs.get(tabId);
    if (!list || list.length === 0) return [];
    this.recentDialogs.delete(tabId);
    return list;
  }

  isAttached(tabId: number): boolean {
    const info = this.attachedTabs.get(tabId);
    return !!info && !info.userDetached;
  }

  isUserDetached(tabId: number): boolean {
    const info = this.attachedTabs.get(tabId);
    return !!info && !!info.userDetached;
  }

  async attach(tabId: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error('Debugger attach aborted.');
    }
    if (!this.hasDebugger()) {
      throw new Error('chrome.debugger API is not available in this environment.');
    }

    const restricted = await restrictedReasonFor(tabId);
    if (restricted) {
      throw new Error(`Refused by security policy: the debugger is not attached to a restricted page (${restricted})`);
    }
    if (signal?.aborted) {
      throw new Error('Debugger attach aborted.');
    }

    this.setupListeners();

    if (this.isUserDetached(tabId)) {
      return;
    }

    const inFlight = this.attaching.get(tabId);
    if (inFlight) {
      if (!signal) return await inFlight;
      return await raceTimeout<void>(
        this.attachTimeoutMs * (FOREIGN_ATTACH_TRIES + 1),
        signal,
        (finish, fail) => {
          void (async () => {
            try {
              finish(await inFlight);
            } catch (error) {
              fail(error instanceof Error ? error : new Error(String(error)));
            }
          })();
        },
        () => new CdpTimeoutError(`Debugger attach timed out after ${Math.round(this.attachTimeoutMs / 1000)} s (DevTools may be open or the renderer crashed).`)
      );
    }

    if (this.isAttached(tabId)) {
      return;
    }

    const seq = this.detachSeq.get(tabId) ?? 0;
    const controller = new AbortController();
    this.attachControllers.set(tabId, controller);
    const attachSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const round = this.attachRound(tabId, attachSignal, seq).finally(() => {
      this.attaching.delete(tabId);
      this.inAttach.delete(tabId);
      if (this.attachControllers.get(tabId) === controller) {
        this.attachControllers.delete(tabId);
      }
    });
    this.attaching.set(tabId, round);
    this.inAttach.add(tabId);
    return await round;
  }

  private async attachRound(tabId: number, attachSignal: AbortSignal, seq: number): Promise<void> {
    const target = { tabId };
    let lastForeignError: Error | undefined;

    this.detachedMidAttach.delete(tabId);

    for (let attempt = 1; attempt <= FOREIGN_ATTACH_TRIES; attempt++) {
      if (attachSignal.aborted || (this.detachSeq.get(tabId) ?? 0) !== seq) {
        throw new Error('Debugger attach aborted.');
      }
      const pending = Promise.resolve(chrome.debugger.attach(target, '1.3'));
      try {
        await this.withTimeout(
          pending,
          this.attachTimeoutMs,
          `Debugger attach timed out after ${Math.round(this.attachTimeoutMs / 1000)} s (DevTools may be open or the renderer crashed).`,
          attachSignal
        );
      } catch (error) {
        if (error instanceof CdpTimeoutError || attachSignal.aborted || (this.detachSeq.get(tabId) ?? 0) !== seq) {
          pending.then(
            () => {
              Promise.resolve(chrome.debugger.detach(target)).catch(() => undefined);
            },
            () => undefined
          );
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes('Another debugger is already attached')) {
          throw error;
        }
        lastForeignError = new Error(
          'Debugger could not attach: another debugger (DevTools or another extension) is attached to this tab.'
        );
        if (attempt < FOREIGN_ATTACH_TRIES) {
          await this.sleepDelay(FOREIGN_ATTACH_BACKOFF_MS * attempt, attachSignal);
          continue;
        }
        throw lastForeignError;
      }

      try {
        await this.sendCommand(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }, { signal: attachSignal });
      } catch (error) {
        if (attachSignal.aborted || (this.detachSeq.get(tabId) ?? 0) !== seq) {
          await Promise.resolve(chrome.debugger.detach(target)).catch(() => undefined);
          throw error;
        }
        Logger.debug('CDP', 'Focus emulation setup skipped', error);
      }

      try {
        await this.sendCommand(tabId, 'Page.enable', {}, { signal: attachSignal });
      } catch (error) {
        if (attachSignal.aborted || (this.detachSeq.get(tabId) ?? 0) !== seq) {
          await Promise.resolve(chrome.debugger.detach(target)).catch(() => undefined);
          throw error;
        }
        Logger.debug('CDP', 'Page.enable skipped', error);
      }

      const windowId = await this.waitForYellowBarSettle(tabId, attachSignal);

      if (attachSignal.aborted || (this.detachSeq.get(tabId) ?? 0) !== seq) {
        await Promise.resolve(chrome.debugger.detach(target)).catch(() => undefined);
        throw new Error('Debugger attach aborted.');
      }

      const endedReason = this.detachedMidAttach.get(tabId);
      this.detachedMidAttach.delete(tabId);
      if (endedReason !== undefined) {
        if (endedReason === 'canceled_by_user') {
          this.attachedTabs.set(tabId, { attachedAt: Date.now(), userDetached: true, windowId });
          return;
        }
        throw new Error(`Debugger detached from the tab while attaching (${endedReason}).`);
      }
      const now = Date.now();
      this.attachedTabs.set(tabId, { attachedAt: now, lastUsedAt: now, windowId });
      return;
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string, signal?: AbortSignal): Promise<T> {
    return raceTimeout<T>(
      timeoutMs,
      signal,
      (finish, fail) => {
        void (async () => {
          try {
            finish(await promise);
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
          }
        })();
      },
      () => new CdpTimeoutError(message)
    );
  }

  async detach(tabId: number): Promise<void> {
    this.detachSeq.set(tabId, (this.detachSeq.get(tabId) ?? 0) + 1);
    const controller = this.attachControllers.get(tabId);
    if (controller) {
      this.attachControllers.delete(tabId);
      controller.abort(new Error('Debugger detached while attaching.'));
    }
    const prev = this.attachedTabs.get(tabId);
    this.attachedTabs.delete(tabId);
    this.clearSettledWindowIfUnused(prev?.windowId);
    this.recentDialogs.delete(tabId);

    if (!this.hasDebugger()) {
      return;
    }

    try {
      await chrome.debugger.detach({ tabId });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes('Debugger is not attached') && !msg.includes('No tab with given id')) {
        Logger.warn('CDP', `Could not detach debugger from tab [${tabId}]: ${msg}`);
      }
    }
  }

  async detachAll(): Promise<void> {
    const tabIds = Array.from(this.attachedTabs.keys());
    await Promise.allSettled(tabIds.map((tabId) => this.detach(tabId)));
  }

  async sendCommand(
    tabId: number,
    method: string,
    params: JsonObject = {},
    control?: { signal?: AbortSignal; stopRequested?: boolean; pauseRequested?: boolean },
    retried = false
  ): Promise<JsonObject> {
    if (!this.hasDebugger()) {
      throw new Error('chrome.debugger API is not available.');
    }

    const isExempt =
      (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') ||
      (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp');

    const used = this.attachedTabs.get(tabId);
    if (used) used.lastUsedAt = Date.now();

    if (!isExempt) {
      if (control?.signal?.aborted || control?.stopRequested || control?.pauseRequested) {
        throw new Error(`CDP command ${method} aborted: stop or pause requested.`);
      }
    }

    try {
      const result = await this.withTimeout(
        Promise.resolve(chrome.debugger.sendCommand({ tabId }, method, params)),
        this.commandTimeoutMs,
        `CDP command ${method} timed out after ${Math.round(this.commandTimeoutMs / 1000)} s (the renderer may have crashed or the debugger detached).`,
        isExempt ? undefined : control?.signal
      );
      return isJsonObject(result) ? result : {};
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const detached = /not attached|detached while handling|detachedFromTarget/i.test(msg);
      if (
        retried ||
        !detached ||
        this.isUserDetached(tabId) ||
        this.inAttach.has(tabId) ||
        (control?.signal?.aborted || control?.stopRequested || control?.pauseRequested)
      ) {
        throw error;
      }
      this.attachedTabs.delete(tabId);
      await this.attach(tabId, control?.signal);
      return await this.sendCommand(tabId, method, params, control, true);
    }
  }

  private async sleepDelay(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.clockSleep) {
      await this.clockSleep(ms, signal);
    } else {
      await sleepAbortable(ms, signal).catch(() => undefined);
    }
  }

  async reconcileLeakedTargets(keep: KeepTabs): Promise<void> {
    if (!this.hasDebugger() || !chrome.debugger.getTargets) {
      return;
    }

    const kept = typeof keep === 'function' ? keep : (tabId: number) => keep.has(tabId);
    const inUse = (tabId: number): boolean => {
      if (this.attaching.has(tabId)) return true;
      const info = this.attachedTabs.get(tabId);
      const lastUsedAt = info?.lastUsedAt ?? info?.attachedAt;
      return lastUsedAt !== undefined && Date.now() - lastUsedAt < this.recentUseGraceMs;
    };

    try {
      const targets = await chrome.debugger.getTargets();
      for (const target of targets) {
        if (target.attached && target.tabId !== undefined) {
          if (!kept(target.tabId) && !inUse(target.tabId)) {
            try {
              await chrome.debugger.detach({ tabId: target.tabId });
            } catch (error) {
              Logger.debug('CDP', 'Reconcile detach skipped', error);
            }
            this.attachedTabs.delete(target.tabId);
          }
        }
      }
    } catch (error) {
      Logger.debug('CDP', 'Reconcile targets skipped', error);
    }
  }

  private clearSettledWindowIfUnused(windowId: number | undefined): void {
    if (windowId === undefined) {
      if (this.attachedTabs.size === 0) this.settledWindows.clear();
      return;
    }
    for (const info of this.attachedTabs.values()) {
      if (!info.userDetached && info.windowId === windowId) return;
    }
    this.settledWindows.delete(windowId);
  }

  private async waitForYellowBarSettle(tabId: number, signal?: AbortSignal): Promise<number | undefined> {
    if (signal?.aborted) return undefined;
    if (typeof chrome === 'undefined' || !chrome.scripting || !chrome.scripting.executeScript) {
      return undefined;
    }
    const tab = await getTab(tabId);
    if (signal?.aborted) return undefined;
    const windowId = tab?.windowId ?? 0;
    if (tab && tab.active === false) return windowId;
    if (this.settledWindows.has(windowId)) return windowId;

    const readHeight = async (): Promise<number> => {
      if (signal?.aborted) return 0;
      try {
        const results = await raceTimeout<Array<chrome.scripting.InjectionResult<number>>>(
          1500,
          signal,
          (finish, fail) => {
            void (async () => {
              try {
                finish(await Promise.resolve(chrome.scripting.executeScript({
                  target: { tabId },
                  func: (): number => {
                    interface PageViewport {
                      innerHeight?: number;
                    }
                    const isPage = (g: PageViewport | typeof globalThis): g is PageViewport => 'innerHeight' in g;
                    const g: PageViewport | typeof globalThis = globalThis;
                    return isPage(g) && typeof g.innerHeight === 'number' ? g.innerHeight : 0;
                  }
                })));
              } catch (error) {
                fail(error instanceof Error ? error : new Error(String(error)));
              }
            })();
          },
          () => new Error('Viewport height read timed out')
        );
        return (results && results[0] && typeof results[0].result === 'number') ? results[0].result : 0;
      } catch {
        return 0;
      }
    };

    const initialHeight = await readHeight();
    if (initialHeight === 0 || signal?.aborted) return windowId;

    const start = Date.now();
    const TIMEOUT_MS = 1500;
    let sawShrink = false;
    let lastHeight = initialHeight;

    while (!signal?.aborted && Date.now() - start < TIMEOUT_MS) {
      await this.sleepDelay(100, signal);
      if (signal?.aborted) return windowId;
      const current = await readHeight();
      if (current > 0 && current < initialHeight) {
        sawShrink = true;
      }
      if (sawShrink && current > 0 && current === lastHeight) {
        this.settledWindows.add(windowId);
        return windowId;
      }
      if (current > 0) lastHeight = current;
    }
    if (!signal?.aborted) this.settledWindows.add(windowId);
    return windowId;
  }
}

export const cdp = new CDPManager();
