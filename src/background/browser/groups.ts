import { getTab, lastRuntimeError } from './tabs.ts';
import { Logger } from '../../shared/logger.ts';

export interface GroupIdMap {
  readonly size: number;
  get(key: number): number | undefined;
  set(key: number, value: number): void;
  delete(key: number): boolean;
  values(): IterableIterator<number>;
}

export interface GroupContext {
  windowId?: number | 'default';
  groupIds: GroupIdMap;
  persist(): void | Promise<void>;
  isGroupClaimed?: (groupId: number) => boolean;
  ownerTabId?: number;
  sessionTabs?: ReadonlySet<number>;
}

async function persistSafe(ctx: GroupContext): Promise<void> {
  try {
    await ctx.persist();
  } catch (error) {
    Logger.debug('Browser', '[TAB_SANDBOX] persist failed', error);
  }
}

export function groupIdForWindow(ctx: GroupContext, windowId: number | 'default'): number | null {
  if (typeof windowId === 'number') {
    return ctx.groupIds.get(windowId) ?? null;
  }
  const first = ctx.groupIds.values().next();
  return first.done ? null : first.value;
}

export async function isTabInScope(ctx: GroupContext, tabId: number): Promise<boolean> {
  if (!tabId) return false;
  if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.get) return false;

  const tab = await getTab(tabId).catch(() => null);

  if (!tab) return false;

  const windowKey = tab.windowId !== undefined ? tab.windowId : (ctx.windowId ?? 'default');
  const ownGroupForThatWindow = groupIdForWindow(ctx, windowKey);
  if (ownGroupForThatWindow === null) {
    return false;
  }
  return tab.groupId === ownGroupForThatWindow;
}

export async function ensureTarkGroup(
  ctx: GroupContext,
  tabId: number,
  explicitWindowId?: number
): Promise<number | null> {
  if (!tabId || typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.group) return null;

  try {
    const tab = await new Promise<chrome.tabs.Tab | null>((resolve) => {
      chrome.tabs.get(tabId, (t) => {
        lastRuntimeError();
        resolve(t ?? null);
      });
    });

    if (!tab) return null;

    const windowId = explicitWindowId !== undefined && explicitWindowId !== null
      ? explicitWindowId
      : (tab.windowId !== undefined ? tab.windowId : (ctx.windowId !== undefined ? ctx.windowId : 'default'));

    const TAB_GROUP_ID_NONE = (chrome.tabGroups !== undefined && chrome.tabGroups.TAB_GROUP_ID_NONE !== undefined)
      ? chrome.tabGroups.TAB_GROUP_ID_NONE
      : -1;

    let recordedGroupId: number | null = typeof windowId === 'number'
      ? (ctx.groupIds.get(windowId) ?? null)
      : groupIdForWindow(ctx, windowId);

    let activeGroupValid = false;
    if (recordedGroupId && recordedGroupId !== TAB_GROUP_ID_NONE) {
      const targetGroupId = recordedGroupId;
      if (chrome.tabGroups && chrome.tabGroups.get) {
        const activeGrp = await new Promise<chrome.tabGroups.TabGroup | null>((resolve) => {
          chrome.tabGroups.get(targetGroupId, (g) => {
            lastRuntimeError();
            resolve(g ?? null);
          });
        });
        if (activeGrp) {
          activeGroupValid = true;
        }
      } else {
        activeGroupValid = true;
      }
    }

    if (!activeGroupValid) {
      recordedGroupId = null;
      if (typeof windowId === 'number') ctx.groupIds.delete(windowId);
    }

    if (activeGroupValid && recordedGroupId) {
      const activeGroupId = recordedGroupId;
      if (tab.groupId !== activeGroupId) {
        const rejoinErr = await new Promise<string | null>((resolve) => {
          chrome.tabs.group({ tabIds: tabId, groupId: activeGroupId }, () => {
            resolve(lastRuntimeError());
          });
        });
        if (rejoinErr) {
          Logger.warn('Browser', `[TAB_SANDBOX] Rejoining tab [${tabId}] to group ${activeGroupId} failed: ${rejoinErr}. Creating a fresh group.`);
          recordedGroupId = null;
          if (typeof windowId === 'number') ctx.groupIds.delete(windowId);
        } else {
          Logger.debug('Browser', `[TAB_SANDBOX] Tab [${tabId}] joined active 'Tark' tab group (GroupID: ${activeGroupId}, window [${windowId}])`);
          return activeGroupId;
        }
      } else {
        Logger.debug('Browser', `[TAB_SANDBOX] Tab [${tabId}] joined active 'Tark' tab group (GroupID: ${activeGroupId}, window [${windowId}])`);
        return activeGroupId;
      }
    }

    if (tab.groupId && tab.groupId !== TAB_GROUP_ID_NONE && chrome.tabGroups && chrome.tabGroups.get) {
      const currentGrp = await new Promise<chrome.tabGroups.TabGroup | null>((resolve) => {
        chrome.tabGroups.get(tab.groupId, (g) => {
          lastRuntimeError();
          resolve(g ?? null);
        });
      });
      if (currentGrp && (currentGrp.title === 'Tark' || currentGrp.title === 'Tarka') && !ctx.isGroupClaimed?.(tab.groupId)) {
        let hasForeignTab = false;
        if (chrome.tabs.query) {
          const members = await new Promise<Array<chrome.tabs.Tab> | null>((resolve) => {
            try {
              chrome.tabs.query({ groupId: tab.groupId }, (list) => {
                lastRuntimeError();
                resolve(Array.isArray(list) ? list : null);
              });
            } catch {
              resolve(null);
            }
          });
          if (members) {
            hasForeignTab = members.some((m) =>
              typeof m.id === 'number'
              && m.id !== tabId
              && m.id !== ctx.ownerTabId
              && !ctx.sessionTabs?.has(m.id)
            );
          }
        }
        if (!hasForeignTab) {
          if (currentGrp.title === 'Tarka' && chrome.tabGroups.update) {
            await new Promise<void>((resolve) => {
              chrome.tabGroups.update(tab.groupId, { title: 'Tark' }, () => {
                lastRuntimeError();
                resolve();
              });
            });
          }
          if (typeof windowId === 'number') ctx.groupIds.set(windowId, tab.groupId);
          void persistSafe(ctx);
          return tab.groupId;
        }
      }
    }

    const createProperties = tab.windowId !== undefined ? { windowId: tab.windowId } : undefined;
    const groupOpts: chrome.tabs.GroupOptions = { tabIds: tabId };
    if (createProperties) groupOpts.createProperties = createProperties;
    const newGroupId = await new Promise<number | null>((resolve) => {
      chrome.tabs.group(groupOpts, (gid) => {
        lastRuntimeError();
        resolve(typeof gid === 'number' ? gid : null);
      });
    });

    if (newGroupId) {
      if (chrome.tabGroups && chrome.tabGroups.update) {
        await new Promise<void>((resolve) => {
          chrome.tabGroups.update(newGroupId, { title: 'Tark', color: 'orange' }, () => {
            lastRuntimeError();
            resolve();
          });
        });
      }

      if (typeof windowId === 'number') ctx.groupIds.set(windowId, newGroupId);
      void persistSafe(ctx);
      Logger.debug('Browser', `[TAB_SANDBOX] Created fresh 'Tark' tab group (GroupID: ${newGroupId}) for tab [${tabId}] (window [${windowId}])`);
      return newGroupId;
    }

    return null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    Logger.warn('Browser', '[TAB_SANDBOX_WARN] Could not sandbox tab into Tark group', msg);
    return null;
  }
}
