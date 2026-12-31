import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import {
  clickAtCoordinates,
  describePoint,
  hoverAtCoordinates,
  pictureToViewport,
  readLiveState,
  shotKeyOf
} from '../../src/background/mcp/handlers/coordinates.ts';
import type { ViewportMapping } from '../../src/background/mcp/handlers/coordinates.ts';
import { CONFIRM_DECLINED_TEXT } from '../../src/background/mcp/handlers/refusals.ts';
import type { ToolHandlerContext } from '../../src/background/mcp/handlers/types.ts';
import { FRAME_ANSWER_MS, TOP_FRAME } from '../../src/background/browser/frames.ts';
import type { FramePort } from '../../src/background/browser/frames.ts';
import { TAB_ANSWER_TIMEOUT_MS } from '../../src/background/browser/input.ts';
import type { ActionPayload } from '../../src/background/browser/input.ts';
import type { CoordinateFrame, LivePageState } from '../../src/background/browser/screenshotFrame.ts';
import type { PageSignature, ScreenshotDeps, ViewportProbe } from '../../src/background/browser/screenshot.ts';
import type { CoordinateSpace } from '../../src/background/llm/coordinates.ts';
import type { ExecResult, RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import { MASKED_CLICK_REFUSAL } from '../../src/shared/safetyPatterns.ts';
import { isJsonObject } from '../../src/shared/json.ts';
import type { JsonObject } from '../../src/shared/json.ts';
import { DEFAULT_SETTINGS } from '../../src/shared/storage.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import type { FakeChrome, FakeChromeOptions } from '../helpers/fakeChrome.ts';

const PAGE_URL = 'https://shop.test/items';
const FRAME_FAILURE = 'Refused by security policy: the target point sits inside an embedded frame that could not be inspected, so the action was not sent.';

function unused(): never {
  throw new Error('unexpected call');
}

function makeCoordinateFrame(overrides: Partial<CoordinateFrame> = {}): CoordinateFrame {
  return {
    url: PAGE_URL,
    viewportWidth: 1000,
    viewportHeight: 500,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    sig: { interactiveHash: 'ih', textHash: 'th', layoutHash: 'lh' },
    imageWidth: 1000,
    imageHeight: 500,
    ...overrides
  };
}

function makeContext(options: {
  coordinateSpace?: CoordinateSpace;
  frames?: Map<number, CoordinateFrame>;
  framePort?: FramePort;
  run?: ToolHandlerContext['run'];
  afterInteractiveAction?: ToolHandlerContext['afterInteractiveAction'];
  requestConfirmation?: ToolHandlerContext['requestConfirmation'];
  originApproved?: ToolHandlerContext['originApproved'];
  screenshotDepsFor?: ToolHandlerContext['screenshotDepsFor'];
  visionUnavailable?: boolean;
} = {}): ToolHandlerContext {
  return {
    assertTabAccessible: unused,
    run: options.run ?? unused,
    afterInteractiveAction: options.afterInteractiveAction ?? unused,
    gateElementAction: unused,
    takeScreenshot: unused,
    clickAtCoordinates: unused,
    hoverAtCoordinates: unused,
    arrivedPageText: unused,
    attachFreshScreenshot: unused,
    dialogNote: unused,
    backgroundTabNote: unused,
    dropTabState: unused,
    clearPageCache: unused,
    tabInScope: unused,
    elementLines: new Map(),
    docIds: new Map(),
    lastTyped: new Set(),
    lastTextHash: new Map(),
    focusSecurity: unused,
    requestConfirmation: options.requestConfirmation ?? unused,
    originApproved: options.originApproved ?? unused,
    research: unused,
    frames: options.frames ?? new Map(),
    lastShotKey: new Map(),
    lastObservedTextHash: new Map(),
    visionUnavailable: options.visionUnavailable ?? false,
    coordinateSpace: options.coordinateSpace ?? 'pixels',
    framePort: options.framePort ?? makeFramePort().port,
    screenshotDepsFor: options.screenshotDepsFor ?? unused,
    handlePendingChildTab: unused,
    observed: unused,
    pagePreview: unused,
    savedRecords: unused
  };
}

function makeRuntime(options: { tabInfo?: RunRuntime['browser']['tabInfo'] } = {}): RunRuntime {
  return {
    threadId: '101',
    ownerTabId: 101,
    bootId: 'boot-1',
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
    settings: async () => DEFAULT_SETTINGS,
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    browser: {
      tabInfo: options.tabInfo ?? (async () => ({ url: PAGE_URL, title: 'Page', windowId: 1, groupId: -1, status: 'complete' })),
      snapshot: async () => unused(),
      navigate: async () => {},
      reload: async () => {},
      goBack: async () => {},
      goForward: async () => {},
      waitForTabComplete: async () => {},
      waitDomQuiet: async () => {},
      cdp: { ensureAttached: async () => ({ mode: 'synthetic', reason: null }) },
      clearBadges: async () => {},
      isTabInScope: async () => true
    },
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} }
  };
}

function makeScreenshotDeps(options: {
  tabUrl?: string | null;
  probe?: Partial<ViewportProbe>;
  sig?: PageSignature | null;
} = {}): ScreenshotDeps {
  return {
    isTabInScope: async () => true,
    sendCommand: async () => ({ data: 'AAAA' }),
    page: {
      tabUrl: async () => (options.tabUrl === undefined ? PAGE_URL : options.tabUrl),
      probe: async () => ({
        width: options.probe?.width ?? 1000,
        height: options.probe?.height ?? 500,
        devicePixelRatio: options.probe?.devicePixelRatio ?? 1,
        scrollX: options.probe?.scrollX ?? 0,
        scrollY: options.probe?.scrollY ?? 0,
        scale: options.probe?.scale ?? 1
      }),
      signature: async () => (options.sig === undefined ? { interactiveHash: 'ih', textHash: 'th', layoutHash: 'lh' } : options.sig),
      hideUi: async () => true,
      showUi: async () => {}
    }
  };
}

interface FrameSend {
  frameId: number;
  documentId: string | undefined;
  point: { x: number; y: number };
  timeoutMs: number;
}

interface FramePortHarness {
  port: FramePort;
  sent: Array<FrameSend>;
}

type DescribeHandler = (message: unknown, sender: unknown) => JsonObject;

function makeFramePort(options: {
  frames?: Array<{ frameId: number; path: string; documentId?: string; agent?: boolean }>;
  onDescribe?: (frameId: number, point: { x: number; y: number }) => JsonObject | null;
} = {}): FramePortHarness {
  const frames = options.frames ?? [];
  const sent: Array<FrameSend> = [];
  const port: FramePort = {
    inAllFrames: async () => [
      { frameId: 0, documentId: 'top', result: { depth: 0, path: '', agent: false, href: PAGE_URL } },
      ...frames.map((frame) => ({
        frameId: frame.frameId,
        documentId: frame.documentId ?? `d${frame.frameId}`,
        result: {
          depth: frame.path.split('.').length,
          path: frame.path,
          agent: frame.agent !== false,
          href: 'https://frame.example/'
        }
      }))
    ],
    injectAgent: async () => {},
    send: async (_tabId, target, message, timeoutMs) => {
      if (message.action !== 'FRAME_DESCRIBE_POINT') return null;
      const payload = isJsonObject(message.payload) ? message.payload : {};
      const point = { x: Number(payload.x), y: Number(payload.y) };
      sent.push({ frameId: target.frameId, documentId: target.documentId, point, timeoutMs });
      return options.onDescribe ? options.onDescribe(target.frameId, point) : null;
    }
  };
  return { port, sent };
}

function installChrome(t: TestContext, options: FakeChromeOptions): FakeChrome {
  const fc = fakeChrome(options);
  const restore = fc.install();
  t.after(restore);
  return fc;
}

function installDescribeChrome(t: TestContext, describe: DescribeHandler): FakeChrome {
  return installChrome(t, {
    tabs: { list: [{ id: 101, url: PAGE_URL, title: 'Page', windowId: 1 }] },
    dom: { 101: { DESCRIBE_POINT: describe } }
  });
}

function mappingOf(ctx: ToolHandlerContext, tabId: number, args: JsonObject): ViewportMapping {
  const result = pictureToViewport(ctx, tabId, args);
  if ('error' in result) throw new Error(result.error);
  return result;
}

function errorOf(ctx: ToolHandlerContext, tabId: number, args: JsonObject): string {
  const result = pictureToViewport(ctx, tabId, args);
  if (!('error' in result)) throw new Error('expected a refusal');
  return result.error;
}

test('pictureToViewport refuses a tab with no stored frame', () => {
  assert.deepEqual(pictureToViewport(makeContext(), 101, { x: 10, y: 20 }), {
    error: 'Error: no screenshot has been taken for this tab yet. Take one before using x and y.'
  });
});

test('pictureToViewport scales pixels from the picture to the viewport without using devicePixelRatio', () => {
  const frames = new Map<number, CoordinateFrame>();
  frames.set(101, makeCoordinateFrame({ imageWidth: 1000, imageHeight: 500, viewportWidth: 500, viewportHeight: 250, devicePixelRatio: 1 }));
  const ctx = makeContext({ frames });
  const mapped = mappingOf(ctx, 101, { x: 400, y: 200 });
  assert.deepEqual(mapped.point, { x: 200, y: 100 });
  assert.equal(mapped.reading, 'pixels');
  const retina = makeContext({ frames: new Map([[101, makeCoordinateFrame({ imageWidth: 1000, imageHeight: 500, viewportWidth: 500, viewportHeight: 250, devicePixelRatio: 2 })]]) });
  assert.deepEqual(mappingOf(retina, 101, { x: 400, y: 200 }).point, { x: 200, y: 100 });
  const roundedFrames = new Map<number, CoordinateFrame>();
  roundedFrames.set(101, makeCoordinateFrame({ imageWidth: 1000, imageHeight: 500, viewportWidth: 333, viewportHeight: 167 }));
  assert.deepEqual(mappingOf(makeContext({ frames: roundedFrames }), 101, { x: 500, y: 250 }).point, { x: 167, y: 84 });
});

test('pictureToViewport scales per-mille coordinates and clamps the 0-1000 edges to the last picture pixel', () => {
  const frames = new Map<number, CoordinateFrame>();
  frames.set(101, makeCoordinateFrame());
  const ctx = makeContext({ frames, coordinateSpace: 'per-mille' });
  const middle = mappingOf(ctx, 101, { x: 500, y: 500 });
  assert.deepEqual(middle.point, { x: 500, y: 250 });
  assert.equal(middle.reading, 'per-mille');
  const bottomRight = mappingOf(ctx, 101, { x: 1000, y: 1000 });
  assert.deepEqual(bottomRight.point, { x: 999, y: 499 });
  assert.equal(bottomRight.reading, 'per-mille');
  const error = errorOf(ctx, 101, { x: 1001, y: 1000 });
  assert.match(error, /\(1001, 1000\) is outside the picture/);
  assert.match(error, /positions from 0 to 1000 of the picture \(1000x500\), not pixels/);
  const negative = errorOf(ctx, 101, { x: -1, y: 0 });
  assert.match(negative, /\(-1, 0\) is outside the picture/);
});

test('pictureToViewport maps fractional coordinates and clamps a fractional 1.0 edge to the last picture pixel', () => {
  const frames = new Map<number, CoordinateFrame>();
  frames.set(101, makeCoordinateFrame());
  const ctx = makeContext({ frames });
  const middle = mappingOf(ctx, 101, { x: 0.25, y: 0.5 });
  assert.deepEqual(middle.point, { x: 250, y: 250 });
  assert.equal(middle.reading, 'fraction');
  const edge = mappingOf(ctx, 101, { x: 1, y: 0.5 });
  assert.deepEqual(edge.point, { x: 999, y: 250 });
  assert.equal(edge.reading, 'fraction');
  const zero = mappingOf(ctx, 101, { x: 0, y: 0 });
  assert.deepEqual(zero.point, { x: 0, y: 0 });
  assert.equal(zero.reading, 'pixels');
});

test('pictureToViewport refuses out-of-frame pixel coordinates with the picture message', () => {
  const frames = new Map<number, CoordinateFrame>();
  frames.set(101, makeCoordinateFrame());
  const ctx = makeContext({ frames });
  const last = mappingOf(ctx, 101, { x: 999, y: 499 });
  assert.deepEqual(last.point, { x: 999, y: 499 });
  const pastWidth = errorOf(ctx, 101, { x: 1000, y: 250 });
  assert.match(pastWidth, /coordinate \(1000, 250\) is outside the picture \(1000x500\)/);
  assert.match(pastWidth, /Coordinates are pixels in the picture you were given/);
  const negative = errorOf(ctx, 101, { x: -1, y: 10 });
  assert.match(negative, /coordinate \(-1, 10\) is outside the picture/);
});

test('readLiveState uses the fallback URL when tab info is missing or throws and copies probe and signature data', async () => {
  const deps = makeScreenshotDeps({
    tabUrl: 'https://fallback.test/',
    probe: { width: 640, height: 480, devicePixelRatio: 2, scrollX: 5, scrollY: 7 },
    sig: { interactiveHash: 'i', textHash: 't' }
  });
  const missing = await readLiveState(101, makeRuntime({ tabInfo: async () => null }), deps);
  assert.deepEqual(missing, {
    url: 'https://fallback.test/',
    viewportWidth: 640,
    viewportHeight: 480,
    devicePixelRatio: 2,
    scrollX: 5,
    scrollY: 7,
    sig: { interactiveHash: 'i', textHash: 't' }
  });
  const throwing = await readLiveState(101, makeRuntime({ tabInfo: async () => { throw new Error('gone'); } }), deps);
  assert.equal(throwing.url, 'https://fallback.test/');
  const withInfo = await readLiveState(101, makeRuntime(), makeScreenshotDeps({ tabUrl: 'https://ignored.test/' }));
  assert.equal(withInfo.url, PAGE_URL);
});

test('shotKeyOf is null without a signature and otherwise locks url, hashes, layout, scroll, and viewport', () => {
  const state: LivePageState = {
    url: PAGE_URL,
    viewportWidth: 1280,
    viewportHeight: 720,
    devicePixelRatio: 1,
    scrollX: 10,
    scrollY: 20,
    sig: { interactiveHash: 'ih', textHash: 'th', layoutHash: 'lh' }
  };
  assert.equal(shotKeyOf(PAGE_URL, { ...state, sig: null }), null);
  assert.equal(shotKeyOf(PAGE_URL, { ...state, sig: undefined }), null);
  assert.equal(shotKeyOf(PAGE_URL, state), JSON.stringify([PAGE_URL, 'ih', 'th', 'lh', 10, 20, 1280, 720]));
  assert.equal(
    shotKeyOf(PAGE_URL, { ...state, sig: { interactiveHash: 'ih', textHash: 'th' } }),
    JSON.stringify([PAGE_URL, 'ih', 'th', '', 10, 20, 1280, 720])
  );
});

test('describePoint returns an empty description when chrome is unavailable', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Reflect.deleteProperty(globalThis, 'chrome');
  try {
    const result = await describePoint(makeFramePort().port, 101, { x: 1, y: 2 });
    assert.deepEqual(result, { what: '', interactive: false });
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'chrome', descriptor);
  }
});

test('describePoint sends DESCRIBE_POINT to the top frame and passes all described fields through', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'button "Pay now"',
    interactive: true,
    fieldKind: 'cc',
    isSubmitControl: true,
    formTarget: { formActionHost: 'pay.example', formMethod: 'get' },
    formHasMaskedField: true,
    snapped: { x: 170, y: 220, distance: 12, what: 'button "Pay now"' }
  }));
  const result = await describePoint(makeFramePort().port, 101, { x: 150, y: 200 });
  assert.deepEqual(result, {
    what: 'button "Pay now"',
    interactive: true,
    fieldKind: 'cc',
    isSubmitControl: true,
    formTarget: { formActionHost: 'pay.example', formMethod: 'get' },
    formHasMaskedField: true,
    snapped: { x: 170, y: 220, distance: 12, what: 'button "Pay now"' }
  });
  const calls = fc.callsTo('tabs.sendMessage');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    101,
    { action: 'DESCRIBE_POINT', payload: { x: 150, y: 200, snap: true } },
    TOP_FRAME
  ]);
  fc.assertClean();
});

test('describePoint returns a content script refusal and falls back when no error text is given', async (t) => {
  const fc = installDescribeChrome(t, () => ({ success: false, what: 'button "Delete"', error: 'Refused: masked field' }));
  const first = await describePoint(makeFramePort().port, 101, { x: 1, y: 2 });
  assert.deepEqual(first, { what: 'button "Delete"', interactive: false, refused: 'Refused: masked field' });
  fc.dom.set(101, { DESCRIBE_POINT: () => ({ success: false, what: '' }) });
  const second = await describePoint(makeFramePort().port, 101, { x: 1, y: 2 });
  assert.deepEqual(second, { what: '', interactive: false, refused: 'Error: that point was refused.' });
  fc.assertClean();
});

test('describePoint refuses a point inside an unresolvable embedded frame', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'iframe (dead.example)',
    interactive: false,
    frameUnresolvable: true
  }));
  const result = await describePoint(makeFramePort().port, 101, { x: 1, y: 2 });
  assert.deepEqual(result, { what: 'iframe (dead.example)', interactive: false, refused: FRAME_FAILURE });
  fc.assertClean();
});

test('describePoint treats chrome.runtime.lastError as no answer and consumes the error', async (t) => {
  const fc = installChrome(t, {
    tabs: { list: [{ id: 101, url: PAGE_URL, title: 'Page', windowId: 1 }] },
    dom: true
  });
  const result = await describePoint(makeFramePort().port, 101, { x: 10, y: 20 });
  assert.deepEqual(result, { what: '', interactive: false });
  assert.deepEqual(fc.uncheckedLastErrors, []);
  fc.assertClean();
});

test('describePoint returns no description when the tab never answers before the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fc = installChrome(t, {
    tabs: {
      list: [{ id: 101, url: PAGE_URL, title: 'Page', windowId: 1 }],
      methods: { sendMessage: () => new Promise<undefined>(() => {}) }
    }
  });
  const pending = describePoint(makeFramePort().port, 101, { x: 10, y: 20 });
  t.mock.timers.tick(TAB_ANSWER_TIMEOUT_MS);
  const result = await pending;
  assert.deepEqual(result, { what: '', interactive: false });
  assert.equal(TAB_ANSWER_TIMEOUT_MS, 8000);
  assert.equal(fc.callsTo('tabs.sendMessage').length, 1);
  fc.assertClean();
});

test('describePoint follows nested frame routes and adds frame offsets to the snapped point', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'iframe (first.example)',
    interactive: false,
    frame: { path: '0', offset: { left: 100, top: 200 }, point: { x: 50, y: 40 } }
  }));
  const { port, sent } = makeFramePort({
    frames: [
      { frameId: 5, path: '0' },
      { frameId: 6, path: '0.1' }
    ],
    onDescribe: (frameId) =>
      frameId === 5
        ? {
          success: true,
          what: 'iframe (second.example)',
          interactive: false,
          frame: { path: '0.1', offset: { left: 20, top: 30 }, point: { x: 10, y: 12 } }
        }
        : {
          success: true,
          what: 'button "Pay"',
          interactive: true,
          fieldKind: 'cc',
          isSubmitControl: true,
          formTarget: { formActionHost: 'pay.example', formMethod: 'get' },
          formHasMaskedField: true,
          snapped: { x: 7, y: 9, distance: 4, what: 'button "Pay"' }
        }
  });
  const result = await describePoint(port, 101, { x: 150, y: 240 });
  assert.deepEqual(result, {
    what: 'button "Pay"',
    interactive: true,
    fieldKind: 'cc',
    isSubmitControl: true,
    formTarget: { formActionHost: 'pay.example', formMethod: 'get' },
    formHasMaskedField: true,
    snapped: { x: 127, y: 239, distance: 4, what: 'button "Pay"' }
  });
  assert.deepEqual(
    sent.map((entry) => [entry.frameId, entry.point, entry.timeoutMs]),
    [[5, { x: 50, y: 40 }, FRAME_ANSWER_MS], [6, { x: 10, y: 12 }, FRAME_ANSWER_MS]]
  );
  assert.equal(sent[0].documentId, undefined);
  fc.assertClean();
});

test('describePoint refuses when a frame route cannot be resolved or has no point', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'iframe (a)',
    interactive: false,
    frame: { path: '0', point: { x: 1, y: 2 } }
  }));
  const missing = await describePoint(makeFramePort().port, 101, { x: 1, y: 2 });
  assert.deepEqual(missing, { what: 'iframe (a)', interactive: false, refused: FRAME_FAILURE });
  fc.dom.set(101, {
    DESCRIBE_POINT: () => ({ success: true, what: 'iframe (b)', interactive: false, frame: { path: '0' } })
  });
  const noPoint = await describePoint(makeFramePort({ frames: [{ frameId: 5, path: '0' }] }).port, 101, { x: 1, y: 2 });
  assert.deepEqual(noPoint, { what: 'iframe (b)', interactive: false, refused: FRAME_FAILURE });
  fc.assertClean();
});

test('describePoint propagates inner frame refusals and non-answers as refusals', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'iframe (outer)',
    interactive: false,
    frame: { path: '0', point: { x: 5, y: 6 } }
  }));
  const refused = makeFramePort({
    frames: [{ frameId: 5, path: '0' }],
    onDescribe: () => ({ success: false, what: 'input "Name"', error: 'Refused by policy' })
  });
  assert.deepEqual(await describePoint(refused.port, 101, { x: 1, y: 2 }), {
    what: 'input "Name"',
    interactive: false,
    refused: 'Refused by policy'
  });
  const fallback = makeFramePort({
    frames: [{ frameId: 5, path: '0' }],
    onDescribe: () => ({ success: false, what: '' })
  });
  assert.deepEqual(await describePoint(fallback.port, 101, { x: 1, y: 2 }), {
    what: '',
    interactive: false,
    refused: 'Error: that point was refused.'
  });
  const silent = makeFramePort({ frames: [{ frameId: 5, path: '0' }] });
  assert.deepEqual(await describePoint(silent.port, 101, { x: 1, y: 2 }), {
    what: 'iframe (outer)',
    interactive: false,
    refused: FRAME_FAILURE
  });
  const unresolvable = makeFramePort({
    frames: [{ frameId: 5, path: '0' }],
    onDescribe: () => ({ success: true, what: 'iframe (inner)', interactive: false, frameUnresolvable: true })
  });
  assert.deepEqual(await describePoint(unresolvable.port, 101, { x: 1, y: 2 }), {
    what: 'iframe (inner)',
    interactive: false,
    refused: FRAME_FAILURE
  });
  fc.assertClean();
});

test('describePoint drops inner fields with the wrong types and refuses after eight nested frame hops', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'iframe (outer)',
    interactive: false,
    frame: { path: '0', point: { x: 3, y: 4 } }
  }));
  const wrongTypes = makeFramePort({
    frames: [{ frameId: 5, path: '0' }],
    onDescribe: () => ({
      success: true,
      what: 123,
      interactive: 'yes',
      fieldKind: 7,
      isSubmitControl: 'true',
      formHasMaskedField: 'no',
      snapped: { x: 'not-a-number', y: 5, distance: 'far', what: 9 }
    })
  });
  assert.deepEqual(await describePoint(wrongTypes.port, 101, { x: 1, y: 2 }), { what: '', interactive: false });
  const looped = makeFramePort({
    frames: [{ frameId: 5, path: '0' }],
    onDescribe: () => ({
      success: true,
      what: 'iframe (loop)',
      interactive: false,
      frame: { path: '0', offset: { left: 1, top: 2 }, point: { x: 3, y: 4 } }
    })
  });
  const tooDeep = await describePoint(looped.port, 101, { x: 1, y: 2 });
  assert.deepEqual(tooDeep, { what: 'iframe (loop)', interactive: false, refused: FRAME_FAILURE });
  assert.equal(looped.sent.length, 8);
  fc.assertClean();
});

test('clickAtCoordinates uses snapped coordinates, sends button and click count, and formats the action text', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'button "Save"',
    interactive: true,
    snapped: { x: 120, y: 80, distance: 3, what: 'button "Save"' }
  }));
  const frames = new Map<number, CoordinateFrame>([[101, makeCoordinateFrame()]]);
  const actions: Array<ActionPayload> = [];
  const afterMessages: Array<string> = [];
  const afterExecs: Array<ExecResult | undefined> = [];
  const exec: ExecResult = { success: true, via: 'cdp', effect: 'dom_changed', label: 'Save' };
  const ctx = makeContext({
    frames,
    screenshotDepsFor: () => makeScreenshotDeps(),
    run: async (_tabId, action) => {
      actions.push(action);
      return { ok: true, result: { text: 'ran' }, exec };
    },
    afterInteractiveAction: async (_tabId, _rt, message, actionExec) => {
      afterMessages.push(message);
      afterExecs.push(actionExec);
      return { text: message };
    }
  });
  ctx.lastTyped.add(101);
  const result = await clickAtCoordinates(101, { x: 150, y: 200, reason: 'save it' }, makeRuntime(), ctx);
  const expectedMessage = 'Clicked at (150, 200) in the picture, moved 3 px onto the control next to it - button "Save": save it';
  assert.deepEqual(result, { text: expectedMessage });
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0], {
    action: 'click_at',
    x: 120,
    y: 80,
    approvedClick: { what: 'button "Save"', isSubmitControl: false, formActionHost: '', formHasMaskedField: false }
  });
  assert.equal('button' in actions[0], false);
  assert.equal('click_count' in actions[0], false);
  assert.deepEqual(afterMessages, [expectedMessage]);
  assert.equal(afterExecs[0], exec);
  assert.equal(ctx.lastTyped.has(101), false);
  assert.deepEqual(fc.callsTo('tabs.sendMessage')[0].args, [
    101,
    { action: 'DESCRIBE_POINT', payload: { x: 150, y: 200, snap: true } },
    TOP_FRAME
  ]);
  fc.assertClean();
});

test('clickAtCoordinates defaults invalid click counts and formats right click and multi-click verbs', async (t) => {
  const fc = installDescribeChrome(t, () => ({ success: true, what: '', interactive: false }));
  const frames = new Map<number, CoordinateFrame>([[101, makeCoordinateFrame()]]);
  const actions: Array<ActionPayload> = [];
  const messages: Array<string> = [];
  const ctx = makeContext({
    frames,
    screenshotDepsFor: () => makeScreenshotDeps(),
    run: async (_tabId, action) => {
      actions.push(action);
      return { ok: true, result: { text: 'ran' } };
    },
    afterInteractiveAction: async (_tabId, _rt, message) => {
      messages.push(message);
      return { text: message };
    }
  });
  const runtime = makeRuntime();
  await clickAtCoordinates(101, { x: 500, y: 250, button: 'right', click_count: 2 }, runtime, ctx);
  await clickAtCoordinates(101, { x: 500, y: 250, click_count: 3 }, runtime, ctx);
  await clickAtCoordinates(101, { x: 500, y: 250, click_count: 9, button: 'left' }, runtime, ctx);
  assert.deepEqual(actions.map((action) => [action.button, action.click_count]), [
    ['right', 2],
    [undefined, 3],
    [undefined, undefined]
  ]);
  assert.deepEqual(messages, [
    'Right-clicked at (500, 250) in the picture',
    'Triple-clicked at (500, 250) in the picture',
    'Clicked at (500, 250) in the picture'
  ]);
  fc.assertClean();
});

test('clickAtCoordinates refuses a missing or stale screenshot before describing the point', async (t) => {
  const runtime = makeRuntime();
  const missing = await clickAtCoordinates(101, { x: 1, y: 2 }, runtime, makeContext());
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no screenshot has been taken/);
  installDescribeChrome(t, () => ({ success: true, what: '', interactive: false }));
  const frames = new Map<number, CoordinateFrame>([[101, makeCoordinateFrame()]]);
  const staleCtx = makeContext({
    frames,
    screenshotDepsFor: () => makeScreenshotDeps({ probe: { scrollY: 40 } })
  });
  const stale = await clickAtCoordinates(101, { x: 1, y: 2 }, runtime, staleCtx);
  assert.equal(stale.isError, true);
  assert.match(stale.text, /scrolled since that screenshot/);
});

test('clickAtCoordinates refuses a described refusal, a masked field, and a bot check without running', async (t) => {
  const fc = installDescribeChrome(t, () => ({ success: false, error: 'Refused: covered target' }));
  const frames = new Map<number, CoordinateFrame>([[101, makeCoordinateFrame()]]);
  const ctx = makeContext({ frames, screenshotDepsFor: () => makeScreenshotDeps() });
  const runtime = makeRuntime();
  const refused = await clickAtCoordinates(101, { x: 1, y: 2 }, runtime, ctx);
  assert.deepEqual(refused, { text: 'Refused: covered target', isError: true });
  fc.dom.set(101, { DESCRIBE_POINT: () => ({ success: true, what: 'input "Card"', interactive: true, fieldKind: 'cc' }) });
  const masked = await clickAtCoordinates(101, { x: 1, y: 2 }, runtime, ctx);
  assert.deepEqual(masked, { text: `Error: ${MASKED_CLICK_REFUSAL}`, isError: true });
  fc.dom.set(101, { DESCRIBE_POINT: () => ({ success: true, what: 'button "I\'m not a robot"', interactive: true }) });
  const bot = await clickAtCoordinates(101, { x: 1, y: 2 }, runtime, ctx);
  assert.equal(bot.isError, true);
  assert.match(bot.text, /^Refused: that point is on a bot check/);
  assert.match(bot.text, /never clicks or solves bot checks or CAPTCHAs/);
  fc.assertClean();
});

test('clickAtCoordinates asks for confirmation on a risky point and declines without running', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'button "Pay now"',
    interactive: true,
    isSubmitControl: true,
    formHasMaskedField: true,
    formTarget: { formActionHost: 'pay.example', formMethod: 'get' }
  }));
  const requests: Array<Parameters<ToolHandlerContext['requestConfirmation']>[0]> = [];
  const ctx = makeContext({
    frames: new Map([[101, makeCoordinateFrame()]]),
    screenshotDepsFor: () => makeScreenshotDeps(),
    originApproved: () => false,
    requestConfirmation: async (request) => {
      requests.push(request);
      return false;
    }
  });
  const result = await clickAtCoordinates(101, { x: 10, y: 20 }, makeRuntime(), ctx);
  assert.deepEqual(result, { text: `Error: ${CONFIRM_DECLINED_TEXT}`, isError: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolName, 'click');
  assert.equal(requests[0].variant, 'purchase');
  assert.equal(requests[0].actionSummary, 'Click button "Pay now"');
  assert.equal(requests[0].targetOrigin, 'https://shop.test');
  assert.equal(requests[0].elementLabel, 'button "Pay now"');
  assert.equal(requests[0].serializedArgs, JSON.stringify({ x: 10, y: 20 }));
  assert.deepEqual(requests[0].detail, { formActionHost: 'pay.example' });
  fc.assertClean();
});

test('clickAtCoordinates sends approved click facts when the user confirms a risky submit control', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'button "Pay now"',
    interactive: true,
    isSubmitControl: true,
    formHasMaskedField: true,
    formTarget: { formActionHost: 'pay.example', formMethod: 'get' }
  }));
  const requests: Array<Parameters<ToolHandlerContext['requestConfirmation']>[0]> = [];
  const actions: Array<ActionPayload> = [];
  const messages: Array<string> = [];
  const ctx = makeContext({
    frames: new Map([[101, makeCoordinateFrame()]]),
    screenshotDepsFor: () => makeScreenshotDeps(),
    originApproved: () => false,
    requestConfirmation: async (request) => {
      requests.push(request);
      return true;
    },
    run: async (_tabId, action) => {
      actions.push(action);
      return { ok: true, result: { text: 'ran' } };
    },
    afterInteractiveAction: async (_tabId, _rt, message) => {
      messages.push(message);
      return { text: message };
    }
  });
  await clickAtCoordinates(101, { x: 10, y: 20, reason: 'pay invoice' }, makeRuntime(), ctx);
  assert.equal(requests.length, 1);
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].approvedClick, {
    what: 'button "Pay now"',
    isSubmitControl: true,
    formActionHost: 'pay.example',
    formHasMaskedField: true
  });
  assert.deepEqual(messages, ['Clicked at (10, 20) in the picture - button "Pay now": pay invoice']);
  fc.assertClean();
});

test('hoverAtCoordinates uses snapped coordinates and formats the hover text', async (t) => {
  const fc = installDescribeChrome(t, () => ({
    success: true,
    what: 'button "Menu"',
    interactive: true,
    snapped: { x: 55, y: 66, distance: 2, what: 'button "Menu"' }
  }));
  const frames = new Map<number, CoordinateFrame>([[101, makeCoordinateFrame()]]);
  const actions: Array<ActionPayload> = [];
  const messages: Array<string> = [];
  const ctx = makeContext({
    frames,
    screenshotDepsFor: () => makeScreenshotDeps(),
    run: async (_tabId, action) => {
      actions.push(action);
      return { ok: true, result: { text: 'ran' } };
    },
    afterInteractiveAction: async (_tabId, _rt, message) => {
      messages.push(message);
      return { text: message };
    }
  });
  const result = await hoverAtCoordinates(101, { x: 100, y: 200, reason: 'open menu' }, makeRuntime(), ctx);
  assert.deepEqual(actions, [{ action: 'hover_at', x: 55, y: 66 }]);
  const expected = 'Hovered at (100, 200) in the picture - button "Menu": open menu';
  assert.deepEqual(result, { text: expected });
  assert.deepEqual(messages, [expected]);
  fc.assertClean();
});

test('hoverAtCoordinates refuses a missing screenshot, a stale frame, a described refusal, and a bot check', async (t) => {
  const runtime = makeRuntime();
  const missing = await hoverAtCoordinates(101, { x: 1, y: 2 }, runtime, makeContext());
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no screenshot has been taken/);
  const fc = installDescribeChrome(t, () => ({ success: false, error: 'Refused: hidden field' }));
  const frames = new Map<number, CoordinateFrame>([[101, makeCoordinateFrame()]]);
  const staleCtx = makeContext({
    frames,
    screenshotDepsFor: () => makeScreenshotDeps({ probe: { scrollY: 40 } })
  });
  const stale = await hoverAtCoordinates(101, { x: 1, y: 2 }, runtime, staleCtx);
  assert.equal(stale.isError, true);
  assert.match(stale.text, /scrolled since that screenshot/);
  const liveCtx = makeContext({ frames, screenshotDepsFor: () => makeScreenshotDeps() });
  const refused = await hoverAtCoordinates(101, { x: 1, y: 2 }, runtime, liveCtx);
  assert.deepEqual(refused, { text: 'Refused: hidden field', isError: true });
  fc.dom.set(101, { DESCRIBE_POINT: () => ({ success: true, what: 'button "I\'m not a robot"', interactive: true }) });
  const bot = await hoverAtCoordinates(101, { x: 1, y: 2 }, runtime, liveCtx);
  assert.equal(bot.isError, true);
  assert.match(bot.text, /^Refused: that point is on a bot check/);
  assert.match(bot.text, /never clicks or solves bot checks or CAPTCHAs/);
  fc.assertClean();
});
