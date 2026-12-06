
import { formatFindMessage } from './domCompressor.ts';
import { normalizePageText, pageTextPart, readRootOf, visibleText } from './pageText.ts';
import { runScrollAction } from './scrollActions.ts';
import { collectLinks, linksBlock, type PageLink } from './pageLinks.ts';
import { computeFieldKind, MASKED_FIELD_KINDS } from './perception.ts';
import { REDACTED_MARKER } from './screenshotPrivacy.ts';

export interface ActionExecutionContext {
  doc?: Document;
  win?: Window & typeof globalThis;
  resolveElement: (elementId: number | string) => Element | null;
  highlightElement: (el: HTMLElement | null) => void;
  showClickEffect: (x: number, y: number) => void;
  animateCursor: (x: number, y: number) => void;
  describeElement: (el: Element | null) => string;
  setFieldValue: (el: Element, text: unknown) => { success: boolean; error?: string };
  doClick: (elementId: number | string) => any;
  doType: (elementId: number | string, text: unknown, submit?: unknown, mode?: 'replace' | 'append' | 'insert') => any;
  framePathOf?: (frame: HTMLIFrameElement) => string | null;
}

export interface FrameText {
  origin: string;
  text: string;
  links?: PageLink[];
}

function frameLinks(frames: unknown): PageLink[] {
  if (!Array.isArray(frames)) return [];
  return frames.flatMap((f: any) => (Array.isArray(f?.links) ? f.links : []))
    .filter((l: any): l is PageLink => !!l && typeof l.url === 'string' && typeof l.label === 'string' && typeof l.context === 'string');
}

export function withFrameTexts(text: string, frames: unknown): string {
  const list = Array.isArray(frames) ? frames.filter((f): f is FrameText => !!f && typeof f.text === 'string' && f.text.trim() !== '' && typeof f.origin === 'string') : [];
  if (!list.length) return text;
  return [text, ...list.map((f) => `--- Embedded frame from ${f.origin} ---\n${f.text.trim()}`)].filter((part) => part.trim() !== '').join('\n\n');
}

const SafeKeyboardEvent = typeof KeyboardEvent !== 'undefined' ? KeyboardEvent : (Event as any);
const SafeInputEvent = typeof InputEvent !== 'undefined' ? InputEvent : (Event as any);

export function describeElement(el: Element | null): string {
  if (!el) return '';
  const pick = (v: any) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');
  const anyEl = el as any;
  const tag = (el.tagName || '').toLowerCase();
  const kind = computeFieldKind(el, tag, tag === 'input' ? String((el as HTMLInputElement).type || '') : '');
  const masked = !!kind && MASKED_FIELD_KINDS.has(kind);
  const rawValue = typeof anyEl.value === 'string' ? anyEl.value : '';
  const nonEmptyHolder = masked && tag !== 'input' && tag !== 'textarea'
    ? pick(anyEl.innerText || anyEl.textContent).length > 0
    : false;
  const valueSlot = masked ? (rawValue || nonEmptyHolder ? REDACTED_MARKER : '') : pick(rawValue);
  const candidates = [
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : null),
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('alt') : null),
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('title') : null),
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('placeholder') : null),
    masked ? '' : pick(anyEl.innerText || anyEl.textContent),
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('name') : null),
    valueSlot
  ];
  const label = candidates.find((c) => c && c.length > 0) || '';
  return label.length > 48 ? label.slice(0, 47) + '\u2026' : label;
}

const PICKER_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color']);

function isDisabledOptGroup(el: Element | null): el is HTMLOptGroupElement {
  return Boolean(el && el.tagName === 'OPTGROUP' && 'disabled' in el && el.disabled === true);
}

export function setFieldValue(el: Element, text: unknown): { success: boolean; error?: string } {
  const tag = (el.tagName || '').toUpperCase();
  const str = text == null ? '' : String(text);

  if (tag === 'SELECT') {
    const selectEl = el as HTMLSelectElement;
    const options = Array.from(selectEl.options || []).filter((o) => !o.disabled && !isDisabledOptGroup(o.parentElement));
    const match =
      options.find((o) => o.value === str) ||
      options.find((o) => (o.textContent || '').trim() === str.trim()) ||
      options.find((o) => (o.textContent || '').trim().toLowerCase() === str.trim().toLowerCase());
    if (!match) {
      const available = options
        .map((o) => (o.textContent || o.value || '').trim())
        .filter(Boolean)
        .slice(0, 12);
      return {
        success: false,
        error: `No option matching "${str}" in this dropdown. Available: ${available.join(' | ') || '(none)'}`
      };
    }
    selectEl.value = match.value;
    selectEl.dispatchEvent(new Event('input', { bubbles: true }));
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    return { success: true };
  }

  const isTextField = tag === 'INPUT' || tag === 'TEXTAREA';
  if (isTextField) {
    const proto =
      tag === 'TEXTAREA'
        ? typeof HTMLTextAreaElement !== 'undefined'
          ? HTMLTextAreaElement.prototype
          : Object.getPrototypeOf(el)
        : typeof HTMLInputElement !== 'undefined'
          ? HTMLInputElement.prototype
          : Object.getPrototypeOf(el);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) {
      setter.set.call(el, str);
    } else {
      (el as HTMLInputElement | HTMLTextAreaElement).value = str;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const inputType = tag === 'INPUT' ? String(el.getAttribute('type') || '').toLowerCase() : '';
    if (PICKER_INPUT_TYPES.has(inputType) && str !== '') {
      const actual = 'value' in el && typeof el.value === 'string' ? el.value : '';
      if (!actual || (inputType === 'color' && actual.toLowerCase() !== str.toLowerCase())) {
        return {
          success: false,
          error: `Could not set ${inputType} input to "${str}". Use the native format (e.g. YYYY-MM-DD for date, HH:MM for time, #rrggbb for color).`
        };
      }
    }
    return { success: true };
  }

  const anyEl = el as HTMLElement;
  if (anyEl.isContentEditable || (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'textbox')) {
    anyEl.textContent = str;
    anyEl.dispatchEvent(new SafeInputEvent('input', { bubbles: true, data: str, inputType: 'insertText' } as any));
    anyEl.dispatchEvent(new Event('change', { bubbles: true }));
    return { success: true };
  }

  return {
    success: false,
    error: `Element <${tag.toLowerCase()}> is not a text field, dropdown or editable region, so it cannot be typed into.`
  };
}

function maskedRefusalFor(el: Element): string | null {
  const tag = String(el.tagName || '').toLowerCase();
  const attrType = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null;
  const propType = 'type' in el && typeof el.type === 'string' ? el.type : '';
  const type = String(attrType || propType || '').toLowerCase();
  const kind = computeFieldKind(el, tag, type);
  return kind && MASKED_FIELD_KINDS.has(kind)
    ? 'Refused by security policy: Tark never clicks or types into password, card or one-time-code fields.'
    : null;
}

export function doClick(
  elementId: number | string,
  context: ActionExecutionContext,
  win: (Window & typeof globalThis) | undefined = context.win || (typeof window !== 'undefined' ? window : undefined)
): { success: boolean; label?: string; message?: string; error?: string } {
  const el = context.resolveElement(elementId);
  if (!el) {
    return { success: false, error: `Element [${elementId}] no longer resolvable in DOM.` };
  }
  const masked = maskedRefusalFor(el);
  if (masked) {
    return { success: false, error: masked };
  }

  const anyEl = el as HTMLElement;
  if (typeof anyEl.scrollIntoView === 'function') {
    try {
      anyEl.scrollIntoView({ behavior: 'instant', block: 'center' } as any);
    } catch (_) {
      anyEl.scrollIntoView();
    }
  }
  context.highlightElement(anyEl);

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const width = rect.width || (rect.right - rect.left) || 0;
  const height = rect.height || (rect.bottom - rect.top) || 0;
  const x = Math.round(rect.left + width / 2);
  const y = Math.round(rect.top + height / 2);
  context.showClickEffect(x, y);

  if (typeof anyEl.focus === 'function') {
    try { anyEl.focus(); } catch (_) {}
  }

  const eventCoords = {
    bubbles: true,
    cancelable: true,
    view: win as any,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: 0,
    buttons: 1,
    isPrimary: true
  };

  const PointerEventCtor = (win && (win as any).PointerEvent) || (typeof PointerEvent !== 'undefined' ? PointerEvent : undefined);
  const MouseEventCtor = (win && (win as any).MouseEvent) || (typeof MouseEvent !== 'undefined' ? MouseEvent : undefined);

  if (PointerEventCtor) {
    try {
      el.dispatchEvent(new PointerEventCtor('pointerenter', { ...eventCoords, buttons: 0 }));
      el.dispatchEvent(new PointerEventCtor('pointerover', { ...eventCoords, buttons: 0 }));
      el.dispatchEvent(new PointerEventCtor('pointerdown', eventCoords));
      el.dispatchEvent(new PointerEventCtor('pointerup', { ...eventCoords, buttons: 0 }));
    } catch (_) {}
  }

  ['mouseenter', 'mouseover', 'mousedown', 'mouseup'].forEach((eventType) => {
    if (MouseEventCtor) {
      const event = new MouseEventCtor(eventType, {
        view: win as any,
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y
      });
      el.dispatchEvent(event);
    }
  });

  if (typeof anyEl.click === 'function') {
    anyEl.click();
  } else if (MouseEventCtor) {
    el.dispatchEvent(new MouseEventCtor('click', { view: win as any, bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }

  const clickLabel = context.describeElement(el);
  return {
    success: true,
    label: clickLabel,
    message: `Clicked element [${elementId}]${clickLabel ? ` ("${clickLabel}")` : ''}`
  };
}

export function doType(
  elementId: number | string,
  text: unknown,
  submit: unknown = false,
  context: ActionExecutionContext,
  mode: 'replace' | 'append' | 'insert' = 'replace'
): { success: boolean; label?: string; submitted?: boolean; message?: string; error?: string } {
  const el = context.resolveElement(elementId);
  if (!el) {
    return { success: false, error: `Element [${elementId}] no longer resolvable in DOM.` };
  }
  const masked = maskedRefusalFor(el);
  if (masked) {
    return { success: false, error: masked };
  }

  const anyEl = el as HTMLElement;
  if (typeof anyEl.scrollIntoView === 'function') {
    try {
      anyEl.scrollIntoView({ behavior: 'instant', block: 'center' } as any);
    } catch (_) {
      anyEl.scrollIntoView();
    }
  }
  context.highlightElement(anyEl);

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const width = rect.width || (rect.right - rect.left) || 0;
  const height = rect.height || (rect.bottom - rect.top) || 0;
  const x = Math.round(rect.left + width / 2);
  const y = Math.round(rect.top + height / 2);
  context.animateCursor(x, y);

  if (typeof anyEl.focus === 'function') {
    anyEl.focus();
  }

  const effectiveMode = mode === 'append' ? 'append' : mode === 'insert' ? 'insert' : 'replace';
  const rawStr = text == null ? '' : String(text);
  const tag = (el.tagName || '').toUpperCase();
  let valueToSet = text;
  if (effectiveMode !== 'replace' && (tag === 'INPUT' || tag === 'TEXTAREA')) {
    const inputType = tag === 'INPUT' ? String(el.getAttribute('type') || '').toLowerCase() : '';
    if (!PICKER_INPUT_TYPES.has(inputType) && 'value' in el && typeof el.value === 'string') {
      const existing = el.value;
      if (effectiveMode === 'append') {
        valueToSet = existing + rawStr;
      } else {
        let start: number | null = null;
        let end: number | null = null;
        try {
          if ('selectionStart' in el && typeof el.selectionStart === 'number') start = el.selectionStart;
          if ('selectionEnd' in el && typeof el.selectionEnd === 'number') end = el.selectionEnd;
        } catch (_) {
          start = null;
        }
        valueToSet = start !== null ? existing.slice(0, start) + rawStr + existing.slice(end ?? start) : existing + rawStr;
      }
    }
  } else if (effectiveMode !== 'replace' && 'isContentEditable' in el && el.isContentEditable) {
    valueToSet = `${el.textContent || ''}${rawStr}`;
  }

  const applied = context.setFieldValue(el, valueToSet);
  if (!applied.success) {
    return { success: false, error: applied.error };
  }

  if (submit) {
    const form = typeof el.closest === 'function' ? (el.closest('form') as HTMLFormElement | null) : null;
    if (form) {
      if (typeof form.requestSubmit === 'function') {
        form.requestSubmit();
      } else if (typeof form.submit === 'function') {
        form.submit();
      }
    } else {
      const KeyboardEventCtor = (context.win && (context.win as any).KeyboardEvent) || SafeKeyboardEvent;
      const enter = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEventCtor('keydown', enter as any));
      el.dispatchEvent(new KeyboardEventCtor('keypress', enter as any));
      el.dispatchEvent(new KeyboardEventCtor('keyup', enter as any));
    }
  }

  const typeLabel = context.describeElement(el);
  const len = String(text).length;
  return {
    success: true,
    label: typeLabel,
    submitted: !!submit,
    message: `Typed ${len} ${len === 1 ? 'character' : 'characters'} into element [${elementId}]${typeLabel ? ` ("${typeLabel}")` : ''}`
  };
}


export const EDITOR_HIDES_LINES_NOTE = '(editor may hide off-screen lines)';

export const EDITOR_HIDES_LINES_NOTE_LINE = `Note: a code editor here draws only the lines near the view ${EDITOR_HIDES_LINES_NOTE}. Scroll it into view to read the rest.`;

export function readableText(el: Element): { text: string; hidesLines: boolean } {
  const editors: Element[] = [];
  const own = typeof el.closest === 'function' ? el.closest('.cm-content') : null;
  if (own) editors.push(own);
  else if (typeof el.querySelectorAll === 'function') editors.push(...Array.from(el.querySelectorAll('.cm-content')));
  const hidesLines = editors.some((cm) => typeof cm.querySelector === 'function' && !!cm.querySelector('.cm-gap'));
  const source = own || el;
  return { text: visibleText(source), hidesLines };
}

export async function execute(
  actionPayload: any,
  context: ActionExecutionContext,
  doc: Document = context.doc || (typeof document !== 'undefined' ? document : (null as unknown as Document)),
  win: (Window & typeof globalThis) | undefined = context.win || (typeof window !== 'undefined' ? window : undefined)
): Promise<any> {
  const { action, element_id, text, submit, direction, amount, seconds, url } = actionPayload;

  switch (action) {
    case 'click':
      return context.doClick(element_id);
    case 'type':
      return context.doType(element_id, text, submit, actionPayload.mode);
    case 'scroll':
    case 'scroll_target':
    case 'scroll_measure':
    case 'scroll_fallback':
    case 'scroll_jump':
      return runScrollAction(actionPayload, doc, win, {
        resolveElement: (id) => context.resolveElement(id),
        framePathOf: context.framePathOf ? (frame) => context.framePathOf!(frame) : undefined
      });
    case 'navigate':
      if (win && win.location) win.location.href = url;
      return { success: true, message: `Navigating to ${url}` };
    case 'go_back':
      if (win && win.history) win.history.back();
      return { success: true, message: 'Going back' };
    case 'go_forward':
      if (win && win.history) win.history.forward();
      return { success: true, message: 'Going forward' };
    case 'read_page': {
      const rawPart = actionPayload.part;
      const partNumber = rawPart === undefined || rawPart === null || rawPart === '' ? 1 : Number(rawPart);
      if (!Number.isInteger(partNumber) || partNumber < 1) {
        return { success: false, error: `part must be a whole number from 1 up, got ${JSON.stringify(rawPart)}.` };
      }
      let source: { text: string; hidesLines: boolean };
      let what: string;
      let links: PageLink[] = [];
      const base = (win && win.location && win.location.href) || 'https://localhost/';
      const requestedId = actionPayload.element_id;
      if (requestedId !== undefined && requestedId !== null && String(requestedId).trim() !== '') {
        const el = context.resolveElement ? context.resolveElement(requestedId as number | string) : null;
        if (!el) {
          return { success: false, error: `Element [${String(requestedId)}] is not on this page's element list. Use an element_id from the last get_page_elements or find, or read_page without element_id.` };
        }
        source = readableText(el);
        what = `Text of element [${String(requestedId)}]`;
        links = collectLinks(el, base);
      } else {
        const compressor = win && (win as any).domCompressor ? (win as any).domCompressor : null;
        const text = compressor && typeof compressor.extractFullPageText === 'function'
          ? compressor.extractFullPageText()
          : doc && doc.body
            ? normalizePageText((doc.body as HTMLElement).innerText || doc.body.textContent || '')
            : '';
        const hidesLines = !!(doc && typeof doc.querySelector === 'function' && doc.querySelector('.cm-content .cm-gap'));
        source = { text: withFrameTexts(String(text), actionPayload.frames), hidesLines };
        what = 'Page text';
        links = [...collectLinks(readRootOf(doc), base), ...frameLinks(actionPayload.frames)];
      }
      const rawMax = Number(actionPayload.max_chars);
      const maxChars = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(24000, Math.max(500, Math.floor(rawMax))) : undefined;
      const part = pageTextPart(source.text, partNumber, 'read_page', maxChars);
      if (partNumber > part.count) {
        return { success: false, error: `${what} has only ${part.count} part${part.count === 1 ? '' : 's'}, so there is no part ${partNumber}. Read part 1 to ${part.count}.` };
      }
      const editorNote = source.hidesLines ? `${EDITOR_HIDES_LINES_NOTE_LINE}\n` : '';
      const linkLines = linksBlock(links, source.text, part);
      return {
        success: true,
        message: `${what} (${part.note}):\n${editorNote}"""\n${part.text}${linkLines ? `\n\n${linkLines}` : ''}\n"""`,
        result: { pageText: part.text, links: linkLines, note: part.note, part: part.number, parts: part.count, hidesLines: source.hidesLines },
      };
    }
    case 'find_element': {
      const query = typeof actionPayload.query === 'string' ? actionPayload.query.trim() : '';
      if (!query) {
        return { success: false, error: 'find needs a query: the plain words to look for, such as "next page".' };
      }
      const compressor = win && (win as any).domCompressor ? (win as any).domCompressor : null;
      if (!compressor || typeof compressor.findElements !== 'function') {
        return { success: false, error: 'find is not available on this page (no element snapshot engine running).' };
      }
      const found = compressor.findElements(query);
      const result = compressor.docId ? { ...found, docId: compressor.docId } : found;
      return { success: true, message: formatFindMessage(found), result };
    }
    case 'wait': {
      const waitSec = Math.min(30, Math.max(1, amount ?? seconds ?? 1));
      await new Promise((r) => setTimeout(r, waitSec * 1000));
      return { success: true, message: `Waited ${waitSec}s` };
    }
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}
