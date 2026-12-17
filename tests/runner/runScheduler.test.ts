import test from 'node:test';
import assert from 'node:assert/strict';

import { createModelScheduler, schedulerTargetOf } from '../../src/background/runner/runScheduler.ts';
import { TarkMCPClient } from '../../src/background/mcp/client.ts';
import type { RunRecorder } from '../../src/background/mcp/client.ts';
import type { LlmSettings } from '../../src/background/llm/types.ts';
import type { RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import type { HistoryEntry, RunStatus } from '../../src/background/types.ts';
import type { JsonObject } from '../../src/shared/json.ts';
import { isJsonObject } from '../../src/shared/json.ts';
import { Storage } from '../../src/shared/storage.ts';
import type { CustomProvider } from '../../src/shared/storage.ts';
import { cdp } from '../../src/background/browser/cdp.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import { fakeDom, link } from '../helpers/fakeDom.ts';

const PAGE_URL = 'https://shop.test/items';
const DETAIL_URL = 'https://shop.test/items/42';

function customProviderOf(id: string, baseUrl: string): CustomProvider {
  return { id, displayName: id, protocol: 'openai', baseUrl, models: ['test-model'], keyMode: 'none', createdAt: 0, updatedAt: 0 };
}

test('queued work runs in strict FIFO order at limit 1', async () => {
  const scheduler = createModelScheduler();
  const order: Array<number> = [];
  let maxActive = 0;
  const runs = [1, 2, 3].map((id) => scheduler.runWithSlot({ key: 'fifo', limit: 1 }, async () => {
    order.push(id);
    maxActive = Math.max(maxActive, scheduler.activeCount('fifo'));
    await Promise.resolve();
  }));
  await Promise.all(runs);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(maxActive, 1);
  assert.equal(scheduler.activeCount('fifo'), 0);
});

test('aborting a queued waiter removes it and later work still runs', async () => {
  const scheduler = createModelScheduler();
  const controller = new AbortController();
  const started: Array<number> = [];
  let releaseFirst = () => {};
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = scheduler.runWithSlot({ key: 'abort', limit: 1 }, async () => {
    started.push(1);
    await gate;
  });
  const second = scheduler.runWithSlot({ key: 'abort', limit: 1, signal: controller.signal }, async () => {
    started.push(2);
  });
  const third = scheduler.runWithSlot({ key: 'abort', limit: 1 }, async () => {
    started.push(3);
  });
  assert.equal(scheduler.queuedCount('abort'), 2);
  controller.abort(new Error('stop waiting'));
  await assert.rejects(second, /stop waiting/);
  assert.equal(scheduler.queuedCount('abort'), 1);
  releaseFirst();
  await Promise.all([first, third]);
  assert.deepEqual(started, [1, 3]);
  assert.equal(scheduler.activeCount('abort'), 0);
});

test('a slot is released in finally when work throws', async () => {
  const scheduler = createModelScheduler();
  await assert.rejects(scheduler.runWithSlot({ key: 'throw', limit: 1 }, async () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(scheduler.activeCount('throw'), 0);
  const value = await scheduler.runWithSlot({ key: 'throw', limit: 1 }, async () => 42);
  assert.equal(value, 42);
  assert.equal(scheduler.activeCount('throw'), 0);
});

test('waitTimeoutMs rejects cleanly without leaking a slot', async () => {
  const scheduler = createModelScheduler();
  let releaseFirst = () => {};
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = scheduler.runWithSlot({ key: 'timeout', limit: 1 }, async () => {
    await gate;
  });
  const timedOut = scheduler.runWithSlot({ key: 'timeout', limit: 1, waitTimeoutMs: 10 }, async () => 1);
  await assert.rejects(timedOut, /Timed out waiting for a model slot\./);
  assert.equal(scheduler.queuedCount('timeout'), 0);
  assert.equal(scheduler.activeCount('timeout'), 1);
  releaseFirst();
  await first;
  assert.equal(scheduler.activeCount('timeout'), 0);
});

test('a timeout racing a grant releases the slot and unblocks later work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scheduler = createModelScheduler();
  let releaseFirst = () => {};
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const order: Array<string> = [];
  const first = scheduler.runWithSlot({ key: 'timeout-race', limit: 1 }, async () => {
    order.push('first');
    await gate;
  });
  const second = scheduler.runWithSlot({ key: 'timeout-race', limit: 1, waitTimeoutMs: 10 }, async () => {
    order.push('second');
  });
  const third = scheduler.runWithSlot({ key: 'timeout-race', limit: 1 }, async () => {
    order.push('third');
    return 'third-done';
  });
  releaseFirst();
  await Promise.resolve();
  t.mock.timers.tick(10);
  await assert.rejects(second, /Timed out waiting for a model slot\./);
  await first;
  assert.equal(scheduler.activeCount('timeout-race'), 0);
  assert.equal(await third, 'third-done');
  assert.deepEqual(order, ['first', 'third']);
});

test('onQueued reports the number ahead and only fires when saturated', async () => {
  const scheduler = createModelScheduler();
  const ahead: Array<number> = [];
  let releaseFirst = () => {};
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = scheduler.runWithSlot({ key: 'queued', limit: 1, onQueued: (count) => ahead.push(count) }, async () => {
    await gate;
  });
  const second = scheduler.runWithSlot({ key: 'queued', limit: 1, onQueued: (count) => ahead.push(count) }, async () => {});
  const third = scheduler.runWithSlot({ key: 'queued', limit: 1, onQueued: (count) => ahead.push(count) }, async () => {});
  assert.deepEqual(ahead, [1, 2]);
  releaseFirst();
  await Promise.all([first, second, third]);
});

test('schedulerTargetOf keys by origin and throttles custom, loopback and ollama endpoints', () => {
  const customSettings: LlmSettings = {
    customProviders: { mine: customProviderOf('mine', 'https://custom.example.test/v1?token=secret#frag') }
  };
  assert.deepEqual(schedulerTargetOf('mine', customSettings), { key: 'https://custom.example.test', limit: 1 });
  assert.deepEqual(schedulerTargetOf('openai', { baseUrl: 'http://127.0.0.1:8080/v1?key=secret' }), { key: 'http://127.0.0.1:8080', limit: 1 });
  assert.deepEqual(schedulerTargetOf('ollama', { baseUrl: 'http://localhost:11434/api?x=1' }), { key: 'http://localhost:11434', limit: 1 });
  assert.deepEqual(schedulerTargetOf('ollama', {}), { key: 'ollama', limit: 1 });
});

test('schedulerTargetOf never throttles built-in cloud endpoints', () => {
  for (const provider of ['openai', 'anthropic', 'gemini', 'openrouter', 'groq', 'nvidia', 'agent_router']) {
    const target = schedulerTargetOf(provider, {});
    assert.equal(target.limit, Number.POSITIVE_INFINITY, provider);
    assert.match(target.key, /^https:\/\//, provider);
  }
});

function makeRecorder(): RunRecorder {
  const history: Array<HistoryEntry> = [];
  return {
    history,
    planSteps: [],
    autoApprovePlan: true,
    recordEntry: (entry) => { history.push(entry); },
    setRunStatus: (_status: RunStatus, _pauseReason?: 'user' | null) => {},
    setPlanSteps: () => {},
    setPendingApproval: () => {},
    resolvePendingApproval: (_status: RunStatus, _pauseReason?: 'user' | null) => {},
    endRun: () => true
  };
}

function makeRuntime(phases: Array<string>): RunRuntime {
  return {
    threadId: '101',
    ownerTabId: 101,
    bootId: 'boot-scheduler',
    control: {
      pauseRequested: false,
      stopRequested: false,
      stepSignal: () => new AbortController().signal,
      abortStep: () => {},
      isUserAbort: () => false,
      snapshot: () => ({ pauseRequested: false, stopRequested: false })
    },
    tabs: { activeTabId: 101, ownerTabId: 101 },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: async () => await Storage.getSettings(),
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    browser: {
      tabInfo: async (id: number) => {
        const tab = await chrome.tabs.get(id).catch(() => null);
        if (!tab) return null;
        return { url: tab.url ?? '', title: tab.title ?? '', windowId: tab.windowId ?? 1, groupId: tab.groupId ?? -1, status: tab.status ?? 'complete' };
      },
      snapshot: async () => ({ docId: 'doc-1', data: {} }),
      navigate: async () => {},
      reload: async () => {},
      goBack: async () => {},
      goForward: async () => {},
      waitForTabComplete: async () => {},
      waitDomQuiet: async () => {},
      cdp: { ensureAttached: async () => ({ mode: 'cdp', reason: null }) },
      clearBadges: async () => {},
      isTabInScope: async () => true
    },
    emit: {
      enterNode: () => {},
      setPhase: (text: string) => { phases.push(text); }
    },
    clock: { now: () => Date.now(), sleep: async () => {} }
  };
}

type PendingFetch = { resolve: () => void };

function taskOf(body: JsonObject): string {
  const messages = body.messages;
  if (!Array.isArray(messages)) return '';
  for (const message of messages) {
    if (!isJsonObject(message)) continue;
    const content = message.content;
    if (typeof content !== 'string') continue;
    const match = /TASK: ([^\n]+)/.exec(content);
    if (match) return match[1];
  }
  return '';
}

function toolCall(name: string, args: JsonObject): JsonObject {
  return {
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      },
      finish_reason: 'tool_calls'
    }]
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('two concurrent custom-endpoint runs share one model slot and restore the phase', async (t) => {
  const storeSettings: JsonObject = {
    provider: 'customsched',
    model: 'test-model',
    apiKey: '',
    baseUrl: '',
    maxSteps: 20,
    actionDelayMs: 1,
    customProviders: {
      customsched: {
        id: 'customsched',
        displayName: 'customsched',
        protocol: 'openai',
        baseUrl: 'https://custom-scheduler.test/v1',
        models: ['test-model'],
        keyMode: 'none',
        createdAt: 0,
        updatedAt: 0
      }
    }
  };
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: PAGE_URL, title: 'Items', windowId: 1 }] },
    tabGroups: true,
    dom: true,
    storage: { local: { data: { agent_settings: storeSettings } } },
    debugger: { commands: { 'Emulation.setFocusEmulationEnabled': {}, 'Input.dispatchMouseEvent': {} } },
    scripting: { executeScript: [{ result: 800 }] }
  });
  const restore = fc.install();
  t.after(async () => {
    await cdp.detachAll();
    restore();
  });
  const site = fakeDom({
    pages: [
      { url: PAGE_URL, title: 'Items', text: ['Item 42 available for 99 USD'], elements: [link('Item 42 Details', DETAIL_URL)] },
      { url: DETAIL_URL, title: 'Item 42', text: ['Item 42 costs 99 USD'], elements: [link('Back', PAGE_URL)] }
    ]
  });
  site.attach(fc, 101);

  const pending: Array<PendingFetch> = [];
  const callCounts = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : '';
    const parsed: JsonObject = (() => {
      try {
        const value = JSON.parse(raw);
        return isJsonObject(value) ? value : {};
      } catch {
        return {};
      }
    })();
    const task = taskOf(parsed);
    const count = (callCounts.get(task) ?? 0) + 1;
    callCounts.set(task, count);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise<void>((resolve) => { pending.push({ resolve }); });
    inFlight -= 1;
    const reply = count >= 2
      ? toolCall('finish', { outcome: 'done', answer: `${task} done` })
      : toolCall('read_page', {});
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const phasesA: Array<string> = [];
  const phasesB: Array<string> = [];
  const clientA = new TarkMCPClient(makeRuntime(phasesA), makeRecorder());
  const clientB = new TarkMCPClient(makeRuntime(phasesB), makeRecorder());

  let finished = false;
  const runA = clientA.startTask('Task A');
  const runB = clientB.startTask('Task B');
  const both = Promise.all([runA, runB]).then(() => { finished = true; });

  await waitFor(() => pending.length > 0 && phasesB.some((phase) => phase.startsWith('Waiting for model slot')), 'the second run to queue');
  assert.equal(maxInFlight, 1, 'a queued run never reaches the provider');
  for (let i = 0; i < 200 && !finished; i++) {
    if (pending.length) pending.shift()?.resolve();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  await waitFor(() => finished, 'both runs to finish');
  await both;
  assert.equal(maxInFlight, 1, 'the custom endpoint never had two model calls in flight');

  const waitingB = phasesB.findIndex((phase) => phase.startsWith('Waiting for model slot'));
  assert.ok(waitingB >= 0, 'the second run showed the waiting phase');
  const restoredB = phasesB.indexOf('Inspecting the page...', waitingB);
  assert.ok(restoredB > waitingB, 'the second run restored the previous phase when its slot began');
  const waiting = [...phasesA, ...phasesB].filter((phase) => phase.startsWith('Waiting for model slot'));
  assert.ok(waiting.length >= 1, 'a saturated run showed the waiting phase');
});
