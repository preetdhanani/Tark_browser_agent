import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { ActionExecutor } from '../../src/content/actionExecutor.ts';
import { highlightElement, clearActiveHighlights } from '../../src/content/cursor.ts';
import { cdp } from '../../src/background/browser/cdp.ts';
import { TarkMCPServer, SAME_PICTURE_NOTE } from '../../src/background/mcp/server.ts';
import { ProgressTracker, repeatHint } from '../../src/background/mcp/progress.ts';
import type { RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';

const CONTENT_SRC = fs.readFileSync(new URL('../../content/content.js', import.meta.url), 'utf8');

function setupContentFixture(opts: {
  activeElement?: any;
  body?: any;
  elementFromPoint?: (x: number, y: number) => any;
  elementsFromPoint?: (x: number, y: number) => any[];
  querySelectorAll?: (sel: string) => any[];
  getElement?: (id: any) => any;
  getComputedStyle?: (el: any) => any;
} = {}) {
  let listener: any = null;
  let observerCb: ((records?: any[]) => void) | null = null;
  let observed = false;

  class FakeMutationObserver {
    constructor(cb: (records?: any[]) => void) {
      observerCb = cb;
    }
    observe() {
      observed = true;
    }
    disconnect() {}
  }

  const doc: any = {
    title: 'Phase 3 Fixture',
    documentElement: { nodeType: 1 },
    body: opts.body ?? { nodeType: 1, innerText: 'Fixture' },
    activeElement: opts.activeElement ?? null,
    elementFromPoint: opts.elementFromPoint ?? (() => null),
    ...(opts.elementsFromPoint ? { elementsFromPoint: opts.elementsFromPoint } : {}),
    querySelectorAll: opts.querySelectorAll ?? (() => []),
    createTreeWalker: () => ({ nextNode: () => null }),
    createRange: () => null,
    getElementById: () => null,
  };

  const win: any = {
    location: { href: 'https://example.test/page' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: opts.getComputedStyle ?? (() => ({ pointerEvents: 'auto', display: 'block', visibility: 'visible', opacity: '1' })),
    domCompressor: {
      getElement: opts.getElement ?? (() => null),
      extractPageText: () => String(doc.body?.innerText || ''),
    },
  };

  const origMO = (globalThis as any).MutationObserver;
  (globalThis as any).MutationObserver = FakeMutationObserver;
  try {
    new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, {
      runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } },
    });
  } finally {
    if (origMO === undefined) delete (globalThis as any).MutationObserver;
    else (globalThis as any).MutationObserver = origMO;
  }

  return {
    win,
    doc,
    observed,
    fireMutations: (records?: any[]) => observerCb?.(records),
    dispatch: (action: string, payload?: any): Promise<any> =>
      new Promise((resolve) => listener({ action, payload }, {}, resolve)),
  };
}

test('MutationObserver ignores Tark UI, SVGAnimatedString className, and highlight batches while counting real DOM changes', () => {
  const fix = setupContentFixture();
  assert.equal(fix.observed, true);
  assert.equal(fix.win.__tark_mutations, 0);

  const tarkContainer = { nodeType: 1, id: 'tark-cursor-container', className: '', parentNode: null };
  const svgIcon = {
    nodeType: 1,
    id: '',
    className: { baseVal: 'tark-icon' },
    getAttribute: (name: string) => (name === 'class' ? 'tark-icon' : null),
    parentNode: tarkContainer,
  };
  const buttonEl = { nodeType: 1, id: 'save-btn', className: 'btn', getAttribute: () => null, parentNode: null };

  fix.fireMutations([
    { type: 'childList', target: fix.doc.body, addedNodes: [tarkContainer, svgIcon], removedNodes: [] },
    { type: 'attributes', target: buttonEl, attributeName: 'data-tark-highlight' },
    { type: 'attributes', target: buttonEl, attributeName: 'style' },
  ]);
  assert.equal(fix.win.__tark_mutations, 0, 'Tark UI and highlight-batch styles must not bump __tark_mutations');

  fix.fireMutations([{ type: 'attributes', target: buttonEl, attributeName: 'style' }]);
  assert.equal(fix.win.__tark_mutations, 1, 'real page style mutations on the same element must still count');

  const realSpan = { nodeType: 1, id: 'toast', className: 'banner', getAttribute: () => null, parentNode: null };
  fix.fireMutations([{ type: 'childList', target: fix.doc.body, addedNodes: [realSpan], removedNodes: [] }]);
  assert.equal(fix.win.__tark_mutations, 2);

  const starkButton = { nodeType: 1, id: 'stark', className: 'stark-button', getAttribute: () => null, parentNode: null };
  fix.fireMutations([{ type: 'childList', target: fix.doc.body, addedNodes: [starkButton], removedNodes: [] }]);
  assert.equal(fix.win.__tark_mutations, 3, 'website classes starting with stark- must not be treated as Tark UI');

  const tarkBadge = { nodeType: 1, id: '', className: 'foo tark-badge', getAttribute: () => null, parentNode: null };
  fix.fireMutations([{ type: 'childList', target: fix.doc.body, addedNodes: [tarkBadge], removedNodes: [] }]);
  assert.equal(fix.win.__tark_mutations, 3, 'Tark UI class tokens must still be ignored');
});

test('clearActiveHighlights cancels pending timers, restores original styles, and tolerates plain mocks', async () => {
  const plainMock: any = { style: { outline: '1px solid blue', outlineOffset: '0px', transition: 'all 0.2s' } };
  highlightElement(plainMock);
  assert.equal(plainMock.style.outline, '3px solid #ff7a00');
  clearActiveHighlights();
  assert.equal(plainMock.style.outline, '1px solid blue');

  const attrs = new Map<string, string>();
  const domEl: any = {
    style: { outline: '', outlineOffset: '', transition: '' },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
  };
  highlightElement(domEl);
  assert.ok(attrs.has('data-tark-highlight'));
  assert.equal(domEl.style.outline, '3px solid #ff7a00');

  const executor = new ActionExecutor({
    getElementById: () => null,
    querySelectorAll: () => [],
  } as any, {} as any);
  executor.hideAgentUi([]);
  assert.equal(domEl.style.outline, '');
  assert.equal(attrs.has('data-tark-highlight'), false);
});

test('VERIFY_CLICK_POINT accepts same-parent icon, pierces non-blocking tooltip into shadow password/bot check, and keeps security strict', async () => {
  const parentBtn: any = {
    nodeType: 1,
    tagName: 'BUTTON',
    id: 'copy',
    className: '',
    innerText: 'Copy',
    contains: (n: any) => n === siblingIcon,
    closest: (sel: string) => (sel.includes('button') ? parentBtn : null),
    getAttribute: () => null,
  };
  const siblingIcon: any = {
    nodeType: 1,
    tagName: 'SPAN',
    id: '',
    className: 'icon',
    innerText: '',
    contains: () => false,
    closest: (sel: string) => (sel.includes('button') ? parentBtn : null),
    getAttribute: () => null,
  };
  const targetIcon: any = {
    nodeType: 1,
    tagName: 'SVG',
    id: '',
    className: '',
    contains: () => false,
    closest: (sel: string) => (sel.includes('button') ? parentBtn : null),
    getAttribute: () => null,
  };

  const shadowPass: any = {
    nodeType: 1,
    tagName: 'INPUT',
    id: 'pwd',
    type: 'password',
    getAttribute: (k: string) => (k === 'type' ? 'password' : null),
    closest: () => null,
  };
  const shadowHost: any = {
    nodeType: 1,
    tagName: 'MY-LOGIN',
    shadowRoot: { elementFromPoint: () => shadowPass },
    getAttribute: () => null,
    closest: () => null,
  };
  const nonBlockingTip: any = {
    nodeType: 1,
    tagName: 'DIV',
    innerText: 'Tooltip help',
    getAttribute: (k: string) => (k === 'role' ? 'tooltip' : null),
    closest: (sel: string) => (sel === '[role="tooltip"]' ? nonBlockingTip : null),
    querySelector: () => null,
  };
  const botTip: any = {
    nodeType: 1,
    tagName: 'DIV',
    innerText: 'Verify you are human',
    getAttribute: (k: string) => (k === 'role' ? 'tooltip' : null),
    closest: (sel: string) => (sel === '[role="tooltip"]' ? botTip : null),
    querySelector: () => null,
  };

  let mode: 'sibling' | 'tooltip-shadow-pass' | 'bot-tip' = 'sibling';
  const fix = setupContentFixture({
    getElement: () => targetIcon,
    elementFromPoint: () => (mode === 'sibling' ? siblingIcon : mode === 'tooltip-shadow-pass' ? nonBlockingTip : botTip),
    elementsFromPoint: () => (mode === 'tooltip-shadow-pass' ? [nonBlockingTip, shadowHost] : [botTip, parentBtn]),
  });

  const sibRes = await fix.dispatch('VERIFY_CLICK_POINT', { x: 10, y: 10, element_id: 1 });
  assert.equal(sibRes.withinTarget, true, 'sibling child inside same interactive button must pass withinTarget');

  mode = 'tooltip-shadow-pass';
  const secRes = await fix.dispatch('VERIFY_CLICK_POINT', { x: 20, y: 20 });
  assert.equal(secRes.fieldKind, 'password', 'tooltip over shadow password host must descend shadowRoot and keep SEC-6 masked refusal');

  mode = 'bot-tip';
  const botRes = await fix.dispatch('VERIFY_CLICK_POINT', { x: 30, y: 30 });
  assert.match(botRes.what, /Verify you are human/, 'bot-check text on overlaid tooltip must stay visible in what');
});

test('layoutParts uses 16px grid to ignore minor shifts and ignores ephemeral tooltips while catching real moves', async () => {
  const mkBtn = (left: number, role = 'button') => ({
    nodeType: 1,
    tagName: 'BUTTON',
    id: '',
    className: '',
    offsetParent: {},
    offsetWidth: 80,
    offsetHeight: 30,
    innerText: 'Run',
    getAttribute: (k: string) => (k === 'role' ? role : null),
    closest: (sel: string) => (sel.includes(role) ? {} : null),
    getBoundingClientRect: () => ({ left, top: 40, width: 80, height: 30, right: left + 80, bottom: 70 }),
  });

  let xPos = 98;
  let showTooltip = false;
  const fix = setupContentFixture({
    querySelectorAll: () => (showTooltip ? [mkBtn(xPos), mkBtn(300, 'tooltip')] : [mkBtn(xPos)]),
  });

  const s1 = (await fix.dispatch('GET_PAGE_SIG')).data;
  xPos = 102;
  showTooltip = true;
  const s2 = (await fix.dispatch('GET_PAGE_SIG')).data;
  assert.equal(s1.layoutHash, s2.layoutHash, '4px jitter and role=tooltip should keep layoutHash stable');

  xPos = 220;
  const s3 = (await fix.dispatch('GET_PAGE_SIG')).data;
  assert.notEqual(s1.layoutHash, s3.layoutHash, '120px control shift must change layoutHash');
});

test('visibleTextLines and EFFECT_PROBE detect shadow DOM + checkbox toggle while keeping SEC-1 password redaction strict', async () => {
  const makeWalkableDom = () => {
    const checkbox: any = {
      nodeType: 1,
      tagName: 'INPUT',
      id: 'todo-1',
      type: 'checkbox',
      checked: false,
      value: 'on',
      disabled: false,
      readOnly: false,
      isContentEditable: false,
      getAttribute: (k: string) => (k === 'type' ? 'checkbox' : k === 'aria-label' ? 'Buy milk' : null),
      closest: () => null,
      labels: null,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 16, height: 16, right: 26, bottom: 36 }),
    };
    const pwdInput: any = {
      nodeType: 1,
      tagName: 'INPUT',
      id: 'pw',
      type: 'password',
      value: 'SuperSecret99!',
      disabled: false,
      readOnly: false,
      isContentEditable: false,
      getAttribute: (k: string) => (k === 'type' ? 'password' : null),
      closest: () => null,
      labels: null,
      getBoundingClientRect: () => ({ left: 10, top: 60, width: 150, height: 24, right: 160, bottom: 84 }),
    };
    let shadowCountText = '1 item';
    const shadowTextNode: any = {
      nodeType: 3,
      get nodeValue() { return shadowCountText; },
      parentElement: null,
      parentNode: null,
    };
    const shadowRoot: any = {
      nodeType: 11,
      host: null,
      nodes: [shadowTextNode],
    };
    shadowTextNode.parentNode = shadowRoot;
    const shadowHost: any = {
      nodeType: 1,
      tagName: 'DIV',
      id: 'host',
      className: '',
      shadowRoot,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }),
    };
    shadowRoot.host = shadowHost;
    const body: any = {
      nodeType: 1,
      tagName: 'BODY',
      id: '',
      className: '',
      innerText: 'Todo',
      nodes: [checkbox, pwdInput, shadowHost],
      getAttribute: () => null,
    };

    const doc: any = {
      title: 'Probe Test',
      documentElement: { nodeType: 1 },
      body,
      activeElement: checkbox,
      querySelectorAll: () => [],
      createTreeWalker: (root: any) => {
        const list = root.nodes || [];
        let i = 0;
        return { nextNode: () => (i < list.length ? list[i++] : null) };
      },
      createRange: () => ({
        selectNodeContents: () => {},
        getBoundingClientRect: () => ({ left: 10, top: 80, width: 100, height: 20, right: 110, bottom: 100 }),
      }),
      getElementById: () => null,
    };
    const win: any = {
      location: { href: 'https://app.test/' },
      scrollX: 0,
      scrollY: 0,
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: (el: any) => (el === checkbox ? { display: 'block', visibility: 'visible', opacity: '0' } : { display: 'block', visibility: 'visible', opacity: '1' }),
    };
    let listener: any = null;
    new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, {
      runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } },
    });
    return {
      dispatch: (action: string) => new Promise<any>((r) => listener({ action }, {}, r)),
      toggleCheckbox: () => { checkbox.checked = true; },
      changeShadowText: (t: string) => { shadowCountText = t; },
      clearFocus: () => { doc.activeElement = null; },
    };
  };

  const dom = makeWalkableDom();
  await dom.dispatch('EFFECT_PROBE_BEGIN');
  dom.toggleCheckbox();
  const checkedProbe = await dom.dispatch('EFFECT_PROBE_END');
  assert.equal(checkedProbe.effect, 'value_set');
  assert.ok(!JSON.stringify(checkedProbe).includes('SuperSecret99!'), 'SEC-1: masked password value must never leak into probe diff');
  assert.match(checkedProbe.detail.added, /checked/);

  dom.clearFocus();
  await dom.dispatch('EFFECT_PROBE_BEGIN');
  dom.changeShadowText('2 items');
  const shadowProbe = await dom.dispatch('EFFECT_PROBE_END');
  assert.equal(shadowProbe.effect, 'dom_changed', 'direct ShadowRoot text node change must promote effect to dom_changed');
  assert.match(shadowProbe.detail.added, /2 items/);
});

test('TarkMCPServer: child-tab observation uses child tab state and takeScreenshot shotKey reflects layoutHash', async (t) => {
  let layout = 'layout-A';
  const tabsList = [
    { id: 101, url: 'https://parent.test/', title: 'Parent', windowId: 1, active: false },
    { id: 202, url: 'https://child.test/detail', title: 'Child\nSpoiler', windowId: 1, active: true },
  ];
  const fc = fakeChrome({
    tabs: { list: tabsList },
    tabGroups: true,
    debugger: {
      commands: {
        'Emulation.setFocusEmulationEnabled': {},
        'Page.enable': {},
        'Page.getLayoutMetrics': {
          cssLayoutViewport: { clientWidth: 1200, clientHeight: 800 },
          cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1200, clientHeight: 800, scale: 1 },
          contentSize: { width: 1200, height: 800 },
        },
        'Page.captureScreenshot': () => ({ data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=' }),
        'Input.dispatchMouseEvent': {},
      },
    },
    scripting: {
      executeScript: () => [{
        result: { width: 1, height: 1, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 }
      }],
    },
    dom: {
      101: {
        GET_DOM_SNAPSHOT: () => ({ success: true, docId: 'd1', data: { pageText: 'Parent', elementsText: '[1] a "Open child"', elementInfo: { 1: { tag: 'a', text: 'Open child' } }, refs: [1] } }),
        GET_PAGE_SIG: () => ({ success: true, data: { url: 'https://parent.test/', title: 'Parent', interactiveHash: 'ih', textHash: 'th', layoutHash: layout, scrollY: 0, priceHits: 0, visibleWords: [] } }),
        ELEMENT_SECURITY: () => ({ success: true, tag: 'a', isSubmitControl: false, formHasMaskedField: false, formTarget: {} }),
        RESOLVE_ELEMENT_POINT: () => ({ success: true, point: { x: 40, y: 40 }, tag: 'a', text: 'Open child' }),
        VERIFY_CLICK_POINT: () => ({ success: true, what: 'a "Open child"', hitTag: 'a', withinTarget: true }),
        EFFECT_PROBE_BEGIN: () => ({ success: true, baseline: { url: 'https://parent.test/', focus: null } }),
        EFFECT_PROBE_END: () => ({ success: true, effect: 'none', detail: { base: true, url: 'https://parent.test/', urlChanged: false, focus: null, focusChanged: false, scroll: { x: 0, y: 0 }, scrollChanged: false, container: null, textHash: 'th', textChanged: false, added: '', removed: '', changedChars: 0 } }),
        SHOW_CLICK_ANIMATION: () => ({ success: true }),
        WAIT_DOM_QUIET: () => ({ success: true, quiet: true }),
        HIDE_AGENT_UI: () => ({ success: true }),
        CHECK_AGENT_UI: () => ({ success: true }),
        SHOW_AGENT_UI: () => ({ success: true }),
      },
      202: {
        GET_DOM_SNAPSHOT: () => ({ success: true, docId: 'd2', data: { pageText: 'Child page body', elementsText: '', elementInfo: {}, refs: [] } }),
        GET_PAGE_SIG: () => ({ success: true, data: { url: 'https://child.test/detail', title: 'Child', interactiveHash: 'ih2', textHash: 'th2', layoutHash: layout, scrollY: 0, priceHits: 0, visibleWords: [] } }),
        HIDE_AGENT_UI: () => ({ success: true }),
        CHECK_AGENT_UI: () => ({ success: true }),
        SHOW_AGENT_UI: () => ({ success: true }),
      },
    },
  });
  const restore = fc.install();
  t.after(async () => {
    await cdp.detachAll();
    restore();
  });

  const server = new TarkMCPServer();
  const runtime: any = {
    threadId: '101',
    ownerTabId: 101,
    bootId: 'b1',
    control: { pauseRequested: false, stopRequested: false, stepSignal: () => new AbortController().signal, abortStep: () => {}, isUserAbort: () => false, snapshot: () => ({ pauseRequested: false, stopRequested: false }) },
    tabs: { activeTabId: 101, ownerTabId: 101 },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: async () => ({}),
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    consumeChildTab: () => ({ ready: Promise.resolve(202) }),
    browser: {
      tabInfo: async (id: number) => tabsList.find((x) => x.id === id) ?? null,
      waitForTabComplete: async () => {},
      waitDomQuiet: async () => {},
      isTabInScope: async () => true,
    },
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} },
  };

  server.setRuntime(runtime);
  await server.callTool('get_page_elements', {});
  const clickRes = await server.callTool('click', { element_id: 1 });
  assert.match(clickRes.text, /Observation: switched to new tab \[202\]/);
  assert.doesNotMatch(clickRes.text, /nothing in view changed/);
  assert.doesNotMatch(clickRes.text, /Child\nSpoiler/);
  assert.ok(clickRes.image, 'child-tab arrival automatically attaches a fresh screenshot');
  assert.match(clickRes.text, /A fresh screenshot of this tab is attached/);

  const shot1 = await server.callTool('take_screenshot', {});
  assert.equal(shot1.text.includes(SAME_PICTURE_NOTE), true, 'manual screenshot right after child-tab auto-screenshot matches layout-A');
  layout = 'layout-B';
  const shot2 = await server.callTool('take_screenshot', {});
  assert.equal(shot2.text.includes(SAME_PICTURE_NOTE), false, 'layoutHash change must clear SAME_PICTURE_NOTE');
});

test('ProgressTracker detects A-B-A-B oscillation without breaking advancing reads, handles 4 waits and hover hints', () => {
  const tracker = new ProgressTracker();
  tracker.record('click', { element_id: 1 }, 'Clicked element [1]\nObservation: text in view changed (+"Tab A")');
  tracker.record('click', { element_id: 2 }, 'Clicked element [2]\nObservation: text in view changed (+"Tab B")');
  tracker.record('click', { element_id: 1 }, 'Clicked element [1]\nObservation: text in view changed (+"Tab A")');
  const osc = tracker.record('click', { element_id: 2 }, 'Clicked element [2]\nObservation: text in view changed (+"Tab B")');
  assert.match(osc.hint || '', /Hint \(oscillating\):.*alternated between click and click/);
  assert.ok(tracker.stepsSinceProgress > 0, 'oscillation must not reset stepsSinceProgress');

  const adv = new ProgressTracker();
  adv.record('wait', { amount: 2 }, 'Waited 2s');
  adv.record('read_page', {}, 'Page text v1');
  adv.record('wait', { amount: 2 }, 'Waited 2s');
  const okRead = adv.record('read_page', {}, 'Page text v2');
  assert.equal(okRead.hint, null, 'advancing wait+read must never be flagged as oscillation');

  const waits = new ProgressTracker();
  for (let i = 0; i < 3; i++) {
    assert.equal(waits.record('wait', { amount: 2 }, 'Waited 2s').hint, null);
  }
  const fourthWait = waits.record('wait', { amount: 2 }, 'Waited 2s');
  assert.match(fourthWait.hint || '', /Waiting did not change the page/);
  assert.equal(fourthWait.noProgressInWindow, 0, 'consecutive wait hint keeps noProgressInWindow at 0');

  assert.match(repeatHint('hover', 2), /Hovering there revealed nothing new/);
});

test('VERIFY_CLICK_POINT and RESOLVE_ELEMENT_POINT pierce non-role floating tooltips onto submit controls while blocking dropdowns and wrappers', async () => {
  const submitBtn: any = {
    nodeType: 1,
    tagName: 'BUTTON',
    id: 'submit-btn',
    type: 'submit',
    innerText: 'Submit',
    contains: () => false,
    closest: (sel: string) => (sel.includes('button') ? submitBtn : null),
    getAttribute: (k: string) => (k === 'type' ? 'submit' : null),
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 80, height: 30, right: 180, bottom: 130 }),
  };
  const dataTip: any = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'hover-hint',
    className: 'floating-box',
    innerText: 'Ctrl+Enter to submit',
    parentElement: null,
    contains: () => false,
    closest: (sel: string) => (sel.includes('[data-tooltip]') ? dataTip : null),
    querySelector: () => null,
    getAttribute: (k: string) => (k === 'data-tooltip' ? 'true' : k === 'class' ? 'floating-box' : null),
  };
  const classTipChild: any = {
    nodeType: 1,
    tagName: 'SPAN',
    className: '',
    innerText: 'Submit solution',
    getAttribute: () => null,
    closest: () => null,
    querySelector: () => null,
  };
  const classTipBox: any = {
    nodeType: 1,
    tagName: 'DIV',
    id: '',
    className: 'tooltip-content',
    innerText: 'Submit solution',
    style: { position: 'absolute' },
    parentElement: null,
    closest: () => null,
    querySelector: () => null,
    getAttribute: (k: string) => (k === 'class' ? 'tooltip-content' : null),
  };
  classTipChild.parentElement = classTipBox;
  const radixMenuItem: any = { nodeType: 1, tagName: 'DIV', getAttribute: (k: string) => (k === 'role' ? 'menuitem' : null) };
  const radixPopover: any = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'menu-pop',
    className: '',
    innerText: 'Option 1',
    parentElement: null,
    closest: (sel: string) => (sel.includes('[data-radix-popper-content-wrapper]') ? radixPopover : null),
    querySelector: (sel: string) => (sel.includes('[role="menuitem"]') ? radixMenuItem : null),
    getAttribute: (k: string) => (k === 'data-radix-popper-content-wrapper' ? '' : null),
  };
  const wrapperTrigger: any = {
    nodeType: 1,
    tagName: 'DIV',
    id: '',
    className: 'has-tooltip',
    innerText: 'Trigger',
    style: { position: 'relative' },
    parentElement: null,
    closest: () => null,
    querySelector: () => null,
    getAttribute: (k: string) => (k === 'role' ? 'button' : k === 'class' ? 'has-tooltip' : null),
  };

  let hitNode: any = dataTip;
  let stackNodes: any[] = [dataTip, submitBtn];
  const fix = setupContentFixture({
    getElement: (id: any) => (id === 1 ? submitBtn : null),
    elementFromPoint: () => hitNode,
    elementsFromPoint: () => stackNodes,
    getComputedStyle: (el: any) => ({
      pointerEvents: 'auto',
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      position: el?.style?.position || 'fixed',
    }),
  });

  const resData = await fix.dispatch('VERIFY_CLICK_POINT', { x: 120, y: 110, element_id: 1 });
  assert.equal(resData.withinTarget, true, 'data-tooltip overlay should pierce to target submit button');
  assert.equal(resData.hitTag, 'button');

  const resolveData = await fix.dispatch('RESOLVE_ELEMENT_POINT', { element_id: 1 });
  assert.equal(resolveData.success, true, 'RESOLVE_ELEMENT_POINT must also pierce non-blocking tooltip');

  hitNode = classTipChild;
  stackNodes = [classTipChild, classTipBox, submitBtn];
  const resClass = await fix.dispatch('VERIFY_CLICK_POINT', { x: 120, y: 110, element_id: 1 });
  assert.equal(resClass.withinTarget, true, 'floating .tooltip-content child should pierce to submit button');

  hitNode = radixPopover;
  stackNodes = [radixPopover, submitBtn];
  const resMenu = await fix.dispatch('VERIFY_CLICK_POINT', { x: 120, y: 110, element_id: 1 });
  assert.equal(resMenu.withinTarget, false, 'interactive radix menu popover must never be pierced');

  hitNode = wrapperTrigger;
  stackNodes = [wrapperTrigger, submitBtn];
  const resWrapper = await fix.dispatch('VERIFY_CLICK_POINT', { x: 120, y: 110, element_id: 1 });
  assert.equal(resWrapper.withinTarget, false, 'has-tooltip interactive button wrapper must never be pierced');
});

test('visibleTextLines supplemental portal pass appends late alert/dialog text after body cap without duplicating early alerts', async () => {
  const mkRect = () => ({ left: 10, top: 10, right: 200, bottom: 30, width: 190, height: 20 });
  const textNodes: any[] = [];
  for (let i = 0; i < 1205; i++) {
    const p: any = { nodeType: 1, tagName: 'P', getAttribute: () => null, closest: () => null, contains: () => false, getBoundingClientRect: mkRect };
    textNodes.push({ nodeType: 3, nodeValue: `Line ${i}`, parentElement: p });
  }
  const lateAlertText = { nodeType: 3, nodeValue: 'Accepted submission 100%', parentElement: null as any };
  const lateAlert: any = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'late-alert',
    getAttribute: (k: string) => (k === 'role' ? 'alert' : null),
    closest: () => null,
    contains: (n: any) => n === lateAlertText,
    getBoundingClientRect: mkRect,
  };
  lateAlertText.parentElement = lateAlert;
  let mainBodyNodes: any[] = [...textNodes];
  let overlayNodes: any[] = [];

  let listener: any = null;
  class FakeMO { observe() {} disconnect() {} }
  const makeWalker = (nodes: any[]) => {
    let idx = 0;
    return { nextNode: () => (idx < nodes.length ? nodes[idx++] : null) };
  };
  const doc: any = {
    title: 'Cap Test',
    documentElement: { nodeType: 1 },
    body: { nodeType: 1, innerText: 'x', contains: () => true },
    activeElement: null,
    elementFromPoint: () => null,
    querySelectorAll: (sel: string) => (sel.includes('[role="alert"]') ? overlayNodes : []),
    createTreeWalker: (root: any) => makeWalker(root === lateAlert ? [lateAlertText] : mainBodyNodes),
    createRange: () => ({ selectNodeContents: () => {}, getBoundingClientRect: mkRect }),
    getElementById: () => null,
  };
  const win: any = {
    location: { href: 'https://example.test/' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ pointerEvents: 'auto', display: 'block', visibility: 'visible', opacity: '1' }),
    domCompressor: { getElement: () => null, extractPageText: () => 'x' },
  };
  const origMO = (globalThis as any).MutationObserver;
  (globalThis as any).MutationObserver = FakeMO;
  try {
    new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, {
      runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } },
    });
  } finally {
    if (origMO === undefined) delete (globalThis as any).MutationObserver;
    else (globalThis as any).MutationObserver = origMO;
  }

  await new Promise((resolve) => listener({ action: 'EFFECT_PROBE_BEGIN' }, {}, resolve));
  mainBodyNodes = [...textNodes, lateAlert, lateAlertText];
  overlayNodes = [lateAlert];
  const end: any = await new Promise((resolve) => listener({ action: 'EFFECT_PROBE_END' }, {}, resolve));
  assert.ok(end.detail.added.includes('Accepted submission 100%'), `late alert must survive MAX_LINES cap, got: ${end.detail.added}`);
});
