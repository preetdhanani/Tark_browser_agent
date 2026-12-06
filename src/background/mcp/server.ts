import { takeSnapshot } from '../browser/snapshot.ts';
import { TOP_FRAME, FRAME_ANSWER_MS, chromeFramePort, frameIdAtPath, readFrameTextsDetailed, type FramePort } from '../browser/frames.ts';
import { raceTimeout } from '../timing.ts';
import { executeAction, LOAD_COMPLETE_MAX_MS, SETTLE_QUIET_MAX_MS, tabGoneText } from '../browser/execute.ts';
import { describeRestrictedUrl } from '../browser/tabs.ts';
import { MAX_GROUP_TABS } from '../browser/tabSession.ts';
import { cdp } from '../browser/cdp.ts';
import { captureScreenshot, ScreenshotError, chromePagePort, type ScreenshotDeps } from '../browser/screenshot.ts';
import { checkFrame, imageToViewport, isInsideFrame, makeFrame, outOfFrameMessage, type CoordinateFrame } from '../browser/screenshotFrame.ts';
import { Logger } from '../../shared/logger.ts';
import { toPicturePixels, type CoordinateSpace } from '../llm/coordinates.ts';
import { frameSubmitRefusal, isSpaceActivationControl, resolveKey } from '../browser/input.ts';
import type { ExecResult, RunRuntime } from '../runner/runtimeRegistry.ts';
import type { EffectDetail } from '../types.ts';
import { RESEARCH_TOOL_NAMES, TOOL_MAP, TOOL_NAMES } from './tools.ts';
import { sourceOf, untrustedTitle, wrapUntrusted } from './untrusted.ts';
import { finishOutcomeOf, type FinishOutcome } from './historyEntries.ts';
import { webSearch } from '../research/search.ts';
import { fetchUrl } from '../research/fetchText.ts';
import { Storage, normalizeResearch } from '../../shared/storage.ts';
import { MASKED_FIELD_KINDS } from '../../shared/maskedFields.ts';
import type { ActionConfirmationRequest } from '../runner/runtimeRegistry.ts';

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  data: string;
  mediaType: 'image/jpeg' | 'image/png';
  imageId: string;
  imageWidth: number;
  imageHeight: number;
  tabId?: number;
  url?: string;
}

export interface CallToolResult {
  content: Array<TextContent | ImageContent>;
  isError?: boolean;
}

export interface ToolOutcome {
  text: string;
  image?: ImageContent;
  table?: { columns: string[]; rows: string[][] };
  outcome?: FinishOutcome;
  isError?: boolean;
  label?: string;
}

export const PICTURE_KEEP = 8;

export function coordinateClickRefusal(args: Record<string, any>): string | null {
  const hasX = args?.x !== undefined && args?.x !== null;
  const hasY = args?.y !== undefined && args?.y !== null;
  const hasId = args?.element_id !== undefined && args?.element_id !== null;
  if (hasId) return null;
  if (hasX && hasY) return null;
  if (hasX || hasY) {
    return 'Error: a coordinate click needs both x and y. Give both, or use element_id from get_page_elements or find.';
  }
  return 'Error: click needs either an element_id from get_page_elements or find, or both x and y read off a take_screenshot picture.';
}

export { BOT_CHECK_PATTERN, MASKED_TYPE_REFUSAL, MASKED_CLICK_REFUSAL } from '../../shared/safetyPatterns.ts';
import { BOT_CHECK_PATTERN, HIGH_RISK_ACTION_PATTERN, MASKED_TYPE_REFUSAL, MASKED_CLICK_REFUSAL } from '../../shared/safetyPatterns.ts';

export function botCheckRefusal(elementId: unknown, label: string): string {
  return `Refused: element [${elementId}] is a bot check (${label.trim().slice(0, 80)}). Tark never clicks or solves bot checks or CAPTCHAs. Call finish now and tell the user the page is behind a bot check that a person has to pass.`;
}

export function botCheckPointRefusal(what: string): string {
  return `Refused: that point is on a bot check (${what.trim().slice(0, 80)}). Tark never clicks or solves bot checks or CAPTCHAs. Call finish now and tell the user the page is behind a bot check that a person has to pass.`;
}

export const CONFIRM_DECLINED_TEXT = 'Refused: the user declined this action. Do not try to work around the decision, and do not repeat it. Say what you could not do and finish, or take a different path that needs no such action.';

export const FINISH_TABLE_ERROR = 'Error: finish needs table as {"columns": ["Header"], "rows": [["cell"]]}: columns a list of header strings, rows a list of rows where every cell is a string. Call finish again with the same answer and the table in that shape, or without table.';

export function finishTableOf(table: unknown): { columns: string[]; rows: string[][] } | null | string {
  if (table === undefined || table === null) return null;
  const t = table as any;
  const ok = typeof table === 'object' && !Array.isArray(table)
    && Array.isArray(t.columns) && t.columns.length > 0 && t.columns.every((c: unknown) => typeof c === 'string')
    && Array.isArray(t.rows) && t.rows.every((row: unknown) => Array.isArray(row) && row.every((cell: unknown) => typeof cell === 'string'));
  if (!ok) return FINISH_TABLE_ERROR;
  return { columns: t.columns, rows: t.rows };
}

export interface ElementSecurity {
  tag?: string;
  type?: string;
  role?: string;
  fieldKind?: string;
  isSubmitControl?: boolean;
  formTarget?: { formActionHost?: string; formMethod?: 'get' };
  formHasMaskedField?: boolean;
  formSubmitLabel?: string;
  label?: string;
  text?: string;
}

interface FocusSecurityResponse extends ElementSecurity {
  success?: boolean;
  hasFocus?: boolean;
}

interface PointFrameRouteResponse {
  path?: string;
  offset?: { left?: number; top?: number };
  point?: { x: number; y: number };
}

interface PointMessageResponse {
  success?: boolean;
  error?: string;
  what?: string;
  interactive?: boolean;
  fieldKind?: string;
  isSubmitControl?: boolean;
  formTarget?: { formActionHost?: string; formMethod?: 'get' };
  formHasMaskedField?: boolean;
  frame?: PointFrameRouteResponse;
  frameUnresolvable?: boolean;
  snapped?: { x?: number; y?: number; distance?: number; what?: string };
}

export interface SensitiveActionDecision {
  refuse?: string;
  confirm?: { variant: 'purchase' | 'submit'; actionSummary: string; reason: string };
}

const GATE_REASON = 'This action can submit a form, start a payment or change account data. Tark asks you before it acts.';

export function sensitiveActionDecision(input: {
  tool: 'click' | 'type' | 'press_key';
  sec: ElementSecurity | null | undefined;
  label?: string;
  submitting?: boolean;
  requiresApproval?: boolean;
}): SensitiveActionDecision {
  const sec = input.sec ?? null;
  if (sec?.fieldKind && MASKED_FIELD_KINDS.has(sec.fieldKind)) {
    return { refuse: input.tool === 'type' ? MASKED_TYPE_REFUSAL : MASKED_CLICK_REFUSAL };
  }
  const name = `${input.label || ''} ${sec?.label || ''} ${sec?.text || ''}`.trim();
  const summaryTarget = sec?.label || sec?.text || input.label || 'the element';
  const verb = input.tool === 'type' ? 'Type into' : input.tool === 'press_key' ? 'Press key on' : 'Click';
  const confirm = (variant: 'purchase' | 'submit', actionSummary: string): SensitiveActionDecision =>
    ({ confirm: { variant, actionSummary, reason: GATE_REASON } });
  if (input.requiresApproval) {
    return confirm('submit', `${verb} ${summaryTarget}`);
  }
  if (HIGH_RISK_ACTION_PATTERN.test(name)) {
    const money = /\b(pay|purchase|buy now|checkout|place order|submit order|transfer)\b/i.test(name);
    return confirm(money ? 'purchase' : 'submit', `${verb} ${summaryTarget}`);
  }
  const submitting = (input.tool === 'type' || input.tool === 'press_key') && input.submitting === true;
  const submitLabel = String(sec?.formSubmitLabel || '');
  const implicitSubmitIsHighRisk = submitting && Boolean(submitLabel) && HIGH_RISK_ACTION_PATTERN.test(submitLabel);
  const riskyForm = Boolean(sec?.isSubmitControl || submitting)
    && Boolean(sec && (sec.formHasMaskedField || sec.formTarget?.formActionHost || implicitSubmitIsHighRisk));
  if (riskyForm) {
    const money = implicitSubmitIsHighRisk && /\b(pay|purchase|buy now|checkout|place order|submit order|transfer)\b/i.test(submitLabel);
    return confirm(money ? 'purchase' : 'submit', `${verb} ${summaryTarget}${submitting ? ' and submit the form' : ''}`);
  }
  return {};
}

export function linkNotOpenedNote(elementLine: string): string {
  const path = /\(.*?\bhref="([^"]+)"/.exec(elementLine)?.[1];
  return path
    ? `\nNote: the link did not open its page (${path}) in this tab: it may have opened in a new tab, or something may be blocking clicks, such as a cookie or consent banner. Answer a banner first if there is one, or navigate to the link's address.`
    : '';
}

export const LARGE_TEXT_CHANGE_CHARS = 300;

export const ACTION_SCREENSHOT_MIN_CHARS = 30;

export const OBSERVATION_PREFIX = 'Observation:';

export const SAME_PICTURE_NOTE = 'Same picture as your last screenshot.';

export const SAME_TEXT_NOTE = 'Same text as your last read.';

function quoted(text: string, max = 120): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return `"${t.length > max ? `${t.slice(0, max - 1)}…` : t}"`;
}

export function observationLine(detail: EffectDetail | undefined | null, urlAfter?: string): string {
  if (!detail) {
    return urlAfter
      ? `${OBSERVATION_PREFIX} url now ${urlAfter}; the rest is unknown (the page did not answer)`
      : `${OBSERVATION_PREFIX} unknown (the page did not answer the effect probe)`;
  }
  const urlChanged = urlAfter ? true : detail.urlChanged;
  const url = urlAfter || detail.url;
  if (!detail.base) {
    return `${OBSERVATION_PREFIX} url ${urlChanged === false ? 'unchanged' : `now ${url}`}; a new page loaded, so what changed in view is unknown`;
  }
  const focus = detail.focus;
  const caret = focus && focus.editable && typeof focus.caretLine === 'string' && !isRedactedFieldText(focus.caretLine)
    ? `, caret line ${quoted(focus.caretLine)}`
    : '';
  const containerMoved = detail.container && typeof detail.container.moved === 'number' && detail.container.moved !== 0;
  const quiet = detail.textChanged === false && detail.focusChanged === false && detail.scrollChanged === false
    && !containerMoved && urlChanged === false;
  if (quiet) return `${OBSERVATION_PREFIX} nothing in view changed; focus unchanged${caret}; url unchanged`;

  const parts: string[] = [];
  if (detail.focusChanged === null) parts.push('focus unknown');
  else if (!focus) parts.push(detail.focusChanged ? 'focus left the element (nothing focused)' : 'nothing focused');
  else parts.push(`${detail.focusChanged ? 'focus moved to' : 'focus still on'} ${quoted(focus.label, 80)}${caret}`);

  if (detail.textChanged === null) parts.push('text in view unknown');
  else if (!detail.textChanged) parts.push('text in view unchanged');
  else {
    const diff = [detail.added ? `+${quoted(detail.added, 400)}` : '', detail.removed ? `-${quoted(detail.removed, 400)}` : ''].filter(Boolean).join(' ');
    parts.push(`text in view changed${diff ? ` (${diff})` : ''}`);
  }

  if (detail.scrollChanged) parts.push(`page scrolled to x=${detail.scroll.x}, y=${detail.scroll.y}`);
  if (containerMoved) parts.push(`${quoted(detail.container!.label, 60)} scrolled ${detail.container!.moved! > 0 ? 'down' : 'up'} ${Math.abs(detail.container!.moved!)}px (now at ${detail.container!.top})`);
  if (detail.scrollChanged === false && !containerMoved) parts.push('scroll unchanged');
  else if (detail.scrollChanged === null) parts.push('scroll unknown');

  parts.push(urlChanged === null ? 'url unknown' : urlChanged ? `url now ${url}` : 'url unchanged');
  return `${OBSERVATION_PREFIX} ${parts.join('; ')}`;
}

export function isLargeChange(detail: EffectDetail | undefined | null): boolean {
  return !!detail && detail.base && detail.textChanged === true && detail.changedChars >= LARGE_TEXT_CHANGE_CHARS;
}

export function shouldAttachActionScreenshot(
  detail: EffectDetail | undefined | null,
  urlAfter?: string,
  urlChanged?: boolean
): boolean {
  if (Boolean(urlAfter) || urlChanged === true || detail?.urlChanged === true) return true;
  if (!detail) return false;
  if (!detail.base) return true;
  if (detail.textChanged === true && detail.changedChars >= ACTION_SCREENSHOT_MIN_CHARS) return true;
  if (detail.scrollChanged === true) return true;
  return Boolean(detail.container && typeof detail.container.moved === 'number' && detail.container.moved !== 0);
}

export const REDACTED_FIELD_MARKER = '[REDACTED: populated]';

export function isRedactedFieldText(text: unknown): boolean {
  return typeof text === 'string' && text.startsWith('[REDACTED');
}

export function fieldReadBack(fieldText: string | null | undefined, typed: string): string {
  if (isRedactedFieldText(fieldText)) {
    return '\nThis is a sensitive field (a password, card or one-time code field), so Tark does not read its content back. The field holds a value.';
  }
  if (typeof fieldText !== 'string') return '\nThe field could not be read back, so it is not known what it holds now.';
  const norm = (t: string) => t.replace(/\s+/g, ' ').trim();
  if (typed.includes('\n')) {
    const fLines = fieldText.split('\n').map((l) => l.replace(/\u00a0/g, ' '));
    const nonEmptyField = fLines.filter((l) => l.trim() !== '');
    const nonEmptyTyped = typed.split('\n').filter((l) => l.trim() !== '');
    const previewLines = nonEmptyField.length <= 3
      ? nonEmptyField.map((l) => l.trim())
      : [nonEmptyField[0].trim(), nonEmptyField[1].trim(), '...', nonEmptyField[nonEmptyField.length - 1].trim()];
    const head = previewLines.join(' | ').slice(0, 160);
    const normField = norm(fieldText);
    const normTyped = norm(typed);
    const headTyped = nonEmptyTyped.slice(0, Math.min(nonEmptyTyped.length, 4)).map(norm).join(' ');
    const tailTyped = nonEmptyTyped.slice(-2).map(norm).join(' ');
    const holds = !normTyped
      || normField.includes(normTyped.slice(0, 1000))
      || (Boolean(headTyped) && normField.includes(headTyped))
      || (Boolean(tailTyped) && normField.includes(tailTyped));
    const maxIndent = (lines: string[]) => lines.reduce((m, l) => Math.max(m, (/^[ \t]*/.exec(l)?.[0] || '').length), 0);
    const maxFieldIndent = maxIndent(nonEmptyField);
    const maxTypedIndent = maxIndent(nonEmptyTyped);
    const indentWarn = maxFieldIndent > maxTypedIndent + 16 && maxFieldIndent >= 24
      ? `\nNote: editor indentation grew unexpectedly (up to ${maxFieldIndent} spaces). Check the code formatting.`
      : '';
    return `\nField now starts with: "${head}"${holds ? '' : '\nNote: the field does not contain the text you typed: the page may have refused or changed it.'}${indentWarn}`;
  }
  const head = fieldText.replace(/\s+/g, ' ').trim().slice(0, 120);
  const want = norm(typed);
  const holds = !want || norm(fieldText).includes(want.slice(0, 1000));
  return `\nField now starts with: "${head}"${holds ? '' : '\nNote: the field does not contain the text you typed: the page may have refused or changed it.'}`;
}

export const EDITOR_LINES_NOTE = 'Note: a code editor here draws only the lines near the view (editor may hide off-screen lines). Scroll it into view to read the rest.';

export function normalizeElementId(args: any): any {
  if (!args || typeof args !== 'object' || !('element_id' in args)) return args;
  const raw = args.element_id;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  const { element_id: _dropped, ...rest } = args;
  return Number.isInteger(n) && n >= 1 ? { ...rest, element_id: n } : rest;
}

export function readPagePart(raw: unknown): number | null {
  if (raw === undefined || raw === null) return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function parseTabId(raw: number | string | null | undefined): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function cleanTabText(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

export interface ScrollMeasurement {
  moved: number;
  label: string;
  direction?: 'up' | 'down' | 'top' | 'bottom';
  top: number;
  max: number;
  atTop: boolean;
  atBottom: boolean;
  fallback?: boolean;
  grew?: boolean;
}

export function scrollResultText(direction: 'up' | 'down' | 'top' | 'bottom', m: ScrollMeasurement | null | undefined): string {
  if (!m || typeof m.moved !== 'number') return `Scrolled ${direction}, but the page did not say how far, so whether anything moved is unknown.`;
  const label = m.label || 'the page';
  const goingDown = direction === 'down' || direction === 'bottom';
  if (m.moved === 0) {
    const edge = goingDown ? m.atBottom : m.atTop;
    return edge
      ? `Did not move: already at the ${goingDown ? 'bottom' : 'top'} of ${label}.`
      : `Did not move: ${label} did not scroll. Give scroll an element_id inside the area you want to move, or x and y on it from a screenshot.`;
  }
  const where = goingDown && m.grew ? ', and more content loaded below' : m.atBottom ? ', the bottom' : m.atTop ? ', the top' : '';
  const how = m.fallback ? ' (the mouse wheel did not move it, so it was scrolled directly)' : '';
  return `Scrolled ${label} ${m.moved > 0 ? 'down' : 'up'} ${Math.abs(m.moved)}px, now at ${m.top} of ${m.max}px${where}${how}.`;
}

function textHash(text: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return `${h.toString(16)}:${text.length}`;
}

function elementLinesById(elementsText: string): Map<number, string> {
  const lines = new Map<number, string>();
  for (const line of String(elementsText || '').split('\n')) {
    const match = line.match(/^\s*\[(\d+)\]/);
    if (match) lines.set(Number(match[1]), line);
  }
  return lines;
}

export class TarkMCPServer {
  private runtime: RunRuntime | null = null;
  private elementLines = new Map<number, Map<number, string>>();
  private frames = new Map<number, CoordinateFrame>();
  private visionUnavailable = false;
  private screenshotDeps: ((tabId: number) => ScreenshotDeps) | null = null;
  private framePort: FramePort = chromeFramePort();
  private mintedImages = 0;
  private images = new Map<string, { data: string; mediaType: string; tabId: number }>();
  private pinnedImageId: string | null = null;

  setRuntime(runtime: RunRuntime) {
    this.runtime = runtime;
  }

  setFramePort(port: FramePort | null) {
    this.framePort = port ?? chromeFramePort();
  }

  setScreenshotDeps(factory: ((tabId: number) => ScreenshotDeps) | null) {
    this.screenshotDeps = factory;
  }

  frameFor(tabId: number): CoordinateFrame | null {
    return this.frames.get(tabId) ?? null;
  }

  getScreenshot(imageId: string): { data: string; mediaType: string } | null {
    const held = this.images.get(String(imageId || ''));
    return held ? { data: held.data, mediaType: held.mediaType } : null;
  }

  pinScreenshot(imageId: string): void {
    this.pinnedImageId = imageId ? String(imageId) : null;
    this.pruneImages();
  }

  private pruneImages(): void {
    const limit = this.pinnedImageId && this.images.has(this.pinnedImageId) ? PICTURE_KEEP + 1 : PICTURE_KEEP;
    while (this.images.size > limit) {
      let victim: string | undefined;
      for (const id of this.images.keys()) {
        if (id !== this.pinnedImageId) {
          victim = id;
          break;
        }
      }
      if (victim === undefined) break;
      this.images.delete(victim);
    }
  }

  setVisionUnavailable(): void {
    this.visionUnavailable = true;
  }

  isVisionUnavailable(): boolean {
    return this.visionUnavailable;
  }

  elementLabel(tabId: number | null | undefined, elementId: unknown): string {
    if (typeof tabId !== 'number' || elementId === undefined || elementId === null) return '';
    return this.elementLines.get(tabId)?.get(Number(elementId)) || '';
  }

  private researchFetch: typeof fetch | null = null;

  setResearchFetch(fetchImpl: typeof fetch | null) {
    this.researchFetch = fetchImpl;
  }

  async elementSecurity(tabId: number, elementId: unknown): Promise<ElementSecurity | null> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) return null;
    const gateBlind = (why: string, level: 'warn' | 'info' = 'warn') =>
      Logger[level]('MCP Server', `The security gate could not read the risk facts of element [${String(elementId)}] (${why}), so it judged the action on the element line alone.`);
    try {
      const response: any = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 3000);
        try {
          const docId = this.docIds.get(tabId);
          chrome.tabs.sendMessage(tabId, { action: 'ELEMENT_SECURITY', payload: { element_id: elementId, ...(docId ? { docId } : {}) } }, TOP_FRAME, (resp: any) => {
            clearTimeout(timer);
            resolve(chrome.runtime?.lastError ? null : resp ?? null);
          });
        } catch (_) {
          clearTimeout(timer);
          resolve(null);
        }
      });
      if (!response) {
        gateBlind('the page did not answer in time');
        return null;
      }
      if (response.success === false) {
        gateBlind(String(response.error || 'the element is gone'), 'info');
        return null;
      }
      return response as ElementSecurity;
    } catch (err: any) {
      gateBlind(String(err?.message || 'the ask failed'));
      return null;
    }
  }

  private async requestConfirmation(req: ActionConfirmationRequest): Promise<boolean> {
    const ask = this.runtime?.requestActionConfirmation;
    if (!ask) {
      Logger.warn('MCP Server', `A sensitive action (${req.toolName}) needs user confirmation, but no confirmation channel is connected: the action was refused.`);
      return false;
    }
    try {
      return await ask(req);
    } catch (err: any) {
      Logger.warn('MCP Server', 'The confirmation ask failed; the action was refused.', err);
      return false;
    }
  }

  private originApproved(origin: string): boolean {
    if (!origin) return false;
    try {
      return this.runtime?.isOriginApproved?.(origin) === true;
    } catch (_) {
      return false;
    }
  }

  async focusSecurity(tabId: number): Promise<ElementSecurity | null> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) return null;
    try {
      const response = await raceTimeout<FocusSecurityResponse | null>(
        3000,
        undefined,
        (finish) => {
          chrome.tabs.sendMessage(tabId, { action: 'FOCUS_SECURITY' }, TOP_FRAME, (resp: FocusSecurityResponse | undefined) => {
            finish(chrome.runtime?.lastError ? null : resp ?? null);
          });
        },
        () => new Error('timeout')
      );
      if (!response || response.success !== true || response.hasFocus === false) return null;
      return response;
    } catch (_) {
      return null;
    }
  }

  private async gateElementAction(
    tabId: number,
    tool: 'click' | 'type',
    args: Record<string, any>,
    label: string
  ): Promise<string | null> {
    const sec = await this.elementSecurity(tabId, args.element_id);
    const decision = sensitiveActionDecision({
      tool,
      sec,
      label,
      submitting: tool === 'type' && Boolean(args.submit),
      requiresApproval: TOOL_MAP.get(tool)?.requires_approval === true,
    });
    if (decision.refuse) return decision.refuse;
    if (decision.confirm) {
      const info = await (this.runtime?.browser.tabInfo(tabId).catch(() => null));
      const pageUrl = info?.url || '';
      let targetOrigin = '';
      try { targetOrigin = pageUrl ? new URL(pageUrl).origin : ''; } catch (_) { targetOrigin = ''; }
      if (!this.originApproved(targetOrigin)) {
        const approved = await this.requestConfirmation({
          id: '',
          toolName: tool,
          serializedArgs: JSON.stringify(args),
          tabId,
          frameUrl: pageUrl,
          targetOrigin,
          elementId: Number(args.element_id) || undefined,
          elementLabel: sec?.label || label || undefined,
          variant: decision.confirm.variant,
          actionSummary: decision.confirm.actionSummary,
          reason: decision.confirm.reason,
          pageUrl,
          detail: sec?.formTarget?.formActionHost ? { formActionHost: sec.formTarget.formActionHost } : undefined,
        });
        if (!approved) return CONFIRM_DECLINED_TEXT;
      }
    }
    return null;
  }

  async callTool(name: string, args: any, availableTools?: string[]): Promise<ToolOutcome> {
    if (RESEARCH_TOOL_NAMES.has(name)) return await this.research(name, args || {});

    if (!this.runtime) {
      return { text: 'Error: No active browser session', isError: true };
    }

    const tabId = this.runtime.tabs.activeTabId ?? this.runtime.tabs.ownerTabId;

    if (!tabId) {
      return { text: 'Error: No active tab', isError: true };
    }

    const rawId = args && typeof args === 'object' && 'element_id' in args ? args.element_id : undefined;
    const normalized = normalizeElementId(args);
    const isNullLikeId = rawId === undefined || rawId === null || (typeof rawId === 'string' && /^(?:none|null|undefined|)$/i.test(rawId.trim()));
    if (!isNullLikeId && normalized?.element_id === undefined) {
      const hasCoords = normalized?.x !== undefined && normalized?.x !== null && normalized?.y !== undefined && normalized?.y !== null;
      const takesId = name === 'click' || name === 'hover' || name === 'scroll' || name === 'type' || name === 'read_page';
      const allowsCoords = name === 'click' || name === 'hover' || name === 'scroll';
      if (takesId && (!allowsCoords || !hasCoords)) {
        return {
          text: `Error: element_id must be a positive integer from get_page_elements or find, got ${JSON.stringify(rawId)}. Call find or get_page_elements first to get a numeric ID.`,
          isError: true
        };
      }
    }

    try {
      return await this.executeTool(name, normalized, tabId, availableTools);
    } catch (err: any) {
      Logger.error('MCP Server', `Tool ${name} failed`, err);
      return { text: `Error: ${err.message}`, isError: true };
    }
  }

  private async tabInScope(tabId: number, rt: RunRuntime): Promise<boolean> {
    if (typeof rt.browser.isTabInScope !== 'function') return false;
    return await rt.browser.isTabInScope(tabId).catch(() => false);
  }

  private async assertTabAccessible(tabId: number, rt: RunRuntime): Promise<ToolOutcome | null> {
    const info = await rt.browser.tabInfo(tabId).catch(() => null);
    if (!info) return { text: `Error: ${tabGoneText(tabId)}`, isError: true };
    const restricted = describeRestrictedUrl(info.url ?? '');
    if (restricted) return { text: `Error: Refused by security policy: ${restricted}`, isError: true };
    if (!(await this.tabInScope(tabId, rt))) {
      return {
        text: 'Error: Refused by security policy: that tab is outside this run\'s scope (it is not in the run\'s tab sandbox), so no action was sent to it.',
        isError: true
      };
    }
    return null;
  }

  private clearPageCache(tabId: number): void {
    this.elementLines.delete(tabId);
    this.docIds.delete(tabId);
    this.frames.delete(tabId);
  }

  private dropTabState(tabId: number): void {
    this.clearPageCache(tabId);
    this.lastTyped.delete(tabId);
    this.lastTextHash.delete(tabId);
    this.lastShotKey.delete(tabId);
    this.lastObservedTextHash.delete(tabId);
  }

  private async handlePendingChildTab(
    tabId: number,
    rt: RunRuntime,
    message: string
  ): Promise<ToolOutcome | null> {
    const child = rt.consumeChildTab?.() ?? null;
    if (!child) return null;
    const childTabId = await Promise.race([
      child.ready.catch(() => null),
      rt.clock.sleep(1500).then(() => null)
    ]);
    if (!childTabId || childTabId === tabId) return null;
    await rt.browser.waitForTabComplete(childTabId, LOAD_COMPLETE_MAX_MS, { requireNonBlankUrl: true, signal: rt.control.stepSignal?.() }).catch(() => undefined);
    await rt.browser.waitDomQuiet(childTabId, 300, SETTLE_QUIET_MAX_MS).catch(() => undefined);
    const childInfo = await rt.browser.tabInfo(childTabId).catch(() => null);
    if (!childInfo || !(await this.tabInScope(childTabId, rt))) return null;
    rt.tabs.activeTabId = childTabId;
    const arrived = await this.arrivedPageText(childTabId, rt);
    const url = cleanTabText(childInfo.url || '');
    const title = untrustedTitle(url, cleanTabText(childInfo.title) || 'Untitled');
    const dialogs = this.dialogNote(tabId);
    const openCount = rt.tabs.sessionTabs?.size ?? 0;
    const sprawlNote = openCount >= 3
      ? `\nNote: ${openCount} tabs are now open in this Tark group. Close finished temporary tabs with close_tab, or reuse one temporary tab with navigate.`
      : '';
    const out: ToolOutcome = {
      text: `${message}\nOpened new tab [${childTabId}] (${url}) and switched active tab to [${childTabId}] (previous tab [${tabId}] is still open).\nTitle:\n${title}${arrived}${dialogs}${sprawlNote}\n${OBSERVATION_PREFIX} switched to new tab [${childTabId}] (${url})`
    };
    return await this.attachFreshScreenshot(childTabId, out, '\nA fresh screenshot of this tab is attached.', this.backgroundTabNote(childTabId));
  }

  private async afterInteractiveAction(
    tabId: number,
    rt: RunRuntime,
    message: string,
    exec: ExecResult | undefined,
    noNavNote = '',
    attachScreenshot = true
  ): Promise<ToolOutcome> {
    const childOut = await this.handlePendingChildTab(tabId, rt, message);
    if (childOut) return childOut;
    if (exec?.effect === 'url_changed') {
      this.clearPageCache(tabId);
      const arrived = await this.arrivedPageText(tabId, rt);
      return await this.observed(tabId, `${message}${arrived}`, exec, true);
    }
    return await this.observed(tabId, `${message}${noNavNote}`, exec, attachScreenshot);
  }

  private async executeTool(name: string, args: any, tabId: number, availableTools?: string[]): Promise<ToolOutcome> {
    const rt = this.runtime!;
    if (name !== 'type' && name !== 'click') this.lastTyped.delete(tabId);

    switch (name) {
      case 'read_page': {
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        const part = readPagePart(args?.part);
        if (part === null) return { text: `Error: part must be a whole number from 1 up, got ${JSON.stringify(args?.part)}.`, isError: true };
        const hasId = args?.element_id !== undefined && args?.element_id !== null;
        const frameRead = hasId ? { texts: [], timedOutCount: 0 } : await readFrameTextsDetailed(tabId).catch(() => ({ texts: [], timedOutCount: 0 }));
        const frames = frameRead.texts;
        const rawMaxChars = Number(args?.max_chars);
        const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0 ? Math.min(24000, Math.max(500, Math.floor(rawMaxChars))) : undefined;
        const outcome = await this.run(tabId, { action: 'read_page', part, ...(maxChars !== undefined ? { max_chars: maxChars } : {}), ...(hasId ? { element_id: args.element_id } : {}), ...(frames.length ? { frames } : {}) }, rt);
        if (!outcome.ok) return outcome.result;
        const read: any = outcome.exec?.result || {};
        const text = typeof read.pageText === 'string' && read.pageText ? read.pageText : '(no text)';
        const body = typeof read.links === 'string' && read.links ? `${text}\n\n${read.links}` : text;
        const editorNote = read.hidesLines ? `\n${EDITOR_LINES_NOTE}` : '';
        const frameTimeoutNote = frameRead.timedOutCount > 0
          ? `\nNote: ${frameRead.timedOutCount} embedded frame${frameRead.timedOutCount === 1 ? '' : 's'} timed out while reading text.`
          : '';
        const head = `${hasId ? `Text of element [${args.element_id}]` : 'Page text'} (${read.note || `part ${part}`}):${editorNote}${frameTimeoutNote}`;
        const url = (await rt.browser.tabInfo(tabId).catch(() => null))?.url || '';
        const hash = textHash(`${url}\n${hasId ? args.element_id : ''}\n${part}\n${body}`);
        const same = this.lastTextHash.get(tabId) === hash;
        this.lastTextHash.set(tabId, hash);
        return { text: `${same ? `${SAME_TEXT_NOTE}\n` : ''}${head}\n${wrapUntrusted(sourceOf(url), body)}` };
      }

      case 'get_page_elements': {
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        const prevDocId = this.docIds.get(tabId);
        const prevLines = this.elementLines.get(tabId);
        const snapshot = await takeSnapshot(tabId, { showBadges: false, maxElements: 100 }, {
          isTabInScope: (id) => this.tabInScope(id, rt),
          sleep: (ms) => rt.clock.sleep(ms),
          signal: rt.control.stepSignal?.()
        });
        const nextLines = elementLinesById(snapshot.elementsText || '');
        if (prevLines && prevDocId && snapshot.docId && prevDocId === snapshot.docId && Array.isArray(snapshot.refs)) {
          for (const [id, line] of prevLines) {
            if (!nextLines.has(id) && snapshot.refs.includes(id)) nextLines.set(id, line);
          }
        }
        this.elementLines.set(tabId, nextLines);
        if (snapshot.docId) this.docIds.set(tabId, snapshot.docId);
        return { text: snapshot.elementsText || '(no interactive elements found)' };
      }

      case 'find': {
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        const query = String(args?.query ?? '').trim();
        if (!query) return { text: 'Error: find needs a query: the plain words to look for, such as "next page".', isError: true };
        const outcome = await this.run(tabId, { action: 'find_element', query }, rt);
        if (!outcome.ok) return outcome.result;
        const found: any = outcome.exec?.result || {};
        if (typeof found.docId === 'string' && found.docId) this.docIds.set(tabId, found.docId);
        const known = this.elementLines.get(tabId) ?? new Map<number, string>();
        for (const m of Array.isArray(found.matches) ? found.matches : []) {
          if (Number.isFinite(Number(m?.id)) && typeof m?.line === 'string') known.set(Number(m.id), m.line);
        }
        this.elementLines.set(tabId, known);
        return { text: outcome.exec?.message || `No element on this page matches "${query}".` };
      }

      case 'take_screenshot': {
        return await this.takeScreenshot(tabId);
      }

      case 'click': {
        const refusal = coordinateClickRefusal(args);
        if (refusal) return { text: refusal, isError: true };
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        const button = args?.button === 'right' ? 'right' : 'left';
        const clickCount = Number.isInteger(args?.click_count) && args.click_count >= 1 && args.click_count <= 3 ? args.click_count : 1;
        if (args?.element_id === undefined || args?.element_id === null) {
          return await this.clickAtCoordinates(tabId, args, rt);
        }
        const target = this.elementLines.get(tabId)?.get(Number(args.element_id)) || '';
        if (BOT_CHECK_PATTERN.test(target)) return { text: botCheckRefusal(args.element_id, target), isError: true };
        const gateRefusal = await this.gateElementAction(tabId, 'click', args, target);
        if (gateRefusal) return { text: `Error: ${gateRefusal}`, isError: true };
        const outcome = await this.run(tabId, {
          action: 'click',
          element_id: args.element_id,
          ...(button !== 'left' ? { button } : {}),
          ...(clickCount !== 1 ? { click_count: clickCount } : {})
        }, rt);
        if (!outcome.ok) return outcome.result;
        this.lastTyped.delete(tabId);
        const verb = button === 'right' ? 'Right-clicked' : clickCount === 2 ? 'Double-clicked' : clickCount === 3 ? 'Triple-clicked' : 'Clicked';
        return await this.afterInteractiveAction(
          tabId,
          rt,
          `${verb} element [${args.element_id}]${args.reason ? `: ${args.reason}` : ''}`,
          outcome.exec,
          button === 'left' ? linkNotOpenedNote(target) : ''
        );
      }

      case 'hover': {
        const refusal = coordinateClickRefusal(args);
        if (refusal) return { text: refusal, isError: true };
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        if (args?.element_id === undefined || args?.element_id === null) {
          return await this.hoverAtCoordinates(tabId, args, rt);
        }
        const target = this.elementLines.get(tabId)?.get(Number(args.element_id)) || '';
        if (BOT_CHECK_PATTERN.test(target)) return { text: botCheckRefusal(args.element_id, target), isError: true };
        const outcome = await this.run(tabId, { action: 'hover', element_id: args.element_id }, rt);
        if (!outcome.ok) return outcome.result;
        return await this.afterInteractiveAction(
          tabId,
          rt,
          `Hovered over element [${args.element_id}]${args.reason ? `: ${args.reason}` : ''}`,
          outcome.exec
        );
      }

      case 'type': {
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        const hasId = args?.element_id !== undefined && args?.element_id !== null;
        const field = hasId ? this.elementLines.get(tabId)?.get(Number(args.element_id)) || '' : '';
        if (BOT_CHECK_PATTERN.test(field)) return { text: botCheckRefusal(args.element_id, field), isError: true };
        if (hasId) {
          const gateRefusal = await this.gateElementAction(tabId, 'type', args, field);
          if (gateRefusal) return { text: `Error: ${gateRefusal}`, isError: true };
        }
        const mode = args.mode === 'append' ? 'append' : args.mode === 'insert' ? 'insert' : 'replace';
        const outcome = await this.run(tabId, {
          action: 'type',
          ...(hasId ? { element_id: args.element_id } : {}),
          text: args.text,
          submit: args.submit,
          mode
        }, rt);
        if (!outcome.ok) return outcome.result;
        this.lastTyped.add(tabId);
        const where = hasId ? `element [${args.element_id}]` : `the focused element${outcome.exec?.label ? ` (${outcome.exec.label})` : ''}`;
        const how = mode === 'append' ? 'Appended to' : 'Typed into';
        const modeNote = mode === 'replace' ? ' (replaced its content)' : mode === 'insert' ? ' (at cursor)' : '';
        const readBack = outcome.exec?.via === 'cdp' ? fieldReadBack(outcome.exec?.fieldText, String(args.text ?? '')) : '';
        return await this.afterInteractiveAction(
          tabId,
          rt,
          `${how} ${where}${modeNote}${args.submit ? ' and pressed Enter' : ''}${args.reason ? `: ${args.reason}` : ''}${readBack}`,
          outcome.exec,
          '',
          Boolean(args.submit)
        );
      }

      case 'press_key': {
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        const resolved = resolveKey(args?.key, args?.modifiers);
        if ('error' in resolved) return { text: resolved.error, isError: true };
        const shortcut = Array.isArray(args?.modifiers) && args.modifiers.some((m: string) => m === 'ctrl' || m === 'meta' || m === 'alt');
        const isEnter = !shortcut && resolved.key === 'Enter';
        const isSpace = !shortcut && (resolved.code === 'Space' || resolved.key === ' ');
        let confirmedByUser = false;
        if (isEnter || isSpace) {
          const focus = await this.focusSecurity(tabId);
          if (focus) {
            const focusTag = String(focus.tag || '').toLowerCase();
            if (focusTag === 'iframe' || focusTag === 'frame') {
              return { text: `Error: ${frameSubmitRefusal()}`, isError: true };
            }
            const nonSubmittingInput = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden']);
            const enterImplicit = focus.isSubmitControl === true || (focusTag === 'input' && !nonSubmittingInput.has(String(focus.type || 'text').toLowerCase()));
            const enterRiskyText = HIGH_RISK_ACTION_PATTERN.test(`${focus.label || ''} ${focus.text || ''}`);
            const spaceActivates = isSpace && isSpaceActivationControl(focus);
            const enterActivates = isEnter && (enterImplicit || enterRiskyText);
            if (spaceActivates || enterActivates) {
              const decision = sensitiveActionDecision({
                tool: 'press_key',
                sec: focus,
                label: focus.label || focus.text || resolved.label,
                submitting: isEnter && enterImplicit,
                requiresApproval: TOOL_MAP.get('press_key')?.requires_approval === true,
              });
              if (decision.refuse) return { text: `Error: ${decision.refuse}`, isError: true };
              if (decision.confirm) {
                const info = await (rt.browser.tabInfo(tabId).catch(() => null));
                const pageUrl = info?.url || '';
                let targetOrigin = '';
                try { targetOrigin = pageUrl ? new URL(pageUrl).origin : ''; } catch (_) { targetOrigin = ''; }
                if (!this.originApproved(targetOrigin)) {
                  const approved = await this.requestConfirmation({
                    id: '',
                    toolName: 'press_key',
                    serializedArgs: JSON.stringify(args),
                    tabId,
                    frameUrl: pageUrl,
                    targetOrigin,
                    elementLabel: focus.label || focus.text || undefined,
                    variant: decision.confirm.variant,
                    actionSummary: decision.confirm.actionSummary,
                    reason: decision.confirm.reason,
                    pageUrl,
                    detail: focus.formTarget?.formActionHost ? { formActionHost: focus.formTarget.formActionHost } : undefined,
                  });
                  if (!approved) return { text: `Error: ${CONFIRM_DECLINED_TEXT}`, isError: true };
                }
                confirmedByUser = true;
              }
            }
          }
        }
        const outcome = await this.run(tabId, {
          action: 'press_key',
          key: args.key,
          modifiers: Array.isArray(args.modifiers) ? args.modifiers : [],
          ...(confirmedByUser ? { confirmedByUser: true } : {})
        }, rt);
        if (!outcome.ok) return outcome.result;
        const label = outcome.exec?.label || resolved.label;
        return await this.afterInteractiveAction(
          tabId,
          rt,
          `Pressed ${label}${args.reason ? `: ${args.reason}` : ''}`,
          outcome.exec
        );
      }

      case 'scroll': {
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        const direction = args?.direction === 'up' || args?.direction === 'top' || args?.direction === 'bottom'
          ? args.direction
          : 'down';
        const rawPages = Number(args?.pages);
        const pages = (direction === 'up' || direction === 'down') && Number.isInteger(rawPages) && rawPages >= 2
          ? Math.min(5, rawPages)
          : undefined;
        const action: Record<string, unknown> = { action: 'scroll', direction, ...(pages ? { pages } : {}) };
        const hasX = args?.x !== undefined && args?.x !== null;
        const hasY = args?.y !== undefined && args?.y !== null;
        if (args?.element_id !== undefined && args?.element_id !== null) {
          action.element_id = args.element_id;
        } else if (hasX || hasY) {
          if (!(hasX && hasY)) return { text: 'Error: scroll at a point needs both x and y read off a take_screenshot picture.', isError: true };
          const mapped = this.pictureToViewport(tabId, args);
          if ('error' in mapped) return { text: mapped.error, isError: true };
          action.x = mapped.point.x;
          action.y = mapped.point.y;
        }
        const outcome = await this.run(tabId, action, rt);
        if (!outcome.ok) return outcome.result;
        const text = scrollResultText(direction, outcome.exec?.result as ScrollMeasurement | undefined);
        return await this.observed(tabId, `${text}${args?.reason ? ` Reason: ${args.reason}` : ''}`, outcome.exec);
      }

      case 'navigate': {
        const outcome = await this.run(tabId, { action: 'navigate', url: args.url }, rt);
        if (!outcome.ok) return outcome.result;
        this.clearPageCache(tabId);
        const out: ToolOutcome = {
          text: `Navigated to ${args.url}${args.reason ? `: ${args.reason}` : ''}${this.dialogNote(tabId)}${await this.arrivedPageText(tabId, rt)}`
        };
        return await this.attachFreshScreenshot(tabId, out, '\nA fresh screenshot of this page is attached.', this.backgroundTabNote(tabId));
      }

      case 'open_tab': {
        const blocked = await this.assertTabAccessible(tabId, rt);
        if (blocked) return blocked;
        if (typeof rt.browser.openTab !== 'function') {
          return { text: 'Error: opening tabs is not supported in this session.', isError: true };
        }
        const opened = await rt.browser.openTab(String(args?.url ?? ''));
        if (!opened.ok) return { text: `Error: ${opened.error}`, isError: true };
        if (opened.reused) {
          const reusedUrl = cleanTabText(opened.tab.url);
          if (opened.tab.id === tabId) {
            return { text: `Did not move: tab [${tabId}] is already on ${reusedUrl}.` };
          }
          this.lastShotKey.delete(opened.tab.id);
          const arrived = await this.arrivedPageText(opened.tab.id, rt);
          const mainNote = opened.tab.id === rt.ownerTabId
            ? '(this is the main tab)'
            : `(main tab [${rt.ownerTabId}] stays open)`;
          const out: ToolOutcome = {
            text: `Tab [${opened.tab.id}] already has ${reusedUrl} open. Switched active tab to [${opened.tab.id}] instead of opening a duplicate tab ${mainNote}.${args?.reason ? ` Reason: ${args.reason}` : ''}${arrived}`
          };
          return await this.attachFreshScreenshot(opened.tab.id, out, '\nA fresh screenshot of this tab is attached.', this.backgroundTabNote(opened.tab.id));
        }
        const newTabId = opened.tab.id;
        await rt.browser.waitForTabComplete(newTabId, LOAD_COMPLETE_MAX_MS, { requireNonBlankUrl: true, signal: rt.control.stepSignal?.() }).catch(() => undefined);
        await rt.browser.waitDomQuiet(newTabId, 300, SETTLE_QUIET_MAX_MS).catch(() => undefined);
        const liveInfo = await rt.browser.tabInfo(newTabId).catch(() => null);
        const liveUrl = liveInfo?.url || opened.tab.url;
        const arrived = await this.arrivedPageText(newTabId, rt);
        const openCount = opened.openCount ?? rt.tabs.sessionTabs?.size ?? 0;
        const sprawlNote = openCount >= 3
          ? `\nNote: ${openCount} tabs are now open in this Tark group (limit ${MAX_GROUP_TABS}). For repeated items, reuse a temporary tab with navigate or close finished tabs with close_tab.`
          : '';
        const out: ToolOutcome = {
          text: `Opened new tab [${newTabId}] at ${liveUrl} (main tab [${rt.ownerTabId}] stays open and untouched). Active tab is now [${newTabId}].${args?.reason ? ` Reason: ${args.reason}` : ''}${sprawlNote}${arrived}`
        };
        return await this.attachFreshScreenshot(newTabId, out, '\nA fresh screenshot of this tab is attached.', this.backgroundTabNote(newTabId));
      }

      case 'list_tabs': {
        if (typeof rt.browser.listTabs !== 'function') {
          return { text: 'Error: listing tabs is not supported in this session.', isError: true };
        }
        const tabs = await rt.browser.listTabs();
        if (!tabs.length) {
          return { text: 'No open tabs found in this run\'s Tark tab group.' };
        }
        const lines = tabs.map((tab) => {
          const flags = [tab.isMain ? 'main' : '', tab.isActive ? 'active' : ''].filter(Boolean);
          const tag = flags.length ? ` (${flags.join(', ')})` : '';
          const title = cleanTabText(tab.title) || 'Untitled';
          const url = cleanTabText(tab.url);
          return `[${tab.id}]${tag} ${title} - ${url}`;
        });
        return {
          text: `Open tabs in Tark group (${tabs.length}):\n${wrapUntrusted('open browser tabs', lines.join('\n'))}`
        };
      }

      case 'switch_tab': {
        const targetId = parseTabId(args?.tab_id);
        if (targetId === null) {
          return { text: `Error: switch_tab needs a positive integer tab_id (from open_tab or list_tabs), got ${JSON.stringify(args?.tab_id)}.`, isError: true };
        }
        if (targetId === tabId) {
          return { text: `Did not move: already on tab [${tabId}].` };
        }
        if (typeof rt.browser.switchTab !== 'function') {
          return { text: 'Error: switching tabs is not supported in this session.', isError: true };
        }
        const switched = await rt.browser.switchTab(targetId);
        if (!switched.ok) return { text: `Error: ${switched.error}`, isError: true };
        this.lastShotKey.delete(targetId);
        const preview = await this.arrivedPageText(targetId, rt);
        const switchedUrl = cleanTabText(switched.tab.url);
        const switchedTitle = untrustedTitle(switchedUrl, cleanTabText(switched.tab.title) || 'Untitled');
        const out: ToolOutcome = {
          text: `Switched active tab to [${targetId}] (${switchedUrl}). The tab was not reloaded.${args?.reason ? ` Reason: ${args.reason}` : ''}\nTitle:\n${switchedTitle}${preview}`
        };
        return await this.attachFreshScreenshot(targetId, out, '\nA fresh screenshot of this tab is attached.', this.backgroundTabNote(targetId));
      }

      case 'close_tab': {
        const hasTarget = args?.tab_id !== undefined && args?.tab_id !== null;
        const targetId = hasTarget ? parseTabId(args.tab_id) : tabId;
        if (targetId === null) {
          return { text: `Error: close_tab tab_id must be a positive integer, got ${JSON.stringify(args?.tab_id)}.`, isError: true };
        }
        if (typeof rt.browser.closeTab !== 'function') {
          return { text: 'Error: closing tabs is not supported in this session.', isError: true };
        }
        const closed = await rt.browser.closeTab(targetId);
        if (!closed.ok) return { text: `Error: ${closed.error}`, isError: true };
        this.dropTabState(targetId);
        const nextUrl = closed.nextTab ? cleanTabText(closed.nextTab.url) : '';
        const nextTitle = closed.nextTab ? untrustedTitle(nextUrl, cleanTabText(closed.nextTab.title) || 'Untitled') : '';
        const nextLine = closed.nextTab
          ? ` Active tab is now [${closed.nextTab.id}] (${nextUrl}).\nTitle:\n${nextTitle}`
          : '';
        if (closed.nextTab && (targetId === tabId || closed.nextTab.id !== tabId)) {
          this.lastShotKey.delete(closed.nextTab.id);
          const preview = await this.arrivedPageText(closed.nextTab.id, rt);
          const out: ToolOutcome = {
            text: `Closed tab [${targetId}].${nextLine}${args?.reason ? ` Reason: ${args.reason}` : ''}${preview}`
          };
          return await this.attachFreshScreenshot(closed.nextTab.id, out, '\nA fresh screenshot of this tab is attached.', this.backgroundTabNote(closed.nextTab.id));
        }
        return {
          text: `Closed tab [${targetId}].${nextLine}${args?.reason ? ` Reason: ${args.reason}` : ''}`
        };
      }

      case 'wait': {
        const prevFrame = this.frames.get(tabId);
        const prevShotKey = this.lastShotKey.get(tabId);
        const prevObsHash = this.lastObservedTextHash.get(tabId);
        const outcome = await this.run(tabId, { action: 'wait', amount: args.amount }, rt);
        if (!outcome.ok) return outcome.result;
        const waited = outcome.exec?.message || 'Waited';
        const base = `${waited}${args.reason ? `: ${args.reason}` : ''}`;
        const childOut = await this.handlePendingChildTab(tabId, rt, base);
        if (childOut) return childOut;
        const urlChanged = outcome.exec?.effect === 'url_changed';
        let out: ToolOutcome;
        if (urlChanged) {
          this.clearPageCache(tabId);
          const arrived = await this.arrivedPageText(tabId, rt);
          out = await this.observed(tabId, `${base}${arrived}`, outcome.exec, false);
        } else if (outcome.exec?.effectDetail) {
          out = await this.observed(tabId, base, outcome.exec, false);
        } else {
          out = { text: base };
        }
        const detail = outcome.exec?.effectDetail;
        const textChangedDuringWait = detail?.textChanged === true;
        const obsHashNow = detail?.textHash;
        const textChangedBeforeWait = Boolean(prevObsHash && obsHashNow && prevObsHash !== obsHashNow);
        if (obsHashNow) this.lastObservedTextHash.set(tabId, obsHashNow);
        let shouldUpdate = urlChanged || textChangedDuringWait || textChangedBeforeWait;
        if (!this.visionUnavailable && !out.image && !shouldUpdate && (prevFrame || prevShotKey)) {
          const live = await this.readLiveState(tabId, rt, this.screenshotDepsFor(tabId)).catch(() => null);
          if (live) {
            const liveShotKey = this.shotKeyOf(live.url, live);
            if (prevShotKey && liveShotKey && liveShotKey !== prevShotKey) {
              shouldUpdate = true;
            } else if (prevFrame && (
              prevFrame.url !== live.url
              || Math.abs(prevFrame.scrollX - live.scrollX) > 2
              || Math.abs(prevFrame.scrollY - live.scrollY) > 2
              || (prevFrame.sig?.textHash && live.sig?.textHash && prevFrame.sig.textHash !== live.sig.textHash)
              || (prevFrame.sig?.interactiveHash && live.sig?.interactiveHash && prevFrame.sig.interactiveHash !== live.sig.interactiveHash)
            )) {
              shouldUpdate = true;
            }
          }
        }
        const bgNote = this.backgroundTabNote(tabId);
        if (!this.visionUnavailable && !out.image && shouldUpdate) {
          out = await this.attachFreshScreenshot(tabId, out, '\nThe page updated since your last view: a fresh screenshot is attached.', bgNote);
        }
        const skippedForBackground = out.text.includes(bgNote);
        if (!out.image && !urlChanged && ((this.visionUnavailable && textChangedBeforeWait) || (skippedForBackground && shouldUpdate))) {
          const preview = await this.pagePreview(tabId).catch(() => '');
          if (preview && !preview.startsWith('Error:')) {
            const info = await rt.browser.tabInfo(tabId).catch(() => null);
            const clipped = preview.length > 1500
              ? `${preview.slice(0, 1500)}\n[preview truncated at 1500 of ${preview.length} chars - call read_page for the full text]`
              : preview;
            out.text += `\nThe page updated since your last view:\n${wrapUntrusted(sourceOf(info?.url || ''), clipped)}`;
          }
        }
        return out;
      }

      case 'go_back':
      case 'go_forward': {
        const back = name === 'go_back';
        const outcome = await this.run(tabId, { action: back ? 'go_back' : 'go_forward' }, rt);
        if (!outcome.ok) return outcome.result;
        if (outcome.exec?.effect !== 'url_changed') {
          return { text: back
            ? 'Did not move: there is no earlier page in this tab\'s history.'
            : 'Did not move: there is no later page in this tab\'s history.' };
        }
        this.clearPageCache(tabId);
        const how = back ? 'Went back in history' : 'Went forward in history';
        const out: ToolOutcome = {
          text: `${how}${args?.reason ? `: ${args.reason}` : ''}${this.dialogNote(tabId)}${await this.arrivedPageText(tabId, rt)}`
        };
        return await this.attachFreshScreenshot(tabId, out, '\nA fresh screenshot of this page is attached.', this.backgroundTabNote(tabId));
      }

      case 'finish': {
        const table = finishTableOf(args.table);
        if (typeof table === 'string') return { text: table, isError: true };
        return { text: `TASK_COMPLETE: ${args.answer}`, ...(table ? { table } : {}), outcome: finishOutcomeOf(args.outcome) };
      }

      default: {
        const listed = (availableTools && availableTools.length ? availableTools : TOOL_NAMES).join(', ');
        return { text: `Unknown tool: ${name}. Available tools: ${listed}. Call one of these exact tool names.`, isError: true };
      }
    }
  }

  private async research(name: string, args: any): Promise<ToolOutcome> {
    const settings = await Promise.resolve(this.runtime?.settings ? this.runtime.settings() : Storage.getSettings()).catch(() => null);
    const research = normalizeResearch(settings?.research);
    if (!research.enabled) {
      return { text: `Error: web research is off in Settings > Research, so ${name} did not run. Use the tab, or tell the user.`, isError: true };
    }
    const deps = { fetchImpl: this.researchFetch ?? undefined, signal: this.runtime?.control.stepSignal() };
    try {
      if (name === 'web_search') {
        const out = await webSearch(args, research, deps);
        return { text: out.text, ...(out.isError ? { isError: true } : {}) };
      }
      const out = await fetchUrl(args, deps);
      return { text: out.text, ...(out.isError ? { isError: true } : {}), ...(out.label ? { label: out.label } : {}) };
    } catch (err: any) {
      Logger.error('MCP Server', `Tool ${name} failed`, err);
      return { text: `Error: ${err?.message || String(err)}`, isError: true };
    }
  }

  private screenshotDepsFor(tabId: number): ScreenshotDeps {
    if (this.screenshotDeps) return this.screenshotDeps(tabId);
    return {
      isTabInScope: (tId) => this.runtime!.browser.isTabInScope(tId),
      sendCommand: (tId, method, params, control) => this.sendCdp(tId, method, params, control),
      page: chromePagePort()
    };
  }

  private async sendCdp(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    control?: { signal?: AbortSignal; stopRequested?: boolean; pauseRequested?: boolean }
  ): Promise<any> {
    await cdp.attach(tabId);
    return cdp.sendCommand(tabId, method, params, control);
  }

  private shotKeyOf(
    url: string,
    state: {
      viewportWidth: number;
      viewportHeight: number;
      scrollX: number;
      scrollY: number;
      sig?: { interactiveHash: string; textHash: string; layoutHash?: string } | null;
    }
  ): string | null {
    if (!state.sig) return null;
    return JSON.stringify([
      url,
      state.sig.interactiveHash,
      state.sig.textHash,
      state.sig.layoutHash ?? '',
      state.scrollX,
      state.scrollY,
      state.viewportWidth,
      state.viewportHeight
    ]);
  }

  private async takeScreenshot(tabId: number): Promise<ToolOutcome> {
    if (this.visionUnavailable) {
      return {
        text: 'Error: this model cannot see pictures, so the screenshot was not taken. Use read_page instead.',
        isError: true
      };
    }
    try {
      const shot = await captureScreenshot(tabId, this.screenshotDepsFor(tabId));
      const tempFrame = makeFrame(
        {
          url: (await this.runtime!.browser.tabInfo(tabId))?.url ?? '',
          viewportWidth: shot.viewportWidth,
          viewportHeight: shot.viewportHeight,
          devicePixelRatio: shot.devicePixelRatio,
          scrollX: shot.scrollX,
          scrollY: shot.scrollY,
          sig: shot.sig
        },
        { width: shot.imageWidth, height: shot.imageHeight }
      );
      this.frames.set(tabId, tempFrame);
      const shotKey = this.shotKeyOf(tempFrame.url, tempFrame);
      const samePicture = shotKey !== null && this.lastShotKey.get(tabId) === shotKey;
      if (shotKey) this.lastShotKey.set(tabId, shotKey);
      else this.lastShotKey.delete(tabId);
      this.mintedImages += 1;
      const imageId = `shot-${Date.now().toString(36)}-${this.mintedImages}`;
      this.images.set(imageId, { data: shot.base64, mediaType: shot.mediaType, tabId });
      this.pruneImages();
      const how = this.coordinateSpace === 'per-mille'
        ? 'To click on it, give x and y on a 0-1000 scale of this picture.'
        : 'Coordinates you read off this picture are pixels in this picture.';
      return {
        text: `${samePicture ? `${SAME_PICTURE_NOTE} ` : ''}Captured the visible page (${shot.imageWidth}x${shot.imageHeight}, ${shot.mediaType}). ${how}`,
        image: {
          type: 'image',
          data: shot.base64,
          mediaType: shot.mediaType,
          imageId,
          imageWidth: shot.imageWidth,
          imageHeight: shot.imageHeight,
          tabId,
          ...(tempFrame.url ? { url: tempFrame.url } : {})
        }
      };
    } catch (err: any) {
      const why = err instanceof ScreenshotError ? err.message : `Error: the screenshot failed: ${err?.message || String(err)}`;
      Logger.info('MCP Server', `Screenshot failed: ${why}`);
      return { text: `${why} Read the page text with read_page instead.`, isError: true };
    }
  }

  private pictureToViewport(tabId: number, args: Record<string, any>): { point: { x: number; y: number }; frame: CoordinateFrame; reading: string } | { error: string } {
    const frame = this.frameFor(tabId);
    if (!frame) return { error: 'Error: no screenshot has been taken for this tab yet. Take one before using x and y.' };
    const read = toPicturePixels(this.coordinateSpace, Number(args.x), Number(args.y), { width: frame.imageWidth, height: frame.imageHeight });
    const scaleEnd = read.reading === 'fraction' ? 1 : 1000;
    const atEdge = (value: number, raw: number, size: number) => (read.reading !== 'pixels' && raw <= scaleEnd && value >= size ? size - 1 : value);
    const x = atEdge(read.x, Number(args.x), frame.imageWidth);
    const y = atEdge(read.y, Number(args.y), frame.imageHeight);
    if (!isInsideFrame(frame, x, y)) {
      return {
        error: this.coordinateSpace === 'per-mille'
          ? `Error: (${Number(args.x)}, ${Number(args.y)}) is outside the picture. x and y are positions from 0 to 1000 of the picture (${frame.imageWidth}x${frame.imageHeight}), not pixels. If the page changed, take a new screenshot first.`
          : outOfFrameMessage(frame, Number(args.x), Number(args.y))
      };
    }
    return { point: imageToViewport(frame, x, y), frame, reading: read.reading };
  }

  private async clickAtCoordinates(tabId: number, args: Record<string, any>, rt: RunRuntime): Promise<ToolOutcome> {
    const mapped = this.pictureToViewport(tabId, args);
    if ('error' in mapped) return { text: mapped.error, isError: true };
    const { frame } = mapped;

    const live = await this.readLiveState(tabId, rt, this.screenshotDepsFor(tabId));
    const check = checkFrame(frame, live);
    if (!check.ok) {
      return { text: check.reason || 'Error: the screenshot is out of date. Take a new one.', isError: true };
    }

    let point = mapped.point;

    const described = await this.describePointOnPage(tabId, point);
    if (described.refused) {
      return { text: described.refused, isError: true };
    }
    if (described.what && BOT_CHECK_PATTERN.test(described.what)) {
      return { text: botCheckPointRefusal(described.what), isError: true };
    }
    if (described.snapped) point = { x: described.snapped.x, y: described.snapped.y };

    const pointSec: ElementSecurity = {
      fieldKind: described.fieldKind,
      isSubmitControl: described.isSubmitControl,
      formTarget: described.formTarget,
      formHasMaskedField: described.formHasMaskedField,
      label: described.snapped?.what || described.what,
      text: '',
    };
    const pointDecision = sensitiveActionDecision({
      tool: 'click',
      sec: pointSec,
      label: described.snapped?.what || described.what,
      requiresApproval: TOOL_MAP.get('click')?.requires_approval === true,
    });
    if (pointDecision.refuse) return { text: `Error: ${pointDecision.refuse}`, isError: true };
    if (pointDecision.confirm) {
      const info = await (rt.browser.tabInfo(tabId).catch(() => null));
      const pageUrl = info?.url || '';
      let targetOrigin = '';
      try { targetOrigin = pageUrl ? new URL(pageUrl).origin : ''; } catch (_) { targetOrigin = ''; }
      if (!this.originApproved(targetOrigin)) {
        const approved = await this.requestConfirmation({
          id: '',
          toolName: 'click',
          serializedArgs: JSON.stringify(args),
          tabId,
          frameUrl: pageUrl,
          targetOrigin,
          elementLabel: pointSec.label || undefined,
          variant: pointDecision.confirm.variant,
          actionSummary: pointDecision.confirm.actionSummary,
          reason: pointDecision.confirm.reason,
          pageUrl,
          detail: pointSec.formTarget?.formActionHost ? { formActionHost: pointSec.formTarget.formActionHost } : undefined,
        });
        if (!approved) return { text: `Error: ${CONFIRM_DECLINED_TEXT}`, isError: true };
      }
    }

    const button = args?.button === 'right' ? 'right' : 'left';
    const clickCount = Number.isInteger(args?.click_count) && args.click_count >= 1 && args.click_count <= 3 ? args.click_count : 1;
    const outcome = await this.run(tabId, {
      action: 'click_at',
      x: point.x,
      y: point.y,
      ...(button !== 'left' ? { button } : {}),
      ...(clickCount !== 1 ? { click_count: clickCount } : {})
    }, rt);
    if (!outcome.ok) return outcome.result;
    this.lastTyped.delete(tabId);
    const where = `(${Number(args.x)}, ${Number(args.y)})${mapped.reading === 'pixels' ? ' in the picture' : mapped.reading === 'fraction' ? ' (a fraction of the picture)' : ' on the 0-1000 scale'}`;
    const snapped = described.snapped ? `, moved ${described.snapped.distance} px onto the control next to it` : '';
    const hit = described.what ? ` - ${described.what}${described.interactive ? '' : ', which is not a control'}` : '';
    const verb = button === 'right' ? 'Right-clicked' : clickCount === 2 ? 'Double-clicked' : clickCount === 3 ? 'Triple-clicked' : 'Clicked';
    return await this.afterInteractiveAction(
      tabId,
      rt,
      `${verb} at ${where}${snapped}${hit}${args.reason ? `: ${args.reason}` : ''}`,
      outcome.exec
    );
  }

  private async hoverAtCoordinates(tabId: number, args: { x?: number; y?: number; reason?: string }, rt: RunRuntime): Promise<ToolOutcome> {
    const mapped = this.pictureToViewport(tabId, args);
    if ('error' in mapped) return { text: mapped.error, isError: true };
    const { frame } = mapped;

    const live = await this.readLiveState(tabId, rt, this.screenshotDepsFor(tabId));
    const check = checkFrame(frame, live);
    if (!check.ok) {
      return { text: check.reason || 'Error: the screenshot is out of date. Take a new one.', isError: true };
    }

    let point = mapped.point;
    const described = await this.describePointOnPage(tabId, point);
    if (described.refused) return { text: described.refused, isError: true };
    if (described.what && BOT_CHECK_PATTERN.test(described.what)) {
      return { text: botCheckPointRefusal(described.what), isError: true };
    }
    if (described.snapped) point = { x: described.snapped.x, y: described.snapped.y };

    const outcome = await this.run(tabId, { action: 'hover_at', x: point.x, y: point.y }, rt);
    if (!outcome.ok) return outcome.result;
    const where = `(${Number(args.x)}, ${Number(args.y)})${mapped.reading === 'pixels' ? ' in the picture' : mapped.reading === 'fraction' ? ' (a fraction of the picture)' : ' on the 0-1000 scale'}`;
    const hit = described.what ? ` - ${described.what}` : '';
    return await this.afterInteractiveAction(
      tabId,
      rt,
      `Hovered at ${where}${hit}${args.reason ? `: ${args.reason}` : ''}`,
      outcome.exec
    );
  }

  private dialogNote(tabId: number): string {
    const dialogs = cdp.consumeDialogs(tabId);
    if (dialogs.length === 0) return '';
    return dialogs
      .map((d) => `\nBrowser dialog handled: ${d.accepted ? 'accepted' : 'dismissed'} ${d.type}${d.message ? ` ("${cleanTabText(d.message)}")` : ''}`)
      .join('');
  }

  private backgroundTabNote(tabId: number): string {
    return `\nNote: tab [${tabId}] is in the background, so no screenshot was captured; rely on the page text, get_page_elements, or find (earlier screenshots in this chat may be from a different tab).`;
  }

  private async attachFreshScreenshot(tabId: number, result: ToolOutcome, note: string, backgroundNote = ''): Promise<ToolOutcome> {
    if (this.visionUnavailable || result.image) return result;
    const info = await this.runtime?.browser.tabInfo(tabId).catch(() => null);
    if (info?.active === false) {
      if (backgroundNote) result.text += backgroundNote;
      return result;
    }
    const shot = await this.takeScreenshot(tabId);
    if (shot.image && !shot.isError && !shot.text.startsWith(SAME_PICTURE_NOTE)) {
      result.image = shot.image;
      result.text += note;
    }
    return result;
  }

  private async observed(tabId: number, text: string, exec: ExecResult | undefined, attachScreenshot = true): Promise<ToolOutcome> {
    const urlChanged = exec?.effect === 'url_changed';
    const urlAfter = urlChanged && exec.urlAfter ? exec.urlAfter : undefined;
    if (exec?.effectDetail?.textHash) this.lastObservedTextHash.set(tabId, exec.effectDetail.textHash);
    const line = observationLine(exec?.effectDetail, urlAfter);
    const result: ToolOutcome = { text: `${text}${this.dialogNote(tabId)}\n${line}` };
    if (attachScreenshot && shouldAttachActionScreenshot(exec?.effectDetail, urlAfter, urlChanged)) {
      const note = isLargeChange(exec?.effectDetail)
        ? '\nThe view changed a lot: a fresh screenshot of it is attached.'
        : '\nThe view changed: a fresh screenshot of it is attached.';
      return await this.attachFreshScreenshot(tabId, result, note);
    }
    return result;
  }

  private coordinateSpace: CoordinateSpace = 'pixels';

  setCoordinateSpace(space: CoordinateSpace): void {
    this.coordinateSpace = space;
  }

  private async readLiveState(tabId: number, rt: RunRuntime, deps: ScreenshotDeps): Promise<{
    url: string; viewportWidth: number; viewportHeight: number; devicePixelRatio: number;
    scrollX: number; scrollY: number; sig: { interactiveHash: string; textHash: string; layoutHash?: string } | null;
  }> {
    const info = await rt.browser.tabInfo(tabId).catch(() => null);
    const probe = await deps.page.probe(tabId);
    const sig = await deps.page.signature(tabId);
    return {
      url: info?.url ?? (await deps.page.tabUrl(tabId)) ?? '',
      viewportWidth: probe.width,
      viewportHeight: probe.height,
      devicePixelRatio: probe.devicePixelRatio,
      scrollX: probe.scrollX,
      scrollY: probe.scrollY,
      sig
    };
  }

  private async describePointOnPage(
    tabId: number,
    point: { x: number; y: number }
  ): Promise<{
    what: string; interactive: boolean; refused?: string; snapped?: { x: number; y: number; distance: number; what?: string };
    fieldKind?: string; isSubmitControl?: boolean; formTarget?: { formActionHost?: string; formMethod?: 'get' }; formHasMaskedField?: boolean;
  }> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) return { what: '', interactive: false };
    try {
      const response = await new Promise<PointMessageResponse | null>((resolve) => {
        try {
          chrome.tabs.sendMessage(tabId, { action: 'DESCRIBE_POINT', payload: { ...point, snap: true } }, TOP_FRAME, (resp: PointMessageResponse | undefined) => {
            resolve(chrome.runtime?.lastError ? null : resp ?? null);
          });
        } catch (_) {
          resolve(null);
        }
      });
      if (!response) return { what: '', interactive: false };
      if (response.success === false) {
        return { what: String(response.what || ''), interactive: false, refused: String(response.error || 'Error: that point was refused.') };
      }
      const frameFailure = 'Refused by security policy: the target point sits inside an embedded frame that could not be inspected, so the action was not sent.';
      if (response.frameUnresolvable) {
        return { what: String(response.what || ''), interactive: false, refused: frameFailure };
      }
      let current: PointMessageResponse = response;
      let offsetX = 0;
      let offsetY = 0;
      for (let hops = 0; current.frame && hops < 8; hops++) {
        const route = current.frame;
        offsetX += Number(route.offset?.left) || 0;
        offsetY += Number(route.offset?.top) || 0;
        const frameId = await frameIdAtPath(tabId, String(route.path || ''), this.framePort).catch(() => null);
        if (!frameId || !route.point) {
          return { what: String(current.what || ''), interactive: false, refused: frameFailure };
        }
        const inner = (await this.framePort.send(
          tabId,
          { frameId },
          { action: 'FRAME_DESCRIBE_POINT', payload: { x: route.point.x, y: route.point.y, snap: true } },
          FRAME_ANSWER_MS
        ).catch(() => null)) as PointMessageResponse | null;
        if (!inner) {
          return { what: String(current.what || ''), interactive: false, refused: frameFailure };
        }
        if (inner.success === false) {
          return { what: String(inner.what || ''), interactive: false, refused: String(inner.error || 'Error: that point was refused.') };
        }
        if (inner.frameUnresolvable) {
          return { what: String(inner.what || ''), interactive: false, refused: frameFailure };
        }
        current = inner;
        if (hops === 7 && current.frame) {
          return { what: String(current.what || ''), interactive: false, refused: frameFailure };
        }
      }
      const snap = current.snapped;
      const snapped = snap && Number.isFinite(Number(snap.x)) && Number.isFinite(Number(snap.y))
        ? {
            x: Number(snap.x) + offsetX,
            y: Number(snap.y) + offsetY,
            distance: Number(snap.distance) || 0,
            ...(snap.what ? { what: String(snap.what) } : {})
          }
        : undefined;
      return {
        what: String(current.what || ''),
        interactive: current.interactive === true,
        ...(current.fieldKind ? { fieldKind: String(current.fieldKind) } : {}),
        ...(current.isSubmitControl !== undefined ? { isSubmitControl: current.isSubmitControl === true } : {}),
        ...(current.formTarget && typeof current.formTarget === 'object' ? { formTarget: current.formTarget } : {}),
        ...(current.formHasMaskedField !== undefined ? { formHasMaskedField: current.formHasMaskedField === true } : {}),
        ...(snapped ? { snapped } : {}),
      };
    } catch (_) {
      return { what: '', interactive: false };
    }
  }

  private lastTyped = new Set<number>();
  private lastTextHash = new Map<number, string>();
  private lastShotKey = new Map<number, string>();
  private lastObservedTextHash = new Map<number, string>();
  private docIds = new Map<number, string>();


  async pagePreview(targetTabId?: number): Promise<string> {
    const rt = this.runtime;
    const tabId = targetTabId ?? (rt ? rt.tabs.activeTabId ?? rt.tabs.ownerTabId : null);
    if (!rt || !tabId) return '';
    try {
      const snapshot = await takeSnapshot(tabId, { showBadges: false, maxElements: 0 }, {
        isTabInScope: (id) => this.tabInScope(id, rt),
        sleep: (ms) => rt.clock.sleep(ms),
        signal: rt.control.stepSignal?.()
      });
      return snapshot.pageText || '(page has no text)';
    } catch (err: any) {
      return `Error: ${err?.message || String(err)}`;
    }
  }

  private async arrivedPageText(tabId: number, rt: RunRuntime): Promise<string> {
    try {
      const snapshot = await takeSnapshot(tabId, { showBadges: false, maxElements: 0 }, {
        isTabInScope: (id) => this.tabInScope(id, rt),
        sleep: (ms) => rt.clock.sleep(ms),
        signal: rt.control.stepSignal?.()
      });
      const safeTitle = untrustedTitle(snapshot.url || '', snapshot.title || 'Untitled');
      const head = `\n\nNOW ON: ${snapshot.url || ''}\nTitle:\n${safeTitle}`;
      return `${head}\nPAGE TEXT (no need to call read_page for the start of this page):\n${wrapUntrusted(sourceOf(snapshot.url || ''), snapshot.pageText || '(page has no text)')}`;
    } catch (_) {
      return '';
    }
  }

  private async run(
    tabId: number,
    action: Record<string, unknown>,
    rt: RunRuntime
  ): Promise<{ ok: boolean; result: ToolOutcome; exec?: ExecResult }> {
    const settings = await Promise.resolve(rt.settings?.()).catch(() => null);
    const docId = this.docIds.get(tabId);
    const outcome: ExecResult = await executeAction(tabId, action, {
      runRuntime: rt,
      docId,
      signal: rt.control.stepSignal(),
      actionDelayMs: Number(settings?.actionDelayMs) > 0 ? Number(settings?.actionDelayMs) : undefined,
      frames: this.framePort
    });
    if (outcome.success) return { ok: true, result: { text: '' }, exec: outcome };
    const why = outcome.error || outcome.message || 'the action did not go through';
    Logger.info('MCP Server', `Tool action "${String(action.action)}" failed: ${why}`);
    const hint = /is covered by/i.test(why) && this.lastTyped.has(tabId)
      ? ' You just typed into a field: to submit it, call type again with submit=true (it presses Enter) instead of clicking.'
      : '';
    return { ok: false, result: { text: `Error: ${why}${hint}${this.dialogNote(tabId)}`, isError: true }, exec: outcome };
  }
}
