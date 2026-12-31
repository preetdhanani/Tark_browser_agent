import { takeSnapshot } from '../browser/snapshot.ts';
import { TOP_FRAME, chromeFramePort } from '../browser/frames.ts';
import type { FramePort } from '../browser/frames.ts';
import { raceTimeout } from '../timing.ts';
import { executeAction, LOAD_COMPLETE_MAX_MS, SETTLE_QUIET_MAX_MS, stillLoadingNote, tabGoneText } from '../browser/execute.ts';
import { describeRestrictedUrl } from '../browser/tabs.ts';
import { MAX_GROUP_TABS } from '../browser/tabSession.ts';
import { cdp } from '../browser/cdp.ts';
import { captureScreenshot, ScreenshotError, VIEWPORT_RESIZED_MESSAGE, chromePagePort } from '../browser/screenshot.ts';
import type { ScreenshotDeps } from '../browser/screenshot.ts';
import { makeFrame } from '../browser/screenshotFrame.ts';
import type { CoordinateFrame } from '../browser/screenshotFrame.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import type { CoordinateSpace } from '../llm/coordinates.ts';
import type { ActionPayload } from '../browser/input.ts';
import type { ActionConfirmationRequest, ExecResult, RunRuntime } from '../runner/runtimeRegistry.ts';
import type { EffectDetail } from '../types.ts';
import { RESEARCH_TOOL_NAMES, TOOL_MAP } from './tools.ts';
import { sourceOf, untrustedTitle, wrapUntrusted } from './untrusted.ts';
import { webSearch } from '../research/search.ts';
import { fetchUrl } from '../research/fetchText.ts';
import { Storage, normalizeResearch } from '../../shared/storage.ts';
import { cleanTabText, safeOriginOf } from './handlers/args.ts';
import { clickAtCoordinates, describePoint, hoverAtCoordinates } from './handlers/coordinates.ts';
import type { PointDescription } from './handlers/coordinates.ts';
import { CONFIRM_DECLINED_TEXT, sensitiveActionDecision } from './handlers/refusals.ts';
import { isRedactedFieldText } from './handlers/toolText.ts';
import { dispatchToolHandler } from './handlers/registry.ts';
import type {
  ElementSecurity,
  GateResult,
  ImageContent,
  RunActionOutcome,
  ToolHandlerContext,
  ToolOutcome,
} from './handlers/types.ts';

export type { CallToolResult, FinishTable, ImageContent, TextContent } from './handlers/types.ts';
export type { ElementSecurity } from './handlers/types.ts';
export type { ToolOutcome } from './handlers/types.ts';
export type { ScrollMeasurement } from './handlers/toolText.ts';
export type { SensitiveActionDecision } from './handlers/refusals.ts';

export {
  CONFIRM_DECLINED_TEXT,
  botCheckPointRefusal,
  botCheckRefusal,
  coordinateClickRefusal,
  sensitiveActionDecision,
} from './handlers/refusals.ts';

export {
  FINISH_TABLE_ERROR,
  REDACTED_FIELD_MARKER,
  fieldReadBack,
  finishTableOf,
  isRedactedFieldText,
  linkNotOpenedNote,
  scrollResultText,
} from './handlers/toolText.ts';

export { EDITOR_LINES_NOTE, SAME_TEXT_NOTE } from './handlers/reading.ts';
export { readPagePart } from './handlers/args.ts';
export { BOT_CHECK_PATTERN, MASKED_CLICK_REFUSAL, MASKED_TYPE_REFUSAL } from '../../shared/safetyPatterns.ts';

export const PICTURE_KEEP = 8;

export const LARGE_TEXT_CHANGE_CHARS = 300;

export const ACTION_SCREENSHOT_MIN_CHARS = 30;

export const OBSERVATION_PREFIX = 'Observation:';

export const SAME_PICTURE_NOTE = 'Same picture as your last screenshot.';

interface ElementSecurityResponse extends ElementSecurity {
  success?: boolean;
  error?: string;
}

interface FocusSecurityResponse extends ElementSecurity {
  success?: boolean;
  hasFocus?: boolean;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

export function normalizeElementId(args: JsonObject): JsonObject {
  if (!args || typeof args !== 'object' || !('element_id' in args)) return args;
  const raw = args.element_id;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
  const { element_id: _dropped, ...rest } = args;
  return Number.isInteger(n) && n >= 1 ? { ...rest, element_id: n } : rest;
}

function cleanNoticeUrl(value: string): string {
  let out = '';
  for (const ch of String(value || '')) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f)
      || code === 0x20_0e || code === 0x20_0f
      || code === 0x20_28 || code === 0x20_29
      || (code >= 0x20_2a && code <= 0x20_2e)
      || (code >= 0x20_66 && code <= 0x20_69);
    out += isControl ? ' ' : ch;
  }
  const trimmed = out.replaceAll(/\s+/g, ' ').trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
}

function quoted(text: string, max = 120): string {
  const t = String(text ?? '').replaceAll(/\s+/g, ' ').trim();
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
  const container = detail.container;
  const containerMoved = container && typeof container.moved === 'number' && container.moved !== 0 ? container.moved : 0;
  const quiet = detail.textChanged === false && detail.focusChanged === false && detail.scrollChanged === false
    && containerMoved === 0 && urlChanged === false && detail.selectionChanged !== true;
  if (quiet) {
    if (!focus) return `${OBSERVATION_PREFIX} nothing in view changed; focus unchanged; url unchanged`;
    const editState = focus.editable === true ? ', editable' : focus.editable === false ? ', not editable' : '';
    return `${OBSERVATION_PREFIX} nothing in view changed; focus unchanged (on ${quoted(focus.label, 80)}${editState}${caret}); url unchanged`;
  }

  const parts: Array<string> = [];
  if (detail.focusChanged === null) parts.push('focus unknown');
  else if (!focus) parts.push(detail.focusChanged ? 'focus left the element (nothing focused)' : 'nothing focused');
  else parts.push(`${detail.focusChanged ? 'focus moved to' : 'focus still on'} ${quoted(focus.label, 80)}${caret}`);

  if (detail.selectionChanged === true) parts.push('selection changed');

  if (detail.textChanged === null) parts.push('text in view unknown');
  else if (!detail.textChanged) parts.push('text in view unchanged');
  else {
    const diff = [detail.added ? `+${quoted(detail.added, 400)}` : '', detail.removed ? `-${quoted(detail.removed, 400)}` : ''].filter(Boolean).join(' ');
    parts.push(`text in view changed${diff ? ` (${diff})` : ''}`);
  }

  if (detail.scrollChanged) parts.push(`page scrolled to x=${detail.scroll.x}, y=${detail.scroll.y}`);
  if (container && containerMoved !== 0) parts.push(`${quoted(container.label, 60)} scrolled ${containerMoved > 0 ? 'down' : 'up'} ${Math.abs(containerMoved)}px (now at ${container.top})`);
  if (detail.scrollChanged === false && containerMoved === 0) parts.push('scroll unchanged');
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

export class TarkMCPServer {
  private runtime: RunRuntime | null = null;
  private elementLines = new Map<number, Map<number, string>>();
  private frames = new Map<number, CoordinateFrame>();
  private visionUnavailable = false;
  private screenshotDeps: ((tabId: number) => ScreenshotDeps) | null = null;
  private framePort: FramePort = chromeFramePort();

  private images = new Map<string, { data: string; mediaType: string; tabId: number }>();
  private pinnedImageId: string | null = null;
  private researchFetch: typeof fetch | null = null;
  private coordinateSpace: CoordinateSpace = 'pixels';
  private lastTyped = new Set<number>();
  private lastTextHash = new Map<number, string>();
  private lastShotKey = new Map<number, string>();
  private lastObservedTextHash = new Map<number, string>();
  private docIds = new Map<number, string>();
  private staleDocIds = new Map<number, string>();
  private recordsProvider: (() => Array<JsonObject>) | null = null;

  setRuntime(runtime: RunRuntime) {
    this.runtime = runtime;
  }

  setFramePort(port: FramePort | null) {
    this.framePort = port ?? chromeFramePort();
  }

  setScreenshotDeps(factory: ((tabId: number) => ScreenshotDeps) | null) {
    this.screenshotDeps = factory;
  }

  setRecordsProvider(provider: (() => Array<JsonObject>) | null) {
    this.recordsProvider = provider;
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

  elementLabel(tabId: number | null | undefined, elementId: JsonValue | undefined): string {
    if (typeof tabId !== 'number' || elementId === undefined || elementId === null) return '';
    return this.elementLines.get(tabId)?.get(Number(elementId)) || '';
  }

  setResearchFetch(fetchImpl: typeof fetch | null) {
    this.researchFetch = fetchImpl;
  }

  async elementSecurity(tabId: number, elementId: JsonValue | undefined): Promise<ElementSecurity | null> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) return null;
    const gateBlind = (why: string, level: 'warn' | 'info' = 'warn') =>
      Logger[level]('MCP Server', `The security gate could not read the risk facts of element [${String(elementId)}] (${why}), so it judged the action on the element line alone.`);
    try {
      const payload: JsonObject = { element_id: elementId };
      const docId = this.docIds.get(tabId) ?? this.staleDocIds.get(tabId);
      if (docId) payload.docId = docId;
      const response = await new Promise<ElementSecurityResponse | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 3000);
        try {
          chrome.tabs.sendMessage(tabId, { action: 'ELEMENT_SECURITY', payload }, TOP_FRAME, (resp: ElementSecurityResponse | undefined) => {
            clearTimeout(timer);
            resolve(chrome.runtime?.lastError ? null : resp ?? null);
          });
        } catch {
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
      return response;
    } catch (error) {
      gateBlind(error instanceof Error ? error.message : String(error) || 'the ask failed');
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
    } catch (error) {
      Logger.warn('MCP Server', 'The confirmation ask failed; the action was refused.', error);
      return false;
    }
  }

  private originApproved(origin: string): boolean {
    if (!origin) return false;
    try {
      return this.runtime?.isOriginApproved?.(origin) === true;
    } catch {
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
    } catch {
      return null;
    }
  }

  private async gateElementAction(
    tabId: number,
    tool: 'click' | 'type',
    args: JsonObject,
    label: string
  ): Promise<GateResult> {
    const sec = await this.elementSecurity(tabId, args.element_id);
    const decision = sensitiveActionDecision({
      tool,
      sec,
      label,
      submitting: tool === 'type' && Boolean(args.submit),
      requiresApproval: TOOL_MAP.get(tool)?.requires_approval === true,
    });
    if (decision.refuse) return { refusal: decision.refuse, sec };
    if (decision.confirm) {
      const info = await (this.runtime?.browser.tabInfo(tabId).catch(() => null));
      const pageUrl = info?.url || '';
      const targetOrigin = safeOriginOf(pageUrl);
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
        if (!approved) return { refusal: CONFIRM_DECLINED_TEXT, sec };
      }
    }
    return { refusal: null, sec };
  }

  async callTool(name: string, args: JsonObject = {}, availableTools?: Array<string>, signal?: AbortSignal): Promise<ToolOutcome> {
    if (name !== 'wait') this.runtime?.dropPendingChildTab?.();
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

    if (name !== 'type' && name !== 'click') this.lastTyped.delete(tabId);

    const rt = this.runtime;
    try {
      const outcome = await dispatchToolHandler({ name, args: normalized, tabId, rt, availableTools, signal }, this.handlerContext());
      return await this.appendUnannouncedChildTabNotice(name, rt, outcome);
    } catch (error) {
      Logger.error('MCP Server', `Tool ${name} failed`, error);
      return { text: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }

  private handlerContext(): ToolHandlerContext {
    const ctx: ToolHandlerContext = {
      assertTabAccessible: (tabId, rt) => this.assertTabAccessible(tabId, rt),
      run: (tabId, action, rt) => this.run(tabId, action, rt),
      afterInteractiveAction: (tabId, rt, message, exec, noNavNote, attachScreenshot, forceScreenshot) =>
        this.afterInteractiveAction(tabId, rt, message, exec, noNavNote, attachScreenshot, forceScreenshot),
      gateElementAction: (tabId, tool, args, label) => this.gateElementAction(tabId, tool, args, label),
      takeScreenshot: (tabId, signal) => this.takeScreenshot(tabId, signal),
      clickAtCoordinates: (tabId, args, rt) => clickAtCoordinates(tabId, args, rt, ctx),
      hoverAtCoordinates: (tabId, args, rt) => hoverAtCoordinates(tabId, args, rt, ctx),
      arrivedPageText: (tabId, rt) => this.arrivedPageText(tabId, rt),
      attachFreshScreenshot: (tabId, result, note, backgroundNote, forceScreenshot) => this.attachFreshScreenshot(tabId, result, note, backgroundNote, forceScreenshot),
      dialogNote: (tabId) => this.dialogNote(tabId),
      backgroundTabNote: (tabId) => this.backgroundTabNote(tabId),
      dropTabState: (tabId) => this.dropTabState(tabId),
      clearPageCache: (tabId) => this.clearPageCache(tabId),
      tabInScope: (tabId, rt) => this.tabInScope(tabId, rt),
      elementLines: this.elementLines,
      docIds: this.docIds,
      staleDocIds: this.staleDocIds,
      lastTyped: this.lastTyped,
      lastTextHash: this.lastTextHash,
      focusSecurity: (tabId) => this.focusSecurity(tabId),
      requestConfirmation: (req) => this.requestConfirmation(req),
      originApproved: (origin) => this.originApproved(origin),
      research: (name, args) => this.research(name, args),
      frames: this.frames,
      lastShotKey: this.lastShotKey,
      lastObservedTextHash: this.lastObservedTextHash,
      visionUnavailable: this.visionUnavailable,
      coordinateSpace: this.coordinateSpace,
      framePort: this.framePort,
      screenshotDepsFor: (tabId, signal) => this.screenshotDepsFor(tabId, signal),
      handlePendingChildTab: (tabId, rt, message) => this.handlePendingChildTab(tabId, rt, message),
      observed: (tabId, text, exec, attachScreenshot) => this.observed(tabId, text, exec, attachScreenshot),
      pagePreview: (targetTabId, signal) => this.pagePreview(targetTabId, signal),
      savedRecords: () => (this.recordsProvider ? this.recordsProvider() : []),
    };
    return ctx;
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
    const prevDocId = this.docIds.get(tabId);
    this.docIds.delete(tabId);
    if (prevDocId) {
      this.staleDocIds.set(tabId, prevDocId);
    } else if (!this.staleDocIds.has(tabId)) {
      this.staleDocIds.set(tabId, 'navigated');
    }
    this.frames.delete(tabId);
  }

  private dropTabState(tabId: number): void {
    this.clearPageCache(tabId);
    this.staleDocIds.delete(tabId);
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
    if (!childTabId || childTabId === tabId) {
      child.cancel?.();
      if (typeof child.tabId === 'number' && child.tabId > 0) {
        rt.noteUnannouncedChildTab?.(child.tabId);
      }
      return null;
    }
    let loadTimedOut = false;
    try {
      await rt.browser.waitForTabComplete(childTabId, LOAD_COMPLETE_MAX_MS, {
        requireNonBlankUrl: true,
        signal: rt.control.stepSignal?.(),
        throwOnTimeout: true
      });
    } catch {
      if (!rt.control.stepSignal?.()?.aborted) loadTimedOut = true;
    }
    await rt.browser.waitDomQuiet(childTabId, 300, SETTLE_QUIET_MAX_MS).catch(() => undefined);
    const childInfo = await rt.browser.tabInfo(childTabId).catch(() => null);
    if (!childInfo || !(await this.tabInScope(childTabId, rt))) {
      child.cancel?.();
      if (rt.tabs.activeTabId === childTabId) rt.tabs.activeTabId = tabId;
      return null;
    }
    rt.tabs.activeTabId = childTabId;
    const arrived = await this.arrivedPageText(childTabId, rt);
    const url = cleanTabText(childInfo.url || '');
    const title = untrustedTitle(url, cleanTabText(childInfo.title) || 'Untitled');
    const dialogs = this.dialogNote(tabId);
    const openCount = rt.tabs.sessionTabs?.size ?? 0;
    const sprawlNote = openCount >= 3
      ? `\nNote: ${openCount} tabs are now open in this Tark group. Close finished temporary tabs with close_tab, or reuse one temporary tab with navigate.`
      : '';
    const loadingNote = stillLoadingNote(loadTimedOut);
    const out: ToolOutcome = {
      text: `${message}${loadingNote}\nOpened new tab [${childTabId}] (${url}) and switched active tab to [${childTabId}] (previous tab [${tabId}] is still open).\nTitle:\n${title}${arrived}${dialogs}${sprawlNote}\n${OBSERVATION_PREFIX} switched to new tab [${childTabId}] (${url})`
    };
    return await this.attachFreshScreenshot(childTabId, out, '\nA fresh screenshot of this tab is attached.', this.backgroundTabNote(childTabId));
  }

  private async appendUnannouncedChildTabNotice(
    toolName: string,
    rt: RunRuntime,
    outcome: ToolOutcome
  ): Promise<ToolOutcome> {
    if (typeof rt.consumeUnannouncedChildTabs !== 'function') return outcome;
    if (toolName === 'finish') return outcome;
    if (toolName === 'list_tabs' && outcome.isError) return outcome;
    const ids = rt.consumeUnannouncedChildTabs();
    if (ids.length === 0) return outcome;
    const activeId = rt.tabs.activeTabId ?? rt.tabs.ownerTabId;
    const openCount = rt.tabs.sessionTabs?.size ?? 0;
    const countPart = openCount > 0 ? `, ${openCount} of ${MAX_GROUP_TABS} tabs open` : '';
    const skipActiveId = !outcome.isError && (toolName === 'open_tab' || toolName === 'switch_tab') ? activeId : null;
    const notes: Array<string> = [];
    for (const id of ids) {
      const info = await rt.browser.tabInfo(id).catch(() => null);
      if (!info) continue;
      const cleaned = cleanNoticeUrl(info.url || '');
      const isLoading = !cleaned || cleaned === 'about:blank';
      if (!isLoading && describeRestrictedUrl(cleaned)) continue;
      if (!(await this.tabInScope(id, rt))) {
        if (rt.tarkGroupIds.size > 0 && info.groupId === -1 && rt.tabs.sessionTabs?.has(id)) {
          rt.noteUnannouncedChildTab?.(id);
        }
        continue;
      }
      if (toolName === 'list_tabs' || id === skipActiveId) continue;
      const where = isLoading ? ' (still loading)' : `\n${wrapUntrusted(sourceOf(cleaned), cleaned)}`;
      if (id === activeId) {
        const countLabel = openCount > 0 ? `${openCount} of ${MAX_GROUP_TABS} tabs open` : 'active';
        notes.push(`\nNote: New tab [${id}] opened and is now the active tab in this Tark group (${countLabel}).${where}`);
      } else {
        notes.push(`\nNote: New tab [${id}] opened and is in this Tark group (active tab is [${activeId}]${countPart}). Use switch_tab to view it or close_tab to close it.${where}`);
      }
    }
    if (notes.length === 0) return outcome;
    return { ...outcome, text: `${outcome.text}${notes.join('')}` };
  }

  private async afterInteractiveAction(
    tabId: number,
    rt: RunRuntime,
    message: string,
    exec: ExecResult | undefined,
    noNavNote = '',
    attachScreenshot = true,
    forceScreenshot = false
  ): Promise<ToolOutcome> {
    const childOut = await this.handlePendingChildTab(tabId, rt, message);
    if (childOut) return childOut;
    const loadingNote = stillLoadingNote(exec?.loadTimedOut);
    if (exec?.effect === 'url_changed') {
      this.clearPageCache(tabId);
      const arrived = await this.arrivedPageText(tabId, rt);
      return await this.observed(tabId, `${message}${loadingNote}${arrived}`, exec, true, forceScreenshot);
    }
    return await this.observed(tabId, `${message}${loadingNote}${noNavNote}`, exec, attachScreenshot, forceScreenshot);
  }

  private async research(name: string, args: JsonObject): Promise<ToolOutcome> {
    const settings = await Promise.resolve(this.runtime?.settings ? this.runtime.settings() : Storage.getSettings()).catch(() => null);
    const research = normalizeResearch(settings?.research);
    if (!research.enabled) {
      return { text: `Error: web research is off in Settings > Research, so ${name} did not run. Use the tab, or tell the user.`, isError: true };
    }
    const deps = { fetchImpl: this.researchFetch ?? undefined, signal: this.runtime?.control.stepSignal() };
    try {
      if (name === 'web_search') {
        const out = await webSearch(args, research, deps);
        const result: ToolOutcome = { text: out.text };
        if (out.isError) result.isError = true;
        return result;
      }
      const out = await fetchUrl(args, deps);
      const result: ToolOutcome = { text: out.text };
      if (out.isError) result.isError = true;
      if (out.label) result.label = out.label;
      return result;
    } catch (error) {
      Logger.error('MCP Server', `Tool ${name} failed`, error);
      return { text: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }

  private screenshotDepsFor(tabId: number, signal?: AbortSignal): ScreenshotDeps {
    if (this.screenshotDeps) return this.screenshotDeps(tabId);
    const rt = this.runtime;
    const stepSig = rt?.control.stepSignal?.();
    const effectiveSignal = combineSignals(stepSig, signal);
    const controlFor = (override?: { signal?: AbortSignal; stopRequested?: boolean; pauseRequested?: boolean }) => ({
      signal: combineSignals(effectiveSignal, override?.signal),
      stopRequested: override?.stopRequested ?? rt?.control.stopRequested,
      pauseRequested: override?.pauseRequested ?? rt?.control.pauseRequested
    });
    return {
      isTabInScope: (tId) => (rt ? rt.browser.isTabInScope(tId) : Promise.resolve(false)),
      sendCommand: (tId, method, params, control) => this.sendCdp(tId, method, params, controlFor(control)),
      page: chromePagePort(effectiveSignal),
      signal: effectiveSignal
    };
  }

  private async sendCdp(
    tabId: number,
    method: string,
    params: JsonObject,
    control?: { signal?: AbortSignal; stopRequested?: boolean; pauseRequested?: boolean }
  ): Promise<JsonObject> {
    if (control?.signal?.aborted || control?.stopRequested || control?.pauseRequested) {
      throw new Error(`CDP command ${method} aborted: stop or pause requested.`);
    }
    await cdp.attach(tabId, control?.signal);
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

  private async waitForViewportSettle(tabId: number, signal?: AbortSignal): Promise<void> {
    const clock = this.runtime?.clock;
    if (!clock) return;
    let prev: { width: number; height: number; devicePixelRatio: number };
    try {
      prev = await this.screenshotDepsFor(tabId, signal).page.probe(tabId);
    } catch {
      return;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      if (signal?.aborted) return;
      await clock.sleep(80, signal).catch(() => undefined);
      if (signal?.aborted) return;
      try {
        const next = await this.screenshotDepsFor(tabId, signal).page.probe(tabId);
        if (next.width === prev.width && next.height === prev.height && next.devicePixelRatio === prev.devicePixelRatio) {
          return;
        }
        prev = next;
      } catch {
        return;
      }
    }
  }

  private async takeScreenshot(tabId: number, signal?: AbortSignal): Promise<ToolOutcome> {
    if (this.visionUnavailable) {
      return {
        text: 'Error: this model cannot see pictures, so the screenshot was not taken. Use read_page instead.',
        isError: true
      };
    }
    try {
      let shot;
      try {
        shot = await captureScreenshot(tabId, this.screenshotDepsFor(tabId, signal));
      } catch (error) {
        if (error instanceof ScreenshotError && error.message === VIEWPORT_RESIZED_MESSAGE && !signal?.aborted) {
          await this.waitForViewportSettle(tabId, signal);
          shot = await captureScreenshot(tabId, this.screenshotDepsFor(tabId, signal));
        } else {
          throw error;
        }
      }
      const rt = this.runtime;
      const tabInfo = rt ? await rt.browser.tabInfo(tabId) : null;
      const tempFrame = makeFrame(
        {
          url: tabInfo?.url ?? '',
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
      const imageId = `shot-${crypto.randomUUID()}`;
      this.images.set(imageId, { data: shot.base64, mediaType: shot.mediaType, tabId });
      this.pruneImages();
      const how = this.coordinateSpace === 'per-mille'
        ? 'To click on it, give x and y on a 0-1000 scale of this picture.'
        : 'Coordinates you read off this picture are pixels in this picture.';
      const image: ImageContent = {
        type: 'image',
        data: shot.base64,
        mediaType: shot.mediaType,
        imageId,
        imageWidth: shot.imageWidth,
        imageHeight: shot.imageHeight,
        tabId,
      };
      if (tempFrame.url) image.url = tempFrame.url;
      if (shotKey) image.shotKey = shotKey;
      return {
        text: `${samePicture ? `${SAME_PICTURE_NOTE} ` : ''}Captured the visible page (${shot.imageWidth}x${shot.imageHeight}, ${shot.mediaType}). ${how}`,
        image,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const why = error instanceof ScreenshotError ? error.message : `Error: the screenshot failed: ${msg}`;
      Logger.info('MCP Server', `Screenshot failed: ${why}`);
      return { text: `${why} Read the page text with read_page instead.`, isError: true };
    }
  }

  private async describePointOnPage(tabId: number, point: { x: number; y: number }): Promise<PointDescription> {
    return await describePoint(this.framePort, tabId, point);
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

  private async attachFreshScreenshot(tabId: number, result: ToolOutcome, note: string, backgroundNote = '', forceScreenshot = false): Promise<ToolOutcome> {
    if (this.visionUnavailable || result.image) return result;
    const info = await this.runtime?.browser.tabInfo(tabId).catch(() => null);
    if (info?.active === false) {
      if (backgroundNote) result.text += backgroundNote;
      return result;
    }
    await this.waitForViewportSettle(tabId);
    const shot = await this.takeScreenshot(tabId);
    if (shot.image && !shot.isError && (forceScreenshot || !shot.text.startsWith(SAME_PICTURE_NOTE))) {
      result.image = shot.image;
      result.text += note;
    }
    return result;
  }

  private async observed(tabId: number, text: string, exec: ExecResult | undefined, attachScreenshot = true, forceScreenshot = false): Promise<ToolOutcome> {
    const urlChanged = exec?.effect === 'url_changed';
    const urlAfter = urlChanged && exec.urlAfter ? exec.urlAfter : undefined;
    if (exec?.effectDetail?.textHash) this.lastObservedTextHash.set(tabId, exec.effectDetail.textHash);
    const line = observationLine(exec?.effectDetail, urlAfter);
    const result: ToolOutcome = { text: `${text}${this.dialogNote(tabId)}\n${line}` };
    if (attachScreenshot && (forceScreenshot || shouldAttachActionScreenshot(exec?.effectDetail, urlAfter, urlChanged))) {
      const note = isLargeChange(exec?.effectDetail)
        ? '\nThe view changed a lot: a fresh screenshot of it is attached.'
        : forceScreenshot
          ? '\nA fresh screenshot of the page is attached.'
          : '\nThe view changed: a fresh screenshot of it is attached.';
      return await this.attachFreshScreenshot(tabId, result, note, '', forceScreenshot);
    }
    return result;
  }

  setCoordinateSpace(space: CoordinateSpace): void {
    this.coordinateSpace = space;
  }

  async pagePreview(targetTabId?: number, signal?: AbortSignal): Promise<string> {
    const rt = this.runtime;
    const tabId = targetTabId ?? (rt ? rt.tabs.activeTabId ?? rt.tabs.ownerTabId : null);
    if (!rt || !tabId) return '';
    const effectiveSignal = combineSignals(rt.control.stepSignal?.(), signal);
    try {
      const snapshot = await takeSnapshot(tabId, { showBadges: false, maxElements: 0 }, {
        isTabInScope: (id) => this.tabInScope(id, rt),
        sleep: (ms) => rt.clock.sleep(ms, effectiveSignal),
        signal: effectiveSignal
      });
      return snapshot.pageText || '(page has no text)';
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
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
      return `${head}\nPAGE TEXT PREVIEW (plain text start only; call read_page for full text, frames, and link URLs, or get_page_elements/find for clickable IDs):\n${wrapUntrusted(sourceOf(snapshot.url || ''), snapshot.pageText || '(page has no text)')}`;
    } catch {
      return '';
    }
  }

  private async run(
    tabId: number,
    action: ActionPayload,
    rt: RunRuntime
  ): Promise<RunActionOutcome> {
    const settings = await Promise.resolve(rt.settings?.()).catch(() => null);
    const activeDocId = this.docIds.get(tabId);
    const staleDocId = activeDocId ? undefined : this.staleDocIds.get(tabId);
    const docId = activeDocId ?? staleDocId;
    const outcome: ExecResult = await executeAction(tabId, action, {
      runRuntime: rt,
      docId,
      signal: rt.control.stepSignal(),
      actionDelayMs: Number(settings?.actionDelayMs) > 0 ? Number(settings?.actionDelayMs) : undefined,
      frames: this.framePort
    });
    if (outcome.success) return { ok: true, result: { text: '' }, exec: outcome };
    const rawWhy = outcome.error || outcome.message || 'the action did not go through';
    const why = staleDocId && action.element_id !== undefined && action.element_id !== null && !/Document navigated/i.test(rawWhy)
      ? `Document navigated; element [${String(action.element_id)}] is from before navigation. Call get_page_elements or find on the current page.`
      : rawWhy;
    Logger.info('MCP Server', `Tool action "${String(action.action)}" failed: ${why}`);
    const hint = /is covered by/i.test(why) && this.lastTyped.has(tabId)
      ? ' You just typed into a field: to submit it, call type again with submit=true (it presses Enter) instead of clicking.'
      : '';
    return { ok: false, result: { text: `Error: ${why}${hint}${this.dialogNote(tabId)}`, isError: true }, exec: outcome };
  }
}
