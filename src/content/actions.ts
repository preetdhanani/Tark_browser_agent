
import { formatFindMessage } from './domCompressor.ts';
import type { FindElementsResult } from './domCompressor.ts';
import { normalizePageText, pageTextPart, readRootOf, visibleText } from './pageText.ts';
import { runScrollAction } from './scrollActions.ts';
import type { ScrollActionResponse, ScrollActionResult } from './scrollActions.ts';
import { collectLinks, linksBlock } from './pageLinks.ts';
import type { PageLink } from './pageLinks.ts';
import {
  associatedLabelText,
  computeFieldKind,
  isOptionSelected,
  isSelectMultiple,
  MASKED_FIELD_KINDS,
  optionDisplayText,
  resolvePreferredAriaLabel,
  selectedOptionLabels,
  selectedOptionText,
} from './perception.ts';
import { REDACTED_MARKER } from './screenshotPrivacy.ts';
import { executeTableQuery } from './tableExtract.ts';
import type { TableActionResultData } from './tableExtract.ts';
import { isJsonObject } from '../shared/json.ts';
import type { JsonObject, JsonValue } from '../shared/json.ts';

export interface SetFieldValueResult {
  success: boolean;
  error?: string;
}

export interface ClickResult {
  success: boolean;
  label?: string;
  message?: string;
  error?: string;
}

export interface TypeResult {
  success: boolean;
  label?: string;
  submitted?: boolean;
  message?: string;
  error?: string;
}

export interface ReadPageResultData {
  pageText: string;
  links: string;
  note: string;
  part: number;
  parts: number;
  hidesLines: boolean;
}

export interface FindResultData extends FindElementsResult {
  docId?: string;
}

export interface ExecuteActionResult {
  success: boolean;
  label?: string;
  submitted?: boolean;
  message?: string;
  error?: string;
  result?: ReadPageResultData | ScrollActionResult | FindResultData | TableActionResultData;
}

export interface ActionPayload {
  action?: JsonValue;
  element_id?: JsonValue;
  text?: JsonValue;
  submit?: JsonValue;
  mode?: JsonValue;
  direction?: JsonValue;
  amount?: JsonValue;
  seconds?: JsonValue;
  url?: JsonValue;
  part?: JsonValue;
  max_chars?: JsonValue;
  frames?: JsonValue;
  query?: JsonValue;
  x?: JsonValue;
  y?: JsonValue;
  bottomQuietMs?: JsonValue;
  maxMs?: JsonValue;
  quietMs?: JsonValue;
  delta?: JsonValue;
  to?: JsonValue;
  source?: JsonValue;
  table?: JsonValue;
  columns?: JsonValue;
  filter?: JsonValue;
  group_by?: JsonValue;
  aggregate?: JsonValue;
  sort_by?: JsonValue;
  sort_dir?: JsonValue;
  limit?: JsonValue;
}

export interface ActionExecutionContext {
  doc?: Document | null;
  win?: Window & typeof globalThis;
  resolveElement: (elementId: number | string) => Element | null;
  highlightElement: (el: Element | null) => void;
  showClickEffect: (x: number, y: number) => void;
  animateCursor: (x: number, y: number) => void;
  describeElement: (el: Element | null) => string;
  setFieldValue: (el: Element, text: unknown) => SetFieldValueResult;
  doClick: (elementId: number | string) => ClickResult;
  doType: (elementId: number | string, text: unknown, submit?: unknown, mode?: 'replace' | 'append' | 'insert') => TypeResult;
  framePathOf?: (frame: HTMLIFrameElement) => string | null;
}

export interface FrameText {
  origin: string;
  text: string;
  links?: Array<PageLink>;
}

function isPageLinkObj(v: JsonValue | PageLink | undefined): v is PageLink {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) return false;
  return 'url' in v && typeof v.url === 'string'
    && 'label' in v && typeof v.label === 'string'
    && 'context' in v && typeof v.context === 'string';
}

function frameLinks(frames: JsonValue | Array<FrameText> | undefined): Array<PageLink> {
  if (!Array.isArray(frames)) return [];
  const out: Array<PageLink> = [];
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame) || !('links' in frame) || !Array.isArray(frame.links)) continue;
    for (const link of frame.links) {
      if (isPageLinkObj(link)) {
        out.push({ label: link.label, context: link.context, url: link.url });
      }
    }
  }
  return out;
}

export function withFrameTexts(text: string, frames: JsonValue | Array<FrameText> | undefined): string {
  if (!Array.isArray(frames)) return text;
  const list: Array<FrameText> = [];
  for (const item of frames) {
    if (isJsonObject(item) && typeof item.text === 'string' && item.text.trim() !== '' && typeof item.origin === 'string') {
      list.push({ origin: item.origin, text: item.text });
    }
  }
  if (!list.length) return text;
  return [text, ...list.map((f) => `--- Embedded frame from ${f.origin} ---\n${f.text.trim()}`)].filter((part) => part.trim() !== '').join('\n\n');
}

function isFocusableElement(el: Element): el is Element & { focus: () => void } {
  return 'focus' in el && typeof el.focus === 'function';
}

function tryFocus(el: Element): boolean {
  if (!isFocusableElement(el)) return false;
  try {
    el.focus();
    return true;
  } catch {
    return false;
  }
}

function dispatchPointerEvents(el: Element, PointerEventCtor: typeof PointerEvent, eventCoords: PointerEventInit): boolean {
  try {
    el.dispatchEvent(new PointerEventCtor('pointerenter', { ...eventCoords, buttons: 0 }));
    el.dispatchEvent(new PointerEventCtor('pointerover', { ...eventCoords, buttons: 0 }));
    el.dispatchEvent(new PointerEventCtor('pointerdown', eventCoords));
    el.dispatchEvent(new PointerEventCtor('pointerup', { ...eventCoords, buttons: 0 }));
    return true;
  } catch {
    return false;
  }
}

function isClickableElement(el: Element): el is Element & { click: () => void } {
  return 'click' in el && typeof el.click === 'function';
}

function isSelectElement(el: Element): el is HTMLSelectElement {
  return (el.tagName || '').toUpperCase() === 'SELECT' && 'options' in el;
}

function isTextFieldElement(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  const tag = (el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

export function describeElement(el: Element | null): string {
  if (!el) return '';
  const pick = (v: string | null | undefined) => (typeof v === 'string' ? v.trim().replaceAll(/\s+/g, ' ') : '');
  const tag = (el.tagName || '').toLowerCase();
  const inputType = tag === 'input' && 'type' in el && typeof el.type === 'string' ? el.type : '';
  const kind = computeFieldKind(el, tag, inputType);
  const masked = !!kind && MASKED_FIELD_KINDS.has(kind);
  const rawValue = 'value' in el && typeof el.value === 'string' ? el.value : '';
  const innerText = 'innerText' in el && typeof el.innerText === 'string' ? el.innerText : '';
  const nonEmptyHolder = masked && tag !== 'input' && tag !== 'textarea'
    ? pick(innerText || el.textContent).length > 0
    : false;
  const valueSlot = masked ? (rawValue || nonEmptyHolder ? REDACTED_MARKER : '') : pick(rawValue);
  const preferredAria = pick(resolvePreferredAriaLabel(el));
  const textSlot = masked ? '' : (tag === 'select' ? selectedOptionText(el) : pick(innerText || el.textContent));
  const candidates = [
    preferredAria,
    preferredAria ? '' : associatedLabelText(el),
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('alt') : null),
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('title') : null),
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('placeholder') : null),
    textSlot,
    pick(typeof el.getAttribute === 'function' ? el.getAttribute('name') : null),
    valueSlot
  ];
  const label = candidates.find((c) => c && c.length > 0) || '';
  return label.length > 48 ? label.slice(0, 47) + '\u2026' : label;
}

const PICKER_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color']);

function isDisabledOptGroup(el: Element | null): el is HTMLOptGroupElement {
  if (!el || (el.tagName || '').toUpperCase() !== 'OPTGROUP') return false;
  if ('disabled' in el && typeof el.disabled === 'boolean') return el.disabled;
  return typeof el.getAttribute === 'function' && el.getAttribute('disabled') !== null;
}

function isDisabledOption(opt: Element): boolean {
  if ('disabled' in opt && typeof opt.disabled === 'boolean') return opt.disabled;
  return typeof opt.getAttribute === 'function' && opt.getAttribute('disabled') !== null;
}

function applySelectOption(el: HTMLSelectElement, str: string, append: boolean): SetFieldValueResult {
  const multiple = isSelectMultiple(el);
  if (append && !multiple) {
    return {
      success: false,
      error: 'Cannot use mode="append" on a single-select dropdown; use mode="replace" to choose one option.'
    };
  }
  const allOptions = Array.from(el.options || []);
  const options = allOptions.filter((o) => !isDisabledOption(o) && !isDisabledOptGroup(o.parentElement));
  const needle = str.trim().replaceAll(/\s+/g, ' ');
  const needleLower = needle.toLowerCase();
  const match =
    options.find((o) => o.value === str) ||
    (needle
      ? options.find((o) => optionDisplayText(o) === needle) ||
        options.find((o) => optionDisplayText(o).toLowerCase() === needleLower) ||
        options.find((o) => (o.textContent || '').trim().replaceAll(/\s+/g, ' ').toLowerCase() === needleLower)
      : undefined);
  if (!match) {
    const available: Array<string> = [];
    for (const o of options) {
      const label = optionDisplayText(o);
      if (label) {
        available.push(label);
        if (available.length >= 12) break;
      }
    }
    return {
      success: false,
      error: `No option matching "${str}" in this dropdown. Available: ${available.join(' | ') || '(none)'}`
    };
  }
  if (append) {
    if (isOptionSelected(match)) return { success: true };
    match.selected = true;
  } else if (multiple) {
    for (const o of allOptions) {
      o.selected = o === match;
    }
  } else {
    el.value = match.value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { success: true };
}

export function setFieldValue(el: Element, text: unknown): SetFieldValueResult {
  const tag = (el.tagName || '').toUpperCase();
  const str = text === null || text === undefined ? '' : String(text);

  if (isSelectElement(el)) {
    return applySelectOption(el, str, false);
  }

  if (isTextFieldElement(el)) {
    const proto: object =
      tag === 'TEXTAREA'
        ? typeof HTMLTextAreaElement !== 'undefined'
          ? HTMLTextAreaElement.prototype
          : (Reflect.getPrototypeOf(el) ?? el)
        : typeof HTMLInputElement !== 'undefined'
          ? HTMLInputElement.prototype
          : (Reflect.getPrototypeOf(el) ?? el);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) {
      setter.set.call(el, str);
    } else {
      el.value = str;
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

  const isEditable = ('isContentEditable' in el && el.isContentEditable === true)
    || (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'textbox');
  if (isEditable) {
    el.textContent = str;
    const inputEvent = typeof InputEvent !== 'undefined'
      ? new InputEvent('input', { bubbles: true, data: str, inputType: 'insertText' })
      : new Event('input', { bubbles: true });
    el.dispatchEvent(inputEvent);
    el.dispatchEvent(new Event('change', { bubbles: true }));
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
): ClickResult {
  const el = context.resolveElement(elementId);
  if (!el) {
    return { success: false, error: `Element [${elementId}] no longer resolvable in DOM.` };
  }
  const masked = maskedRefusalFor(el);
  if (masked) {
    return { success: false, error: masked };
  }

  if (typeof el.scrollIntoView === 'function') {
    try {
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
    } catch {
      el.scrollIntoView();
    }
  }
  context.highlightElement(el);

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const width = rect.width || (rect.right - rect.left) || 0;
  const height = rect.height || (rect.bottom - rect.top) || 0;
  const x = Math.round(rect.left + width / 2);
  const y = Math.round(rect.top + height / 2);
  context.showClickEffect(x, y);

  tryFocus(el);

  const eventCoords = {
    bubbles: true,
    cancelable: true,
    view: win,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: 0,
    buttons: 1,
    isPrimary: true
  };

  const PointerEventCtor = (win && win.PointerEvent) || (typeof PointerEvent !== 'undefined' ? PointerEvent : undefined);
  const MouseEventCtor = (win && win.MouseEvent) || (typeof MouseEvent !== 'undefined' ? MouseEvent : undefined);

  if (PointerEventCtor) {
    dispatchPointerEvents(el, PointerEventCtor, eventCoords);
  }

  ['mouseenter', 'mouseover', 'mousedown', 'mouseup'].forEach((eventType) => {
    if (MouseEventCtor) {
      const event = new MouseEventCtor(eventType, {
        view: win,
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y
      });
      el.dispatchEvent(event);
    }
  });

  if (isClickableElement(el)) {
    el.click();
  } else if (MouseEventCtor) {
    el.dispatchEvent(new MouseEventCtor('click', { view: win, bubbles: true, cancelable: true, clientX: x, clientY: y }));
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
): TypeResult {
  const doc = context.doc || (typeof document !== 'undefined' ? document : null);
  const focused = elementId === '' ? doc?.activeElement ?? null : null;
  const focusedSelect = focused && (focused.tagName || '').toUpperCase() === 'SELECT' ? focused : null;
  const el = elementId === '' ? focusedSelect : context.resolveElement(elementId);
  if (!el) {
    return {
      success: false,
      error: elementId === ''
        ? 'No focused dropdown in DOM to type into.'
        : `Element [${elementId}] no longer resolvable in DOM.`
    };
  }
  const masked = maskedRefusalFor(el);
  if (masked) {
    return { success: false, error: masked };
  }

  if (typeof el.scrollIntoView === 'function') {
    try {
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
    } catch {
      el.scrollIntoView();
    }
  }
  context.highlightElement(el);

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const width = rect.width || (rect.right - rect.left) || 0;
  const height = rect.height || (rect.bottom - rect.top) || 0;
  const x = Math.round(rect.left + width / 2);
  const y = Math.round(rect.top + height / 2);
  context.animateCursor(x, y);

  if (isFocusableElement(el)) {
    el.focus();
  }

  const effectiveMode = mode === 'append' ? 'append' : mode === 'insert' ? 'insert' : 'replace';
  const rawStr = text === null || text === undefined ? '' : String(text);
  const tag = (el.tagName || '').toUpperCase();
  if (isSelectElement(el) && effectiveMode !== 'replace') {
    if (effectiveMode === 'insert') {
      return {
        success: false,
        error: isSelectMultiple(el)
          ? 'Cannot use mode="insert" on a <select> dropdown; use mode="replace" or mode="append".'
          : 'Cannot use mode="insert" on a single-select dropdown; use mode="replace".'
      };
    }
    const applied = applySelectOption(el, rawStr, true);
    if (!applied.success) {
      return { success: false, error: applied.error };
    }
  } else {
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
          } catch {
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
  }

  if (submit) {
    const form = typeof el.closest === 'function' ? el.closest('form') : null;
    if (form) {
      if (typeof form.requestSubmit === 'function') {
        form.requestSubmit();
      } else if (typeof form.submit === 'function') {
        form.submit();
      }
    } else {
      const KeyboardEventCtor = (context.win && context.win.KeyboardEvent) || (typeof KeyboardEvent !== 'undefined' ? KeyboardEvent : undefined);
      const enter: KeyboardEventInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      const makeEvent = (type: string) =>
        KeyboardEventCtor ? new KeyboardEventCtor(type, enter) : new Event(type, { bubbles: true, cancelable: true });
      el.dispatchEvent(makeEvent('keydown'));
      el.dispatchEvent(makeEvent('keypress'));
      el.dispatchEvent(makeEvent('keyup'));
    }
  }

  const typeLabel = context.describeElement(el);
  const len = String(text).length;
  const targetDesc = elementId === '' ? 'the focused dropdown' : `element [${elementId}]`;
  return {
    success: true,
    label: typeLabel,
    submitted: !!submit,
    message: `Typed ${len} ${len === 1 ? 'character' : 'characters'} into ${targetDesc}${typeLabel ? ` ("${typeLabel}")` : ''}`
  };
}


export const EDITOR_HIDES_LINES_NOTE = '(editor may hide off-screen lines)';

export const EDITOR_HIDES_LINES_NOTE_LINE = `Note: a code editor here draws only the lines near the view ${EDITOR_HIDES_LINES_NOTE}. Scroll it into view to read the rest.`;

export interface ReadableTextResult {
  text: string;
  hidesLines: boolean;
}

const MAX_SELECT_READ_OPTIONS = 100;
const MAX_SELECT_READ_SELECTED = 50;

function selectOptionsOf(el: Element): Array<Element> {
  if (isSelectElement(el) && el.options) return Array.from(el.options);
  return typeof el.querySelectorAll === 'function' ? Array.from(el.querySelectorAll('option')) : [];
}

function formatSelectReadableText(el: Element): string {
  const kind = computeFieldKind(el, 'select', '');
  if (kind && MASKED_FIELD_KINDS.has(kind)) {
    const hasSelected = selectOptionsOf(el).some(isOptionSelected);
    const hasValue = 'value' in el && typeof el.value === 'string' && el.value.trim().length > 0;
    return hasSelected || hasValue ? '[field redacted: populated]' : '[field redacted: empty]';
  }
  const multiple = isSelectMultiple(el);
  const selected = selectedOptionLabels(el);
  const selectedSummary = selected.length === 0
    ? 'none'
    : (selected.length > MAX_SELECT_READ_SELECTED
      ? `${selected.slice(0, MAX_SELECT_READ_SELECTED).join(', ')} (+${selected.length - MAX_SELECT_READ_SELECTED} more)`
      : selected.join(', '));
  const mode = multiple ? 'select multiple' : 'select';
  const indexSelected = !multiple && isSelectElement(el) && 'selectedIndex' in el && typeof el.selectedIndex === 'number'
    ? el.selectedIndex
    : null;

  const lines: Array<string> = [];
  let totalOptions = 0;
  let shownOptions = 0;
  const pushOption = (opt: Element, indent: string, groupDisabled: boolean) => {
    const idx = totalOptions++;
    if (shownOptions >= MAX_SELECT_READ_OPTIONS) return;
    shownOptions++;
    const label = optionDisplayText(opt) || '(empty)';
    const flags: Array<string> = [];
    const selectedOpt = indexSelected !== null ? idx === indexSelected : isOptionSelected(opt);
    if (selectedOpt) flags.push('selected');
    if (isDisabledOption(opt) || groupDisabled) flags.push('disabled');
    lines.push(`${indent}- ${label}${flags.length ? ` [${flags.join(', ')}]` : ''}`);
  };

  const childrenOf = (node: Element): Array<Element> => {
    const list = node.children && node.children.length > 0
      ? Array.from(node.children)
      : Array.from(node.childNodes || []).filter((n): n is Element => n.nodeType === 1);
    return list;
  };
  const directChildren = childrenOf(el);
  let sawStructured = false;
  for (const child of directChildren) {
    const cTag = (child.tagName || '').toUpperCase();
    if (cTag === 'OPTION') {
      sawStructured = true;
      pushOption(child, '', false);
    } else if (cTag === 'OPTGROUP') {
      sawStructured = true;
      const groupDisabled = isDisabledOptGroup(child);
      const groupLabelAttr = typeof child.getAttribute === 'function' ? (child.getAttribute('label') || '') : '';
      const groupLabelProp = 'label' in child && typeof child.label === 'string' ? child.label : '';
      const groupLabel = (groupLabelAttr || groupLabelProp).trim().replaceAll(/\s+/g, ' ') || '(group)';
      const groupOptions = childrenOf(child).filter((n) => (n.tagName || '').toUpperCase() === 'OPTION');
      if (shownOptions < MAX_SELECT_READ_OPTIONS && groupOptions.length > 0) {
        lines.push(`Group: ${groupLabel}${groupDisabled ? ' [disabled]' : ''}`);
      }
      for (const opt of groupOptions) pushOption(opt, '  ', groupDisabled);
    }
  }
  if (!sawStructured) {
    for (const opt of selectOptionsOf(el)) pushOption(opt, '', false);
  }
  if (totalOptions === 0) return `${mode}: selected=${selectedSummary}\nOptions (0): (none)`;
  const out = [`${mode}: selected=${selectedSummary}`, `Options (${totalOptions}):`, ...lines];
  if (totalOptions > shownOptions) out.push(`... (${totalOptions - shownOptions} more options)`);
  return out.join('\n');
}

export function readableText(el: Element): ReadableTextResult {
  if ((el.tagName || '').toUpperCase() === 'SELECT') {
    return { text: formatSelectReadableText(el), hidesLines: false };
  }
  const editors: Array<Element> = [];
  const own = typeof el.closest === 'function' ? el.closest('.cm-content') : null;
  if (own) editors.push(own);
  else if (typeof el.querySelectorAll === 'function') editors.push(...Array.from(el.querySelectorAll('.cm-content')));
  const hidesLines = editors.some((cm) => typeof cm.querySelector === 'function' && !!cm.querySelector('.cm-gap'));
  const source = own || el;
  return { text: visibleText(source), hidesLines };
}

export async function execute(
  actionPayload: ActionPayload | JsonObject,
  context: ActionExecutionContext,
  doc: Document | null = context.doc || (typeof document !== 'undefined' ? document : null),
  win: (Window & typeof globalThis) | undefined = context.win || (typeof window !== 'undefined' ? window : undefined)
): Promise<ExecuteActionResult | ScrollActionResponse | null> {
  const action = typeof actionPayload.action === 'string' ? actionPayload.action : '';
  const elementId = typeof actionPayload.element_id === 'number' || typeof actionPayload.element_id === 'string'
    ? actionPayload.element_id
    : '';
  const mode = actionPayload.mode === 'append' || actionPayload.mode === 'insert' || actionPayload.mode === 'replace'
    ? actionPayload.mode
    : 'replace';

  switch (action) {
    case 'click':
      return context.doClick(elementId);
    case 'type':
      return context.doType(elementId, actionPayload.text, actionPayload.submit, mode);
    case 'scroll':
    case 'scroll_target':
    case 'scroll_measure':
    case 'scroll_fallback':
    case 'scroll_jump': {
      const framePathFn = context.framePathOf;
      return runScrollAction(actionPayload, doc, win, {
        resolveElement: (id) => context.resolveElement(id),
        framePathOf: framePathFn ? (frame) => framePathFn(frame) : undefined
      });
    }
    case 'navigate': {
      const targetUrl = typeof actionPayload.url === 'string' ? actionPayload.url : '';
      if (win && win.location && targetUrl) win.location.href = targetUrl;
      return { success: true, message: `Navigating to ${String(actionPayload.url)}` };
    }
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
      let source: ReadableTextResult;
      let what: string;
      let links: Array<PageLink>;
      const base = (win && win.location && win.location.href) || 'https://localhost/';
      const requestedId = actionPayload.element_id;
      if (
        (typeof requestedId === 'number' || typeof requestedId === 'string')
        && String(requestedId).trim() !== ''
      ) {
        const el = context.resolveElement ? context.resolveElement(requestedId) : null;
        if (!el) {
          return { success: false, error: `Element [${String(requestedId)}] is not on this page's element list. Use an element_id from the last get_page_elements or find, or read_page without element_id.` };
        }
        source = readableText(el);
        what = `Text of element [${String(requestedId)}]`;
        links = collectLinks(el, base);
      } else {
        const compressor = win && win.domCompressor ? win.domCompressor : null;
        const bodyText = doc && doc.body
          ? normalizePageText(doc.body.innerText || doc.body.textContent || '')
          : '';
        const text = compressor && typeof compressor.extractFullPageText === 'function'
          ? compressor.extractFullPageText()
          : bodyText;
        const hidesLines = !!(doc && typeof doc.querySelector === 'function' && doc.querySelector('.cm-content .cm-gap'));
        source = { text: withFrameTexts(String(text), actionPayload.frames), hidesLines };
        what = 'Page text';
        links = [...collectLinks(readRootOf(doc), base), ...frameLinks(actionPayload.frames)];
      }
      const rawMax = Number(actionPayload.max_chars);
      const maxChars = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(24_000, Math.max(500, Math.floor(rawMax))) : undefined;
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
    case 'query_table':
      return executeTableQuery(actionPayload, doc, win);
    case 'find_element': {
      const query = typeof actionPayload.query === 'string' ? actionPayload.query.trim() : '';
      if (!query) {
        return { success: false, error: 'find needs a query: the plain words to look for, such as "next page".' };
      }
      const compressor = win && win.domCompressor ? win.domCompressor : null;
      if (!compressor || typeof compressor.findElements !== 'function') {
        return { success: false, error: 'find is not available on this page (no element snapshot engine running).' };
      }
      const found = compressor.findElements(query);
      const result: FindResultData = compressor.docId ? { ...found, docId: compressor.docId } : found;
      return { success: true, message: formatFindMessage(found), result };
    }
    case 'wait': {
      const amount = typeof actionPayload.amount === 'number' ? actionPayload.amount : undefined;
      const seconds = typeof actionPayload.seconds === 'number' ? actionPayload.seconds : undefined;
      const waitSec = Math.min(30, Math.max(1, amount ?? seconds ?? 1));
      await new Promise<void>((r) => {
        setTimeout(r, waitSec * 1000);
      });
      return { success: true, message: `Waited ${waitSec}s` };
    }
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}
