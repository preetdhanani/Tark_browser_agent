export const MAX_SECTION_HEADING_LEN = 48;
export const MAX_HEADER_RAW_LEN = 120;
const MAX_ANCESTOR_DEPTH = 6;

const EXPLICIT_HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LEGEND', 'SUMMARY']);
const HARD_STOP_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR']);
const HARD_STOP_ROLES = new Set(['main', 'table', 'grid', 'row', 'rowgroup']);
const SCOPED_LANDMARK_TAGS = new Set(['SECTION', 'ARTICLE', 'ASIDE', 'DETAILS', 'DIALOG', 'NAV']);
const SCOPED_LANDMARK_ROLES = new Set(['dialog', 'alertdialog', 'region', 'tabpanel']);
const ARIA_LABEL_TAGS = new Set(['SECTION', 'ARTICLE', 'ASIDE', 'FIELDSET', 'DIALOG']);
const ARIA_LABEL_ROLES = new Set(['region', 'group', 'dialog', 'alertdialog', 'tabpanel']);
const HIDDEN_SUBTREE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'INPUT', 'SELECT', 'TEXTAREA', 'BUTTON']);
const SKIP_TEXT_ROLES = new Set(['button', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
const WRAPPER_REJECT_TAGS = new Set(['NAV', 'SECTION', 'ARTICLE', 'TABLE', 'FORM']);
const TITLE_CLASS_TOKENS = new Set(['title', 'heading']);
const HEADER_CLASS_TOKENS = new Set(['title', 'heading', 'header']);
const EXCLUDED_HEADER_TOKENS = new Set([
  'actions', 'action', 'toolbar', 'controls', 'buttons', 'nav', 'menu', 'breadcrumb', 'footer', 'meta', 'badge', 'count', 'status'
]);
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

export interface SectionContextOptions {
  win?: Window | null;
  isMaskedElement: (el: Element) => boolean;
}

interface SectionContextCache {
  hidden: WeakMap<Element, boolean>;
  candidateHeading: WeakMap<Element, string>;
}

function isCachedHidden(el: Element, win: Window | null | undefined, cache?: SectionContextCache): boolean {
  if (!cache) return isHiddenNode(el, win);
  const existing = cache.hidden.get(el);
  if (existing !== undefined) return existing;
  const hidden = isHiddenNode(el, win);
  cache.hidden.set(el, hidden);
  return hidden;
}

export interface SectionCandidate {
  el: Element;
  key: string;
  label: string;
}

function stripQuotesAndControls(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code === 34 || code <= 31 || code === 127 ? ' ' : text[i];
  }
  return out;
}

function normalizeHeadingRaw(raw: string): string {
  return stripQuotesAndControls(raw).replaceAll(/\s+/g, ' ').trim();
}

export function sanitizeSectionHeading(raw: string): string {
  const normalized = normalizeHeadingRaw(raw);
  if (!normalized || !HAS_ALNUM_RE.test(normalized)) return '';
  return normalized.slice(0, MAX_SECTION_HEADING_LEN).trim();
}

function attrOf(el: Element, name: string): string {
  return typeof el.getAttribute === 'function' ? (el.getAttribute(name) || '') : '';
}

function classTokens(el: Element): Array<string> {
  const raw = attrOf(el, 'class') || (typeof el.className === 'string' ? el.className : '');
  if (!raw) return [];
  return raw.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function hasExcludedHeaderToken(el: Element): boolean {
  return classTokens(el).some((t) => EXCLUDED_HEADER_TOKENS.has(t));
}

function isExplicitHeading(el: Element): boolean {
  if (EXPLICIT_HEADING_TAGS.has((el.tagName || '').toUpperCase())) return true;
  return attrOf(el, 'role').toLowerCase() === 'heading';
}

function isTitleTokenEl(el: Element): boolean {
  const tokens = classTokens(el);
  if (tokens.some((t) => EXCLUDED_HEADER_TOKENS.has(t))) return false;
  return tokens.some((t) => TITLE_CLASS_TOKENS.has(t));
}

function isHeaderWrapper(el: Element): boolean {
  if ((el.tagName || '').toUpperCase() === 'HEADER') return true;
  const tokens = classTokens(el);
  if (tokens.some((t) => EXCLUDED_HEADER_TOKENS.has(t))) return false;
  return tokens.some((t) => HEADER_CLASS_TOKENS.has(t));
}

function isHardStop(el: Element): boolean {
  if (HARD_STOP_TAGS.has((el.tagName || '').toUpperCase())) return true;
  return HARD_STOP_ROLES.has(attrOf(el, 'role').toLowerCase());
}

function isScopedLandmark(el: Element): boolean {
  if (SCOPED_LANDMARK_TAGS.has((el.tagName || '').toUpperCase())) return true;
  return SCOPED_LANDMARK_ROLES.has(attrOf(el, 'role').toLowerCase());
}

function supportsAriaLabel(el: Element): boolean {
  if (ARIA_LABEL_TAGS.has((el.tagName || '').toUpperCase())) return true;
  return ARIA_LABEL_ROLES.has(attrOf(el, 'role').toLowerCase());
}

function isHiddenNode(el: Element, win?: Window | null): boolean {
  if (typeof el.getAttribute === 'function' && el.getAttribute('hidden') !== null) return true;
  if (attrOf(el, 'aria-hidden').toLowerCase() === 'true') return true;
  const inline = attrOf(el, 'style');
  if (/display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s|;|$)/i.test(inline)) return true;
  if (win && typeof win.getComputedStyle === 'function') {
    try {
      const style = win.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1 || node.nodeType === undefined;
}

function hasHiddenOrSkippedAncestor(el: Element, options: SectionContextOptions, cache?: SectionContextCache): boolean {
  let cur: Element | null = el.parentElement;
  for (let depth = 0; cur && depth < 64; depth++) {
    if (HIDDEN_SUBTREE_TAGS.has((cur.tagName || '').toUpperCase())) return true;
    if (isCachedHidden(cur, options.win, cache)) return true;
    if (options.isMaskedElement(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function nodeContainsEl(container: Element, target: Element): boolean {
  if (typeof container.contains === 'function') {
    try {
      return container.contains(target);
    } catch {
      return false;
    }
  }
  let cur: Element | null = target;
  for (let depth = 0; cur && depth < 64; depth++) {
    if (cur === container) return true;
    cur = cur.parentElement;
  }
  return false;
}

function collectSafeText(
  node: Node,
  targetEl: Element,
  options: SectionContextOptions,
  allowLinks: boolean,
  out: Array<string>,
  cache?: SectionContextCache
): void {
  if (node.nodeType === 3) {
    if (node.textContent) out.push(node.textContent);
    return;
  }
  if (!isElementNode(node)) return;
  if (node === targetEl || nodeContainsEl(node, targetEl)) return;
  const tag = (node.tagName || '').toUpperCase();
  if (SKIP_TEXT_TAGS.has(tag)) return;
  const role = attrOf(node, 'role').toLowerCase();
  if (SKIP_TEXT_ROLES.has(role)) return;
  if (!allowLinks && (tag === 'A' || role === 'link')) return;
  if (isCachedHidden(node, options.win, cache)) return;
  if (options.isMaskedElement(node)) return;
  if (hasExcludedHeaderToken(node)) return;
  if (node.childNodes && node.childNodes.length > 0) {
    for (const child of Array.from(node.childNodes)) {
      collectSafeText(child, targetEl, options, allowLinks, out, cache);
    }
    return;
  }
  if (node.textContent) out.push(node.textContent);
}

function readHeadingText(
  el: Element,
  targetEl: Element,
  options: SectionContextOptions,
  maxRawLen?: number,
  cache?: SectionContextCache
): string {
  if (el === targetEl || nodeContainsEl(el, targetEl)) return '';
  if (isCachedHidden(el, options.win, cache) || options.isMaskedElement(el)) return '';
  const withoutLinks: Array<string> = [];
  collectSafeText(el, targetEl, options, false, withoutLinks, cache);
  let raw = normalizeHeadingRaw(withoutLinks.join(' '));
  if (!raw || !HAS_ALNUM_RE.test(raw)) {
    const withLinks: Array<string> = [];
    collectSafeText(el, targetEl, options, true, withLinks, cache);
    raw = normalizeHeadingRaw(withLinks.join(' '));
  }
  if (!raw || !HAS_ALNUM_RE.test(raw)) return '';
  if (maxRawLen !== undefined && raw.length > maxRawLen) return '';
  return sanitizeSectionHeading(raw);
}

function hasRejectedWrapperDescendant(wrapper: Element): boolean {
  if (!wrapper.children) return false;
  for (const child of Array.from(wrapper.children)) {
    if (WRAPPER_REJECT_TAGS.has((child.tagName || '').toUpperCase())) return true;
    if (hasRejectedWrapperDescendant(child)) return true;
  }
  return false;
}

function findNestedHeadingInWrapper(
  wrapper: Element,
  targetEl: Element,
  options: SectionContextOptions,
  cache?: SectionContextCache
): string {
  if (!wrapper.children) return '';
  for (const child of Array.from(wrapper.children)) {
    if (child === targetEl || nodeContainsEl(child, targetEl)) continue;
    if (isCachedHidden(child, options.win, cache) || options.isMaskedElement(child)) continue;
    if (isExplicitHeading(child)) {
      const text = readHeadingText(child, targetEl, options, undefined, cache);
      if (text) return text;
    } else if (isTitleTokenEl(child)) {
      const text = readHeadingText(child, targetEl, options, MAX_HEADER_RAW_LEN, cache);
      if (text) return text;
    }
    const nested = findNestedHeadingInWrapper(child, targetEl, options, cache);
    if (nested) return nested;
  }
  return '';
}

function extractFromCandidate(
  candidate: Element,
  targetEl: Element,
  options: SectionContextOptions,
  cache?: SectionContextCache
): string {
  if (candidate === targetEl || nodeContainsEl(candidate, targetEl)) return '';
  if (cache) {
    const cached = cache.candidateHeading.get(candidate);
    if (cached !== undefined) return cached;
  }
  let heading = '';
  if (!isCachedHidden(candidate, options.win, cache) && !options.isMaskedElement(candidate)) {
    if (isExplicitHeading(candidate)) {
      heading = readHeadingText(candidate, targetEl, options, undefined, cache);
    } else if (isHeaderWrapper(candidate)) {
      const nested = findNestedHeadingInWrapper(candidate, targetEl, options, cache);
      if (nested) {
        heading = nested;
      } else if (!hasRejectedWrapperDescendant(candidate)) {
        heading = readHeadingText(candidate, targetEl, options, MAX_HEADER_RAW_LEN, cache);
      }
    }
  }
  if (cache) cache.candidateHeading.set(candidate, heading);
  return heading;
}

interface IdLookupScope {
  getElementById(id: string): Element | null;
}

function isIdLookupScope(node: Node | null | undefined): node is Node & IdLookupScope {
  return Boolean(node && 'getElementById' in node && typeof node.getElementById === 'function');
}

function lookupElementById(el: Element, id: string): Element | null {
  if (!id) return null;
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  if (isIdLookupScope(root)) {
    const inRoot = root.getElementById(id);
    if (inRoot) return inRoot;
  }
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
}

function landmarkAriaHeading(
  container: Element,
  targetEl: Element,
  options: SectionContextOptions,
  cache?: SectionContextCache
): string {
  if (!supportsAriaLabel(container) || options.isMaskedElement(container) || isCachedHidden(container, options.win, cache)) {
    return '';
  }
  const labelledBy = normalizeHeadingRaw(attrOf(container, 'aria-labelledby'));
  if (labelledBy) {
    const parts: Array<string> = [];
    for (const refId of labelledBy.split(/\s+/)) {
      const refEl = lookupElementById(container, refId);
      if (!refEl || hasHiddenOrSkippedAncestor(refEl, options, cache)) continue;
      const text = readHeadingText(refEl, targetEl, options, undefined, cache);
      if (text) parts.push(text);
    }
    const joined = sanitizeSectionHeading(parts.join(' '));
    if (joined) return joined;
  }
  return sanitizeSectionHeading(attrOf(container, 'aria-label'));
}

export function resolveSectionHeading(
  el: Element,
  options: SectionContextOptions,
  cache?: SectionContextCache
): string {
  let childOnPath: Element = el;
  let container: Element | null = el.parentElement;
  for (let depth = 0; container && depth < MAX_ANCESTOR_DEPTH; depth++) {
    if (isHardStop(container)) return '';
    if ('previousElementSibling' in childOnPath) {
      let prev: Element | null = childOnPath.previousElementSibling;
      while (prev) {
        const heading = extractFromCandidate(prev, el, options, cache);
        if (heading) return heading;
        prev = prev.previousElementSibling;
      }
    } else {
      const children = container.children ? Array.from(container.children) : [];
      const idx = children.indexOf(childOnPath);
      for (let i = idx - 1; i >= 0; i--) {
        const heading = extractFromCandidate(children[i], el, options, cache);
        if (heading) return heading;
      }
    }
    const ariaHeading = landmarkAriaHeading(container, el, options, cache);
    if (ariaHeading) return ariaHeading;
    if (isHeaderWrapper(container)) {
      if ('nextElementSibling' in childOnPath) {
        let next: Element | null = childOnPath.nextElementSibling;
        while (next) {
          if (isExplicitHeading(next) || isTitleTokenEl(next)) {
            const maxLen = isExplicitHeading(next) ? undefined : MAX_HEADER_RAW_LEN;
            const heading = readHeadingText(next, el, options, maxLen, cache);
            if (heading) return heading;
          }
          next = next.nextElementSibling;
        }
      } else {
        const children = container.children ? Array.from(container.children) : [];
        const idx = children.indexOf(childOnPath);
        if (idx >= 0) {
          for (let i = idx + 1; i < children.length; i++) {
            const sibling = children[i];
            if (!isExplicitHeading(sibling) && !isTitleTokenEl(sibling)) continue;
            const maxLen = isExplicitHeading(sibling) ? undefined : MAX_HEADER_RAW_LEN;
            const heading = readHeadingText(sibling, el, options, maxLen, cache);
            if (heading) return heading;
          }
        }
      }
    }
    if (isScopedLandmark(container)) return '';
    childOnPath = container;
    container = container.parentElement;
  }
  return '';
}

export function computeSectionContexts(
  candidates: Array<SectionCandidate>,
  options: SectionContextOptions
): Map<Element, string> {
  const result = new Map<Element, string>();
  const groups = new Map<string, Array<SectionCandidate>>();
  for (const candidate of candidates) {
    if (!candidate.key) continue;
    const list = groups.get(candidate.key);
    if (list) list.push(candidate);
    else groups.set(candidate.key, [candidate]);
  }
  const cache: SectionContextCache = {
    hidden: new WeakMap(),
    candidateHeading: new WeakMap()
  };
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const resolved = group.map((candidate) => {
      const heading = resolveSectionHeading(candidate.el, options, cache);
      const filtered = heading && heading.toLowerCase() !== candidate.label.toLowerCase() ? heading : '';
      return { el: candidate.el, heading: filtered };
    });
    const distinct = new Set(resolved.map((entry) => entry.heading.toLowerCase()));
    if (distinct.size < 2) continue;
    for (const entry of resolved) {
      if (entry.heading) result.set(entry.el, entry.heading);
    }
  }
  return result;
}
