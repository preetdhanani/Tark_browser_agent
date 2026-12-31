import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { DOMCompressor } from '../../src/content/domCompressor.ts';
import { withGlobals } from '../helpers/contentGlobals.ts';

// The hit-test lives INLINE in the shipping content script (content/content.js);
// the port-time copy src/content/point.ts was dead code that had already drifted
// from it, so it was deleted (BUG-30). This test evaluates the real shipping
// bytes, so a change to the live hit-test logic is caught here.
const CONTENT_SRC = fs.readFileSync(new URL('../../content/content.js', import.meta.url), 'utf8');
const HIT_TEST_START = CONTENT_SRC.indexOf('function isAcceptedHit');
const HIT_TEST_END = CONTENT_SRC.indexOf('function hashString');
assert.ok(HIT_TEST_START > 0 && HIT_TEST_END > HIT_TEST_START, 'content.js no longer has the expected isAcceptedHit block - update this test');
// The live function reads the global `window` for getComputedStyle; the sandbox
// provides the small slice of it the function uses (the browser contract).
const fakeWindowForHitTest = {
  getComputedStyle: (hit: any) => ({ pointerEvents: hit?.style?.pointerEvents ?? 'auto' }),
};
const liveIsAcceptedHit = new Function('window', `${CONTENT_SRC.slice(HIT_TEST_START, HIT_TEST_END)}; return isAcceptedHit;`)(fakeWindowForHitTest) as (target: any, hit: any) => boolean;

function createEnv(interactiveEls: Array<any>, attachedSet: Set<any>) {
  const fakeWindow: any = {
    location: { href: 'https://example.com', hostname: 'example.com' },
    crypto: {
      getRandomValues: (arr: Uint32Array) => {
        for (let i = 0; i < arr.length; i++) {
          arr[i] = Math.floor(Math.random() * 0xff_ff_ff_ff);
        }
        return arr;
      }
    }
  };
  const fakeDocument: any = {
    title: 'Test Page',
    contentType: 'text/html',
    documentElement: { scrollHeight: 1000 },
    body: { innerText: '', textContent: '', querySelectorAll: () => [] },
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel.includes('a[href]') ? interactiveEls : []),
    contains: (el: any) => attachedSet.has(el)
  };
  const fakeNode = { ELEMENT_NODE: 1 };
  const fakeCSS = { escape: (s: string) => s };
  return { fakeWindow, fakeDocument, fakeNode, fakeCSS };
}

function loadCompressor(interactiveEls: Array<any>, attachedSet: Set<any>) {
  const env = createEnv(interactiveEls, attachedSet);
  const compressor = new DOMCompressor();
  return {
    getSnapshot: (options?: { maxElements?: number }) =>
      withGlobals(
        { window: env.fakeWindow, document: env.fakeDocument, Node: env.fakeNode, CSS: env.fakeCSS },
        () => compressor.getSnapshot(options)
      ),
    findElements: (query: string) =>
      withGlobals(
        { window: env.fakeWindow, document: env.fakeDocument, Node: env.fakeNode, CSS: env.fakeCSS },
        () => compressor.findElements(query)
      ),
    get counter() {
      return compressor.counter;
    },
    get docId() {
      return compressor.docId;
    },
    resolveElementWithStatus: (id: any, expectedDocId?: string) =>
      withGlobals(
        { window: env.fakeWindow, document: env.fakeDocument, Node: env.fakeNode, CSS: env.fakeCSS },
        () => compressor.resolveElementWithStatus(id, expectedDocId)
      )
  };
}

function makeButton(id: string) {
  return {
    tagName: 'BUTTON',
    nodeType: 1,
    id,
    getAttribute: () => null,
    innerText: 'Submit',
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ width: 50, height: 20 }),
    setAttribute: () => {}
  };
}

test('DOMCompressor maintains stable docId for same page and distinct docId on new page load', () => {
  const btn = makeButton('b1');
  const attached = new Set([btn]);
  const compressor1 = loadCompressor([btn], attached);

  compressor1.getSnapshot();
  const docId1 = compressor1.docId;
  assert.ok(typeof docId1 === 'string' && docId1.length > 0, 'docId must be non-empty string');

  compressor1.getSnapshot();
  const docId1Repeat = compressor1.docId;
  assert.equal(docId1, docId1Repeat, 'docId must be stable across multiple snapshots on the same document');

  // New page load initializes a fresh compressor
  const compressor2 = loadCompressor([btn], attached);
  compressor2.getSnapshot();
  const docId2 = compressor2.docId;
  assert.notEqual(docId1, docId2, 'docId must be distinct across different page loads');
});

test('resolveElementWithStatus resolves active element when docId matches', () => {
  const btn = makeButton('b1');
  const attached = new Set([btn]);
  const compressor = loadCompressor([btn], attached);

  compressor.getSnapshot();
  const docId = compressor.docId;

  const res = compressor.resolveElementWithStatus(1, docId);
  assert.equal(res.success, true);
  assert.equal(res.element, btn);
});

test('resolveElementWithStatus rejects stale element on docId mismatch', () => {
  const btn = makeButton('b1');
  const attached = new Set([btn]);
  const compressor = loadCompressor([btn], attached);

  compressor.getSnapshot();

  const res = compressor.resolveElementWithStatus(1, 'old-doc-id-999');
  assert.equal(res.success, false);
  assert.equal(res.stale, true);
  assert.match(res.error || '', /Document navigated/);
});

test('resolveElementWithStatus rejects element detached from document', () => {
  const btn = makeButton('b1');
  const attached = new Set([btn]);
  const compressor = loadCompressor([btn], attached);

  compressor.getSnapshot();
  const docId = compressor.docId;

  // Detach element from DOM
  attached.delete(btn);

  const res = compressor.resolveElementWithStatus(1, docId);
  assert.equal(res.success, false);
  assert.equal(res.stale, true);
  assert.match(res.error || '', /no longer attached/);
});

test('Hit-testing acceptance logic correctly validates target points (live content.js copy, BUG-30)', () => {
  const isAcceptedHit = liveIsAcceptedHit;

  const targetBtn = {
    tagName: 'BUTTON',
    contains: (child: any) => child === innerSpan,
    closest: (sel: string) => sel.includes('button') ? targetBtn : null
  };
  const innerSpan = {
    tagName: 'SPAN',
    contains: () => false,
    closest: (sel: string) => sel.includes('button') ? targetBtn : null
  };
  const siblingIcon = {
    tagName: 'SVG',
    contains: () => false,
    closest: (sel: string) => sel.includes('button') ? targetBtn : null
  };
  const parentDiv = {
    tagName: 'DIV',
    contains: (el: any) => el === targetBtn || el === innerSpan
  };
  const modalBackdrop = {
    tagName: 'DIV',
    className: 'modal-overlay',
    contains: () => false
  };
  const transparentOverlay = {
    tagName: 'DIV',
    className: 'click-shield',
    style: { pointerEvents: 'none' },
    contains: () => false
  };
  const shadowHost = {
    tagName: 'CUSTOM-BUTTON',
    shadowRoot: {
      contains: (el: any) => el === targetBtn
    }
  };
  const iframeEl = {
    tagName: 'IFRAME'
  };

  // 1. Direct hit
  assert.equal(isAcceptedHit(targetBtn, targetBtn), true);

  // 2. Inner span inside button
  assert.equal(isAcceptedHit(targetBtn, innerSpan), true);

  // 3. Parent container enclosing button
  assert.equal(isAcceptedHit(targetBtn, parentDiv), true);

  // 4. Shadow DOM host
  assert.equal(isAcceptedHit(targetBtn, shadowHost), true);

  // 5. Iframe container
  assert.equal(isAcceptedHit(targetBtn, iframeEl), true);

  // 6. Foreign obscuring element (e.g. cookie modal)
  assert.equal(isAcceptedHit(targetBtn, modalBackdrop), false);

  // 7. Sibling element sharing the same button interactive container
  assert.equal(isAcceptedHit(innerSpan, siblingIcon), true);

  // 8. Element with pointer-events: none (transparent overlay)
  assert.equal(isAcceptedHit(targetBtn, transparentOverlay), true);
});
test('a target inside nested shadow roots is not "covered" by the outer host (web-component pages)', () => {
  // bahn.de: document.elementFromPoint answers the outer host, and the target lives two shadow
  // roots down. The old check looked only one root deep and refused every click on the page.
  const target: any = { tagName: 'BUTTON', parentNode: null, contains: (n: any) => n === target, closest: () => null };
  const innerRoot: any = { host: null };
  const innerHost: any = { tagName: 'DB-BUTTON', parentNode: null, contains: (n: any) => n === innerHost, closest: () => null };
  const outerRoot: any = { host: null };
  const outerHost: any = { tagName: 'DIV', parentNode: null, contains: (n: any) => n === outerHost, closest: () => null, shadowRoot: outerRoot, style: {} };
  innerRoot.host = innerHost;
  outerRoot.host = outerHost;
  target.parentNode = innerRoot;
  target.getRootNode = () => innerRoot;
  innerRoot.parentNode = null;
  innerRoot.getRootNode = () => innerRoot;
  innerHost.parentNode = outerRoot;
  innerHost.getRootNode = () => outerRoot;
  outerRoot.getRootNode = () => outerRoot;
  outerRoot.contains = () => false;
  outerHost.getRootNode = () => ({});
  assert.equal(liveIsAcceptedHit(target, outerHost), true);
});

test('an unrelated overlay is still a cover', () => {
  const target: any = { tagName: 'BUTTON', parentNode: null, getRootNode: () => ({}), contains: (n: any) => n === target, closest: () => null };
  const overlay: any = { tagName: 'DIV', parentNode: null, getRootNode: () => ({}), contains: (n: any) => n === overlay, closest: () => null, style: {} };
  assert.equal(liveIsAcceptedHit(target, overlay), false);
});

test('DOMCompressor preserves existing element IDs across snapshots, prunes detached elements, and reuses IDs in findElements', () => {
  const btnA = makeButton('first');
  const btnB = makeButton('second');
  btnB.innerText = 'Second action';
  const attached = new Set<any>([btnA, btnB]);
  const els = [btnA, btnB];
  const compressor = loadCompressor(els, attached);

  const snap1 = compressor.getSnapshot();
  const idA1 = snap1.elements.find((e: any) => e.locator.attrs.id === 'first')?.id;
  const idB1 = snap1.elements.find((e: any) => e.locator.attrs.id === 'second')?.id;
  assert.ok(idA1 && idB1 && idA1 !== idB1);

  els.unshift(makeButton('prepended'));
  attached.add(els[0]);
  const snap2 = compressor.getSnapshot();
  const idA2 = snap2.elements.find((e: any) => e.locator.attrs.id === 'first')?.id;
  const idB2 = snap2.elements.find((e: any) => e.locator.attrs.id === 'second')?.id;
  const idNew = snap2.elements.find((e: any) => e.locator.attrs.id === 'prepended')?.id;
  assert.equal(idA2, idA1, 'existing element must keep its original ID even when new elements appear before it');
  assert.equal(idB2, idB1);
  assert.ok(idNew && idNew !== idA1 && idNew !== idB1);

  const docId = compressor.docId;
  attached.delete(btnA);
  els.splice(els.indexOf(btnA), 1);
  compressor.getSnapshot({ maxElements: 2 });
  assert.equal(compressor.resolveElementWithStatus(idA1, docId).success, false, 'detached element ID must be pruned');
  assert.equal(compressor.resolveElementWithStatus(idB1, docId).element, btnB, 'attached earlier ID outside maxElements stays resolvable');

  const counterBeforeFind = compressor.counter;
  const found = compressor.findElements('Second action');
  assert.equal(found.matches[0]?.id, idB1, 'findElements must reuse the element existing ID');
  assert.equal(compressor.counter, counterBeforeFind, 'findElements must not mutate counter');
});

test('RESOLVE_ELEMENT_POINT restores window and ancestor scroll when returning obscuredBy, zero size, or throwing, and keeps scroll when uncovered', async () => {
  const runResolveCase = async (mode: 'obscured' | 'zero' | 'throw' | 'uncovered') => {
    let listener: ((req: any, sender: any, sendResponse: (res: any) => void) => boolean) | null = null;
    const scrollToCalls: Array<any> = [];
    const ancestorScrollToCalls: Array<any> = [];
    const outerParent = {
      scrollLeft: 0,
      scrollTop: 80,
      parentElement: null,
      parentNode: null
    };
    const innerParent = {
      scrollLeft: 5,
      scrollTop: 30,
      parentElement: outerParent,
      parentNode: null,
      scrollTo(arg: any) {
        ancestorScrollToCalls.push({ left: arg.left, top: arg.top, behavior: arg.behavior });
        innerParent.scrollLeft = arg.left;
        innerParent.scrollTop = arg.top;
      }
    };
    const shadowHost = {
      scrollLeft: 2,
      scrollTop: 10,
      parentElement: innerParent,
      parentNode: null
    };
    const shadowRoot = { host: shadowHost };
    const slotParent = {
      scrollLeft: 3,
      scrollTop: 14,
      parentElement: null,
      parentNode: shadowRoot
    };
    const overlay = {
      tagName: 'DIV',
      nodeType: 1,
      id: '',
      className: 'modal-overlay',
      innerText: '',
      textContent: '',
      getAttribute: () => null,
      contains: () => false,
      closest: () => null
    };
    const target = {
      tagName: 'BUTTON',
      nodeType: 1,
      id: '',
      className: '',
      innerText: 'Confirm',
      textContent: 'Confirm',
      assignedSlot: slotParent,
      parentElement: outerParent,
      parentNode: outerParent,
      scrollIntoView() {
        sandbox.scrollX = 120;
        sandbox.scrollY = 950;
        slotParent.scrollLeft = 11;
        slotParent.scrollTop = 90;
        shadowHost.scrollLeft = 15;
        shadowHost.scrollTop = 200;
        innerParent.scrollLeft = 25;
        innerParent.scrollTop = 400;
        outerParent.scrollTop = 500;
      },
      getBoundingClientRect: () => (mode === 'zero'
        ? { left: 0, top: 0, width: 0, height: 0 }
        : { left: 10, top: 20, width: 100, height: 30 }),
      getAttribute: () => null,
      contains: (node: any) => node === target,
      closest: () => null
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
      scrollX: 12,
      scrollY: 40,
      scrollTo(arg: any, y?: number) {
        scrollToCalls.push(
          y === undefined && typeof arg === 'object' && arg !== null
            ? { left: arg.left, top: arg.top, behavior: arg.behavior }
            : [arg, y]
        );
        if (typeof arg === 'object' && arg !== null) {
          sandbox.scrollX = arg.left;
          sandbox.scrollY = arg.top;
        } else {
          sandbox.scrollX = arg;
          sandbox.scrollY = y;
        }
      },
      chrome: {
        runtime: {
          onMessage: { addListener: (fn: any) => { listener = fn; } },
          sendMessage: () => {}
        }
      },
      document: {
        hidden: true,
        documentElement: {},
        elementFromPoint: () => {
          if (mode === 'throw') throw new Error('hit-test failed');
          return mode === 'obscured' ? overlay : target;
        },
        querySelectorAll: () => [],
        activeElement: null
      },
      window: null as any
    };
    sandbox.window = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.location = { href: 'https://example.com/' };
    sandbox.window.getComputedStyle = () => ({ pointerEvents: 'auto' });
    sandbox.window.domCompressor = {
      resolveElementWithStatus: () => ({ success: true, element: target })
    };

    vm.runInNewContext(CONTENT_SRC, sandbox);
    assert.ok(listener);
    const response = await new Promise<any>((resolveResp) => {
      listener!({ action: 'RESOLVE_ELEMENT_POINT', payload: { element_id: 1 } }, {}, resolveResp);
    });
    return { response, sandbox, slotParent, shadowHost, innerParent, outerParent, scrollToCalls, ancestorScrollToCalls };
  };

  const obscured = await runResolveCase('obscured');
  assert.equal(obscured.response.success, false);
  assert.match(obscured.response.obscuredBy || '', /modal-overlay/);
  assert.equal(obscured.sandbox.scrollX, 12);
  assert.equal(obscured.sandbox.scrollY, 40);
  assert.equal(obscured.slotParent.scrollLeft, 3);
  assert.equal(obscured.slotParent.scrollTop, 14);
  assert.equal(obscured.shadowHost.scrollLeft, 2);
  assert.equal(obscured.shadowHost.scrollTop, 10);
  assert.equal(obscured.innerParent.scrollLeft, 5);
  assert.equal(obscured.innerParent.scrollTop, 30);
  assert.equal(obscured.outerParent.scrollTop, 80);
  assert.deepEqual(obscured.scrollToCalls, [{ left: 12, top: 40, behavior: 'instant' }]);
  assert.deepEqual(obscured.ancestorScrollToCalls, [{ left: 5, top: 30, behavior: 'instant' }]);

  const zero = await runResolveCase('zero');
  assert.equal(zero.response.success, false);
  assert.match(zero.response.error || '', /zero size/);
  assert.equal(zero.sandbox.scrollX, 12);
  assert.equal(zero.sandbox.scrollY, 40);
  assert.equal(zero.slotParent.scrollLeft, 3);
  assert.equal(zero.slotParent.scrollTop, 14);
  assert.equal(zero.shadowHost.scrollLeft, 2);
  assert.equal(zero.shadowHost.scrollTop, 10);
  assert.equal(zero.innerParent.scrollLeft, 5);
  assert.equal(zero.innerParent.scrollTop, 30);
  assert.equal(zero.outerParent.scrollTop, 80);
  assert.deepEqual(zero.scrollToCalls, [{ left: 12, top: 40, behavior: 'instant' }]);
  assert.deepEqual(zero.ancestorScrollToCalls, [{ left: 5, top: 30, behavior: 'instant' }]);

  const thrown = await runResolveCase('throw');
  assert.equal(thrown.response.success, false);
  assert.match(thrown.response.error || '', /hit-test failed/);
  assert.equal(thrown.sandbox.scrollX, 12);
  assert.equal(thrown.sandbox.scrollY, 40);
  assert.equal(thrown.slotParent.scrollTop, 14);
  assert.equal(thrown.shadowHost.scrollTop, 10);
  assert.equal(thrown.innerParent.scrollTop, 30);
  assert.equal(thrown.outerParent.scrollTop, 80);
  assert.deepEqual(thrown.scrollToCalls, [{ left: 12, top: 40, behavior: 'instant' }]);

  const uncovered = await runResolveCase('uncovered');
  assert.equal(uncovered.response.success, true);
  assert.equal(uncovered.sandbox.scrollX, 120);
  assert.equal(uncovered.sandbox.scrollY, 950);
  assert.equal(uncovered.slotParent.scrollTop, 90);
  assert.equal(uncovered.shadowHost.scrollTop, 200);
  assert.equal(uncovered.innerParent.scrollTop, 400);
  assert.equal(uncovered.outerParent.scrollTop, 500);
  assert.equal(uncovered.scrollToCalls.length, 0);
  assert.equal(uncovered.ancestorScrollToCalls.length, 0);
});

test('RESOLVE_ELEMENT_POINT falls back to an unobstructed associated label only for transparent checkable inputs', async () => {
  type CaseOptions = {
    type: 'checkbox' | 'radio' | 'text';
    opacity: string;
    labelRect?: { left: number; top: number; width: number; height: number };
    labelStyle?: { display?: string; visibility?: string; pointerEvents?: string; opacity?: string };
    labelStyleThrows?: boolean;
    labelHit?: 'label' | 'span' | 'link' | 'span-in-link' | 'summary' | 'contenteditable' | 'tabindex' | 'slotted-button' | 'tooltip-over-label' | 'tooltip-over-link' | 'deep-chain' | 'overlay' | 'null';
    labelParent?: 'button' | 'anchor-no-href' | 'menuitem' | 'contenteditable';
    labelControlMatches?: boolean;
    includeLabel?: boolean;
    secondLabel?: boolean;
  };

  const runCase = async (opts: CaseOptions) => {
    let listener: ((req: any, sender: any, sendResponse: (res: any) => void) => boolean) | null = null;
    const scrollToCalls: Array<any> = [];
    const highlighted: Array<any> = [];
    const cursorPoints: Array<{ x: number; y: number }> = [];

    const coveringButton = {
      tagName: 'BUTTON',
      nodeType: 1,
      id: '',
      className: 'split-toggle',
      innerText: 'Options',
      textContent: 'Options',
      parentNode: null,
      getAttribute: () => null,
      contains: (node: any) => node === coveringButton,
      closest: () => null
    };
    const overlay = {
      tagName: 'DIV',
      nodeType: 1,
      id: '',
      className: 'modal-overlay',
      innerText: '',
      textContent: '',
      parentNode: null,
      getAttribute: () => null,
      contains: (node: any) => node === overlay,
      closest: () => null
    };
    type FakeNodeExtras = {
      className?: string;
      innerText?: string;
      textContent?: string;
      parentElement?: FakeNodeLike | null;
      assignedSlot?: FakeNodeLike;
    };
    type FakeNodeLike = {
      tagName: string;
      nodeType: number;
      id: string;
      className: string;
      innerText: string;
      textContent: string;
      parentNode: FakeNodeLike | null;
      parentElement?: FakeNodeLike | null;
      assignedSlot?: FakeNodeLike;
      getAttribute: (name: string) => string | null;
      contains: (node: FakeNodeLike) => boolean;
      closest: (sel: string) => FakeNodeLike | null;
    };
    const makeNode = (tagName: string, attrs: Record<string, string>, parentNode: FakeNodeLike | null, extras: FakeNodeExtras = {}): FakeNodeLike => ({
      tagName,
      nodeType: 1,
      id: '',
      className: '',
      innerText: '',
      textContent: '',
      parentNode,
      getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
      contains: (node: FakeNodeLike) => node === target,
      closest: (sel: string) => (sel.includes('label') ? label : null),
      ...extras
    });
    const innerLink = makeNode('A', { href: '/terms' }, null, { innerText: 'Terms', textContent: 'Terms' });
    const innerSpanInLink = makeNode('SPAN', {}, innerLink, { className: 'link-text' });
    const innerSpan = makeNode('SPAN', {}, null, { className: 'box-visual' });
    const innerSummary = makeNode('SUMMARY', {}, null);
    const innerEditable = makeNode('SPAN', { contenteditable: 'plaintext-only' }, null);
    const innerTabindex = makeNode('SPAN', { tabindex: '0' }, null);
    const shadowButton = makeNode('BUTTON', {}, null, { className: 'shadow-btn' });
    const shadowSlot = makeNode('SLOT', {}, shadowButton, { parentElement: shadowButton });
    const slottedSpan = makeNode('SPAN', {}, null, { assignedSlot: shadowSlot });
    const deepChainStart = (() => {
      let cur: any = null;
      for (let i = 0; i < 70; i++) {
        cur = makeNode('SPAN', {}, cur);
      }
      return cur;
    })();
    const tooltipOverlay = {
      tagName: 'DIV',
      nodeType: 1,
      id: '',
      className: 'floating-tip',
      innerText: '',
      textContent: '',
      parentNode: null,
      getAttribute: (name: string) => (name === 'role' ? 'tooltip' : null),
      querySelector: () => null,
      contains: (node: any) => node === tooltipOverlay,
      closest: (sel: string) => (sel.includes('role="tooltip"') ? tooltipOverlay : null)
    };
    const outerButton = {
      tagName: 'BUTTON',
      nodeType: 1,
      id: '',
      className: 'outer-btn',
      parentNode: null,
      getAttribute: () => null
    };
    const outerAnchorNoHref = {
      tagName: 'A',
      nodeType: 1,
      id: '',
      className: 'plain-anchor',
      parentNode: null,
      getAttribute: () => null
    };
    const outerMenuItem = {
      tagName: 'DIV',
      nodeType: 1,
      id: '',
      className: 'menu-row',
      parentNode: null,
      getAttribute: (name: string) => (name === 'role' ? 'menuitem' : null)
    };
    const outerEditable = {
      tagName: 'DIV',
      nodeType: 1,
      id: '',
      className: 'editable-wrap',
      parentNode: null,
      getAttribute: (name: string) => (name === 'contenteditable' ? '' : null)
    };
    const target: any = {
      tagName: 'INPUT',
      type: opts.type,
      nodeType: 1,
      id: 'ctrl-1',
      className: 'custom-check',
      innerText: '',
      textContent: '',
      labels: [] as Array<any>,
      parentElement: null,
      parentNode: null,
      scrollIntoView() {
        sandbox.scrollY = 200;
      },
      getBoundingClientRect: () => ({ left: 100, top: 20, width: 13, height: 13 }),
      getAttribute: (name: string) => (name === 'type' ? opts.type : name === 'id' ? 'ctrl-1' : null),
      contains: (node: any) => node === target,
      closest: () => null
    };
    const parentForLabel = opts.labelParent === 'button'
      ? outerButton
      : opts.labelParent === 'anchor-no-href'
        ? outerAnchorNoHref
        : opts.labelParent === 'menuitem'
          ? outerMenuItem
          : opts.labelParent === 'contenteditable'
            ? outerEditable
            : null;
    const label: any = {
      tagName: 'LABEL',
      nodeType: 1,
      id: '',
      className: 'custom-label',
      innerText: '',
      textContent: '',
      control: opts.labelControlMatches === false ? {} : target,
      parentElement: parentForLabel,
      parentNode: parentForLabel,
      getBoundingClientRect: () => opts.labelRect ?? { left: 84, top: 20, width: 16, height: 16 },
      getAttribute: (name: string) => (name === 'for' ? 'ctrl-1' : null),
      contains: (node: any) => (
        node === label
        || node === innerSpan
        || node === innerLink
        || node === innerSpanInLink
        || node === innerSummary
        || node === innerEditable
        || node === innerTabindex
        || node === slottedSpan
        || opts.labelHit === 'deep-chain'
      ),
      closest: (sel: string) => (sel.includes('label') ? label : null)
    };
    const fallbackLabel: any = {
      tagName: 'LABEL',
      nodeType: 1,
      id: '',
      className: 'fallback-label',
      innerText: 'Pick',
      textContent: 'Pick',
      control: target,
      parentElement: null,
      parentNode: null,
      getBoundingClientRect: () => ({ left: 50, top: 20, width: 20, height: 16 }),
      getAttribute: (name: string) => (name === 'for' ? 'ctrl-1' : null),
      contains: (node: any) => node === fallbackLabel,
      closest: (sel: string) => (sel.includes('label') ? fallbackLabel : null)
    };
    innerLink.parentNode = label;
    innerSpan.parentNode = label;
    innerSummary.parentNode = label;
    innerEditable.parentNode = label;
    innerTabindex.parentNode = label;
    shadowButton.parentNode = label;
    slottedSpan.parentNode = label;
    if (opts.includeLabel !== false) {
      target.labels = opts.secondLabel ? [label, fallbackLabel] : [label];
    }

    const hitForLabel = (): any => {
      switch (opts.labelHit) {
        case 'span': return innerSpan;
        case 'link': return innerLink;
        case 'span-in-link': return innerSpanInLink;
        case 'summary': return innerSummary;
        case 'contenteditable': return innerEditable;
        case 'tabindex': return innerTabindex;
        case 'slotted-button': return slottedSpan;
        case 'tooltip-over-label': return tooltipOverlay;
        case 'tooltip-over-link': return tooltipOverlay;
        case 'deep-chain': return deepChainStart;
        case 'overlay': return overlay;
        case 'null': return null;
        default: return label;
      }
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
      scrollX: 0,
      scrollY: 10,
      scrollTo(arg: any, y?: number) {
        scrollToCalls.push(arg);
        if (typeof arg === 'object' && arg !== null) {
          sandbox.scrollX = arg.left;
          sandbox.scrollY = arg.top;
        } else {
          sandbox.scrollX = arg;
          sandbox.scrollY = y;
        }
      },
      chrome: {
        runtime: {
          onMessage: { addListener: (fn: any) => { listener = fn; } },
          sendMessage: () => {}
        }
      },
      document: {
        hidden: true,
        documentElement: {},
        elementFromPoint: (x: number, y: number) => {
          if (x === 107 && y === 27) return coveringButton;
          if (x === 60 && y === 28) return fallbackLabel;
          return hitForLabel();
        },
        elementsFromPoint: (x: number, y: number) => {
          if (x === 92 && y === 28 && opts.labelHit === 'tooltip-over-label') return [tooltipOverlay, label];
          if (x === 92 && y === 28 && opts.labelHit === 'tooltip-over-link') return [tooltipOverlay, innerLink];
          return [];
        },
        querySelectorAll: () => [],
        activeElement: null
      },
      window: null as any
    };
    sandbox.window = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.location = { href: 'https://example.com/' };
    sandbox.window.getComputedStyle = (node: any) => {
      if (node === target) return { opacity: opts.opacity, pointerEvents: 'auto' };
      if (node === label) {
        if (opts.labelStyleThrows) throw new Error('style unavailable');
        return { display: 'block', visibility: 'visible', pointerEvents: 'auto', opacity: '1', ...(opts.labelStyle ?? {}) };
      }
      return { display: 'block', visibility: 'visible', pointerEvents: 'auto', opacity: '1' };
    };
    sandbox.window.actionExecutor = {
      highlightElement: (el: any) => { highlighted.push(el); },
      animateCursor: (x: number, y: number) => { cursorPoints.push({ x, y }); }
    };
    sandbox.window.domCompressor = {
      resolveElementWithStatus: () => ({ success: true, element: target })
    };

    vm.runInNewContext(CONTENT_SRC, sandbox);
    assert.ok(listener);
    const response = await new Promise<any>((resolveResp) => {
      listener!({ action: 'RESOLVE_ELEMENT_POINT', payload: { element_id: 1 } }, {}, resolveResp);
    });
    return { response, target, label, fallbackLabel, sandbox, scrollToCalls, highlighted, cursorPoints };
  };

  const checkboxHit = await runCase({ type: 'checkbox', opacity: '0.01' });
  assert.equal(checkboxHit.response.success, true);
  assert.deepEqual({ x: checkboxHit.response.point.x, y: checkboxHit.response.point.y }, { x: 92, y: 28 });
  assert.equal(checkboxHit.response.tag, 'input');
  assert.equal(checkboxHit.response.type, 'checkbox');
  assert.equal(checkboxHit.highlighted[0], checkboxHit.label);
  assert.deepEqual(checkboxHit.cursorPoints, [{ x: 92, y: 28 }]);
  assert.equal(checkboxHit.sandbox.scrollY, 200);

  const radioSpanHit = await runCase({ type: 'radio', opacity: '0', labelHit: 'span' });
  assert.equal(radioSpanHit.response.success, true);
  assert.deepEqual({ x: radioSpanHit.response.point.x, y: radioSpanHit.response.point.y }, { x: 92, y: 28 });
  assert.equal(radioSpanHit.response.type, 'radio');

  const piercedHit = await runCase({ type: 'checkbox', opacity: '0.01', labelHit: 'tooltip-over-label' });
  assert.equal(piercedHit.response.success, true);
  assert.deepEqual({ x: piercedHit.response.point.x, y: piercedHit.response.point.y }, { x: 92, y: 28 });

  const multiLabelHit = await runCase({ type: 'checkbox', opacity: '0.01', labelHit: 'overlay', secondLabel: true });
  assert.equal(multiLabelHit.response.success, true);
  assert.deepEqual({ x: multiLabelHit.response.point.x, y: multiLabelHit.response.point.y }, { x: 60, y: 28 });
  assert.equal(multiLabelHit.highlighted[0], multiLabelHit.fallbackLabel);

  const refusedCases: Array<[string, CaseOptions]> = [
    ['opaque checkbox', { type: 'checkbox', opacity: '1' }],
    ['opacity boundary 0.1', { type: 'checkbox', opacity: '0.1' }],
    ['whitespace opacity', { type: 'checkbox', opacity: '   ' }],
    ['negative opacity', { type: 'checkbox', opacity: '-0.1' }],
    ['non-checkable transparent text input', { type: 'text', opacity: '0' }],
    ['covered label', { type: 'checkbox', opacity: '0.01', labelHit: 'overlay' }],
    ['off-viewport label', { type: 'checkbox', opacity: '0.01', labelHit: 'null' }],
    ['nested interactive link inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'link' }],
    ['span inside nested link inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'span-in-link' }],
    ['summary inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'summary' }],
    ['contenteditable attr inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'contenteditable' }],
    ['tabindex 0 inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'tabindex' }],
    ['slotted button inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'slotted-button' }],
    ['tooltip piercing onto link inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'tooltip-over-link' }],
    ['deep chain fail-closed inside label', { type: 'checkbox', opacity: '0.01', labelHit: 'deep-chain' }],
    ['label inside button', { type: 'checkbox', opacity: '0.01', labelParent: 'button' }],
    ['label inside anchor without href', { type: 'checkbox', opacity: '0.01', labelParent: 'anchor-no-href' }],
    ['label inside menuitem', { type: 'checkbox', opacity: '0.01', labelParent: 'menuitem' }],
    ['label inside contenteditable', { type: 'checkbox', opacity: '0.01', labelParent: 'contenteditable' }],
    ['label style throws', { type: 'checkbox', opacity: '0.01', labelStyleThrows: true }],
    ['hidden label', { type: 'checkbox', opacity: '0.01', labelStyle: { display: 'none' } }],
    ['pointer-events none label', { type: 'checkbox', opacity: '0.01', labelStyle: { pointerEvents: 'none' } }],
    ['transparent label', { type: 'checkbox', opacity: '0.01', labelStyle: { opacity: '0' } }],
    ['nearly invisible label', { type: 'checkbox', opacity: '0.01', labelStyle: { opacity: '0.05' } }],
    ['mismatched label control', { type: 'checkbox', opacity: '0.01', labelControlMatches: false }],
    ['no associated label', { type: 'checkbox', opacity: '0.01', includeLabel: false }],
    ['zero-size label', { type: 'checkbox', opacity: '0.01', labelRect: { left: 84, top: 20, width: 0, height: 16 } }]
  ];

  for (const [name, opts] of refusedCases) {
    const res = await runCase(opts);
    assert.equal(res.response.success, false, `${name} must still be refused`);
    assert.match(res.response.obscuredBy || '', /split-toggle/, `${name} must keep original obscuredBy`);
    assert.equal(res.sandbox.scrollY, 10, `${name} must restore scroll`);
  }
});
