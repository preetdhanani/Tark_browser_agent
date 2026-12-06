
import { describeRestrictedUrl, lastRuntimeError } from './tabs.ts';
import { TOP_FRAME } from './frames.ts';
import { CONTENT_SCRIPT_FILES } from './contentFiles.ts';
import { Logger } from '../../shared/logger.ts';
import { raceTimeout, sleepAbortable } from '../timing.ts';

const SNAPSHOT_TIMEOUT_MS = 8000;
const POST_INJECT_POLL_MS = 50;
const POST_INJECT_MAX_ATTEMPTS = 8;

export interface SnapshotOptions {
  showBadges?: boolean;
  maxElements?: number;
}

export interface SnapshotDeps {
  isTabInScope: (tabId: number) => Promise<boolean>;
  clearBadges?: (tabId: number) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SnapshotResult {
  url?: string;
  title?: string;
  elementsText?: string;
  pageText?: string;
  refs?: number[];
  shownRefs?: number[];
  elementInfo?: Record<number, any>;
  elementCount?: number;
  scrollState?: {
    scrollY?: number;
    pageHeight?: number;
    viewportHeight?: number;
  };
  docId: string;
  data?: any;
  [key: string]: any;
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export async function takeSnapshot(
  tabId: number,
  opts: SnapshotOptions = {},
  deps: SnapshotDeps
): Promise<SnapshotResult> {
  if (deps.signal?.aborted) {
    throw new SnapshotError('Snapshot aborted');
  }
  if (!tabId || typeof tabId !== 'number') {
    throw new SnapshotError('No target tab was selected for this task.');
  }

  let tab: chrome.tabs.Tab | null = null;
  if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
    try {
      tab = await new Promise<chrome.tabs.Tab | null>((resolve) => {
        const maybePromise: any = chrome.tabs.get(tabId, (t) => {
          const rErr = lastRuntimeError();
          if (rErr || !t) resolve(null);
          else resolve(t);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then((t: any) => resolve(t ?? null), () => resolve(null));
        }
      });
    } catch {
      tab = null;
    }
  } else {
    tab = { id: tabId, url: 'https://example.com', title: 'Example' } as chrome.tabs.Tab;
  }

  if (!tab) {
    throw new SnapshotError(
      `The target tab [${tabId}] no longer exists (it was probably closed). Open the page you want automated and start the task again.`
    );
  }

  const inScope = await deps.isTabInScope(tabId);
  if (!inScope) {
    throw new SnapshotError(
      `Tab [${tabId}] is outside this session's Tark group and cannot be automated from here. Each window's Tark session only acts on tabs within its own group.`
  );
  }

  const restriction = describeRestrictedUrl(tab.url || '');
  if (restriction) {
    throw new SnapshotError(restriction);
  }

  if (opts.showBadges === false && deps.clearBadges) {
    await deps.clearBadges(tabId).catch(() => {});
  }

  const sendSnapshotMessage = (tId: number): Promise<any> => {
    return new Promise((resolve, reject) => {
      if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) {
        return resolve({
          success: true,
          data: { url: tab?.url || '', title: tab?.title || '', elementsText: '', refs: [] },
          docId: 'doc-1',
        });
      }
      chrome.tabs.sendMessage(
        tId,
        {
          action: 'GET_DOM_SNAPSHOT',
          payload: {
            maxElements: opts.maxElements ?? 120,
            showBadges: opts.showBadges === true,
          },
        },
        TOP_FRAME,
        (resp) => {
          const err = lastRuntimeError();
          if (err) {
            reject(new Error(err));
          } else if (resp && resp.success === false) {
            reject(new SnapshotError(resp.error || 'DOM snapshot failed'));
          } else if (!resp) {
            reject(new Error('No response from content script'));
          } else {
            resolve(resp);
          }
        }
      );
    });
  };

  const sendWithTimeout = () => raceTimeout<any>(
    deps.timeoutMs ?? SNAPSHOT_TIMEOUT_MS,
    deps.signal,
    (finish, fail) => {
      sendSnapshotMessage(tabId).then(finish, (err) => fail(err instanceof Error ? err : new Error(String(err))));
    },
    () => new SnapshotError('Timed out reading page snapshot')
  ).catch((err) => {
    if (deps.signal?.aborted) throw new SnapshotError('Snapshot aborted');
    throw err;
  });

  try {
    const resp = await sendWithTimeout();
    const data = resp?.data ?? resp;
    const docId = resp?.docId ?? data?.docId ?? 'doc-1';
    return {
      ...data,
      data,
      docId,
    };
  } catch (primaryErr: any) {
    if (primaryErr instanceof SnapshotError) {
      throw primaryErr;
    }
    if (deps.signal?.aborted) {
      throw new SnapshotError('Snapshot aborted');
    }
    Logger.debug('Browser', `[INJECT] Content script not active on tab [${tabId}] (${tab.url}). Injecting script dependencies...`);

    try {
      if (typeof chrome !== 'undefined' && chrome.scripting?.executeScript) {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: [...CONTENT_SCRIPT_FILES],
        });
      }

      for (let attempt = 0; attempt < POST_INJECT_MAX_ATTEMPTS; attempt++) {
        if (deps.signal?.aborted) {
          throw new SnapshotError('Snapshot aborted');
        }
        if (deps.sleep) {
          await deps.sleep(POST_INJECT_POLL_MS);
        } else {
          await sleepAbortable(POST_INJECT_POLL_MS, deps.signal).catch(() => {
            throw new SnapshotError('Snapshot aborted');
          });
        }
        if (deps.signal?.aborted) {
          throw new SnapshotError('Snapshot aborted');
        }
        try {
          const retryResp = await sendWithTimeout();
          const data = retryResp?.data ?? retryResp;
          const docId = retryResp?.docId ?? data?.docId ?? 'doc-1';
          return {
            ...data,
            data,
            docId,
          };
        } catch (retryErr) {
          if (retryErr instanceof SnapshotError) {
            throw retryErr;
          }
          if (attempt === POST_INJECT_MAX_ATTEMPTS - 1) {
            throw retryErr;
          }
        }
      }
      throw new SnapshotError(`Could not read the page at ${tab.url} - no response from content script.`);
    } catch (injectErr) {
      if (injectErr instanceof SnapshotError) {
        throw injectErr;
      }
      const msg = injectErr instanceof Error ? injectErr.message : String(injectErr);
      if (/showing error page|No tab with id|Cannot access contents of url|Cannot access a chrome|The extensions gallery cannot be scripted|The tab was closed|was removed/i.test(msg)) {
        Logger.warn('Browser', `[INJECT_SKIPPED] Could not inject page scripts into tab [${tabId}] (${tab.url}): ${msg}`);
        throw new SnapshotError(`Could not read ${tab.url}: the tab is showing a browser error page or is no longer accessible (${msg}).`);
      }
      Logger.error('Browser', `[INJECT_FAILED] Could not inject page scripts into tab [${tabId}] (${tab.url})`, injectErr);
      throw new SnapshotError(
        `Could not read the page at ${tab.url} - ${msg}. Reload that tab (Cmd+R) and start the task again.`
      );
    }
  }
}
