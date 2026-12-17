import { FRAME_ANSWER_MS, TOP_FRAME, frameIdAtPath } from '../../browser/frames.ts';
import type { FramePort } from '../../browser/frames.ts';
import { TAB_ANSWER_TIMEOUT_MS } from '../../browser/input.ts';
import type { ActionPayload, ApprovedClickFacts } from '../../browser/input.ts';
import type { CoordinateFrame, LivePageState } from '../../browser/screenshotFrame.ts';
import { checkFrame, imageToViewport, isInsideFrame, outOfFrameMessage } from '../../browser/screenshotFrame.ts';
import type { ScreenshotDeps } from '../../browser/screenshot.ts';
import type { CoordinateReading } from '../../llm/coordinates.ts';
import { toPicturePixels } from '../../llm/coordinates.ts';
import { raceTimeout } from '../../timing.ts';
import { isJsonObject } from '../../../shared/json.ts';
import type { JsonObject } from '../../../shared/json.ts';
import { BOT_CHECK_PATTERN } from '../../../shared/safetyPatterns.ts';
import { TOOL_MAP } from '../tools.ts';
import { safeOriginOf } from './args.ts';
import { CONFIRM_DECLINED_TEXT, botCheckPointRefusal, sensitiveActionDecision } from './refusals.ts';
import type { ElementSecurity, FormTarget, ToolHandlerContext, ToolOutcome } from './types.ts';
import type { RunRuntime } from '../../runner/runtimeRegistry.ts';

interface PointFormTarget {
  formActionHost?: string;
  formMethod?: 'get';
}

interface PointFrameRouteResponse {
  path?: string;
  offset?: { left?: number; top?: number };
  point?: { x: number; y: number };
}

export interface PointMessageResponse {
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

export interface PointDescription {
  what: string;
  interactive: boolean;
  refused?: string;
  snapped?: { x: number; y: number; distance: number; what?: string };
  fieldKind?: string;
  isSubmitControl?: boolean;
  formTarget?: FormTarget;
  formHasMaskedField?: boolean;
}

export interface ViewportMapping {
  point: { x: number; y: number };
  frame: CoordinateFrame;
  reading: CoordinateReading;
}

function toPointMessageResponse(raw: JsonObject | null): PointMessageResponse | null {
  if (!raw) return null;
  const out: PointMessageResponse = {};
  if (typeof raw.success === 'boolean') out.success = raw.success;
  if (typeof raw.error === 'string') out.error = raw.error;
  if (typeof raw.what === 'string') out.what = raw.what;
  if (typeof raw.interactive === 'boolean') out.interactive = raw.interactive;
  if (typeof raw.fieldKind === 'string') out.fieldKind = raw.fieldKind;
  if (typeof raw.isSubmitControl === 'boolean') out.isSubmitControl = raw.isSubmitControl;
  if (typeof raw.formHasMaskedField === 'boolean') out.formHasMaskedField = raw.formHasMaskedField;
  if (typeof raw.frameUnresolvable === 'boolean') out.frameUnresolvable = raw.frameUnresolvable;
  if (isJsonObject(raw.formTarget)) {
    const formTarget: PointFormTarget = {};
    if (typeof raw.formTarget.formActionHost === 'string') formTarget.formActionHost = raw.formTarget.formActionHost;
    if (raw.formTarget.formMethod === 'get') formTarget.formMethod = 'get';
    out.formTarget = formTarget;
  }
  if (isJsonObject(raw.frame)) {
    const frame: PointFrameRouteResponse = {};
    if (typeof raw.frame.path === 'string') frame.path = raw.frame.path;
    if (isJsonObject(raw.frame.offset)) {
      frame.offset = {
        left: typeof raw.frame.offset.left === 'number' ? raw.frame.offset.left : undefined,
        top: typeof raw.frame.offset.top === 'number' ? raw.frame.offset.top : undefined,
      };
    }
    if (isJsonObject(raw.frame.point) && typeof raw.frame.point.x === 'number' && typeof raw.frame.point.y === 'number') {
      frame.point = { x: raw.frame.point.x, y: raw.frame.point.y };
    }
    out.frame = frame;
  }
  if (isJsonObject(raw.snapped)) {
    out.snapped = {
      x: typeof raw.snapped.x === 'number' ? raw.snapped.x : undefined,
      y: typeof raw.snapped.y === 'number' ? raw.snapped.y : undefined,
      distance: typeof raw.snapped.distance === 'number' ? raw.snapped.distance : undefined,
      what: typeof raw.snapped.what === 'string' ? raw.snapped.what : undefined,
    };
  }
  return out;
}

export async function readLiveState(tabId: number, rt: RunRuntime, deps: ScreenshotDeps): Promise<LivePageState> {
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

export function shotKeyOf(url: string, state: LivePageState): string | null {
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

export function pictureToViewport(
  ctx: ToolHandlerContext,
  tabId: number,
  args: JsonObject
): ViewportMapping | { error: string } {
  const frame = ctx.frames.get(tabId) ?? null;
  if (!frame) return { error: 'Error: no screenshot has been taken for this tab yet. Take one before using x and y.' };
  const read = toPicturePixels(ctx.coordinateSpace, Number(args.x), Number(args.y), { width: frame.imageWidth, height: frame.imageHeight });
  const scaleEnd = read.reading === 'fraction' ? 1 : 1000;
  const atEdge = (value: number, raw: number, size: number) => (read.reading !== 'pixels' && raw <= scaleEnd && value >= size ? size - 1 : value);
  const x = atEdge(read.x, Number(args.x), frame.imageWidth);
  const y = atEdge(read.y, Number(args.y), frame.imageHeight);
  if (!isInsideFrame(frame, x, y)) {
    return {
      error: ctx.coordinateSpace === 'per-mille'
        ? `Error: (${Number(args.x)}, ${Number(args.y)}) is outside the picture. x and y are positions from 0 to 1000 of the picture (${frame.imageWidth}x${frame.imageHeight}), not pixels. If the page changed, take a new screenshot first.`
        : outOfFrameMessage(frame, Number(args.x), Number(args.y))
    };
  }
  return { point: imageToViewport(frame, x, y), frame, reading: read.reading };
}

export async function describePoint(
  framePort: FramePort,
  tabId: number,
  point: { x: number; y: number }
): Promise<PointDescription> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.sendMessage) return { what: '', interactive: false };
  try {
    const response = await raceTimeout<PointMessageResponse | null>(
      TAB_ANSWER_TIMEOUT_MS,
      undefined,
      (finish) => {
        chrome.tabs.sendMessage(tabId, { action: 'DESCRIBE_POINT', payload: { ...point, snap: true } }, TOP_FRAME, (resp: PointMessageResponse | undefined) => {
          finish(chrome.runtime?.lastError ? null : resp ?? null);
        });
      },
      () => new Error('timeout')
    );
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
      const frameId = await frameIdAtPath(tabId, String(route.path || ''), framePort).catch(() => null);
      if (!frameId || !route.point) {
        return { what: String(current.what || ''), interactive: false, refused: frameFailure };
      }
      const innerRaw = await framePort.send(
        tabId,
        { frameId },
        { action: 'FRAME_DESCRIBE_POINT', payload: { x: route.point.x, y: route.point.y, snap: true } },
        FRAME_ANSWER_MS
      ).catch(() => null);
      const inner = toPointMessageResponse(innerRaw);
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
    let snapped: PointDescription['snapped'];
    if (snap && Number.isFinite(Number(snap.x)) && Number.isFinite(Number(snap.y))) {
      snapped = {
        x: Number(snap.x) + offsetX,
        y: Number(snap.y) + offsetY,
        distance: Number(snap.distance) || 0,
      };
      if (snap.what) snapped.what = String(snap.what);
    }
    const description: PointDescription = {
      what: String(current.what || ''),
      interactive: current.interactive === true,
    };
    if (current.fieldKind) description.fieldKind = String(current.fieldKind);
    if (current.isSubmitControl !== undefined) description.isSubmitControl = current.isSubmitControl === true;
    if (current.formTarget && typeof current.formTarget === 'object') description.formTarget = current.formTarget;
    if (current.formHasMaskedField !== undefined) description.formHasMaskedField = current.formHasMaskedField === true;
    if (snapped) description.snapped = snapped;
    return description;
  } catch {
    return { what: '', interactive: false };
  }
}

export async function clickAtCoordinates(
  tabId: number,
  args: JsonObject,
  rt: RunRuntime,
  ctx: ToolHandlerContext
): Promise<ToolOutcome> {
  const mapped = pictureToViewport(ctx, tabId, args);
  if ('error' in mapped) return { text: mapped.error, isError: true };
  const { frame } = mapped;

  const live = await readLiveState(tabId, rt, ctx.screenshotDepsFor(tabId));
  const check = checkFrame(frame, live);
  if (!check.ok) {
    return { text: check.reason || 'Error: the screenshot is out of date. Take a new one.', isError: true };
  }

  let point = mapped.point;

  const described = await describePoint(ctx.framePort, tabId, point);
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
    const targetOrigin = safeOriginOf(pageUrl);
    if (!ctx.originApproved(targetOrigin)) {
      const approved = await ctx.requestConfirmation({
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
  const rawClickCount = typeof args?.click_count === 'number' ? args.click_count : Number.NaN;
  const clickCount = Number.isInteger(rawClickCount) && rawClickCount >= 1 && rawClickCount <= 3 ? rawClickCount : 1;
  const approvedClick: ApprovedClickFacts = {
    what: described.snapped?.what || described.what || '',
    isSubmitControl: described.isSubmitControl === true,
    formActionHost: described.formTarget?.formActionHost || '',
    formHasMaskedField: described.formHasMaskedField === true,
  };
  const clickAtAction: ActionPayload = {
    action: 'click_at',
    x: point.x,
    y: point.y,
    approvedClick,
  };
  if (button !== 'left') clickAtAction.button = button;
  if (clickCount !== 1) clickAtAction.click_count = clickCount;
  const outcome = await ctx.run(tabId, clickAtAction, rt);
  if (!outcome.ok) return outcome.result;
  ctx.lastTyped.delete(tabId);
  const where = `(${Number(args.x)}, ${Number(args.y)})${mapped.reading === 'pixels' ? ' in the picture' : mapped.reading === 'fraction' ? ' (a fraction of the picture)' : ' on the 0-1000 scale'}`;
  const snapped = described.snapped ? `, moved ${described.snapped.distance} px onto the control next to it` : '';
  const hit = described.what ? ` - ${described.what}${described.interactive ? '' : ', which is not a control'}` : '';
  const verb = button === 'right' ? 'Right-clicked' : clickCount === 2 ? 'Double-clicked' : clickCount === 3 ? 'Triple-clicked' : 'Clicked';
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  return await ctx.afterInteractiveAction(
    tabId,
    rt,
    `${verb} at ${where}${snapped}${hit}${reasonSuffix}`,
    outcome.exec
  );
}

export async function hoverAtCoordinates(
  tabId: number,
  args: JsonObject,
  rt: RunRuntime,
  ctx: ToolHandlerContext
): Promise<ToolOutcome> {
  const mapped = pictureToViewport(ctx, tabId, args);
  if ('error' in mapped) return { text: mapped.error, isError: true };
  const { frame } = mapped;

  const live = await readLiveState(tabId, rt, ctx.screenshotDepsFor(tabId));
  const check = checkFrame(frame, live);
  if (!check.ok) {
    return { text: check.reason || 'Error: the screenshot is out of date. Take a new one.', isError: true };
  }

  let point = mapped.point;
  const described = await describePoint(ctx.framePort, tabId, point);
  if (described.refused) return { text: described.refused, isError: true };
  if (described.what && BOT_CHECK_PATTERN.test(described.what)) {
    return { text: botCheckPointRefusal(described.what), isError: true };
  }
  if (described.snapped) point = { x: described.snapped.x, y: described.snapped.y };

  const outcome = await ctx.run(tabId, { action: 'hover_at', x: point.x, y: point.y }, rt);
  if (!outcome.ok) return outcome.result;
  const where = `(${Number(args.x)}, ${Number(args.y)})${mapped.reading === 'pixels' ? ' in the picture' : mapped.reading === 'fraction' ? ' (a fraction of the picture)' : ' on the 0-1000 scale'}`;
  const hit = described.what ? ` - ${described.what}` : '';
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  return await ctx.afterInteractiveAction(
    tabId,
    rt,
    `Hovered at ${where}${hit}${reasonSuffix}`,
    outcome.exec
  );
}
