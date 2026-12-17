import test from 'node:test';
import assert from 'node:assert/strict';

import { isJsonObject } from '../../src/shared/json.ts';
import type { JsonObject } from '../../src/shared/json.ts';
import type { LogEntry } from '../../src/shared/logger.ts';

const mockLogsData: JsonObject = {};
// Only storage.local get and set exist here, so the mock is not a full chrome namespace.
globalThis.chrome = {
  storage: {
    local: {
      get: (keys: Array<string>, cb: (items: JsonObject) => void) => {
        const result: JsonObject = {};
        keys.forEach(k => { result[k] = mockLogsData[k]; });
        cb(result);
      },
      set: (items: JsonObject, cb?: () => void) => {
        Object.assign(mockLogsData, items);
        if (cb) cb();
      },
      remove: (keys: Array<string>, cb?: () => void) => {
        keys.forEach((key) => delete mockLogsData[key]);
        if (cb) cb();
      }
    }
  }
} as unknown as typeof chrome;

const { Logger, MAX_LOG_ENTRIES } = await import('../../src/shared/logger.ts');
Logger.setDeveloperMode(true);

test('Logger - Add Log Entry and Retrieve History', () => {
  Logger.clearLogs();
  Logger.info('TestModule', 'Test info message', { count: 42 });

  const history = Logger.getLogsHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].module, 'TestModule');
  assert.equal(history[0].message, 'Test info message');
  assert.ok(history[0].data?.includes('42'));
});

test('Logger - Error logging with exception stack', () => {
  Logger.clearLogs();
  const testError = new Error('Database connection failed');
  Logger.error('DB', 'Failed operation', testError);

  const history = Logger.getLogsHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].level, 'ERROR');
  assert.ok(history[0].message.includes('Failed operation Database connection failed'));
});

test('Logger - Broadcast callback triggers on new entry', () => {
  Logger.clearLogs();
  let receivedEntry = null as LogEntry | null; // set inside the callback, which TS does not follow
  Logger.setBroadcastCallback((entry) => {
    receivedEntry = entry;
  });

  Logger.warn('Network', 'High latency detected', { latencyMs: 850 });

  assert.ok(receivedEntry);
  assert.equal(receivedEntry.module, 'Network');
  assert.equal(receivedEntry.level, 'WARN');
});

test('Logger - Memory cap to MAX_LOG_ENTRIES items', () => {
  Logger.clearLogs();
  for (let i = 0; i < MAX_LOG_ENTRIES + 50; i++) {
    Logger.info('Loop', `Message ${i}`);
  }

  const history = Logger.getLogsHistory();
  assert.equal(history.length, MAX_LOG_ENTRIES);
  assert.equal(history[0].message, 'Message 50');
  assert.equal(history[MAX_LOG_ENTRIES - 1].message, `Message ${MAX_LOG_ENTRIES + 49}`);
});

test('Logger.event keeps the kind, an id, and the details as bounded JSON', () => {
  Logger.clearLogs();
  Logger.event('tool', 'Agent', 'Reading the page text', { tool: 'get_page_text', result: { text: 'x'.repeat(5000) } });
  const entry = Logger.getLogsHistory().at(-1)!;
  assert.equal(entry.kind, 'tool');
  assert.equal(entry.level, 'INFO');
  assert.ok(entry.id, 'an id for the view to keep its state by');
  const details = JSON.parse(entry.data!);
  assert.equal(details.tool, 'get_page_text');
  assert.ok(details.result.text.length < 2000, 'a page text does not fill the log store');
});

test('Logger.debug is plumbing: level DEBUG, kind system', () => {
  Logger.clearLogs();
  Logger.debug('Background', '[PORT_CONNECT] connected');
  const entry = Logger.getLogsHistory().at(-1)!;
  assert.equal(entry.level, 'DEBUG');
  assert.equal(entry.kind, 'system');
});

test('Logger - a timestamp carries the date (ISO), so a persisted entry is unambiguous', () => {
  Logger.clearLogs();
  Logger.info('T', 'timestamped entry');
  const entry = Logger.getLogsHistory().at(-1)!;
  assert.match(entry.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, `${entry.timestamp} is an ISO stamp with a date`);
});

test('Logger - Developer Mode saves logs when enabled and removes them when disabled', async () => {
  Logger.clearLogs();
  Logger.setDeveloperMode(true);
  Logger.info('DeveloperMode', 'saved while enabled');
  await new Promise<void>((resolve) => { setTimeout(resolve, 120); });
  const savedLogs = mockLogsData.agent_logs_history;
  assert.ok(Array.isArray(savedLogs) && isJsonObject(savedLogs[0]));
  assert.equal(savedLogs[0].message, 'saved while enabled');

  Logger.setDeveloperMode(false);
  Logger.info('DeveloperMode', 'not saved while disabled');
  assert.equal(Logger.getLogsHistory().length, 0);
  assert.equal('agent_logs_history' in mockLogsData, false);
});
