
import { describeRestrictedUrl, getTab, lastRuntimeError } from './tabs.ts';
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

export interface SnapshotElementInfo {
  role?: string;
  label?: string;
  tag?: string;
  text?: string;
  formKind?: string;
  fieldKind?: string;
  hrefDomain?: string;
  gateLabel?: string;
  submitControl?: boolean;
  formActionHost?: string;
  formMethod?: 'get';
}

export interface SnapshotData {
  url?: string;
  title?: string;
  domain?: string;
  elementsText?: string;
  pageText?: string;
  refs?: Array<number>;
  shownRefs?: Array<number>;
  elementInfo?: Record<number, SnapshotElementInfo>;
  elementCount?: number;
  omittedCount?: number;
  scrollState?: {
    scrollY?: number;
    pageHeight?: number;
    viewportHeight?: number;
  };
  docId?: string;
}

export interface SnapshotResult extends SnapshotData {
  docId: string;
  data?: SnapshotData;
}

interface SnapshotMessageResponse extends SnapshotData {
  success?: boolean;
  error?: string;
  data?: SnapshotData;
}

function toSnapshotResult(resp: SnapshotMessageResponse): SnapshotResult {
  const data: SnapshotData = resp.data ?? resp;
  const docId = resp.docId ?? data.docId ?? 'doc-1';
  return {
    ...data,
    data,
    docId,
  };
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

  let tab: { url?: string; title?: string } | null = null;
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.get === 'function') {
    tab = await getTab(tabId);
  } else {
    tab = { url: 'https://example.com', title: 'Example' };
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

  const sendSnapshotMessage = (tId: number): Promise<SnapshotMessageResponse> => {
    return new Promise((resolve, reject) => {
      if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) {
        resolve({
          success: true,
          data: { url: tab?.url || '', title: tab?.title || '', elementsText: '', refs: [] },
          docId: 'doc-1',
        });
        return;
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
        (resp: SnapshotMessageResponse | undefined) => {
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

  const sendWithTimeout = async () => {
    try {
      return await raceTimeout<SnapshotMessageResponse>(
        deps.timeoutMs ?? SNAPSHOT_TIMEOUT_MS,
        deps.signal,
        (finish, fail) => {
          void (async () => {
            try {
              finish(await sendSnapshotMessage(tabId));
            } catch (error) {
              fail(error instanceof Error ? error : new Error(String(error)));
            }
          })();
        },
        () => new SnapshotError('Timed out reading page snapshot')
      );
    } catch (error) {
      if (deps.signal?.aborted) throw new SnapshotError('Snapshot aborted');
      throw error;
    }
  };

  try {
    const resp = await sendWithTimeout();
    return toSnapshotResult(resp);
  } catch (error) {
    if (error instanceof SnapshotError) {
      throw error;
    }
    if (deps.signal?.aborted) {
      throw new SnapshotError('Snapshot aborted');
    }
    Logger.debug('Browser', `[INJECT] Content script not active on tab [${tabId}] (${tab.url}). Injecting script dependencies...`);

    try {
      if (typeof chrome !== 'undefined' && chrome.scripting?.executeScript) {
        await raceTimeout<void>(
          deps.timeoutMs ?? SNAPSHOT_TIMEOUT_MS,
          deps.signal,
          (finish, fail) => {
            void (async () => {
              try {
                await Promise.resolve(chrome.scripting.executeScript({
                  target: { tabId },
                  files: [...CONTENT_SCRIPT_FILES],
                }));
                finish(undefined);
              } catch (error_) {
                fail(error_ instanceof Error ? error_ : new Error(String(error_)));
              }
            })();
          },
          () => new SnapshotError('Timed out injecting page scripts')
        );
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
          return toSnapshotResult(retryResp);
        } catch (retryError) {
          if (retryError instanceof SnapshotError) {
            throw retryError;
          }
          if (attempt === POST_INJECT_MAX_ATTEMPTS - 1) {
            throw retryError;
          }
        }
      }
      throw new SnapshotError(`Could not read the page at ${tab.url} - no response from content script.`);
    } catch (error) {
      if (deps.signal?.aborted) {
        throw new SnapshotError('Snapshot aborted');
      }
      if (error instanceof SnapshotError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (/showing error page|No tab with id|Cannot access contents of url|Cannot access a chrome|The extensions gallery cannot be scripted|The tab was closed|was removed/i.test(msg)) {
        Logger.warn('Browser', `[INJECT_SKIPPED] Could not inject page scripts into tab [${tabId}] (${tab.url}): ${msg}`);
        throw new SnapshotError(`Could not read ${tab.url}: the tab is showing a browser error page or is no longer accessible (${msg}).`);
      }
      Logger.error('Browser', `[INJECT_FAILED] Could not inject page scripts into tab [${tabId}] (${tab.url})`, error);
      throw new SnapshotError(
        `Could not read the page at ${tab.url} - ${msg}. Reload that tab (Cmd+R) and start the task again.`
      );
    }
  }
}
