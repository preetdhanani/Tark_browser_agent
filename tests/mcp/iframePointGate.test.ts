import test from 'node:test';
import assert from 'node:assert/strict';
import { TarkMCPServer, MASKED_CLICK_REFUSAL, CONFIRM_DECLINED_TEXT } from '../../src/background/mcp/server.ts';
import { cdp, CDPManager } from '../../src/background/browser/cdp.ts';
import { InputDispatcher, SecurityRefusalError } from '../../src/background/browser/input.ts';
import type { FramePort } from '../../src/background/browser/frames.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import type { RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';

const PAGE_URL = 'https://shop.test/checkout';

function jpegBase64(w: number, h: number): string {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    (h >> 8) & 0xff, h & 0xff,
    (w >> 8) & 0xff, w & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9
  ]).toString('base64');
}

function makeFramePort(handler: (action: string, payload: any) => any): FramePort {
  return {
    inAllFrames: async () => [{ frameId: 5, documentId: 'd5', result: { depth: 1, path: '0', agent: true, href: 'https://consent.example/banner' } }],
    injectAgent: async () => {},
    send: async (_tabId, _frame, msg: any) => handler(msg.action, msg.payload),
  };
}

function setupIframeServer(
  t: any,
  opts: {
    describeTop: any;
    verifyTop?: any;
    framePort?: FramePort;
    confirm?: (req: any) => Promise<boolean>;
  }
) {
  const cdpCommands: Array<any> = [];
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: PAGE_URL, title: 'Checkout', windowId: 1 }] },
    tabGroups: true,
    debugger: {
      commands: {
        'Emulation.setFocusEmulationEnabled': {},
        'Input.dispatchMouseEvent': (params: any) => { cdpCommands.push(params); return {}; },
        'Page.getLayoutMetrics': { layoutViewport: { pageScaleFactor: 1, clientWidth: 1280, clientHeight: 720 }, cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } },
        'Page.captureScreenshot': { data: 'QUJD' },
      },
    },
    scripting: { executeScript: [{ result: { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 } }] },
    dom: {
      101: {
        DESCRIBE_POINT: () => opts.describeTop,
        VERIFY_CLICK_POINT: () => opts.verifyTop ?? { success: true, what: 'iframe', ...opts.describeTop },
        SHOW_CLICK_ANIMATION: () => ({ success: true }),
        EFFECT_PROBE_BEGIN: () => ({ success: true }),
        EFFECT_PROBE_END: () => ({ success: true, effect: 'dom_changed' }),
        WAIT_DOM_QUIET: () => ({ success: true, quiet: true, elapsedMs: 10 }),
        GET_PAGE_SIG: () => ({ success: true, data: {} }),
        GET_DOM_SNAPSHOT: () => ({ success: true, data: { title: 'Checkout', elements: [], elementInfo: {} }, docId: 'doc-1' }),
      },
    },
  });
  const restore = fc.install();
  t.after(async () => {
    await cdp.detachAll();
    restore();
  });

  const server = new TarkMCPServer();
  if (opts.framePort) server.setFramePort(opts.framePort);
  server.setScreenshotDeps(() => ({
    isTabInScope: async () => true,
    sendCommand: async () => ({ data: jpegBase64(1280, 720) }),
    page: {
      probe: async () => ({ width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 }),
      signature: async () => ({ interactiveHash: 'ih', textHash: 'th', layoutHash: 'lh' }),
      tabUrl: async () => PAGE_URL,
      hideUi: async () => true,
      verifyUi: async () => true,
      showUi: async () => {},
    },
  }));
  const runtime: RunRuntime = {
    threadId: '101',
    ownerTabId: 101,
    bootId: 'boot-1',
    pendingConfirm: null,
    control: {
      pauseRequested: false,
      stopRequested: false,
      stepSignal: () => new AbortController().signal,
      abortStep: () => {},
      isUserAbort: () => false,
      snapshot: () => ({ pauseRequested: false, stopRequested: false }),
    },
    tabs: { activeTabId: 101, ownerTabId: 101 },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: async () => ({} as any),
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    browser: {
      tabInfo: async () => ({ url: PAGE_URL, title: 'Checkout', windowId: 1, groupId: -1, status: 'complete' }),
      waitForTabComplete: async () => true,
      waitDomQuiet: async () => {},
      isTabInScope: async () => true,
    } as any,
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} },
  } as RunRuntime;
  if (opts.confirm) runtime.requestActionConfirmation = opts.confirm;
  server.setRuntime(runtime);
  return { server, cdpCommands };
}

const IFRAME_ROUTE = { path: '0', offset: { left: 100, top: 200 }, point: { x: 50, y: 40 } };

test('C3: scriptable iframe with safe cookie-banner button allows coordinate click and maps snapped coordinates to viewport', async (t) => {
  const { server, cdpCommands } = setupIframeServer(t, {
    describeTop: { success: true, what: 'iframe (consent.example)', interactive: false, frame: IFRAME_ROUTE },
    framePort: makeFramePort((action) => {
      if (action === 'FRAME_DESCRIBE_POINT') {
        return { success: true, what: 'button "Accept all"', interactive: true, snapped: { x: 60, y: 45, distance: 11, what: 'button "Accept all"' } };
      }
      if (action === 'FRAME_VERIFY_CLICK_POINT') {
        return { success: true, what: 'button "Accept all"' };
      }
      return null;
    }),
  });
  await server.callTool('take_screenshot', {});
  const res = await server.callTool('click', { x: 150, y: 240, reason: 'accept cookies' });
  assert.equal(res.isError, undefined, res.text);
  const pressed = cdpCommands.filter((c) => c.type === 'mousePressed');
  assert.equal(pressed.length, 1);
  assert.equal(pressed[0].x, 160);
  assert.equal(pressed[0].y, 245);
});

test('C3: scriptable iframe hitting a masked card field refuses coordinate click before dispatch', async (t) => {
  const { server, cdpCommands } = setupIframeServer(t, {
    describeTop: { success: true, what: 'iframe (pay.example)', interactive: false, frame: IFRAME_ROUTE },
    framePort: makeFramePort((action) => {
      if (action === 'FRAME_DESCRIBE_POINT') {
        return { success: false, fieldKind: 'cc', what: 'input', error: MASKED_CLICK_REFUSAL };
      }
      return null;
    }),
  });
  await server.callTool('take_screenshot', {});
  const res = await server.callTool('click', { x: 150, y: 240 });
  assert.equal(res.isError, true);
  assert.equal(res.text, MASKED_CLICK_REFUSAL);
  assert.equal(cdpCommands.length, 0);
});

test('C3: scriptable iframe hitting a checkout submit button triggers user confirmation', async (t) => {
  const requests: Array<any> = [];
  const { server, cdpCommands } = setupIframeServer(t, {
    describeTop: { success: true, what: 'iframe (pay.example)', interactive: false, frame: IFRAME_ROUTE },
    confirm: async (req) => { requests.push(req); return false; },
    framePort: makeFramePort((action) => {
      if (action === 'FRAME_DESCRIBE_POINT') {
        return { success: true, what: 'button "Pay now"', interactive: true, isSubmitControl: true, formHasMaskedField: true };
      }
      return null;
    }),
  });
  await server.callTool('take_screenshot', {});
  const res = await server.callTool('click', { x: 150, y: 240 });
  assert.equal(res.isError, true);
  assert.equal(res.text, `Error: ${CONFIRM_DECLINED_TEXT}`);
  assert.equal(requests.length, 1);
  assert.equal(cdpCommands.length, 0);
});

test('C3: uninspectable iframe refuses coordinate click and coordinate hover fail-closed', async (t) => {
  const { server, cdpCommands } = setupIframeServer(t, {
    describeTop: { success: true, what: 'iframe (dead.example)', interactive: false, frame: IFRAME_ROUTE },
    framePort: makeFramePort(() => null),
  });
  await server.callTool('take_screenshot', {});
  const clickRes = await server.callTool('click', { x: 150, y: 240 });
  assert.equal(clickRes.isError, true);
  assert.match(clickRes.text, /embedded frame/);
  const hoverRes = await server.callTool('hover', { x: 150, y: 240 });
  assert.equal(hoverRes.isError, true);
  assert.match(hoverRes.text, /embedded frame/);
  assert.equal(cdpCommands.length, 0);
});

test('C3: InputDispatcher clickCoordinates checks withinTarget before hopping and refuses masked iframe fields', async (t) => {
  const cdpCommands: Array<any> = [];
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: PAGE_URL, title: 'Checkout', windowId: 1 }] },
    scripting: true,
    debugger: {
      commands: {
        'Emulation.setFocusEmulationEnabled': {},
        'Input.dispatchMouseEvent': (params: any) => { cdpCommands.push(params); return {}; },
      },
    },
    dom: {
      101: {
        SHOW_CLICK_ANIMATION: () => ({ success: true }),
        VERIFY_CLICK_POINT: () => ({ success: true, what: 'iframe', withinTarget: true, frame: IFRAME_ROUTE }),
      },
    },
  });
  const restore = fc.install();
  const mgr = new CDPManager();
  t.after(async () => {
    await mgr.detachAll();
    restore();
  });

  const dispatcher = new InputDispatcher(mgr, {
    mac: false,
    frames: makeFramePort((action) => (action === 'FRAME_VERIFY_CLICK_POINT' ? { success: true, what: 'input', fieldKind: 'cc' } : null))
  });
  await assert.rejects(
    () => dispatcher.clickCoordinates(101, 150, 240, undefined, async () => {}),
    (err: Error) => err instanceof SecurityRefusalError && err.message === MASKED_CLICK_REFUSAL
  );
  assert.equal(cdpCommands.filter((c) => c.type === 'mousePressed').length, 0);

  const fcMismatch = fakeChrome({
    tabs: { list: [{ id: 101, url: PAGE_URL, title: 'Checkout', windowId: 1 }] },
    scripting: true,
    debugger: {
      commands: {
        'Emulation.setFocusEmulationEnabled': {},
        'Input.dispatchMouseEvent': (params: any) => { cdpCommands.push(params); return {}; },
      },
    },
    dom: {
      101: {
        SHOW_CLICK_ANIMATION: () => ({ success: true }),
        VERIFY_CLICK_POINT: () => ({ success: true, what: 'iframe', withinTarget: false, frame: IFRAME_ROUTE }),
      },
    },
  });
  const restore2 = fcMismatch.install();
  t.after(restore2);
  await assert.rejects(
    () => dispatcher.clickCoordinates(101, 150, 240, undefined, async () => {}, undefined, { elementId: 3 }),
    (err: Error) => err instanceof SecurityRefusalError && /no longer hits the element/.test(err.message)
  );
});
