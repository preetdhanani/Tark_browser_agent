import test from 'node:test';
import assert from 'node:assert/strict';
import { childSvgIconHints, getElementSummary } from '../../src/content/perception.ts';
import { DOMCompressor } from '../../src/content/domCompressor.ts';
import { findInteractiveElements, INTERACTIVE_SELECTOR } from '../../src/content/snapshot.ts';
import { withGlobals } from '../helpers/contentGlobals.ts';

function svgNode(opts: {
  attrs?: Record<string, string>;
  title?: string;
  rect?: { width: number; height: number };
  display?: string;
  visibility?: string;
  classAsSvgAnimated?: boolean;
} = {}) {
  const attrs = opts.attrs ?? {};
  const titleNode = opts.title ? { nodeType: 1, tagName: 'TITLE', textContent: opts.title } : null;
  const svg: any = {
    nodeType: 1,
    tagName: 'SVG',
    className: opts.classAsSvgAnimated ? { baseVal: attrs.class ?? '' } : (attrs.class ?? ''),
    style: { display: opts.display ?? 'inline-block', visibility: opts.visibility ?? 'visible' },
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    querySelector: (sel: string) => (sel === 'title' ? titleNode : null),
    getBoundingClientRect: () => ({
      width: opts.rect?.width ?? 16,
      height: opts.rect?.height ?? 16,
      top: 10,
      left: 10,
      bottom: 10 + (opts.rect?.height ?? 16),
      right: 10 + (opts.rect?.width ?? 16),
    }),
  };
  return svg;
}

function elNode(opts: {
  tag: string;
  text?: string;
  attrs?: Record<string, string>;
  svgs?: Array<any>;
  labels?: Array<{ textContent: string }>;
  ownerDoc?: any;
}) {
  const attrs = opts.attrs ?? {};
  const svgs = opts.svgs ?? [];
  const el: any = {
    nodeType: 1,
    tagName: opts.tag.toUpperCase(),
    id: attrs.id ?? '',
    innerText: opts.text ?? '',
    textContent: opts.text ?? '',
    labels: opts.labels ?? null,
    isConnected: true,
    ownerDocument: opts.ownerDoc ?? null,
    style: { display: 'block', visibility: 'visible', opacity: '1' },
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => ({ width: 40, height: 24, top: 10, left: 10, bottom: 34, right: 50 }),
    getRootNode: () => opts.ownerDoc ?? null,
    closest: () => null,
    querySelectorAll: (sel: string) => (sel === 'svg' ? svgs : []),
  };
  return el;
}

test('childSvgIconHints extracts semantic icon names, skips modifiers/hidden/large SVGs, sanitizes quotes, and caps at 3', () => {
  const win: any = { getComputedStyle: (n: any) => n.style };
  const host = elNode({
    tag: 'button',
    svgs: [
      svgNode({ attrs: { class: 'svg-inline--fa fa-solid fa-fw fa-2x fa-rotate-90 fa-filter' }, classAsSvgAnimated: true }),
      svgNode({ attrs: { class: 'lucide lucide-icon lucide-sliders-horizontal' } }),
      svgNode({ attrs: { 'data-icon': 'Check"Quote\nLine' } }),
      svgNode({ attrs: { class: 'fa-solid fa-star' }, display: 'none' }),
      svgNode({ attrs: { class: 'fa-solid fa-chart' }, rect: { width: 120, height: 80 } }),
      svgNode({ attrs: { class: 'fa-solid fa-lock', hidden: '' } }),
      svgNode({ attrs: { class: 'fa-solid fa-extra' } }),
    ],
  });
  assert.deepEqual(childSvgIconHints(host, win), ['filter', 'sliders-horizontal', 'check quote line']);

  const titleAndAria = elNode({
    tag: 'button',
    svgs: [
      svgNode({ attrs: { 'aria-label': 'Verified' }, title: 'Ignored' }),
      svgNode({ title: 'Pending Review' }),
      svgNode({ attrs: { 'data-lucide': 'search' } }),
    ],
  });
  assert.deepEqual(childSvgIconHints(titleAndAria, null), ['verified', 'pending review', 'search']);

  const minimalMockEl: any = {
    querySelectorAll: () => [{
      getAttribute: () => null,
      className: 'icon-btn icon-sm icon-trash',
    }],
  };
  assert.deepEqual(childSvgIconHints(minimalMockEl, {} as any), ['trash']);
});

test('getElementSummary uses icon fallback only when unlabeled, honors assocLabel, and annotates labeled rows without changing security gate', () => {
  const win: any = { location: { href: 'https://app.test/', hostname: 'app.test' }, innerWidth: 1200, innerHeight: 800, getComputedStyle: (n: any) => n.style };

  const iconOnlyBtn = elNode({
    tag: 'button',
    svgs: [svgNode({ attrs: { class: 'fa-solid fa-filter' } })],
  });
  const iconOnlySummary = getElementSummary(iconOnlyBtn, 1, () => 'button', win);
  assert.equal(iconOnlySummary.summary.formatted, '[1] button "element" (label="filter")');
  assert.equal(iconOnlySummary.info.gateLabel, undefined);

  const labelledByTarget = { textContent: 'Status filter' };
  const doc = { getElementById: (id: string) => (id === 'lbl-1' ? labelledByTarget : null) };
  const assocBtn = elNode({
    tag: 'button',
    attrs: { 'aria-labelledby': 'lbl-1' },
    svgs: [svgNode({ attrs: { class: 'fa-solid fa-filter' } })],
    ownerDoc: doc,
  });
  const assocSummary = getElementSummary(assocBtn, 2, () => 'button', win);
  assert.match(assocSummary.summary.formatted, /label="Status filter"/);
  assert.doesNotMatch(assocSummary.summary.formatted, /\bicon=/);

  const rowLink = elNode({
    tag: 'a',
    text: '1. Two Sum 58% Easy',
    attrs: { href: '/problems/two-sum' },
    svgs: [svgNode({ attrs: { class: 'fa-solid fa-check' } }), svgNode({ attrs: { class: 'fa-solid fa-lock' } })],
  });
  const rowSummary = getElementSummary(rowLink, 3, () => 'a', win);
  assert.match(rowSummary.summary.formatted, /\(icons="check, lock" href="\/problems\/two-sum"\)$/);
});

test('DOMCompressor.findElements matches elements by inline SVG icon hints', () => {
  const filterBtn = elNode({
    tag: 'button',
    attrs: { id: 'btn-filter' },
    svgs: [svgNode({ attrs: { class: 'fa-solid fa-filter' } })],
  });
  const solvedLink = elNode({
    tag: 'a',
    text: '1. Two Sum',
    attrs: { href: '/problems/two-sum' },
    svgs: [svgNode({ attrs: { class: 'fa-solid fa-check' } })],
  });
  const doc: any = {
    title: 'List',
    contentType: 'text/html',
    documentElement: { scrollHeight: 800 },
    body: { tagName: 'BODY', innerText: '', textContent: '', children: [filterBtn, solvedLink] },
    querySelectorAll: () => [filterBtn, solvedLink],
  };
  filterBtn.ownerDocument = doc;
  solvedLink.ownerDocument = doc;
  const win: any = {
    location: { href: 'https://app.test/', hostname: 'app.test' },
    innerWidth: 1200,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: (n: any) => n.style,
  };
  withGlobals({ window: win, document: doc, Node: { ELEMENT_NODE: 1 }, CSS: { escape: (s: string) => s } }, () => {
    const comp = new DOMCompressor();
    const filterRes = comp.findElements('filter');
    assert.equal(filterRes.foundCount, 1);
    assert.match(filterRes.matches[0].line, /label="filter"/);
    const checkRes = comp.findElements('check');
    assert.equal(checkRes.foundCount, 1);
    assert.match(checkRes.matches[0].line, /1\. Two Sum.*icon="check"/);
  });
});

test('icon-only cursor:pointer leaves with title or aria-label are listed, labeled in snapshots, and searchable', () => {
  const leafNode = (tag: string, attrs: Record<string, string>, cursor: string, children: Array<any> = [], pointerEvents = 'auto') => {
    const node: any = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: attrs.id ?? '',
      innerText: '',
      textContent: '',
      children,
      isConnected: true,
      parentElement: null,
      parentNode: null,
      style: { display: 'inline-block', visibility: 'visible', opacity: '1', cursor, pointerEvents },
      getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
      getBoundingClientRect: () => ({ width: 20, height: 20, top: 10, left: 10, bottom: 30, right: 30 }),
      getRootNode: () => doc,
      closest: () => null,
      querySelectorAll: () => [],
      setAttribute: (name: string, val: string) => { attrs[name] = val; },
    };
    return node;
  };

  const closeIcon = leafNode('i', { title: 'Close view' }, 'pointer');
  const ariaIcon = leafNode('span', { 'aria-label': 'Expand row' }, 'pointer');
  const blankIcon = leafNode('i', {}, 'pointer');
  const hiddenIcon = leafNode('i', { title: 'Hidden', 'aria-hidden': 'true' }, 'pointer');
  const disabledIcon = leafNode('i', { title: 'Disabled', disabled: '' }, 'pointer');
  const ariaDisabledIcon = leafNode('i', { title: 'Aria disabled', 'aria-disabled': 'true' }, 'pointer');
  const inertPointerIcon = leafNode('i', { title: 'No pointer' }, 'pointer', [], 'none');
  const childIcon = leafNode('span', {}, 'pointer');
  const wrapper = leafNode('div', { title: 'Container' }, 'pointer', [childIcon]);
  childIcon.parentElement = wrapper;
  childIcon.parentNode = wrapper;
  const all = [closeIcon, ariaIcon, blankIcon, hiddenIcon, disabledIcon, ariaDisabledIcon, inertPointerIcon, wrapper, childIcon];

  const win: any = {
    location: { href: 'https://app.test/', hostname: 'app.test' },
    innerWidth: 1200,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: (n: any) => n.style,
  };
  const doc: any = {
    title: 'Controls',
    contentType: 'text/html',
    defaultView: win,
    documentElement: { scrollHeight: 800 },
    body: { tagName: 'BODY', innerText: '', textContent: '', children: all },
    contains: (n: any) => all.includes(n),
    querySelector: () => null,
    querySelectorAll: (sel: string) => {
      if (sel === '*') return all;
      if (sel === 'label' || sel === INTERACTIVE_SELECTOR) return [];
      return all;
    },
  };
  for (const node of all) node.ownerDocument = doc;

  const listed = withGlobals(
    { window: win, document: doc, Node: { ELEMENT_NODE: 1 }, CSS: { escape: (s: string) => s } },
    () => findInteractiveElements(doc)
  );
  assert.deepEqual(listed, [closeIcon, ariaIcon]);

  withGlobals({ window: win, document: doc, Node: { ELEMENT_NODE: 1 }, CSS: { escape: (s: string) => s } }, () => {
    const comp = new DOMCompressor();
    const snap = comp.getSnapshot();
    const closeLine = snap.elements.find((e) => e.formatted.includes('Close view'))?.formatted ?? '';
    assert.match(closeLine, /label="Close view"/);
    const found = comp.findElements('Close view');
    assert.equal(found.foundCount, 1);
    assert.match(found.matches[0].line, /label="Close view"/);
  });
});
