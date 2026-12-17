import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DOMCompressor } from '../../src/content/domCompressor.ts';
import { findInteractiveElements, INTERACTIVE_SELECTOR, isVisible } from '../../src/content/snapshot.ts';
import { visibleText } from '../../src/content/pageText.ts';
import { readableText } from '../../src/content/actions.ts';
import { TarkMCPServer } from '../../src/background/mcp/server.ts';
import type { RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import { withGlobals } from '../helpers/contentGlobals.ts';

const CONTENT_SRC = fs.readFileSync(new URL('../../content/content.js', import.meta.url), 'utf8');

function makeNode(opts: {
  tag: string;
  attrs?: Record<string, string>;
  text?: string;
  value?: string;
  rect?: { width: number; height: number; top?: number; left?: number };
  opacity?: string;
  display?: string;
  visibility?: string;
  pointerEvents?: string;
  checkOpacityTrue?: boolean;
  checkOpacityFalse?: boolean;
  labels?: Array<unknown>;
  options?: Array<{ textContent: string }>;
  selectedIndex?: number;
}) {
  const attrs = opts.attrs ?? {};
  const rect = {
    width: opts.rect?.width ?? 100,
    height: opts.rect?.height ?? 24,
    top: opts.rect?.top ?? 10,
    left: opts.rect?.left ?? 10,
    bottom: (opts.rect?.top ?? 10) + (opts.rect?.height ?? 24),
    right: (opts.rect?.left ?? 10) + (opts.rect?.width ?? 100),
  };
  const node: any = {
    tagName: opts.tag.toUpperCase(),
    nodeType: 1,
    id: attrs.id ?? '',
    type: attrs.type ?? '',
    value: opts.value ?? '',
    innerText: opts.text ?? '',
    textContent: opts.text ?? '',
    isConnected: true,
    children: [] as Array<any>,
    childNodes: opts.text ? [{ nodeType: 3, textContent: opts.text }] : ([] as Array<any>),
    parentElement: null as any,
    parentNode: null as any,
    previousElementSibling: null as any,
    nextElementSibling: null as any,
    shadowRoot: null as any,
    ownerDocument: null as any,
    labels: opts.labels ?? null,
    options: opts.options,
    selectedIndex: opts.selectedIndex,
    style: {
      opacity: opts.opacity ?? '1',
      display: opts.display ?? 'block',
      visibility: opts.visibility ?? 'visible',
      pointerEvents: opts.pointerEvents ?? 'auto',
    },
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    setAttribute: (name: string, val: string) => { attrs[name] = val; },
    getBoundingClientRect: () => rect,
    checkVisibility: (checkOpts?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => {
      if (checkOpts?.checkOpacity === false) return opts.checkOpacityFalse ?? node.style.display !== 'none';
      return opts.checkOpacityTrue ?? (node.style.display !== 'none' && node.style.opacity !== '0');
    },
    getRootNode: () => node._root ?? node.ownerDocument,
    closest: (sel: string) => {
      for (let cur: any = node; cur; cur = cur.parentElement) {
        if (sel.split(',').some((s) => s.trim() === (cur.tagName || '').toLowerCase())) return cur;
      }
      return null;
    },
    querySelector: () => null,
    querySelectorAll: (sel: string) => {
      const out: Array<any> = [];
      const walk = (n: any) => {
        for (const c of n.children || []) {
          if (matchesSimpleSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(node);
      return out;
    },
    add(...kids: Array<any>) {
      for (const k of kids) {
        const prev = node.children.at(-1) ?? null;
        if (prev) prev.nextElementSibling = k;
        k.previousElementSibling = prev;
        k.parentElement = node;
        k.parentNode = node;
        node.children.push(k);
        node.childNodes.push(k);
      }
      return node;
    },
    attachShadow(...kids: Array<any>) {
      const root: any = {
        host: node,
        children: kids,
        childNodes: kids,
        getElementById: (id: string) => {
          const stack = [...kids];
          while (stack.length) {
            const cur = stack.shift();
            if (cur.id === id) return cur;
            stack.push(...(cur.children || []));
          }
          return null;
        },
        querySelectorAll: (sel: string) => {
          const out: Array<any> = [];
          const walk = (list: Array<any>) => {
            for (const c of list) {
              if (matchesSimpleSelector(c, sel)) out.push(c);
              walk(c.children || []);
            }
          };
          walk(kids);
          return out;
        },
      };
      for (const k of kids) {
        k.parentNode = root;
        const setRoot = (n: any) => {
          n._root = root;
          for (const c of n.children || []) setRoot(c);
        };
        setRoot(k);
      }
      node.shadowRoot = root;
      return node;
    },
  };
  return node;
}

function matchesSimpleSelector(el: any, selector: string): boolean {
  return selector.split(',').some((raw) => {
    const s = raw.trim();
    if (!s) return false;
    if (s === '*') return true;
    if (s === 'a[href]') return el.tagName === 'A' && el.getAttribute('href') !== null;
    if (s === 'input:not([type="hidden"])') return el.tagName === 'INPUT' && el.getAttribute('type') !== 'hidden';
    if (s === 'input[type="checkbox"], input[type="radio"]' || s === 'input[type="checkbox"]' || s === 'input[type="radio"]') {
      return el.tagName === 'INPUT' && (el.getAttribute('type') === 'checkbox' || el.getAttribute('type') === 'radio');
    }
    const attrEq = /^\[([a-z-]+)="([^"]*)"\]$/i.exec(s);
    if (attrEq) return el.getAttribute(attrEq[1]) === attrEq[2];
    const attrHas = /^\[([a-z-]+)\]$/i.exec(s);
    if (attrHas) return el.getAttribute(attrHas[1]) !== null;
    if (s === 'details > summary') return el.tagName === 'SUMMARY' && el.parentElement?.tagName === 'DETAILS';
    return el.tagName.toLowerCase() === s.toLowerCase();
  });
}

function makeDoc(body: any, title = 'Page') {
  const setOwners = (n: any, doc: any) => {
    n.ownerDocument = doc;
    for (const c of n.children || []) setOwners(c, doc);
    if (n.shadowRoot) {
      for (const c of n.shadowRoot.children || []) setOwners(c, doc);
    }
  };
  const doc: any = {
    title,
    contentType: 'text/html',
    documentElement: { scrollHeight: 1200 },
    body,
    querySelector: () => null,
    querySelectorAll: (sel: string) => {
      const out: Array<any> = [];
      const walk = (n: any) => {
        for (const c of n.children || []) {
          if (matchesSimpleSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(body);
      return out;
    },
    getElementById: (id: string) => {
      const stack = [...(body.children || [])];
      while (stack.length) {
        const cur = stack.shift();
        if (cur.id === id) return cur;
        stack.push(...(cur.children || []));
      }
      return null;
    },
    contains: (target: any) => {
      const stack = [body];
      while (stack.length) {
        const cur = stack.shift();
        if (cur === target) return true;
        stack.push(...(cur.children || []));
      }
      return false;
    },
  };
  setOwners(body, doc);
  return doc;
}

test('maxElements: 0 leaves elementMap, counter, elements and foundElements untouched and returns empty elementInfo on wire', async () => {
  const btn = makeNode({ tag: 'button', text: 'Save', attrs: { id: 'save' } });
  const extra = makeNode({ tag: 'button', text: 'Extra', attrs: { id: 'extra' } });
  const body = makeNode({ tag: 'body' }).add(btn, extra);
  const doc = makeDoc(body, 'Editor');
  const win: any = {
    location: { href: 'https://app.test/', hostname: 'app.test' },
    innerWidth: 1200,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: (el: any) => el.style,
    addEventListener: () => {},
  };
  const compressor = new DOMCompressor();
  let listener: any = null;
  const chromeMock = { runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } } };

  withGlobals({ window: win, document: doc, Node: { ELEMENT_NODE: 1 }, CSS: { escape: (s: string) => s } }, () => {
    const snap = compressor.getSnapshot({ maxElements: 1 });
    assert.equal(snap.elements.length, 1);
    const found = compressor.findElements('Extra');
    assert.equal(found.matches[0].id, 2);

    const textOnly = compressor.getSnapshot({ maxElements: 0 });
    assert.equal(textOnly.elementCount, 0);
    assert.deepEqual(textOnly.elements, []);
    assert.deepEqual(textOnly.elementInfo, {});
    assert.equal(compressor.getElement(1), btn, 'element [1] must survive maxElements: 0');
    assert.equal(compressor.getElement(2), extra, 'found element [2] must survive maxElements: 0');
    assert.equal(compressor.counter, 1);
  });

  win.domCompressor = compressor;
  new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, chromeMock);
  const wireResp: any = await withGlobals({ window: win, document: doc }, () =>
    new Promise((resolve) => { listener({ action: 'GET_DOM_SNAPSHOT', payload: { maxElements: 0 } }, {}, resolve); })
  );
  assert.equal(wireResp.success, true);
  assert.deepEqual(wireResp.data.elementInfo, {}, 'wire response must not leak preserved elementInfo');
  assert.equal(compressor.getElement(1), btn);
});

test('TarkMCPServer tracks docId across get_page_elements & find and preserves surviving foundElements lines only on same docId', async (t) => {
  const sentPayloads: Array<any> = [];
  let currentDocId = 'doc-A';
  const fc = fakeChrome({
    tabs: { list: [{ id: 10, url: 'https://app.test/', title: 'App', windowId: 1 }] },
    dom: {
      10: {
        GET_DOM_SNAPSHOT: () => ({
          success: true,
          docId: currentDocId,
          data: {
            url: 'https://app.test/',
            title: 'App',
            elementsText: '[1] button "Main"',
            elements: [{ id: 1, formatted: '[1] button "Main"', locator: { attrs: {} } }],
            refs: currentDocId === 'doc-A' ? [1, 2] : [1],
            elementInfo: { 1: { role: 'button', label: 'Main' } },
          },
        }),
        ELEMENT_SECURITY: (msg: any) => {
          sentPayloads.push({ action: 'ELEMENT_SECURITY', payload: msg.payload });
          return { success: true, role: 'button', label: 'Found' };
        },
        RESOLVE_ELEMENT_POINT: (msg: any) => {
          sentPayloads.push({ action: 'RESOLVE_ELEMENT_POINT', payload: msg.payload });
          return { success: true, point: { x: 20, y: 20 }, tag: 'button' };
        },
        EFFECT_PROBE_BEGIN: () => ({ success: true }),
        EFFECT_PROBE_END: () => ({ success: true, effect: 'dom_changed', detail: { base: true, focusChanged: false, textChanged: true, scrollChanged: false, urlChanged: false, changedChars: 5 } }),
        SHOW_CLICK_ANIMATION: () => ({ success: true }),
        VERIFY_CLICK_POINT: () => ({ success: true, withinTarget: true }),
        WAIT_DOM_QUIET: () => ({ success: true }),
        EXECUTE_ACTION: (msg: any) => {
          if (msg.payload?.action === 'find_element') {
            return {
              success: true,
              message: 'FOUND 1 match',
              result: { docId: currentDocId, matches: [{ id: 2, line: '[2] button "Found"', score: 3 }] },
            };
          }
          return { success: true };
        },
      },
    },
    debugger: { commands: { 'Emulation.setFocusEmulationEnabled': {}, 'Input.dispatchMouseEvent': {} } },
    scripting: { executeScript: [{ result: 800 }] },
  });
  const restore = fc.install();
  t.after(restore);

  const server = new TarkMCPServer();
  const rt = {
    threadId: '10',
    ownerTabId: 10,
    bootId: 'b1',
    control: { pauseRequested: false, stopRequested: false, stepSignal: () => new AbortController().signal, abortStep: () => {}, isUserAbort: () => false, snapshot: () => ({ pauseRequested: false, stopRequested: false }) },
    tabs: { activeTabId: 10, ownerTabId: 10 },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: async () => ({}),
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    browser: { tabInfo: async () => ({ url: 'https://app.test/', title: 'App', windowId: 1, groupId: -1, status: 'complete', active: true }), waitForTabComplete: async () => {}, waitDomQuiet: async () => {}, isTabInScope: async () => true },
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} },
  } as unknown as RunRuntime;
  server.setRuntime(rt);

  await server.callTool('get_page_elements', { reason: 'list' });
  await server.callTool('find', { query: 'Found', reason: 'find extra' });
  await server.callTool('get_page_elements', { reason: 'refresh on same doc' });
  assert.equal(server.elementLabel(10, 2), '[2] button "Found"', 'surviving found line is preserved across same-doc snapshot');

  await server.callTool('click', { element_id: 2, reason: 'click found' });
  assert.equal(sentPayloads[0].payload.docId, 'doc-A');
  assert.equal(sentPayloads[1].payload.docId, 'doc-A');

  currentDocId = 'doc-B';
  await server.callTool('find', { query: 'Found', reason: 'find after reload' });
  await server.callTool('get_page_elements', { reason: 'refresh after reload' });
  assert.equal(server.elementLabel(10, 2), '', 'new docId must drop old found lines not in refs');
});

test('isVisible supports opacity:0 controls, excludes pointer-events:none, inert subtrees, and <=2px sr-only controls', () => {
  const opacityCheck = makeNode({ tag: 'input', attrs: { type: 'checkbox' }, opacity: '0', checkOpacityTrue: false, checkOpacityFalse: true });
  const pointerNoneCheck = makeNode({ tag: 'input', attrs: { type: 'checkbox' }, opacity: '0', pointerEvents: 'none', checkOpacityTrue: false, checkOpacityFalse: true });
  const hiddenParent = makeNode({ tag: 'div', opacity: '0', checkOpacityTrue: false, checkOpacityFalse: false });
  const childOfHiddenParent = makeNode({ tag: 'input', attrs: { type: 'checkbox' }, opacity: '0', checkOpacityTrue: false, checkOpacityFalse: true });
  hiddenParent.add(childOfHiddenParent);

  const srOnlyRadio = makeNode({ tag: 'input', attrs: { type: 'radio', id: 'r1' }, rect: { width: 1, height: 1 } });
  const srOnlyLabel = makeNode({ tag: 'label', attrs: { for: 'r1' }, text: 'Option A' });

  const inertContainer = makeNode({ tag: 'div', attrs: { inert: '' } });
  const inertBtn = makeNode({ tag: 'button', text: 'Behind modal' });
  const inertHost = makeNode({ tag: 'x-wrap' }).attachShadow(inertBtn);
  inertContainer.add(inertHost);

  const body = makeNode({ tag: 'body' }).add(opacityCheck, pointerNoneCheck, hiddenParent, srOnlyRadio, srOnlyLabel, inertContainer);
  const doc = makeDoc(body);
  const win: any = { innerWidth: 1200, innerHeight: 800, getComputedStyle: (el: any) => el.style };

  withGlobals({ window: win, document: doc }, () => {
    assert.equal(isVisible(opacityCheck), true, 'opacity:0 interactive checkbox is visible');
    assert.equal(isVisible(pointerNoneCheck), false, 'pointer-events:none opacity:0 checkbox is not clickable directly');
    assert.equal(isVisible(childOfHiddenParent), false, 'opacity:0 child inside opacity:0 parent stays hidden');
    assert.equal(isVisible(srOnlyRadio), false, '1x1 sr-only radio hides so label takes the ID');
    assert.equal(isVisible(inertBtn), false, 'inert ancestor hides shadow descendants too');

    const listed = findInteractiveElements(doc);
    assert.ok(listed.includes(opacityCheck));
    assert.ok(!listed.includes(pointerNoneCheck));
    assert.ok(!listed.includes(srOnlyRadio));
    assert.ok(listed.includes(srOnlyLabel), 'visible label replaces 1x1 sr-only radio');
    assert.ok(!listed.includes(inertBtn));
  });

  assert.match(INTERACTIVE_SELECTOR, /\[contenteditable=""\]/);
  assert.match(INTERACTIVE_SELECTOR, /\[contenteditable="plaintext-only"\]/);
  assert.match(INTERACTIVE_SELECTOR, /\[role="searchbox"\]/);
  assert.match(INTERACTIVE_SELECTOR, /\[role="spinbutton"\]/);
  assert.match(INTERACTIVE_SELECTOR, /\[role="menuitemcheckbox"\]/);
});

test('content.js isAcceptedHit and VERIFY_CLICK_POINT accept a hit inside a label whose control is the target checkbox', async () => {
  const checkbox = makeNode({ tag: 'input', attrs: { type: 'checkbox', id: 'cb1' }, rect: { width: 16, height: 16 } });
  const labelSpan = makeNode({ tag: 'span', text: 'Buy milk' });
  const label = makeNode({ tag: 'label', attrs: { for: 'cb1' } }).add(labelSpan);
  label.control = checkbox;
  labelSpan.closest = (sel: string) => (sel === 'label' ? label : null);
  const body = makeNode({ tag: 'body' }).add(checkbox, label);
  const doc = makeDoc(body);
  doc.elementFromPoint = () => labelSpan;

  let listener: any = null;
  const win: any = {
    location: { href: 'https://todo.test/' },
    innerWidth: 1200,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: () => ({ pointerEvents: 'auto' }),
    addEventListener: () => {},
    domCompressor: { getElement: (id: number) => (id === 1 ? checkbox : null) },
  };
  const chromeMock = { runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } } };
  new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, chromeMock);

  const verified: any = await new Promise((resolve) => {
    listener({ action: 'VERIFY_CLICK_POINT', payload: { x: 15, y: 15, element_id: 1 } }, {}, resolve);
  });
  assert.equal(verified.success, true);
  assert.equal(verified.withinTarget, true);
});

test('Shadow DOM: container hosts expose inner buttons, slotted buttons read host text, and pageText pierces shadow roots without double-counting', () => {
  const innerBtn = makeNode({ tag: 'button', text: '' });
  const slot = makeNode({ tag: 'slot' });
  slot.assignedNodes = () => [{ nodeType: 3, textContent: 'Run Code' }];
  innerBtn.add(slot);
  const panelHost = makeNode({ tag: 'mdn-panel', attrs: { tabindex: '0' }, text: 'Run Code' }).attachShadow(innerBtn);
  const atomicInner = makeNode({ tag: 'button', text: 'Buy' });
  const atomicHost = makeNode({ tag: 'x-btn', attrs: { role: 'button' }, text: 'Buy' }).attachShadow(atomicInner);

  const styleEl = makeNode({ tag: 'style', text: '.hidden{display:none}' });
  const hiddenEl = makeNode({ tag: 'div', text: 'Hidden', attrs: { hidden: '' } });
  const pShadow = makeNode({ tag: 'p', text: 'Console output: 24' });
  const outputHost = makeNode({ tag: 'x-console', text: 'Fallback light text should not double' }).attachShadow(styleEl, hiddenEl, pShadow);

  const body = makeNode({ tag: 'body' }).add(panelHost, atomicHost, outputHost);
  const doc = makeDoc(body);
  const win: any = { location: { href: 'https://mdn.test/', hostname: 'mdn.test' }, innerWidth: 1200, innerHeight: 800, scrollY: 0, getComputedStyle: (el: any) => el.style };

  withGlobals({ window: win, document: doc, Node: { ELEMENT_NODE: 1 }, CSS: { escape: (s: string) => s } }, () => {
    const listed = findInteractiveElements(doc);
    assert.ok(listed.includes(innerBtn), 'container host with tabindex=0 must still expose shadow button');
    assert.ok(listed.includes(atomicHost) && !listed.includes(atomicInner), 'atomic role=button host still collapses shadow child');

    const snap = new DOMCompressor().getSnapshot();
    const btnSummary = snap.elements.find((e) => e.tagName === 'button');
    assert.equal(btnSummary?.text, 'Run Code', 'slotted button resolves assigned slot text');

    const extracted = visibleText(body);
    assert.match(extracted, /Console output: 24/);
    assert.doesNotMatch(extracted, /display:none/);
    assert.doesNotMatch(extracted, /Hidden/);
    assert.doesNotMatch(extracted, /Fallback light text/);

    const readEl = readableText(outputHost);
    assert.equal(readEl.text, 'Console output: 24');
  });
});

test('Accessible naming, sibling checkbox row context, select option, ARIA states, slider, and Unicode find()', () => {
  const lbl = makeNode({ tag: 'label', text: 'Email Address', attrs: { for: 'email-in' } });
  const emailIn = makeNode({ tag: 'input', attrs: { type: 'text', id: 'email-in' }, labels: [lbl] });

  const todoCheck = makeNode({ tag: 'input', attrs: { type: 'checkbox' } });
  const todoLabel = makeNode({ tag: 'label', text: 'Buy milk' });
  const todoRow = makeNode({ tag: 'div', attrs: { class: 'view' } }).add(todoCheck, todoLabel);

  const selectEl = makeNode({
    tag: 'select',
    text: 'C++ Java Python3',
    options: [{ textContent: 'C++' }, { textContent: 'Java' }, { textContent: 'Python3' }],
    selectedIndex: 2,
  });

  const tabBtn = makeNode({ tag: 'button', text: 'Logs', attrs: { role: 'tab', 'aria-selected': 'true', 'aria-pressed': 'true' } });
  const invalidIn = makeNode({ tag: 'input', attrs: { type: 'text', 'aria-invalid': 'true', 'aria-label': 'Username' } });
  const slider = makeNode({ tag: 'input', attrs: { type: 'range', min: '0', max: '100', 'aria-label': 'Volume' }, value: '50' });
  const jpBtn = makeNode({ tag: 'button', text: '実行する' });
  const ruBtn = makeNode({ tag: 'button', text: 'Найти' });
  const frBtn = makeNode({ tag: 'button', text: 'Paramètres' });

  const shadowText = makeNode({ tag: 'span', text: 'Shadow Title', attrs: { id: 'sh-lbl' } });
  const shadowBtn = makeNode({ tag: 'button', attrs: { 'aria-labelledby': 'sh-lbl' } });
  const shadowHost = makeNode({ tag: 'div' }).attachShadow(shadowText, shadowBtn);

  const body = makeNode({ tag: 'body' }).add(lbl, emailIn, todoRow, selectEl, tabBtn, invalidIn, slider, jpBtn, ruBtn, frBtn, shadowHost);
  const doc = makeDoc(body);
  const win: any = { location: { href: 'https://app.test/', hostname: 'app.test' }, innerWidth: 1200, innerHeight: 800, scrollY: 0, getComputedStyle: (el: any) => el.style };

  withGlobals({ window: win, document: doc, Node: { ELEMENT_NODE: 1 }, CSS: { escape: (s: string) => s } }, () => {
    const compressor = new DOMCompressor();
    const snap = compressor.getSnapshot();
    const byLine = (pat: RegExp) => snap.elements.find((e) => pat.test(e.formatted))?.formatted ?? '';

    assert.match(byLine(/id="email-in"|Email Address/), /label="Email Address"/);
    assert.match(byLine(/Buy milk/), /label="Buy milk"/);
    assert.match(byLine(/^\[.*select.*"Python3"/), /selected="Python3"|select "Python3"/);
    assert.doesNotMatch(byLine(/select/), /C\+\+ Java Python3/);
    assert.match(byLine(/Logs/), /selected/);
    assert.match(byLine(/Logs/), /pressed/);
    assert.match(byLine(/Username/), /invalid/);
    assert.match(byLine(/Volume/), /min="0" max="100"/);
    assert.match(byLine(/Shadow Title/), /label="Shadow Title"/);

    assert.equal(compressor.findElements('Email Address').matches.length, 1);
    assert.equal(compressor.findElements('Buy milk').matches.length, 1);
    assert.equal(compressor.findElements('実行する').matches.length, 1);
    assert.equal(compressor.findElements('Найти').matches.length, 1);
    assert.equal(compressor.findElements('Paramètres').matches.length, 1);
  });
});
