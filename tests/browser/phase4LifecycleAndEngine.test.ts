import test from 'node:test';
import assert from 'node:assert/strict';

import { CDPManager } from '../../src/background/browser/cdp.ts';
import { takeSnapshot, SnapshotError } from '../../src/background/browser/snapshot.ts';
import { InputDispatcher } from '../../src/background/browser/input.ts';
import { isScriptableFrameUrl } from '../../src/background/browser/frames.ts';
import {
  TarkMCPClient,
  NOT_RUN_TEXT,
  TEXT_ANSWER_TEXT,
  parseToolArguments,
  mergeConsecutiveUserMessages
} from '../../src/background/mcp/client.ts';
import { doClick, doType } from '../../src/content/actions.ts';
import { bodyIsDistinctScrollBox, largestScrollBox, scrollBoxAround } from '../../src/content/scrollMeasure.ts';
import { answerFrameMessage } from '../../src/content/frameAgent.ts';
import { Logger } from '../../src/shared/logger.ts';
import { Storage } from '../../src/shared/storage.ts';
import type { JsonObject } from '../../src/shared/json.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';

test('CDPManager handles JS dialogs safely, binds fresh debugger events via WeakSet, and recovers stale cache without overriding userDetached', async (t) => {
  const prevChrome = (globalThis as any).chrome;
  t.after(() => { (globalThis as any).chrome = prevChrome; });

  (globalThis as any).chrome = {
    debugger: {
      onDetach: { addListener: () => {} },
    },
  };
  const manager = new CDPManager({ attachTimeoutMs: 500, commandTimeoutMs: 500, clockSleep: async () => {} });

  let onDetachCb: ((source: any, reason: string) => void) | null = null;
  let onEventCb: ((source: any, method: string, params?: any) => void) | null = null;
  const dialogCommands: Array<{ tabId: number; method: string; params: any }> = [];
  let attached = false;
  let attachCount = 0;

  (globalThis as any).chrome = {
    tabs: { get: (id: number, cb: (tab: any) => void) => cb({ id, url: 'https://example.test/' }) },
    scripting: { executeScript: async () => [{ result: 800 }] },
    debugger: {
      onDetach: { addListener: (cb: any) => { onDetachCb = cb; } },
      onEvent: { addListener: (cb: any) => { onEventCb = cb; } },
      attach: async () => { attachCount++; attached = true; },
      detach: async () => { attached = false; },
      sendCommand: async (target: any, method: string, params: any) => {
        if (method === 'Page.handleJavaScriptDialog') {
          dialogCommands.push({ tabId: target.tabId, method, params });
          throw new Error('sync or async failure handled');
        }
        if (method === 'Input.dispatchMouseEvent' && !attached) {
          throw new Error('Debugger is not attached to the tab with id: 10.');
        }
        return {};
      },
    },
  };

  await manager.attach(10);
  assert.ok(onEventCb, 'onEvent must bind even after an earlier stub without onEvent');
  assert.equal(attachCount, 1);

  (onEventCb as any)({ tabId: 10 }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Saved!' });
  (onEventCb as any)({ tabId: 10 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete all?' });
  (onEventCb as any)({ tabId: 10 }, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?' });
  (onEventCb as any)({ tabId: 10 }, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });

  assert.deepEqual(dialogCommands.map((c) => c.params.accept), [true, false, false, true]);
  const drained = manager.consumeDialogs(10);
  assert.equal(drained.length, 4);
  assert.equal(manager.consumeDialogs(10).length, 0);

  attached = false;
  await manager.sendCommand(10, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  assert.equal(attachCount, 2, 'stale attachedTabs entry must be cleared and re-attached once');

  (onDetachCb as any)({ tabId: 10 }, 'canceled_by_user');
  attached = false;
  await assert.rejects(
    () => manager.sendCommand(10, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }),
    /not attached/
  );
  assert.equal(attachCount, 2, 'must never auto-reattach after user detached debugger');
});

test('takeSnapshot logs warn (not error) and throws actionable SnapshotError on browser error pages', async (t) => {
  const errors: Array<string> = [];
  const warns: Array<string> = [];
  const origErr = Logger.error;
  const origWarn = Logger.warn;
  Logger.error = (_mod: string, msg: string) => { errors.push(msg); };
  Logger.warn = (_mod: string, msg: string) => { warns.push(msg); };

  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: 'https://missing.example/cert', title: 'Error', windowId: 1 }] },
    scripting: {
      executeScript: () => { throw new Error('Frame with ID 0 is showing error page'); },
    },
    dom: { 101: {} },
  });
  const restore = fc.install();
  t.after(() => {
    Logger.error = origErr;
    Logger.warn = origWarn;
    restore();
  });

  await assert.rejects(
    () => takeSnapshot(101, { showBadges: false, maxElements: 50 }, { isTabInScope: async () => true, sleep: async () => {} }),
    (err: any) => err instanceof SnapshotError && /error page/i.test(err.message)
  );
  assert.equal(errors.length, 0, 'error pages must not emit Logger.error');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /INJECT_SKIPPED/);
});

test('InputDispatcher synthetic fallback & actions.ts refuse masked fields and sendToTab clears timers on sync throw', async (t) => {
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: 'https://bank.test/login', windowId: 1 }] },
    debugger: {
      attach: () => { throw new Error('Debugger attach failed'); },
    },
    dom: {
      101: {
        ELEMENT_SECURITY: () => ({ success: true, tag: 'input', type: 'password', fieldKind: 'password', isSubmitControl: false, formHasMaskedField: true, formTarget: {} }),
        EXECUTE_ACTION: () => { throw new Error('must never reach synthetic execute'); },
      },
    },
  });
  const restore = fc.install();
  t.after(() => { restore(); });

  const dispatcher = new InputDispatcher(new CDPManager(), { tabAnswerMs: 2500 });
  const clickRefused = await dispatcher.dispatchAction(101, { action: 'click', element_id: 3 });
  assert.equal(clickRefused.success, false);
  assert.equal(clickRefused.securityRefusal, true);
  assert.equal(clickRefused.via, 'synthetic');

  const typeRefused = await dispatcher.dispatchAction(101, { action: 'type', element_id: 3, text: 'secret' });
  assert.equal(typeRefused.success, false);
  assert.equal(typeRefused.securityRefusal, true);
  assert.equal(typeRefused.via, 'synthetic');

  const pwdEl: any = {
    tagName: 'INPUT',
    type: 'password',
    value: '',
    getAttribute: (k: string) => (k === 'type' ? 'password' : null),
    closest: () => null,
    dispatchEvent: () => { throw new Error('must never dispatch'); },
  };
  const ctx: any = {
    resolveElement: () => pwdEl,
    highlightElement: () => {},
    showClickEffect: () => {},
    animateCursor: () => {},
    describeElement: () => 'input',
    setFieldValue: () => ({ success: true }),
    doClick: () => ({ success: true }),
    doType: () => ({ success: true }),
  };
  assert.match(doClick(1, ctx).error || '', /security policy/);
  assert.match(doType(1, 'abc', false, ctx).error || '', /security policy/);

  let timerCleared = false;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  (globalThis as any).chrome = {
    tabs: {
      get: (_id: number, cb: (tab: any) => void) => cb({ id: 101, url: 'https://example.test/' }),
      sendMessage: () => { throw new Error('sync boom'); },
    },
    scripting: { executeScript: () => [{ result: 800 }] },
    debugger: undefined,
  };
  const handle = { unref: () => {} };
  (globalThis as any).setTimeout = () => handle;
  (globalThis as any).clearTimeout = (h: any) => { if (h === handle) timerCleared = true; };
  try {
    const res = await new InputDispatcher(new CDPManager(), { tabAnswerMs: 5000 }).fallbackToSynthetic(101, { action: 'type', element_id: 1, text: 'hi' }, 'no cdp');
    assert.equal(res.success, false);
    assert.equal(timerCleared, true, 'sync sendMessage throw must clear sendToTab timeout');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('scrollMeasure handles distinct SPA body, edge bubbling, inner win-ties, and per-mille scroll tool schema', () => {
  const client = new TarkMCPClient({} as any, {} as any);
  (client as any).coordinateSpace = 'per-mille';
  const offered = (client as any).offeredTools() as Array<any>;
  const scrollTool = offered.find((x) => x.name === 'scroll');
  assert.match(scrollTool.description, /0-1000 scale/);
  assert.match(scrollTool.inputSchema.properties.x.description, /0 \(left edge\) to 1000/);

  const mkEl = (tag: string, props: { scrollHeight: number; clientHeight: number; scrollTop?: number; overflowY?: string; areaWidth?: number; areaHeight?: number; parentElement?: any }): any => ({
    tagName: tag,
    scrollHeight: props.scrollHeight,
    clientHeight: props.clientHeight,
    scrollTop: props.scrollTop ?? 0,
    parentElement: props.parentElement ?? null,
    overflowY: props.overflowY ?? 'auto',
    getRootNode: () => ({}),
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: props.areaWidth ?? 1200,
      bottom: props.areaHeight ?? 800,
      width: props.areaWidth ?? 1200,
      height: props.areaHeight ?? 800,
    }),
  });

  const htmlEl = mkEl('HTML', { scrollHeight: 800, clientHeight: 800, overflowY: 'hidden' });
  const bodyEl = mkEl('BODY', { scrollHeight: 2400, clientHeight: 800, overflowY: 'auto' });
  const innerTie = mkEl('MAIN', { scrollHeight: 2400, clientHeight: 800, overflowY: 'auto', parentElement: bodyEl });
  const win: any = {
    innerWidth: 1200,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: (el: any) => ({ overflowY: el.overflowY }),
  };

  const docBodyOnly: any = { documentElement: htmlEl, body: bodyEl, scrollingElement: htmlEl, querySelectorAll: () => [] };
  assert.equal(bodyIsDistinctScrollBox(docBodyOnly, win), true);
  assert.equal(largestScrollBox(docBodyOnly, win), bodyEl, 'SPA body distinct scroller chosen when no inner box exists');

  const docWithTie: any = { documentElement: htmlEl, body: bodyEl, scrollingElement: htmlEl, querySelectorAll: () => [bodyEl, innerTie] };
  assert.equal(largestScrollBox(docWithTie, win), innerTie, 'equal-area inner container beats body in DOM tie-breaking');

  const outerWinHtml = mkEl('HTML', { scrollHeight: 2400, clientHeight: 800, overflowY: 'auto' });
  const innerAtBottom = mkEl('DIV', { scrollHeight: 500, clientHeight: 200, scrollTop: 300, overflowY: 'auto', parentElement: bodyEl });
  const leaf = mkEl('P', { scrollHeight: 20, clientHeight: 20, overflowY: 'visible', parentElement: innerAtBottom });
  const docBubble: any = { documentElement: outerWinHtml, body: bodyEl, scrollingElement: outerWinHtml, querySelectorAll: () => [] };
  assert.equal(scrollBoxAround(leaf, docBubble, { ...win, getComputedStyle: (el: any) => ({ overflowY: el === bodyEl ? 'visible' : el.overflowY }) }, 'down'), null, 'at-bottom inner box bubbles down scroll to scrollable window');
  assert.equal(scrollBoxAround(leaf, docBubble, { ...win, getComputedStyle: (el: any) => ({ overflowY: el === bodyEl ? 'visible' : el.overflowY }) }, 'up'), innerAtBottom, 'up scroll uses inner box since it is not atTop');

  const staticHtml = mkEl('HTML', { scrollHeight: 800, clientHeight: 800, overflowY: 'hidden' });
  const staticBody = mkEl('BODY', { scrollHeight: 800, clientHeight: 800, overflowY: 'hidden' });
  const lockedInner = mkEl('DIV', { scrollHeight: 500, clientHeight: 200, scrollTop: 300, overflowY: 'auto', parentElement: staticBody });
  const lockedLeaf = mkEl('P', { scrollHeight: 20, clientHeight: 20, overflowY: 'visible', parentElement: lockedInner });
  const docLocked: any = { documentElement: staticHtml, body: staticBody, scrollingElement: staticHtml, querySelectorAll: () => [] };
  assert.equal(scrollBoxAround(lockedLeaf, docLocked, win, 'down'), lockedInner, 'when outer cannot scroll, keep inner box so message names it');
});

test('frames: about:srcdoc and about:blank subframes are scriptable and normalize origin "null" to href', async () => {
  assert.equal(isScriptableFrameUrl('about:srcdoc'), true);
  assert.equal(isScriptableFrameUrl('about:blank'), true);
  assert.equal(isScriptableFrameUrl('about:srcdoc#part'), true);
  assert.equal(isScriptableFrameUrl('about:settings'), false);
  assert.equal(isScriptableFrameUrl('chrome://settings'), false);
  assert.equal(isScriptableFrameUrl('file:///etc/passwd'), false);

  const res = await answerFrameMessage(
    { action: 'FRAME_TEXT' },
    {
      body: { innerText: 'Frame body hello', querySelectorAll: () => [] },
      documentElement: null,
      querySelectorAll: () => [],
    } as any,
    {
      innerWidth: 400,
      innerHeight: 300,
      location: { origin: 'null', href: 'about:srcdoc', host: '', protocol: 'about:' },
    } as any
  );
  assert.ok(res && 'origin' in res);
  assert.equal(res.success, true);
  assert.equal(res.origin, 'about:srcdoc');
});

test('MCPClient hardens JSON tool args, short-circuits batches after errors or navigation while preserving pause, and merges adjacent user messages immutably', async (t) => {
  assert.deepEqual(parseToolArguments(''), { ok: true, args: {} });
  assert.equal(parseToolArguments('{"x": ').ok, false);
  assert.equal(parseToolArguments('[1,2]').ok, false);
  assert.deepEqual(parseToolArguments({ a: 1 }), { ok: true, args: { a: 1 } });

  const originalOpening = { role: 'user' as const, content: 'TASK: hi' };
  const originalPicture = { role: 'user' as const, content: [{ type: 'image_url' as const, image_url: { url: 'data:image/png;base64,abc' } }] };
  const merged = mergeConsecutiveUserMessages([
    { role: 'system', content: 'sys' },
    originalOpening,
    originalPicture,
  ]);
  assert.equal(merged.length, 2);
  assert.ok(Array.isArray(merged[1].content));
  assert.equal(typeof originalOpening.content, 'string', 'mergeConsecutiveUserMessages must not mutate input messages');

  const origGetSettings = Storage.getSettings;
  const origFetch = globalThis.fetch;
  Storage.getSettings = async () => ({
    provider: 'ollama',
    model: 'test-model',
    baseUrl: 'http://127.0.0.1:11434',
    maxSteps: 10,
    research: { enabled: false },
  } as any);

  const sentBodies: Array<any> = [];
  let round = 0;
  let currentUrl = 'https://app.test/start';
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: currentUrl, title: 'Start', windowId: 1 }] },
    scripting: { executeScript: () => [{ result: { width: 1000, height: 800, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 } }] },
    dom: {
      101: {
        GET_DOM_SNAPSHOT: () => ({ success: true, docId: 'd1', data: { url: currentUrl, title: 'Start', pageText: 'Start body', elementsText: '[1] button "Next"', elementInfo: { 1: { tag: 'button' } }, refs: [1] } }),
        GET_PAGE_SIG: () => ({ success: true, data: { url: currentUrl, title: 'Start', interactiveHash: 'i', textHash: 't', layoutHash: 'l', scrollY: 0, priceHits: 0, visibleWords: [] } }),
        HIDE_AGENT_UI: () => ({ success: true }),
        CHECK_AGENT_UI: () => ({ success: true }),
        SHOW_AGENT_UI: () => ({ success: true }),
      },
    },
  });
  const restore = fc.install();

  (globalThis as any).fetch = async (_url: any, init: any) => {
    if (!String(_url).endsWith('/api/chat')) {
      return new Response(JSON.stringify({ capabilities: ['completion', 'tools'], models: [{ name: 'test-model' }] }), { status: 200 });
    }
    const body = JSON.parse(init.body);
    sentBodies.push(body);
    round++;
    if (round === 1) {
      return new Response(JSON.stringify({
        message: {
          tool_calls: [
            { id: 'c1', function: { name: 'click', arguments: '{"element_id": ' } },
            { id: 'c2', function: { name: 'wait', arguments: '{"amount": 1, "reason": "after bad json"}' } },
          ],
        },
      }), { status: 200 });
    }
    if (round === 2) {
      currentUrl = 'https://app.test/next';
      return new Response(JSON.stringify({
        message: {
          tool_calls: [
            { id: 'c3', function: { name: 'navigate', arguments: { url: currentUrl, reason: 'go' } } },
            { id: 'c4', function: { name: 'read_page', arguments: { reason: 'should skip after nav' } } },
          ],
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      message: {
        tool_calls: [
          { id: 'c5', function: { name: 'finish', arguments: { outcome: 'done', answer: 'ok' } } },
        ],
      },
    }), { status: 200 });
  };

  t.after(() => {
    Storage.getSettings = origGetSettings;
    globalThis.fetch = origFetch;
    restore();
  });

  const recorder: any = {
    history: [],
    planSteps: [],
    autoApprovePlan: true,
    recordEntry: () => {},
    setRunStatus: () => {},
    setPlanSteps: () => {},
    setPendingApproval: () => {},
    resolvePendingApproval: () => {},
    endRun: () => true,
  };
  const runtime: any = {
    threadId: '101',
    ownerTabId: 101,
    bootId: 'b1',
    control: { pauseRequested: false, stopRequested: false, stepSignal: () => new AbortController().signal, abortStep: () => {}, isUserAbort: () => false, snapshot: () => ({ pauseRequested: false, stopRequested: false }) },
    tabs: { activeTabId: 101, ownerTabId: 101 },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: Storage.getSettings,
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    browser: {
      tabInfo: async () => ({ url: currentUrl, title: 'Test', windowId: 1, groupId: 1, status: 'complete' }),
      waitForTabComplete: async () => {},
      waitDomQuiet: async () => {},
      isTabInScope: async () => true,
    },
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} },
  };
  const clientRef = new TarkMCPClient(runtime, recorder);
  (clientRef as any).server.run = async (_tabId: number, action: any) => {
    if (action.action === 'navigate') {
      return { ok: true, result: { text: '' }, exec: { success: true, effect: 'url_changed', urlAfter: currentUrl } };
    }
    return { ok: false, result: { text: 'Error: nope', isError: true } };
  };
  await clientRef.startTask('Check resilience');

  const round2Msgs = sentBodies[1].messages as Array<any>;
  const c1 = round2Msgs.find((m) => m.tool_call_id === 'c1');
  const c2 = round2Msgs.find((m) => m.tool_call_id === 'c2');
  assert.match(String(c1?.content), /invalid JSON arguments/);
  assert.match(String(c2?.content), /^Skipped:/);

  const round3Msgs = sentBodies[2].messages as Array<any>;
  const c4 = round3Msgs.find((m) => m.tool_call_id === 'c4');
  assert.match(String(c4?.content), /^Skipped:/);
  for (const body of sentBodies) {
    const msgs = body.messages as Array<any>;
    assert.equal(msgs.some((m, i) => i > 0 && m.role === 'user' && msgs[i - 1].role === 'user'), false);
  }
  assert.ok(NOT_RUN_TEXT.length > 0);
});

test('MCPClient nudges 0-step plain-text replies on follow-up turns once and finishes cleanly without looping', async (t) => {
  const prevFetch = globalThis.fetch;
  const prevGetSettings = Storage.getSettings;
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: 'https://app.test/next', title: 'Next', windowId: 1 }] },
    scripting: { executeScript: () => [{ result: { width: 1000, height: 800, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 } }] },
    dom: {
      101: {
        GET_DOM_SNAPSHOT: () => ({ success: true, docId: 'd1', data: { url: 'https://app.test/next', title: 'Next', pageText: '', elementsText: '', elementInfo: {}, refs: [] } }),
        GET_PAGE_SIG: () => ({ success: true, data: { url: 'https://app.test/next', title: 'Next', interactiveHash: 'i', textHash: 't', layoutHash: 'l', scrollY: 0, priceHits: 0, visibleWords: [] } }),
        HIDE_AGENT_UI: () => ({ success: true }),
        CHECK_AGENT_UI: () => ({ success: true }),
        SHOW_AGENT_UI: () => ({ success: true })
      }
    }
  });
  const restore = fc.install();
  t.after(() => {
    globalThis.fetch = prevFetch;
    Storage.getSettings = prevGetSettings;
    restore();
  });
  Storage.getSettings = async () => ({
    provider: 'ollama',
    model: 'test-model',
    baseUrl: 'http://127.0.0.1:11434',
    ollamaUrl: 'http://127.0.0.1:11434',
    effort: 'medium',
    maxSteps: 10,
    research: { enabled: false }
  } as any);

  const runScenario = async (replies: Array<JsonObject>) => {
    const sentBodies: Array<any> = [];
    let round = 0;
    (globalThis as any).fetch = async (url: any, init: any) => {
      if (!String(url).endsWith('/api/chat')) {
        return new Response(JSON.stringify({ capabilities: ['completion', 'tools'], models: [{ name: 'test-model' }] }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      sentBodies.push(body);
      const reply = replies[round++] ?? { message: { role: 'assistant', content: 'fallback' } };
      return new Response(JSON.stringify(reply), { status: 200 });
    };
    const recorded: Array<any> = [
      { type: 'user_goal', turn: 1, prompt: 'Count items', timestamp: '', isNewRun: true },
      { type: 'finish', answer: '10 items', outcome: 'done' }
    ];
    const recorder: any = {
      history: recorded,
      autoApprovePlan: true,
      planSteps: [],
      recordEntry: (e: any) => recorded.push(e),
      setRunStatus: () => {},
      setPlanSteps: () => {},
      setPendingApproval: () => {},
      resolvePendingApproval: () => {},
      clearPendingApproval: () => {},
      noteUsage: () => {},
      noteRunData: () => {},
      endRun: (_status: string, entry?: any) => {
        if (entry) recorded.push(entry);
        return true;
      }
    };
    const runtime: any = {
      threadId: '101',
      ownerTabId: 101,
      bootId: 'b1',
      control: { pauseRequested: false, stopRequested: false, stepSignal: () => new AbortController().signal, abortStep: () => {}, isUserAbort: () => false, snapshot: () => ({ pauseRequested: false, stopRequested: false }) },
      tabs: { activeTabId: 101, ownerTabId: 101 },
      windowId: 1,
      tarkGroupIds: new Map(),
      resumedAfterRestart: false,
      settings: Storage.getSettings,
      llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
      browser: {
        tabInfo: async () => ({ url: 'https://app.test/next', title: 'Next', windowId: 1, groupId: 1, status: 'complete' }),
        waitForTabComplete: async () => {},
        waitDomQuiet: async () => {},
        isTabInScope: async () => true
      },
      emit: { enterNode: () => {}, setPhase: () => {} },
      clock: { now: () => 0, sleep: async () => {} }
    };
    const client = new TarkMCPClient(runtime, recorder);
    (client as any).server.run = async () => ({ ok: true, result: { text: '' } });
    await client.startTask('Multiply that by 7');
    return { sentBodies, recorded };
  };

  const nudged = await runScenario([
    { message: { role: 'assistant', content: '70' } },
    { message: { role: 'assistant', content: '', tool_calls: [{ id: 'f1', function: { name: 'finish', arguments: { answer: '70', outcome: 'done' } } }] } }
  ]);
  assert.equal(nudged.sentBodies.length, 2, 'follow-up plain-text reply should be nudged once');
  const noteMsg = (nudged.sentBodies[1].messages as Array<any>).at(-1);
  assert.equal(noteMsg.role, 'user');
  assert.match(String(noteMsg.content), new RegExp(TEXT_ANSWER_TEXT.slice(0, 40).replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)));
  const finishesNudged = nudged.recorded.filter((r) => r.type === 'finish');
  assert.equal(finishesNudged.length, 2);
  assert.equal(finishesNudged.at(-1)?.outcome, 'done');
  assert.equal(finishesNudged.at(-1)?.answer, '70');

  const twice = await runScenario([
    { message: { role: 'assistant', content: '70' } },
    { message: { role: 'assistant', content: '70' } }
  ]);
  assert.equal(twice.sentBodies.length, 2, 'nudged once, stops on second plain-text reply without looping');
  const finishesTwice = twice.recorded.filter((r) => r.type === 'finish');
  assert.equal(finishesTwice.length, 2);
  assert.equal(finishesTwice.at(-1)?.answer, '70');
  assert.equal(finishesTwice.at(-1)?.outcome, undefined);
});
