import { describeRestrictedUrl, getTab, lastRuntimeError } from './tabs.ts';
import { checkWebUrl } from '../research/urlPolicy.ts';

export interface TabSummary {
  id: number;
  url: string;
  title: string;
  isActive: boolean;
  isMain: boolean;
}

export const MAX_GROUP_TABS = 4;

export function normalizeTabUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

export type OpenTabResult =
  | { ok: true; tab: TabSummary; reused?: boolean; openCount?: number }
  | { ok: false; error: string };

export type SwitchTabResult =
  | { ok: true; tab: TabSummary }
  | { ok: false; error: string };

export type CloseTabResult =
  | { ok: true; closedTabId: number; nextTab: TabSummary | null }
  | { ok: false; error: string };

function createBackgroundTab(props: chrome.tabs.CreateProperties): Promise<chrome.tabs.Tab | null> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.create) {
      resolve(null);
      return;
    }
    chrome.tabs.create(props, (tab) => {
      if (lastRuntimeError() || !tab) resolve(null);
      else resolve(tab);
    });
  });
}

function queryGroupTabs(groupId: number): Promise<Array<chrome.tabs.Tab>> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
      resolve([]);
      return;
    }
    chrome.tabs.query({ groupId }, (tabs) => {
      if (lastRuntimeError() || !Array.isArray(tabs)) resolve([]);
      else resolve(tabs);
    });
  });
}

function removeTabById(tabId: number): Promise<string | null> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.remove) {
      resolve('chrome.tabs.remove is not available.');
      return;
    }
    chrome.tabs.remove(tabId, () => {
      resolve(lastRuntimeError());
    });
  });
}

function toSummary(tab: chrome.tabs.Tab, activeTabId: number | null, ownerTabId: number): TabSummary {
  const id = typeof tab.id === 'number' ? tab.id : 0;
  return {
    id,
    url: tab.url || tab.pendingUrl || '',
    title: tab.title || '',
    isActive: id === activeTabId,
    isMain: id === ownerTabId
  };
}

export async function openGroupTab(opts: {
  url: string;
  anchorTabId: number | null;
  ownerTabId: number;
  existingTabs?: Array<TabSummary>;
  ensureGroup: (tabId: number, windowId?: number) => Promise<number | null>;
}): Promise<OpenTabResult> {
  const rawUrl = String(opts.url || '').trim();
  const restricted = describeRestrictedUrl(rawUrl);
  if (restricted) return { ok: false, error: restricted };
  const policy = checkWebUrl(rawUrl);
  if (!policy.ok) return { ok: false, error: `Open tab target refused: ${policy.error}` };

  if (Array.isArray(opts.existingTabs)) {
    const wanted = normalizeTabUrl(rawUrl);
    const existing = opts.existingTabs.find((t) => t.isActive && normalizeTabUrl(t.url) === wanted)
      ?? opts.existingTabs.find((t) => normalizeTabUrl(t.url) === wanted);
    if (existing) {
      return {
        ok: true,
        reused: true,
        openCount: opts.existingTabs.length,
        tab: { ...existing, isActive: true }
      };
    }
    if (opts.existingTabs.length >= MAX_GROUP_TABS) {
      const temps = opts.existingTabs
        .filter((t) => !t.isMain)
        .map((t) => `[${t.id}] ${String(t.url || '').replaceAll(/[\r\n]+/g, ' ').trim().slice(0, 120) || '(loading)'}`)
        .join(', ');
      return {
        ok: false,
        error: `Tab limit reached (${opts.existingTabs.length} of ${MAX_GROUP_TABS} tabs open in this Tark group). Reuse an existing temporary tab with switch_tab + navigate, or close finished tabs with close_tab first.${temps ? ` Open temporary tabs: ${temps}.` : ''}`
      };
    }
  }

  const anchor = opts.anchorTabId ? await getTab(opts.anchorTabId) : await getTab(opts.ownerTabId);
  const createProps: chrome.tabs.CreateProperties = { url: rawUrl, active: false };
  if (anchor && typeof anchor.windowId === 'number') createProps.windowId = anchor.windowId;
  if (anchor && typeof anchor.index === 'number') createProps.index = anchor.index + 1;

  const created = await createBackgroundTab(createProps);
  if (!created || typeof created.id !== 'number') {
    return { ok: false, error: 'Could not open a new browser tab.' };
  }

  const groupId = await opts.ensureGroup(created.id, created.windowId).catch(() => null);
  if (groupId === null) {
    await removeTabById(created.id);
    return { ok: false, error: 'Could not add the new tab to the Tark tab group.' };
  }

  return {
    ok: true,
    openCount: (opts.existingTabs?.length ?? 1) + 1,
    tab: {
      id: created.id,
      url: created.url || created.pendingUrl || rawUrl,
      title: created.title || '',
      isActive: true,
      isMain: false
    }
  };
}

export async function listGroupTabs(opts: {
  groupIds: Iterable<number>;
  sessionTabs: Iterable<number>;
  activeTabId: number | null;
  ownerTabId: number;
  isTabInScope: (tabId: number) => Promise<boolean>;
}): Promise<Array<TabSummary>> {
  const byId = new Map<number, chrome.tabs.Tab>();
  for (const gid of new Set(opts.groupIds)) {
    const grouped = await queryGroupTabs(gid);
    for (const tab of grouped) {
      if (typeof tab.id === 'number') byId.set(tab.id, tab);
    }
  }
  for (const id of new Set(opts.sessionTabs)) {
    if (byId.has(id)) continue;
    const tab = await getTab(id);
    if (tab && typeof tab.id === 'number') byId.set(tab.id, tab);
  }

  const allowed: Array<chrome.tabs.Tab> = [];
  for (const tab of byId.values()) {
    if (typeof tab.id !== 'number') continue;
    if (await opts.isTabInScope(tab.id).catch(() => false)) {
      allowed.push(tab);
    }
  }
  allowed.sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));
  return allowed.map((tab) => toSummary(tab, opts.activeTabId, opts.ownerTabId));
}

export function pickFallbackTab(tabs: Array<TabSummary>, closedTabId: number, ownerTabId: number): TabSummary | null {
  const remaining = tabs.filter((tab) => tab.id !== closedTabId);
  return remaining.find((tab) => tab.id === ownerTabId) ?? remaining[0] ?? null;
}

export async function closeGroupTab(
  tabId: number,
  opts: {
    groupIds: Iterable<number>;
    sessionTabs: Iterable<number>;
    activeTabId: number | null;
    ownerTabId: number;
    isTabInScope: (id: number) => Promise<boolean>;
    detachCdp: (id: number) => Promise<void>;
  }
): Promise<CloseTabResult> {
  if (tabId === opts.ownerTabId) {
    return {
      ok: false,
      error: `Refused: tab [${tabId}] is the main working tab and cannot be closed. Use switch_tab to go back to it, or close a temporary tab instead.`
    };
  }
  if (!(await opts.isTabInScope(tabId).catch(() => false))) {
    return {
      ok: false,
      error: `Refused: tab [${tabId}] is outside this run's Tark tab group and cannot be closed.`
    };
  }

  const currentTabs = await listGroupTabs(opts);
  if (!currentTabs.some((tab) => tab.id === tabId)) {
    return { ok: false, error: `Tab [${tabId}] is not open in this run's Tark tab group.` };
  }
  if (currentTabs.length <= 1) {
    return { ok: false, error: `Refused: tab [${tabId}] is the only remaining tab in this run and cannot be closed.` };
  }

  await opts.detachCdp(tabId).catch(() => undefined);
  const removeErr = await removeTabById(tabId);
  if (removeErr) {
    return { ok: false, error: `Could not close tab [${tabId}]: ${removeErr}` };
  }

  const remaining = currentTabs.filter((tab) => tab.id !== tabId);
  const nextTab = opts.activeTabId === tabId
    ? pickFallbackTab(remaining, tabId, opts.ownerTabId)
    : (remaining.find((tab) => tab.id === opts.activeTabId) ?? pickFallbackTab(remaining, tabId, opts.ownerTabId));

  return {
    ok: true,
    closedTabId: tabId,
    nextTab: nextTab ? { ...nextTab, isActive: true } : null
  };
}
