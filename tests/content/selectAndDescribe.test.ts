import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  getElementSummary,
  resolvePreferredAriaLabel,
  selectedOptionLabels,
  selectedOptionText,
} from '../../src/content/perception.ts';
import { describeElement, doType, execute, readableText, setFieldValue } from '../../src/content/actions.ts';
import { visibleText } from '../../src/content/pageText.ts';
import { describePointElement } from '../../src/content/screenshotPrivacy.ts';
import { extractTablesFromDocument } from '../../src/content/tableExtract.ts';
import { withGlobals } from '../helpers/contentGlobals.ts';

const CONTENT_SRC = fs.readFileSync(new URL('../../content/content.js', import.meta.url), 'utf8');

interface OptionSpec {
  value: string;
  text: string;
  labelAttr?: string;
  selected?: boolean;
  disabled?: boolean;
}

interface GroupSpec {
  group: string;
  disabled?: boolean;
  items: Array<OptionSpec>;
}

function makeOption(spec: OptionSpec, parentElement: Element | null = null): any {
  const attrs = new Map<string, string>([['value', spec.value]]);
  if (spec.labelAttr !== undefined) attrs.set('label', spec.labelAttr);
  if (spec.selected) attrs.set('selected', '');
  if (spec.disabled) attrs.set('disabled', '');
  return {
    nodeType: 1,
    tagName: 'OPTION',
    value: spec.value,
    textContent: spec.text,
    label: spec.labelAttr ?? spec.text,
    selected: Boolean(spec.selected),
    disabled: Boolean(spec.disabled),
    parentElement,
    childNodes: spec.text ? [{ nodeType: 3, textContent: spec.text }] : [],
    children: [],
    getAttribute: (name: string) => attrs.get(name) ?? null,
  };
}

function makeSelect(opts: {
  id?: string;
  name?: string;
  multiple?: boolean;
  attrs?: Record<string, string>;
  items: Array<OptionSpec | GroupSpec>;
  labels?: Array<{ nodeType?: number; textContent: string; innerText?: string }>;
  ownerDocument?: any;
  omitSelectProps?: boolean;
}): any {
  const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
  if (opts.id) attrs.set('id', opts.id);
  if (opts.name) attrs.set('name', opts.name);
  if (opts.multiple) attrs.set('multiple', '');
  const childNodes: Array<any> = [];
  const flatOptions: Array<any> = [];
  const select: any = {
    nodeType: 1,
    tagName: 'SELECT',
    id: opts.id ?? '',
    name: opts.name ?? '',
    type: opts.multiple ? 'select-multiple' : 'select-one',
    multiple: Boolean(opts.multiple),
    style: {},
    labels: opts.labels,
    ownerDocument: opts.ownerDocument ?? null,
    childNodes,
    children: childNodes,
    getAttribute: (name: string) => attrs.get(name) ?? null,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 200, height: 80, right: 210, bottom: 90 }),
    checkVisibility: () => true,
    closest: () => null,
    querySelectorAll: (sel: string) => (sel === 'option' ? flatOptions : []),
    querySelector: (sel: string) => (sel === 'option' ? flatOptions[0] ?? null : null),
    dispatchEvent: () => true,
  };
  for (const item of opts.items) {
    if ('group' in item) {
      const grp: any = {
        nodeType: 1,
        tagName: 'OPTGROUP',
        label: item.group,
        disabled: Boolean(item.disabled),
        parentElement: select,
        childNodes: [],
        children: [],
        getAttribute: (name: string) => (name === 'label' ? item.group : name === 'disabled' && item.disabled ? '' : null),
      };
      for (const sub of item.items) {
        const opt = makeOption(sub, grp);
        grp.childNodes.push(opt);
        grp.children.push(opt);
        flatOptions.push(opt);
      }
      childNodes.push(grp);
    } else {
      const opt = makeOption(item, select);
      childNodes.push(opt);
      flatOptions.push(opt);
    }
  }
  if (!opts.omitSelectProps) {
    Object.defineProperty(select, 'options', { get: () => flatOptions, enumerable: true, configurable: true });
    Object.defineProperty(select, 'selectedOptions', { get: () => flatOptions.filter((o) => o.selected), enumerable: true, configurable: true });
    Object.defineProperty(select, 'selectedIndex', { get: () => flatOptions.findIndex((o) => o.selected), enumerable: true, configurable: true });
    Object.defineProperty(select, 'value', {
      get: () => {
        const idx = flatOptions.findIndex((o) => o.selected);
        return idx >= 0 ? flatOptions[idx].value : '';
      },
      enumerable: true,
      configurable: true,
    });
  }
  Object.defineProperty(select, 'textContent', { get: () => flatOptions.map((o) => o.textContent).join('\n'), enumerable: true });
  Object.defineProperty(select, 'innerText', { get: () => flatOptions.map((o) => o.textContent).join('\n'), enumerable: true });
  return select;
}

const fakeWin = {
  location: { href: 'https://example.test/form', hostname: 'example.test' },
  innerWidth: 1280,
  innerHeight: 800,
  scrollY: 0,
  getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' }),
};

function setupContentJs(docNodes: Map<string, any>, walkNodes: Array<any> = []) {
  const body = {
    nodeType: 1,
    tagName: 'BODY',
    innerText: '',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 }),
  };
  const doc: any = {
    title: 'Form',
    body,
    documentElement: { nodeType: 1, tagName: 'HTML' },
    activeElement: null,
    getElementById: (id: string) => docNodes.get(id) ?? null,
    querySelectorAll: () => [],
    querySelector: () => null,
    createTreeWalker: () => {
      let i = -1;
      return {
        nextNode: () => {
          i++;
          return i < walkNodes.length ? walkNodes[i] : null;
        },
      };
    },
    elementFromPoint: () => null,
  };
  let listener: ((req: any, sender: any, sendResponse: (res: any) => void) => void) | null = null;
  const win: any = {
    location: { href: 'https://example.test/form', hostname: 'example.test' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  new Function('window', 'document', 'chrome', CONTENT_SRC)(win, doc, {
    runtime: { onMessage: { addListener: (fn: any) => { listener = fn; } } },
  });
  return {
    doc,
    dispatch: (action: string, payload?: any): Promise<any> =>
      new Promise((resolve) => {
        listener!({ action, payload }, {}, resolve);
      }),
  };
}

test('selectedOptionLabels and selectedOptionText handle select multiple, label/value fallback, optgroups, and masking', () => {
  const multiEmpty = makeSelect({
    id: 'tags-empty',
    multiple: true,
    items: [
      { group: 'Primary', items: [{ value: 'a', text: 'Alpha' }, { value: 'b', text: 'Beta', disabled: true }] },
      { group: 'Legacy', disabled: true, items: [{ value: 'c', text: 'Gamma' }] },
    ],
  });
  const multiOne = makeSelect({
    id: 'tags-one',
    multiple: true,
    items: [{ value: 'a', text: 'Alpha' }, { value: 'b', text: 'Beta', selected: true }],
  });
  const multiTwo = makeSelect({
    id: 'tags-two',
    multiple: true,
    items: [
      { value: 'a', text: 'Alpha', selected: true },
      { value: 'b', text: 'Beta' },
      { value: 'c', text: 'Gamma', selected: true },
    ],
  });
  const multiFallback = makeSelect({
    id: 'tags-fb',
    multiple: true,
    omitSelectProps: true,
    items: [
      { value: 'a', text: 'Alpha', selected: true },
      { value: 'b', text: 'Beta', selected: true },
    ],
  });
  const labelAttrOnly = makeSelect({
    id: 'lang',
    items: [
      { value: 'en', text: '', labelAttr: 'English', selected: true },
      { value: 'de', text: 'German' },
    ],
  });
  const labelOverridesText = makeSelect({
    id: 'code',
    items: [
      { value: 'fr', text: 'French Republic', labelAttr: 'FR', selected: true },
    ],
  });
  const valueOnly = makeSelect({
    id: 'raw',
    items: [{ value: 'raw-code', text: '', selected: true }],
  });
  const emptyPlaceholder = makeSelect({
    id: 'empty',
    items: [{ value: '', text: '', selected: true }, { value: 'x', text: 'X' }],
  });
  const maskedMulti = makeSelect({
    id: 'card',
    multiple: true,
    attrs: { role: 'combobox', 'aria-label': 'Card number' },
    items: [
      { value: '4111', text: '4111222233334444', selected: true },
      { value: '5500', text: '5500111122223333', selected: true },
    ],
  });
  const longMulti = makeSelect({
    id: 'long',
    multiple: true,
    items: [
      { value: '1', text: 'First Long Option Label Alpha', selected: true },
      { value: '2', text: 'Second Long Option Label Beta', selected: true },
      { value: '3', text: 'Third Long Option Label Gamma', selected: true },
    ],
  });
  const indexOnlySingle = {
    nodeType: 1,
    tagName: 'SELECT',
    options: [{ textContent: 'One' }, { textContent: 'Two' }, { textContent: 'Three' }],
    selectedIndex: 2,
    getAttribute: () => null,
  } as unknown as Element;

  assert.deepEqual(selectedOptionLabels(multiEmpty), []);
  assert.equal(selectedOptionText(multiEmpty), '');
  assert.deepEqual(selectedOptionLabels(multiOne), ['Beta']);
  assert.equal(selectedOptionText(multiOne), 'Beta');
  assert.deepEqual(selectedOptionLabels(multiTwo), ['Alpha', 'Gamma']);
  assert.equal(selectedOptionText(multiTwo), 'Alpha, Gamma');
  assert.deepEqual(selectedOptionLabels(multiFallback), ['Alpha', 'Beta']);
  assert.equal(selectedOptionText(multiFallback), 'Alpha, Beta');
  assert.equal(selectedOptionText(labelAttrOnly), 'English');
  assert.equal(selectedOptionText(labelOverridesText), 'FR');
  assert.equal(selectedOptionText(valueOnly), 'raw-code');
  assert.equal(selectedOptionText(emptyPlaceholder), '');
  assert.deepEqual(selectedOptionLabels(maskedMulti), []);
  assert.equal(selectedOptionText(maskedMulti), '');
  assert.equal(selectedOptionText(indexOnlySingle), 'Three');

  assert.equal(selectedOptionText(longMulti).length, 60);
  const longVisible = withGlobals({ window: fakeWin }, () => visibleText(longMulti));
  assert.match(longVisible, /First Long Option Label Alpha, Second Long Option Label Beta, Third Long Option/);
  assert.equal(withGlobals({ window: fakeWin }, () => visibleText(multiEmpty)), '');
  assert.equal(withGlobals({ window: fakeWin }, () => visibleText(multiTwo)), '[selected: Alpha, Gamma]');
  assert.equal(withGlobals({ window: fakeWin }, () => visibleText(maskedMulti)), '[field redacted: populated]');
});

test('tableExtract reports all selected options of a select multiple cell and empty when unselected', () => {
  const makeCell = (selectNode: any) => ({
    nodeType: 1,
    tagName: 'TD',
    parentElement: null,
    childNodes: [selectNode],
    children: [selectNode],
    getAttribute: () => null,
    querySelectorAll: (s: string) => (s.includes('select') ? [selectNode] : []),
    contains: (x: any) => x === selectNode,
  });
  const makeTextCell = (tag: string, text: string) => ({
    nodeType: 1,
    tagName: tag,
    parentElement: null,
    childNodes: [{ nodeType: 3, textContent: text }],
    children: [],
    textContent: text,
    getAttribute: () => null,
    querySelectorAll: () => [],
  });
  const headerRow: any = { nodeType: 1, tagName: 'TR', parentElement: null, children: [], childNodes: [], getAttribute: () => null };
  const h1 = makeTextCell('TH', 'Item');
  const h2 = makeTextCell('TH', 'Tags');
  h1.parentElement = headerRow;
  h2.parentElement = headerRow;
  headerRow.children = [h1, h2];
  headerRow.querySelectorAll = () => [h1, h2];

  const multiTwo = makeSelect({
    id: 'c1',
    multiple: true,
    items: [
      { value: 'a', text: 'Alpha', selected: true },
      { value: 'b', text: 'Beta' },
      { value: 'c', text: 'Gamma', selected: true },
    ],
  });
  const multiEmpty = makeSelect({
    id: 'c2',
    multiple: true,
    items: [{ value: 'a', text: 'Alpha' }],
  });
  const r1: any = { nodeType: 1, tagName: 'TR', parentElement: null, children: [], childNodes: [], getAttribute: () => null };
  const c1a = makeTextCell('TD', 'Row1');
  const c1b = makeCell(multiTwo);
  c1a.parentElement = r1;
  c1b.parentElement = r1;
  r1.children = [c1a, c1b];
  r1.childNodes = [c1a, c1b];
  r1.querySelectorAll = () => [c1a, c1b];

  const r2: any = { nodeType: 1, tagName: 'TR', parentElement: null, children: [], childNodes: [], getAttribute: () => null };
  const c2a = makeTextCell('TD', 'Row2');
  const c2b = makeCell(multiEmpty);
  c2a.parentElement = r2;
  c2b.parentElement = r2;
  r2.children = [c2a, c2b];
  r2.childNodes = [c2a, c2b];
  r2.querySelectorAll = () => [c2a, c2b];

  const table: any = {
    nodeType: 1,
    tagName: 'TABLE',
    parentElement: null,
    children: [headerRow, r1, r2],
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: (s: string) => (s === 'tr' ? [headerRow, r1, r2] : []),
  };
  headerRow.parentElement = table;
  r1.parentElement = table;
  r2.parentElement = table;
  const doc: any = { querySelectorAll: (s: string) => (s.includes('table') ? [table] : []), getElementById: () => null };
  const extracted = withGlobals({ window: fakeWin }, () => extractTablesFromDocument(doc, fakeWin as unknown as Window));
  assert.deepEqual(extracted.tables[0].rows, [
    ['Row1', 'Alpha, Gamma'],
    ['Row2', ''],
  ]);
});

test('read_page(element_id) formats select and select multiple with mode, selection, bounded optgroup options, disabled flags, and masking', async () => {
  const multiEmpty = makeSelect({
    id: 'tags-empty',
    multiple: true,
    items: [
      { group: 'Primary', items: [{ value: 'a', text: 'Alpha' }, { value: 'b', text: 'Beta', disabled: true }] },
      { group: 'Legacy', disabled: true, items: [{ value: 'c', text: 'Gamma' }] },
    ],
  });
  const multiPopulated = makeSelect({
    id: 'tags-pop',
    multiple: true,
    items: [
      { value: 'a', text: 'Alpha', selected: true },
      { value: 'b', text: 'Beta' },
      { value: 'c', text: 'Gamma', selected: true },
    ],
  });
  const singleSelect = makeSelect({
    id: 'region',
    items: [
      { value: '', text: '' },
      { value: 'fr', text: '', labelAttr: 'France', selected: true },
      { value: 'de', text: 'Germany' },
    ],
  });
  const emptyOptions = makeSelect({ id: 'none', items: [] });
  const manyOptions = makeSelect({
    id: 'big',
    multiple: true,
    items: Array.from({ length: 120 }, (_, i) => ({ value: `v${i}`, text: `Item ${i + 1}` })),
  });
  const maskedPopulated = makeSelect({
    id: 'cc-sel',
    multiple: true,
    attrs: { role: 'combobox', 'aria-label': 'Card number' },
    items: [
      { group: 'Saved Cards', items: [{ value: '4111', text: '4111222233334444', selected: true }] },
    ],
  });
  const maskedEmpty = makeSelect({
    id: 'otp-sel',
    attrs: { role: 'combobox', 'aria-label': 'Verification code' },
    items: [{ value: '123456', text: '123456' }],
  });

  const execRead = async (el: any): Promise<string> => {
    const res: any = await withGlobals({ window: fakeWin }, () => execute(
      { action: 'read_page', element_id: 1 },
      {
        resolveElement: (id) => (String(id) === '1' ? el : null),
        highlightElement: () => {},
        showClickEffect: () => {},
        animateCursor: () => {},
        describeElement,
        setFieldValue,
        doClick: () => ({ success: true }),
        doType: () => ({ success: true }),
      }
    ));
    assert.equal(res.success, true);
    return res.result.pageText;
  };

  const emptyText = await execRead(multiEmpty);
  assert.equal(
    emptyText,
    [
      'select multiple: selected=none',
      'Options (3):',
      'Group: Primary',
      '  - Alpha',
      '  - Beta [disabled]',
      'Group: Legacy [disabled]',
      '  - Gamma [disabled]',
    ].join('\n')
  );

  const popText = await execRead(multiPopulated);
  assert.equal(
    popText,
    [
      'select multiple: selected=Alpha, Gamma',
      'Options (3):',
      '- Alpha [selected]',
      '- Beta',
      '- Gamma [selected]',
    ].join('\n')
  );

  const singleText = await execRead(singleSelect);
  assert.equal(
    singleText,
    [
      'select: selected=France',
      'Options (3):',
      '- (empty)',
      '- France [selected]',
      '- Germany',
    ].join('\n')
  );

  assert.equal(readableText(emptyOptions).text, 'select: selected=none\nOptions (0): (none)');

  const bigText = await execRead(manyOptions);
  assert.match(bigText, /^select multiple: selected=none\nOptions \(120\):/);
  assert.match(bigText, /- Item 100/);
  assert.doesNotMatch(bigText, /- Item 101/);
  assert.match(bigText, /\.\.\. \(20 more options\)$/);

  const maskedPopText = await execRead(maskedPopulated);
  assert.equal(maskedPopText, '[field redacted: populated]');
  assert.doesNotMatch(maskedPopText, /4111|Saved Cards/);

  const maskedEmptyText = await execRead(maskedEmpty);
  assert.equal(maskedEmptyText, '[field redacted: empty]');
  assert.doesNotMatch(maskedEmptyText, /123456/);

  const container = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: [multiEmpty],
    children: [multiEmpty],
    getAttribute: () => null,
  } as unknown as Element;
  assert.equal(withGlobals({ window: fakeWin }, () => visibleText(container)), '');
});

test('element describers share resolvePreferredAriaLabel parity, avoid select option dumps, and preserve genuine aria-label', async () => {
  const labelledByNode = { nodeType: 1, tagName: 'SPAN', textContent: 'Category', innerText: 'Category' };
  const docNodes = new Map<string, any>([['lbl-cat', labelledByNode]]);
  const content = setupContentJs(docNodes);

  const selectWithLabelsAndDescribedBy = makeSelect({
    id: 'region',
    attrs: { 'aria-label': 'hint-K9P2L4M', 'aria-describedby': 'hint-K9P2L4M' },
    labels: [{ nodeType: 1, textContent: 'Region' }],
    ownerDocument: content.doc,
    items: [{ value: 'us', text: 'US', selected: true }, { value: 'eu', text: 'EU' }],
  });
  const selectInternalOnlyWithLabel = makeSelect({
    id: 'region2',
    attrs: { 'aria-label': 'hint-K9P2L4M' },
    labels: [{ nodeType: 1, textContent: 'Region' }],
    ownerDocument: content.doc,
    items: [{ value: 'us', text: 'US', selected: true }, { value: 'eu', text: 'EU' }],
  });
  const selectWithLabelledBy = makeSelect({
    id: 'cat',
    attrs: { 'aria-label': 'hint-K9P2L4M', 'aria-labelledby': 'lbl-cat' },
    ownerDocument: content.doc,
    items: [{ value: 'x', text: 'Books', selected: true }, { value: 'y', text: 'Music' }],
  });
  const selectWithTwoLabels = makeSelect({
    id: 'multi-lbl',
    attrs: { 'aria-label': 'hint-K9P2L4M' },
    labels: [{ nodeType: 1, textContent: 'Shipping' }, { nodeType: 1, textContent: 'Method' }],
    ownerDocument: content.doc,
    items: [{ value: 'std', text: 'Standard', selected: true }, { value: 'exp', text: 'Express' }],
  });
  const selectNoLabels = makeSelect({
    id: 'plain-sel',
    ownerDocument: content.doc,
    items: [{ value: 'a', text: 'Alpha', selected: true }, { value: 'b', text: 'Beta' }],
  });
  const selectEmptyNoLabels = makeSelect({
    id: 'empty-sel',
    multiple: true,
    ownerDocument: content.doc,
    items: [{ value: 'a', text: 'Alpha' }, { value: 'b', text: 'Beta' }],
  });
  const selectInternalNoLabel = makeSelect({
    id: 'r3',
    attrs: { 'aria-label': 'hint-K9P2L4M' },
    ownerDocument: content.doc,
    items: [{ value: 'a', text: 'Alpha', selected: true }, { value: 'b', text: 'Beta' }],
  });
  const inputInternalWithLabel = {
    nodeType: 1,
    tagName: 'INPUT',
    id: 'f1',
    type: 'text',
    value: 'hello',
    innerText: '',
    textContent: '',
    labels: [{ nodeType: 1, textContent: 'Display Name' }],
    ownerDocument: content.doc,
    getAttribute: (name: string) => ({ id: 'f1', type: 'text', 'aria-label': 'hint-K9P2L4M', 'aria-describedby': 'hint-K9P2L4M' }[name] ?? null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 24, right: 100, bottom: 24 }),
    closest: () => null,
  };
  const buttonFormatJson = {
    nodeType: 1,
    tagName: 'BUTTON',
    id: 'fmt',
    type: 'button',
    innerText: '',
    textContent: '',
    ownerDocument: content.doc,
    getAttribute: (name: string) => ({ id: 'fmt', type: 'button', 'aria-label': 'format-JSON' }[name] ?? null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 24, right: 40, bottom: 24 }),
    closest: () => null,
  };
  const maskedSelect = makeSelect({
    id: 'cc',
    attrs: { role: 'combobox', 'aria-label': 'Card number' },
    ownerDocument: content.doc,
    items: [{ value: '4111', text: '4111222233334444', selected: true }],
  });

  const probe = async (el: any) => {
    content.doc.activeElement = el;
    const res = await content.dispatch('EFFECT_PROBE_BEGIN');
    return res.baseline?.focus?.label;
  };
  const verifyWhat = async (el: any) => {
    content.doc.elementFromPoint = () => el;
    const res = await content.dispatch('VERIFY_CLICK_POINT', { x: 20, y: 20 });
    return res.what;
  };

  for (const [el, expectedLabel, expectedTagId] of [
    [selectWithLabelsAndDescribedBy, 'Region', 'select#region'],
    [selectInternalOnlyWithLabel, 'Region', 'select#region2'],
    [selectWithLabelledBy, 'Category', 'select#cat'],
    [selectWithTwoLabels, 'Shipping Method', 'select#multi-lbl'],
  ] as const) {
    assert.equal(resolvePreferredAriaLabel(el), expectedLabel);
    assert.equal(describeElement(el), expectedLabel);
    assert.equal(describePointElement(el), `${expectedTagId} "${expectedLabel}"`);
    assert.equal(await verifyWhat(el), `${expectedTagId} "${expectedLabel}"`);
    assert.equal(await probe(el), `select "${expectedLabel}"`);
    const summary = withGlobals({ window: fakeWin, document: content.doc }, () =>
      getElementSummary(el, 1, () => `#${el.id}`, fakeWin as unknown as Window)
    );
    assert.match(summary.summary.formatted, new RegExp(`label="${expectedLabel}"`));
    assert.doesNotMatch(summary.summary.formatted, /hint-K9P2L4M/);
  }

  assert.equal(describeElement(selectNoLabels), 'Alpha');
  assert.equal(describePointElement(selectNoLabels), 'select#plain-sel "Alpha"');
  assert.equal(await verifyWhat(selectNoLabels), 'select#plain-sel "Alpha"');

  assert.equal(describeElement(selectEmptyNoLabels), '');
  assert.equal(describePointElement(selectEmptyNoLabels), 'select#empty-sel');
  assert.equal(await verifyWhat(selectEmptyNoLabels), 'select#empty-sel');

  assert.equal(resolvePreferredAriaLabel(selectInternalNoLabel), 'hint-K9P2L4M');
  assert.equal(describeElement(selectInternalNoLabel), 'hint-K9P2L4M');
  assert.equal(describePointElement(selectInternalNoLabel), 'select#r3 "hint-K9P2L4M"');
  assert.equal(await verifyWhat(selectInternalNoLabel), 'select#r3 "hint-K9P2L4M"');
  assert.equal(await probe(selectInternalNoLabel), 'select "hint-K9P2L4M"');

  assert.equal(resolvePreferredAriaLabel(inputInternalWithLabel as unknown as Element), 'Display Name');
  assert.equal(describeElement(inputInternalWithLabel as unknown as Element), 'Display Name');
  assert.equal(describePointElement(inputInternalWithLabel as unknown as Element), 'input#f1 "Display Name"');
  assert.equal(await verifyWhat(inputInternalWithLabel), 'input#f1 "Display Name"');
  assert.equal(await probe(inputInternalWithLabel), 'textbox "Display Name"');

  assert.equal(resolvePreferredAriaLabel(buttonFormatJson as unknown as Element), 'format-JSON');
  assert.equal(describeElement(buttonFormatJson as unknown as Element), 'format-JSON');
  assert.equal(describePointElement(buttonFormatJson as unknown as Element), 'button#fmt "format-JSON"');
  assert.equal(await verifyWhat(buttonFormatJson), 'button#fmt "format-JSON"');
  assert.equal(await probe(buttonFormatJson), 'button "format-JSON"');

  assert.equal(describeElement(maskedSelect), 'Card number');
  assert.equal(describePointElement(maskedSelect), 'select#cc "Card number"');
  assert.equal(await verifyWhat(maskedSelect), 'select#cc "Card number"');
});

test('wrapped labels and self-referential aria-labelledby never dump select options or leak masked values', async () => {
  const docNodes = new Map<string, any>();
  const content = setupContentJs(docNodes);

  const wrappedMaskedSelect = makeSelect({
    id: 'cc-wrap',
    attrs: { role: 'combobox', 'aria-label': 'hint-K9P2L4M', 'aria-describedby': 'hint-K9P2L4M' },
    ownerDocument: content.doc,
    items: [{ value: '4111', text: '4111222233334444', selected: true }],
  });
  const maskedLabelWrap = {
    nodeType: 1,
    tagName: 'LABEL',
    childNodes: [{ nodeType: 3, textContent: 'Card number ' }, wrappedMaskedSelect],
    textContent: 'Card number 4111222233334444',
    innerText: 'Card number 4111222233334444',
    getAttribute: () => null,
  };
  wrappedMaskedSelect.labels = [maskedLabelWrap];

  const wrappedPlainSelect = makeSelect({
    id: 'country-wrap',
    ownerDocument: content.doc,
    items: [
      { value: 'us', text: 'United States', selected: true },
      { value: 'ca', text: 'Canada' },
    ],
  });
  const plainLabelWrap = {
    nodeType: 1,
    tagName: 'LABEL',
    childNodes: [{ nodeType: 3, textContent: 'Country ' }, wrappedPlainSelect],
    textContent: 'Country United States Canada',
    innerText: 'Country United States Canada',
    getAttribute: () => null,
  };
  wrappedPlainSelect.labels = [plainLabelWrap];

  const selfRefMaskedSelect = makeSelect({
    id: 'cc-number',
    attrs: { role: 'combobox', 'aria-labelledby': 'cc-number' },
    ownerDocument: content.doc,
    items: [{ value: '4111', text: '4111222233334444', selected: true }],
  });
  docNodes.set('cc-number', selfRefMaskedSelect);

  const selfRefMaskedHolder = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'otp-self',
    childNodes: [{ nodeType: 3, textContent: 'secret-token' }],
    textContent: 'secret-token',
    innerText: 'secret-token',
    ownerDocument: content.doc,
    getAttribute: (name: string) => ({ id: 'otp-self', role: 'textbox', 'aria-labelledby': 'otp-self' }[name] ?? null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 24, right: 100, bottom: 24 }),
    closest: () => null,
  };
  docNodes.set('otp-self', selfRefMaskedHolder);

  const selfRefPlainSelect = makeSelect({
    id: 'region-self',
    attrs: { 'aria-labelledby': 'region-self' },
    ownerDocument: content.doc,
    items: [{ value: 'us', text: 'US', selected: true }, { value: 'eu', text: 'EU' }],
  });
  docNodes.set('region-self', selfRefPlainSelect);

  const verifyWhat = async (el: any) => {
    content.doc.elementFromPoint = () => el;
    const res = await content.dispatch('VERIFY_CLICK_POINT', { x: 20, y: 20 });
    return res.what;
  };
  const probe = async (el: any) => {
    content.doc.activeElement = el;
    const res = await content.dispatch('EFFECT_PROBE_BEGIN');
    return res.baseline?.focus?.label;
  };

  assert.equal(resolvePreferredAriaLabel(wrappedMaskedSelect), 'Card number');
  assert.equal(describeElement(wrappedMaskedSelect), 'Card number');
  assert.equal(describePointElement(wrappedMaskedSelect), 'select#cc-wrap "Card number"');
  assert.equal(await verifyWhat(wrappedMaskedSelect), 'select#cc-wrap "Card number"');
  assert.equal(await probe(wrappedMaskedSelect), 'combobox "Card number"');

  assert.equal(describeElement(wrappedPlainSelect), 'Country');
  assert.equal(describePointElement(wrappedPlainSelect), 'select#country-wrap "Country"');
  assert.equal(await verifyWhat(wrappedPlainSelect), 'select#country-wrap "Country"');
  assert.equal(await probe(wrappedPlainSelect), 'select "Country"');

  for (const el of [selfRefMaskedSelect, selfRefMaskedHolder]) {
    assert.doesNotMatch(describeElement(el), /4111|secret-token/);
    assert.doesNotMatch(describePointElement(el), /4111|secret-token/);
    assert.doesNotMatch(await verifyWhat(el), /4111|secret-token/);
    assert.doesNotMatch(await probe(el), /4111|secret-token/);
  }

  assert.equal(describeElement(selfRefPlainSelect), 'US');
  assert.equal(describePointElement(selfRefPlainSelect), 'select#region-self "US"');
  assert.equal(await verifyWhat(selfRefPlainSelect), 'select#region-self "US"');
});

test('content.js controlSummary observes second selected option changes in select multiple', async () => {
  const optA = makeOption({ value: 'a', text: 'Alpha', selected: true });
  const optB = makeOption({ value: 'b', text: 'Beta', selected: false });
  const optC = makeOption({ value: 'c', text: 'Gamma', selected: false });
  const selectEl = {
    nodeType: 1,
    tagName: 'SELECT',
    id: 'tags',
    type: 'select-multiple',
    multiple: true,
    options: [optA, optB, optC],
    get selectedIndex() {
      return this.options.findIndex((o: any) => o.selected);
    },
    get value() {
      const idx = this.selectedIndex;
      return idx >= 0 ? this.options[idx].value : '';
    },
    labels: [{ nodeType: 1, textContent: 'Tags' }],
    getAttribute: (name: string) => (name === 'id' ? 'tags' : name === 'multiple' ? '' : null),
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 160, height: 80, right: 170, bottom: 90 }),
    closest: () => null,
  };
  const content = setupContentJs(new Map(), [selectEl]);
  content.doc.activeElement = content.doc.body;
  const beginRes = await content.dispatch('EFFECT_PROBE_BEGIN');
  assert.equal(beginRes.success, true);

  optC.selected = true;
  const endRes = await content.dispatch('EFFECT_PROBE_END');
  assert.equal(endRes.success, true);
  assert.equal(endRes.effect, 'dom_changed');
  assert.match(endRes.detail?.removed ?? '', /\[select select "Tags": Alpha\]/);
  assert.match(endRes.detail?.added ?? '', /\[select select "Tags": Alpha, Gamma\]/);
});

test('doType on select handles append on multiple, replace, and rejects append on single or insert on select', () => {
  const makeWritableSelect = (
    multiple: boolean,
    opts: Array<{ value: string; text: string; labelAttr?: string; selected?: boolean; disabled?: boolean; disabledAttrOnly?: boolean; groupDisabled?: boolean }>,
    multipleAttr = multiple
  ) => {
    const events: Array<string> = [];
    const options = opts.map((o) => ({
      nodeType: 1,
      tagName: 'OPTION',
      value: o.value,
      textContent: o.text,
      disabled: o.disabledAttrOnly ? undefined : Boolean(o.disabled),
      selected: Boolean(o.selected),
      parentElement: o.groupDisabled ? { tagName: 'OPTGROUP', disabled: true, getAttribute: (n: string) => (n === 'disabled' ? '' : null) } : null,
      getAttribute: (name: string) => {
        if (name === 'disabled' && (o.disabled || o.disabledAttrOnly)) return '';
        if (name === 'value') return o.value;
        if (name === 'label' && o.labelAttr !== undefined) return o.labelAttr;
        return null;
      },
    }));
    const el: any = {
      nodeType: 1,
      tagName: 'SELECT',
      multiple,
      options,
      get selectedIndex() {
        return options.findIndex((o) => o.selected);
      },
      get value() {
        const idx = options.findIndex((o) => o.selected);
        return idx >= 0 ? options[idx].value : '';
      },
      set value(v: string) {
        let matched = false;
        for (const o of options) {
          if (!matched && o.value === v) {
            o.selected = true;
            matched = true;
          } else {
            o.selected = false;
          }
        }
      },
      getAttribute: (name: string) => (name === 'multiple' && multipleAttr ? '' : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 140, height: 80, right: 140, bottom: 80 }),
      dispatchEvent: (ev: Event) => {
        events.push(ev.type);
        return true;
      },
      focus: () => {},
      scrollIntoView: () => {},
    };
    return { el, events, selected: () => options.flatMap((o) => (o.selected ? [o.value] : [])), selectedTexts: () => options.flatMap((o) => (o.selected ? [o.textContent] : [])) };
  };

  const runType = (el: any, text: string, mode: 'replace' | 'append' | 'insert', id: number | '' = 1) =>
    withGlobals({ window: fakeWin }, () => doType(id, text, false, {
      doc: { activeElement: el } as unknown as Document,
      resolveElement: () => el,
      highlightElement: () => {},
      showClickEffect: () => {},
      animateCursor: () => {},
      describeElement,
      setFieldValue,
      doClick: () => ({ success: true }),
      doType: () => ({ success: true }),
    }, mode));

  const multi = makeWritableSelect(true, [
    { value: '1', text: 'Alpha', selected: true },
    { value: '2', text: '  Beta   Option ' },
    { value: '3', text: 'Gamma', labelAttr: 'Gamma Label' },
    { value: '4', text: 'Blocked', disabled: true },
    { value: '5', text: 'AttrBlocked', disabledAttrOnly: true },
    { value: '6', text: 'GroupBlocked', groupDisabled: true },
  ]);

  const appendOk = runType(multi.el, 'beta option', 'append');
  assert.equal(appendOk.success, true);
  assert.deepEqual(multi.selected(), ['1', '2']);
  assert.deepEqual(multi.events, ['input', 'change']);

  const appendDuplicate = runType(multi.el, 'Alpha', 'append');
  assert.equal(appendDuplicate.success, true);
  assert.deepEqual(multi.selected(), ['1', '2']);
  assert.deepEqual(multi.events, ['input', 'change']);

  const appendByLabelAttr = runType(multi.el, 'Gamma Label', 'append');
  assert.equal(appendByLabelAttr.success, true);
  assert.deepEqual(multi.selected(), ['1', '2', '3']);

  const emptyTextLabelOnly = makeWritableSelect(true, [
    { value: 'fr', text: '', labelAttr: 'France' },
  ]);
  assert.equal(runType(emptyTextLabelOnly.el, '', 'replace').success, false);
  assert.equal(runType(emptyTextLabelOnly.el, '   ', 'append').success, false);
  assert.deepEqual(emptyTextLabelOnly.selected(), []);

  const appendMissing = runType(multi.el, 'Missing', 'append');
  assert.equal(appendMissing.success, false);
  assert.match(appendMissing.error ?? '', /Gamma Label/);
  assert.doesNotMatch(appendMissing.error ?? '', /AttrBlocked|Blocked|GroupBlocked/);
  assert.deepEqual(multi.selected(), ['1', '2', '3']);

  assert.equal(runType(multi.el, 'Blocked', 'append').success, false);
  assert.equal(runType(multi.el, 'AttrBlocked', 'append').success, false);
  assert.equal(runType(multi.el, 'GroupBlocked', 'append').success, false);
  assert.deepEqual(multi.selected(), ['1', '2', '3']);

  const focusedAppend = makeWritableSelect(true, [
    { value: 'x', text: 'First', selected: true },
    { value: 'y', text: 'Second' },
  ]);
  assert.equal(runType(focusedAppend.el, 'Second', 'append', '').success, true);
  assert.deepEqual(focusedAppend.selected(), ['x', 'y']);

  const insertMulti = runType(multi.el, 'Alpha', 'insert');
  assert.equal(insertMulti.success, false);
  assert.match(insertMulti.error ?? '', /mode="insert"/);
  assert.deepEqual(multi.selected(), ['1', '2', '3']);

  const replaceMulti = runType(multi.el, 'Beta Option', 'replace');
  assert.equal(replaceMulti.success, true);
  assert.deepEqual(multi.selected(), ['2']);

  const dupValues = makeWritableSelect(true, [
    { value: 'same', text: 'First Dup', selected: true },
    { value: 'same', text: 'Second Dup' },
  ]);
  assert.equal(runType(dupValues.el, 'Second Dup', 'replace').success, true);
  assert.deepEqual(dupValues.selectedTexts(), ['Second Dup']);

  const singleWithAttr = makeWritableSelect(false, [
    { value: 'a', text: 'One', selected: true },
    { value: 'b', text: 'Two' },
  ], true);
  const appendSingle = runType(singleWithAttr.el, 'Two', 'append');
  assert.equal(appendSingle.success, false);
  assert.match(appendSingle.error ?? '', /single-select/);
  assert.deepEqual(singleWithAttr.selected(), ['a']);

  const insertSingle = runType(singleWithAttr.el, 'Two', 'insert');
  assert.equal(insertSingle.success, false);
  assert.match(insertSingle.error ?? '', /mode="insert"/);
  assert.deepEqual(singleWithAttr.selected(), ['a']);
});
