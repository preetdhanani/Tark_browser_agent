
import {
  extractPageTextFromDocument,
  extractFullPageTextFromDocument,
  finishPageText,
  collapseRepeatedRuns,
  capPageText,
  PAGE_TEXT_CAP
} from './pageText.ts';
import { generateDocId, getElementFromMap, isAttached, resolveElementWithStatus } from './refMap.ts';
import type { ElementMap, ResolveElementResult } from './refMap.ts';
import { associatedLabelText, childImgAltTexts, childSvgIconHints, computeRole, computeFieldKind, computeFormKind, computeHrefDomain, elementDisambiguationInfo, getElementSummary as formatElementSummary, getFocusedElementInfo, isControlChecked, isControlDisabled, MASKED_FIELD_KINDS, proxyCheckableKind, selectedOptionText, siblingLabelText, visibleElementText } from './perception.ts';
import type { FormattedElement, ElementInfoRecord } from './perception.ts';
import { computeSectionContexts } from './sectionContext.ts';
import {
  getCssPath,
  findInteractiveElements,
  isVisible,
  labeledControl,
  orderByViewport,
  viewportPosition
} from './snapshot.ts';

export interface SnapshotOptions {
  maxElements?: number;
  withElementInfo?: boolean;
  showBadges?: boolean;
}

export interface ScrollState {
  scrollY: number;
  pageHeight: number;
  viewportHeight: number;
}

export interface DomSnapshot {
  title: string;
  url: string;
  domain: string;
  scrollState: ScrollState;
  elementCount: number;
  omittedCount: number;
  elementsText: string;
  elements: Array<FormattedElement>;
  refs: Array<number>;
  shownRefs: Array<number>;
  elementInfo: Record<string | number, ElementInfoRecord>;
  focused: ElementInfoRecord | null;
  pageText: string;
}

export function omittedElementsNote(omitted: number): string {
  return `[+${omitted} more interactive elements not listed - scroll to bring them into view, or use find to search them]`;
}


export const FIND_MAX_MATCHES = 8;

const FIND_TOKEN_RE = /[\p{L}\p{N}]+/gu;

export interface FindFields {
  text: string;
  ariaLabel: string;
  placeholder: string;
  name: string;
  title: string;
  alt: string;
  hrefPath: string;
  role: string;
  id?: string;
  state?: string;
  value?: string;
  section?: string;
}

export interface FindCandidate<T> {
  item: T;
  fields: FindFields;
  inViewport: boolean;
  distance: number;
}

const FIND_FIELD_WEIGHTS: Array<[keyof FindFields, number]> = [
  ['text', 3], ['ariaLabel', 3], ['placeholder', 2], ['name', 2], ['id', 2], ['state', 2], ['title', 2], ['alt', 2], ['section', 2], ['value', 1], ['hrefPath', 1], ['role', 1]
];

const CHECKABLE_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);

const FIND_FILLER = new Set(['a', 'an', 'the', 'or', 'and', 'of', 'to', 'for', 'on', 'in', 'link', 'button', 'element', 'page', 'field', 'input', 'box', 'tab', 'icon', 'menu', 'item']);

export function findQueryTokens(query: string): Array<string> {
  const raw = String(query).toLowerCase().match(FIND_TOKEN_RE);
  if (!raw) return [];
  const all = [...new Set(raw)];
  const meaningful = all.filter((t) => !FIND_FILLER.has(t));
  return meaningful.length ? meaningful : all;
}

function fieldWords(value: string): Array<string> {
  const raw = String(value ?? '').toLowerCase().match(FIND_TOKEN_RE) ?? [];
  return [...raw, ...raw.flatMap((t) => t.split(/(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u))];
}

function wordMatches(token: string, words: Set<string>): boolean {
  if (words.has(token)) return true;
  for (const w of words) {
    if ((token.length >= 4 && w.startsWith(token)) || (w.length >= 4 && token.startsWith(w))) return true;
  }
  return false;
}

function findNorm(text: string): string {
  return String(text ?? '').toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function scoreFindCandidate(fields: FindFields, tokens: Array<string>): number {
  if (tokens.length === 0) return 0;
  const fieldTokens = new Map<keyof FindFields, Set<string>>();
  for (const [field] of FIND_FIELD_WEIGHTS) {
    fieldTokens.set(field, new Set(fieldWords(String(fields[field] ?? ''))));
  }
  let score = 0;
  for (const token of tokens) {
    for (const [field, weight] of FIND_FIELD_WEIGHTS) {
      const words = fieldTokens.get(field);
      if (words && wordMatches(token, words)) {
        score += weight;
        break;
      }
    }
  }
  if (tokens.length > 1) {
    const phrase = tokens.join(' ');
    if (findNorm(fields.text).includes(phrase) || findNorm(fields.ariaLabel).includes(phrase)) score += 4;
  }
  return score;
}

export interface RankedFind<T> {
  item: T;
  score: number;
}

export function rankFindCandidates<T>(candidates: Array<FindCandidate<T>>, query: string): Array<RankedFind<T>> {
  const tokens = findQueryTokens(query);
  if (tokens.length === 0) return [];
  const scored = candidates.map((c, order) => ({
    item: c.item,
    order,
    inViewport: c.inViewport,
    score: scoreFindCandidate(c.fields, tokens)
  }));
  const hits = scored.filter((s) => s.score > 0);
  hits.sort((a, b) => b.score - a.score || (a.inViewport === b.inViewport ? a.order - b.order : a.inViewport ? -1 : 1));
  return hits.map(({ item, score }) => ({ item, score }));
}

export function nearestFindLabels<T>(candidates: Array<FindCandidate<T>>, query: string, count: number = 5): Array<string> {
  const tokens = findQueryTokens(query).filter((t) => t.length >= 3);
  const labelOf = (c: FindCandidate<T>): string => {
    const f = c.fields;
    return [f.text, f.ariaLabel, f.placeholder, f.name, f.title, f.alt].find((v) => String(v ?? '').trim() !== '') ?? '';
  };
  let pool: Array<FindCandidate<T>>;
  if (tokens.length > 0) {
    const relaxed = candidates.map((c, order) => {
      let hits = 0;
      for (const token of tokens) {
        for (const [field] of FIND_FIELD_WEIGHTS) {
          const raw = String(c.fields[field] ?? '').toLowerCase().match(FIND_TOKEN_RE) ?? [];
          if (raw.some((ft) => ft.length >= 3 && (ft.startsWith(token) || token.startsWith(ft)))) {
            hits++;
            break;
          }
        }
      }
      return { c, order, hits };
    });
    const withHits = relaxed.filter((r) => r.hits > 0)
      .sort((a, b) => b.hits - a.hits || (a.c.inViewport === b.c.inViewport ? a.order - b.order : a.c.inViewport ? -1 : 1))
      .map((r) => r.c);
    const rest = candidates.filter((c) => !withHits.includes(c))
      .sort((a, b) => a.distance - b.distance);
    pool = [...withHits, ...rest];
  } else {
    pool = [...candidates].sort((a, b) => a.distance - b.distance);
  }
  const labels: Array<string> = [];
  for (const c of pool) {
    const label = labelOf(c).replaceAll(/\s+/g, ' ').trim().slice(0, 60);
    if (label && !labels.includes(label)) labels.push(label);
    if (labels.length >= count) break;
  }
  return labels;
}

export interface FindElementMatch {
  id: number;
  line: string;
  score: number;
}

export interface FindElementsResult {
  query: string;
  foundCount: number;
  shownCount: number;
  tied: boolean;
  matches: Array<FindElementMatch>;
  nearestLabels?: Array<string>;
}

export function formatFindMessage(result: {
  query: string; foundCount: number; shownCount: number; matches: Array<{ line: string }>; nearestLabels?: Array<string>;
}): string {
  if (result.foundCount === 0) {
    const labels = (result.nearestLabels ?? []).join(', ');
    return `No element on this page matches "${result.query}".`
      + (labels ? ` Labels nearest your words: ${labels}.` : '')
      + ' Try other words and call find again.';
  }
  const cut = result.foundCount > result.shownCount ? ' (best matches)' : '';
  return `FOUND ${result.foundCount} match${result.foundCount === 1 ? '' : 'es'} for "${result.query}" - showing ${result.shownCount}${cut}.`
    + ` The ids below work like the ones in the ELEMENTS list:\n${result.matches.map((m) => m.line).join('\n')}`;
}

export class DOMCompressor {
  elementMap: ElementMap;
  counter: number;
  docId: string;
  elements?: Array<FormattedElement>;
  elementInfo: Record<string | number, ElementInfoRecord>;
  foundElements: Map<number, WeakRef<Element> | Element>;
  elementIds: WeakMap<Element, number>;
  nextId: number;

  constructor() {
    this.elementMap = new Map();
    this.counter = 0;
    this.docId = this.generateDocId();
    this.elementInfo = {};
    this.foundElements = new Map();
    this.elementIds = new WeakMap();
    this.nextId = 0;
  }

  private assignElementId(el: Element): number {
    const existing = this.elementIds.get(el);
    if (existing !== undefined) return existing;
    this.nextId = Math.max(this.nextId, this.counter, ...this.elementMap.keys(), ...this.foundElements.keys()) + 1;
    this.elementIds.set(el, this.nextId);
    return this.nextId;
  }

  generateDocId(): string {
    return generateDocId(typeof crypto !== 'undefined' ? crypto : undefined);
  }

  getSnapshot(options: SnapshotOptions = {}): DomSnapshot {
    const maxElements = typeof options.maxElements === 'number' && options.maxElements >= 0 ? options.maxElements : 120;
    const doc = typeof document !== 'undefined' ? document : undefined;
    const win = typeof window !== 'undefined' ? window : undefined;
    this.docId = this.docId || this.generateDocId();

    const title = (doc && doc.title) || 'Untitled Page';
    const url = (win && win.location && win.location.href) || '';
    const scrollY = Math.round((win && win.scrollY) || 0);
    const pageHeight = Math.round((doc && doc.documentElement && doc.documentElement.scrollHeight) || 0);
    const viewportHeight = (win && win.innerHeight) || 0;

    let domain: string;
    try {
      domain = (win && win.location && win.location.hostname) || '';
    } catch {
      domain = '';
    }

    if (maxElements === 0) {
      return {
        title,
        url,
        domain,
        scrollState: { scrollY, pageHeight, viewportHeight },
        elementCount: 0,
        omittedCount: 0,
        elementsText: '',
        elements: [],
        refs: [],
        shownRefs: [],
        elementInfo: {},
        focused: getFocusedElementInfo(doc, win),
        pageText: this.extractPageText()
      };
    }

    this.elementInfo = {};
    for (const [id, ref] of Array.from(this.elementMap.entries())) {
      const existingEl = ref instanceof WeakRef ? ref.deref() : ref;
      if (!existingEl || !isAttached(existingEl, doc)) {
        this.elementMap.delete(id);
        this.foundElements.delete(id);
      }
    }

    const interactiveElements = this.findInteractiveElements();
    const ordered = orderByViewport(interactiveElements, win);
    const sectionContexts = this.sectionContextsFor(ordered, win);
    const listed = ordered.slice(0, maxElements);
    const omittedCount = ordered.length - listed.length;

    const formattedElements: Array<FormattedElement> = [];

    for (const el of listed) {
      const id = this.assignElementId(el);
      if (id > this.counter) this.counter = id;
      if (typeof WeakRef !== 'undefined') {
        this.elementMap.set(id, new WeakRef(el));
      } else {
        this.elementMap.set(id, el);
      }

      const info = this.getElementSummary(el, id, sectionContexts.get(el));
      formattedElements.push(info);
    }

    this.elements = formattedElements;

    const elementLines = formattedElements.map((e) => e.formatted);
    const elementsText = omittedCount > 0
      ? [...elementLines, omittedElementsNote(omittedCount)].join('\n')
      : elementLines.join('\n');

    const windowRefs = formattedElements.map((e) => e.id);
    const windowRefSet = new Set(windowRefs);
    for (const id of Array.from(this.foundElements.keys())) {
      if (windowRefSet.has(id)) {
        this.foundElements.delete(id);
        continue;
      }
      const ref = this.foundElements.get(id);
      if (!ref) continue;
      const el = ref instanceof WeakRef ? ref.deref() : ref;
      if (!el || !isAttached(el, doc)) {
        this.foundElements.delete(id);
        continue;
      }
      this.elementMap.set(id, ref);
      this.getElementSummary(el, id, sectionContexts.get(el));
    }

    const refs = Array.from(new Set([...windowRefs, ...this.elementMap.keys()]));

    return {
      title,
      url,
      domain,
      scrollState: { scrollY, pageHeight, viewportHeight },
      elementCount: interactiveElements.length,
      omittedCount,
      elementsText,
      elements: formattedElements,
      refs,
      shownRefs: windowRefs,
      elementInfo: this.elementInfo || {},
      focused: getFocusedElementInfo(doc, win),
      pageText: this.extractPageText()
    };
  }

  extractPageText(): string {
    const doc = typeof document !== 'undefined' ? document : undefined;
    const win = typeof window !== 'undefined' ? window : undefined;
    return extractPageTextFromDocument(doc, win);
  }

  extractFullPageText(): string {
    const doc = typeof document !== 'undefined' ? document : undefined;
    const win = typeof window !== 'undefined' ? window : undefined;
    return extractFullPageTextFromDocument(doc, win);
  }

  finishPageText(text: string): string {
    return finishPageText(text);
  }

  collapseRepeatedRuns(text: string): string {
    return collapseRepeatedRuns(text);
  }

  capPageText(text: string, cap = PAGE_TEXT_CAP, total = text.length): string {
    return capPageText(text, cap, total);
  }

  getElement(id: number | string): Element | null {
    const doc = typeof document !== 'undefined' ? document : undefined;
    return getElementFromMap(this.elementMap, id, doc);
  }

  resolveElementWithStatus(id: number | string, expectedDocId?: string): ResolveElementResult {
    const doc = typeof document !== 'undefined' ? document : undefined;
    return resolveElementWithStatus(this.elementMap, id, this.docId, expectedDocId, doc);
  }

  getCssPath(el: Element): string {
    const doc = typeof document !== 'undefined' ? document : undefined;
    return getCssPath(el, doc);
  }

  findInteractiveElements(): Array<Element> {
    const doc = typeof document !== 'undefined' ? document : undefined;
    return findInteractiveElements(doc);
  }

  private sectionContextsFor(elements: Array<Element>, win?: Window | null): Map<Element, string> {
    const isMaskedElement = (el: Element): boolean => {
      const tag = (el.tagName || '').toLowerCase();
      const type = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '') : '';
      const kind = this.computeFieldKind(el, tag, type);
      return Boolean(kind && MASKED_FIELD_KINDS.has(kind));
    };
    const candidates = elements.map((el) => ({ el, ...elementDisambiguationInfo(el, win) }));
    return computeSectionContexts(candidates, { win, isMaskedElement });
  }

  findElements(query: string): FindElementsResult {
    const win = typeof window !== 'undefined' ? window : undefined;
    const candidates = this.findInteractiveElements();
    const sectionContexts = this.sectionContextsFor(candidates, win);
    const records: Array<FindCandidate<Element>> = candidates.map((el) => {
      const pos = viewportPosition(el, win);
      const tag = (el.tagName || '').toLowerCase();
      const type = ((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
      const rawHref = 'href' in el && typeof el.href === 'string' ? el.href : ((el.getAttribute && el.getAttribute('href')) || '');
      let hrefPath = '';
      if (rawHref) {
        try {
          const target = new URL(rawHref, win && win.location ? win.location.href : undefined);
          hrefPath = `${target.pathname}${target.search}`;
        } catch {
          hrefPath = '';
        }
      }
      const attr = (name: string): string => (el.getAttribute && el.getAttribute(name)) || '';
      const rawProxy = tag === 'label' ? labeledControl(el) : null;
      const rawProxyTag = rawProxy ? (rawProxy.tagName || '').toLowerCase() : '';
      const rawProxyType = rawProxy
        ? (((rawProxy.getAttribute && rawProxy.getAttribute('type')) || ('type' in rawProxy && typeof rawProxy.type === 'string' ? rawProxy.type : '') || '').toLowerCase())
        : '';
      const proxy = rawProxy && !(rawProxyTag === 'input' && rawProxyType === 'hidden') ? rawProxy : null;
      const proxyTag = proxy ? rawProxyTag : '';
      const proxyType = proxy ? rawProxyType : '';
      const proxyAttr = (name: string): string => (proxy && proxy.getAttribute && proxy.getAttribute(name)) || '';
      const proxyKind = proxyCheckableKind(proxy);
      const elRole = attr('role').toLowerCase();
      const isCheckable = (tag === 'input' && (type === 'checkbox' || type === 'radio'))
        || Boolean(proxyKind)
        || CHECKABLE_ROLES.has(elRole)
        || (typeof el.getAttribute === 'function' && el.getAttribute('aria-checked') !== null);
      const stateTokens: Array<string> = [];
      if (isCheckable) {
        const isChecked = isControlChecked(el) || Boolean(proxyKind && proxy && isControlChecked(proxy));
        stateTokens.push(isChecked ? 'checked' : 'unchecked');
      }
      if (isControlDisabled(el) || (proxy ? isControlDisabled(proxy) : false)) stateTokens.push('disabled');
      if (attr('aria-selected') === 'true') stateTokens.push('selected');
      if (attr('aria-pressed') === 'true') stateTokens.push('pressed');
      if (attr('aria-invalid') === 'true') stateTokens.push('invalid');
      const expandedAttr = typeof el.getAttribute === 'function' ? el.getAttribute('aria-expanded') : null;
      if (expandedAttr === 'true') stateTokens.push('expanded');
      else if (expandedAttr === 'false') stateTokens.push('collapsed');

      const fieldKind = this.computeFieldKind(el, tag, type);
      const proxyFieldKind = proxy ? this.computeFieldKind(proxy, proxyTag, proxyType) : undefined;
      const isMasked = Boolean((fieldKind && MASKED_FIELD_KINDS.has(fieldKind)) || (proxyFieldKind && MASKED_FIELD_KINDS.has(proxyFieldKind)));
      let valueField = '';
      if (!isMasked) {
        if (tag === 'select') {
          valueField = selectedOptionText(el);
        } else if (tag === 'input' || tag === 'textarea') {
          if (type === 'checkbox' || type === 'radio') {
            valueField = attr('value');
          } else if (type !== 'hidden' && type !== 'file' && type !== 'password' && type !== 'submit' && type !== 'button' && type !== 'reset' && type !== 'image') {
            const rawVal = 'value' in el && typeof el.value === 'string' ? el.value : attr('value');
            valueField = rawVal ? rawVal.slice(0, 80) : '';
          }
        }
      }

      const buttonValue = tag === 'input' && (type === 'submit' || type === 'button' || type === 'reset') && 'value' in el && typeof el.value === 'string'
        ? el.value
        : '';
      const sibLabel = siblingLabelText(el, tag, type);
      const safeText = isMasked ? '' : visibleElementText(el);
      const fields: FindFields = {
        text: [safeText, buttonValue, sibLabel].filter(Boolean).join(' '),
        ariaLabel: [attr('aria-label'), proxyAttr('aria-label'), associatedLabelText(el), sibLabel].filter(Boolean).join(' '),
        placeholder: attr('placeholder'),
        name: [attr('name'), proxyAttr('name')].filter(Boolean).join(' '),
        title: attr('title'),
        alt: [attr('alt'), ...childImgAltTexts(el), ...childSvgIconHints(el, win)].filter(Boolean).join(' '),
        hrefPath,
        role: [this.computeRole(el, tag, type), proxy ? this.computeRole(proxy, proxyTag, proxyType) : ''].filter(Boolean).join(' '),
        id: [el.id || attr('id'), attr('for'), proxy ? (proxy.id || proxyAttr('id')) : ''].filter(Boolean).join(' '),
        state: stateTokens.join(' '),
        value: valueField,
        section: sectionContexts.get(el) ?? ''
      };
      return { item: el, fields, inViewport: pos.inViewport, distance: pos.distance };
    });

    const ranked = rankFindCandidates(records, query);
    const foundCount = ranked.length;
    const top = ranked.slice(0, FIND_MAX_MATCHES);

    const matches: Array<FindElementMatch> = top.map(({ item, score }) => {
      const id = this.assignElementId(item);
      const entry: WeakRef<Element> | Element = typeof WeakRef !== 'undefined' ? new WeakRef(item) : item;
      this.elementMap.set(id, entry);
      const summary = this.getElementSummary(item, id, sectionContexts.get(item));
      this.foundElements.set(id, entry);
      return { id, line: summary.formatted, score };
    });

    const result: FindElementsResult = {
      query,
      foundCount,
      shownCount: matches.length,
      tied: matches.length >= 2 && matches[0].score === matches[1].score,
      matches
    };
    if (foundCount === 0) result.nearestLabels = nearestFindLabels(records, query);
    return result;
  }

  isVisible(el: Element): boolean {
    return isVisible(el);
  }

  computeRole(el: Element, tagName: string, type: string): string {
    return computeRole(el, tagName, type);
  }

  computeFieldKind(el: Element, tagName: string, type: string): string | undefined {
    return computeFieldKind(el, tagName, type);
  }

  computeFormKind(el: Element): string | undefined {
    return computeFormKind(el);
  }

  computeHrefDomain(el: Element, tagName: string): string | undefined {
    const win = typeof window !== 'undefined' ? window : undefined;
    return computeHrefDomain(el, tagName, win && win.location ? win.location.href : undefined);
  }

  getElementSummary(el: Element, id: number, sectionHeading?: string): FormattedElement {
    const win = typeof window !== 'undefined' ? window : undefined;
    const { summary, info } = formatElementSummary(el, id, (element) => this.getCssPath(element), win, sectionHeading);
    this.elementInfo = this.elementInfo || {};
    this.elementInfo[id] = info;
    return summary;
  }
}
