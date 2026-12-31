
import {
  associatedLabelText,
  computeFieldKind,
  computeFormTarget,
  isSubmitControl,
  MASKED_FIELD_KINDS,
  resolvePreferredAriaLabel,
  selectedOptionText,
} from './perception.ts';
import { framePathKeyOf } from './frameIds.ts';

export const MASK_LAYER_ID = 'tark-shot-mask';

export const MASK_HOLD_TOLERANCE_PX = 4;

export { MASKED_FIELD_KINDS };

function fieldKindLabel(kind: string): string {
  if (kind === 'password') return 'password field';
  if (kind === 'cc') return 'card field';
  if (kind === 'otp') return 'one-time-code field';
  return 'sensitive field';
}

type Doc = Document;

export interface PointFrameRoute {
  path: string;
  offset: { left: number; top: number };
  point: { x: number; y: number };
}

export interface PointDescription {
  what: string;
  interactive: boolean;
  fieldKind?: string;
  isSubmitControl?: boolean;
  formTarget?: { formActionHost?: string; formMethod?: 'get' };
  formHasMaskedField?: boolean;
  frame?: PointFrameRoute;
  frameUnresolvable?: boolean;
}

export const EXTRA_SENSITIVE_FIELD_SELECTOR = '[contenteditable], [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]';

function querySensitiveFields(scope: Pick<Document, 'querySelectorAll'>): Array<Element> {
  const base = Array.from(scope.querySelectorAll('input, textarea'));
  const extra = Array.from(scope.querySelectorAll(EXTRA_SENSITIVE_FIELD_SELECTOR));
  if (!extra.length) return base;
  const seen = new Set(base);
  for (const el of extra) {
    if (!seen.has(el)) {
      seen.add(el);
      base.push(el);
    }
  }
  return base;
}

export const REDACTED_MARKER = '[REDACTED: populated]';

function inputTypeOf(el: Element, tag: string): string {
  if (tag !== 'input') return '';
  return 'type' in el && typeof el.type === 'string' ? el.type : '';
}

function elementValueOf(el: Element): string {
  return 'value' in el && typeof el.value === 'string' ? el.value : '';
}

function elementInnerTextOf(el: Element): string {
  return 'innerText' in el && typeof el.innerText === 'string' ? el.innerText : '';
}

export function describePointElement(el: Element | null): string {
  if (!el) return 'nothing';
  const tag = (el.tagName || '').toLowerCase() || 'element';
  if (tag === 'body' || el === el.ownerDocument?.body) return 'the page body';
  if (tag === 'html' || el === el.ownerDocument?.documentElement) return 'the page';
  let out = tag;
  const id = el.getAttribute?.('id');
  if (id) out += `#${id}`;
  else {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    if (cls) out += `.${cls}`;
  }
  const kind = computeFieldKind(el, tag, inputTypeOf(el, tag));
  const masked = !!kind && MASKED_FIELD_KINDS.has(kind);
  const rawValue = elementValueOf(el);
  const nonEmptyHolder = masked && tag !== 'input' && tag !== 'textarea'
    ? String(elementInnerTextOf(el) || el.textContent || '').trim().length > 0
    : false;
  const valueSlot = masked
    ? (rawValue || nonEmptyHolder ? REDACTED_MARKER : '')
    : rawValue;
  const preferredAria = resolvePreferredAriaLabel(el);
  const assoc = preferredAria ? '' : associatedLabelText(el);
  const isSelect = tag === 'select';
  const textSlot = masked ? '' : (isSelect ? selectedOptionText(el) : elementInnerTextOf(el));
  const fallbackTextSlot = masked ? '' : (isSelect ? '' : el.textContent);
  const label = (
    preferredAria
    || assoc
    || textSlot
    || valueSlot
    || el.getAttribute?.('placeholder')
    || (masked ? el.getAttribute?.('title') : '')
    || fallbackTextSlot
    || (tag === 'iframe' ? '' : el.getAttribute?.('title'))
    || ''
  ).trim().replaceAll(/\s+/g, ' ');
  if (label) out += ` ${JSON.stringify(label.slice(0, 60))}`;
  if (tag === 'iframe') {
    const title = (el.getAttribute?.('title') || '').trim().replaceAll(/\s+/g, ' ');
    let host: string;
    try {
      host = new URL(el.getAttribute?.('src') || '', el.ownerDocument?.baseURI || undefined).host;
    } catch {
      host = '';
    }
    if (title) out += ` ${JSON.stringify(title.slice(0, 60))}`;
    if (host) out += ` (${host})`;
  }
  return out;
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'checkbox',
  'radio',
  'switch',
  'option',
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'slider',
  'treeitem',
]);

const INTERACTIVE_CLOSEST_SELECTOR = [
  'a',
  'button',
  'label',
  ...[...INTERACTIVE_ROLES].map((role) => `[role="${role}"]`),
].join(', ');

export function isInteractiveElement(el: Element | null): boolean {
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'a' || tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true;
  if (tag === 'input') return inputTypeOf(el, tag) !== 'hidden';
  const onclick = el.getAttribute?.('onclick');
  if (onclick !== null && onclick !== undefined) return true;
  const contenteditable = el.getAttribute?.('contenteditable');
  const ceLower = typeof contenteditable === 'string' ? contenteditable.toLowerCase() : null;
  if (
    ('isContentEditable' in el && el.isContentEditable === true)
    || ceLower === ''
    || ceLower === 'true'
    || ceLower === 'plaintext-only'
  ) return true;
  const role = (el.getAttribute?.('role') || '').toLowerCase();
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (typeof el.closest === 'function' && el.closest(INTERACTIVE_CLOSEST_SELECTOR)) return true;
  const tabindex = el.getAttribute?.('tabindex');
  if (tabindex !== null && tabindex !== undefined && tabindex !== '-1') return true;
  if (!el.children || el.children.length === 0) {
    if ((el.getAttribute?.('aria-hidden') || '').toLowerCase() === 'true') return false;
    if ((el.getAttribute?.('aria-disabled') || '').toLowerCase() === 'true') return false;
    const disabled = el.getAttribute?.('disabled');
    if (disabled !== null && disabled !== undefined) return false;
    const label = (el.getAttribute?.('aria-label') || '').trim() || (el.getAttribute?.('title') || '').trim();
    if (label) {
      const view = el.ownerDocument?.defaultView;
      if (view && typeof view.getComputedStyle === 'function') {
        try {
          const style = view.getComputedStyle(el);
          return style.cursor === 'pointer' && style.pointerEvents !== 'none';
        } catch {
          return false;
        }
      }
    }
  }
  return false;
}

function isHtmlElForShadow(el: Element): el is HTMLElement {
  if (el.namespaceURI !== undefined && el.namespaceURI !== null) {
    return el.namespaceURI === 'http://www.w3.org/1999/xhtml';
  }
  return 'style' in el && typeof el.tagName === 'string';
}

function shadowRootOf(el: Element): ShadowRoot | null {
  const api = typeof chrome !== 'undefined' ? chrome.dom : undefined;
  if (api && typeof api.openOrClosedShadowRoot === 'function' && isHtmlElForShadow(el)) {
    let sr: ShadowRoot | null;
    try {
      sr = api.openOrClosedShadowRoot(el);
    } catch {
      sr = null;
    }
    if (sr) return sr;
  }
  return el.shadowRoot ?? null;
}

export function deepHit(doc: Doc, x: number, y: number): Element | null {
  let hit = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null;
  for (let depth = 0; depth < 32 && hit; depth++) {
    const sr = shadowRootOf(hit);
    if (!sr || typeof sr.elementFromPoint !== 'function') break;
    const inner = sr.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

function isHostNode(node: Node): node is ShadowRoot {
  return 'host' in node && Boolean(node.host);
}

function composedContains(outer: Element, inner: Element | null): boolean {
  for (let node: Node | null = inner; node; node = node.parentNode || (isHostNode(node) ? node.host : null)) {
    if (node === outer) return true;
  }
  return false;
}

export const SNAP_RADIUS_PX = 16;

export const SNAP_TIE_PX = 4;

const SNAP_SELECTOR = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="tab"], [role="radio"], [role="menuitem"], [role="option"], [role="switch"], [onclick]';

export interface PointSnap {
  x: number;
  y: number;
  what: string;
  distance: number;
}

function isIFrameEl(el: Element): el is HTMLIFrameElement {
  return (el.tagName || '').toLowerCase() === 'iframe';
}

export function snapPoint(doc: Doc, x: number, y: number, radius = SNAP_RADIUS_PX): PointSnap | null {
  const hit = deepHit(doc, x, y);
  if (hit && isInteractiveElement(hit)) return null;
  const hitTag = (hit?.tagName || '').toLowerCase();
  const hitEditable = Boolean(hit && 'isContentEditable' in hit && hit.isContentEditable === true);
  if (hitTag === 'canvas' || hitTag === 'svg' || hitEditable) return null;
  const view = doc.defaultView;
  if (hit && view && typeof view.getComputedStyle === 'function') {
    let cursor: string;
    try {
      cursor = view.getComputedStyle(hit).cursor;
    } catch {
      cursor = '';
    }
    if (cursor === 'pointer') return null;
  }
  if (typeof doc.querySelectorAll !== 'function') return null;

  const near: Array<{ el: Element; distance: number; cx: number; cy: number }> = [];
  for (const root of collectRoots(doc)) {
    for (const el of Array.from(root.querySelectorAll(SNAP_SELECTOR))) {
      const r = el.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const dx = Math.max(r.left - x, 0, x - (r.left + r.width));
      const dy = Math.max(r.top - y, 0, y - (r.top + r.height));
      const distance = Math.hypot(dx, dy);
      if (distance > radius) continue;
      const tag = (el.tagName || '').toLowerCase();
      const kind = computeFieldKind(el, tag, inputTypeOf(el, tag));
      if (kind && MASKED_FIELD_KINDS.has(kind)) continue;
      near.push({ el, distance, cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) });
    }
  }
  if (near.some((c) => c.distance === 0 || (hit && composedContains(c.el, hit)))) return null;
  const targets = near.filter((a) => !near.some((b) => b !== a && b.el !== a.el && composedContains(a.el, b.el)));
  targets.sort((a, b) => a.distance - b.distance);
  const best = targets[0];
  if (!best) return null;
  if (targets[1] && targets[1].distance - best.distance < SNAP_TIE_PX) return null;
  if (!composedContains(best.el, deepHit(doc, best.cx, best.cy))) return null;
  return { x: best.cx, y: best.cy, what: describePointElement(best.el), distance: Math.round(best.distance) };
}

export function describePoint(doc: Doc, x: number, y: number): PointDescription {
  const hit = deepHit(doc, x, y);
  const what = describePointElement(hit);
  if (!hit) return { what, interactive: false };
  const tag = (hit.tagName || '').toLowerCase();
  const type = inputTypeOf(hit, tag);
  const kind = computeFieldKind(hit, tag, type);
  const maskedKind = kind && MASKED_FIELD_KINDS.has(kind) ? kind : undefined;
  const submits = isSubmitControl(hit, tag, type);
  const formTarget = computeFormTarget(hit, doc.defaultView?.location?.href);
  let formHasMaskedField = false;
  const form = typeof hit.closest === 'function' ? hit.closest('form') : null;
  if (form && typeof form.querySelectorAll === 'function') {
    try {
      for (const field of querySensitiveFields(form)) {
        const fieldTag = (field.tagName || '').toLowerCase();
        const fieldType = inputTypeOf(field, fieldTag);
        const fieldKind = computeFieldKind(field, fieldTag, fieldType);
        if (fieldKind && MASKED_FIELD_KINDS.has(fieldKind)) { formHasMaskedField = true; break; }
      }
    } catch {
      formHasMaskedField = false;
    }
  }
  let frame: PointFrameRoute | undefined;
  let frameUnresolvable = false;
  if (isIFrameEl(hit)) {
    const path = framePathKeyOf(hit);
    const rect = typeof hit.getBoundingClientRect === 'function' ? hit.getBoundingClientRect() : null;
    if (path !== null && rect) {
      const padding = framePadding(hit, doc.defaultView);
      const offset = {
        left: rect.left + (hit.clientLeft || 0) + padding.left,
        top: rect.top + (hit.clientTop || 0) + padding.top
      };
      frame = { path, offset, point: { x: x - offset.left, y: y - offset.top } };
    } else {
      frameUnresolvable = true;
    }
  }
  const description: PointDescription = {
    what,
    interactive: isInteractiveElement(hit)
  };
  if (maskedKind) description.fieldKind = maskedKind;
  if (submits) description.isSubmitControl = true;
  if (Object.keys(formTarget).length) description.formTarget = formTarget;
  if (formHasMaskedField) description.formHasMaskedField = true;
  if (frame) description.frame = frame;
  if (frameUnresolvable) description.frameUnresolvable = true;
  return description;
}

const MAX_FRAME_DEPTH = 8;

type Scope = Pick<Document, 'querySelectorAll'>;

function collectRoots(root: Scope): Array<Scope> {
  const out: Array<Scope> = [root];
  for (let i = 0; i < out.length; i++) {
    for (const el of Array.from(out[i].querySelectorAll('*'))) {
      const sr = shadowRootOf(el);
      if (sr) out.push(sr);
    }
  }
  return out;
}

function shift(rect: Rect, offset: { left: number; top: number }): Rect {
  return { left: rect.left + offset.left, top: rect.top + offset.top, width: rect.width, height: rect.height };
}

interface FramePadding {
  left: number;
  top: number;
}

function framePadding(frame: HTMLIFrameElement, view: Window | null | undefined): FramePadding {
  try {
    const style = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(frame) : null;
    return {
      left: Number.parseFloat(style?.paddingLeft || '') || 0,
      top: Number.parseFloat(style?.paddingTop || '') || 0
    };
  } catch {
    return { left: 0, top: 0 };
  }
}

export function maskedFieldRefusal(kind: string): string {
  return `Error: that point is on a ${fieldKindLabel(kind)}, so the click was refused.`;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type FrameShown = (frame: HTMLIFrameElement) => boolean;

const NONE_SHOWN: FrameShown = () => false;

function walkSensitive(doc: Doc, onField: (el: Element, rect: Rect, kind: string) => void, onFrame: (frame: HTMLIFrameElement, rect: Rect) => void): void {
  const walkDocument = (root: Doc, offset: { left: number; top: number }, depth: number) => {
    for (const scope of collectRoots(root)) {
      for (const el of querySensitiveFields(scope)) {
        const tag = (el.tagName || '').toLowerCase();
        const type = inputTypeOf(el, tag);
        const kind = computeFieldKind(el, tag, type);
        if (kind && MASKED_FIELD_KINDS.has(kind)) onField(el, shift(el.getBoundingClientRect(), offset), kind);
      }

      for (const frame of Array.from(scope.querySelectorAll<HTMLIFrameElement>('iframe'))) {
        const frameRect = shift(frame.getBoundingClientRect(), offset);
        let inner: Doc | null;
        try {
          inner = frame.contentDocument;
        } catch {
          inner = null;
        }
        let walked = false;
        if (inner && depth < MAX_FRAME_DEPTH) {
          try {
            const padding = framePadding(frame, root.defaultView);
            walkDocument(
              inner,
              {
                left: frameRect.left + (frame.clientLeft || 0) + padding.left,
                top: frameRect.top + (frame.clientTop || 0) + padding.top
              },
              depth + 1
            );
            walked = true;
          } catch {
            walked = false;
          }
        }
        if (!walked) onFrame(frame, frameRect);
      }
    }
  };
  walkDocument(doc, { left: 0, top: 0 }, 0);
}

interface MaskRecord {
  fields: WeakSet<Element>;
  frames: WeakSet<Element>;
  layer: HTMLElement | null;
  covers: Array<{ el: Element; box: HTMLElement; rect: Rect }>;
}

const seenAtMask = new WeakMap<Doc, MaskRecord>();

export function maskSensitiveFields(doc: Doc | null, win?: Window, shown: FrameShown = NONE_SHOWN): HTMLElement | null {
  if (!doc || !doc.createElement) return null;
  removeSensitiveMasks(doc);

  const layer = doc.createElement('div');
  layer.id = MASK_LAYER_ID;
  layer.style.position = 'fixed';
  layer.style.top = '0';
  layer.style.left = '0';
  layer.style.width = '100%';
  layer.style.height = '100%';
  layer.style.pointerEvents = 'none';
  layer.style.zIndex = '2147483646';

  const parent = doc.body || doc.documentElement;
  if (!parent) return null;

  const cover = (rect: Rect, label: string): HTMLElement | null => {
    if (rect.width <= 0 || rect.height <= 0) return null;
    const box = doc.createElement('div');
    box.className = 'tark-shot-mask';
    box.setAttribute('data-mask', label);
    box.style.position = 'fixed';
    box.style.left = `${Math.max(0, rect.left)}px`;
    box.style.top = `${Math.max(0, rect.top)}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
    box.style.background = '#2b2b2b';
    box.style.borderRadius = '2px';
    box.style.boxShadow = 'inset 0 0 0 1px rgba(255,255,255,0.18)';
    layer.appendChild(box);
    return box;
  };

  const seen: MaskRecord = {
    fields: new WeakSet<Element>(),
    frames: new WeakSet<Element>(),
    layer: null,
    covers: []
  };
  walkSensitive(
    doc,
    (el, rect, kind) => {
      seen.fields.add(el);
      const box = cover(rect, kind);
      if (box) seen.covers.push({ el, box, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } });
    },
    (frame, rect) => {
      seen.frames.add(frame);
      let vouched: boolean;
      try {
        vouched = shown(frame) === true;
      } catch {
        vouched = false;
      }
      if (!vouched) {
        const box = cover(rect, 'iframe');
        if (box) seen.covers.push({ el: frame, box, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } });
      }
    }
  );

  if (layer.childElementCount > 0) {
    parent.appendChild(layer);
    seen.layer = layer;
  }
  seenAtMask.set(doc, seen);
  void win;
  return seen.layer;
}

function sitsUnderCover(rect: Rect, cover: Rect): boolean {
  const tol = MASK_HOLD_TOLERANCE_PX;
  return rect.left >= cover.left - tol
    && rect.top >= cover.top - tol
    && rect.left + rect.width <= cover.left + cover.width + tol
    && rect.top + rect.height <= cover.top + cover.height + tol;
}

export function masksStillHold(doc: Doc | null): boolean {
  if (!doc) return false;
  const seen = seenAtMask.get(doc);
  if (!seen) return false;
  if (seen.layer && (seen.layer.isConnected === false || (typeof doc.contains === 'function' && !doc.contains(seen.layer)))) return false;
  for (const record of seen.covers) {
    const box = record.box;
    if (!box || box.isConnected === false || (typeof doc.contains === 'function' && !doc.contains(box))) return false;
    const style = box.style;
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false;
  }
  const coverOf = new Map<Element, { box: HTMLElement; rect: Rect }>();
  for (const record of seen.covers) coverOf.set(record.el, record);
  let holds = true;
  walkSensitive(
    doc,
    (el, rect) => {
      if (!seen.fields.has(el)) { holds = false; return; }
      const record = coverOf.get(el);
      if (record && !sitsUnderCover(rect, record.rect)) holds = false;
    },
    (frame, rect) => {
      if (!seen.frames.has(frame)) { holds = false; return; }
      const record = coverOf.get(frame);
      if (record && !sitsUnderCover(rect, record.rect)) holds = false;
    }
  );
  return holds;
}

export function removeSensitiveMasks(doc: Doc | null): void {
  if (!doc || !doc.getElementById) return;
  const existing = doc.getElementById(MASK_LAYER_ID);
  if (existing && typeof existing.remove === 'function') existing.remove();
}
