
export const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  'details > summary',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="spinbutton"]',
  '[role="combobox"]',
  '[role="tab"]',
  '[role="radio"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="slider"]',
  '[role="treeitem"]',
  '[tabindex="0"]',
  '[onclick]'
].join(',');

const OPACITY_CONTROL_INPUT_TYPES = new Set(['checkbox', 'radio', 'range', 'file']);
const CLIPPED_CONTROL_INPUT_TYPES = new Set(['checkbox', 'radio', 'file']);
const ATOMIC_WIDGET_TAGS = new Set(['a', 'button']);
const ATOMIC_WIDGET_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemradio',
  'menuitemcheckbox',
  'option'
]);

function hasCheckVisibility(
  node: Element
): node is Element & { checkVisibility: (options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean } {
  return 'checkVisibility' in node && typeof node.checkVisibility === 'function';
}

function isInert(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (typeof cur.getAttribute === 'function' && cur.getAttribute('inert') !== null) return true;
    cur = composedParent(cur);
  }
  return false;
}

function isOpacityStyledControl(el: Element, rect: DOMRect): boolean {
  if (rect.width < 8 || rect.height < 8) return false;
  const tag = (el.tagName || '').toLowerCase();
  const type = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '').toLowerCase() : '';
  const eligible = tag === 'select' || (tag === 'input' && OPACITY_CONTROL_INPUT_TYPES.has(type));
  if (!eligible) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      if (window.getComputedStyle(el).pointerEvents === 'none') return false;
    } catch {
      return true;
    }
  }
  return true;
}

function isVisuallyClippedControl(el: Element, rect: DOMRect): boolean {
  if (rect.width > 2 || rect.height > 2) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag !== 'input') return false;
  const type = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '').toLowerCase() : '';
  return CLIPPED_CONTROL_INPUT_TYPES.has(type);
}

export function isVisible(el: Element): boolean {
  if (!el || isInert(el)) return false;

  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  if (isVisuallyClippedControl(el, rect)) return false;

  if (hasCheckVisibility(el)) {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
      if (!isOpacityStyledControl(el, rect)) return false;
      if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
      const parent = composedParent(el);
      if (parent && hasCheckVisibility(parent) && !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
        return false;
      }
    }
  }

  return true;
}

export function getCssPath(
  el: Element,
  doc: Document | null = typeof document !== 'undefined' ? document : null
): string {
  if (!el || el.nodeType !== 1) return '';
  const cssObj = typeof CSS !== 'undefined' ? CSS : undefined;
  const escapeCss = (id: string) => (cssObj && typeof cssObj.escape === 'function' ? cssObj.escape(id) : id);

  if (el.id) return `#${escapeCss(el.id)}`;

  const path: Array<string> = [];
  let current: Element | null = el;
  const body = doc ? doc.body : null;

  while (current && current.nodeType === 1 && current !== body) {
    let selector = current.tagName.toLowerCase();
    if (current.id) {
      selector = `#${escapeCss(current.id)}`;
      path.unshift(selector);
      break;
    } else {
      let sibling: Element | null = current;
      let nth = 1;
      while ((sibling = sibling.previousElementSibling)) {
        if (sibling.tagName.toLowerCase() === selector) nth++;
      }
      if (nth > 1) selector += `:nth-of-type(${nth})`;
    }
    path.unshift(selector);
    current = current.parentElement;
  }
  return path.join(' > ');
}

function hasControl(label: Element): label is HTMLLabelElement {
  return (label.tagName || '').toLowerCase() === 'label' && 'control' in label;
}

function lookupById(node: Scope | Node | null | undefined, id: string): Element | null {
  if (!node || !('getElementById' in node) || typeof node.getElementById !== 'function') return null;
  return node.getElementById(id);
}

export function labeledControl(label: Element, doc?: Scope | null): Element | null {
  if (!label || (label.tagName || '').toLowerCase() !== 'label') return null;
  const control = hasControl(label) ? label.control : null;
  if (control && control.nodeType === 1) return control;
  const forId = typeof label.getAttribute === 'function' ? label.getAttribute('for') : null;
  if (forId) {
    const byDoc = lookupById(doc, forId);
    if (byDoc) return byDoc;
    const root = typeof label.getRootNode === 'function' ? label.getRootNode() : null;
    const byRoot = lookupById(root, forId);
    if (byRoot) return byRoot;
    const ownerDoc = label.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const byOwner = lookupById(ownerDoc, forId);
    if (byOwner) return byOwner;
  }
  if (typeof label.querySelector === 'function') {
    try {
      return label.querySelector('input, select, textarea');
    } catch {
      return null;
    }
  }
  return null;
}

function hasListedAncestor(el: Element, kept: Set<Element>): boolean {
  let parent = composedParent(el);
  while (parent) {
    if (kept.has(parent)) return true;
    parent = composedParent(parent);
  }
  return false;
}

function composedParent(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = (el as Element & { parentNode?: { host?: Element } | null }).parentNode;
  return root && root.host ? root.host : null;
}

type Scope = Pick<Document, 'querySelectorAll'> & Partial<Pick<Document, 'getElementById'>>;

function openShadowRoots(root: Scope): Array<Scope> {
  const out: Array<Scope> = [];
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const shadow: Scope | null = el.shadowRoot;
    if (shadow && typeof shadow.querySelectorAll === 'function') out.push(shadow, ...openShadowRoots(shadow));
  }
  return out;
}

function composedOrder(doc: Scope): Map<Element, number> {
  const order = new Map<Element, number>();
  const visit = (root: Scope): void => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      order.set(el, order.size);
      const shadow: Scope | null = el.shadowRoot;
      if (shadow && typeof shadow.querySelectorAll === 'function') visit(shadow);
    }
  };
  visit(doc);
  return order;
}

export const LABEL_SKIP_TAGS = new Set(['SELECT', 'TEXTAREA', 'INPUT', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

function isElementLike(node: Node): node is Element {
  return node.nodeType === 1 || node.nodeType === undefined;
}

function hasNonSkippedText(node: Node): boolean {
  if (node.nodeType === 3) return Boolean((node.textContent || '').trim());
  if (!isElementLike(node)) return false;
  if (LABEL_SKIP_TAGS.has((node.tagName || '').toUpperCase())) return false;
  if (node.childNodes && node.childNodes.length > 0) {
    for (const child of Array.from(node.childNodes)) {
      if (hasNonSkippedText(child)) return true;
    }
    return false;
  }
  return Boolean((node.textContent || '').trim());
}

function readSvgStyle(svg: Element, win?: Window | null): CSSStyleDeclaration | null {
  if (!win || typeof win.getComputedStyle !== 'function') return null;
  try {
    return win.getComputedStyle(svg);
  } catch {
    return null;
  }
}

export function svgIsVisibleIcon(svg: Element, win?: Window | null): boolean {
  if (typeof svg.getAttribute === 'function' && svg.getAttribute('hidden') !== null) return false;
  const style = readSvgStyle(svg, win);
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  if (typeof svg.getBoundingClientRect === 'function') {
    try {
      const rect = svg.getBoundingClientRect();
      if ((rect.width > 0 || rect.height > 0) && (rect.width > 48 || rect.height > 48)) return false;
    } catch {
      return true;
    }
  }
  return true;
}

function styleWindow(win?: Window | null): Window | undefined {
  if (win && typeof win.getComputedStyle === 'function') return win;
  return typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window : undefined;
}

function isUsableNamedLabel(el: Element, win?: Window | null): boolean {
  try {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 2 || rect.height <= 2) return false;
  } catch {
    return false;
  }
  if (!win || typeof win.getComputedStyle !== 'function') return true;
  try {
    return win.getComputedStyle(el).pointerEvents !== 'none';
  } catch {
    return true;
  }
}

function hasLabelName(el: Element, doc: Scope, win?: Window | null): boolean {
  const rawText = 'innerText' in el && typeof el.innerText === 'string'
    ? el.innerText
    : (el.textContent || '');
  if (rawText.trim()) return true;
  if (typeof el.getAttribute === 'function') {
    if ((el.getAttribute('aria-label') || '').trim()) return true;
    if ((el.getAttribute('title') || '').trim()) return true;
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      const ownerDoc = el.ownerDocument || null;
      for (const refId of new Set(labelledBy.split(/\s+/))) {
        const ref = lookupById(root, refId) || lookupById(doc, refId) || lookupById(ownerDoc, refId);
        if (ref && ref !== el && hasNonSkippedText(ref)) return true;
      }
    }
  }
  if (typeof el.querySelectorAll === 'function') {
    try {
      for (const node of Array.from(el.querySelectorAll('img[alt], svg'))) {
        const tag = (node.tagName || '').toUpperCase();
        if (tag === 'IMG') {
          if ((node.getAttribute('alt') || '').trim()) return true;
        } else if (tag === 'SVG' && svgIsVisibleIcon(node, win)) {
          if ((node.getAttribute('aria-label') || '').trim()) return true;
          const titleEl = typeof node.querySelector === 'function' ? node.querySelector('title') : null;
          if (titleEl && (titleEl.textContent || '').trim()) return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

function isClickableLeaf(el: Element, win?: Window | null): boolean {
  const children = el.children;
  if (children && children.length > 0) return false;
  if (typeof el.getAttribute === 'function') {
    if ((el.getAttribute('aria-hidden') || '').toLowerCase() === 'true') return false;
    if ((el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return false;
    const disabled = el.getAttribute('disabled');
    if (disabled !== null && disabled !== undefined) return false;
  }
  const text = (('innerText' in el && typeof el.innerText === 'string' ? el.innerText : '') || el.textContent || '').trim();
  const label = typeof el.getAttribute === 'function'
    ? ((el.getAttribute('aria-label') || '').trim() || (el.getAttribute('title') || '').trim())
    : '';
  if (!text && !label) return false;
  const view = styleWindow(win);
  if (!view) return false;
  try {
    const style = view.getComputedStyle(el);
    return style.cursor === 'pointer' && style.pointerEvents !== 'none';
  } catch {
    return false;
  }
}

const DOCUMENT_POSITION_FOLLOWING = 4;
const DOCUMENT_POSITION_PRECEDING = 2;

function inDocumentOrder(elements: Array<Element>): Array<Element> {
  if (elements.length < 2) return elements;
  const probe = elements[0] as Element & { compareDocumentPosition?: (other: Element) => number };
  if (typeof probe.compareDocumentPosition !== 'function') return elements;
  return [...elements].sort((a, b) => {
    const pos = (a as Element & { compareDocumentPosition(other: Element): number }).compareDocumentPosition(b);
    if (pos & DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });
}

export function findInteractiveElements(
  doc: Document | null = typeof document !== 'undefined' ? document : null
): Array<Element> {
  if (!doc || typeof doc.querySelectorAll !== 'function') return [];
  const listed: Array<Element> = [];
  const kept = new Set<Element>();
  const add = (el: Element): void => {
    if (kept.has(el)) return;
    listed.push(el);
    kept.add(el);
  };
  const shadows = openShadowRoots(doc);
  const scopes: Array<Scope> = [doc, ...shadows];
  for (const scope of scopes) collectFrom(scope, doc, add, kept, scope !== doc);

  if (shadows.length === 0) return inDocumentOrder(listed);
  const order = composedOrder(doc);
  return [...listed].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}

function isAtomicListedWidget(el: Element): boolean {
  const tag = (el.tagName || '').toLowerCase();
  if (ATOMIC_WIDGET_TAGS.has(tag)) return true;
  const role = typeof el.getAttribute === 'function' ? (el.getAttribute('role') || '').toLowerCase() : '';
  return ATOMIC_WIDGET_ROLES.has(role);
}

function hasAtomicListedAncestor(el: Element, kept: Set<Element>): boolean {
  let parent = composedParent(el);
  while (parent) {
    if (kept.has(parent) && isAtomicListedWidget(parent)) return true;
    parent = composedParent(parent);
  }
  return false;
}

function collectFrom(scope: Scope, doc: Document, add: (el: Element) => void, kept: Set<Element>, inShadow = false): void {
  const idScope: Scope = typeof scope.getElementById === 'function' ? scope : doc;
  for (const el of Array.from(scope.querySelectorAll(INTERACTIVE_SELECTOR))) {
    if (isVisible(el) && !(inShadow && hasAtomicListedAncestor(el, kept))) add(el);
  }

  const proxyCandidates: Array<{ label: Element; control: Element }> = [];
  const proxyGroups = new Map<Element, Array<Element>>();
  for (const label of Array.from(scope.querySelectorAll('label'))) {
    if (kept.has(label) || !isVisible(label) || hasListedAncestor(label, kept)) continue;
    const control = labeledControl(label, idScope);
    if (!control || (control.getAttribute('type') || '').toLowerCase() === 'hidden' || isVisible(control)) continue;
    proxyCandidates.push({ label, control });
    const group = proxyGroups.get(control);
    if (group) group.push(label);
    else proxyGroups.set(control, [label]);
  }
  const droppedProxies = new Set<Element>();
  const view = styleWindow(doc.defaultView);
  for (const labels of proxyGroups.values()) {
    if (labels.length < 2) continue;
    const named = new Map<Element, boolean>();
    let hasUsableNamed = false;
    for (const label of labels) {
      const isNamed = hasLabelName(label, idScope, view);
      named.set(label, isNamed);
      if (isNamed && isUsableNamedLabel(label, view)) hasUsableNamed = true;
    }
    if (!hasUsableNamed) continue;
    for (const label of labels) {
      if (!named.get(label)) droppedProxies.add(label);
    }
  }
  for (const { label } of proxyCandidates) {
    if (droppedProxies.has(label) || hasListedAncestor(label, kept)) continue;
    add(label);
  }

  for (const el of Array.from(scope.querySelectorAll('*'))) {
    if (kept.has(el) || !isVisible(el) || hasListedAncestor(el, kept)) continue;
    if ((el.tagName || '').toLowerCase() === 'label') {
      const control = labeledControl(el, idScope);
      if (control && isVisible(control)) continue;
    }
    if (!isClickableLeaf(el, doc.defaultView)) continue;
    add(el);
  }
}

export interface ViewportPosition {
  inViewport: boolean;
  distance: number;
}

export function viewportPosition(
  el: Element,
  win?: Window | null
): ViewportPosition {
  try {
    const rect = el.getBoundingClientRect();
    const vw = (win && win.innerWidth) || 0;
    const vh = (win && win.innerHeight) || 0;
    if (rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw) {
      return { inViewport: true, distance: 0 };
    }
    const gapY = rect.bottom <= 0 ? -rect.bottom : rect.top >= vh ? rect.top - vh : 0;
    const gapX = rect.right <= 0 ? -rect.right : rect.left >= vw ? rect.left - vw : 0;
    const distance = Math.max(gapX, gapY);
    return { inViewport: false, distance: Number.isFinite(distance) ? distance : Number.MAX_SAFE_INTEGER };
  } catch {
    return { inViewport: true, distance: 0 };
  }
}

export function orderByViewport(elements: Array<Element>, win?: Window | null): Array<Element> {
  const inside: Array<Element> = [];
  const outside: Array<{ el: Element; distance: number }> = [];
  for (const el of elements) {
    const pos = viewportPosition(el, win);
    if (pos.inViewport) inside.push(el);
    else outside.push({ el, distance: pos.distance });
  }
  outside.sort((a, b) => a.distance - b.distance);
  return [...inside, ...outside.map((o) => o.el)];
}
