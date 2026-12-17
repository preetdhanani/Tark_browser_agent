
import { redactSensitiveData } from '../background/browser/redact.ts';
import { isJsonObject } from './json.ts';
import type { JsonObject, JsonValue } from './json.ts';
import { createLogRing } from './logRing.ts';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export type LogKind = 'agent' | 'llm' | 'tool' | 'system';

export type LogMessage = JsonValue | Error | Date;

export interface LogEntry {
  id?: string;
  timestamp: string;
  level: LogLevel;
  kind?: LogKind;
  module: string;
  message: string;
  data: string | null;
}

export const MAX_LOG_ENTRIES = 500;

export const MAX_LOG_STRING = 1500;

export function boundedLogData(value: unknown, depth = 0): JsonValue | undefined {
  if (typeof value === 'string') {
    return value.length > MAX_LOG_STRING ? `${value.slice(0, MAX_LOG_STRING)}… [${value.length - MAX_LOG_STRING} more characters]` : value;
  }
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth > 8 || typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => boundedLogData(item, depth + 1) ?? null);
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) out[key] = boundedLogData(item, depth + 1);
  return out;
}

function redactedText(message: unknown): string {
  try {
    return String(redactSensitiveData<string>(String(message ?? '')));
  } catch {
    return String(message ?? '');
  }
}

function redactedData(data: unknown): JsonValue | undefined {
  try {
    return redactSensitiveData(boundedLogData(data));
  } catch {
    return boundedLogData(data);
  }
}

let logSequence = 0;
function nextLogId(): string {
  logSequence += 1;
  return `${Date.now().toString(36)}-${logSequence.toString(36)}`;
}

export type LogBroadcastCallback = (entry: LogEntry) => void;

export interface SessionLogger {
  event<D>(kind: Exclude<LogKind, 'system'>, module: string, message: LogMessage, data?: D | null, level?: LogLevel): void;
  debug<D>(module: string, message: LogMessage, data?: D | null): void;
  info<D>(module: string, message: LogMessage, data?: D | null): void;
  warn<D>(module: string, message: LogMessage, data?: D | null): void;
  error<E>(module: string, message: LogMessage, error?: E | null): void;
}

const logsHistory: Array<LogEntry> = [];
const logRing = createLogRing();
let logBroadcastCallback: LogBroadcastCallback | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let developerMode = false;

function removeStoredLogs(): void {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local || typeof chrome.storage.local.remove !== 'function') return;
  chrome.storage.local.remove(['agent_logs_history'], () => {
    if (chrome.runtime && chrome.runtime.lastError) void chrome.runtime.lastError;
  });
}

function persistLogsToStorage(): void {
  if (!developerMode) return;
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local || typeof chrome.storage.local.set !== 'function') return;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      chrome.storage.local.set({ agent_logs_history: logsHistory.slice(-MAX_LOG_ENTRIES) }, () => {
        if (chrome.runtime && chrome.runtime.lastError) void chrome.runtime.lastError;
        if (!developerMode) removeStoredLogs();
      });
    } catch {
      persistTimer = null;
    }
  }, 100);
}

interface AddLogOptions {
  silent?: boolean;
  kind?: LogKind;
  sessionId?: string;
}

function addEntry<D>(level: LogLevel, module: string, message: LogMessage, data: D | null = null, options: AddLogOptions = {}): void {
  try {
    if (!developerMode) return;
    const timestamp = new Date().toISOString();
    let dataStr: string | null = null;
    if (data) {
      if (typeof data === 'object') {
        try {
          dataStr = JSON.stringify(redactedData(data), null, 2);
        } catch {
          dataStr = String(data);
        }
      } else {
        dataStr = String(redactedData(String(data)));
      }
    }

    const entry: LogEntry = {
      id: nextLogId(),
      timestamp,
      level,
      kind: options.kind ?? 'system',
      module,
      message: redactedText(message),
      data: dataStr
    };

    logsHistory.push(entry);
    if (logsHistory.length > MAX_LOG_ENTRIES) logsHistory.shift();
    logRing.push(entry, options.sessionId);

    persistLogsToStorage();

    if (logBroadcastCallback && !options.silent) {
      logBroadcastCallback(entry);
    }
  } catch {
    return;
  }
}

interface ErrorParts {
  details: string;
  stack: string | null;
}

function errorParts<E>(error: E): ErrorParts {
  const errMsg = error instanceof Error
    ? error.message
    : isJsonObject(error) && error.message !== undefined
      ? String(error.message)
      : '';
  const errStack = error instanceof Error
    ? (error.stack || null)
    : isJsonObject(error) && typeof error.stack === 'string'
      ? error.stack
      : null;
  return {
    details: errMsg || (error !== null && error !== undefined ? String(error) : ''),
    stack: errStack
  };
}

function writeError<E>(module: string, message: LogMessage, error: E, sessionId?: string): void {
  const parts = errorParts(error);
  addEntry('ERROR', module, `${String(message)} ${String(parts.details)}`, parts.stack, sessionId === undefined ? {} : { sessionId });
  console.error(`[${module}] ${redactedText(message)}`, parts.details ? redactedText(parts.details) : '');
}

let resolveLogsRestored!: () => void;
const logsRestored = new Promise<void>((resolve) => { resolveLogsRestored = resolve; });
if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === 'function') {
  try {
    chrome.storage.local.get<{ agent_settings?: { developerMode?: boolean }; agent_logs_history?: Array<LogEntry> }>(['agent_settings', 'agent_logs_history'], (res) => {
      if (chrome.runtime && chrome.runtime.lastError) void chrome.runtime.lastError;
      developerMode = res?.agent_settings?.developerMode === true;
      if (developerMode && Array.isArray(res?.agent_logs_history) && res.agent_logs_history.length > 0) {
        const keyOf = (e: LogEntry) => e.id || `${e.timestamp}_${e.message}`;
        const existingKeys = new Set(logsHistory.map(keyOf));
        const toAdd: Array<LogEntry> = res.agent_logs_history.filter((e) => !existingKeys.has(keyOf(e)));
        logsHistory.unshift(...toAdd);
        if (logsHistory.length > MAX_LOG_ENTRIES) logsHistory.splice(0, logsHistory.length - MAX_LOG_ENTRIES);
        logRing.seedGlobal(logsHistory);
      } else if (!developerMode) {
        logsHistory.length = 0;
        logRing.clearAll();
        removeStoredLogs();
      }
      resolveLogsRestored();
    });
  } catch {
    resolveLogsRestored();
  }
} else {
  resolveLogsRestored();
}

export const Logger = {
  setDeveloperMode(enabled: boolean): void {
    if (developerMode === enabled) return;
    developerMode = enabled;
    if (enabled) return;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    logsHistory.length = 0;
    logRing.clearAll();
    removeStoredLogs();
  },

  setBroadcastCallback(cb: LogBroadcastCallback | null): void {
    logBroadcastCallback = cb;
  },

  getLogsHistory(): Array<LogEntry> {
    return logsHistory;
  },

  getLogsForSession(sessionId: string): Array<LogEntry> {
    return logRing.getSession(sessionId);
  },

  clearSessionLogs(sessionId: string): void {
    logRing.clearSession(sessionId);
  },

  logsRestored(): Promise<void> {
    return logsRestored;
  },

  clearLogs(): void {
    logsHistory.length = 0;
    logRing.clearAll();
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.remove === 'function') {
      chrome.storage.local.remove(['agent_logs_history'], () => {
        if (chrome.runtime && chrome.runtime.lastError) void chrome.runtime.lastError;
      });
    }
  },

  addLog<D>(level: LogLevel, module: string, message: LogMessage, data: D | null = null, options: AddLogOptions = {}): void {
    addEntry(level, module, message, data, options);
  },

  event<D>(kind: Exclude<LogKind, 'system'>, module: string, message: LogMessage, data: D | null = null, level: LogLevel = 'INFO', sessionId?: string): void {
    this.addLog(level, module, message, data, sessionId === undefined ? { kind } : { kind, sessionId });
    const line = redactedText(message);
    if (level === 'ERROR') console.error(`[${module}]`, line);
    else if (level === 'WARN') console.warn(`[${module}]`, line);
    else console.info(`[${module}]`, line);
  },

  debug<D>(module: string, message: LogMessage, data: D | null = null): void {
    this.addLog('DEBUG', module, message, data);
    console.debug(`[${module}]`, redactedText(message), redactedData(data) ?? '');
  },

  info<D>(module: string, message: LogMessage, data: D | null = null): void {
    this.addLog('INFO', module, message, data);
    console.info(`[${module}]`, redactedText(message), redactedData(data) ?? '');
  },

  warn<D>(module: string, message: LogMessage, data: D | null = null): void {
    this.addLog('WARN', module, message, data);
    console.warn(`[${module}]`, redactedText(message), redactedData(data) ?? '');
  },

  error<E>(module: string, message: LogMessage, error: E | null = null): void {
    writeError(module, message, error);
  },

  forSession(sessionId: string): SessionLogger {
    const id = String(sessionId);
    return {
      event<D>(kind: Exclude<LogKind, 'system'>, module: string, message: LogMessage, data: D | null = null, level: LogLevel = 'INFO') {
        Logger.event(kind, module, message, data, level, id);
      },
      debug<D>(module: string, message: LogMessage, data: D | null = null) {
        addEntry('DEBUG', module, message, data, { sessionId: id });
        console.debug(`[${module}]`, redactedText(message), redactedData(data) ?? '');
      },
      info<D>(module: string, message: LogMessage, data: D | null = null) {
        addEntry('INFO', module, message, data, { sessionId: id });
        console.info(`[${module}]`, redactedText(message), redactedData(data) ?? '');
      },
      warn<D>(module: string, message: LogMessage, data: D | null = null) {
        addEntry('WARN', module, message, data, { sessionId: id });
        console.warn(`[${module}]`, redactedText(message), redactedData(data) ?? '');
      },
      error<E>(module: string, message: LogMessage, error: E | null = null) {
        writeError(module, message, error, id);
      }
    };
  },

  debugSilent<D>(module: string, message: LogMessage, data: D | null = null): void {
    this.addLog('DEBUG', module, message, data, { silent: true });
    console.debug(`[${module}]`, redactedText(message), redactedData(data) ?? '');
  },

  warnSilent<D>(module: string, message: LogMessage, data: D | null = null): void {
    this.addLog('WARN', module, message, data, { silent: true });
    console.warn(`[${module}]`, redactedText(message), redactedData(data) ?? '');
  }
};

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.agent_settings) return;
    const savedSettings = changes.agent_settings.newValue;
    Logger.setDeveloperMode(typeof savedSettings === 'object' && savedSettings !== null
      && 'developerMode' in savedSettings && savedSettings.developerMode === true);
  });
}
