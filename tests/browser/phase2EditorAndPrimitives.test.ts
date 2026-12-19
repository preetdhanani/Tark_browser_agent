import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import { CDPManager } from '../../src/background/browser/cdp.ts';
import { InputDispatcher, resolveKey } from '../../src/background/browser/input.ts';
import { pasteDidLand } from '../../src/background/browser/fieldText.ts';
import { fieldReadBack } from '../../src/background/mcp/server.ts';
import { clickToolFor } from '../../src/background/mcp/client.ts';
import { TARK_TOOLS } from '../../src/background/mcp/tools.ts';
import { doType, setFieldValue } from '../../src/content/actions.ts';
import type { JsonObject, JsonValue } from '../../src/shared/json.ts';

const CONTENT_SRC = fs.readFileSync(new URL('../../content/content.js', import.meta.url), 'utf8');
const noSleep = { sleep: async () => {} };

function makeTypeRig(opts: {
  mac?: boolean;
  tag?: string;
  inputType?: string;
  baselineFieldKind?: string;
  initialFieldText?: string;
  pasteScriptHandler?: (details: any, state: { fieldText: string }) => Array<JsonObject>;
  postFocus?: any;
  mousePressThrows?: boolean;
  currentUrl?: { value: string };
} = {}) {
  const cdpCalls: Array<{ method: string; params: any }> = [];
  const domMsgs: Array<{ action: string; payload: any }> = [];
  const syntheticCalls: Array<any> = [];
  const state = { fieldText: opts.initialFieldText ?? '' };
  let probeReads = 0;

  const scriptCalls: Array<any> = [];
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: opts.currentUrl?.value ?? 'https://example.com', windowId: 1 }] },
    scripting: {
      executeScript: (details: any): JsonValue => {
        scriptCalls.push(details);
        if (details?.world === 'MAIN' && opts.pasteScriptHandler) {
          return opts.pasteScriptHandler(details, state);
        }
        return [{ result: 800 }];
      }
    },
    debugger: {
      commands: {
        'Emulation.setFocusEmulationEnabled': {},
        'Page.enable': {},
        'Input.dispatchMouseEvent': (params: any) => {
          cdpCalls.push({ method: 'Input.dispatchMouseEvent', params });
          if (opts.mousePressThrows && params.type === 'mousePressed') {
            throw new Error('post-press target lost');
          }
          return {};
        },
        'Input.dispatchKeyEvent': (params: any) => {
          cdpCalls.push({ method: 'Input.dispatchKeyEvent', params });
          if (opts.currentUrl && params.key === 'Enter') {
            opts.currentUrl.value = 'https://example.com/submitted';
          }
          return {};
        },
        'Input.insertText': (params: any) => {
          cdpCalls.push({ method: 'Input.insertText', params });
          state.fieldText = String(params?.text ?? '');
          return {};
        },
      },
    },
    dom: {
      101: {
        RESOLVE_ELEMENT_POINT: () => ({
          success: true,
          point: { x: 100, y: 120 },
          tag: opts.tag ?? 'textarea',
          type: opts.inputType,
          text: 'Editor',
        }),
        VERIFY_CLICK_POINT: () => ({ success: true, what: 'textarea "Editor"', hitTag: opts.tag ?? 'textarea', withinTarget: true }),
        SHOW_CLICK_ANIMATION: () => ({ success: true }),
        EFFECT_PROBE_BEGIN: () => {
          const focus: JsonObject = { label: 'Editor', editable: true, text: state.fieldText };
          if (opts.baselineFieldKind) focus.fieldKind = opts.baselineFieldKind;
          return {
            success: true,
            baseline: { url: 'https://example.com', focus }
          };
        },
        EFFECT_PROBE_END: () => {
          probeReads++;
          if (opts.postFocus && probeReads === 1) {
            return { success: true, effect: 'focus_changed', detail: { focus: opts.postFocus } };
          }
          return { success: true, effect: 'value_set', detail: { focus: { label: 'Editor', editable: true, text: state.fieldText || 'ok' } } };
        },
        EXECUTE_ACTION: (msg: any) => {
          domMsgs.push(msg);
          syntheticCalls.push(msg.payload);
          return { success: true, message: 'Synthetic ok' };
        },
      },
    },
  });
  if (opts.currentUrl) {
    (fc.chrome.tabs as any).get = (id: number, cb: (tab: any) => void) => cb({ id, url: opts.currentUrl!.value });
  }
  const restore = fc.install();
  const dispatcher = new InputDispatcher(new CDPManager(), { mac: opts.mac ?? true });
  return { dispatcher, cdpCalls, domMsgs, syntheticCalls, scriptCalls, restore };
}

test('handleType selectAll includes primary modifier on Mac (meta=4) and non-Mac (ctrl=2)', async (t) => {
  for (const [mac, expectedMod] of [[true, 4], [false, 2]] as const) {
    const rig = makeTypeRig({ mac });
    t.after(rig.restore);
    const res = await rig.dispatcher.dispatchAction(101, { action: 'type', element_id: 1, text: 'hello' }, noSleep);
    assert.equal(res.success, true);
    const selectAll = rig.cdpCalls.find((c) => c.method === 'Input.dispatchKeyEvent' && c.params.commands?.includes('selectAll'));
    assert.ok(selectAll);
    assert.equal(selectAll.params.type, 'rawKeyDown');
    assert.equal(selectAll.params.modifiers, expectedMod);
    assert.equal(selectAll.params.text, undefined);
  }
});

test('handleType mode=insert skips selectAll/moveToEndOfDocument and text="" in replace sends Backspace', async (t) => {
  const rigInsert = makeTypeRig({ mac: true });
  t.after(rigInsert.restore);
  await rigInsert.dispatcher.dispatchAction(101, { action: 'type', text: 'world', mode: 'insert' }, noSleep);
  const keyCalls = rigInsert.cdpCalls.filter((c) => c.method === 'Input.dispatchKeyEvent');
  assert.equal(keyCalls.length, 0, 'insert mode must not dispatch selectAll or moveToEndOfDocument');
  assert.equal(rigInsert.cdpCalls.find((c) => c.method === 'Input.insertText')?.params.text, 'world');

  const rigClear = makeTypeRig({ mac: true });
  t.after(rigClear.restore);
  await rigClear.dispatcher.dispatchAction(101, { action: 'type', element_id: 1, text: '', mode: 'replace' }, noSleep);
  assert.equal(rigClear.cdpCalls.some((c) => c.method === 'Input.insertText'), false, 'empty clear must not call insertText');
  assert.ok(rigClear.cdpCalls.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Backspace'));
});

test('handleType multi-line uses MAIN-world executeScript paste when handled, falls back to insertText when unhandled or silently dropped, and refuses masked', async (t) => {
  const rigHandled = makeTypeRig({
    pasteScriptHandler: (details, state) => {
      if (details.args?.[0]) state.fieldText = String(details.args[0]);
      return [{ result: true }];
    }
  });
  t.after(rigHandled.restore);
  const res1 = await rigHandled.dispatcher.dispatchAction(101, { action: 'type', element_id: 1, text: 'line1\n  line2' }, noSleep);
  assert.equal(res1.success, true);
  assert.equal(rigHandled.cdpCalls.some((c) => c.method === 'Input.insertText'), false, 'handled MAIN-world paste skips Input.insertText');
  const mainCall = rigHandled.scriptCalls.find((c) => c.world === 'MAIN');
  assert.ok(mainCall);
  assert.deepEqual(mainCall.args, ['line1\n  line2']);

  // Silent drop (paste returns true via preventDefault, editor text stays unchanged) falls back to Input.insertText.
  const rigSilentDrop = makeTypeRig({
    initialFieldText: 'class Solution:\n    def solve(self):\n',
    pasteScriptHandler: () => [{ result: true }]
  });
  t.after(rigSilentDrop.restore);
  const droppedText = 'class Solution:\n    def solve(self):\n        return 42';
  const resDrop = await rigSilentDrop.dispatcher.dispatchAction(101, { action: 'type', text: droppedText }, noSleep);
  assert.equal(resDrop.success, true);
  assert.equal(rigSilentDrop.cdpCalls.find((c) => c.method === 'Input.insertText')?.params.text, droppedText);
  assert.equal(resDrop.fieldText, droppedText);

  // If canceling an editor paste-progress widget inserts the text, Input.insertText is not needed.
  let mainCalls = 0;
  const rigCancelWidget = makeTypeRig({
    initialFieldText: 'starter\n',
    pasteScriptHandler: (_details, state) => {
      mainCalls++;
      if (mainCalls === 2) {
        state.fieldText = 'lineA\nlineB';
        return [{ result: true }];
      }
      return [{ result: mainCalls === 1 }];
    }
  });
  t.after(rigCancelWidget.restore);
  const resWidget = await rigCancelWidget.dispatcher.dispatchAction(101, { action: 'type', text: 'lineA\nlineB' }, noSleep);
  assert.equal(resWidget.success, true);
  assert.equal(rigCancelWidget.cdpCalls.some((c) => c.method === 'Input.insertText'), false);
  assert.equal(resWidget.fieldText, 'lineA\nlineB');

  // Shared starter-template header with unchanged text must NOT pass pasteDidLand.
  assert.equal(pasteDidLand(
    'class Solution:\n    def f(self):\n        pass',
    'class Solution:\n    def f(self):\n        pass',
    'class Solution:\n    def f(self):\n        return 42'
  ), false);

  const dispatched: Array<any> = [];
  const shadowInput: any = {
    dispatchEvent: (ev: any) => {
      ev.preventDefault();
      dispatched.push(ev);
      return false;
    },
  };
  const hostEl: any = { shadowRoot: { activeElement: shadowInput } };
  const fakeDoc = { activeElement: hostEl };
  class FakeDT {
    data: Record<string, string> = {};
    setData(k: string, v: string) { this.data[k] = v; }
    getData(k: string) { return this.data[k]; }
  }
  class FakeClip {
    type: string;
    clipboardData: any;
    bubbles: boolean;
    cancelable: boolean;
    composed: boolean;
    defaultPrevented = false;
    constructor(type: string, init: any) {
      this.type = type;
      this.clipboardData = init.clipboardData;
      this.bubbles = init.bubbles;
      this.cancelable = init.cancelable;
      this.composed = init.composed;
    }
    preventDefault() { this.defaultPrevented = true; }
  }
  const origDoc = (globalThis as any).document;
  const origDT = (globalThis as any).DataTransfer;
  const origCE = (globalThis as any).ClipboardEvent;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origReadFn = async () => [];
  const origReadTextFn = async () => 'old';
  const mockClipboard = { read: origReadFn, readText: origReadTextFn };
  (globalThis as any).document = fakeDoc;
  (globalThis as any).DataTransfer = FakeDT;
  (globalThis as any).ClipboardEvent = FakeClip;
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: mockClipboard }, configurable: true });
  try {
    const pastedOk = await mainCall.func('line1\n  line2');
    assert.equal(pastedOk, true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].composed, true);
    assert.equal(dispatched[0].clipboardData.getData('text/plain'), 'line1\n  line2');
    let asyncPasted = '';
    dispatched[0].clipboardData.items[0].getAsString((val: string) => { asyncPasted = val; });
    assert.equal(asyncPasted, 'line1\n  line2');
    assert.equal(dispatched[0].clipboardData.items[0].getAsFile(), null);
    assert.equal(mockClipboard.read, origReadFn);
    assert.equal(mockClipboard.readText, origReadTextFn);

    let delayedClipboardRead = '';
    shadowInput.dispatchEvent = (ev: any) => {
      ev.preventDefault();
      setTimeout(() => {
        void (globalThis as any).navigator.clipboard.readText().then((t: string) => { delayedClipboardRead = t; });
      }, 5);
      return false;
    };
    const asyncOk = await mainCall.func('async\npaste');
    assert.equal(asyncOk, true);
    assert.equal(delayedClipboardRead, 'async\npaste', 'clipboard.readText mock must stay active across async paste macrotask');
    assert.equal(mockClipboard.readText, origReadTextFn, 'clipboard.readText must be restored afterwards');
  } finally {
    if (origDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = origDoc;
    if (origDT === undefined) delete (globalThis as any).DataTransfer;
    else (globalThis as any).DataTransfer = origDT;
    if (origCE === undefined) delete (globalThis as any).ClipboardEvent;
    else (globalThis as any).ClipboardEvent = origCE;
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete (globalThis as any).navigator;
  }

  const rigFallback = makeTypeRig({ pasteScriptHandler: () => [{ result: false }] });
  t.after(rigFallback.restore);
  const res2 = await rigFallback.dispatcher.dispatchAction(101, { action: 'type', element_id: 1, text: 'line1\nline2' }, noSleep);
  assert.equal(res2.success, true);
  assert.equal(rigFallback.cdpCalls.find((c) => c.method === 'Input.insertText')?.params.text, 'line1\nline2');

  const rigMasked = makeTypeRig({ baselineFieldKind: 'password', pasteScriptHandler: () => [{ result: true }] });
  t.after(rigMasked.restore);
  const res3 = await rigMasked.dispatcher.dispatchAction(101, { action: 'type', text: 'a\nb' }, noSleep);
  assert.equal(res3.success, false);
  assert.equal(res3.securityRefusal, true);
  assert.equal(rigMasked.scriptCalls.some((c) => c.world === 'MAIN'), false);
  assert.equal(rigMasked.cdpCalls.some((c) => c.method === 'Input.insertText'), false);
});

test('handleType routes picker inputs to synthetic setFieldValue and setFieldValue validates pickers & disabled select options', async (t) => {
  const rig = makeTypeRig({ tag: 'input', inputType: 'date' });
  t.after(rig.restore);
  const res = await rig.dispatcher.dispatchAction(101, { action: 'type', element_id: 1, text: '2026-05-01' }, noSleep);
  assert.equal(res.success, true);
  assert.equal(res.via, 'synthetic');
  assert.equal(rig.syntheticCalls[0]?.action, 'type');

  const badDateEl: any = {
    tagName: 'INPUT',
    value: 'invalid',
    getAttribute: (n: string) => (n === 'type' ? 'date' : null),
    dispatchEvent: () => true,
  };
  Object.defineProperty(badDateEl, 'value', {
    get() { return ''; },
    set() {},
  });
  const badDate = setFieldValue(badDateEl, 'May 1');
  assert.equal(badDate.success, false);
  assert.match(badDate.error || '', /YYYY-MM-DD/);

  const selectEl: any = {
    tagName: 'SELECT',
    value: '',
    options: [
      { value: 'disabled-opt', textContent: 'Disabled', disabled: true, parentElement: null },
      { value: 'group-disabled', textContent: 'InDisabledGroup', disabled: false, parentElement: { tagName: 'OPTGROUP', disabled: true } },
      { value: 'py3', textContent: 'Python3', disabled: false, parentElement: null },
    ],
    dispatchEvent: () => true,
  };
  assert.equal(setFieldValue(selectEl, 'Disabled').success, false);
  assert.equal(setFieldValue(selectEl, 'InDisabledGroup').success, false);
  assert.equal(setFieldValue(selectEl, 'Python3').success, true);
  assert.equal(selectEl.value, 'py3');
});

test('doType honors append/insert modes and guards selectionStart on non-selection inputs', () => {
  const makeInput = (initial: string, selStart?: number, selEnd?: number, throwSel = false) => {
    const el: any = {
      tagName: 'INPUT',
      value: initial,
      getAttribute: (n: string) => (n === 'type' ? (throwSel ? 'email' : 'text') : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20 }),
      dispatchEvent: () => true,
      focus: () => {},
      scrollIntoView: () => {},
    };
    if (throwSel) {
      Object.defineProperty(el, 'selectionStart', { get() { throw new Error('InvalidStateError'); } });
    } else {
      el.selectionStart = selStart;
      el.selectionEnd = selEnd;
    }
    return el;
  };
  const runDoType = (el: any, text: string, mode: 'replace' | 'append' | 'insert') =>
    doType(1, text, false, {
      resolveElement: () => el,
      highlightElement: () => {},
      showClickEffect: () => {},
      animateCursor: () => {},
      describeElement: () => 'box',
      setFieldValue: (target, val) => setFieldValue(target, val),
      doClick: () => ({ success: true }),
      doType: () => ({ success: true }),
    }, mode);

  const elAppend = makeInput('hello');
  runDoType(elAppend, ' world', 'append');
  assert.equal(elAppend.value, 'hello world');

  const elInsert = makeInput('helloworld', 5, 5);
  runDoType(elInsert, ' ', 'insert');
  assert.equal(elInsert.value, 'hello world');

  const elEmail = makeInput('a@b', undefined, undefined, true);
  runDoType(elEmail, '.com', 'insert');
  assert.equal(elEmail.value, 'a@b.com');
});

test('content.js: isSameCodeEditor, tiny textarea rect fallback, and sorted Monaco fieldTextOf', async () => {
  const dispatched: Array<any> = [];
  const line1 = { style: { top: '0px' }, textContent: 'class\u00a0Solution:' };
  const line2 = { style: { top: '20px' }, textContent: '    def\u00a0solve(self):' };
  const viewLines = {
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 400, height: 300 }),
    closest: (sel: string) => (sel.includes('.monaco-editor') ? monacoRoot : null),
  };
  const monacoRoot: any = {
    tagName: 'DIV',
    querySelector: (sel: string) => (sel.includes('.view-lines') ? viewLines : null),
    querySelectorAll: (sel: string) => (sel.includes('.view-line') ? [line2, line1] : []),
  };
  const textarea: any = {
    tagName: 'TEXTAREA',
    nodeType: 1,
    value: 'stale buffer',
    disabled: false,
    readOnly: false,
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1, height: 1 }),
    getAttribute: () => null,
    contains: () => false,
    closest: (sel: string) => (sel.includes('.monaco-editor') ? monacoRoot : null),
    dispatchEvent: (ev: any) => { dispatched.push(ev); return !ev.defaultPrevented; },
  };
  const viewLineHit: any = {
    tagName: 'DIV',
    nodeType: 1,
    getAttribute: () => null,
    contains: () => false,
    closest: (sel: string) => (sel.includes('.monaco-editor') ? monacoRoot : null),
  };
  let listener: any = null;
  const doc: any = {
    activeElement: textarea,
    documentElement: {},
    hidden: true,
    elementFromPoint: () => viewLineHit,
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => null }),
  };
  const win: any = {
    location: { href: 'https://leetcode.com/' },
    innerWidth: 1200,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: () => ({ pointerEvents: 'auto' }),
    addEventListener: () => {},
    domCompressor: {
      resolveElementWithStatus: () => ({ success: true, element: textarea }),
      getElement: () => textarea,
    },
  };
  class FakeDT {
    data: Record<string, string> = {};
    setData(k: string, v: string) { this.data[k] = v; }
    getData(k: string) { return this.data[k]; }
  }
  class FakeClip {
    type: string;
    clipboardData: any;
    bubbles: boolean;
    cancelable: boolean;
    composed: boolean;
    defaultPrevented = false;
    constructor(type: string, init: any) {
      this.type = type;
      this.clipboardData = init.clipboardData;
      this.bubbles = init.bubbles;
      this.cancelable = init.cancelable;
      this.composed = init.composed;
    }
    preventDefault() { this.defaultPrevented = true; }
  }
  (globalThis as any).DataTransfer = FakeDT;
  (globalThis as any).ClipboardEvent = FakeClip;
  try {
    new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, {
      runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } },
    });

    const resolved: any = await new Promise((r) => { listener({ action: 'RESOLVE_ELEMENT_POINT', payload: { element_id: 1 } }, {}, r); });
    assert.equal(resolved.success, true);
    assert.deepEqual(resolved.point, { x: 300, y: 250 }, 'tiny textarea inside Monaco falls back to .view-lines center');

    const verified: any = await new Promise((r) => { listener({ action: 'VERIFY_CLICK_POINT', payload: { x: 300, y: 250, element_id: 1 } }, {}, r); });
    assert.equal(verified.withinTarget, true);

    const probe: any = await new Promise((r) => { listener({ action: 'EFFECT_PROBE_END' }, {}, r); });
    assert.equal(probe.detail.focus.text, 'class Solution:\n    def solve(self):');
  } finally {
    delete (globalThis as any).DataTransfer;
    delete (globalThis as any).ClipboardEvent;
  }
});

test('fieldReadBack handles scrolled multi-line code editors and warns on unexpected indent growth or unchanged template', () => {
  assert.equal(fieldReadBack('echo tark\nls', 'echo tark'), '\nField now starts with: "echo tark ls"');
  const scrolledOk = fieldReadBack('return max_area\n}', 'def f():\n    x = 1\nreturn max_area\n}');
  assert.doesNotMatch(scrolledOk, /may have refused/);
  assert.match(scrolledOk, /^\nTyped 4 lines \(36 chars\) verified in view; Field now starts with:/);
  const snowball = fieldReadBack('def f():\n                                return 1', 'def f():\n    return 1');
  assert.match(snowball, /indentation grew unexpectedly/);
  const unchangedTemplate = fieldReadBack(
    'class Solution:\n    def maxArea(self, height: list[int]) -> int:\n',
    'class Solution:\n    def maxArea(self, height: list[int]) -> int:\n        left = 0\n        right = len(height) - 1\n        return 0'
  );
  assert.match(unchangedTemplate, /does not contain the text you typed/);
});

test('content.js: effect probe detects selection changes in textarea and skips selection reading on masked fields', async () => {
  const textarea: any = {
    tagName: 'TEXTAREA',
    nodeType: 1,
    value: 'hello world',
    selectionStart: 0,
    selectionEnd: 0,
    disabled: false,
    readOnly: false,
    closest: () => null,
    getAttribute: () => 'Notes',
    dispatchEvent: () => true,
  };
  const password: any = {
    tagName: 'INPUT',
    type: 'password',
    nodeType: 1,
    value: 'secret',
    selectionStart: 0,
    selectionEnd: 6,
    disabled: false,
    readOnly: false,
    closest: () => null,
    getAttribute: (name: string) => (name === 'type' ? 'password' : 'Password'),
    dispatchEvent: () => true,
  };
  let listener: any = null;
  const doc: any = {
    activeElement: textarea,
    documentElement: {},
    hidden: true,
    elementFromPoint: () => textarea,
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => null }),
  };
  const win: any = {
    location: { href: 'https://example.com/' },
    innerWidth: 1200,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: () => ({ pointerEvents: 'auto' }),
    addEventListener: () => {},
  };
  new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, {
    runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } },
  });

  await new Promise((r) => { listener({ action: 'EFFECT_PROBE_BEGIN' }, {}, r); });
  textarea.selectionEnd = 11;
  const selected: any = await new Promise((r) => { listener({ action: 'EFFECT_PROBE_END' }, {}, r); });
  assert.equal(selected.detail.selectionChanged, true);

  doc.activeElement = password;
  await new Promise((r) => { listener({ action: 'EFFECT_PROBE_BEGIN' }, {}, r); });
  password.selectionStart = 2;
  const masked: any = await new Promise((r) => { listener({ action: 'EFFECT_PROBE_END' }, {}, r); });
  assert.equal(masked.detail.selectionChanged, false, 'masked fields never expose selection state changes');
});

test('right-click, double-click, hover, press_key URL change, F1-F12, and no post-press synthetic fallback', async (t) => {
  const rigRight = makeTypeRig();
  t.after(rigRight.restore);
  await rigRight.dispatcher.dispatchAction(101, { action: 'click', element_id: 1, button: 'right' }, noSleep);
  const press = rigRight.cdpCalls.find((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
  assert.equal(press?.params.button, 'right');
  assert.equal(press?.params.buttons, 2);

  const rigDouble = makeTypeRig();
  t.after(rigDouble.restore);
  await rigDouble.dispatcher.dispatchAction(101, { action: 'click', element_id: 1, click_count: 2 }, noSleep);
  const presses = rigDouble.cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
  assert.equal(presses.length, 2);
  assert.equal(presses[0].params.clickCount, 1);
  assert.equal(presses[1].params.clickCount, 2);

  const rigPostPress = makeTypeRig({ mousePressThrows: true });
  t.after(rigPostPress.restore);
  const errRes = await rigPostPress.dispatcher.dispatchAction(101, { action: 'click', element_id: 1 }, noSleep);
  assert.equal(errRes.success, false);
  assert.equal(rigPostPress.syntheticCalls.length, 0, 'never fall back to synthetic click after mousePressed ran');

  const urlState = { value: 'https://example.com/start' };
  const rigKey = makeTypeRig({ currentUrl: urlState });
  t.after(rigKey.restore);
  const enterRes = await rigKey.dispatcher.dispatchAction(101, { action: 'press_key', key: 'Enter' }, noSleep);
  assert.equal(enterRes.effect, 'url_changed');
  assert.equal(enterRes.urlAfter, 'https://example.com/submitted');

  assert.equal((resolveKey('F5') as any).windowsVirtualKeyCode, 116);
  assert.equal((resolveKey('Insert') as any).windowsVirtualKeyCode, 45);

  const hoverPerMille = clickToolFor(TARK_TOOLS.find((tool) => tool.name === 'hover')!, 'per-mille');
  assert.match(hoverPerMille.description, /0-1000 scale/);
  assert.ok(hoverPerMille.inputSchema.properties.x.description !== undefined);
  assert.match(hoverPerMille.inputSchema.properties.x.description, /0 \(left edge\) to 1000/);

  const rigHover = makeTypeRig();
  t.after(rigHover.restore);
  const hoverRes = await rigHover.dispatcher.dispatchAction(101, { action: 'hover', element_id: 1 }, noSleep);
  assert.equal(hoverRes.success, true);
  assert.ok(rigHover.cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved'));
});
