
import { MASKED_FIELD_KINDS } from '../shared/maskedFields.ts';
import { sanitizeSectionHeading } from './sectionContext.ts';
import { labeledControl } from './snapshot.ts';

export interface ElementLocator {
  index: number;
  tag: string;
  text: string;
  role: string;
  cssPath: string;
  attrs: {
    id: string;
    name: string;
    'data-testid': string;
  };
  inShadow?: boolean;
}

export interface FormattedElement {
  id: number;
  tagName: string;
  type: string;
  role: string;
  disabled: boolean;
  checked: boolean;
  expanded?: boolean;
  inViewport: boolean;
  text: string;
  locator: ElementLocator;
  formatted: string;
}

export interface ElementInfoRecord {
  role: string;
  label: string;
  formKind?: string;
  fieldKind?: string;
  hrefDomain?: string;
  gateLabel?: string;
  submitControl?: boolean;
  formActionHost?: string;
  formMethod?: 'get';
}

export function computeRole(el: Element, tagName: string, type: string): string {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  if (tagName === 'input') {
    switch (type) {
      case 'checkbox': return 'checkbox';
      case 'radio': return 'radio';
      case 'submit':
      case 'reset':
      case 'button': return 'button';
      case 'range': return 'slider';
      case 'search': return 'searchbox';
      default: return 'textbox';
    }
  }
  switch (tagName) {
    case 'a': return 'link';
    case 'button': return 'button';
    case 'select': return 'combobox';
    case 'textarea': return 'textbox';
    case 'option': return 'option';
    default: return tagName;
  }
}

const CC_TOKEN_RE = /(?:^|[^a-z0-9])cc[-_ ]?(?:number|num|no|csc|cvv|cvc|exp|expiry|expiration|name|given|family|type)/i;
const CC_FIELD_RE = /(?:^|[^a-z0-9])(?:cvv|cvc|csc|kreditkarte|kreditkarten|cardnumber|cardnum|cardholder)(?:[^a-z0-9]|$)/i;
const CC_WORD_RE = /(?:credit|debit|payment|bank)[-_ ]?card|card[-_ ]?(?:no|num|number|exp|expiry|expiration|month|year|cvv|cvc|csc|security|verification|code|pin|pan|holder|owner|digits|last4|brand|type)|(?:^|\s)card(?:\s|$)/i;
const OTP_EXPLICIT_RE = /otp|totp|hotp|2fa|twofa|mfa|(?:^|[^a-z0-9])tan(?:[^a-z0-9]|$)|one[-_ ]?time|verification|authenticator|passcode|(?:\d+|four|six|eight)[-_ ]?digit[-_ ]?code|code[-_ .]?(?:verification|verify|challenge|auth)|(?:verification|verify|confirm(?:ation)?|reset|recovery|backup|secret|access|activation|unlock|challenge|two[-_ ]?(?:factor|step)|2[-_ ]?step|multi[-_ ]?factor|single[-_ ]?use|temp(?:orary)?|security|auth|login|signin|sms|email|phone|mobile|device|user|pair(?:ing)?|pass|pin)[-_ .]?code|(?:csrf|auth|access|session|bearer|refresh|api)[-_ .]?tokens?|(?:^|[^a-z0-9])tokens?(?:[^a-z0-9]|$)/i;
const OTP_HOLDER_RE = /otp|totp|hotp|2fa|twofa|mfa|(?:^|[^a-z0-9])tan(?:[^a-z0-9]|$)|one[-_ ]?time|verification|authenticator|passcode|(?:\d+|four|six|eight)[-_ ]?digit[-_ ]?code|code[-_ .]?(?:verification|verify|challenge|auth)|(?:verification|verify|confirm(?:ation)?|reset|recovery|backup|secret|access|activation|unlock|challenge|two[-_ ]?(?:factor|step)|2[-_ ]?step|multi[-_ ]?factor|single[-_ ]?use|temp(?:orary)?|security|auth|login|signin|sms|email|phone|mobile|device|user|pair(?:ing)?|pass|pin)[-_ .]?code|(?:csrf|auth|access|session|bearer|refresh|api)[-_ .]?tokens?/i;
const STANDALONE_CODE_RE = /(?:^|[^a-z0-9])code(?:[^a-z0-9]|$)/i;
const CODE_OCCURRENCE_RE = /(?:^|[^a-z0-9])(code)(?=$|[^a-z0-9])/gi;
const CODE_CONTENT_SUFFIX_RE = /^[-_ ]?(?:editor|block|snippet|lang|language)(?:[^a-z0-9]|$)/i;
const GENERIC_CODE_PREFIXES = new Set([
  'enter', 'reenter', 'your', 'the', 'my', 'a', 'an', 'this', 'that', 'our', 'its', 'some', 'any',
  'input', 'inp', 'insert', 'type', 'provide', 'paste', 'please', 'pls', 'new', 'old',
  'valid', 'invalid', 'correct', 'right', 'wrong', 'send', 'sent', 'receive', 'received',
  'get', 'obtain', 'request', 'fill', 'submit', 'give', 'add', 'put', 'set', 'use', 'using',
  'with', 'for', 'of', 'in', 'on', 'to', 'from', 'here', 'now', 'next',
  'field', 'fld', 'txt', 'text', 'box', 'form', 'modal', 'dialog', 'popup', 'panel',
  'ctrl', 'control', 'elem', 'element', 'num', 'number', 'no', 'val', 'value',
  'str', 'string', 'data', 'info', 'code', 'entry', 'label', 'placeholder', 'title',
  'confirm', 'verify', 'check', 'secret', 'private', 'public', 'step', 'digit', 'digits',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'single', 'unique', 'random', 'generated', 'numeric', 'alphanumeric', 'first', 'second', 'last', 'final',
]);
const SECRET_TOKEN_RE = /(?:csrf|auth|access|session|bearer|refresh|api)[-_ .]?tokens?/i;

const NON_INPUT_HOLDER_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const NON_TEXT_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color', 'hidden']);

function isNonInputTextHolder(el: Element, tagName: string): boolean {
  if (tagName === 'input' || tagName === 'textarea') return false;
  if ('isContentEditable' in el && el.isContentEditable === true) return true;
  const ce = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
  if (ce !== null) {
    const lowerCe = ce.toLowerCase();
    if (lowerCe === '' || lowerCe === 'true' || lowerCe === 'plaintext-only') return true;
  }
  const role = typeof el.getAttribute === 'function' ? (el.getAttribute('role') || '').toLowerCase() : '';
  return NON_INPUT_HOLDER_ROLES.has(role);
}

function isPieceQualifiedCode(piece: string): boolean {
  CODE_OCCURRENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODE_OCCURRENCE_RE.exec(piece)) !== null) {
    const codeStart = match.index + match[0].length - match[1].length;
    const codeEnd = codeStart + match[1].length;
    if (CODE_CONTENT_SUFFIX_RE.test(piece.slice(codeEnd))) continue;
    const prefixMatch = /([a-z0-9]+)[-_ .]+$/i.exec(piece.slice(0, codeStart));
    if (!prefixMatch) return false;
    const rawPrefix = prefixMatch[1].toLowerCase();
    const basePrefix = rawPrefix.replace(/\d+$/, '');
    if (basePrefix.length < 2 || GENERIC_CODE_PREFIXES.has(rawPrefix) || GENERIC_CODE_PREFIXES.has(basePrefix)) {
      return false;
    }
  }
  return true;
}

function fieldLabelEvidence(el: Element) {
  const pieces: Array<string> = [];
  const push = (v: string | null | undefined) => {
    const s = typeof v === 'string' ? v.trim().replaceAll(/\s+/g, ' ').toLowerCase() : '';
    if (s) pieces.push(s);
  };
  if (typeof el.getAttribute === 'function') {
    push(el.getAttribute('name'));
    push(el.id || el.getAttribute('id'));
    push(el.getAttribute('autocomplete'));
    push(el.getAttribute('aria-label'));
    push(el.getAttribute('placeholder'));
    push(el.getAttribute('title'));
    const labelledBy = clean(el.getAttribute('aria-labelledby'));
    if (labelledBy) {
      for (const refId of labelledBy.split(/\s+/)) {
        const refEl = lookupElementById(el, refId);
        if (refEl) push(refEl.textContent);
      }
    }
  } else {
    push(el.id);
  }
  if (hasLabelsProp(el)) {
    for (const lbl of Array.from(el.labels)) push(lbl.textContent);
  }
  const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') || '' : '');
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (id && doc && typeof doc.querySelector === 'function') {
    let lbl: Element | null;
    try {
      const esc = id.replaceAll(/["\\]/g, String.raw`\$&`);
      lbl = doc.querySelector(`label[for="${esc}"]`);
    } catch {
      lbl = null;
    }
    if (lbl) push(lbl.textContent);
  }
  if (typeof el.closest === 'function') {
    let parentLabel: Element | null;
    try {
      parentLabel = el.closest('label');
    } catch {
      parentLabel = null;
    }
    if (parentLabel) push(parentLabel.textContent);
  }
  return { pieces, combined: pieces.join(' ') };
}

export function computeFieldKind(el: Element, tagName: string, type: string): string | undefined {
  const isNativeField = tagName === 'input' || tagName === 'textarea';
  const isHolder = !isNativeField && isNonInputTextHolder(el, tagName);
  if (!isNativeField && !isHolder) return undefined;
  const lowerType = (type || (tagName === 'input' ? elementTypeAttr(el) : '')).toLowerCase();
  if (tagName === 'input' && NON_TEXT_INPUT_TYPES.has(lowerType)) return undefined;
  const { pieces, combined } = fieldLabelEvidence(el);

  if (lowerType === 'password' || combined.includes('password') || combined.includes('passwort')) return 'password';
  if (isHolder) {
    if (/(?:e-?mail|mail)[-_ .]?(?:code|otp|token)/i.test(combined)) return 'otp';
    if (CC_TOKEN_RE.test(combined) || CC_FIELD_RE.test(combined) || CC_WORD_RE.test(combined)) return 'cc';
    if (OTP_HOLDER_RE.test(combined)) return 'otp';
    return undefined;
  }
  if (tagName === 'textarea') {
    if (SECRET_TOKEN_RE.test(combined)) return 'otp';
    if (/address|street|city|zip|postal|postcode|plz|strasse|(?:^|[^a-z0-9])(?:wohn|geburts|arbeits)?orts?(?:[^a-z0-9]|$)/i.test(combined)) return 'address';
    return 'text';
  }
  if (/(?:e-?mail|mail)[-_ .]?(?:code|otp|token)/i.test(combined)) return 'otp';
  if (lowerType === 'email' || combined.includes('email') || combined.includes('e-mail')) return 'email';
  if (CC_TOKEN_RE.test(combined) || CC_FIELD_RE.test(combined) || CC_WORD_RE.test(combined) || (lowerType === 'tel' && combined.includes('cc'))) return 'cc';
  if (OTP_EXPLICIT_RE.test(combined)) return 'otp';
  if (pieces.some((piece) => STANDALONE_CODE_RE.test(piece) && !isPieceQualifiedCode(piece))) return 'otp';
  if (lowerType === 'search' || /search|suche|query/i.test(combined)) return 'search';
  if (/address|street|city|zip|postal|postcode|plz|strasse|(?:^|[^a-z0-9])(?:wohn|geburts|arbeits)?orts?(?:[^a-z0-9]|$)/i.test(combined)) return 'address';
  return 'text';
}

export function computeFormKind(el: Element): string | undefined {
  const form = typeof el.closest === 'function' ? el.closest('form') : null;
  if (!form) return undefined;
  const formRole = (form.getAttribute('role') || '').toLowerCase();
  const formClass = (typeof form.className === 'string' ? form.className : '').toLowerCase();
  const formId = (form.id || '').toLowerCase();
  const formAction = (form.getAttribute('action') || '').toLowerCase();
  const formAria = (form.getAttribute('aria-label') || '').toLowerCase();
  const combined = `${formRole} ${formClass} ${formId} ${formAction} ${formAria}`;

  if (formRole === 'search' || /search|suche/i.test(combined)) return 'search';
  if (/login|signin|anmelden|auth|session/i.test(combined)) return 'login';
  if (/checkout|kasse|payment|order|bestell/i.test(combined)) return 'checkout';
  return 'other';
}

const clean = (v: unknown): string => (typeof v === 'string' ? v.trim().replaceAll(/\s+/g, ' ') : '');

export { MASKED_FIELD_KINDS } from '../shared/maskedFields.ts';


export function isSubmitControl(el: Element, tagName: string, type: string): boolean {
  if (typeof el.closest !== 'function' || !el.closest('form')) return false;
  const t = (type || '').toLowerCase();
  if (tagName === 'button') return t === '' || t === 'submit';
  return tagName === 'input' && (t === 'submit' || t === 'image');
}

export interface FormTargetInfo {
  formActionHost?: string;
  formMethod?: 'get';
}

export function computeFormTarget(el: Element, pageUrl?: string): FormTargetInfo {
  const form = typeof el.closest === 'function' ? el.closest('form') : null;
  if (!form) return {};
  const out: FormTargetInfo = {};
  const action = clean(el.getAttribute('formaction')) || clean(form.getAttribute('action'));
  if (action) {
    try {
      const base = new URL(pageUrl || 'https://localhost/');
      const url = new URL(action, base);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.toLowerCase() !== base.hostname.toLowerCase()) {
        out.formActionHost = url.hostname.toLowerCase();
      }
    } catch {
      delete out.formActionHost;
    }
  }
  const method = (clean(el.getAttribute('formmethod')) || clean(form.getAttribute('method'))).toLowerCase();
  if (method === 'get') out.formMethod = 'get';
  return out;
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

function isSlotEl(el: Element): el is HTMLSlotElement {
  return (el.tagName || '').toUpperCase() === 'SLOT' && 'assignedNodes' in el && typeof el.assignedNodes === 'function';
}

function isShadowRootLike(node: Node | null | undefined): node is ShadowRoot {
  return Boolean(node && 'host' in node && Boolean(node.host));
}

function isSelectEl(el: Element): el is HTMLSelectElement {
  return (el.tagName || '').toUpperCase() === 'SELECT' && 'options' in el && 'selectedIndex' in el;
}

function rawElementText(el: Element): string {
  return ('innerText' in el && typeof el.innerText === 'string' ? el.innerText : '') || el.textContent || '';
}

export function visibleElementText(el: Element): string {
  const direct = clean(rawElementText(el));
  if (direct) return direct;
  if (typeof el.querySelectorAll === 'function') {
    const slotted: Array<string> = [];
    for (const node of Array.from(el.querySelectorAll('slot'))) {
      if (!isSlotEl(node)) continue;
      for (const assigned of node.assignedNodes({ flatten: true })) {
        const piece = clean(assigned.textContent);
        if (piece) slotted.push(piece);
      }
    }
    const joined = clean(slotted.join(' '));
    if (joined) return joined;
  }
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  if (isShadowRootLike(root) && root.host && typeof root.querySelectorAll === 'function') {
    const controls = root.querySelectorAll('button, a[href], [role="button"]');
    if (controls.length <= 1) {
      const hostText = clean(root.host.textContent);
      if (hostText) return hostText;
    }
  }
  return '';
}

export function childImgAltTexts(el: Element): Array<string> {
  if (typeof el.querySelectorAll !== 'function') return [];
  return Array.from(el.querySelectorAll('img[alt]'))
    .map((img) => clean(img.getAttribute('alt')))
    .filter(Boolean);
}

const SVG_CLASS_ICON_RE = /\b(?:fa|lucide|icon|bi|ri|ti|mdi|heroicon)-([a-z0-9][a-z0-9_-]*)/gi;
const SVG_MODIFIER_TOKEN = /^(?:solid|regular|light|thin|duotone|brands|sharp|fw|spin|pulse|xs|sm|md|lg|xl|2xl|small|medium|large|border|inverse|li|ul|sr-only|svg|icon|wrapper|container|btn|button|left|right|only|primary|secondary|muted|\d+x|\d+px|(?:rotate|flip|pull|stack)-.+)$/;

function stripControlCharsAndQuotes(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code === 34 || code <= 31 || code === 127 ? ' ' : text[i];
  }
  return out;
}

function cleanSvgIconHint(raw: string): string {
  return stripControlCharsAndQuotes(String(raw || ''))
    .replaceAll(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 24)
    .trim();
}

function svgClassIconHint(svg: Element): string {
  const rawClass = (typeof svg.getAttribute === 'function' ? svg.getAttribute('class') : '')
    || (typeof svg.className === 'string' ? svg.className : '');
  if (!rawClass) return '';
  SVG_CLASS_ICON_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SVG_CLASS_ICON_RE.exec(rawClass)) !== null) {
    const token = match[1].toLowerCase();
    if (!SVG_MODIFIER_TOKEN.test(token)) return cleanSvgIconHint(token);
  }
  return '';
}

function readSvgStyle(svg: Element, win?: Window | null): CSSStyleDeclaration | null {
  if (!win || typeof win.getComputedStyle !== 'function') return null;
  try {
    return win.getComputedStyle(svg);
  } catch {
    return null;
  }
}

function svgIsVisibleIcon(svg: Element, win?: Window | null): boolean {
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

export function childSvgIconHints(el: Element, win?: Window | null): Array<string> {
  if (typeof el.querySelectorAll !== 'function') return [];
  const hints: Array<string> = [];
  for (const svg of Array.from(el.querySelectorAll('svg'))) {
    if (!svgIsVisibleIcon(svg, win)) continue;
    const aria = typeof svg.getAttribute === 'function' ? svg.getAttribute('aria-label') : '';
    const titleEl = !aria && typeof svg.querySelector === 'function' ? svg.querySelector('title') : null;
    const title = titleEl ? titleEl.textContent : '';
    const dataIcon = typeof svg.getAttribute === 'function'
      ? (svg.getAttribute('data-icon') || svg.getAttribute('data-lucide') || '')
      : '';
    const raw = aria || title || dataIcon || svgClassIconHint(svg);
    const cleaned = cleanSvgIconHint(raw || '');
    if (cleaned && !hints.includes(cleaned)) {
      hints.push(cleaned);
      if (hints.length >= 3) break;
    }
  }
  return hints;
}

function hasLabelsProp(el: Element): el is Element & { labels: ArrayLike<Element> } {
  return 'labels' in el
    && el.labels !== null
    && typeof el.labels === 'object'
    && 'length' in el.labels
    && typeof el.labels.length === 'number';
}

const LABEL_SKIP_TAGS = new Set(['SELECT', 'TEXTAREA', 'INPUT', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

function isMaskedLabelSubtree(el: Element): boolean {
  const tag = (el.tagName || '').toLowerCase();
  const type = tag === 'input' ? elementTypeAttr(el) : '';
  const kind = computeFieldKind(el, tag, type);
  return Boolean(kind && MASKED_FIELD_KINDS.has(kind));
}

function isElNode(node: Node): node is Element {
  return node.nodeType === 1 || node.nodeType === undefined;
}

function collectLabelNodeText(node: Node, controlEl: Element, out: Array<string>): void {
  if (node === controlEl) return;
  if (node.nodeType === 3) {
    if (node.textContent) out.push(node.textContent);
    return;
  }
  if (isElNode(node)) {
    const tag = (node.tagName || '').toUpperCase();
    if (LABEL_SKIP_TAGS.has(tag)) return;
    if (isMaskedLabelSubtree(node)) return;
    if (node.childNodes && node.childNodes.length > 0) {
      for (const child of Array.from(node.childNodes)) collectLabelNodeText(child, controlEl, out);
      return;
    }
    if (node.textContent) out.push(node.textContent);
  }
}

function safeLabelText(node: Element, controlEl: Element): string {
  const out: Array<string> = [];
  collectLabelNodeText(node, controlEl, out);
  return clean(out.join(' '));
}

export function associatedLabelText(el: Element): string {
  if (hasLabelsProp(el)) {
    const texts = Array.from(el.labels).map((lbl) => safeLabelText(lbl, el)).filter(Boolean);
    if (texts.length) return clean(texts.join(' '));
  }
  const labelledBy = typeof el.getAttribute === 'function' ? clean(el.getAttribute('aria-labelledby')) : '';
  if (labelledBy) {
    const joined = labelledBy
      .split(/\s+/)
      .map((id) => {
        const ref = lookupElementById(el, id);
        return ref && ref !== el ? safeLabelText(ref, el) : '';
      })
      .filter(Boolean)
      .join(' ');
    if (joined) return clean(joined);
  }
  return '';
}

function isUsableSiblingLabel(node: Element | null | undefined, targetId: string): boolean {
  if (!node || (node.tagName || '').toUpperCase() !== 'LABEL') return false;
  const htmlFor = typeof node.getAttribute === 'function' ? clean(node.getAttribute('for')) : '';
  return !htmlFor || (Boolean(targetId) && htmlFor === targetId);
}

const NON_ROW_CONTAINERS = new Set(['BODY', 'HTML', 'FORM', 'MAIN', 'SECTION', 'DOCUMENT']);

export function siblingLabelText(el: Element, tagName: string, type: string): string {
  if (tagName !== 'input' || (type !== 'checkbox' && type !== 'radio')) return '';
  if (associatedLabelText(el)) return '';
  const id = el.id || '';
  if ('nextElementSibling' in el && isUsableSiblingLabel(el.nextElementSibling, id)) {
    const nextText = clean(el.nextElementSibling ? rawElementText(el.nextElementSibling) : '').slice(0, 60);
    if (nextText) return nextText;
  }
  if ('previousElementSibling' in el && isUsableSiblingLabel(el.previousElementSibling, id)) {
    const prevText = clean(el.previousElementSibling ? rawElementText(el.previousElementSibling) : '').slice(0, 60);
    if (prevText) return prevText;
  }
  const parent = 'parentElement' in el ? el.parentElement : null;
  if (
    parent &&
    !NON_ROW_CONTAINERS.has((parent.tagName || '').toUpperCase()) &&
    typeof parent.querySelectorAll === 'function' &&
    parent.querySelectorAll('input[type="checkbox"], input[type="radio"]').length === 1 &&
    'children' in parent &&
    parent.children
  ) {
    for (const child of Array.from(parent.children)) {
      if (!isUsableSiblingLabel(child, id)) continue;
      const labelText = clean(rawElementText(child)).slice(0, 60);
      if (labelText) return labelText;
    }
  }
  return '';
}

function elementTypeAttr(el: Element): string {
  const attrType = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null;
  if (attrType) return attrType.toLowerCase();
  if ('type' in el && typeof el.type === 'string') return el.type.toLowerCase();
  return '';
}

export function isControlChecked(el: Element): boolean {
  const tag = (el.tagName || '').toLowerCase();
  const type = elementTypeAttr(el);
  if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
    if ('checked' in el && typeof el.checked === 'boolean') return el.checked;
    return typeof el.getAttribute === 'function' && el.getAttribute('checked') !== null;
  }
  return typeof el.getAttribute === 'function' && el.getAttribute('aria-checked') === 'true';
}

export function isControlDisabled(el: Element): boolean {
  if ('disabled' in el && typeof el.disabled === 'boolean') {
    if (el.disabled) return true;
  } else if (typeof el.getAttribute === 'function' && el.getAttribute('disabled') !== null) {
    return true;
  }
  return typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true';
}

export function proxyCheckableKind(proxy: Element | null): string {
  if (!proxy) return '';
  const pTag = (proxy.tagName || '').toLowerCase();
  const pType = elementTypeAttr(proxy);
  if (pTag === 'input') {
    if (pType === 'checkbox' || pType === 'radio') return pType;
    if (pType === 'hidden') return '';
  }
  const ariaChecked = typeof proxy.getAttribute === 'function' ? proxy.getAttribute('aria-checked') : null;
  if (ariaChecked !== null) {
    const pRole = typeof proxy.getAttribute === 'function' ? (proxy.getAttribute('role') || '').toLowerCase() : '';
    if (pRole === 'radio' || pRole === 'checkbox' || pRole === 'switch' || pRole === 'menuitemcheckbox' || pRole === 'menuitemradio') {
      return pRole;
    }
    return 'checkbox';
  }
  return '';
}

export function isSelectMultiple(el: Element): boolean {
  if ('multiple' in el && typeof el.multiple === 'boolean') return el.multiple;
  return typeof el.getAttribute === 'function' && el.getAttribute('multiple') !== null;
}

export function isOptionSelected(opt: Element): boolean {
  if ('selected' in opt && typeof opt.selected === 'boolean') return opt.selected;
  return typeof opt.getAttribute === 'function' && opt.getAttribute('selected') !== null;
}

export function optionDisplayText(opt: Element): string {
  const labelAttr = typeof opt.getAttribute === 'function' ? clean(opt.getAttribute('label')) : '';
  if (labelAttr) return labelAttr;
  const text = clean(opt.textContent);
  if (text) return text;
  const labelProp = 'label' in opt && typeof opt.label === 'string' ? clean(opt.label) : '';
  if (labelProp) return labelProp;
  const valueProp = 'value' in opt && typeof opt.value === 'string' ? clean(opt.value) : '';
  if (valueProp) return valueProp;
  return typeof opt.getAttribute === 'function' ? clean(opt.getAttribute('value')) : '';
}

export function selectedOptionLabels(el: Element): Array<string> {
  if ((el.tagName || '').toUpperCase() !== 'SELECT') return [];
  const kind = computeFieldKind(el, 'select', '');
  if (kind && MASKED_FIELD_KINDS.has(kind)) return [];
  const multiple = isSelectMultiple(el);
  if (isSelectEl(el)) {
    const options = el.options;
    if (!options || options.length === 0) return [];
    if (multiple) {
      const selected: Array<string> = [];
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        if (opt && isOptionSelected(opt)) {
          const text = optionDisplayText(opt);
          if (text) selected.push(text);
        }
      }
      return selected;
    }
    const idx = el.selectedIndex;
    if (typeof idx !== 'number' || idx < 0 || idx >= options.length) return [];
    const text = options[idx] ? optionDisplayText(options[idx]) : '';
    return text ? [text] : [];
  }
  if (typeof el.querySelectorAll === 'function') {
    const options = Array.from(el.querySelectorAll('option'));
    if (options.length === 0) return [];
    const selected = options.filter(isOptionSelected);
    const chosen = selected.length > 0 ? selected : (multiple ? [] : [options[0]]);
    return chosen.map(optionDisplayText).filter(Boolean);
  }
  return [];
}

export function selectedOptionText(el: Element): string {
  const labels = selectedOptionLabels(el);
  return labels.length ? clean(labels.join(', ')).slice(0, 60) : '';
}

export function computeAccessibleName(el: Element, tagName: string, type: string, text: string): string {
  const assoc = associatedLabelText(el);
  if (assoc) return assoc;
  const ariaLabel = clean(el.getAttribute('aria-label'));
  if (ariaLabel) return ariaLabel;
  const t = (type || '').toLowerCase();
  if (tagName === 'input' && (t === 'submit' || t === 'button' || t === 'reset')) {
    const rawVal = 'value' in el && typeof el.value === 'string' ? el.value : undefined;
    const value = clean(rawVal) || clean(el.getAttribute('value'));
    if (value) return value;
  }
  if ((tagName === 'input' && t === 'image') || tagName === 'img') {
    const alt = clean(el.getAttribute('alt'));
    if (alt) return alt;
  }
  if (!text) {
    const alts = childImgAltTexts(el);
    if (alts.length) return alts.join(' ');
  }
  if (text) return text;
  return clean(el.getAttribute('title'));
}

export function computeGateLabel(el: Element, tagName: string, type: string, text: string, label: string): string | undefined {
  const parts: Array<string> = [];
  for (const part of [text, computeAccessibleName(el, tagName, type, text)]) {
    const c = clean(part).slice(0, 120);
    if (c && !parts.some((p) => p.toLowerCase() === c.toLowerCase())) parts.push(c);
  }
  const gate = parts.join(' | ');
  return gate && gate !== label ? gate : undefined;
}

export function computeElementInfo(el: Element, labelText: string, text: string, win?: Window | null): ElementInfoRecord {
  const tagName = el.tagName.toLowerCase();
  const type = el.getAttribute('type') || '';
  const pageUrl = win && win.location ? win.location.href : undefined;
  const info: ElementInfoRecord = {
    role: computeRole(el, tagName, type),
    label: labelText,
    formKind: computeFormKind(el),
    fieldKind: computeFieldKind(el, tagName, type),
    hrefDomain: computeHrefDomain(el, tagName, pageUrl)
  };
  const gateLabel = computeGateLabel(el, tagName, type, text, labelText);
  if (gateLabel) info.gateLabel = gateLabel;
  if (isSubmitControl(el, tagName, type)) info.submitControl = true;
  Object.assign(info, computeFormTarget(el, pageUrl));
  return info;
}

export function getFocusedElementInfo(
  doc: Document | null | undefined = typeof document !== 'undefined' ? document : null,
  win: Window | null | undefined = typeof window !== 'undefined' ? window : null
): ElementInfoRecord | null {
  try {
    let active: Element | null = doc ? doc.activeElement : null;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    if (!active || typeof active.tagName !== 'string' || typeof active.getAttribute !== 'function') return null;
    const tagName = active.tagName.toLowerCase();
    if (tagName === 'body' || tagName === 'html' || active === (doc && doc.body)) return null;
    const text = clean(rawElementText(active)).slice(0, 60);
    const label = text || clean(active.getAttribute('aria-label')) || clean(active.getAttribute('placeholder')) || 'element';
    if (tagName === 'iframe' || tagName === 'frame' || tagName === 'object' || tagName === 'embed') {
      return { role: 'iframe', label };
    }
    return computeElementInfo(active, label, text, win);
  } catch {
    return { role: 'unknown', label: 'element' };
  }
}

export function computeHrefDomain(
  el: Element,
  tagName: string,
  currentOrigin: string = typeof window !== 'undefined' && window.location ? window.location.href : 'https://localhost'
): string | undefined {
  const hrefProp = 'href' in el && typeof el.href === 'string' ? el.href : '';
  if (tagName !== 'a' && !hrefProp) return undefined;
  try {
    const href = hrefProp || el.getAttribute('href');
    if (!href) return undefined;
    const url = new URL(href, currentOrigin);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return url.hostname.toLowerCase();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export const HREF_PATH_LIMIT = 80;

export function computeHrefPath(href: string, currentHref: string): string | undefined {
  try {
    if (!href) return undefined;
    const url = new URL(href, currentHref);
    const here = new URL(currentHref);
    const path = url.pathname + url.search;
    if (path === here.pathname + here.search) {
      return url.hash ? url.hash.slice(0, HREF_PATH_LIMIT) : undefined;
    }
    return path.slice(0, HREF_PATH_LIMIT);
  } catch {
    return undefined;
  }
}

export interface ElementSummaryResult {
  summary: FormattedElement;
  info: ElementInfoRecord;
}

function isInternalAriaToken(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  return /^[a-z][a-z0-9]*(?:[-_:](?:[A-Z0-9]{4,}|[a-z0-9]*\d[a-z0-9]*))+$/.test(value);
}

export function resolvePreferredAriaLabel(el: Element, precomputedAssoc?: string): string {
  const hasGetAttr = typeof el.getAttribute === 'function';
  const ariaLabel = hasGetAttr ? (el.getAttribute('aria-label') || '') : '';
  const cleanAria = clean(ariaLabel);
  if (!cleanAria) return '';
  const ariaDescribedBy = hasGetAttr ? clean(el.getAttribute('aria-describedby')) : '';
  const assocLabel = (precomputedAssoc ?? associatedLabelText(el)).slice(0, 60);
  const ariaIsInternal = (Boolean(ariaDescribedBy) && ariaDescribedBy.split(/\s+/).includes(cleanAria))
    || isInternalAriaToken(cleanAria);
  if (assocLabel && assocLabel.toLowerCase() !== cleanAria.toLowerCase() && ariaIsInternal) {
    return assocLabel;
  }
  return ariaLabel;
}

export interface ElementDisambiguationInfo {
  key: string;
  label: string;
}

export function elementDisambiguationInfo(
  el: Element,
  win: Window | null = typeof window !== 'undefined' ? window : null
): ElementDisambiguationInfo {
  const tagName = (el.tagName || '').toLowerCase();
  const type = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '').toLowerCase() : '';
  const role = computeRole(el, tagName, type);
  const groupRole = role === 'link' || role === 'button' ? 'action' : role;
  const fieldKind = computeFieldKind(el, tagName, type);
  const proxy = tagName === 'label' ? labeledControl(el) : null;
  const proxyTag = proxy ? (proxy.tagName || '').toLowerCase() : '';
  const proxyType = proxy ? elementTypeAttr(proxy) : '';
  const proxyFieldKind = proxy ? computeFieldKind(proxy, proxyTag, proxyType) : undefined;
  const isForbidden = (fieldKind !== undefined && MASKED_FIELD_KINDS.has(fieldKind))
    || (proxyFieldKind !== undefined && MASKED_FIELD_KINDS.has(proxyFieldKind));
  const assocLabel = associatedLabelText(el).slice(0, 60);
  const effectiveAriaLabel = clean(resolvePreferredAriaLabel(el, assocLabel));
  const placeholder = typeof el.getAttribute === 'function' ? clean(el.getAttribute('placeholder')) : '';
  const titleAttr = typeof el.getAttribute === 'function' ? clean(el.getAttribute('title')) : '';
  const imgAlts = clean(childImgAltTexts(el).join(' '));
  const svgIcons = clean(childSvgIconHints(el, win).join(' '));
  const sibLabel = siblingLabelText(el, tagName, type);
  const buttonValue = tagName === 'input' && (type === 'submit' || type === 'button' || type === 'reset') && 'value' in el && typeof el.value === 'string'
    ? clean(el.value)
    : '';
  const rawVisible = isForbidden
    ? ''
    : (tagName === 'select' ? '' : clean(visibleElementText(el)).slice(0, 60));
  const displayLabel = rawVisible || effectiveAriaLabel || placeholder || buttonValue || 'element';
  const name = (effectiveAriaLabel || assocLabel || rawVisible || buttonValue || placeholder || titleAttr || imgAlts || svgIcons || sibLabel).toLowerCase();
  if (!name || name === 'element') return { key: '', label: displayLabel };
  return { key: `${groupRole}\0${name}`, label: displayLabel };
}

export function getElementSummary(
  el: Element,
  id: number,
  getCssPath: (el: Element) => string,
  win: Window | null = typeof window !== 'undefined' ? window : null,
  sectionHeading?: string
): ElementSummaryResult {
  const tagName = el.tagName.toLowerCase();
  const type = el.getAttribute('type') || '';
  const placeholder = el.getAttribute('placeholder') || '';
  const assocLabel = associatedLabelText(el).slice(0, 60);
  const effectiveAriaLabel = resolvePreferredAriaLabel(el, assocLabel);
  const fieldKind = computeFieldKind(el, tagName, type);
  const proxy = tagName === 'label' ? labeledControl(el) : null;
  const proxyKind = proxyCheckableKind(proxy);
  const proxyTag = proxy ? (proxy.tagName || '').toLowerCase() : '';
  const proxyType = proxy ? elementTypeAttr(proxy) : '';
  const proxyFieldKind = proxy ? computeFieldKind(proxy, proxyTag, proxyType) : undefined;
  const isProxyMasked = Boolean(proxyFieldKind && MASKED_FIELD_KINDS.has(proxyFieldKind));
  const isForbidden = fieldKind === 'password' || fieldKind === 'cc' || fieldKind === 'otp' || isProxyMasked;
  const selectedOpt = tagName === 'select' ? selectedOptionText(el) : '';
  const rawVisible = isForbidden
    ? ''
    : (tagName === 'select' ? selectedOpt : visibleElementText(el));
  const text = rawVisible.trim().replaceAll(/\s+/g, ' ').slice(0, 60);

  const role = computeRole(el, tagName, type);
  const disabled = isControlDisabled(el) || Boolean(proxyKind && proxy && isControlDisabled(proxy));
  const checked = isControlChecked(el) || Boolean(proxyKind && proxy && isControlChecked(proxy));
  const proxyForId = proxyKind
    ? clean(el.getAttribute('for')) || (proxy ? clean(proxy.id || (typeof proxy.getAttribute === 'function' ? proxy.getAttribute('id') : '')) : '')
    : '';
  const expandedAttr = el.getAttribute('aria-expanded');
  const expanded = expandedAttr === null ? undefined : expandedAttr === 'true';
  const selected = el.getAttribute('aria-selected') === 'true';
  const pressed = el.getAttribute('aria-pressed') === 'true';
  const invalid = el.getAttribute('aria-invalid') === 'true';

  const val = 'value' in el && typeof el.value === 'string' ? el.value : '';
  const valuePreview = (!fieldKind || !MASKED_FIELD_KINDS.has(fieldKind))
    && (tagName === 'input' || tagName === 'textarea')
    && val
    ? val.slice(0, 40)
    : '';

  const hrefDomain = computeHrefDomain(el, tagName, win && win.location ? win.location.href : undefined);

  let inViewport: boolean;
  try {
    const rect = el.getBoundingClientRect();
    const vw = (win && win.innerWidth) || 0;
    const vh = (win && win.innerHeight) || 0;
    inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
  } catch {
    inViewport = true;
  }

  const labelText = text || effectiveAriaLabel || placeholder || 'element';
  const titleAttr = clean(el.getAttribute('title'));
  const imgAlts = childImgAltTexts(el);
  const svgIcons = childSvgIconHints(el, win);
  const svgAsFallback = !effectiveAriaLabel && !assocLabel && !text && !placeholder && !titleAttr && imgAlts.length === 0 && svgIcons.length > 0;
  const fallbackLabel = !effectiveAriaLabel && !text && !placeholder
    ? (titleAttr || clean(imgAlts.join(' ')) || (svgAsFallback ? svgIcons.join(' ') : '')).slice(0, 60)
    : '';
  const siblingLabel = siblingLabelText(el, tagName, type);
  const resolvedLabelAttr = effectiveAriaLabel
    || (assocLabel && assocLabel.toLowerCase() !== labelText.toLowerCase() ? assocLabel : '')
    || fallbackLabel;

  let extraAttrs = '';
  if (placeholder) extraAttrs += ` placeholder="${placeholder}"`;
  if (resolvedLabelAttr) extraAttrs += ` label="${resolvedLabelAttr}"`;
  if (siblingLabel && siblingLabel.toLowerCase() !== labelText.toLowerCase() && siblingLabel.toLowerCase() !== resolvedLabelAttr.toLowerCase()) {
    extraAttrs += resolvedLabelAttr ? ` item="${siblingLabel}"` : ` label="${siblingLabel}"`;
  }
  if (svgIcons.length > 0 && !svgAsFallback) {
    const labelWords = new Set(`${labelText} ${resolvedLabelAttr}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
    const remaining = svgIcons.filter((hint) => !hint.split(/[^a-z0-9]+/).filter(Boolean).every((w) => labelWords.has(w)));
    if (remaining.length === 1) extraAttrs += ` icon="${remaining[0]}"`;
    else if (remaining.length > 1) extraAttrs += ` icons="${remaining.join(', ')}"`;
  }
  const cleanSection = sectionHeading ? sanitizeSectionHeading(sectionHeading) : '';
  if (cleanSection && cleanSection.toLowerCase() !== labelText.toLowerCase()) {
    extraAttrs += ` in="${cleanSection}"`;
  }
  if (proxyKind) {
    extraAttrs += ` ${proxyKind}`;
    if (proxyForId) extraAttrs += ` for="${stripControlCharsAndQuotes(proxyForId)}"`;
  }
  if (disabled) extraAttrs += ' disabled';
  if (checked) extraAttrs += ' checked';
  if (selected) extraAttrs += ' selected';
  if (pressed) extraAttrs += ' pressed';
  if (invalid) extraAttrs += ' invalid';
  if (expanded === true) extraAttrs += ' expanded';
  else if (expanded === false) extraAttrs += ' collapsed';
  if (selectedOpt && selectedOpt !== labelText) extraAttrs += ` selected="${selectedOpt}"`;
  if (valuePreview) extraAttrs += ` value="${valuePreview}"`;
  if (role === 'slider' || (tagName === 'input' && type === 'range')) {
    const minVal = clean(el.getAttribute('aria-valuemin') || el.getAttribute('min'));
    const maxVal = clean(el.getAttribute('aria-valuemax') || el.getAttribute('max'));
    const nowVal = !valuePreview ? clean(el.getAttribute('aria-valuenow')) : '';
    if (nowVal) extraAttrs += ` value="${nowVal}"`;
    if (minVal) extraAttrs += ` min="${minVal}"`;
    if (maxVal) extraAttrs += ` max="${maxVal}"`;
  }

  const currentHost = (win && win.location && win.location.hostname) ? win.location.hostname.toLowerCase() : '';
  if (hrefDomain && currentHost && hrefDomain !== currentHost) {
    extraAttrs += ` domain="${hrefDomain}"`;
  } else if (hrefDomain) {
    const hrefVal = 'href' in el && typeof el.href === 'string' ? el.href : '';
    const path = computeHrefPath(hrefVal || el.getAttribute('href') || '', win && win.location ? win.location.href : 'https://localhost');
    if (path) extraAttrs += ` href="${path}"`;
  }
  if (isForbidden) {
    extraAttrs += ' (user only)';
  }

  const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  const locator: ElementLocator = {
    index: id,
    tag: tagName,
    text: labelText,
    role,
    cssPath: getCssPath(el),
    attrs: {
      id: el.id || '',
      name: el.getAttribute('name') || '',
      'data-testid': el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-cy') || ''
    }
  };
  if (isShadowRootLike(rootNode)) locator.inShadow = true;

  const info = computeElementInfo(el, labelText, text, win);

  const formatted = `[${id}] ${tagName}${type ? `[${type}]` : ''} "${labelText}"${extraAttrs ? ` (${extraAttrs.trim()})` : ''}${inViewport ? '' : ' [off-screen]'}`;

  const summary: FormattedElement = {
    id,
    tagName,
    type,
    role,
    disabled,
    checked,
    expanded,
    inViewport,
    text: labelText,
    locator,
    formatted
  };

  return { summary, info };
}
