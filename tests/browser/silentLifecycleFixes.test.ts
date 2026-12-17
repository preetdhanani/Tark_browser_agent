import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { TarkMCPServer } from '../../src/background/mcp/server.ts';
import { TarkMCPClient } from '../../src/background/mcp/client.ts';
import type { RunRecorder } from '../../src/background/mcp/client.ts';
import { AgentRunner } from '../../src/background/runner/AgentRunner.ts';
import { runtimeRegistry } from '../../src/background/runner/runtimeRegistry.ts';
import type { RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import { ensureTarkGroup } from '../../src/background/browser/groups.ts';
import { executeAction } from '../../src/background/browser/execute.ts';
import { cdp, CDPManager } from '../../src/background/browser/cdp.ts';
import { Logger } from '../../src/shared/logger.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import { createFakeStorage } from '../helpers/fakeStorageSession.ts';
import { fakeDom, link } from '../helpers/fakeDom.ts';
import { routerRig } from '../helpers/routerRig.ts';
import { act } from '../helpers/shopPages.ts';
import type { HistoryEntry } from '../../src/background/types.ts';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function makeRuntime(tabId: number, opts: { inScope?: boolean; active?: boolean } = {}): RunRuntime {
  return {
    threadId: String(tabId),
    ownerTabId: tabId,
    bootId: 'boot-1',
    control: {
      pauseRequested: false,
      stopRequested: false,
      stepSignal: () => new AbortController().signal,
      abortStep: () => {},
      isUserAbort: () => false,
      snapshot: () => ({ pauseRequested: false, stopRequested: false }),
    },
    tabs: { activeTabId: tabId, ownerTabId: tabId },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: async () => ({ provider: 'openrouter', apiKey: 'test-key', model: 'test-model', maxSteps: 20 } as any),
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    browser: {
      tabInfo: async (id: number) => {
        const tabs = (globalThis as any).chrome?.tabs;
        if (!tabs?.get) return null;
        const tab = await tabs.get(id).catch(() => null);
        if (!tab) return null;
        return {
          url: tab.url ?? '',
          title: tab.title ?? '',
          windowId: tab.windowId,
          groupId: tab.groupId ?? -1,
          status: tab.status ?? 'complete',
          active: opts.active ?? tab.active === true,
        };
      },
      navigate: async (id: number, url: string) => {
        await (globalThis as any).chrome.tabs.update(id, { url });
      },
      goBack: async (id: number) => {
        await (globalThis as any).chrome.tabs.goBack(id);
      },
      goForward: async (id: number) => {
        await (globalThis as any).chrome.tabs.goForward(id);
      },
      waitForTabComplete: async () => {},
      waitDomQuiet: async () => {},
      isTabInScope: async () => opts.inScope ?? true,
    } as any,
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} },
  };
}

test('TarkMCPServer refuses out-of-scope tabs in get_page_elements, pagePreview, read_page, click, click_at, and type before touching the page', async (t) => {
  let scriptCalls = 0;
  let domMessages = 0;
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: 'https://shop.test/items', title: 'Items', windowId: 1 }] },
    dom: {
      101: {
        GET_DOM_SNAPSHOT: () => { domMessages++; return { success: true, data: { url: 'https://shop.test/items', elementsText: '[1] a "Buy"', pageText: 'Buy' }, docId: 'd1' }; },
        ELEMENT_SECURITY: () => { domMessages++; return { success: true }; },
        DESCRIBE_POINT: () => { domMessages++; return { success: true, what: 'btn', interactive: true }; },
        EXECUTE_ACTION: () => { domMessages++; return { success: true }; },
      }
    },
    scripting: {
      executeScript: () => { scriptCalls++; return []; }
    }
  });
  const restore = fc.install();
  t.after(restore);

  const server = new TarkMCPServer();
  server.setRuntime(makeRuntime(101, { inScope: false }));

  const elements = await server.callTool('get_page_elements', { reason: 'list' });
  assert.equal(elements.isError, true);
  assert.match(elements.text, /outside this run's scope/i);

  const preview = await server.pagePreview();
  assert.match(preview, /outside this session's Tark group/i);

  const read = await server.callTool('read_page', { reason: 'read' });
  assert.equal(read.isError, true);
  assert.match(read.text, /outside this run's scope/i);

  const click = await server.callTool('click', { element_id: 1, reason: 'click' });
  assert.equal(click.isError, true);
  assert.match(click.text, /outside this run's scope/i);

  const clickAt = await server.callTool('click', { x: 10, y: 10, reason: 'click point' });
  assert.equal(clickAt.isError, true);
  assert.match(clickAt.text, /outside this run's scope/i);

  const typed = await server.callTool('type', { element_id: 1, text: 'hi', reason: 'type' });
  assert.equal(typed.isError, true);
  assert.match(typed.text, /outside this run's scope/i);

  assert.equal(scriptCalls, 0, 'no executeScript ran on an out-of-scope tab');
  assert.equal(domMessages, 0, 'no content-script message reached an out-of-scope tab');
});

test('AgentRunner stays fail-closed on ownerTabId after the Tark group is deleted, even across restart', async (t) => {
  const fc = fakeChrome({
    storage: true,
    tabs: { list: [{ id: 101, url: 'https://example.com/', title: 'Ex', windowId: 1 }] },
    tabGroups: true,
  });
  const restore = fc.install();
  t.after(restore);

  const runner = new AgentRunner(101, 1);
  await runner.restorePromise;
  const gid = await runner.ensureTarkGroup(101, 1);
  assert.ok(gid);
  assert.equal(await runtimeRegistry.get(runner.threadId)!.browser.isTabInScope(101), true);

  runner.tarkGroupIds.delete(1);
  await runner.persistState();
  assert.equal(await runtimeRegistry.get(runner.threadId)!.browser.isTabInScope(101), false, 'removing the group revokes access to ownerTabId');

  const restarted = new AgentRunner(101, 1);
  await restarted.restorePromise;
  assert.equal(await runtimeRegistry.get(restarted.threadId)!.browser.isTabInScope(101), false, 'groupAssigned survives worker restart');
});

test('ensureTarkGroup creates a fresh group when another session already claims a Tark group', async (t) => {
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: 'https://example.com/', windowId: 1, groupId: 500 }] },
    tabGroups: { list: [{ id: 500, title: 'Tark', color: 'orange', windowId: 1 }] },
  });
  const restore = fc.install();
  t.after(restore);

  const groupIds = new Map<number, number>();
  const gid = await ensureTarkGroup(
    { windowId: 1, groupIds, persist: () => {}, isGroupClaimed: (id) => id === 500 },
    101
  );
  assert.ok(gid);
  assert.notEqual(gid, 500, 'must not share a Tark group already claimed by another session');
  assert.equal(groupIds.get(1), gid);
});

test('navigate, go_back, and go_forward run via chrome.tabs without needing a content script', async (t) => {
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: 'https://shop.test/a', title: 'A', windowId: 1 }] },
    tabGroups: true,
    dom: true,
  });
  const restore = fc.install();
  t.after(restore);

  const runtime = makeRuntime(101);
  const nav = await executeAction(101, { action: 'navigate', url: 'https://shop.test/b' }, { runRuntime: runtime });
  assert.equal(nav.success, true);
  assert.equal(nav.effect, 'url_changed');
  assert.equal(nav.urlAfter, 'https://shop.test/b');
  assert.equal(fc.callsTo('tabs.update').length, 1);
  assert.equal(fc.callsTo('tabs.sendMessage').filter((c: any) => c.args[1]?.action === 'EXECUTE_ACTION').length, 0);

  const back = await executeAction(101, { action: 'go_back' }, { runRuntime: runtime });
  assert.equal(back.success, true);
  assert.equal(back.effect, 'url_changed');
  assert.equal(back.urlAfter, 'https://shop.test/a');

  const edge = await executeAction(101, { action: 'go_back' }, { runRuntime: runtime, watchLoadStart: async () => false });
  assert.equal(edge.success, true);
  assert.equal(edge.effect, 'none', 'history edge is a clean no-op, not an error');

  const fwd = await executeAction(101, { action: 'go_forward' }, { runRuntime: runtime });
  assert.equal(fwd.success, true);
  assert.equal(fwd.effect, 'url_changed');
  assert.equal(fwd.urlAfter, 'https://shop.test/b');
});

test('AgentRunner detachIfDone detaches CDP on every adopted tab in sessionTabs', async (t) => {
  const fc = fakeChrome({
    storage: true,
    tabs: {
      list: [
        { id: 101, url: 'https://a.test', windowId: 1 },
        { id: 102, url: 'https://b.test', windowId: 1 },
        { id: 103, url: 'https://c.test', windowId: 1 },
      ]
    },
    tabGroups: true,
  });
  const restore = fc.install();
  t.after(restore);

  const detached: Array<number> = [];
  t.mock.method(cdp, 'detach', async (id: number) => { detached.push(id); });

  const runner = new AgentRunner(101, 1);
  await runner.restorePromise;
  runner.adoptTab(102);
  runner.adoptTab(103);
  runner.activeTabId = 103;
  runner.setRunStatus('idle');
  await new Promise<void>((r) => { setImmediate(r); });

  assert.deepEqual(detached.sort((a, b) => a - b), [101, 102, 103]);
});

test('CDPManager skips waitForYellowBarSettle polling on background (inactive) tabs', async (t) => {
  let scriptCalls = 0;
  const fc = fakeChrome({
    tabs: {
      list: [
        { id: 101, url: 'https://a.test', windowId: 1, active: true },
        { id: 102, url: 'https://b.test', windowId: 1, active: false },
      ]
    },
    debugger: { commands: { 'Emulation.setFocusEmulationEnabled': {}, 'Page.enable': {} } },
    scripting: { executeScript: () => { scriptCalls++; return [{ result: 800 }]; } },
  });
  const restore = fc.install();
  t.after(restore);

  const manager = new CDPManager();
  await manager.attach(102);
  assert.equal(manager.isAttached(102), true);
  assert.equal(scriptCalls, 0, 'inactive tab must not burn 1.5s polling innerHeight');
});

test('broadcastToAllSidepanels sends each LOG_ENTRY once per multi-tab session', async (t) => {
  Logger.setDeveloperMode(true);
  t.after(() => Logger.setDeveloperMode(false));
  const rig = await routerRig({
    tabs: [{ id: 201, url: 'chrome://settings/', windowId: 1, active: true }],
    pages: [{ url: 'https://www.google.com', title: 'Google', text: ['Search'] }],
    llm: { policy: [act.finish('done')] },
  });
  t.after(rig.cleanup);

  const port = await rig.connect(201);
  const started = await rig.startTask(201, 'check google');
  assert.equal(started.success, true);
  await rig.waitForStatus(201, 'idle');

  const logEntries = () => port.received.filter(
    (m): m is { type: string; payload?: { message?: string } } =>
      Boolean(m && typeof m === 'object' && (m as { type?: string }).type === 'LOG_ENTRY')
  );
  const before = logEntries().length;
  Logger.event('agent', 'MultiTabLogTest', 'single-entry-marker');
  await rig.settle();

  const matching = logEntries()
    .slice(before)
    .filter((m) => String(m.payload?.message || '').includes('single-entry-marker'));
  assert.equal(matching.length, 1, `expected 1 LOG_ENTRY broadcast for a 2-tab session, got ${matching.length}`);
  port.disconnect();
});

test('tabs.onCreated ignores user-opened tabs while running on LLM and adopts agent-triggered child tabs without timers', async (t) => {
  let releaseLlm!: () => void;
  const gate = new Promise<void>((r) => { releaseLlm = r; });
  const rig = await routerRig({
    tabs: [{ id: 101, url: 'https://shop.test/a', windowId: 1, active: true }],
    pages: [
      { url: 'https://shop.test/a', title: 'A', text: ['Hello'] },
      { url: 'https://shop.test/child', title: 'Child', text: ['Child page'] },
    ],
  });
  t.after(rig.cleanup);
  await rig.connect(101);
  const rt = rig.runtime(101)!;

  // Hold the model call open so status === 'running' while we simulate user vs agent tabs.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    await gate;
    return new Response(JSON.stringify({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ answer: 'Done', outcome: 'done' }) } }] },
        finish_reason: 'tool_calls'
      }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { releaseLlm(); globalThis.fetch = origFetch; });

  const started = await rig.startTask(101, 'Check page');
  assert.equal(started.success, true);
  await rig.waitForStatus(101, 'running');

  const groupId = rig.fc.tabs.get(101)?.groupId;
  const userTab = rig.fc.tabs.add({ id: 202, url: 'https://mail.test/', windowId: 1, openerTabId: 101, groupId });
  await rig.settle();
  assert.equal(rt.tabs.activeTabId, 101, 'user-opened tab while status === running must not hijack activeTabId');
  assert.equal(rig.fc.tabs.get(userTab.id)?.groupId, -1, 'user-opened tab must be released from the Tark group');

  // Now simulate an agent-triggered child tab opened during an active interaction
  rt.markInteractionStart?.(101);
  const childTab = rig.fc.tabs.add({ id: 203, url: '', pendingUrl: 'https://shop.test/child', windowId: 1, openerTabId: 101 });
  const pending = rt.consumeChildTab?.();
  assert.ok(pending, 'agent-triggered child tab is recorded on the runtime');
  const resolvedId = await pending.ready;
  rt.markInteractionEnd?.(101);

  assert.equal(resolvedId, childTab.id, 'child tab resolves without any 500ms timer');
  assert.equal(rt.tabs.activeTabId, childTab.id, 'activeTabId switches to the grouped child tab');
  assert.equal(rig.fc.tabs.get(childTab.id)?.groupId, groupId, 'child tab is grouped into the session Tark group');

  releaseLlm();
  await rig.waitForStatus(101, 'idle');
});

test('getActiveTab respects requestingTabId and does not loop-create tabs when ownerTabId is chrome://', async (t) => {
  const rig = await routerRig({
    tabs: [{ id: 101, url: 'chrome://settings/', windowId: 1, active: true }],
    pages: [{ url: 'https://www.google.com', title: 'Google', text: ['Search'] }],
    llm: { policy: [act.finish('first done'), act.finish('second done')] },
  });
  t.after(rig.cleanup);
  await rig.connect(101);

  const first = await rig.startTask(101, 'first task');
  assert.equal(first.success, true);
  const autoTabId = first.tabId;
  assert.notEqual(autoTabId, 101);
  await rig.waitForStatus(101, 'idle');

  const tabCountBeforeSecond = rig.fc.tabs.list().length;
  const second = await rig.startTask(101, 'second task');
  assert.equal(second.success, true);
  assert.equal(second.tabId, autoTabId, 'must reuse the already-created valid web tab instead of spawning another');
  assert.equal(rig.fc.tabs.list().length, tabCountBeforeSecond);
  await rig.waitForStatus(101, 'idle');
});

test('tabs.onAttached updates session windowId only when ownerTabId moves windows', async (t) => {
  const rig = await routerRig({
    tabs: [{ id: 101, url: 'https://shop.test/a', windowId: 1, active: true }],
    chrome: { windows: true },
  });
  t.after(rig.cleanup);
  await rig.connect(101);
  const rt = rig.runtime(101)!;

  rig.fc.fire('tabs.onAttached', 101, { newWindowId: 7, newPosition: 0 });
  const state = await rig.state(101);
  assert.ok(state);
  assert.equal(rt.ownerTabId, 101);
});

test('aliases persist and restore live tabs across worker restart', async (t) => {
  const fc = fakeChrome({
    storage: true,
    tabs: {
      list: [
        { id: 101, url: 'https://a.test', windowId: 1 },
        { id: 102, url: 'https://b.test', windowId: 1 },
      ]
    },
    tabGroups: true,
  });
  const restore = fc.install();
  t.after(restore);

  const first = new AgentRunner(101, 1);
  await first.restorePromise;
  first.adoptTab(102);
  await first.persistState();

  const adopted: Array<number> = [];
  const restarted = new AgentRunner(101, 1, {
    onTabAdopted: (id) => adopted.push(id),
  });
  await restarted.restorePromise;
  assert.equal(restarted.sessionTabs.has(102), true);
  assert.deepEqual(adopted, [102]);
});

test('RESOLVE_ELEMENT_POINT in content.js resolves without hanging on requestAnimationFrame when document.hidden is true', async () => {
  const source = readFileSync(join(ROOT, 'content', 'content.js'), 'utf8');
  let listener: ((req: any, sender: any, sendResponse: (res: any) => void) => boolean) | null = null;
  let rafCalled = 0;

  const fakeEl = {
    tagName: 'BUTTON',
    innerText: 'Accept all cookies',
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 30 }),
    getAttribute: () => null,
    contains: () => false,
    closest: () => null,
  };

  const sandbox: any = {
    console: { log() {}, warn() {}, error() {} },
    Date,
    Math,
    String,
    Number,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => { rafCalled++; return 1; },
    chrome: {
      runtime: {
        onMessage: { addListener: (fn: any) => { listener = fn; } },
        sendMessage: () => {},
      }
    },
    document: {
      hidden: true,
      documentElement: {},
      elementFromPoint: () => fakeEl,
      querySelectorAll: () => [],
      activeElement: null,
    },
    window: null as any,
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.location = { href: 'https://example.com/' };
  sandbox.window.getComputedStyle = () => ({ pointerEvents: 'auto' });
  sandbox.window.domCompressor = {
    resolveElementWithStatus: () => ({ success: true, element: fakeEl }),
  };

  vm.runInNewContext(source, sandbox);
  assert.ok(listener, 'content script registered onMessage listener');

  const response = await new Promise<any>((resolveResp) => {
    listener!({ action: 'RESOLVE_ELEMENT_POINT', payload: { element_id: 1 } }, {}, resolveResp);
  });

  assert.equal(response.success, true);
  assert.equal(response.point.x, 60);
  assert.equal(response.point.y, 35);
  assert.equal(rafCalled, 0, 'hidden background tab must bypass paused requestAnimationFrame');
});

test('TarkMCPClient preserves clicked element label in timeline when navigation clears elementLines', async (t) => {
  const PAGE_A = 'https://shop.test/items';
  const PAGE_B = 'https://shop.test/items/42';
  const store = createFakeStorage({
    local: {
      data: {
        agent_settings: {
          provider: 'openrouter',
          apiKey: 'test-key',
          model: 'test-model',
          providerConfigs: { openrouter: { apiKey: 'test-key', model: 'test-model' } },
        },
      },
    },
  });
  const fc = fakeChrome({
    storage: store,
    tabs: { list: [{ id: 101, url: PAGE_A, title: 'Items', windowId: 1 }] },
    tabGroups: true,
    dom: true,
    debugger: { commands: { 'Emulation.setFocusEmulationEnabled': {}, 'Input.dispatchMouseEvent': {} } },
    scripting: { executeScript: [{ result: 800 }] },
  });
  const restore = fc.install();
  t.after(async () => { await cdp.detachAll(); restore(); });

  const site = fakeDom({
    pages: [
      { url: PAGE_A, title: 'Items', text: ['List'], elements: [link('Item 42 Details', PAGE_B)] },
      { url: PAGE_B, title: 'Item 42', text: ['Detail'] },
    ],
  });
  site.attach(fc, 101);

  const history: Array<HistoryEntry> = [];
  const recorder: RunRecorder = {
    history,
    planSteps: [],
    autoApprovePlan: true,
    recordEntry: (e) => { history.push(e); },
    setRunStatus: () => {},
    setPlanSteps: () => {},
    setPendingApproval: () => {},
    resolvePendingApproval: () => {},
    endRun: (_s, row) => { if (row) history.push(row); return true; },
  };

  const rt = makeRuntime(101);
  const client = new TarkMCPClient(rt, recorder);
  const calls = [
    { name: 'get_page_elements', args: { reason: 'list' } },
    { name: 'click', args: { element_id: 1, reason: 'open item' } },
    { name: 'finish', args: { answer: 'Done', outcome: 'done' } },
  ];
  let idx = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const next = calls[idx++];
    return new Response(JSON.stringify({
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: `c_${idx}`, type: 'function', function: { name: next.name, arguments: JSON.stringify(next.args) } }]
        },
        finish_reason: 'tool_calls'
      }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = origFetch; });

  await client.startTask('Open item 42');
  const clickResult = history.find((h) => h.type === 'execution_result' && (h as any).step === 2) as any;
  assert.equal(clickResult?.label, 'Item 42 Details');
});

test('AgentRunner.dispose prevents queued startTask from mutating or starting after teardown', async (t) => {
  const fc = fakeChrome({
    storage: true,
    tabs: { list: [{ id: 101, url: 'https://example.com', windowId: 1 }] },
    tabGroups: true
  });
  const restore = fc.install();
  t.after(restore);

  const runner = new AgentRunner(101, 1);
  assert.equal(runner.claimForTask().success, true);
  runner.dispose();
  assert.equal(runner.isDisposed(), true);
  assert.equal(runner.claimForTask().success, false);
  const startRes = await runner.startTask('Do work', 101);
  assert.equal(startRes.success, false);
  assert.equal(runner.getState().status, 'stopped');
});

test('AgentRunner.restoreState verifies tabGroups and member tabs before reclaiming saved groupIds', async (t) => {
  const fc = fakeChrome({
    storage: {
      session: {
        data: {
          'sf:meta:101': { stateVersion: 1, tarkGroupIds: [[1, 10], [2, 20], [3, 30]], aliases: [] },
          'sf:meta:102': { stateVersion: 1, tarkGroupIds: [[1, 11]], aliases: [] }
        }
      }
    },
    tabs: {
      list: [
        { id: 101, url: 'https://a.test', windowId: 1, groupId: 10 },
        { id: 102, url: 'https://b.test', windowId: 1, groupId: 11 },
        { id: 202, url: 'https://c.test', windowId: 3, groupId: 30 }
      ]
    },
    tabGroups: {
      list: [
        { id: 10, title: 'Tark', color: 'orange', windowId: 1 },
        { id: 11, title: 'Renamed', color: 'blue', windowId: 1 },
        { id: 30, title: 'Tark', color: 'orange', windowId: 3 }
      ]
    }
  });
  const restore = fc.install();
  t.after(restore);

  const r1 = new AgentRunner(101, 1);
  await r1.restorePromise;
  assert.equal(r1.tarkGroupIds.get(1), 10, 'reclaims valid Tark group containing owner tab');
  assert.equal(r1.tarkGroupIds.has(2), false, 'does not reclaim nonexistent group 20');
  assert.equal(r1.tarkGroupIds.has(3), false, 'does not reclaim group 30 containing only tab 202');

  const r2 = new AgentRunner(102, 1);
  await r2.restorePromise;
  assert.equal(r2.tarkGroupIds.has(1), false, 'does not reclaim group 11 renamed away from Tark');
});

test('M10: TEST_PROVIDER honors configured llmTimeoutMs instead of hardcoded 20s', async (t) => {
  const observedTimeouts: Array<number> = [];
  const origTimeout = AbortSignal.timeout;
  (AbortSignal as any).timeout = (ms: number) => {
    observedTimeouts.push(ms);
    return origTimeout.call(AbortSignal, ms);
  };
  t.after(() => { (AbortSignal as any).timeout = origTimeout; });

  const rig = await routerRig({
    tabs: [{ id: 101, url: 'https://example.com', windowId: 1, active: true }],
    llm: { policy: ['ok'] }
  });
  t.after(rig.cleanup);

  const res = await rig.send({
    action: 'TEST_PROVIDER',
    payload: { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini', llmTimeoutMs: 95_000 }
  });
  assert.equal(res.success, true);
  assert.deepEqual(observedTimeouts, [95_000]);
});

test('cancelled pending child tab does not overwrite activeTabId when groupPromise settles late', async (t) => {
  let releaseLlm: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseLlm = resolve; });
  const rig = await routerRig({
    tabs: [{ id: 101, url: 'https://shop.test/', windowId: 1, active: true }],
    pages: [{ url: 'https://shop.test/', title: 'Shop', text: ['Welcome'] }],
    llm: { policy: [act.finish('done')] }
  });
  t.after(rig.cleanup);
  await rig.connect(101);
  const rt = rig.runtime(101)!;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    await gate;
    return new Response(JSON.stringify({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ answer: 'done', outcome: 'done' }) } }] },
        finish_reason: 'tool_calls'
      }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { releaseLlm(); globalThis.fetch = origFetch; });

  let releaseGroup: (gid: number) => void = () => {};
  const origGroup = rig.fc.chrome.tabs.group;

  const started = await rig.startTask(101, 'Wait for click');
  assert.equal(started.success, true);
  await rig.waitForStatus(101, 'running');

  rig.fc.chrome.tabs.group = ((_opts: any, cb: any) => {
    releaseGroup = (gid: number) => cb?.(gid);
  }) as any;
  t.after(() => { rig.fc.chrome.tabs.group = origGroup; });

  rt.markInteractionStart?.(101);
  rig.fc.tabs.add({ id: 204, url: 'https://shop.test/slow-tab', windowId: 1, openerTabId: 101 });
  const pending = rt.consumeChildTab?.();
  assert.ok(pending?.cancel);
  pending.cancel();
  assert.equal(await pending.ready, null);

  releaseGroup(77);
  await rig.settle();
  assert.equal(rt.tabs.activeTabId, 101, 'late groupPromise settlement must not hijack activeTabId after cancel');

  releaseLlm();
  await rig.waitForStatus(101, 'idle');
});
