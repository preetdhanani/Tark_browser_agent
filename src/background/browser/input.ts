
import type { CDPManager } from './cdp.ts';
import { cdp as defaultCdp } from './cdp.ts';
import { describeRestrictedUrl } from './tabs.ts';
import type { ResolvePointResponse } from '../../content/types.ts';
import { isJsonObject, readJsonBoolean, readJsonNumber, readJsonString } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { MASKED_CLICK_REFUSAL, MASKED_TYPE_REFUSAL, BOT_CHECK_PATTERN, HIGH_RISK_ACTION_PATTERN } from '../../shared/safetyPatterns.ts';
import { MASKED_FIELD_KINDS } from '../../shared/maskedFields.ts';
import { pasteDidLand } from './fieldText.ts';
import { TOP_FRAME, FRAME_ANSWER_MS, chromeFramePort, frameIdAtPath } from './frames.ts';
import type { FramePort } from './frames.ts';
import type { EffectDetail, KeyModifier } from '../types.ts';

export class SecurityRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityRefusal';
  }
}

export function pressKeySubmitRefusal(keyLabel: string): string {
  return `Refused by security policy: pressing ${keyLabel} here would submit a form that holds masked fields, sends the form to another site, or has a submit button whose action needs your confirmation (a payment, an order or an account change). Click the submit button instead: that click is checked and asks the user before anything is submitted.`;
}

export function typeSubmitRefusal(): string {
  return 'Refused by security policy: pressing Enter after this type would submit a form that holds masked fields, sends the form to another site, or has a submit button whose action needs your confirmation (a payment, an order or an account change). Type the text without submitting, then click the submit button instead: that click is checked and asks the user before anything is submitted.';
}

export function frameSubmitRefusal(): string {
  return 'Refused by security policy: the focus is inside an embedded frame, and a form inside it cannot be checked from here (it may hold masked fields or send the data to another site). Enter is not pressed: ask the user to finish this part of the page, and go on outside the frame.';
}

export function frameClickRefusal(): string {
  return 'Refused by security policy: the target point sits inside an embedded frame that could not be inspected, so the click was not sent.';
}

const SPACE_ACTIVATION_ROLES = new Set(['button', 'checkbox', 'radio', 'switch']);
const SPACE_ACTIVATION_INPUT_TYPES = new Set(['submit', 'button', 'reset', 'image', 'checkbox', 'radio']);

export function isSpaceActivationControl(
  focus: { isSubmitControl?: boolean; tag?: string; inputType?: string; type?: string; role?: string } | null | undefined
): boolean {
  if (!focus) return false;
  if (focus.isSubmitControl === true) return true;
  const tag = String(focus.tag || '').toLowerCase();
  if (tag === 'button' || tag === 'summary') return true;
  const role = String(focus.role || '').toLowerCase();
  if (SPACE_ACTIVATION_ROLES.has(role)) return true;
  const inputType = String(focus.inputType ?? focus.type ?? '').toLowerCase();
  return tag === 'input' && SPACE_ACTIVATION_INPUT_TYPES.has(inputType);
}

function isFrameFocus(focus: { tag?: string } | null | undefined): boolean {
  const tag = String(focus?.tag || '').toLowerCase();
  return tag === 'iframe' || tag === 'frame';
}

const NON_SUBMITTING_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden']);

function enterSubmitsImplicitly(
  focus: { isSubmitControl?: boolean; tag?: string; inputType?: string } | null | undefined
): boolean {
  if (!focus) return false;
  if (focus.isSubmitControl === true) return true;
  if (focus.tag === 'input') {
    return !NON_SUBMITTING_INPUT_TYPES.has(String(focus.inputType || 'text').toLowerCase());
  }
  return false;
}

function focusFormIsRisky(
  focus: { formHasMaskedField?: boolean; formTarget?: { formActionHost?: string }; formSubmitLabel?: string } | null | undefined,
  pageUrl: string | undefined
): boolean {
  if (!focus) return false;
  if (focus.formHasMaskedField === true) return true;
  if (formTargetsOtherHost(focus.formTarget, pageUrl)) return true;
  const submitLabel = String(focus.formSubmitLabel || '');
  return Boolean(submitLabel) && HIGH_RISK_ACTION_PATTERN.test(submitLabel);
}

function formTargetsOtherHost(formTarget: { formActionHost?: string } | undefined | null, pageUrl: string | undefined): boolean {
  const targetHost = String(formTarget?.formActionHost || '').toLowerCase();
  if (!targetHost) return false;
  let pageHost: string;
  try {
    pageHost = new URL(String(pageUrl || '')).host.toLowerCase();
  } catch {
    return true;
  }
  return targetHost !== pageHost;
}

function originOf(url: string | undefined | null): string {
  if (!url) return '';
  try { return new URL(url).origin; } catch { return ''; }
}

export interface DispatchOptions {
  docId?: string;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal };
  frames?: FramePort;
}

export const TAB_ANSWER_TIMEOUT_MS = 8000;

function answerDeadlineText(ms: number): string {
  const wait = ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`;
  return `The page did not answer within ${wait}, so the request was given up. The tab may be busy, hidden or gone: wait a moment, take the page in again (a fresh snapshot) if it stays silent, and then try the action once more.`;
}

export interface DispatchResult {
  success: boolean;
  message?: string;
  error?: string;
  label?: string | null;
  submitted?: boolean;
  result?: JsonValue;
  results?: JsonValue;
  via: 'cdp' | 'synthetic' | 'background';
  effect?: string;
  urlAfter?: string;
  stale?: boolean;
  obscuredBy?: string;
  syntheticReason?: string;
  effectDetail?: EffectDetail;
  fieldText?: string | null;
  securityRefusal?: boolean;
}

interface ScrollReading extends JsonObject {
  top: number;
  max: number;
  height: number;
  atTop: boolean;
  atBottom: boolean;
}

function pickReading(raw: JsonObject | undefined): ScrollReading {
  return {
    top: Number(raw?.top) || 0,
    max: Number(raw?.max) || 0,
    height: Number(raw?.height) || 0,
    atTop: raw?.atTop === true,
    atBottom: raw?.atBottom === true
  };
}

interface KeyDefinition {
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
  unmodifiedText?: string;
}

interface KeyDefinitionMap {
  [key: string]: KeyDefinition;
}

interface StringMap {
  [key: string]: string;
}

interface PunctuationMap {
  [key: string]: [string, number];
}

const SPECIAL_KEYS: KeyDefinitionMap = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  PageDown: { code: 'PageDown', windowsVirtualKeyCode: 34 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33 },
  Home: { code: 'Home', windowsVirtualKeyCode: 36 },
  End: { code: 'End', windowsVirtualKeyCode: 35 },
  Delete: { code: 'Delete', windowsVirtualKeyCode: 46 },
  Insert: { code: 'Insert', windowsVirtualKeyCode: 45 },
  Space: { code: 'Space', windowsVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' },
  F1: { code: 'F1', windowsVirtualKeyCode: 112 },
  F2: { code: 'F2', windowsVirtualKeyCode: 113 },
  F3: { code: 'F3', windowsVirtualKeyCode: 114 },
  F4: { code: 'F4', windowsVirtualKeyCode: 115 },
  F5: { code: 'F5', windowsVirtualKeyCode: 116 },
  F6: { code: 'F6', windowsVirtualKeyCode: 117 },
  F7: { code: 'F7', windowsVirtualKeyCode: 118 },
  F8: { code: 'F8', windowsVirtualKeyCode: 119 },
  F9: { code: 'F9', windowsVirtualKeyCode: 120 },
  F10: { code: 'F10', windowsVirtualKeyCode: 121 },
  F11: { code: 'F11', windowsVirtualKeyCode: 122 },
  F12: { code: 'F12', windowsVirtualKeyCode: 123 }
};

const PICKER_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color']);

export const SPECIAL_KEY_NAMES = Object.keys(SPECIAL_KEYS);

export const KEY_MODIFIER_BITS: Record<KeyModifier, number> = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

export const SELECT_ALL_KEY = 'select_all';

const KEY_ALIASES: StringMap = { return: 'Enter', esc: 'Escape', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };

const PUNCTUATION: PunctuationMap = {
  '-': ['Minus', 189], '_': ['Minus', 189], '=': ['Equal', 187], '+': ['Equal', 187],
  '[': ['BracketLeft', 219], '{': ['BracketLeft', 219], ']': ['BracketRight', 221], '}': ['BracketRight', 221],
  '\\': ['Backslash', 220], '|': ['Backslash', 220], ';': ['Semicolon', 186], ':': ['Semicolon', 186],
  "'": ['Quote', 222], '"': ['Quote', 222], ',': ['Comma', 188], '<': ['Comma', 188],
  '.': ['Period', 190], '>': ['Period', 190], '/': ['Slash', 191], '?': ['Slash', 191],
  '`': ['Backquote', 192], '~': ['Backquote', 192],
  '!': ['Digit1', 49], '@': ['Digit2', 50], '#': ['Digit3', 51], '$': ['Digit4', 52], '%': ['Digit5', 53],
  '^': ['Digit6', 54], '&': ['Digit7', 55], '*': ['Digit8', 56], '(': ['Digit9', 57], ')': ['Digit0', 48],
  ' ': ['Space', 32]
};

const SHORTCUT_COMMANDS: StringMap = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' };

export interface ResolvedKey {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
  modifiers: number;
  commands?: Array<string>;
  label: string;
}

export const PRESS_KEY_FORMS =
  `a key name (${SPECIAL_KEY_NAMES.join(', ')}), a single printable character such as "a" or "5", or "${SELECT_ALL_KEY}"`;

function isPrintableChar(key: string): boolean {
  const chars = Array.from(key);
  if (chars.length !== 1) return false;
  const cp = chars[0].codePointAt(0) ?? 0;
  return cp >= 0x20 && cp !== 0x7f;
}

function asModifierList<T>(value: T): value is T & ReadonlyArray<JsonValue | undefined> {
  return Array.isArray(value);
}

export function resolveKey(rawKey: unknown, rawModifiers: unknown = [], { mac = false }: { mac?: boolean } = {}): ResolvedKey | { error: string } {
  const key = typeof rawKey === 'string' ? rawKey : '';
  const held = new Set<KeyModifier>();
  if (rawModifiers !== undefined && rawModifiers !== null) {
    if (!asModifierList(rawModifiers)) {
      return { error: 'Error: press_key modifiers must be an array of "ctrl", "shift", "alt" or "meta".' };
    }
    for (const item of rawModifiers) {
      const mod = String(item);
      if (mod === 'alt' || mod === 'ctrl' || mod === 'meta' || mod === 'shift') {
        held.add(mod);
      } else {
        return { error: `Error: press_key does not know the modifier ${JSON.stringify(item)}. Use "ctrl", "shift", "alt" or "meta".` };
      }
    }
  }

  if (key === SELECT_ALL_KEY) {
    const primary: KeyModifier = mac ? 'meta' : 'ctrl';
    held.add(primary);
    return {
      key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
      modifiers: bitsOf(held), commands: ['selectAll'],
      label: `${labelOf(held, 'A')} (select all)`
    };
  }

  let name = SPECIAL_KEYS[key] ? key : '';
  if (!name && key.length > 1) {
    const lower = key.toLowerCase();
    name = SPECIAL_KEY_NAMES.find((n) => n.toLowerCase() === lower) || KEY_ALIASES[lower] || '';
  }
  let def: KeyDefinition;
  let eventKey: string;
  if (name) {
    def = SPECIAL_KEYS[name];
    eventKey = name === 'Space' ? ' ' : name;
  } else if (isPrintableChar(key)) {
    const shifted = held.has('shift') && /^[a-z]$/.test(key);
    eventKey = shifted ? key.toUpperCase() : key;
    if (/^[a-z]$/i.test(key)) def = { code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
    else if (/^[0-9]$/.test(key)) def = { code: `Digit${key}`, windowsVirtualKeyCode: 48 + Number(key) };
    else if (PUNCTUATION[key]) def = { code: PUNCTUATION[key][0], windowsVirtualKeyCode: PUNCTUATION[key][1] };
    else def = { code: '', windowsVirtualKeyCode: 0 };
    def = { ...def, text: eventKey, unmodifiedText: eventKey };
  } else {
    return { error: `Error: press_key does not know the key ${JSON.stringify(key)}. Use ${PRESS_KEY_FORMS}, with modifiers for a combination (key "a" with modifiers ["ctrl"]).` };
  }

  const shortcut = held.has('ctrl') || held.has('meta') || held.has('alt');
  const resolved: ResolvedKey = {
    key: eventKey,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    modifiers: bitsOf(held),
    label: labelOf(held, name || (eventKey.length === 1 && /[a-z]/i.test(eventKey) ? eventKey.toUpperCase() : eventKey))
  };
  if (!shortcut && def.text) resolved.text = def.text;
  if ((held.has('ctrl') || held.has('meta')) && !held.has('alt')) {
    const lower = eventKey.toLowerCase();
    const command = lower === 'z' && held.has('shift') ? 'redo' : SHORTCUT_COMMANDS[lower];
    if (command) resolved.commands = [command];
  }
  return resolved;
}

function bitsOf(held: Set<KeyModifier>): number {
  let bits = 0;
  for (const m of held) bits += KEY_MODIFIER_BITS[m];
  return bits;
}

function labelOf(held: Set<KeyModifier>, keyName: string): string {
  const order: Array<KeyModifier> = ['ctrl', 'alt', 'shift', 'meta'];
  const names: Record<KeyModifier, string> = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Meta' };
  const parts: Array<string> = [];
  for (const m of order) {
    if (held.has(m)) parts.push(names[m]);
  }
  parts.push(keyName);
  return parts.join('+');
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator;
  let uaPlatform = '';
  if ('userAgentData' in nav && isJsonObject(nav.userAgentData)) {
    uaPlatform = readJsonString(nav.userAgentData, 'platform') ?? '';
  }
  const platform = uaPlatform || ('platform' in nav && typeof nav.platform === 'string' ? nav.platform : '');
  return /mac/i.test(platform);
}

export interface ApprovedClickFacts extends JsonObject {
  what?: string;
  isSubmitControl?: boolean;
  formActionHost?: string;
  formHasMaskedField?: boolean;
  formSubmitLabel?: string;
}

export interface ActionPayload extends JsonObject {
  action?: string;
  element_id?: number | string;
  index?: number | string;
  elementId?: number | string;
  button?: string;
  click_count?: number | string;
  approvedClick?: ApprovedClickFacts;
  x?: number | string;
  y?: number | string;
  text?: string | number | boolean | null;
  submit?: boolean;
  mode?: string;
  key?: string;
  modifiers?: Array<string>;
  confirmedByUser?: boolean;
  direction?: string;
  pages?: number | string;
  url?: string;
  amount?: number | string;
  seconds?: number | string;
  expected_outcome?: string;
  step?: number;
}

interface FrameClickRoute {
  path?: string;
  point?: { x: number; y: number };
}

interface VerifyPointResponse extends VerifiedPointFacts {
  success?: boolean;
  fieldKind?: string;
  what?: string;
  withinTarget?: boolean;
  frameUnresolvable?: boolean;
  frame?: FrameClickRoute;
}

interface ProbeFocus {
  label: string;
  editable: boolean;
  fieldKind?: string;
  text?: string | null;
  tag?: string;
  inputType?: string;
  isSubmitControl?: boolean;
  formHasMaskedField?: boolean;
  formTarget?: { formActionHost?: string; formMethod?: string };
  formSubmitLabel?: string;
}

interface ProbeBaseline {
  url?: string;
  focus?: ProbeFocus | null;
}

interface SyntheticActionResponse {
  success: boolean;
  message?: string;
  error?: string;
  label?: string | null;
  submitted?: boolean;
  result?: JsonValue;
  results?: JsonValue;
  effect?: string;
  urlAfter?: string;
  stale?: boolean;
  obscuredBy?: string;
  fieldText?: string | null;
}

interface ProbeResult {
  effect: string;
  detail?: EffectDetail;
}

interface DispatchKeyParams extends JsonObject {
  type: 'keyDown' | 'rawKeyDown' | 'keyUp';
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers?: number;
  text?: string;
  unmodifiedText?: string;
  commands?: Array<string>;
}

function parseFrameRoute(raw: JsonValue | undefined): FrameClickRoute | undefined {
  if (!isJsonObject(raw)) return undefined;
  const route: FrameClickRoute = {};
  const path = readJsonString(raw, 'path');
  if (path !== undefined) route.path = path;
  if (isJsonObject(raw.point)) {
    const px = readJsonNumber(raw.point, 'x');
    const py = readJsonNumber(raw.point, 'y');
    if (px !== undefined && py !== undefined) route.point = { x: px, y: py };
  }
  return route;
}

function parseFrameVerifyResponse(raw: JsonObject): VerifyPointResponse {
  const out: VerifyPointResponse = {
    success: readJsonBoolean(raw, 'success'),
    fieldKind: readJsonString(raw, 'fieldKind'),
    what: readJsonString(raw, 'what'),
    withinTarget: readJsonBoolean(raw, 'withinTarget'),
    frameUnresolvable: readJsonBoolean(raw, 'frameUnresolvable'),
    isSubmitControl: readJsonBoolean(raw, 'isSubmitControl'),
    formHasMaskedField: readJsonBoolean(raw, 'formHasMaskedField'),
    formSubmitLabel: readJsonString(raw, 'formSubmitLabel'),
    frame: parseFrameRoute(raw.frame)
  };
  if (isJsonObject(raw.formTarget)) {
    out.formTarget = { formActionHost: readJsonString(raw.formTarget, 'formActionHost') };
  }
  return out;
}

interface VerifiedPointFacts {
  what?: string;
  isSubmitControl?: boolean;
  formTarget?: { formActionHost?: string } | null;
  formHasMaskedField?: boolean;
  formSubmitLabel?: string;
}

function clickRiskChanged(actual: VerifiedPointFacts, approved: ApprovedClickFacts): string | null {
  const actualSubmit = actual.isSubmitControl === true;
  const approvedSubmit = approved.isSubmitControl === true;
  if (actualSubmit && !approvedSubmit) {
    return 'Refused by security policy: the target changed into a form submit control before the press, so the click was not sent.';
  }
  if (actualSubmit && actual.formHasMaskedField === true && approved.formHasMaskedField !== true) {
    return 'Refused by security policy: the target form gained a sensitive field before the press, so the click was not sent.';
  }
  if (actualSubmit) {
    const actualHost = String(actual.formTarget?.formActionHost || '').toLowerCase();
    const approvedHost = String(approved.formActionHost || '').toLowerCase();
    if (actualHost && actualHost !== approvedHost) {
      return 'Refused by security policy: the form target changed before the press, so the click was not sent.';
    }
  }
  const actualRiskText = actualSubmit ? `${String(actual.what || '')} ${String(actual.formSubmitLabel || '')}` : String(actual.what || '');
  const approvedRiskText = approvedSubmit ? `${String(approved.what || '')} ${String(approved.formSubmitLabel || '')}` : String(approved.what || '');
  const actualMatch = HIGH_RISK_ACTION_PATTERN.exec(actualRiskText);
  const approvedMatch = HIGH_RISK_ACTION_PATTERN.exec(approvedRiskText);
  if (actualMatch && !approvedMatch) {
    return 'Refused by security policy: the point changed to a sensitive control before the press, so the click was not sent.';
  }
  if (actualMatch && approvedMatch && actualMatch[0].toLowerCase() !== approvedMatch[0].toLowerCase()) {
    return 'Refused by security policy: the sensitive control changed before the press, so the click was not sent.';
  }
  return null;
}

export class InputDispatcher {
  private cdp: CDPManager;
  private mac: boolean;
  private frames: FramePort;
  private dispatchFrames: FramePort | null = null;
  private tabAnswerMs: number;
  private frameScroll = new Map<number, { frameId: number; label: string; top: number }>();

  constructor(cdp: CDPManager = defaultCdp, { mac, frames, tabAnswerMs }: { mac?: boolean; frames?: FramePort; tabAnswerMs?: number } = {}) {
    this.cdp = cdp;
    this.mac = mac ?? isMacPlatform();
    this.frames = frames ?? chromeFramePort();
    this.tabAnswerMs = tabAnswerMs ?? TAB_ANSWER_TIMEOUT_MS;
  }

  async dispatchAction(
    tabId: number,
    actionPayload: ActionPayload,
    options: DispatchOptions = {}
  ): Promise<DispatchResult> {
    const { signal, docId, sleep, control } = options;
    this.frameScroll.delete(tabId);

    if (signal?.aborted || control?.stopRequested || control?.pauseRequested) {
      return {
        success: false,
        error: 'Action aborted before execution.',
        via: 'synthetic'
      };
    }

    try {
      const tab = await this.getTab(tabId);
      if (!tab) {
        return {
          success: false,
          error: `The target tab [${tabId}] no longer exists (it was probably closed). Open the page you want automated and start the task again.`,
          via: 'synthetic'
        };
      }
      const restricted = describeRestrictedUrl(tab.url ?? '');
      if (restricted) {
        return { success: false, error: `Refused by security policy: ${restricted}`, via: 'synthetic' };
      }
    } catch {
      return { success: false, error: 'Refused by security policy: the tab could not be read, so no action was sent to it.', via: 'synthetic' };
    }

    const action = actionPayload.action;

    this.dispatchFrames = options.frames ?? null;
    try {
      switch (action) {
        case 'click':
          return await this.handleClick(tabId, actionPayload, docId, signal, sleep, control);

        case 'click_at':
          return await this.handleClickAt(tabId, actionPayload, signal, sleep, control);

        case 'hover':
          return await this.handleHover(tabId, actionPayload, docId, signal, sleep, control);

        case 'hover_at':
          return await this.handleHoverAt(tabId, actionPayload, signal, sleep, control);

        case 'type':
          return await this.handleType(tabId, actionPayload, docId, signal, sleep, control);

        case 'select':
          return await this.fallbackToSynthetic(tabId, actionPayload, 'native select element');

        case 'press_key':
        case 'keypress':
          return await this.handlePressKey(tabId, actionPayload, signal, sleep, control);

        case 'scroll':
          return await this.handleScroll(tabId, actionPayload, control);

        default:
          return await this.fallbackToSynthetic(tabId, actionPayload);
      }
    } finally {
      this.dispatchFrames = null;
    }
  }

  private waitMs(
    ms: number,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  ): Promise<void> {
    return sleep ? sleep(ms, signal) : new Promise<void>((r) => { setTimeout(r, ms); });
  }

  private async handleClick(
    tabId: number,
    payload: ActionPayload,
    docId?: string,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<DispatchResult> {
    const targetId = payload.element_id ?? payload.index ?? payload.elementId;
    if (targetId === undefined || targetId === null) {
      return {
        success: false,
        error: 'Click action requires an element_id.',
        via: 'synthetic'
      };
    }
    const button = payload.button === 'right' ? 'right' : 'left';
    const clickCount = Math.min(3, Math.max(1, Math.trunc(Number(payload.click_count) || 1)));
    const isStandardLeft = button === 'left' && clickCount === 1;

    let urlBefore: string;
    try {
      const tab = await this.getTab(tabId);
      urlBefore = tab?.url || '';
    } catch {
      urlBefore = '';
    }

    const attach = await this.ensureCdpAttached(tabId);
    if (!attach.ok) {
      if (!isStandardLeft) {
        return {
          success: false,
          error: `This click needs the debugger, which could not attach: ${attach.reason}.`,
          via: 'cdp',
          syntheticReason: attach.reason
        };
      }
      return await this.syntheticWithUrlChange(tabId, payload, attach.reason, urlBefore, docId, false);
    }

    const resolveRes = await this.resolvePoint(tabId, Number(targetId), docId);
    if (!resolveRes.success) {
      if (resolveRes.stale || resolveRes.obscuredBy || !isStandardLeft) {
        return {
          success: false,
          error: resolveRes.error,
          stale: resolveRes.stale,
          obscuredBy: resolveRes.obscuredBy,
          via: 'cdp'
        };
      }
      return await this.syntheticWithUrlChange(
        tabId,
        payload,
        `element point could not be resolved: ${resolveRes.error}`,
        urlBefore,
        docId,
        false
      );
    }

    if (resolveRes.tag === 'select') {
      return await this.syntheticWithUrlChange(tabId, payload, 'native select element', urlBefore, docId, true);
    }

    if (resolveRes.fieldKind && MASKED_FIELD_KINDS.has(resolveRes.fieldKind)) {
      return { success: false, error: MASKED_CLICK_REFUSAL, via: 'cdp', securityRefusal: true };
    }

    await this.probeBegin(tabId);

    const clickState = { pressStarted: false };
    try {
      await this.clickCoordinates(tabId, resolveRes.point.x, resolveRes.point.y, signal, sleep, control, {
        elementId: Number(targetId),
        expectedOrigin: originOf(urlBefore),
        approvedClick: payload.approvedClick,
        button,
        clickCount,
        state: clickState
      });
    } catch (error) {
      if (error instanceof SecurityRefusalError) {
        return { success: false, error: error.message, via: 'cdp', securityRefusal: true };
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      if (signal?.aborted || control?.stopRequested || control?.pauseRequested || !isStandardLeft || clickState.pressStarted) {
        return {
          success: false,
          error: errMsg || 'Action aborted',
          via: 'cdp'
        };
      }
      return await this.syntheticWithUrlChange(tabId, payload, `CDP click failed: ${errMsg}`, urlBefore, docId, true);
    }

    await this.waitMs(300, signal, sleep);

    const probe = await this.probeEnd(tabId);
    let effect = probe.effect;
    let urlAfter: string;
    try {
      const tab = await this.getTab(tabId);
      urlAfter = tab?.url || '';
    } catch {
      urlAfter = '';
    }
    if (urlAfter && urlBefore !== urlAfter) {
      effect = 'url_changed';
    }

    const label = resolveRes.text || null;
    const verb = button === 'right' ? 'Right-clicked' : clickCount === 2 ? 'Double-clicked' : clickCount === 3 ? 'Triple-clicked' : 'Clicked';
    const message = `${verb} element [${targetId}]${label ? ` ("${label}")` : ''}`;

    const out: DispatchResult = {
      success: true,
      label,
      message,
      effect,
      urlAfter: urlAfter || undefined,
      via: 'cdp'
    };
    if (probe.detail) out.effectDetail = probe.detail;
    return out;
  }

  private async handleClickAt(
    tabId: number,
    payload: ActionPayload,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<DispatchResult> {
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { success: false, error: 'A coordinate click needs a numeric x and y.', via: 'synthetic' };
    }
    const button = payload.button === 'right' ? 'right' : 'left';
    const clickCount = Math.min(3, Math.max(1, Math.trunc(Number(payload.click_count) || 1)));

    let urlBefore: string;
    try {
      const tab = await this.getTab(tabId);
      urlBefore = tab?.url || '';
    } catch {
      urlBefore = '';
    }

    const attach = await this.ensureCdpAttached(tabId);
    if (!attach.ok) {
      return {
        success: false,
        error: `A coordinate click needs the debugger, which could not attach: ${attach.reason}. Use click with an element_id instead.`,
        via: 'synthetic',
        syntheticReason: attach.reason
      };
    }

    await this.probeBegin(tabId);
    try {
      await this.clickCoordinates(tabId, x, y, signal, sleep, control, {
        expectedOrigin: originOf(urlBefore),
        approvedClick: payload.approvedClick,
        button,
        clickCount
      });
    } catch (error) {
      if (error instanceof SecurityRefusalError) {
        return { success: false, error: error.message, via: 'cdp', securityRefusal: true };
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      return { success: false, error: errMsg || 'The coordinate click failed.', via: 'cdp' };
    }

    await this.waitMs(300, signal, sleep);

    const probe = await this.probeEnd(tabId);
    let effect = probe.effect;
    let urlAfter: string;
    try {
      const tab = await this.getTab(tabId);
      urlAfter = tab?.url || '';
    } catch {
      urlAfter = '';
    }
    if (urlAfter && urlBefore !== urlAfter) effect = 'url_changed';

    const verb = button === 'right' ? 'Right-clicked' : clickCount === 2 ? 'Double-clicked' : clickCount === 3 ? 'Triple-clicked' : 'Clicked';
    const out: DispatchResult = {
      success: true,
      message: `${verb} at (${Math.round(x)}, ${Math.round(y)})`,
      effect,
      urlAfter: urlAfter || undefined,
      via: 'cdp'
    };
    if (probe.detail) out.effectDetail = probe.detail;
    return out;
  }

  private async handleHover(
    tabId: number,
    payload: { element_id?: number | string; index?: number | string; elementId?: number | string },
    docId?: string,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<DispatchResult> {
    const targetId = payload.element_id ?? payload.index ?? payload.elementId;
    if (targetId === undefined || targetId === null) {
      return { success: false, error: 'Hover action requires an element_id.', via: 'cdp' };
    }
    let urlBefore: string;
    try {
      const tab = await this.getTab(tabId);
      urlBefore = tab?.url || '';
    } catch {
      urlBefore = '';
    }
    const attach = await this.ensureCdpAttached(tabId);
    if (!attach.ok) {
      return {
        success: false,
        error: `Hovering needs the debugger, which could not attach: ${attach.reason}.`,
        via: 'cdp',
        syntheticReason: attach.reason
      };
    }
    const resolveRes = await this.resolvePoint(tabId, Number(targetId), docId);
    if (!resolveRes.success) {
      return {
        success: false,
        error: resolveRes.error,
        stale: resolveRes.stale,
        obscuredBy: resolveRes.obscuredBy,
        via: 'cdp'
      };
    }
    if (resolveRes.fieldKind && MASKED_FIELD_KINDS.has(resolveRes.fieldKind)) {
      return { success: false, error: MASKED_CLICK_REFUSAL, via: 'cdp', securityRefusal: true };
    }
    await this.probeBegin(tabId);
    try {
      await this.hoverCoordinates(tabId, resolveRes.point.x, resolveRes.point.y, signal, sleep, control, {
        elementId: Number(targetId),
        expectedOrigin: originOf(urlBefore)
      });
    } catch (error) {
      if (error instanceof SecurityRefusalError) {
        return { success: false, error: error.message, via: 'cdp', securityRefusal: true };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, error: msg || 'CDP hover failed.', via: 'cdp' };
    }
    const probe = await this.probeEnd(tabId);
    const label = resolveRes.text || null;
    const out: DispatchResult = {
      success: true,
      label,
      message: `Hovered over element [${targetId}]${label ? ` ("${label}")` : ''}`,
      effect: probe.effect,
      via: 'cdp'
    };
    if (probe.detail) out.effectDetail = probe.detail;
    return out;
  }

  private async handleHoverAt(
    tabId: number,
    payload: { x?: number | string; y?: number | string },
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<DispatchResult> {
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { success: false, error: 'A coordinate hover needs a numeric x and y.', via: 'cdp' };
    }
    let urlBefore: string;
    try {
      const tab = await this.getTab(tabId);
      urlBefore = tab?.url || '';
    } catch {
      urlBefore = '';
    }
    const attach = await this.ensureCdpAttached(tabId);
    if (!attach.ok) {
      return {
        success: false,
        error: `Hovering needs the debugger, which could not attach: ${attach.reason}.`,
        via: 'cdp',
        syntheticReason: attach.reason
      };
    }
    await this.probeBegin(tabId);
    try {
      await this.hoverCoordinates(tabId, x, y, signal, sleep, control, { expectedOrigin: originOf(urlBefore) });
    } catch (error) {
      if (error instanceof SecurityRefusalError) {
        return { success: false, error: error.message, via: 'cdp', securityRefusal: true };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, error: msg || 'The coordinate hover failed.', via: 'cdp' };
    }
    const probe = await this.probeEnd(tabId);
    const out: DispatchResult = {
      success: true,
      message: `Hovered at (${Math.round(x)}, ${Math.round(y)})`,
      effect: probe.effect,
      via: 'cdp'
    };
    if (probe.detail) out.effectDetail = probe.detail;
    return out;
  }

  private async hoverCoordinates(
    tabId: number,
    x: number,
    y: number,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal },
    verify?: { elementId?: number; expectedOrigin?: string }
  ): Promise<void> {
    if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');
    await this.verifyClickPoint(tabId, x, y, verify);
    await this.cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, control);
    await this.waitMs(150, signal, sleep);
    if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');
  }

  private async syntheticWithUrlChange(
    tabId: number,
    payload: ActionPayload,
    reason: string,
    urlBefore: string,
    docId?: string,
    alreadyCheckedSecurity = false
  ): Promise<DispatchResult> {
    const res = await this.fallbackToSynthetic(tabId, payload, reason, docId, alreadyCheckedSecurity);
    let urlAfter: string;
    try {
      const tab = await this.getTab(tabId);
      urlAfter = tab?.url || '';
    } catch {
      urlAfter = '';
    }
    if (urlAfter && urlBefore !== urlAfter) {
      res.effect = 'url_changed';
      res.urlAfter = urlAfter;
    }
    return res;
  }

  private async handleType(
    tabId: number,
    payload: ActionPayload,
    docId?: string,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<DispatchResult> {
    const targetId = payload.element_id ?? payload.index ?? payload.elementId;
    const text = payload.text === undefined || payload.text === null ? '' : String(payload.text);
    const submit = Boolean(payload.submit);
    const mode = payload.mode === 'append' ? 'append' : payload.mode === 'insert' ? 'insert' : 'replace';
    const hasTarget = targetId !== undefined && targetId !== null;

    let urlBefore: string;
    try {
      const tab = await this.getTab(tabId);
      urlBefore = tab?.url || '';
    } catch {
      urlBefore = '';
    }

    const attach = await this.ensureCdpAttached(tabId);
    if (!attach.ok) {
      if (!hasTarget) {
        return {
          success: false,
          error: `Typing into the focused element needs the debugger, which could not attach: ${attach.reason}. Nothing was typed. Give an element_id instead.`,
          via: 'cdp',
          syntheticReason: attach.reason
        };
      }
      return await this.syntheticWithUrlChange(tabId, payload, attach.reason, urlBefore, docId, false);
    }

    let label: string | null = null;
    let point: { x: number; y: number } | null = null;
    if (hasTarget) {
      const resolveRes = await this.resolvePoint(tabId, Number(targetId), docId);
      if (!resolveRes.success) {
        return {
          success: false,
          error: resolveRes.error,
          stale: resolveRes.stale,
          obscuredBy: resolveRes.obscuredBy,
          via: 'cdp'
        };
      }
      if (resolveRes.fieldKind && MASKED_FIELD_KINDS.has(resolveRes.fieldKind)) {
        return { success: false, error: MASKED_TYPE_REFUSAL, via: 'cdp', securityRefusal: true };
      }
      const tag = String(resolveRes.tag || '').toLowerCase();
      if (tag === 'select') {
        return await this.syntheticWithUrlChange(tabId, payload, 'native select element', urlBefore, docId, true);
      }
      if (tag === 'input' && resolveRes.type && PICKER_INPUT_TYPES.has(resolveRes.type.toLowerCase())) {
        return await this.syntheticWithUrlChange(tabId, payload, 'native picker input', urlBefore, docId, true);
      }
      const role = String(resolveRes.role || '').toLowerCase();
      const editableTarget = ('contentEditable' in resolveRes && resolveRes.contentEditable === true)
        || ('editable' in resolveRes && resolveRes.editable === true);
      const editableRole = role === 'combobox' || role === 'textbox' || role === 'searchbox';
      if ((tag === 'button' || tag === 'a' || tag === 'summary') && !editableRole && !editableTarget) {
        return {
          success: false,
          error: `Element <${tag}>${resolveRes.text ? ` "${resolveRes.text}"` : ''} is not a text field or dropdown, so nothing was typed.`,
          via: 'cdp'
        };
      }
      label = resolveRes.text || null;
      point = resolveRes.point;
    }

    const baseline = await this.probeBegin(tabId);
    if (!hasTarget) {
      const focus = baseline?.focus;
      if (focus?.tag?.toLowerCase() === 'select') {
        return await this.syntheticWithUrlChange(tabId, payload, 'native select element', urlBefore, docId, true);
      }
      if (baseline && (!focus || focus.editable === false)) {
        return {
          success: false,
          error: `Nothing editable has focus${focus?.label ? ` (focus is on ${focus.label})` : ''}, so nothing was typed. Click into the field first, then call type without element_id, or give the element_id of the field.`,
          via: 'cdp'
        };
      }
      if (focus?.fieldKind && MASKED_FIELD_KINDS.has(String(focus.fieldKind))) {
        return { success: false, error: MASKED_TYPE_REFUSAL, via: 'cdp', securityRefusal: true };
      }
      if (submit && enterSubmitsImplicitly(focus) && focusFormIsRisky(focus, baseline?.url)) {
        return { success: false, error: typeSubmitRefusal(), via: 'cdp', securityRefusal: true };
      }
      if (submit && isFrameFocus(focus)) {
        return { success: false, error: frameSubmitRefusal(), via: 'cdp', securityRefusal: true };
      }
      label = focus?.label || null;
    }

    let beforeFieldText = typeof baseline?.focus?.text === 'string' ? baseline.focus.text : null;
    let fieldText: string | null;
    try {
      if (point) {
        await this.clickCoordinates(tabId, point.x, point.y, signal, sleep, control, {
          elementId: hasTarget ? Number(targetId) : undefined,
          expectedOrigin: originOf(urlBefore)
        });
        const postProbe = await this.readProbe(tabId);
        const postFocus = postProbe?.focus;
        if (postFocus?.fieldKind && MASKED_FIELD_KINDS.has(String(postFocus.fieldKind))) {
          throw new SecurityRefusalError(MASKED_TYPE_REFUSAL);
        }
        if (postProbe && (!postFocus || postFocus.editable === false)) {
          return {
            success: false,
            error: `Clicking the target did not focus an editable field${postFocus?.label ? ` (focus moved to ${postFocus.label})` : ''}, so nothing was typed.`,
            via: 'cdp'
          };
        }
        if (typeof postFocus?.text === 'string') {
          beforeFieldText = postFocus.text;
        }
      }

      if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');

      await this.prepareTypeMode(tabId, mode, control);

      if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');

      let readBack: ProbeResult;
      if (text.length === 0) {
        if (mode === 'replace') {
          let delDownSent = false;
          try {
            await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', {
              type: 'rawKeyDown',
              key: 'Backspace',
              code: 'Backspace',
              windowsVirtualKeyCode: 8,
              commands: ['deleteBackward']
            }, control);
            delDownSent = true;
          } finally {
            if (delDownSent) {
              try {
                await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', {
                  type: 'keyUp',
                  key: 'Backspace',
                  code: 'Backspace',
                  windowsVirtualKeyCode: 8
                }, control);
              } catch {
                delDownSent = false;
              }
            }
          }
        }
        readBack = await this.probeEnd(tabId);
      } else if (text.includes('\n')) {
        const pasteHandled = await this.dispatchMainWorldPaste(tabId, text);
        if (pasteHandled) {
          await this.waitMs(150, signal, sleep);
          readBack = await this.probeEnd(tabId);
          let candidate = readBack.detail?.focus && typeof readBack.detail.focus.text === 'string' ? readBack.detail.focus.text : null;
          if (!pasteDidLand(beforeFieldText, candidate, text)) {
            await this.waitMs(350, signal, sleep);
            readBack = await this.probeEnd(tabId);
            candidate = readBack.detail?.focus && typeof readBack.detail.focus.text === 'string' ? readBack.detail.focus.text : null;
          }
          if (!pasteDidLand(beforeFieldText, candidate, text)) {
            const canceled = await this.cancelStuckEditorPasteProgress(tabId);
            if (canceled) {
              await this.waitMs(150, signal, sleep);
              readBack = await this.probeEnd(tabId);
              candidate = readBack.detail?.focus && typeof readBack.detail.focus.text === 'string' ? readBack.detail.focus.text : null;
            }
          }
          if (!pasteDidLand(beforeFieldText, candidate, text)) {
            if (point) {
              await this.clickCoordinates(tabId, point.x, point.y, signal, sleep, control, {
                elementId: hasTarget ? Number(targetId) : undefined,
                expectedOrigin: originOf(urlBefore)
              });
            } else {
              await this.focusActiveEditor(tabId);
            }
            await this.prepareTypeMode(tabId, mode, control);
            await this.cdp.sendCommand(tabId, 'Input.insertText', { text }, control);
            readBack = await this.probeEnd(tabId);
          }
        } else {
          await this.cdp.sendCommand(tabId, 'Input.insertText', { text }, control);
          readBack = await this.probeEnd(tabId);
        }
      } else {
        await this.cdp.sendCommand(tabId, 'Input.insertText', { text }, control);
        readBack = await this.probeEnd(tabId);
      }

      fieldText = readBack.detail?.focus && typeof readBack.detail.focus.text === 'string' ? readBack.detail.focus.text : null;

      if (submit) {
        if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');
        let enterDownSent = false;
        try {
          await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
            text: '\r',
            unmodifiedText: '\r'
          }, control);
          enterDownSent = true;
        } finally {
          if (enterDownSent) {
            try {
              await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: 'Enter',
                code: 'Enter',
                windowsVirtualKeyCode: 13
              }, control);
            } catch (error) {
              Logger.debug('InputDispatcher', 'Enter keyUp cleanup skipped', error);
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof SecurityRefusalError) {
        return { success: false, error: error.message, via: 'cdp', securityRefusal: true };
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errMsg || 'CDP type failed.',
        via: 'cdp'
      };
    }

    if (submit) {
      await this.waitMs(300, signal, sleep);
    }

    const probe = await this.probeEnd(tabId);
    let effect = probe.effect;
    let urlAfter: string;
    try {
      const tab = await this.getTab(tabId);
      urlAfter = tab?.url || '';
    } catch {
      urlAfter = '';
    }
    if (urlAfter && urlBefore !== urlAfter) {
      effect = 'url_changed';
    }

    const where = hasTarget ? `element [${targetId}]` : 'the focused element';
    const len = String(text ?? '').length;
    const message = `Typed ${len} ${len === 1 ? 'character' : 'characters'} into ${where}${label ? ` ("${label}")` : ''}`;

    const out: DispatchResult = {
      success: true,
      label,
      submitted: submit,
      message,
      effect,
      urlAfter: urlAfter || undefined,
      via: 'cdp',
      fieldText
    };
    if (probe.detail) out.effectDetail = probe.detail;
    return out;
  }

  private async handlePressKey(
    tabId: number,
    payload: ActionPayload,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<DispatchResult> {
    const key = payload.key;
    if (!key) {
      return {
        success: false,
        error: 'press_key action requires a "key" parameter.',
        via: 'cdp'
      };
    }
    const resolved = resolveKey(key, payload.modifiers, { mac: this.mac });
    if ('error' in resolved) return { success: false, error: resolved.error, via: 'cdp' };

    const attach = await this.ensureCdpAttached(tabId);
    if (!attach.ok) {
      return {
        success: false,
        error: `press_key needs the debugger for a real key press, and it could not attach: ${attach.reason}. Nothing was pressed.`,
        via: 'cdp',
        syntheticReason: attach.reason
      };
    }

    const baseline = await this.probeBegin(tabId);
    const focus = baseline?.focus ?? null;

    if (key === SELECT_ALL_KEY && baseline !== null && (!focus || focus.editable === false)) {
      const where = focus?.label ? ` (focus is on "${focus.label}")` : '';
      return {
        success: false,
        error: `Nothing editable has focus${where}, so select_all was not sent. Click into the editor or call type with element_id.`,
        via: 'cdp'
      };
    }

    const insertsCharacter = resolved.text !== undefined && resolved.key !== 'Enter';
    if (focus?.fieldKind && MASKED_FIELD_KINDS.has(String(focus.fieldKind)) && insertsCharacter) {
      return { success: false, error: MASKED_TYPE_REFUSAL, via: 'cdp', securityRefusal: true };
    }

    const noShortcut = (resolved.modifiers & 7) === 0;
    const isEnterActivation = resolved.key === 'Enter';
    const isSpaceActivation = noShortcut && (resolved.code === 'Space' || resolved.key === ' ');
    if ((isEnterActivation || isSpaceActivation) && isFrameFocus(focus)) {
      return { success: false, error: frameSubmitRefusal(), via: 'cdp', securityRefusal: true };
    }
    if (payload.confirmedByUser !== true && focusFormIsRisky(focus, baseline?.url)) {
      if ((isEnterActivation && enterSubmitsImplicitly(focus)) || (isSpaceActivation && isSpaceActivationControl(focus))) {
        return { success: false, error: pressKeySubmitRefusal(resolved.label), via: 'cdp', securityRefusal: true };
      }
    }

    let urlBefore: string;
    try {
      const tab = await this.getTab(tabId);
      urlBefore = tab?.url || '';
    } catch {
      urlBefore = '';
    }

    try {
      await this.sendResolvedKey(tabId, resolved, signal, control);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errMsg || 'CDP keypress failed.',
        via: 'cdp'
      };
    }

    await this.waitMs(300, signal, sleep);

    const probe = await this.probeEnd(tabId);
    let effect = probe.effect;
    let urlAfter: string;
    try {
      const tab = await this.getTab(tabId);
      urlAfter = tab?.url || '';
    } catch {
      urlAfter = '';
    }
    if (urlAfter && urlBefore !== urlAfter) {
      effect = 'url_changed';
    }
    const out: DispatchResult = {
      success: true,
      message: `Pressed ${resolved.label}`,
      label: resolved.label,
      effect,
      urlAfter: urlAfter || undefined,
      via: 'cdp'
    };
    if (probe.detail) out.effectDetail = probe.detail;
    return out;
  }

  private async handleScroll(
    tabId: number,
    payload: ActionPayload,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<DispatchResult> {
    const rawDir = payload.direction === 'up' || payload.direction === 'top' || payload.direction === 'bottom'
      ? payload.direction
      : 'down';
    const logicalDir: 'up' | 'down' = rawDir === 'up' || rawDir === 'top' ? 'up' : 'down';
    const rawPages = Number(payload.pages);
    const pages = Number.isInteger(rawPages) ? Math.min(5, Math.max(1, rawPages)) : 1;
    let frameId = 0;
    const ask = async (body: JsonObject): Promise<JsonObject> => {
      if (frameId !== 0) {
        const answer = await this.frames.send(tabId, { frameId }, { action: 'FRAME_SCROLL', payload: body }, FRAME_ANSWER_MS);
        return answer ?? { success: false, error: 'The embedded frame did not answer. Nothing was scrolled.' };
      }
      try {
        return await this.sendToTab<JsonObject>(tabId, { action: 'EXECUTE_ACTION', payload: body });
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    };
    const targetPayload: JsonObject = {
      action: 'scroll_target',
      direction: logicalDir
    };
    if (payload.element_id !== undefined && payload.element_id !== null) {
      targetPayload.element_id = payload.element_id;
    }
    if (Number.isFinite(Number(payload.x)) && Number.isFinite(Number(payload.y)) && payload.x !== undefined && payload.y !== undefined) {
      targetPayload.x = Number(payload.x);
      targetPayload.y = Number(payload.y);
    }
    let target = await ask(targetPayload);
    const offset = { left: 0, top: 0 };
    const topAnswer = target;
    for (let hops = 0; target.success === true && isJsonObject(target.result) && isJsonObject(target.result.frame) && hops < 8; hops++) {
      const route = target.result.frame;
      frameId = (await frameIdAtPath(tabId, readJsonString(route, 'path') ?? '', this.frames).catch(() => null)) ?? -1;
      const routeOffset = isJsonObject(route.offset) ? route.offset : null;
      offset.left += Number(routeOffset?.left) || 0;
      offset.top += Number(routeOffset?.top) || 0;
      if (frameId > 0) {
        const hopBody: JsonObject = { action: 'scroll_target', direction: logicalDir };
        if (isJsonObject(route.point)) {
          const rx = readJsonNumber(route.point, 'x');
          const ry = readJsonNumber(route.point, 'y');
          if (rx !== undefined) hopBody.x = rx;
          if (ry !== undefined) hopBody.y = ry;
        }
        target = await ask(hopBody);
      } else {
        target = { success: false };
      }
      if (target.success !== true || !isJsonObject(target.result)) {
        frameId = 0;
        offset.left = 0;
        offset.top = 0;
        const topResult = isJsonObject(topAnswer.result) ? { ...topAnswer.result, frame: undefined } : undefined;
        target = { ...topAnswer, result: topResult };
        break;
      }
    }
    if (target.success !== true || !isJsonObject(target.result)) {
      return { success: false, error: readJsonString(target, 'error') || 'The page did not answer, so it is not known what to scroll. Nothing was scrolled.', via: 'cdp' };
    }
    const targetResult = target.result;
    const label = readJsonString(targetResult, 'label') ?? '';
    const step = readJsonNumber(targetResult, 'step');
    const rawPoint = isJsonObject(targetResult.point) ? targetResult.point : null;
    const point = { x: (Number(rawPoint?.x) || 0) + offset.left, y: (Number(rawPoint?.y) || 0) + offset.top };
    const before: ScrollReading = pickReading(targetResult);
    await this.probeBegin(tabId);

    const atEdge = (p: ScrollReading) => (logicalDir === 'down' ? p.atBottom : p.atTop);
    const delta = (logicalDir === 'down' ? 1 : -1) * (Number(step) || 400) * pages;
    const bottomQuietMs = logicalDir === 'down' ? 650 : undefined;
    let after = before;
    let via: DispatchResult['via'] = 'cdp';
    let syntheticReason: string | undefined;
    let usedFallback = false;
    if (!atEdge(before)) {
      if (rawDir === 'top' || rawDir === 'bottom') {
        const jumpBody: JsonObject = { action: 'scroll_jump', to: rawDir };
        if (bottomQuietMs) jumpBody.bottomQuietMs = bottomQuietMs;
        const jumped = await ask(jumpBody);
        if (jumped.success === true && isJsonObject(jumped.result)) after = pickReading(jumped.result);
        via = 'synthetic';
      } else {
        const measured = await this.wheelAndMeasure(tabId, point, delta, before, control, ask, bottomQuietMs, pages > 1 ? 2000 : undefined);
        after = measured.after;
        syntheticReason = measured.reason;
        if (after.top === before.top && !atEdge(after)) {
          const fallbackBody: JsonObject = { action: 'scroll_fallback', delta };
          if (bottomQuietMs) fallbackBody.bottomQuietMs = bottomQuietMs;
          const moved = await ask(fallbackBody);
          if (moved.success === true && isJsonObject(moved.result)) after = pickReading(moved.result);
          via = 'synthetic';
          usedFallback = true;
          syntheticReason = syntheticReason || 'the mouse wheel did not move it';
        }
      }
    }

    if (frameId > 0) this.frameScroll.set(tabId, { frameId, label, top: before.top });
    const probe = await this.probeEnd(tabId);
    const moved = after.top - before.top;
    const grew = logicalDir === 'down' && after.max > before.max;
    const scrollResult: JsonObject = {
      moved,
      label,
      direction: rawDir,
      fallback: usedFallback,
      ...after
    };
    if (grew) scrollResult.grew = true;
    const out: DispatchResult = {
      success: true,
      via,
      effect: probe.effect,
      message: moved !== 0 ? `Scrolled ${label} ${moved > 0 ? 'down' : 'up'} ${Math.abs(moved)}px` : `Did not move ${label}`,
      result: scrollResult
    };
    if (syntheticReason) out.syntheticReason = syntheticReason;
    if (probe.detail) out.effectDetail = probe.detail;
    return out;
  }

  private async wheelAndMeasure(
    tabId: number,
    point: { x: number; y: number },
    delta: number,
    before: ScrollReading,
    control: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal } | undefined,
    ask: (body: JsonObject) => Promise<JsonObject>,
    bottomQuietMs?: number,
    maxMs?: number
  ): Promise<{ after: ScrollReading; reason?: string }> {
    const attach = await this.ensureCdpAttached(tabId);
    if (!attach.ok) return { after: before, reason: attach.reason };
    try {
      await this.cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: Math.round(point?.x ?? 0), y: Math.round(point?.y ?? 0), deltaX: 0, deltaY: delta
      }, control);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return { after: before, reason: `the mouse wheel failed: ${errMsg}` };
    }
    const measureBody: JsonObject = { action: 'scroll_measure' };
    if (bottomQuietMs) measureBody.bottomQuietMs = bottomQuietMs;
    if (maxMs) measureBody.maxMs = maxMs;
    const measured = await ask(measureBody);
    return { after: measured.success === true && isJsonObject(measured.result) ? pickReading(measured.result) : before };
  }

  private async verifyClickPoint(
    tabId: number,
    x: number,
    y: number,
    verify?: { elementId?: number; expectedOrigin?: string; approvedClick?: ApprovedClickFacts }
  ): Promise<void> {
    let check: VerifyPointResponse | null;
    try {
      const verifyPayload: JsonObject = { x, y };
      if (verify?.elementId !== undefined) verifyPayload.element_id = verify.elementId;
      check = await this.sendToTab<VerifyPointResponse | null>(tabId, {
        action: 'VERIFY_CLICK_POINT',
        payload: verifyPayload
      });
    } catch {
      check = null;
    }
    if (!check || check.success !== true) {
      throw new SecurityRefusalError('Refused by security policy: the click point could not be re-verified right before the press, so the click was not sent.');
    }
    if (check.fieldKind && MASKED_FIELD_KINDS.has(String(check.fieldKind))) {
      throw new SecurityRefusalError(MASKED_CLICK_REFUSAL);
    }
    const what = String(check.what || '');
    if (what && BOT_CHECK_PATTERN.test(what)) {
      throw new SecurityRefusalError(`Refused by security policy: the point now sits on a bot check (${what.trim().slice(0, 80)}). Tark never clicks or solves bot checks or CAPTCHAs.`);
    }
    if (verify?.elementId !== undefined && check.withinTarget === false) {
      throw new SecurityRefusalError('Refused by security policy: the point no longer hits the element it was aimed at (the page changed under it), so the click was not sent.');
    }
    if (check.frameUnresolvable) {
      throw new SecurityRefusalError(frameClickRefusal());
    }
    let finalTarget: VerifiedPointFacts = check;
    let frameRoute = check.frame;
    const framePort = this.dispatchFrames ?? this.frames;
    for (let hops = 0; frameRoute && hops < 8; hops++) {
      const frameId = await frameIdAtPath(tabId, String(frameRoute.path || ''), framePort).catch(() => null);
      if (!frameId || !frameRoute.point) {
        throw new SecurityRefusalError(frameClickRefusal());
      }
      const rawInner = await framePort.send(
        tabId,
        { frameId },
        { action: 'FRAME_VERIFY_CLICK_POINT', payload: { x: frameRoute.point.x, y: frameRoute.point.y } },
        FRAME_ANSWER_MS
      ).catch(() => null);
      const inner = rawInner ? parseFrameVerifyResponse(rawInner) : null;
      if (!inner || inner.success !== true || inner.frameUnresolvable) {
        throw new SecurityRefusalError(frameClickRefusal());
      }
      if (inner.fieldKind && MASKED_FIELD_KINDS.has(String(inner.fieldKind))) {
        throw new SecurityRefusalError(MASKED_CLICK_REFUSAL);
      }
      const innerWhat = String(inner.what || '');
      if (innerWhat && BOT_CHECK_PATTERN.test(innerWhat)) {
        throw new SecurityRefusalError(`Refused by security policy: the point now sits on a bot check (${innerWhat.trim().slice(0, 80)}). Tark never clicks or solves bot checks or CAPTCHAs.`);
      }
      finalTarget = inner;
      frameRoute = inner.frame;
      if (hops === 7 && frameRoute) {
        throw new SecurityRefusalError(frameClickRefusal());
      }
    }
    if (verify?.approvedClick) {
      const changed = clickRiskChanged(finalTarget, verify.approvedClick);
      if (changed) throw new SecurityRefusalError(changed);
    }
    if (verify?.expectedOrigin) {
      const tab = await this.getTab(tabId).catch(() => null);
      const now = originOf(tab?.url || '');
      if (now && now !== verify.expectedOrigin) {
        throw new SecurityRefusalError('Refused by security policy: the page navigated while the click was being prepared, so the click was not sent.');
      }
    }
  }

  async clickCoordinates(
    tabId: number,
    x: number,
    y: number,
    signal?: AbortSignal,
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal },
    verify?: { elementId?: number; expectedOrigin?: string; approvedClick?: ApprovedClickFacts; button?: 'left' | 'right'; clickCount?: number; state?: { pressStarted: boolean } }
  ): Promise<void> {
    if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');

    void this.sendToTab(tabId, { action: 'SHOW_CLICK_ANIMATION', payload: { x, y } }).catch(() => undefined);

    await this.cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y
    }, control);

    await this.waitMs(30, signal, sleep);
    if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');

    await this.verifyClickPoint(tabId, x, y, verify);

    const btn = verify?.button === 'right' ? 'right' : 'left';
    const buttonsMask = btn === 'right' ? 2 : 1;
    const count = Math.min(3, Math.max(1, Math.trunc(Number(verify?.clickCount) || 1)));

    for (let i = 1; i <= count; i++) {
      let mousePressed = false;
      try {
        if (verify?.state) verify.state.pressStarted = true;
        await this.cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          button: btn,
          buttons: buttonsMask,
          clickCount: i,
          x,
          y
        }, control);
        mousePressed = true;

        await this.waitMs(50, signal, sleep);
        if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');
      } finally {
        if (mousePressed) {
          try {
            await this.cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              button: btn,
              buttons: 0,
              clickCount: i,
              x,
              y
            }, control);
          } catch (error) {
            Logger.debug('InputDispatcher', 'mouseReleased cleanup skipped', error);
          }
        }
      }
      if (i < count) {
        await this.waitMs(30, signal, sleep);
        if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');
      }
    }
  }

  async sendKey(
    tabId: number,
    key: string,
    signal?: AbortSignal,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal },
    modifiers: Array<KeyModifier> = []
  ): Promise<void> {
    const resolved = resolveKey(key, modifiers, { mac: this.mac });
    if ('error' in resolved) throw new Error(resolved.error);
    await this.sendResolvedKey(tabId, resolved, signal, control);
  }

  private async sendResolvedKey(
    tabId: number,
    def: ResolvedKey,
    signal?: AbortSignal,
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<void> {
    if (signal?.aborted || control?.stopRequested || control?.pauseRequested) throw new Error('Action aborted');

    const downParams: DispatchKeyParams = {
      type: def.text ? 'keyDown' : 'rawKeyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode
    };
    if (def.modifiers) downParams.modifiers = def.modifiers;
    if (def.text) {
      downParams.text = def.text;
      downParams.unmodifiedText = def.text;
    }
    if (def.commands?.length) downParams.commands = def.commands;

    let keyDownSent = false;
    try {
      await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', downParams, control);
      keyDownSent = true;
    } finally {
      if (keyDownSent) {
        try {
          const upParams: DispatchKeyParams = {
            type: 'keyUp',
            key: def.key,
            code: def.code,
            windowsVirtualKeyCode: def.windowsVirtualKeyCode
          };
          if (def.modifiers) upParams.modifiers = def.modifiers;
          await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', upParams, control);
        } catch (error) {
          Logger.debug('InputDispatcher', 'sendResolvedKey keyUp cleanup skipped', error);
        }
      }
    }
  }

  private async resolvePoint(
    tabId: number,
    elementId: number,
    docId?: string
  ): Promise<ResolvePointResponse> {
    try {
      const response = await this.sendToTab<ResolvePointResponse>(tabId, {
        action: 'RESOLVE_ELEMENT_POINT',
        payload: { docId, element_id: elementId }
      });
      return response;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errMsg || `Failed to resolve point for element [${elementId}].`
      };
    }
  }

  private async ensureCdpAttached(tabId: number): Promise<{ ok: boolean; reason: string }> {
    if (this.cdp.isUserDetached(tabId)) {
      return { ok: false, reason: 'debugger detached by user' };
    }
    if (this.cdp.isAttached(tabId)) {
      return { ok: true, reason: '' };
    }
    try {
      await this.cdp.attach(tabId);
      return { ok: true, reason: '' };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      Logger.info('InputDispatcher', `CDP attach failed on tab [${tabId}], falling back to synthetic.`, error);
      return { ok: false, reason: `debugger could not attach: ${detail}` };
    }
  }

  private async probeBegin(tabId: number): Promise<ProbeBaseline | null> {
    try {
      const res = await this.sendToTab<{ success: boolean; baseline?: ProbeBaseline | null }>(tabId, { action: 'EFFECT_PROBE_BEGIN' });
      return res?.success && res.baseline && typeof res.baseline === 'object' ? res.baseline : null;
    } catch {
      return null;
    }
  }

  private async probeEnd(tabId: number): Promise<ProbeResult> {
    try {
      const res = await this.sendToTab<{ success: boolean; effect?: string; detail?: EffectDetail }>(tabId, {
        action: 'EFFECT_PROBE_END'
      });
      let detail = res?.detail && typeof res.detail === 'object' ? res.detail : undefined;
      const inFrame = this.frameScroll.get(tabId);
      if (detail && detail.base && inFrame) {
        const read = await this.frames.send(tabId, { frameId: inFrame.frameId }, { action: 'FRAME_SCROLL', payload: { action: 'scroll_measure', quietMs: 80, maxMs: 600 } }, FRAME_ANSWER_MS);
        const readResult = read && isJsonObject(read.result) ? read.result : null;
        const top = readResult ? readJsonNumber(readResult, 'top') : undefined;
        if (read && readJsonBoolean(read, 'success') && top !== undefined && Number.isFinite(top)) {
          detail = { ...detail, container: { label: inFrame.label, top, moved: top - inFrame.top } };
        }
      }
      const out: ProbeResult = { effect: res?.effect || 'none' };
      if (detail) out.detail = detail;
      return out;
    } catch {
      return { effect: 'unknown' };
    }
  }

  async beginProbe(tabId: number): Promise<void> {
    this.frameScroll.delete(tabId);
    await this.probeBegin(tabId);
  }

  async readProbe(tabId: number): Promise<EffectDetail | null> {
    const probe = await this.probeEnd(tabId);
    return probe.detail ?? null;
  }

  async fallbackToSynthetic(
    tabId: number,
    actionPayload: ActionPayload,
    reason?: string,
    docId?: string,
    alreadyCheckedSecurity = false
  ): Promise<DispatchResult> {
    if (!alreadyCheckedSecurity && (actionPayload.action === 'click' || actionPayload.action === 'type')) {
      const targetId = actionPayload.element_id ?? actionPayload.index ?? actionPayload.elementId;
      if (targetId !== undefined && targetId !== null) {
        let sec: JsonObject | null;
        try {
          const secPayload: JsonObject = { element_id: targetId };
          if (docId) secPayload.docId = docId;
          sec = await this.sendToTab<JsonObject | null>(tabId, {
            action: 'ELEMENT_SECURITY',
            payload: secPayload
          });
        } catch {
          sec = null;
        }
        if (sec && typeof sec === 'object' && 'fieldKind' in sec && MASKED_FIELD_KINDS.has(String(sec.fieldKind))) {
          return {
            success: false,
            error: actionPayload.action === 'type' ? MASKED_TYPE_REFUSAL : MASKED_CLICK_REFUSAL,
            via: 'synthetic',
            securityRefusal: true
          };
        }
      }
    }
    await this.probeBegin(tabId);
    try {
      const response = await this.sendToTab<SyntheticActionResponse | null>(tabId, {
        action: 'EXECUTE_ACTION',
        payload: actionPayload
      });
      if (!response) {
        const noAnswer: DispatchResult = {
          success: false,
          error: 'The content script did not answer the synthetic action request.',
          via: 'synthetic'
        };
        if (reason) noAnswer.syntheticReason = reason;
        return noAnswer;
      }
      const probe = await this.probeEnd(tabId);
      const out: DispatchResult = {
        ...response,
        via: 'synthetic'
      };
      if (reason) out.syntheticReason = reason;
      if (probe.effect !== 'unknown') out.effect = probe.effect;
      if (probe.detail) out.effectDetail = probe.detail;
      return out;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const out: DispatchResult = {
        success: false,
        error: errMsg || 'Synthetic action execution failed.',
        via: 'synthetic'
      };
      if (reason) out.syntheticReason = reason;
      return out;
    }
  }

  private getTab(tabId: number): Promise<chrome.tabs.Tab | null> {
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.get) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime?.lastError || !tab) resolve(null);
        else resolve(tab);
      });
    });
  }

  private async prepareTypeMode(
    tabId: number,
    mode: 'replace' | 'append' | 'insert',
    control?: { stopRequested?: boolean; pauseRequested?: boolean; signal?: AbortSignal }
  ): Promise<void> {
    if (mode === 'insert') return;
    const primary = this.mac ? KEY_MODIFIER_BITS.meta : KEY_MODIFIER_BITS.ctrl;
    const prepare = mode === 'append'
      ? (this.mac
        ? { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: primary, commands: ['moveToEndOfDocument'] }
        : { key: 'End', code: 'End', windowsVirtualKeyCode: 35, modifiers: primary, commands: ['moveToEndOfDocument'] })
      : { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: primary, commands: ['selectAll'] };
    let prepareDownSent = false;
    try {
      await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...prepare }, control);
      prepareDownSent = true;
    } finally {
      if (prepareDownSent) {
        try {
          const { commands: _commands, ...up } = prepare;
          await this.cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...up }, control);
        } catch (error) {
          Logger.debug('InputDispatcher', 'keyUp cleanup skipped', error);
        }
      }
    }
  }

  private async cancelStuckEditorPasteProgress(tabId: number): Promise<boolean> {
    if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript) return false;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: (): boolean => {
          interface EditorNode {
            getBoundingClientRect?: () => { width: number; height: number };
            click?: () => void;
            focus?: () => void;
          }
          interface EditorDoc {
            querySelector?: (sel: string) => EditorNode | null;
          }
          interface EditorGlobal {
            document?: EditorDoc | null;
          }
          const isEditorGlobal = (g: EditorGlobal | typeof globalThis): g is EditorGlobal => 'document' in g;
          const page: EditorGlobal | typeof globalThis = globalThis;
          if (!isEditorGlobal(page) || !page.document?.querySelector) return false;
          const widget = page.document.querySelector('.monaco-editor .inline-progress-widget');
          if (!widget || typeof widget.click !== 'function') return false;
          const rect = typeof widget.getBoundingClientRect === 'function' ? widget.getBoundingClientRect() : null;
          if (!rect || rect.width <= 0 || rect.height <= 0) return false;
          widget.click();
          const ta = page.document.querySelector('.monaco-editor textarea.inputarea');
          if (ta && typeof ta.focus === 'function') ta.focus();
          return true;
        }
      });
      return Boolean(results && results[0] && results[0].result === true);
    } catch {
      return false;
    }
  }

  private async focusActiveEditor(tabId: number): Promise<void> {
    if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: (): void => {
          interface FocusNode {
            focus?: () => void;
          }
          interface FocusDoc {
            querySelector?: (sel: string) => FocusNode | null;
          }
          interface FocusGlobal {
            document?: FocusDoc | null;
          }
          const isFocusGlobal = (g: FocusGlobal | typeof globalThis): g is FocusGlobal => 'document' in g;
          const page: FocusGlobal | typeof globalThis = globalThis;
          if (!isFocusGlobal(page) || !page.document?.querySelector) return;
          const ta = page.document.querySelector('.monaco-editor textarea.inputarea');
          if (ta && typeof ta.focus === 'function') ta.focus();
        }
      });
    } catch {
      return;
    }
  }

  private async dispatchMainWorldPaste(tabId: number, text: string): Promise<boolean> {
    if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript) return false;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [text],
        func: async (pasteText: string): Promise<boolean> => {
          try {
            type PasteEvent = Event;
            interface PasteElement {
              shadowRoot?: { activeElement?: PasteElement | null } | null;
              tagName?: string;
              contentDocument?: { activeElement?: PasteElement | null } | null;
              dispatchEvent(ev: PasteEvent): boolean;
            }
            interface ClipboardCtor {
              new (type: string, init: { bubbles: boolean; cancelable: boolean; composed: boolean }): PasteEvent;
            }
            interface ClipboardObject {
              read?: () => void;
              readText?: () => void;
            }
            interface PastePageGlobal {
              document?: { activeElement?: PasteElement | null } | null;
              ClipboardEvent?: ClipboardCtor;
              navigator?: { clipboard?: ClipboardObject };
              setTimeout?: (cb: () => void, ms: number) => void;
            }
            const isPastePage = (g: PastePageGlobal | typeof globalThis): g is PastePageGlobal =>
              'document' in g;
            const page: PastePageGlobal | typeof globalThis = globalThis;
            if (!isPastePage(page)) return false;
            const doc = page.document;
            let el: PasteElement | null | undefined = doc ? doc.activeElement : null;
            while (el) {
              if (el.shadowRoot && el.shadowRoot.activeElement) {
                el = el.shadowRoot.activeElement;
                continue;
              }
              if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el.contentDocument && el.contentDocument.activeElement) {
                el = el.contentDocument.activeElement;
                continue;
              }
              break;
            }
            const CE = page.ClipboardEvent;
            if (!el || typeof CE !== 'function') return false;
            const clip = {
              types: ['text/plain'],
              files: [],
              items: [{
                kind: 'string',
                type: 'text/plain',
                getAsFile: () => null,
                webkitGetAsEntry: () => null,
                getAsString: (cb: (val: string) => void) => {
                  if (typeof cb === 'function') cb(pasteText);
                }
              }],
              getData: (mime: string) => {
                const k = String(mime || '').toLowerCase();
                return k === 'text/plain' || k === 'text' ? pasteText : '';
              }
            };
            const cbObj = page.navigator && page.navigator.clipboard;
            const hadRead = Boolean(cbObj && Object.hasOwn(cbObj, 'read'));
            const hadReadText = Boolean(cbObj && Object.hasOwn(cbObj, 'readText'));
            const origRead = hadRead && cbObj ? Object.getOwnPropertyDescriptor(cbObj, 'read') : null;
            const origReadText = hadReadText && cbObj ? Object.getOwnPropertyDescriptor(cbObj, 'readText') : null;
            let patched = false;
            if (cbObj) {
              try {
                Object.defineProperty(cbObj, 'read', { value: () => Promise.resolve([]), configurable: true, writable: true });
                Object.defineProperty(cbObj, 'readText', { value: () => Promise.resolve(pasteText), configurable: true, writable: true });
                patched = true;
              } catch {
                patched = false;
              }
            }
            try {
              const ev = new CE('paste', { bubbles: true, cancelable: true, composed: true });
              Object.defineProperty(ev, 'clipboardData', { value: clip, configurable: true });
              el.dispatchEvent(ev);
              if (ev.defaultPrevented === true) {
                for (let i = 0; i < 10; i++) await Promise.resolve();
                const timerFn = page.setTimeout;
                if (typeof timerFn === 'function') {
                  try {
                    await new Promise<void>((resolve) => {
                      timerFn(resolve, 25);
                    });
                  } catch {
                    return true;
                  }
                }
                return true;
              }
              return false;
            } finally {
              if (patched && cbObj) {
                const resetClipboardProp = (obj: ClipboardObject, prop: 'read' | 'readText'): void => {
                  delete obj[prop];
                };
                try {
                  if (hadRead && origRead) Object.defineProperty(cbObj, 'read', origRead);
                  else resetClipboardProp(cbObj, 'read');
                  if (hadReadText && origReadText) Object.defineProperty(cbObj, 'readText', origReadText);
                  else resetClipboardProp(cbObj, 'readText');
                } catch {
                  patched = false;
                }
              }
            }
          } catch {
            return false;
          }
        }
      });
      return Boolean(results && results[0] && results[0].result === true);
    } catch {
      return false;
    }
  }

  private sendToTab<T>(tabId: number, message: JsonObject): Promise<T> {
    return new Promise((resolve, reject) => {
      if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.sendMessage) {
        reject(new Error('chrome.tabs.sendMessage is not available.'));
        return;
      }
      const timer = setTimeout(() => reject(new Error(answerDeadlineText(this.tabAnswerMs))), this.tabAnswerMs);
      try {
        chrome.tabs.sendMessage(tabId, message, TOP_FRAME, (response: T) => {
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}

export const inputDispatcher = new InputDispatcher();
