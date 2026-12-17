
import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';

export interface StorageSessionArea {
  get(keys?: string | Array<string> | null): Promise<JsonObject>;
  set(items: JsonObject): Promise<void>;
  remove(keys: string | Array<string>): Promise<void>;
}

export interface RunnerMeta {
  stateVersion: number;
  tarkGroupIds: Array<[windowId: number, groupId: number]>;
  tarkaGroupIds?: Array<[windowId: number, groupId: number]>;
  aliases: Array<number>;
  groupAssigned?: boolean;
  pauseDetach: { tabIds: Array<number>; at: number } | null;
  lastBeatAt: number;
  evidence?: JsonValue;
}

function parseGroupList(raw: JsonValue | undefined): Array<[windowId: number, groupId: number]> {
  if (!Array.isArray(raw)) return [];
  const out: Array<[windowId: number, groupId: number]> = [];
  for (const item of raw) {
    if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'number' && typeof item[1] === 'number') {
      out.push([item[0], item[1]]);
    }
  }
  return out;
}

function parsePauseDetach(raw: JsonValue | undefined): { tabIds: Array<number>; at: number } | null {
  if (!isJsonObject(raw) || !Array.isArray(raw.tabIds) || typeof raw.at !== 'number') return null;
  return { tabIds: raw.tabIds.filter((id): id is number => typeof id === 'number'), at: raw.at };
}

function toStorageMap(meta: RunnerMeta): JsonObject {
  const out: JsonObject = {
    stateVersion: meta.stateVersion,
    tarkGroupIds: meta.tarkGroupIds,
    aliases: meta.aliases,
    pauseDetach: meta.pauseDetach,
    lastBeatAt: meta.lastBeatAt,
  };
  if (meta.tarkaGroupIds !== undefined) out.tarkaGroupIds = meta.tarkaGroupIds;
  if (meta.groupAssigned !== undefined) out.groupAssigned = meta.groupAssigned;
  if (meta.evidence !== undefined) out.evidence = meta.evidence;
  return out;
}

export class SessionRunnerMeta {
  private threadId: string;
  private area: StorageSessionArea;
  private pendingWrite: ReturnType<typeof setTimeout> | null = null;
  private pendingMeta: RunnerMeta | null = null;
  private lastWrittenAt = 0;

  constructor(threadId: string, area?: StorageSessionArea) {
    this.threadId = threadId;
    this.area = area ?? (typeof chrome !== 'undefined' && chrome.storage?.session
      ? chrome.storage.session
      : {
          async get() { return {}; },
          async set() {},
          async remove() {},
        });
  }

  private storageKey(): string {
    return `sf:meta:${this.threadId}`;
  }

  async read(): Promise<RunnerMeta | null> {
    try {
      const data = await this.area.get(this.storageKey());
      const raw = data[this.storageKey()];
      if (isJsonObject(raw)) {
        const meta: RunnerMeta = {
          stateVersion: typeof raw.stateVersion === 'number' ? raw.stateVersion : 0,
          tarkGroupIds: parseGroupList(raw.tarkGroupIds ?? raw.tarkaGroupIds),
          aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((id): id is number => typeof id === 'number') : [],
          pauseDetach: parsePauseDetach(raw.pauseDetach),
          lastBeatAt: typeof raw.lastBeatAt === 'number' ? raw.lastBeatAt : 0,
        };
        if (typeof raw.groupAssigned === 'boolean') meta.groupAssigned = raw.groupAssigned;
        if (raw.evidence !== undefined) meta.evidence = raw.evidence;
        return meta;
      }
    } catch {
      return null;
    }
    return null;
  }

  async writeImmediate(meta: RunnerMeta): Promise<void> {
    if (this.pendingWrite) {
      clearTimeout(this.pendingWrite);
      this.pendingWrite = null;
    }
    this.lastWrittenAt = Date.now();
    try {
      await this.area.set({ [this.storageKey()]: toStorageMap(meta) });
    } catch {
      return;
    }
  }

  scheduleWrite(meta: RunnerMeta): void {
    const now = Date.now();
    const elapsed = now - this.lastWrittenAt;
    if (elapsed >= 250) {
      void this.writeImmediate(meta);
      return;
    }

    this.pendingMeta = meta;
    if (!this.pendingWrite) {
      this.pendingWrite = setTimeout(() => {
        this.pendingWrite = null;
        const latest = this.pendingMeta;
        this.pendingMeta = null;
        if (latest) void this.writeImmediate(latest);
      }, 250 - elapsed);
    }
  }

  async clear(): Promise<void> {
    if (this.pendingWrite) {
      clearTimeout(this.pendingWrite);
      this.pendingWrite = null;
    }
    this.pendingMeta = null;
    try {
      await this.area.remove(this.storageKey());
    } catch {
      return;
    }
  }
}
