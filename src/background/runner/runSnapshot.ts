import type { StorageSessionArea } from './runnerMeta.ts';
import type { HistoryEntry, Level, RunStats, RunStatus } from '../types.ts';
import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';

export interface RunSnapshot {
  status: RunStatus;
  task: string;
  history: Array<HistoryEntry>;
  historyCount?: number;
  planSteps: Array<{ text: string; status: string }>;
  stepCount: number;
  pauseReason: 'user' | null;
  stateVersion: number;
  lastCall?: { promptTokens: number; outputTokens: number; estimated: boolean } | null;
  peakCallTokens?: number;
  runStats?: RunStats | null;
  chatId?: string;
  chatTitle?: string;
  runModel?: { provider: string; model: string } | null;
  records?: Array<JsonObject>;
  pageUrl?: string;
  savedAt: number;
}

export const RUN_SNAPSHOT_MAX_CHARS = 800_000;

export const RUN_SNAPSHOT_DEBOUNCE_MS = 250;

export const INTERRUPTED_TEXT = 'Chrome restarted Tark\'s background worker, so the run could not go on. The steps so far are kept; start the task again to continue.';

export const CLOSED_TEXT = 'The run was cut off when the browser or panel closed. The steps so far are kept; resume the task to continue.';

export function withRunData(row: HistoryEntry, data: { records?: Array<JsonObject>; planSteps?: Array<{ text: string; status: string }>; pageUrl?: string; runStats?: RunStats | null }): HistoryEntry {
  if (row.type === 'finish') {
    const out: Extract<HistoryEntry, { type: 'finish' }> = { ...row };
    if (data.records && data.records.length) out.records = data.records.slice();
    if (data.runStats) out.runStats = { ...data.runStats };
    return out;
  }
  if (row.type === 'partial_result') {
    const out: Extract<HistoryEntry, { type: 'partial_result' }> = { ...row };
    if (data.records && data.records.length) out.records = data.records.slice();
    if (data.runStats) out.runStats = { ...data.runStats };
    if (data.planSteps && data.planSteps.length) out.plan = data.planSteps.map((s) => ({ text: String(s.text), status: String(s.status) }));
    if (data.pageUrl) out.pageUrl = data.pageUrl;
    return out;
  }
  return row;
}

function lastClosingIndex(history: Array<HistoryEntry>): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i]?.type;
    if (t === 'finish' || t === 'partial_result') return i;
  }
  return -1;
}

export function runSnapshotKey(threadId: string | number): string {
  return `sf:run:${threadId}`;
}

function slimRow(row: HistoryEntry, keepRecords = false): HistoryEntry {
  if (row.type === 'agent_response') {
    return { ...row, rawResponse: '' };
  }
  if (row.type === 'finish' || row.type === 'partial_result') {
    const out = keepRecords ? { ...row } : { ...row, records: undefined };
    if (!keepRecords) delete out.records;
    if (isJsonObject(out.table) && Array.isArray(out.table.rows) && out.table.rows.length > 50) {
      out.table = { ...out.table, rows: out.table.rows.slice(0, 50) };
    }
    return out;
  }
  return row;
}

function parseRunStatus(raw: JsonValue | undefined): RunStatus {
  return raw === 'running' || raw === 'paused' || raw === 'stopped' || raw === 'error' ? raw : 'idle';
}

function parseLevel(raw: JsonValue | undefined): Level {
  return raw === 'auto' || raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'xhigh' || raw === 'max' ? raw : 'medium';
}

function parsePlanSteps(raw: JsonValue | undefined): Array<{ text: string; status: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ text: string; status: string }> = [];
  for (const item of raw) {
    if (isJsonObject(item)) {
      out.push({ text: typeof item.text === 'string' ? item.text : '', status: typeof item.status === 'string' ? item.status : '' });
    }
  }
  return out;
}

function isHistoryEntry(value: JsonValue): value is HistoryEntry {
  return isJsonObject(value) && typeof value.type === 'string';
}

function parseRunSnapshot(raw: JsonValue | undefined): RunSnapshot | null {
  if (!isJsonObject(raw) || !Array.isArray(raw.history)) return null;
  const out: RunSnapshot = {
    status: parseRunStatus(raw.status),
    task: typeof raw.task === 'string' ? raw.task : '',
    history: raw.history.filter(isHistoryEntry),
    planSteps: parsePlanSteps(raw.planSteps),
    stepCount: typeof raw.stepCount === 'number' ? raw.stepCount : 0,
    pauseReason: raw.pauseReason === 'user' ? 'user' : null,
    stateVersion: typeof raw.stateVersion === 'number' ? raw.stateVersion : 0,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
  };
  if (typeof raw.historyCount === 'number') out.historyCount = raw.historyCount;
  if (raw.lastCall === null) out.lastCall = null;
  else if (isJsonObject(raw.lastCall)) {
    out.lastCall = {
      promptTokens: typeof raw.lastCall.promptTokens === 'number' ? raw.lastCall.promptTokens : 0,
      outputTokens: typeof raw.lastCall.outputTokens === 'number' ? raw.lastCall.outputTokens : 0,
      estimated: raw.lastCall.estimated === true,
    };
  }
  if (typeof raw.peakCallTokens === 'number') out.peakCallTokens = raw.peakCallTokens;
  if (raw.runStats === null) out.runStats = null;
  else if (isJsonObject(raw.runStats)) {
    const stats: RunStats = {
      level: parseLevel(raw.runStats.level),
      modelCalls: typeof raw.runStats.modelCalls === 'number' ? raw.runStats.modelCalls : 0,
      stepsUsed: typeof raw.runStats.stepsUsed === 'number' ? raw.runStats.stepsUsed : 0,
    };
    if (typeof raw.runStats.tokensIn === 'number') stats.tokensIn = raw.runStats.tokensIn;
    if (typeof raw.runStats.tokensOut === 'number') stats.tokensOut = raw.runStats.tokensOut;
    out.runStats = stats;
  }
  if (typeof raw.chatId === 'string') out.chatId = raw.chatId;
  if (typeof raw.chatTitle === 'string') out.chatTitle = raw.chatTitle;
  if (raw.runModel === null) out.runModel = null;
  else if (isJsonObject(raw.runModel) && typeof raw.runModel.provider === 'string' && typeof raw.runModel.model === 'string') {
    out.runModel = { provider: raw.runModel.provider, model: raw.runModel.model };
  }
  if (Array.isArray(raw.records)) out.records = raw.records.filter(isJsonObject);
  if (typeof raw.pageUrl === 'string') out.pageUrl = raw.pageUrl;
  return out;
}

function snapshotToJson(snapshot: RunSnapshot): JsonObject {
  const out: JsonObject = {
    status: snapshot.status,
    task: snapshot.task,
    history: snapshot.history.map((entry) => {
      const json: JsonObject = { ...entry };
      return json;
    }),
    planSteps: snapshot.planSteps.map((s) => ({ text: s.text, status: s.status })),
    stepCount: snapshot.stepCount,
    pauseReason: snapshot.pauseReason,
    stateVersion: snapshot.stateVersion,
    savedAt: snapshot.savedAt,
  };
  if (snapshot.historyCount !== undefined) out.historyCount = snapshot.historyCount;
  if (snapshot.lastCall !== undefined) out.lastCall = snapshot.lastCall ? { ...snapshot.lastCall } : null;
  if (snapshot.peakCallTokens !== undefined) out.peakCallTokens = snapshot.peakCallTokens;
  if (snapshot.runStats !== undefined) out.runStats = snapshot.runStats ? { ...snapshot.runStats } : null;
  if (snapshot.chatId !== undefined) out.chatId = snapshot.chatId;
  if (snapshot.chatTitle !== undefined) out.chatTitle = snapshot.chatTitle;
  if (snapshot.runModel !== undefined) out.runModel = snapshot.runModel ? { ...snapshot.runModel } : null;
  if (snapshot.records !== undefined) out.records = snapshot.records;
  if (snapshot.pageUrl !== undefined) out.pageUrl = snapshot.pageUrl;
  return out;
}

export function fitSnapshot(snapshot: RunSnapshot, maxChars = RUN_SNAPSHOT_MAX_CHARS): RunSnapshot {
  const closing = lastClosingIndex(snapshot.history);
  let history = snapshot.history.map((row, i) => slimRow(row, i === closing));
  let compacted: HistoryEntry | null = null;
  for (let i = history.length - 1; i >= 0 && !compacted; i--) if (history[i].type === 'chat_compacted') compacted = history[i];
  const keepFrom = (at: number) => {
    const rest = history.slice(at);
    return compacted && !rest.includes(compacted) ? [compacted, ...rest] : rest;
  };
  let fitted = { ...snapshot, history };
  while (JSON.stringify(fitted).length > maxChars) {
    const goals = history.map((row, i) => (row.type === 'user_goal' ? i : -1)).filter((i) => i >= 0);
    const secondGoal = goals.length >= 2 ? goals[1] : -1;
    if (secondGoal <= 0) {
      const next = keepFrom(Math.ceil(history.length / 4));
      if (next.length >= history.length) break;
      history = next;
      if (history.length <= 1) break;
    } else {
      history = keepFrom(secondGoal);
    }
    fitted = { ...snapshot, history };
  }
  return fitted;
}

export function restoredRun(snapshot: RunSnapshot): RunSnapshot {
  if (snapshot.status !== 'running' && snapshot.status !== 'paused') return snapshot;
  const finalRow = withRunData({ type: 'partial_result', answer: INTERRUPTED_TEXT, table: null, reason: 'interrupted' },
    { records: snapshot.records, planSteps: snapshot.planSteps, pageUrl: snapshot.pageUrl, runStats: snapshot.runStats });
  return {
    ...snapshot,
    status: 'stopped',
    pauseReason: null,
    history: [...snapshot.history, finalRow],
    records: [],
    stateVersion: snapshot.stateVersion + 1
  };
}

function isEmpty(snapshot: RunSnapshot): boolean {
  return snapshot.history.length === 0 && !snapshot.task && snapshot.status !== 'running' && snapshot.status !== 'paused';
}

export class RunSnapshotStore {
  private key: string;
  private area: StorageSessionArea | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: RunSnapshot | null = null;

  constructor(threadId: string | number, area?: StorageSessionArea) {
    this.key = runSnapshotKey(threadId);
    this.area = area ?? (typeof chrome !== 'undefined' && chrome.storage?.session ? chrome.storage.session : null);
  }

  save(snapshot: RunSnapshot, now = false): void {
    this.pending = snapshot;
    if (now) {
      void this.flush();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => { void this.flush(); }, RUN_SNAPSHOT_DEBOUNCE_MS);
  }

  discard(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const snapshot = this.pending;
    this.pending = null;
    if (!snapshot || !this.area) return;
    try {
      if (isEmpty(snapshot)) {
        await this.area.remove(this.key);
        return;
      }
      await this.area.set({ [this.key]: snapshotToJson(fitSnapshot(snapshot)) });
    } catch (error) {
      try {
        await this.area.set({ [this.key]: snapshotToJson(fitSnapshot(snapshot, RUN_SNAPSHOT_MAX_CHARS / 2)) });
      } catch {
        Logger.warn('AgentRunner', `[RUN_SNAPSHOT] Could not keep the run for a worker restart: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async read(): Promise<RunSnapshot | null> {
    if (!this.area) return null;
    try {
      const data = await this.area.get(this.key);
      return parseRunSnapshot(data?.[this.key]);
    } catch {
      return null;
    }
  }

  async clear(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
    if (!this.area) return;
    await this.area.remove(this.key).catch(() => { return; });
  }
}
