import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMCompressor } from '../../src/content/domCompressor.ts';
import { getElementSummary } from '../../src/content/perception.ts';
import { linkNotOpenedNote } from '../../src/background/mcp/server.ts';
import { withGlobals } from '../helpers/contentGlobals.ts';

interface MockSpec {
  tag: string;
  text?: string;
  attrs?: Record<string, string>;
  style?: Record<string, string>;
  children?: Array<MockSpec>;
  value?: string;
  labels?: Array<{ textContent: string }>;
  rect?: { width: number; height: number; top: number; left: number };
}

interface MockEl {
  nodeType: number;
  tagName: string;
  id: string;
  className: string;
  innerText: string;
  textContent: string;
  value: string;
  style: Record<string, string>;
  parentElement: MockEl | null;
  parentNode: MockEl | null;
  previousElementSibling: MockEl | null;
  nextElementSibling: MockEl | null;
  children: Array<MockEl>;
  childNodes: Array<{ nodeType: number; textContent: string } | MockEl>;
  ownerDocument: MockDoc | null;
  labels?: Array<{ textContent: string }>;
  isConnected: boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  getRootNode(): MockDoc | null;
  getBoundingClientRect(): { width: number; height: number; top: number; left: number; bottom: number; right: number };
  checkVisibility(): boolean;
  querySelector(selector: string): MockEl | null;
  querySelectorAll(selector: string): Array<MockEl>;
  closest(selector: string): MockEl | null;
  contains(node: MockEl): boolean;
  compareDocumentPosition(other: MockEl): number;
}

interface MockDoc {
  title: string;
  contentType: string;
  defaultView: MockWin;
  documentElement: { scrollHeight: number };
  body: MockEl;
  getElementById(id: string): MockEl | null;
  querySelector(selector: string): MockEl | null;
  querySelectorAll(selector: string): Array<MockEl>;
  contains(node: MockEl): boolean;
}

interface MockWin {
  location: { href: string; hostname: string };
  innerWidth: number;
  innerHeight: number;
  scrollY: number;
  getComputedStyle(el: MockEl): Record<string, string>;
}

function matchesSimple(el: MockEl, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  if (s === '*') return true;
  if (s === 'details > summary') return el.tagName === 'SUMMARY' && el.parentElement?.tagName === 'DETAILS';
  if (s === 'input:not([type="hidden"])') {
    return el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() !== 'hidden';
  }
  const tagAttr = /^([a-z0-9]+)\[([a-z-]+)(?:="([^"]*)")?\]$/i.exec(s);
  if (tagAttr) {
    if (el.tagName !== tagAttr[1].toUpperCase()) return false;
    const val = el.getAttribute(tagAttr[2]);
    return tagAttr[3] === undefined ? val !== null : val === tagAttr[3];
  }
  const attrOnly = /^\[([a-z-]+)(?:="([^"]*)")?\]$/i.exec(s);
  if (attrOnly) {
    const val = el.getAttribute(attrOnly[1]);
    return attrOnly[2] === undefined ? val !== null : val === attrOnly[2];
  }
  return el.tagName === s.toUpperCase();
}

interface BuiltPage {
  doc: MockDoc;
  win: MockWin;
  all: Array<MockEl>;
}

interface DocRef {
  doc: MockDoc | null;
}

function buildPage(rootSpec: MockSpec): BuiltPage {
  const all: Array<MockEl> = [];
  const byId = new Map<string, MockEl>();

  const win: MockWin = {
    location: { href: 'https://app.example/manage', hostname: 'app.example' },
    innerWidth: 1280,
    innerHeight: 900,
    scrollY: 0,
    getComputedStyle: (el) => ({ display: 'block', visibility: 'visible', opacity: '1', ...el.style }),
  };

  const ref: DocRef = { doc: null };

  const make = (spec: MockSpec, parent: MockEl | null): MockEl => {
    const attrs = { ...(spec.attrs ?? {}) };
    const rect = spec.rect ?? { width: 80, height: 24, top: 10 + all.length * 30, left: 10 };
    const el: MockEl = {
      nodeType: 1,
      tagName: spec.tag.toUpperCase(),
      id: attrs.id ?? '',
      className: attrs.class ?? '',
      innerText: '',
      textContent: '',
      value: spec.value ?? attrs.value ?? '',
      style: { ...(spec.style ?? {}) },
      parentElement: parent,
      parentNode: parent,
      previousElementSibling: null,
      nextElementSibling: null,
      children: [],
      childNodes: [],
      ownerDocument: null,
      labels: spec.labels,
      isConnected: true,
      getAttribute: (name) => (name in attrs ? attrs[name] : null),
      setAttribute: (name, value) => {
        attrs[name] = value;
        if (name === 'id') {
          el.id = value;
          byId.set(value, el);
        }
        if (name === 'class') el.className = value;
      },
      getRootNode: () => ref.doc,
      getBoundingClientRect: () => ({
        width: rect.width,
        height: rect.height,
        top: rect.top,
        left: rect.left,
        bottom: rect.top + rect.height,
        right: rect.left + rect.width,
      }),
      checkVisibility: () => {
        let cur: MockEl | null = el;
        while (cur) {
          if (cur.getAttribute('hidden') !== null) return false;
          if (cur.style.display === 'none' || cur.style.visibility === 'hidden' || cur.style.opacity === '0') return false;
          cur = cur.parentElement;
        }
        return true;
      },
      querySelector: (selector) => el.querySelectorAll(selector)[0] ?? null,
      querySelectorAll: (selector) => {
        const parts = selector.split(',').map((p) => p.trim()).filter(Boolean);
        const found: Array<MockEl> = [];
        const walk = (node: MockEl) => {
          for (const child of node.children) {
            if (parts.some((p) => matchesSimple(child, p))) found.push(child);
            walk(child);
          }
        };
        walk(el);
        return found;
      },
      closest: (selector) => {
        const parts = selector.split(',').map((p) => p.trim()).filter(Boolean);
        let cur: MockEl | null = el;
        while (cur) {
          if (parts.some((p) => matchesSimple(cur as MockEl, p))) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains: (node) => {
        let cur: MockEl | null = node;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      compareDocumentPosition: (other) => {
        const a = all.indexOf(el);
        const b = all.indexOf(other);
        if (a < b) return 4;
        if (a > b) return 2;
        return 0;
      },
    };
    all.push(el);
    if (el.id) byId.set(el.id, el);

    if (spec.text) {
      el.childNodes.push({ nodeType: 3, textContent: spec.text });
    }
    for (const childSpec of spec.children ?? []) {
      const child = make(childSpec, el);
      el.children.push(child);
      el.childNodes.push(child);
    }
    for (let i = 0; i < el.children.length; i++) {
      el.children[i].previousElementSibling = i > 0 ? el.children[i - 1] : null;
      el.children[i].nextElementSibling = i + 1 < el.children.length ? el.children[i + 1] : null;
    }
    const rawText = [
      spec.text ?? '',
      ...el.children.map((c) => c.textContent),
    ].filter(Boolean).join(' ');
    el.textContent = rawText;
    el.innerText = rawText;
    return el;
  };

  const body = make(rootSpec, null);
  const doc: MockDoc = {
    title: 'Manage',
    contentType: 'text/html',
    defaultView: win,
    documentElement: { scrollHeight: 1000 },
    body,
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: (selector) => body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    contains: (node) => body.contains(node),
  };
  ref.doc = doc;
  for (const el of all) el.ownerDocument = doc;
  return { doc, win, all };
}

function runInPage<T>(page: { doc: MockDoc; win: MockWin }, fn: () => T): T {
  return withGlobals(
    { document: page.doc, window: page.win, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, CSS: { escape: (s: string) => s } },
    fn
  );
}

test('semantic sections disambiguate identical controls in snapshot and findElements', () => {
  const page = buildPage({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Primary Plan' },
              { tag: 'p', text: 'Standard monthly workspace' },
              { tag: 'a', text: 'Edit', attrs: { href: '/items/101' } },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Enterprise Plan' },
              { tag: 'p', text: 'Custom annual workspace' },
              { tag: 'a', text: 'Edit', attrs: { href: '/items/102' } },
            ],
          },
        ],
      },
    ],
  });

  runInPage(page, () => {
    const comp = new DOMCompressor();
    const snap = comp.getSnapshot();
    const lines = snap.elements.map((e) => e.formatted);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^\[1\] a "Edit" \(in="Primary Plan" href="\/items\/101"\)$/);
    assert.match(lines[1], /^\[2\] a "Edit" \(in="Enterprise Plan" href="\/items\/102"\)$/);
    assert.match(linkNotOpenedNote(lines[0]), /did not open its page \(\/items\/101\)/);

    const found = comp.findElements('Enterprise Plan Edit');
    assert.equal(found.foundCount, 2);
    assert.match(found.matches[0].line, /in="Enterprise Plan"/);
    assert.match(found.matches[0].line, /href="\/items\/102"/);
    assert.ok(found.matches[0].score > found.matches[1].score);
  });
});

test('titled card header bars containing action wrappers disambiguate repeated links and buttons', () => {
  const page = buildPage({
    tag: 'body',
    children: [
      {
        tag: 'section',
        attrs: { class: 'page-section' },
        children: [
          {
            tag: 'div',
            attrs: { class: 'page-section-title' },
            children: [{ tag: 'span', text: 'Group Details', attrs: { class: 'title' } }],
          },
          {
            tag: 'div',
            attrs: { class: 'page-section-content' },
            children: [
              {
                tag: 'div',
                attrs: { class: 'page-section-item' },
                children: [
                  {
                    tag: 'div',
                    attrs: { class: 'page-section-item-title' },
                    children: [
                      { tag: 'span', text: 'First Profile', attrs: { class: 'title' } },
                      {
                        tag: 'div',
                        attrs: { class: 'actions' },
                        children: [{ tag: 'a', text: 'Edit', attrs: { href: '/profiles/10' } }],
                      },
                    ],
                  },
                ],
              },
              {
                tag: 'div',
                attrs: { class: 'page-section-item' },
                children: [
                  {
                    tag: 'div',
                    attrs: { class: 'page-section-item-title' },
                    children: [
                      { tag: 'span', text: 'Second Profile', attrs: { class: 'title' } },
                      {
                        tag: 'div',
                        attrs: { class: 'actions' },
                        children: [{ tag: 'a', text: 'Edit', attrs: { href: '/profiles/11' } }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  runInPage(page, () => {
    const comp = new DOMCompressor();
    const snap = comp.getSnapshot();
    const lines = snap.elements.map((e) => e.formatted);
    assert.match(lines[0], /a "Edit" \(in="First Profile" href="\/profiles\/10"\)/);
    assert.match(lines[1], /a "Edit" \(in="Second Profile" href="\/profiles\/11"\)/);

    const found = comp.findElements('Second Profile Edit');
    assert.match(found.matches[0].line, /in="Second Profile"/);
    assert.match(found.matches[0].line, /href="\/profiles\/11"/);
    assert.ok(found.matches[0].score > found.matches[1].score);
  });
});

test('landmarks, legends, summaries, role=heading, floated actions, and clickable card headings resolve cleanly', () => {
  const page = buildPage({
    tag: 'body',
    children: [
      {
        tag: 'section',
        attrs: { 'aria-label': 'Alpha Region' },
        children: [{ tag: 'button', text: 'Remove' }],
      },
      {
        tag: 'fieldset',
        children: [
          { tag: 'legend', text: 'Beta Fieldset' },
          { tag: 'button', text: 'Remove' },
        ],
      },
      {
        tag: 'details',
        children: [
          { tag: 'summary', text: 'Gamma Details' },
          { tag: 'button', text: 'Remove' },
        ],
      },
      {
        tag: 'div',
        attrs: { class: 'card' },
        children: [
          { tag: 'div', text: 'Delta Role Heading', attrs: { role: 'heading' } },
          { tag: 'button', text: 'Remove' },
        ],
      },
      {
        tag: 'div',
        attrs: { class: 'card-header' },
        children: [
          { tag: 'div', attrs: { class: 'actions' }, children: [{ tag: 'button', text: 'Remove' }] },
          { tag: 'span', text: 'Epsilon Header', attrs: { class: 'title' } },
        ],
      },
      {
        tag: 'div',
        attrs: { class: 'card' },
        children: [
          { tag: 'h3', children: [{ tag: 'a', text: 'Zeta Post', attrs: { href: '/posts/zeta' } }] },
          { tag: 'button', text: 'Remove' },
        ],
      },
      {
        tag: 'div',
        attrs: { class: 'card' },
        children: [
          { tag: 'h3', text: 'Eta Item', children: [{ tag: 'a', text: 'Inline Action', attrs: { href: '/eta/act' } }] },
          { tag: 'button', text: 'Remove' },
        ],
      },
      {
        tag: 'section',
        attrs: { 'aria-labelledby': 'theta-h' },
        children: [
          { tag: 'div', text: 'Theta Panel', attrs: { id: 'theta-h' } },
          { tag: 'div', children: [{ tag: 'button', text: 'Remove' }] },
        ],
      },
      {
        tag: 'div',
        children: [
          { tag: 'h2', text: 'Hidden Ref Secret', attrs: { id: 'hidden-ref-h' }, style: { display: 'none' } },
          {
            tag: 'section',
            attrs: { 'aria-labelledby': 'hidden-ref-h' },
            children: [{ tag: 'button', text: 'Remove' }],
          },
        ],
      },
      {
        tag: 'div',
        attrs: { hidden: '' },
        children: [{ tag: 'span', text: 'Ancestor Hidden Secret', attrs: { id: 'anc-hidden-h' } }],
      },
      {
        tag: 'section',
        attrs: { 'aria-labelledby': 'anc-hidden-h' },
        children: [{ tag: 'button', text: 'Remove' }],
      },
      {
        tag: 'section',
        attrs: { 'aria-label': 'Hidden Section Secret', 'aria-hidden': 'true' },
        children: [{ tag: 'button', text: 'Remove' }],
      },
      {
        tag: 'div',
        attrs: { class: 'card' },
        children: [
          { tag: 'h3', text: '•', children: [{ tag: 'a', text: 'Punct Prefixed Link', attrs: { href: '/punct' } }] },
          { tag: 'button', text: 'Remove' },
        ],
      },
    ],
  });

  runInPage(page, () => {
    const comp = new DOMCompressor();
    const lines = comp.getSnapshot().elements
      .filter((e) => e.text === 'Remove')
      .map((e) => e.formatted);
    assert.equal(lines.length, 12);
    assert.match(lines[0], /in="Alpha Region"/);
    assert.match(lines[1], /in="Beta Fieldset"/);
    assert.match(lines[2], /in="Gamma Details"/);
    assert.match(lines[3], /in="Delta Role Heading"/);
    assert.match(lines[4], /in="Epsilon Header"/);
    assert.match(lines[5], /in="Zeta Post"/);
    assert.match(lines[6], /in="Eta Item"/);
    assert.doesNotMatch(lines[6], /Inline Action/);
    assert.match(lines[7], /in="Theta Panel"/);
    assert.doesNotMatch(lines[8], /\bin=|Hidden Ref Secret/);
    assert.doesNotMatch(lines[9], /\bin=|Ancestor Hidden Secret/);
    assert.doesNotMatch(lines[10], /\bin=|Hidden Section Secret/);
    assert.match(lines[11], /in="• Punct Prefixed Link"/);
    assert.equal(comp.findElements('Ancestor Hidden Secret').foundCount, 0);
    assert.equal(comp.findElements('Hidden Section Secret').foundCount, 0);
  });
});

test('negative cases prevent bloat, leaking hidden/masked/script text, double context, and distant ancestors', () => {
  const page = buildPage({
    tag: 'body',
    children: [
      {
        tag: 'main',
        children: [
          { tag: 'h1', text: 'Page Headline' },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Account Settings' },
              { tag: 'button', text: 'Save Profile' },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Shared Group' },
              { tag: 'button', text: 'Clear' },
              { tag: 'button', text: 'Clear' },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Labeled Group A' },
              { tag: 'a', text: 'Open', attrs: { href: '/a', 'aria-label': 'Open Alpha' } },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Labeled Group B' },
              { tag: 'a', text: 'Open', attrs: { href: '/b', 'aria-label': 'Open Beta' } },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Records' },
              {
                tag: 'table',
                children: [
                  {
                    tag: 'tbody',
                    children: [
                      { tag: 'tr', children: [{ tag: 'td', children: [{ tag: 'a', text: 'View', attrs: { href: '/r/1' } }] }] },
                      { tag: 'tr', children: [{ tag: 'td', children: [{ tag: 'a', text: 'View', attrs: { href: '/r/2' } }] }] },
                    ],
                  },
                ],
              },
            ],
          },
          {
            tag: 'section',
            children: [
              {
                tag: 'h2',
                text: 'Safe One',
                children: [
                  { tag: 'span', text: 'HIDDEN_STYLE', style: { display: 'none' } },
                  { tag: 'span', text: 'HIDDEN_VIS', style: { visibility: 'hidden' } },
                  { tag: 'span', text: 'HIDDEN_ATTR', attrs: { hidden: '' } },
                  { tag: 'span', text: 'HIDDEN_ARIA', attrs: { 'aria-hidden': 'true' } },
                  { tag: 'script', text: 'SECRET_SCRIPT' },
                  { tag: 'style', text: 'SECRET_STYLE' },
                  { tag: 'input', attrs: { type: 'password', name: 'pwd' }, value: 'SECRET_PASS' },
                  { tag: 'div', text: 'SECRET_OTP', attrs: { contenteditable: 'true', 'aria-label': 'Verification code' } },
                ],
              },
              { tag: 'button', text: 'Apply' },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Safe "Quoted"\nTwo' },
              { tag: 'button', text: 'Apply' },
            ],
          },
          {
            tag: 'div',
            attrs: { class: 'card' },
            children: [
              { tag: 'button', text: 'Card Action' },
              {
                tag: 'div',
                attrs: { class: 'subcard' },
                children: [
                  { tag: 'h3', text: 'Nested Subcard' },
                  { tag: 'button', text: 'Card Action' },
                ],
              },
            ],
          },
          {
            tag: 'div',
            children: [
              { tag: 'h2', text: 'Too Far Ancestor' },
              {
                tag: 'div',
                children: [{
                  tag: 'div',
                  children: [{
                    tag: 'div',
                    children: [{
                      tag: 'div',
                      children: [{
                        tag: 'div',
                        children: [{
                          tag: 'div',
                          children: [{ tag: 'button', text: 'Deep' }],
                        }],
                      }],
                    }],
                  }],
                }],
              },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Shallow Deep' },
              { tag: 'button', text: 'Deep' },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'Case Heading' },
              { tag: 'button', text: 'Case Btn' },
            ],
          },
          {
            tag: 'section',
            children: [
              { tag: 'h2', text: 'case heading' },
              { tag: 'button', text: 'Case Btn' },
            ],
          },
          {
            tag: 'textarea',
            text: 'SECRET_TEXTAREA',
            attrs: { 'aria-label': 'API token' },
          },
        ],
      },
    ],
  });

  runInPage(page, () => {
    const comp = new DOMCompressor();
    const lines = comp.getSnapshot().elements.map((e) => e.formatted);
    const lineFor = (re: RegExp) => lines.find((l) => re.test(l)) ?? '';

    assert.doesNotMatch(lineFor(/Save Profile/), /\bin=/);
    assert.ok(lines.filter((l) => l.includes('"Clear"')).every((l) => !/\bin=/.test(l)));
    assert.ok(lines.filter((l) => l.includes('"Case Btn"')).every((l) => !/\bin=/.test(l)));
    assert.ok(lines.filter((l) => l.includes('Open Alpha') || l.includes('Open Beta')).every((l) => !/\bin=/.test(l)));
    assert.ok(lines.filter((l) => l.includes('"View"')).every((l) => !/\bin=/.test(l)));
    assert.doesNotMatch(lineFor(/API token/), /SECRET_TEXTAREA/);
    assert.equal(comp.findElements('SECRET_TEXTAREA').foundCount, 0);

    const applyLines = lines.filter((l) => l.includes('"Apply"'));
    assert.equal(applyLines.length, 2);
    assert.match(applyLines[0], /in="Safe One"/);
    assert.match(applyLines[1], /in="Safe Quoted Two"/);
    for (const secret of ['HIDDEN_STYLE', 'HIDDEN_VIS', 'HIDDEN_ATTR', 'HIDDEN_ARIA', 'SECRET_SCRIPT', 'SECRET_STYLE', 'SECRET_PASS', 'SECRET_OTP']) {
      assert.ok(!applyLines[0].includes(secret), `leaked ${secret}`);
      assert.equal(comp.findElements(secret).foundCount, 0, `indexed ${secret}`);
    }

    const cardActionLines = lines.filter((l) => l.includes('"Card Action"'));
    assert.equal(cardActionLines.length, 2);
    assert.doesNotMatch(cardActionLines[0], /Nested Subcard/);
    assert.match(cardActionLines[1], /in="Nested Subcard"/);

    const deepLines = lines.filter((l) => l.includes('"Deep"'));
    assert.equal(deepLines.length, 2);
    assert.doesNotMatch(deepLines[0], /Too Far Ancestor|Page Headline/);
    assert.match(deepLines[1], /in="Shallow Deep"/);
  });
});

test('mixed link/button, repeated inputs/selects, self-equal headings, and long headers behave safely', () => {
  const longPara = 'This header block contains far too much descriptive prose to serve as a concise section heading label for any repeated control on the page.';
  const longTitle = 'A Very Long Section Title Exceeding Forty Eight Characters Easily';
  const page = buildPage({
    tag: 'body',
    children: [
      {
        tag: 'section',
        children: [
          { tag: 'h2', text: 'First Target' },
          { tag: 'a', text: 'Change', attrs: { href: '/first' } },
          { tag: 'input', attrs: { type: 'text', 'aria-label': 'City' } },
          { tag: 'select', attrs: { 'aria-label': 'Country' }, children: [{ tag: 'option', text: 'Canada' }] },
        ],
      },
      {
        tag: 'section',
        children: [
          { tag: 'h2', text: 'Second Target' },
          { tag: 'button', text: 'Change' },
          { tag: 'input', attrs: { type: 'text', 'aria-label': 'City' } },
          { tag: 'select', attrs: { 'aria-label': 'Country' }, children: [{ tag: 'option', text: 'Japan' }] },
        ],
      },
      {
        tag: 'section',
        children: [
          { tag: 'h2', text: 'Duplicate' },
          { tag: 'button', text: 'Duplicate' },
        ],
      },
      {
        tag: 'div',
        attrs: { class: 'card' },
        children: [
          { tag: 'div', text: longPara, attrs: { class: 'card-header' } },
          { tag: 'button', text: 'Duplicate' },
        ],
      },
      {
        tag: 'div',
        attrs: { class: 'card' },
        children: [
          { tag: 'div', attrs: { class: 'card-header' }, children: [{ tag: 'span', text: longPara, attrs: { class: 'title' } }] },
          { tag: 'button', text: 'Duplicate' },
        ],
      },
      {
        tag: 'section',
        children: [
          { tag: 'h2', text: longTitle },
          { tag: 'button', text: 'Duplicate' },
        ],
      },
    ],
  });

  runInPage(page, () => {
    const comp = new DOMCompressor();
    const lines = comp.getSnapshot().elements.map((e) => e.formatted);
    const changes = lines.filter((l) => l.includes('"Change"'));
    assert.match(changes[0], /in="First Target"/);
    assert.match(changes[1], /in="Second Target"/);

    const cities = lines.filter((l) => l.includes('label="City"'));
    assert.match(cities[0], /in="First Target"/);
    assert.match(cities[1], /in="Second Target"/);

    const countries = lines.filter((l) => l.includes('label="Country"'));
    assert.match(countries[0], /in="First Target"/);
    assert.match(countries[1], /in="Second Target"/);

    const dups = lines.filter((l) => l.includes('"Duplicate"'));
    assert.doesNotMatch(dups[0], /\bin=/);
    assert.doesNotMatch(dups[1], /\bin=/);
    assert.doesNotMatch(dups[2], /\bin=/);
    const match = /\bin="([^"]+)"/.exec(dups[3]);
    assert.ok(match);
    assert.ok(match[1].length <= 48);

    const direct = getElementSummary(
      page.doc.querySelectorAll('a')[0] as unknown as Element,
      9,
      () => 'a',
      page.win as unknown as Window,
      'Custom "Header"\nName'
    );
    assert.match(direct.summary.formatted, /in="Custom Header Name"/);
  });
});
