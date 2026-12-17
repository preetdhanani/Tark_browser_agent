import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_LOG_SESSIONS, createLogRing } from '../../src/shared/logRing.ts';
import type { LogEntry } from '../../src/shared/logger.ts';

interface StoredLogs {
  agent_logs_history?: Array<LogEntry>;
}

let entrySequence = 0;

function entry(message: string, level: LogEntry['level'] = 'INFO'): LogEntry {
  entrySequence += 1;
  return {
    id: `entry-${entrySequence}`,
    timestamp: new Date(1_700_000_000_000 + entrySequence).toISOString(),
    level,
    module: 'Test',
    message,
    data: null
  };
}

test('a noisy tab does not evict another tab under the per-session cap', () => {
  const ring = createLogRing();
  for (let i = 0; i < 5; i++) ring.push(entry(`A ${i}`), 'A');
  for (let i = 0; i < 600; i++) ring.push(entry(`B ${i}`), 'B');

  const a = ring.getSession('A');
  assert.deepEqual(a.map((item) => item.message), ['A 0', 'A 1', 'A 2', 'A 3', 'A 4']);

  const b = ring.getSession('B');
  assert.equal(b.length, 500);
  assert.equal(b[0].message, 'B 100');
  assert.equal(b.at(-1)?.message, 'B 599');
});

test('session reads refresh LRU order and the oldest session key is evicted past the cap', () => {
  const ring = createLogRing();
  for (let i = 0; i < MAX_LOG_SESSIONS; i++) ring.push(entry(`session ${i}`), `s${i}`);

  assert.equal(ring.getSession('s0').length, 1);
  ring.push(entry('session 16'), 's16');

  assert.equal(ring.getSession('s0').length, 1);
  assert.equal(ring.getSession('s1').length, 0);
  assert.equal(ring.getSession('s16').length, 1);
});

const stored: StoredLogs = {};
Object.defineProperty(globalThis, 'chrome', {
  configurable: true,
  value: {
    storage: {
      local: {
        get: (keys: Array<string>, cb: (items: StoredLogs) => void) => {
          const out: StoredLogs = {};
          for (const key of keys) {
            if (key === 'agent_logs_history' && stored.agent_logs_history) out.agent_logs_history = stored.agent_logs_history;
          }
          cb(out);
        },
        set: (items: StoredLogs, cb?: () => void) => {
          Object.assign(stored, items);
          if (cb) cb();
        },
        remove: (keys: Array<string>, cb?: () => void) => {
          for (const key of keys) {
            if (key === 'agent_logs_history') delete stored.agent_logs_history;
          }
          if (cb) cb();
        }
      }
    }
  }
});

const { Logger } = await import('../../src/shared/logger.ts');
Logger.setDeveloperMode(true);

test('global history and agent_logs_history stay backward compatible with no sessionId field', async () => {
  Logger.clearLogs();
  Logger.info('Global', 'global entry');
  Logger.forSession('tab-A').info('Session', 'session entry');

  await new Promise<void>((resolve) => { setTimeout(resolve, 150); });

  const saved = stored.agent_logs_history ?? [];
  const history = Logger.getLogsHistory();
  assert.deepEqual(saved.map((item) => item.message), ['global entry', 'session entry']);
  assert.deepEqual(history.map((item) => item.message), ['global entry', 'session entry']);

  for (const item of [...saved, ...history]) {
    assert.equal(Object.hasOwn(item, 'sessionId'), false);
  }
});

test('getLogsForSession includes the global WARN and ERROR tail, deduplicated and chronological', () => {
  Logger.clearLogs();
  Logger.forSession('tab-A').info('Session', 'session info');
  Logger.forSession('tab-A').error('Session', 'session error', new Error('boom'));
  Logger.warn('Background', 'global warning');
  Logger.error('Background', 'global error', new Error('bad'));
  Logger.forSession('tab-B').info('Session B', 'b info');

  const logs = Logger.getLogsForSession('tab-A');
  const messages = logs.map((item) => item.message);

  assert.ok(messages.includes('session info'));
  assert.ok(messages.includes('global warning'));
  assert.ok(messages.some((message) => message.startsWith('global error')));
  assert.equal(messages.filter((message) => message.startsWith('session error')).length, 1);
  assert.equal(messages.includes('b info'), false);

  const keys = logs.map((item) => item.id ?? `${item.timestamp}|${item.message}`);
  assert.equal(new Set(keys).size, keys.length);

  const times = logs.map((item) => Date.parse(item.timestamp));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test('clearSessionLogs clears only that session ring', () => {
  Logger.clearLogs();
  Logger.forSession('tab-A').info('Session A', 'kept out');
  Logger.forSession('tab-B').info('Session B', 'stays');

  Logger.clearSessionLogs('tab-A');

  assert.equal(Logger.getLogsForSession('tab-A').some((item) => item.message === 'kept out'), false);
  assert.equal(Logger.getLogsForSession('tab-B').some((item) => item.message === 'stays'), true);
});

test('seedGlobal after a restart restores persisted entries around the live post-restart entry', () => {
  const ring = createLogRing();
  const liveEntry: LogEntry = {
    id: 'live-post-restart',
    timestamp: '2024-01-01T00:00:05.000Z',
    level: 'DEBUG',
    kind: 'system',
    module: 'TabA',
    message: 'post restart debug',
    data: null
  };
  ring.push(liveEntry, 'tabA');

  const persisted: Array<LogEntry> = [
    {
      id: 'persisted-llm',
      timestamp: '2024-01-01T00:00:01.000Z',
      level: 'INFO',
      kind: 'llm',
      module: 'LLM',
      message: 'persisted llm entry',
      data: null
    },
    {
      id: 'persisted-agent',
      timestamp: '2024-01-01T00:00:03.000Z',
      level: 'INFO',
      kind: 'agent',
      module: 'Agent',
      message: 'persisted agent entry',
      data: null
    }
  ];

  ring.seedGlobal([...persisted, liveEntry]);

  const tabA = ring.getSession('tabA');
  assert.deepEqual(tabA.map((item) => item.message), ['persisted llm entry', 'persisted agent entry', 'post restart debug']);
  assert.deepEqual(tabA.map((item) => item.kind), ['llm', 'agent', 'system']);
  assert.deepEqual(tabA.map((item) => item.level), ['INFO', 'INFO', 'DEBUG']);
  assert.deepEqual(
    tabA.map((item) => item.timestamp),
    ['2024-01-01T00:00:01.000Z', '2024-01-01T00:00:03.000Z', '2024-01-01T00:00:05.000Z']
  );

  const tabB = ring.getSession('tabB');
  assert.deepEqual(tabB.map((item) => item.message), ['persisted llm entry', 'persisted agent entry']);
  assert.equal(tabB.some((item) => item.id === 'live-post-restart'), false);
});

test('clearSession hides seeded entries for that session while other sessions keep them', () => {
  const ring = createLogRing();
  const seededEntry: LogEntry = {
    id: 'seeded-shared',
    timestamp: '2024-01-01T00:00:01.000Z',
    level: 'INFO',
    kind: 'llm',
    module: 'LLM',
    message: 'seeded shared entry',
    data: null
  };
  const liveEntryB: LogEntry = {
    id: 'live-b',
    timestamp: '2024-01-01T00:00:02.000Z',
    level: 'INFO',
    kind: 'system',
    module: 'TabB',
    message: 'live b entry',
    data: null
  };
  ring.seedGlobal([seededEntry]);
  ring.push(liveEntryB, 'tabB');

  assert.equal(ring.getSession('tabA').some((item) => item.id === 'seeded-shared'), true);
  assert.equal(ring.getSession('tabB').some((item) => item.id === 'seeded-shared'), true);

  ring.clearSession('tabA');

  assert.deepEqual(ring.getSession('tabA'), []);
  assert.deepEqual(
    ring.getSession('tabB').map((item) => item.message),
    ['seeded shared entry', 'live b entry']
  );
});

test('clearAll wipes seeded entries and the cleared-seeded set', () => {
  const ring = createLogRing();
  ring.clearSession('tabA');
  const firstEntry: LogEntry = {
    id: 'first-seed',
    timestamp: '2024-01-01T00:00:01.000Z',
    level: 'INFO',
    kind: 'llm',
    module: 'LLM',
    message: 'first seed',
    data: null
  };
  ring.seedGlobal([firstEntry]);
  assert.equal(ring.getSession('tabA').length, 0);

  ring.clearAll();
  assert.deepEqual(ring.getSession('tabB'), []);

  const secondEntry: LogEntry = {
    id: 'second-seed',
    timestamp: '2024-01-01T00:00:02.000Z',
    level: 'INFO',
    kind: 'agent',
    module: 'Agent',
    message: 'second seed',
    data: null
  };
  ring.seedGlobal([secondEntry]);

  assert.equal(ring.getSession('tabA').some((item) => item.id === 'second-seed'), true);
  assert.equal(ring.getSession('tabB').some((item) => item.id === 'first-seed'), false);
});
