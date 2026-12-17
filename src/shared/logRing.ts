import type { LogEntry } from './logger.ts';

export const MAX_LOG_SESSIONS = 16;
export const MAX_SESSION_LOG_ENTRIES = 500;
export const MAX_GLOBAL_LOG_ENTRIES = 500;
export const MAX_GLOBAL_ERROR_TAIL = 100;

export interface LogRing {
  push(entry: LogEntry, sessionId?: string): void;
  getGlobal(): Array<LogEntry>;
  getSession(sessionId: string): Array<LogEntry>;
  clearSession(sessionId: string): void;
  clearAll(): void;
  seedGlobal(entries: ReadonlyArray<LogEntry>): void;
}

function entryKey(entry: LogEntry): string {
  return entry.id || `${entry.timestamp}|${entry.message}`;
}

function tailCandidate(entry: LogEntry, sessionId: string | undefined): boolean {
  if (entry.level === 'WARN' || entry.level === 'ERROR') return true;
  return sessionId === undefined && (entry.kind === undefined || entry.kind === 'system');
}

function timeOf(entry: LogEntry): number {
  const parsed = Date.parse(entry.timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

function capTail(tail: Array<LogEntry>): void {
  if (tail.length > MAX_GLOBAL_ERROR_TAIL) tail.splice(0, tail.length - MAX_GLOBAL_ERROR_TAIL);
}

export function createLogRing(): LogRing {
  const globalRing: Array<LogEntry> = [];
  const errorTail: Array<LogEntry> = [];
  const sessions = new Map<string, Array<LogEntry>>();
  const seededRing: Array<LogEntry> = [];
  const clearedSeeded = new Set<string>();

  function touch(sessionId: string, ring: Array<LogEntry>): void {
    sessions.delete(sessionId);
    sessions.set(sessionId, ring);
    while (sessions.size > MAX_LOG_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) return;
      sessions.delete(oldest);
    }
  }

  function recordTail(entry: LogEntry, sessionId: string | undefined): void {
    if (!tailCandidate(entry, sessionId)) return;
    errorTail.push(entry);
    capTail(errorTail);
  }

  return {
    push(entry: LogEntry, sessionId?: string): void {
      globalRing.push(entry);
      if (globalRing.length > MAX_GLOBAL_LOG_ENTRIES) globalRing.shift();
      recordTail(entry, sessionId);
      if (sessionId === undefined) return;
      const ring = sessions.get(sessionId) ?? [];
      ring.push(entry);
      if (ring.length > MAX_SESSION_LOG_ENTRIES) ring.shift();
      touch(sessionId, ring);
    },

    getGlobal(): Array<LogEntry> {
      return globalRing.slice();
    },

    getSession(sessionId: string): Array<LogEntry> {
      const ring = sessions.get(sessionId);
      if (ring) touch(sessionId, ring);
      const merged = new Map<string, LogEntry>();
      if (!clearedSeeded.has(sessionId)) {
        for (const entry of seededRing) merged.set(entryKey(entry), entry);
      }
      for (const entry of errorTail) merged.set(entryKey(entry), entry);
      for (const entry of ring ?? []) merged.set(entryKey(entry), entry);
      const ordered = [...merged.values()].sort((a, b) => timeOf(a) - timeOf(b));
      return ordered.slice(-MAX_SESSION_LOG_ENTRIES);
    },

    clearSession(sessionId: string): void {
      sessions.delete(sessionId);
      clearedSeeded.add(sessionId);
    },

    clearAll(): void {
      globalRing.length = 0;
      errorTail.length = 0;
      sessions.clear();
      seededRing.length = 0;
      clearedSeeded.clear();
    },

    seedGlobal(entries: ReadonlyArray<LogEntry>): void {
      const known = new Set(globalRing.map(entryKey));
      for (const entry of entries) {
        const key = entryKey(entry);
        if (known.has(key)) continue;
        known.add(key);
        globalRing.push(entry);
        seededRing.push(entry);
        recordTail(entry, undefined);
      }
      if (globalRing.length > MAX_GLOBAL_LOG_ENTRIES) globalRing.splice(0, globalRing.length - MAX_GLOBAL_LOG_ENTRIES);
      if (seededRing.length > MAX_GLOBAL_LOG_ENTRIES) seededRing.splice(0, seededRing.length - MAX_GLOBAL_LOG_ENTRIES);
    }
  };
}
