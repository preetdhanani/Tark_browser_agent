import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { DOMCompressor } from '../../src/content/domCompressor.ts';
import { getElementSummary, selectedOptionText } from '../../src/content/perception.ts';
import { extractPageTextFromDocument, extractFullPageTextFromDocument } from '../../src/content/pageText.ts';
import { findInteractiveElements, labeledControl } from '../../src/content/snapshot.ts';
import { fakeDocument, fakeWindow, parseHtml } from '../helpers/fakeElementTree.ts';
import { withGlobals } from '../helpers/contentGlobals.ts';

const CONTENT_SRC = fs.readFileSync(new URL('../../content/content.js', import.meta.url), 'utf8');

interface MockRect {
  width: number;
  height: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface MockNodeSpec {
  tag: string;
  text?: string;
  attrs?: Record<string, string>;
  style?: Record<string, string>;
  rect?: Partial<MockRect>;
  checked?: boolean;
  disabled?: boolean;
  value?: string;
  selected?: boolean;
  selectedIndex?: number;
  children?: Array<MockNodeSpec>;
}

class MockNode {
  tagName: string;
  nodeType = 1;
  attrs: Record<string, string>;
  style: Record<string, string>;
  rect: MockRect;
  text: string;
  checked?: boolean;
  disabled?: boolean;
  value?: string;
  selected?: boolean;
  selectedIndex?: number;
  children: Array<MockNode> = [];
  parentElement: MockNode | null = null;
  previousElementSibling: MockNode | null = null;
  ownerDocument: MockDocument;
  order: number;

  constructor(spec: MockNodeSpec, doc: MockDocument, order: { n: number }) {
    this.tagName = spec.tag.toUpperCase();
    this.attrs = { ...(spec.attrs ?? {}) };
    this.style = { ...(spec.style ?? {}) };
    const inlineStyle = this.attrs.style ?? '';
    if (/display\s*:\s*none/i.test(inlineStyle)) this.style.display = 'none';
    if (/visibility\s*:\s*hidden/i.test(inlineStyle)) this.style.visibility = 'hidden';
    const isHiddenStyle = this.style.display === 'none';
    const width = spec.rect?.width ?? (isHiddenStyle ? 0 : 100);
    const height = spec.rect?.height ?? (isHiddenStyle ? 0 : 24);
    const top = spec.rect?.top ?? 10;
    const left = spec.rect?.left ?? 10;
    this.rect = {
      width,
      height,
      top,
      left,
      bottom: spec.rect?.bottom ?? top + height,
      right: spec.rect?.right ?? left + width,
    };
    this.text = spec.text ?? '';
    if (this.tagName === 'INPUT') {
      const type = (this.attrs.type ?? 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        this.checked = spec.checked ?? ('checked' in this.attrs);
      }
      this.disabled = spec.disabled ?? ('disabled' in this.attrs);
      this.value = spec.value ?? this.attrs.value ?? ((type === 'checkbox' || type === 'radio') ? 'on' : '');
    } else if (this.tagName === 'TEXTAREA') {
      this.disabled = spec.disabled ?? ('disabled' in this.attrs);
      this.value = spec.value ?? this.text;
    } else if (this.tagName === 'OPTION') {
      this.selected = spec.selected ?? ('selected' in this.attrs);
      this.disabled = spec.disabled ?? ('disabled' in this.attrs);
      this.value = spec.value ?? this.attrs.value ?? this.text;
    } else if (this.tagName === 'SELECT') {
      this.disabled = spec.disabled ?? ('disabled' in this.attrs);
      this.selectedIndex = spec.selectedIndex;
    }
    this.ownerDocument = doc;
    this.order = order.n++;
  }

  get id(): string {
    return this.attrs.id ?? '';
  }

  get type(): string {
    return this.attrs.type ?? (this.tagName === 'INPUT' ? 'text' : '');
  }

  get options(): Array<MockNode> {
    if (this.tagName !== 'SELECT') return [];
    return this.children.filter((c) => c.tagName === 'OPTION');
  }

  get control(): MockNode | null {
    if (this.tagName !== 'LABEL') return null;
    if (this.attrs.for) {
      const target = this.ownerDocument.getElementById(this.attrs.for);
      if (target && isLabelable(target)) return target;
      return null;
    }
    return this.querySelector('input, select, textarea');
  }

  get labels(): Array<MockNode> {
    if (!isLabelable(this)) return [];
    const out: Array<MockNode> = [];
    for (const node of this.ownerDocument.elements()) {
      if (node.tagName === 'LABEL' && node.control === this) out.push(node);
    }
    return out;
  }

  get childNodes(): Array<MockNode | { nodeType: 3; textContent: string; parentElement: MockNode }> {
    const out: Array<MockNode | { nodeType: 3; textContent: string; parentElement: MockNode }> = [];
    if (this.text) out.push({ nodeType: 3, textContent: this.text, parentElement: this });
    for (const child of this.children) out.push(child);
    return out;
  }

  get innerText(): string {
    if (this.style.display === 'none' || this.style.visibility === 'hidden' || 'hidden' in this.attrs) return '';
    return [this.text, ...this.children.map((c) => c.innerText)].filter(Boolean).join('\n');
  }

  get textContent(): string {
    return [this.text, ...this.children.map((c) => c.textContent)].filter(Boolean).join('');
  }

  getAttribute(name: string): string | null {
    return name in this.attrs ? this.attrs[name] : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  getBoundingClientRect(): MockRect {
    return this.rect;
  }

  checkVisibility(opts?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }): boolean {
    if (this.style.display === 'none' || 'hidden' in this.attrs) return false;
    if (opts?.checkVisibilityCSS !== false && this.style.visibility === 'hidden') return false;
    if (opts?.checkOpacity !== false && this.style.opacity === '0') return false;
    return true;
  }

  getRootNode(): MockDocument {
    return this.ownerDocument;
  }

  querySelectorAll(selector: string): Array<MockNode> {
    const out: Array<MockNode> = [];
    const walk = (n: MockNode) => {
      for (const child of n.children) {
        if (selector.split(',').some((alt) => matchComplex(child, alt.trim()))) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MockNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string): MockNode | null {
    let cur: MockNode | null = this;
    while (cur) {
      if (matchComplex(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  contains(other: MockNode | null): boolean {
    let cur: MockNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  compareDocumentPosition(other: MockNode): number {
    return other.order > this.order ? 4 : 2;
  }
}

function isLabelable(node: MockNode): boolean {
  if (node.tagName === 'INPUT') return (node.attrs.type ?? '').toLowerCase() !== 'hidden';
  return node.tagName === 'SELECT' || node.tagName === 'TEXTAREA' || node.tagName === 'BUTTON';
}

function matchSimple(el: MockNode, simple: string): boolean {
  let rest = simple;
  if (rest.startsWith('*')) rest = rest.slice(1);
  const tag = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest);
  if (tag) {
    if (el.tagName.toLowerCase() !== tag[0].toLowerCase()) return false;
    rest = rest.slice(tag[0].length);
  }
  while (rest.length > 0) {
    let m = /^:not\(\[([^\]=]+)(?:="([^"]*)")?\]\)/.exec(rest);
    if (m) {
      const value = el.getAttribute(m[1]);
      if (m[2] === undefined ? value !== null : value === m[2]) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    m = /^\[([^\]=]+)(?:="([^"]*)")?\]/.exec(rest);
    if (m) {
      const value = el.getAttribute(m[1]);
      if (m[2] === undefined ? value === null : value !== m[2]) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    return false;
  }
  return true;
}

function matchComplex(el: MockNode, selector: string): boolean {
  const seq = selector.trim().replaceAll('>', ' > ').split(/\s+/).filter(Boolean);
  if (seq.length === 0) return false;
  let node: MockNode | null = el;
  let i = seq.length - 1;
  if (seq[i] === '>' || !matchSimple(node, seq[i])) return false;
  i--;
  while (i >= 0 && node) {
    if (seq[i] === '>') {
      node = node.parentElement;
      i--;
      if (!node || i < 0 || !matchSimple(node, seq[i])) return false;
      i--;
    } else {
      let parent: MockNode | null = node.parentElement;
      let found = false;
      while (parent) {
        if (matchSimple(parent, seq[i])) {
          node = parent;
          found = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (!found) return false;
      i--;
    }
  }
  return true;
}

class MockDocument {
  title = 'Custom Controls';
  contentType = 'text/html';
  documentElement = { scrollHeight: 1600 };
  body: MockNode;
  activeElement: MockNode;
  private all: Array<MockNode> = [];

  constructor(bodySpec: MockNodeSpec) {
    const order = { n: 0 };
    this.body = this.build(bodySpec, order, null, null);
    this.activeElement = this.body;
    for (const node of this.all) {
      if (node.tagName === 'SELECT' && node.selectedIndex === undefined) {
        const idx = node.options.findIndex((o) => o.selected);
        node.selectedIndex = idx >= 0 ? idx : (node.options.length > 0 ? 0 : -1);
      }
    }
  }

  private build(spec: MockNodeSpec, order: { n: number }, parent: MockNode | null, prev: MockNode | null): MockNode {
    const node = new MockNode(spec, this, order);
    node.parentElement = parent;
    node.previousElementSibling = prev;
    this.all.push(node);
    let last: MockNode | null = null;
    for (const child of spec.children ?? []) {
      const built = this.build(child, order, node, last);
      node.children.push(built);
      last = built;
    }
    return node;
  }

  elements(): Array<MockNode> {
    return this.all.filter((n) => n !== this.body);
  }

  querySelectorAll(selector: string): Array<MockNode> {
    return this.elements().filter((el) => selector.split(',').some((alt) => matchComplex(el, alt.trim())));
  }

  querySelector(selector: string): MockNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getElementById(id: string): MockNode | null {
    return this.all.find((el) => el.id === id) ?? null;
  }

  contains(node: MockNode | null): boolean {
    return Boolean(node && this.all.includes(node));
  }
}

function makeWindow(doc: MockDocument) {
  return {
    document: doc,
    location: { href: 'https://shop.test/review', hostname: 'shop.test' },
    innerWidth: 1280,
    innerHeight: 800,
    scrollY: 0,
    scrollX: 0,
    getComputedStyle: (el: MockNode) => ({
      display: el.style.display ?? 'block',
      visibility: el.style.visibility ?? 'visible',
      opacity: el.style.opacity ?? '1',
      cursor: el.style.cursor ?? 'auto',
      pointerEvents: el.style.pointerEvents ?? 'auto',
    }),
    CSS: { escape: (s: string) => s },
  };
}

function buildCustomControlsPage() {
  const doc = new MockDocument({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          { tag: 'h1', text: 'Product Review' },
          { tag: 'input', attrs: { type: 'radio', id: 'Rating_4', name: 'ratings[3]', style: 'display:none' }, checked: true },
          { tag: 'label', attrs: { for: 'Rating_4' }, text: '★' },
          { tag: 'input', attrs: { type: 'radio', id: 'Rating_5', name: 'ratings[3]', style: 'display:none' }, checked: false },
          { tag: 'label', attrs: { for: 'Rating_5', 'aria-label': 'Star rating 5' }, text: '★★' },
          { tag: 'span', attrs: { role: 'switch', id: 'sw1', 'aria-checked': 'true', style: 'display:none' } },
          { tag: 'label', attrs: { for: 'sw1' }, text: 'Auto-save' },
          { tag: 'input', attrs: { type: 'checkbox', id: 'sr-agree', name: 'agree' }, rect: { width: 1, height: 1 }, checked: true },
          { tag: 'label', attrs: { for: 'sr-agree' }, text: 'Subscribe' },
          { tag: 'input', attrs: { type: 'radio', id: 'opt-locked', name: 'tier' }, rect: { width: 0, height: 0 }, checked: true, disabled: true },
          { tag: 'label', attrs: { for: 'opt-locked' }, text: 'Locked option' },
          {
            tag: 'label',
            text: 'Dark mode',
            children: [
              { tag: 'input', attrs: { type: 'checkbox', style: 'display:none' }, checked: true },
            ],
          },
          {
            tag: 'select',
            attrs: { name: 'status', 'aria-label': 'Review status' },
            children: [
              { tag: 'option', text: 'Draft' },
              { tag: 'option', text: 'Approved', selected: true },
            ],
          },
          { tag: 'input', attrs: { type: 'text', name: 'coupon', value: 'DISCOUNT42' }, value: 'DISCOUNT42' },
          { tag: 'input', attrs: { type: 'password', id: 'pw', name: 'password' }, value: 's3cr3t-pass' },
          { tag: 'input', attrs: { type: 'text', id: 'otp', name: 'otp_code' }, value: '991122' },
          { tag: 'input', attrs: { type: 'text', id: 'cc', name: 'cc-number' }, value: '4111222233334444' },
        ],
      },
    ],
  });
  return { doc, win: makeWindow(doc) };
}

test('snapshot and getElementSummary surface proxy checkable label state without replacing tagName or locator id', () => {
  const { doc, win } = buildCustomControlsPage();
  const compressor = new DOMCompressor();
  const snapshot = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.getSnapshot());

  const r4 = snapshot.elements.find((e) => e.text === '★');
  assert.ok(r4, 'Rating_4 proxy label must be listed');
  assert.equal(r4.tagName, 'label');
  assert.equal(r4.checked, true);
  assert.equal(r4.disabled, false);
  assert.equal(r4.locator.attrs.id, '');
  assert.match(r4.formatted, /^\[[0-9]+\] label "★" \(radio for="Rating_4" checked\)$/);

  const sw = snapshot.elements.find((e) => e.text === 'Auto-save');
  assert.ok(sw, 'aria-checked proxy label must be listed');
  assert.equal(sw.checked, true);
  assert.match(sw.formatted, /\(switch for="sw1" checked\)/);

  const r5 = snapshot.elements.find((e) => e.text === '★★');
  assert.ok(r5, 'Rating_5 proxy label must be listed');
  assert.equal(r5.tagName, 'label');
  assert.equal(r5.checked, false);
  assert.match(r5.formatted, /\(label="Star rating 5" radio for="Rating_5"\)/);
  assert.doesNotMatch(r5.formatted, /\bchecked\b/);

  const srAgree = snapshot.elements.find((e) => e.text === 'Subscribe');
  assert.ok(srAgree, '1x1 sr-only checkbox proxy label must be listed');
  assert.equal(srAgree.tagName, 'label');
  assert.equal(srAgree.checked, true);
  assert.match(srAgree.formatted, /\(checkbox for="sr-agree" checked\)/);

  const locked = snapshot.elements.find((e) => e.text === 'Locked option');
  assert.ok(locked, '0x0 disabled+checked radio proxy label must be listed');
  assert.equal(locked.checked, true);
  assert.equal(locked.disabled, true);
  assert.match(locked.formatted, /\(radio for="opt-locked" disabled checked\)/);

  const dark = snapshot.elements.find((e) => e.text === 'Dark mode');
  assert.ok(dark, 'wrapped hidden checkbox label must be listed');
  assert.equal(dark.tagName, 'label');
  assert.equal(dark.checked, true);
  assert.match(dark.formatted, /\(checkbox checked\)/);

  for (const hiddenId of ['Rating_4', 'Rating_5', 'sr-agree', 'opt-locked']) {
    assert.equal(snapshot.elements.filter((e) => e.locator.attrs.id === hiddenId).length, 0);
  }
});

test('labeledControl resolves label.control, getRootNode/ownerDocument getElementById, and wrapped descendants', () => {
  const { doc } = buildCustomControlsPage();
  const r4Label = doc.querySelector('label[for="Rating_4"]') as unknown as Element;
  const darkLabel = doc.elements().find((n) => n.tagName === 'LABEL' && n.text === 'Dark mode') as unknown as Element;
  assert.equal((labeledControl(r4Label) as unknown as MockNode)?.id, 'Rating_4');
  assert.equal((labeledControl(darkLabel) as unknown as MockNode)?.tagName, 'INPUT');
});

test('findElements matches checked, unchecked, id/for tokens, multi-word state queries, select value, and non-masked values', () => {
  const { doc, win } = buildCustomControlsPage();
  const compressor = new DOMCompressor();

  const checkedRes = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('checked'));
  const checkedLines = checkedRes.matches.map((m) => m.line).join('\n');
  assert.match(checkedLines, /for="Rating_4" checked/);
  assert.match(checkedLines, /for="sr-agree" checked/);
  assert.match(checkedLines, /for="opt-locked" disabled checked/);
  assert.match(checkedLines, /"Dark mode" \(checkbox checked\)/);
  assert.doesNotMatch(checkedLines, /for="Rating_5"/);

  const uncheckedRes = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('unchecked'));
  const uncheckedLines = uncheckedRes.matches.map((m) => m.line).join('\n');
  assert.match(uncheckedLines, /for="Rating_5"/);
  assert.doesNotMatch(uncheckedLines, /for="Rating_4"/);
  assert.doesNotMatch(uncheckedLines, /for="sr-agree"/);

  const r4Res = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('Rating_4'));
  assert.ok(r4Res.foundCount >= 1);
  assert.match(r4Res.matches[0].line, /for="Rating_4" checked/);

  const starCheckedRes = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('Star rating 5 unchecked'));
  assert.ok(starCheckedRes.foundCount >= 1);
  assert.match(starCheckedRes.matches[0].line, /for="Rating_5"/);

  const ratingCheckedRes = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('ratings checked'));
  assert.ok(ratingCheckedRes.foundCount >= 1);
  assert.match(ratingCheckedRes.matches[0].line, /for="Rating_4" checked/);

  const selectRes = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('Approved'));
  assert.ok(selectRes.foundCount >= 1);
  assert.match(selectRes.matches[0].line, /select "Approved"/);

  const valueRes = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('DISCOUNT42'));
  assert.ok(valueRes.foundCount >= 1);
  assert.match(valueRes.matches[0].line, /value="DISCOUNT42"/);
});

test('pageText emits inline [checked: id], [checked], [selected: value] with zero noise on prose or unchecked grids', () => {
  const { doc, win } = buildCustomControlsPage();
  const pageText = withGlobals(
    { document: doc, window: win },
    () => extractPageTextFromDocument(doc as unknown as Document, win as unknown as Window)
  );
  const fullText = withGlobals(
    { document: doc, window: win },
    () => extractFullPageTextFromDocument(doc as unknown as Document, win as unknown as Window)
  );

  for (const text of [pageText, fullText]) {
    assert.match(text, /\[checked: Rating_4\]/);
    assert.match(text, /\[checked: sr-agree\]/);
    assert.match(text, /\[checked: opt-locked\]/);
    assert.match(text, /Dark mode \[checked\]/);
    assert.match(text, /\[selected: Approved\]/);
    assert.doesNotMatch(text, /Draft/);
    assert.doesNotMatch(text, /\[unchecked\]/);
    assert.doesNotMatch(text, /s3cr3t-pass/);
    assert.doesNotMatch(text, /991122/);
    assert.doesNotMatch(text, /4111222233334444/);
  }

  const proseBody = parseHtml('<body><main><h1>Release Notes</h1><p>Everything is steady and clean.</p></main></body>');
  const proseText = extractPageTextFromDocument(
    fakeDocument(proseBody) as unknown as Document,
    fakeWindow() as unknown as Window
  );
  assert.equal(proseText, 'Release Notes\nEverything is steady and clean.');

  const gridItems = Array.from({ length: 8 }, (_, i) =>
    `<input type="checkbox" id="g${i}" style="display:none"><label for="g${i}">Option ${i + 1}</label>`
  ).join('');
  const gridBody = parseHtml(`<body><main>${gridItems}<input type="checkbox"> Extra</main></body>`);
  const gridText = extractPageTextFromDocument(
    fakeDocument(gridBody) as unknown as Document,
    fakeWindow() as unknown as Window
  );
  assert.doesNotMatch(gridText, /\[checked/);
  assert.doesNotMatch(gridText, /\[unchecked/);
});

test('masked field values never leak through findElements, selectedOptionText, or proxy labels', () => {
  const { doc, win } = buildCustomControlsPage();
  const compressor = new DOMCompressor();

  for (const secret of ['s3cr3t', '991122', '4111222233334444']) {
    const res = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements(secret));
    assert.equal(res.foundCount, 0, `secret "${secret}" must not be indexed by find`);
  }

  const maskedSelectDoc = new MockDocument({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          {
            tag: 'select',
            attrs: { role: 'combobox', 'aria-label': 'Card number' },
            children: [{ tag: 'option', text: '4111222233334444', selected: true }],
          },
        ],
      },
    ],
  });
  const maskedSelect = maskedSelectDoc.querySelector('select') as unknown as Element;
  assert.equal(selectedOptionText(maskedSelect), '');

  const maskedLabelDoc = new MockDocument({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          { tag: 'input', attrs: { type: 'password', id: 'secret-pw', style: 'display:none' }, value: 'hunter2' },
          { tag: 'label', attrs: { for: 'secret-pw' }, text: 'Secret password' },
        ],
      },
    ],
  });
  const labelSummary = getElementSummary(
    maskedLabelDoc.querySelector('label') as unknown as Element,
    1,
    () => 'label',
    makeWindow(maskedLabelDoc) as unknown as Window
  );
  assert.doesNotMatch(labelSummary.summary.formatted, /hunter2/);
});

test('content.js controlSummary and EFFECT_PROBE_END observe toggling a proxy label of a display:none checkbox or radio', async () => {
  const hiddenCheckbox: any = {
    tagName: 'INPUT',
    nodeType: 1,
    id: 'dark-mode',
    type: 'checkbox',
    checked: false,
    disabled: false,
    style: { display: 'none' },
    getAttribute: (name: string) => ({ type: 'checkbox', id: 'dark-mode', style: 'display:none' }[name] ?? null),
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
    closest: () => null,
    labels: null,
  };
  const proxyLabel: any = {
    tagName: 'LABEL',
    nodeType: 1,
    id: '',
    innerText: 'Dark mode',
    textContent: 'Dark mode',
    control: hiddenCheckbox,
    style: {},
    getAttribute: (name: string) => (name === 'for' ? 'dark-mode' : null),
    getBoundingClientRect: () => ({ width: 120, height: 24, top: 20, left: 20, right: 140, bottom: 44 }),
    closest: () => null,
    querySelector: () => null,
  };
  const hiddenRadio: any = {
    tagName: 'INPUT',
    nodeType: 1,
    id: 'Rating_4',
    type: 'radio',
    checked: false,
    disabled: false,
    style: { display: 'none' },
    getAttribute: (name: string) => ({ type: 'radio', id: 'Rating_4', style: 'display:none' }[name] ?? null),
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
    closest: () => null,
    labels: null,
  };
  const radioLabel: any = {
    tagName: 'LABEL',
    nodeType: 1,
    id: '',
    innerText: '★',
    textContent: '★',
    control: hiddenRadio,
    style: {},
    getAttribute: (name: string) => (name === 'for' ? 'Rating_4' : null),
    getBoundingClientRect: () => ({ width: 32, height: 24, top: 50, left: 20, right: 52, bottom: 74 }),
    closest: () => null,
    querySelector: () => null,
  };

  const nodes = [hiddenCheckbox, proxyLabel, hiddenRadio, radioLabel];
  const body = { nodeType: 1, tagName: 'BODY', innerText: 'Dark mode', getBoundingClientRect: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 }) };
  const doc: any = {
    title: 'Settings',
    body,
    activeElement: body,
    documentElement: {},
    getElementById: (id: string) => nodes.find((n) => n.id === id) ?? null,
    querySelectorAll: () => [],
    createTreeWalker: () => {
      let i = -1;
      return {
        nextNode: () => {
          i++;
          return i < nodes.length ? nodes[i] : null;
        },
      };
    },
    elementFromPoint: () => null,
  };
  const win: any = {
    location: { href: 'https://shop.test/settings' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: (node: any) => ({
      display: node.style?.display ?? 'block',
      visibility: node.style?.visibility ?? 'visible',
      opacity: '1',
    }),
  };
  let listener: ((req: any, sender: any, sendResponse: (res: any) => void) => void) | null = null;
  const chrome = {
    runtime: {
      onMessage: {
        addListener: (fn: any) => {
          listener = fn;
        },
      },
    },
  };
  new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, chrome);
  const dispatch = (action: string, payload?: any): Promise<any> =>
    new Promise((resolve) => {
      listener!({ action, payload }, {}, (res: any) => resolve(res));
    });

  const beginRes = await dispatch('EFFECT_PROBE_BEGIN');
  assert.equal(beginRes.success, true);

  hiddenCheckbox.checked = true;
  hiddenRadio.checked = true;

  const endRes = await dispatch('EFFECT_PROBE_END');
  assert.equal(endRes.success, true);
  assert.equal(endRes.effect, 'dom_changed');
  assert.equal(endRes.detail?.textChanged, true);
  assert.match(endRes.detail?.removed ?? '', /\[checkbox Dark mode: unchecked\]/);
  assert.match(endRes.detail?.added ?? '', /\[checkbox Dark mode: checked\]/);
  assert.match(endRes.detail?.removed ?? '', /\[radio ★: unchecked\]/);
  assert.match(endRes.detail?.added ?? '', /\[radio ★: checked\]/);
});

test('hidden checkbox[name=code] proxy label keeps label text without (user only) and controlSummary emits [checkbox Select row: unchecked]', async () => {
  for (const variant of [
    { style: 'display:none', rect: { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 } },
    { style: '', rect: { width: 1, height: 1, top: 10, left: 10, right: 11, bottom: 11 } },
  ]) {
    const attrEntries: Array<[string, string]> = [['type', 'checkbox'], ['name', 'code'], ['id', 'id_code']];
    if (variant.style) attrEntries.push(['style', variant.style]);
    const doc = new MockDocument({
      tag: 'body',
      children: [
        {
          tag: 'main',
          children: [
            { tag: 'input', attrs: Object.fromEntries(attrEntries), rect: variant.rect, checked: false },
            { tag: 'label', attrs: { for: 'id_code' }, text: 'Select row' },
          ],
        },
      ],
    });
    const win = makeWindow(doc);
    const labelEl = doc.querySelector('label') as unknown as Element;
    const result = withGlobals({ document: doc, window: win, CSS: win.CSS }, () =>
      getElementSummary(labelEl, 1, () => 'label[for="id_code"]', win as unknown as Window)
    );
    assert.equal(result.summary.text, 'Select row');
    assert.equal(result.summary.checked, false);
    assert.doesNotMatch(result.summary.formatted, /\(user only\)/);
  }

  const hiddenCheckbox = {
    tagName: 'INPUT',
    nodeType: 1,
    id: 'id_code',
    name: 'code',
    type: 'checkbox',
    checked: false,
    disabled: false,
    style: { display: 'none' },
    getAttribute: (name: string) => ({ type: 'checkbox', name: 'code', id: 'id_code', style: 'display:none' }[name] ?? null),
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
    closest: () => null,
    labels: null,
  };
  const proxyLabel = {
    tagName: 'LABEL',
    nodeType: 1,
    id: '',
    innerText: 'Select row',
    textContent: 'Select row',
    control: hiddenCheckbox,
    style: {},
    getAttribute: (name: string) => (name === 'for' ? 'id_code' : null),
    getBoundingClientRect: () => ({ width: 100, height: 24, top: 20, left: 20, right: 120, bottom: 44 }),
    closest: () => null,
    querySelector: () => null,
  };
  const nodes = [hiddenCheckbox, proxyLabel];
  const body = { nodeType: 1, tagName: 'BODY', innerText: 'Select row', getBoundingClientRect: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 }) };
  const cDoc = {
    title: 'Grid',
    body,
    activeElement: body,
    documentElement: {},
    getElementById: (id: string) => (id === 'id_code' ? hiddenCheckbox : null),
    querySelectorAll: () => [],
    createTreeWalker: () => {
      let i = -1;
      return {
        nextNode: () => {
          i++;
          return i < nodes.length ? nodes[i] : null;
        },
      };
    },
    elementFromPoint: () => null,
  };
  const cWin = {
    location: { href: 'https://shop.test/grid' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: (node: { style?: Record<string, string> }) => ({
      display: node.style?.display ?? 'block',
      visibility: 'visible',
      opacity: '1',
    }),
  };
  let listener: ((req: { action: string; payload?: Record<string, string> }, sender: Record<string, never>, sendResponse: (res: Record<string, Record<string, string> | string | boolean>) => void) => void) | null = null;
  const chrome = {
    runtime: {
      onMessage: {
        addListener: (fn: typeof listener) => {
          listener = fn;
        },
      },
    },
  };
  new Function('window', 'document', 'chrome', CONTENT_SRC)(cWin, cDoc, chrome);
  const dispatch = (action: string): Promise<{ success: boolean; effect?: string; detail?: { removed?: string; added?: string } }> =>
    new Promise((resolve) => {
      listener!({ action }, {}, (res) => resolve(res as { success: boolean; effect?: string; detail?: { removed?: string; added?: string } }));
    });
  await dispatch('EFFECT_PROBE_BEGIN');
  hiddenCheckbox.checked = true;
  const endRes = await dispatch('EFFECT_PROBE_END');
  assert.equal(endRes.effect, 'dom_changed');
  assert.match(endRes.detail?.removed ?? '', /\[checkbox Select row: unchecked\]/);
  assert.match(endRes.detail?.added ?? '', /\[checkbox Select row: checked\]/);
});

test('getElementSummary and labelOfElement prefer <label for> when aria-label matches aria-describedby or internal token while preserving genuine aria-label', async () => {
  const doc = new MockDocument({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          { tag: 'label', attrs: { for: 'uid' }, text: 'Status' },
          { tag: 'input', attrs: { type: 'text', id: 'uid', 'aria-label': 'notice-uid', 'aria-describedby': 'notice-uid' } },
          { tag: 'label', attrs: { for: 'tok' }, text: 'Visibility' },
          {
            tag: 'select',
            attrs: { id: 'tok', 'aria-label': 'notice-NIVLTKV' },
            children: [{ tag: 'option', text: 'Enabled', selected: true }],
          },
          { tag: 'label', attrs: { for: 'human' }, text: 'Email' },
          { tag: 'input', attrs: { type: 'text', id: 'human', 'aria-label': 'Billing Email', 'aria-describedby': 'email-help' } },
        ],
      },
    ],
  });
  const win = makeWindow(doc);

  const uidSummary = withGlobals({ document: doc, window: win, CSS: win.CSS }, () =>
    getElementSummary(doc.getElementById('uid') as unknown as Element, 1, () => '#uid', win as unknown as Window)
  );
  assert.equal(uidSummary.summary.text, 'Status');
  assert.match(uidSummary.summary.formatted, /"Status" \(label="Status"\)/);
  assert.doesNotMatch(uidSummary.summary.formatted, /notice-uid/);

  const tokSummary = withGlobals({ document: doc, window: win, CSS: win.CSS }, () =>
    getElementSummary(doc.getElementById('tok') as unknown as Element, 2, () => '#tok', win as unknown as Window)
  );
  assert.match(tokSummary.summary.formatted, /label="Visibility"/);
  assert.doesNotMatch(tokSummary.summary.formatted, /notice-NIVLTKV/);

  const humanSummary = withGlobals({ document: doc, window: win, CSS: win.CSS }, () =>
    getElementSummary(doc.getElementById('human') as unknown as Element, 3, () => '#human', win as unknown as Window)
  );
  assert.equal(humanSummary.summary.text, 'Billing Email');
  assert.match(humanSummary.summary.formatted, /label="Billing Email"/);

  const uidEl = doc.getElementById('uid');
  const humanEl = doc.getElementById('human');
  const activeState = { el: uidEl };
  const cDoc = {
    title: 'Form',
    body: doc.body,
    get activeElement() { return activeState.el; },
    documentElement: {},
    getElementById: (id: string) => doc.getElementById(id),
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => null }),
    elementFromPoint: () => null,
  };
  const cWin = {
    location: { href: 'https://shop.test/form' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  let listener: ((req: { action: string }, sender: Record<string, never>, sendResponse: (res: { baseline?: { focus?: { label?: string } } }) => void) => void) | null = null;
  const chrome = {
    runtime: {
      onMessage: {
        addListener: (fn: typeof listener) => {
          listener = fn;
        },
      },
    },
  };
  new Function('window', 'document', 'chrome', CONTENT_SRC)(cWin, cDoc, chrome);
  const dispatch = (action: string): Promise<{ baseline?: { focus?: { label?: string } } }> =>
    new Promise((resolve) => {
      listener!({ action }, {}, (res) => resolve(res));
    });

  const res1 = await dispatch('EFFECT_PROBE_BEGIN');
  assert.equal(res1.baseline?.focus?.label, 'textbox "Status"');
  activeState.el = humanEl;
  const res2 = await dispatch('EFFECT_PROBE_BEGIN');
  assert.equal(res2.baseline?.focus?.label, 'textbox "Billing Email"');
});

test('snapshot and findElements drop unnamed duplicate proxy labels when a clickable named label targets the same hidden control', () => {
  const doc = new MockDocument({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          { tag: 'input', attrs: { type: 'checkbox', id: 'notify' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'notify' }, text: 'Notifications' },
          {
            tag: 'label',
            attrs: { for: 'notify', class: 'switch-track' },
            children: [{ tag: 'span', attrs: { 'data-text-on': 'On', 'data-text-off': 'Off' } }],
          },
          { tag: 'input', attrs: { type: 'checkbox', id: 'alerts' }, rect: { width: 1, height: 1 }, checked: true },
          { tag: 'label', attrs: { for: 'alerts', class: 'switch-track' } },
          { tag: 'label', attrs: { for: 'alerts' }, text: 'Email alerts' },
          { tag: 'label', attrs: { for: 'wrapped-toggle', class: 'switch-track' } },
          {
            tag: 'label',
            text: 'Compact mode',
            children: [{ tag: 'input', attrs: { type: 'checkbox', id: 'wrapped-toggle', style: 'display:none' }, checked: false }],
          },
          { tag: 'input', attrs: { type: 'checkbox', id: 'hidden-span' }, rect: { width: 1, height: 1 }, checked: false },
          {
            tag: 'label',
            attrs: { for: 'hidden-span' },
            children: [{ tag: 'span', attrs: { style: 'display:none' }, text: 'Invisible' }],
          },
          { tag: 'label', attrs: { for: 'hidden-span' }, text: 'Visible setting' },
          { tag: 'input', attrs: { type: 'password', id: 'hidden-pw', style: 'display:none' }, value: 's3cr3t' },
          { tag: 'label', attrs: { for: 'hidden-pw' }, text: 'Passphrase' },
          { tag: 'label', attrs: { for: 'hidden-pw', class: 'toggle-box' } },
        ],
      },
    ],
  });
  const win = makeWindow(doc);
  const compressor = new DOMCompressor();
  const snapshot = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.getSnapshot());

  const forControl = (id: string) => snapshot.elements.filter((e) => e.formatted.includes(`for="${id}"`));
  assert.deepEqual(forControl('notify').map((e) => e.text), ['Notifications']);
  assert.deepEqual(forControl('alerts').map((e) => e.text), ['Email alerts']);
  assert.equal(forControl('alerts')[0].checked, true);
  assert.deepEqual(forControl('wrapped-toggle').map((e) => e.text), ['Compact mode']);
  assert.deepEqual(forControl('hidden-span').map((e) => e.text), ['Visible setting']);
  assert.equal(snapshot.elements.length, 5);
  const pwMatches = snapshot.elements.filter((e) => e.formatted.includes('(user only)'));
  assert.equal(pwMatches.length, 1);
  assert.doesNotMatch(pwMatches[0].locator.cssPath, /toggle-box/);
  assert.equal(snapshot.elements[4].id, pwMatches[0].id);
  const pwEl = compressor.getElement(pwMatches[0].id);
  assert.equal(pwEl?.textContent, 'Passphrase');

  const notifyFind = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('Notifications'));
  assert.equal(notifyFind.foundCount, 1);
  assert.match(notifyFind.matches[0].line, /label "Notifications" \(checkbox for="notify"\)/);

  const alertsFind = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('alerts'));
  assert.equal(alertsFind.foundCount, 1);
  assert.match(alertsFind.matches[0].line, /label "Email alerts" \(checkbox for="alerts" checked\)/);
});

test('proxy label deduplication keeps visible empty fallback, distinct controls, distinct names, non-clickable name fallback, and accessible icon names', () => {
  const doc = new MockDocument({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          { tag: 'input', attrs: { type: 'checkbox', id: 'hidden-name' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'hidden-name', style: 'display:none' }, text: 'Hidden label' },
          { tag: 'label', attrs: { for: 'hidden-name' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'zero-name' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'zero-name' }, text: 'Zero label', rect: { width: 0, height: 0 } },
          { tag: 'label', attrs: { for: 'zero-name' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'diff-a' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'diff-a' }, text: 'First control' },
          { tag: 'input', attrs: { type: 'checkbox', id: 'diff-b' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'diff-b' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'dual-named' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'dual-named' }, text: 'Enable' },
          { tag: 'label', attrs: { for: 'dual-named' }, text: 'Weekly digest' },

          { tag: 'input', attrs: { type: 'checkbox', id: 'pe-none' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'pe-none' }, text: 'Read-only label', style: { pointerEvents: 'none' } },
          { tag: 'label', attrs: { for: 'pe-none' } },

          { tag: 'span', attrs: { id: 'ext-name' }, text: 'Referenced name' },
          { tag: 'input', attrs: { type: 'checkbox', id: 'aria-ref' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'aria-ref', 'aria-labelledby': 'ext-name' } },
          { tag: 'label', attrs: { for: 'aria-ref' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'aria-lbl' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'aria-lbl', 'aria-label': 'Pin item' } },
          { tag: 'label', attrs: { for: 'aria-lbl' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'img-lbl' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'img-lbl' }, children: [{ tag: 'img', attrs: { alt: 'Favorite' } }] },
          { tag: 'label', attrs: { for: 'img-lbl' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'svg-lbl' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'svg-lbl' }, children: [{ tag: 'svg', attrs: { 'aria-label': 'Bookmark' }, rect: { width: 16, height: 16 } }] },
          { tag: 'label', attrs: { for: 'svg-lbl' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'svg-title-lbl' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'svg-title-lbl' }, children: [{ tag: 'svg', rect: { width: 16, height: 16 }, children: [{ tag: 'title', text: 'Star' }] }] },
          { tag: 'label', attrs: { for: 'svg-title-lbl' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'title-attr-lbl' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'title-attr-lbl', title: 'Mute thread' } },
          { tag: 'label', attrs: { for: 'title-attr-lbl' } },
        ],
      },
    ],
  });
  const win = makeWindow(doc);
  const compressor = new DOMCompressor();
  const snapshot = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.getSnapshot());
  const forControl = (id: string) => snapshot.elements.filter((e) => e.formatted.includes(`for="${id}"`));

  assert.equal(forControl('hidden-name').length, 1);
  assert.equal(forControl('hidden-name')[0].text, 'element');
  assert.equal(forControl('zero-name').length, 1);
  assert.equal(forControl('zero-name')[0].text, 'element');
  assert.deepEqual(forControl('diff-a').map((e) => e.text), ['First control']);
  assert.deepEqual(forControl('diff-b').map((e) => e.text), ['element']);
  assert.deepEqual(forControl('dual-named').map((e) => e.text), ['Enable', 'Weekly digest']);
  assert.equal(forControl('pe-none').length, 2);
  assert.equal(forControl('aria-ref').length, 1);
  assert.match(forControl('aria-ref')[0].formatted, /label="Referenced name"/);
  assert.equal(forControl('aria-lbl').length, 1);
  assert.equal(forControl('aria-lbl')[0].text, 'Pin item');
  assert.equal(forControl('img-lbl').length, 1);
  assert.match(forControl('img-lbl')[0].formatted, /label="Favorite"/);
  assert.equal(forControl('svg-lbl').length, 1);
  assert.match(forControl('svg-lbl')[0].formatted, /label="bookmark"/);
  assert.equal(forControl('svg-title-lbl').length, 1);
  assert.match(forControl('svg-title-lbl')[0].formatted, /label "Star" \(checkbox for="svg-title-lbl"\)/);
  assert.equal(forControl('title-attr-lbl').length, 1);
  assert.match(forControl('title-attr-lbl')[0].formatted, /label="Mute thread"/);

  const pinFind = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('Pin item'));
  assert.equal(pinFind.foundCount, 1);
  assert.match(pinFind.matches[0].line, /label "Pin item" \(label="Pin item" checkbox for="aria-lbl"\)/);
  const muteFind = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.findElements('Mute thread'));
  assert.equal(muteFind.foundCount, 1);
  assert.match(muteFind.matches[0].line, /label="Mute thread"/);
});

test('proxy label deduplication guards self-ref, skipped tags, hidden/oversized SVGs, clipped named labels, dual unnamed, nested labels, shadow IDs, and query errors', () => {
  const doc = new MockDocument({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          { tag: 'input', attrs: { type: 'checkbox', id: 'clipped-name' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'clipped-name' }, text: 'SR label', rect: { width: 1, height: 1 } },
          { tag: 'label', attrs: { for: 'clipped-name' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'self-ref' }, rect: { width: 1, height: 1 }, checked: false },
          {
            tag: 'label',
            attrs: { id: 'self-lbl', for: 'self-ref', 'aria-labelledby': 'self-lbl' },
            children: [{ tag: 'span', attrs: { style: 'display:none' }, text: 'Hidden' }],
          },
          { tag: 'label', attrs: { for: 'self-ref' } },

          { tag: 'span', attrs: { id: 'style-only' }, children: [{ tag: 'style', text: '.x { color: red }' }] },
          { tag: 'input', attrs: { type: 'checkbox', id: 'style-ref' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'style-ref', 'aria-labelledby': 'style-only missing-id  ' } },
          { tag: 'label', attrs: { for: 'style-ref' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'hidden-svg' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'hidden-svg' }, children: [{ tag: 'svg', attrs: { 'aria-label': 'Hidden icon', style: 'display:none' } }] },
          { tag: 'label', attrs: { for: 'hidden-svg' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'attr-hidden-svg' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'attr-hidden-svg' }, children: [{ tag: 'svg', attrs: { hidden: '' }, children: [{ tag: 'title', text: 'Hidden title' }] }] },
          { tag: 'label', attrs: { for: 'attr-hidden-svg' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'large-svg' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'large-svg' }, children: [{ tag: 'svg', attrs: { 'aria-label': 'Banner' }, rect: { width: 64, height: 64 } }] },
          { tag: 'label', attrs: { for: 'large-svg' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'dual-empty' }, rect: { width: 1, height: 1 }, checked: false },
          { tag: 'label', attrs: { for: 'dual-empty' } },
          { tag: 'label', attrs: { for: 'dual-empty' } },

          { tag: 'input', attrs: { type: 'checkbox', id: 'outer-c', style: 'display:none' }, checked: false },
          { tag: 'input', attrs: { type: 'checkbox', id: 'inner-c', style: 'display:none' }, checked: false },
          { tag: 'label', attrs: { for: 'inner-c' }, text: 'First inner' },
          {
            tag: 'label',
            attrs: { for: 'outer-c' },
            text: 'Outer',
            children: [{ tag: 'label', attrs: { for: 'inner-c' }, text: 'Nested inner' }],
          },
        ],
      },
    ],
  });
  const win = makeWindow(doc);
  const compressor = new DOMCompressor();
  const snapshot = withGlobals({ document: doc, window: win, CSS: win.CSS }, () => compressor.getSnapshot());
  const forControl = (id: string) => snapshot.elements.filter((e) => e.formatted.includes(`for="${id}"`));

  assert.equal(forControl('clipped-name').length, 2);
  assert.equal(forControl('self-ref').length, 2);
  assert.equal(forControl('style-ref').length, 2);
  assert.equal(forControl('hidden-svg').length, 2);
  assert.equal(forControl('attr-hidden-svg').length, 2);
  assert.equal(forControl('large-svg').length, 2);
  assert.equal(forControl('dual-empty').length, 2);
  assert.deepEqual(forControl('outer-c').map((e) => e.text), ['Outer Nested inner']);
  assert.deepEqual(forControl('inner-c').map((e) => e.text), ['First inner']);

  const throwDoc = new MockDocument({
    tag: 'body',
    children: [
      { tag: 'input', attrs: { type: 'checkbox', id: 'throw-c' }, rect: { width: 1, height: 1 }, checked: false },
      { tag: 'label', attrs: { id: 'throw-lbl', for: 'throw-c' } },
      { tag: 'label', attrs: { id: 'throw-fallback', for: 'throw-c' } },
    ],
  });
  const throwLbl = throwDoc.getElementById('throw-lbl');
  if (throwLbl) {
    throwLbl.querySelectorAll = () => {
      throw new Error('selector failed');
    };
  }
  const throwWin = makeWindow(throwDoc);
  const throwListed = withGlobals(
    { document: throwDoc, window: throwWin, CSS: throwWin.CSS },
    () => findInteractiveElements(throwDoc as unknown as Document)
  );
  assert.deepEqual(throwListed.map((el) => el.id), ['throw-lbl', 'throw-fallback']);

  const shadowDoc = new MockDocument({
    tag: 'body',
    children: [
      { tag: 'span', attrs: { id: 'shared-ref' }, text: 'Light text' },
      { tag: 'div', attrs: { id: 'shadow-host' } },
    ],
  });
  const shadowSub = new MockDocument({
    tag: 'div',
    children: [
      { tag: 'span', attrs: { id: 'shared-ref' } },
      { tag: 'input', attrs: { type: 'checkbox', id: 'sh-cb', style: 'display:none' }, checked: false },
      { tag: 'label', attrs: { id: 'sh-l1', for: 'sh-cb', 'aria-labelledby': 'shared-ref' } },
      { tag: 'label', attrs: { id: 'sh-l2', for: 'sh-cb' } },
    ],
  });
  const shHost = shadowDoc.getElementById('shadow-host');
  const shadowRoot = {
    host: shHost,
    querySelectorAll: (sel: string) => shadowSub.querySelectorAll(sel),
    getElementById: (id: string) => shadowSub.getElementById(id),
  };
  for (const el of shadowSub.elements()) {
    el.getRootNode = () => shadowRoot as unknown as MockDocument;
  }
  if (shHost) {
    Object.assign(shHost, { shadowRoot });
  }
  const shWin = makeWindow(shadowDoc);
  const shListed = withGlobals(
    { document: shadowDoc, window: shWin, CSS: shWin.CSS },
    () => findInteractiveElements(shadowDoc as unknown as Document)
  );
  assert.deepEqual(
    shListed.map((el) => el.id),
    ['sh-l1', 'sh-l2']
  );
});
