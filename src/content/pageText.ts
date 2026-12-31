
import { clipWithNote, PAGE_TEXT_MORE_HINT } from '../shared/clip.ts';
import { collapseRepeatedRuns, normalizePageText } from '../shared/textPaging.ts';
import { computeFieldKind, isControlChecked, MASKED_FIELD_KINDS, selectedOptionLabels } from './perception.ts';
import { isVisible, labeledControl } from './snapshot.ts';
export { collapseRepeatedRuns, HAS_LETTER, PAGE_TEXT_PART, pageTextPart, partCount, normalizePageText, collapseRepeatedRunsOnce, REPEAT_MIN_RUN, REPEAT_MAX_UNIT_WORDS, REPEAT_MAX_PASSES, PRICE_LIKE, DELIVERY_LIKE } from '../shared/textPaging.ts';
export type { PageTextPart } from '../shared/textPaging.ts';

export const PAGE_TEXT_CAP = 4500;
export const PAGE_TEXT_SCAN_LIMIT = 1_000_000;

const PAGE_TEXT_WINDOW_HINT = 'only the text around the scroll position; call read_page to read the whole page in parts';

export function capPageText(text: string, cap = PAGE_TEXT_CAP, total = text.length, hint = PAGE_TEXT_MORE_HINT): string {
  return clipWithNote(text, cap, { what: 'page text', total, hint });
}

interface CollapsedPageText {
  text: string;
  total: number;
}

function collapsePageText(text: string, lossy = true): CollapsedPageText {
  const scanned = text.length > PAGE_TEXT_SCAN_LIMIT ? text.slice(0, PAGE_TEXT_SCAN_LIMIT) : text;
  const collapsed = collapseRepeatedRuns(scanned, { lossy });
  return { text: collapsed, total: collapsed.length + (text.length - scanned.length) };
}

export function finishPageText(text: string, cap = PAGE_TEXT_CAP): string {
  const collapsed = collapsePageText(text);
  return capPageText(collapsed.text, cap, collapsed.total);
}

export const PAGE_TEXT_EMPTY_MARKER = '[no readable text on this page]';
export const PAGE_TEXT_MIN_CHARS = 10;
export const CONTENT_SELECTORS = ['main', '[role="main"]', 'article', '#readme', '.markdown-body'];
const PORTAL_SELECTORS = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [role="alert"], [role="status"]';
const PORTAL_TEXT_CAP = 1500;
const WINDOW_ABOVE = 200;
const WINDOW_BELOW = 1500;
const WINDOW_MAX_DEPTH = 12;

const SHADOW_SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE']);
const SHADOW_BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL'
]);

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1;
}

function isSlotNode(node: Element): node is HTMLSlotElement {
  return (node.tagName || '').toUpperCase() === 'SLOT' && 'assignedNodes' in node && typeof node.assignedNodes === 'function';
}

function isMaskedTextHolder(el: Element): boolean {
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'input') return false;
  const type = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '') : '';
  const kind = computeFieldKind(el, tag, type);
  return Boolean(kind && MASKED_FIELD_KINDS.has(kind));
}

type LookupScope = Pick<Document, 'querySelectorAll'> & Partial<Pick<Document, 'getElementById'>>;

function hasInlineDisplayNone(el: Element): boolean {
  if ('style' in el && el.style && typeof el.style === 'object' && 'display' in el.style && el.style.display === 'none') {
    return true;
  }
  const attrStyle = typeof el.getAttribute === 'function' ? (el.getAttribute('style') || '') : '';
  return /display\s*:\s*none/i.test(attrStyle);
}

function hasInlineVisibilityHidden(el: Element): boolean {
  if ('style' in el && el.style && typeof el.style === 'object' && 'visibility' in el.style && el.style.visibility === 'hidden') {
    return true;
  }
  const attrStyle = typeof el.getAttribute === 'function' ? (el.getAttribute('style') || '') : '';
  return /visibility\s*:\s*hidden/i.test(attrStyle);
}

const NON_VALUE_INPUT_TYPES = new Set(['hidden', 'button', 'submit', 'reset', 'file', 'image', 'checkbox', 'radio']);

function inputLowerType(el: Element): string {
  const attrType = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null;
  const rawType = attrType || ('type' in el && typeof el.type === 'string' ? el.type : '') || '';
  return rawType.toLowerCase();
}

function isCheckableNativeInput(el: Element): boolean {
  if ((el.tagName || '').toLowerCase() !== 'input') return false;
  const lower = inputLowerType(el);
  return lower === 'checkbox' || lower === 'radio';
}

function elementLiveValue(el: Element): string {
  return 'value' in el && typeof el.value === 'string' ? el.value : '';
}

function formatLiveFieldValue(node: Element): string {
  const val = elementLiveValue(node);
  if (isMaskedControl(node)) {
    return val ? ' [field redacted: populated] ' : '';
  }
  const trimmed = val.trim();
  return trimmed ? ` [value: ${trimmed.slice(0, 120)}] ` : '';
}

function isControlHidden(el: Element): boolean {
  if (typeof el.getAttribute === 'function' && el.getAttribute('hidden') !== null) return true;
  const style = readComputedStyle(el);
  if (style) {
    if (style.display === 'none' || style.visibility === 'hidden') return true;
  } else if (hasInlineDisplayNone(el) || hasInlineVisibilityHidden(el)) {
    return true;
  }
  return typeof el.getBoundingClientRect === 'function' ? !isVisible(el) : false;
}

function isMaskedControl(el: Element): boolean {
  const tag = (el.tagName || '').toLowerCase();
  const type = tag === 'input' ? inputLowerType(el) : (typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '') : '');
  const kind = computeFieldKind(el, tag, type);
  return Boolean(kind && MASKED_FIELD_KINDS.has(kind));
}

function isCheckedProxyLabel(el: Element, doc?: LookupScope | null): Element | null {
  if ((el.tagName || '').toLowerCase() !== 'label') return null;
  const control = labeledControl(el, doc);
  if (!control || !isCheckableNativeInput(control) || isMaskedControl(control)) return null;
  if (!isControlChecked(control)) return null;
  return control;
}

function needsTreeWalk(root: Element, doc?: LookupScope | null): boolean {
  if (('shadowRoot' in root && root.shadowRoot) || isMaskedTextHolder(root)) return true;
  const tag = (root.tagName || '').toLowerCase();
  if (tag === 'select' || tag === 'textarea') return true;
  if (tag === 'input' && !NON_VALUE_INPUT_TYPES.has(inputLowerType(root)) && elementLiveValue(root).length > 0) return true;
  if (isCheckableNativeInput(root) && isControlChecked(root)) return true;
  if (tag === 'label' && !hasInlineDisplayNone(root) && !(typeof root.getAttribute === 'function' && root.getAttribute('hidden') !== null)) {
    if (isCheckedProxyLabel(root, doc)) return true;
  }
  if (typeof root.getAttribute === 'function') {
    if (root.getAttribute('aria-checked') === 'true' || root.getAttribute('aria-selected') === 'true') return true;
  }
  if (!('children' in root) || !root.children) return false;
  for (const child of Array.from(root.children)) {
    if (needsTreeWalk(child, doc)) return true;
  }
  return false;
}

function readComputedStyle(el: Element): CSSStyleDeclaration | null {
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      return window.getComputedStyle(el);
    } catch {
      return null;
    }
  }
  return null;
}

function collectShadowText(node: Node, chunks: Array<string>, hiddenByVisibility: boolean, doc?: LookupScope | null): void {
  if (node.nodeType === 3) {
    if (!hiddenByVisibility && node.textContent) chunks.push(node.textContent);
    return;
  }
  if (!isElementNode(node)) {
    if ('childNodes' in node && node.childNodes) {
      for (const child of Array.from(node.childNodes)) collectShadowText(child, chunks, hiddenByVisibility, doc);
    }
    return;
  }
  const tag = (node.tagName || '').toUpperCase();
  if (SHADOW_SKIP_TAGS.has(tag)) return;
  if (typeof node.getAttribute === 'function' && node.getAttribute('hidden') !== null) return;
  const style = readComputedStyle(node);
  if (style ? style.display === 'none' : hasInlineDisplayNone(node)) return;
  const nextHidden = style
    ? style.visibility === 'hidden'
    : (hasInlineVisibilityHidden(node) ? true : hiddenByVisibility);

  if (tag === 'BR') {
    chunks.push('\n');
    return;
  }
  const isBlock = SHADOW_BLOCK_TAGS.has(tag);
  if (isMaskedTextHolder(node)) {
    if (!nextHidden && (node.textContent || '').trim()) {
      if (isBlock) chunks.push('\n');
      chunks.push('[field redacted: populated]');
      if (isBlock) chunks.push('\n');
    }
    return;
  }
  if (tag === 'SELECT') {
    if (!nextHidden && !isControlHidden(node)) {
      const labels = selectedOptionLabels(node);
      if (labels.length > 0) {
        chunks.push(` [selected: ${labels.join(', ').slice(0, 120)}] `);
      }
    }
    return;
  }
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    if (!nextHidden && !isControlHidden(node)) {
      if (tag === 'INPUT' && isCheckableNativeInput(node)) {
        if (isControlChecked(node)) chunks.push(' [checked] ');
      } else if (tag === 'TEXTAREA' || !NON_VALUE_INPUT_TYPES.has(inputLowerType(node))) {
        const formatted = formatLiveFieldValue(node);
        if (formatted) chunks.push(formatted);
      }
    }
    return;
  }
  if (isBlock) chunks.push('\n');

  if ('shadowRoot' in node && node.shadowRoot && 'childNodes' in node.shadowRoot) {
    for (const child of Array.from(node.shadowRoot.childNodes)) {
      collectShadowText(child, chunks, nextHidden, doc);
    }
  } else if (isSlotNode(node)) {
    const assigned = node.assignedNodes({ flatten: true });
    const list = assigned.length > 0 ? assigned : ('childNodes' in node && node.childNodes ? Array.from(node.childNodes) : []);
    for (const child of list) collectShadowText(child, chunks, nextHidden, doc);
  } else if ('childNodes' in node && node.childNodes) {
    for (const child of Array.from(node.childNodes)) {
      collectShadowText(child, chunks, nextHidden, doc);
    }
  }

  let emittedChecked = false;
  if (!nextHidden && tag === 'LABEL') {
    const proxy = isCheckedProxyLabel(node, doc);
    if (proxy && isControlHidden(proxy)) {
      const proxyId = proxy.id || (typeof proxy.getAttribute === 'function' ? proxy.getAttribute('id') : '') || '';
      chunks.push(proxyId ? ` [checked: ${proxyId}]` : ' [checked]');
      emittedChecked = true;
    }
  }
  if (!nextHidden && typeof node.getAttribute === 'function') {
    if (!emittedChecked && node.getAttribute('aria-checked') === 'true') chunks.push(' [checked]');
    if (node.getAttribute('aria-selected') === 'true') chunks.push(' [selected]');
  }

  if (tag === 'TD' || tag === 'TH') chunks.push('\t');
  else if (isBlock) chunks.push('\n');
}

export function visibleText(el: Element, doc?: LookupScope | null): string {
  const scope = doc ?? el.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  if (needsTreeWalk(el, scope)) {
    const chunks: Array<string> = [];
    collectShadowText(el, chunks, false, scope);
    return normalizePageText(chunks.join(''));
  }
  const raw = ('innerText' in el && typeof el.innerText === 'string' ? el.innerText : undefined) ?? el.textContent ?? '';
  return normalizePageText(raw);
}

function isDescendantOf(node: Element, ancestor: Element): boolean {
  if (typeof ancestor.contains === 'function') return ancestor.contains(node);
  let cur: Node | null = node;
  for (let depth = 0; cur && depth < 128; depth++) {
    if (cur === ancestor) return true;
    cur = cur.parentElement ?? cur.parentNode;
  }
  return false;
}

function isTarkOverlay(el: Element): boolean {
  const id = el.id || '';
  if (id.startsWith('tark-')) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('data-tark-ui') === '1') return true;
    const cls = el.getAttribute('class') || '';
    if (/(?:^|\s)tark-/.test(cls)) return true;
  }
  return false;
}

function isVisibleOverlay(el: Element, win: Window | null | undefined, doc: Document): boolean {
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 64; depth++) {
    if (typeof cur.getAttribute === 'function') {
      if (cur.getAttribute('hidden') !== null) return false;
      if (cur.getAttribute('aria-hidden') === 'true') return false;
      const inline = cur.getAttribute('style') || '';
      if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(inline)) return false;
    }
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const st = win.getComputedStyle(cur);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number.parseFloat(st.opacity) === 0)) return false;
      } catch {
        void 0;
      }
    }
    if (cur === doc.body || cur === doc.documentElement) break;
    cur = cur.parentElement;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    try {
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 2 || rect.height <= 2) return false;
    } catch {
      void 0;
    }
  }
  const role = typeof el.getAttribute === 'function' ? (el.getAttribute('role') || '').toLowerCase() : '';
  const isDialogOrAlert = role === 'dialog'
    || role === 'alertdialog'
    || role === 'alert'
    || el.getAttribute?.('aria-modal') === 'true'
    || (el.tagName || '').toUpperCase() === 'DIALOG';
  if (role === 'status' && !isDialogOrAlert) {
    if (!win || typeof win.getComputedStyle !== 'function') return false;
    try {
      const st = win.getComputedStyle(el);
      if (!st || (st.position !== 'fixed' && st.position !== 'absolute')) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function portalOverlayText(doc: Document, win: Window | null | undefined, container: Element): string {
  if (!doc.body || container === doc.body || typeof doc.querySelectorAll !== 'function') return '';
  let matches: Array<Element>;
  try {
    matches = Array.from(doc.querySelectorAll(PORTAL_SELECTORS));
  } catch {
    return '';
  }
  const candidates = matches.filter((el) => !isDescendantOf(el, container) && !isTarkOverlay(el) && isVisibleOverlay(el, win, doc));
  const kept = candidates.filter((el) => !candidates.some((other) => other !== el && isDescendantOf(el, other)));
  if (kept.length === 0) return '';
  const parts: Array<string> = [];
  const seen = new Set<string>();
  for (const el of kept) {
    const text = visibleText(el, doc);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  const joined = parts.join('\n');
  return joined.length > PORTAL_TEXT_CAP ? joined.slice(0, PORTAL_TEXT_CAP) : joined;
}

function chooseContainer(doc: Document): { container: Element; text: string } | null {
  for (const selector of CONTENT_SELECTORS) {
    let best: { container: Element; text: string } | null = null;
    for (const candidate of Array.from(doc.querySelectorAll(selector))) {
      const text = visibleText(candidate, doc);
      if (!best || text.length > best.text.length) best = { container: candidate, text };
    }
    if (best && best.text.length >= PAGE_TEXT_MIN_CHARS) return best;
  }
  return doc.body ? { container: doc.body, text: visibleText(doc.body, doc) } : null;
}

export function readRootOf(doc: Document | null | undefined): Element | null {
  if (!doc) return null;
  try {
    return chooseContainer(doc)?.container ?? doc.body ?? null;
  } catch {
    return doc.body ?? null;
  }
}

function hasOwnText(el: Element): boolean {
  return Array.from(el.childNodes || []).some((node) => node.nodeType === 3 && (node.textContent || '').trim() !== '');
}

function windowedText(container: Element, viewportHeight: number, doc: Document): string {
  const top = -WINDOW_ABOVE;
  const bottom = viewportHeight + WINDOW_BELOW;
  const parts: Array<string> = [];
  const visit = (el: Element, depth: number) => {
    for (const child of Array.from(el.children)) {
      const rect = child.getBoundingClientRect();
      const empty = rect.width === 0 && rect.height === 0;
      if (!empty && (rect.bottom < top || rect.top > bottom)) continue;
      const inside = !empty && rect.top >= top && rect.bottom <= bottom;
      if (!empty && (inside || depth >= WINDOW_MAX_DEPTH || child.children.length === 0 || hasOwnText(child))) {
        const text = visibleText(child, doc);
        if (text) parts.push(text);
      } else if (child.children.length > 0 && depth < WINDOW_MAX_DEPTH) {
        visit(child, depth + 1);
      }
    }
  };
  visit(container, 0);
  return parts.join('\n');
}

function markIfEmpty(text: string): string {
  if (text.length >= PAGE_TEXT_MIN_CHARS) return text;
  return text ? `${text}\n${PAGE_TEXT_EMPTY_MARKER}` : PAGE_TEXT_EMPTY_MARKER;
}

export function extractPageTextFromDocument(
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: Window | null = typeof window !== 'undefined' ? window : null
): string {
  return extractText(doc, win, false);
}

export function extractFullPageTextFromDocument(
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: Window | null = typeof window !== 'undefined' ? window : null
): string {
  return extractText(doc, win, true);
}

function extractText(doc: Document | null, win: Window | null, full: boolean): string {
  if (!doc) return '';
  const badgeContainer = doc.getElementById ? doc.getElementById('tark-badge-container') : null;
  let prevDisplay = '';
  if (badgeContainer && badgeContainer.style) {
    prevDisplay = badgeContainer.style.display;
    badgeContainer.style.display = 'none';
  }
  try {
    const hostname = (win && win.location && win.location.hostname) || '';
    const rawContentType = Boolean(
      doc.contentType &&
      doc.contentType.startsWith('text/') &&
      doc.contentType !== 'text/html' &&
      doc.contentType !== 'text/xml'
    );
    if (hostname.includes('raw.githubusercontent.com') || rawContentType) {
      const rawText = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
      return markIfEmpty(full ? rawText.trim() : capPageText(rawText.trim()));
    }

    const chosen = chooseContainer(doc);
    if (!chosen) return PAGE_TEXT_EMPTY_MARKER;

    const overlay = portalOverlayText(doc, win, chosen.container);
    const combined = overlay ? `${overlay}\n\n${chosen.text}` : chosen.text;
    const whole = collapsePageText(combined, !full);
    if (full) return markIfEmpty(whole.text);
    let finished = capPageText(whole.text, PAGE_TEXT_CAP, whole.total);
    const scrollY = win ? win.scrollY : 0;
    const vHeight = (win && win.innerHeight) ? win.innerHeight : 800;
    if (scrollY > 200 && whole.text.length > PAGE_TEXT_CAP) {
      const near = windowedText(chosen.container, vHeight, doc);
      if (near.length >= PAGE_TEXT_MIN_CHARS) {
        const narrowed = collapsePageText(overlay ? `${overlay}\n\n${near}` : near);
        finished = capPageText(narrowed.text, PAGE_TEXT_CAP, Math.max(whole.total, narrowed.total), PAGE_TEXT_WINDOW_HINT);
      }
    }

    return markIfEmpty(finished);
  } catch {
    let bodyText = '';
    try {
      bodyText = doc.body ? visibleText(doc.body, doc) : '';
    } catch {
      return PAGE_TEXT_EMPTY_MARKER;
    }
    return markIfEmpty(full ? bodyText : capPageText(bodyText, 3000));
  } finally {
    if (badgeContainer && badgeContainer.style) {
      badgeContainer.style.display = prevDisplay;
    }
  }
}
