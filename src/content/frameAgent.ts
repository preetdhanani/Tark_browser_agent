
import { extractFullPageTextFromDocument, readRootOf } from './pageText.ts';
import { collectLinks } from './pageLinks.ts';
import type { PageLink } from './pageLinks.ts';
import { describePoint, maskSensitiveFields, maskedFieldRefusal, masksStillHold, removeSensitiveMasks, snapPoint } from './screenshotPrivacy.ts';
import type { PointFrameRoute, PointSnap } from './screenshotPrivacy.ts';
import { runScrollAction } from './scrollActions.ts';
import type { ScrollActionResponse } from './scrollActions.ts';
import { framePathKeyOf, framePathOf, pathKey, shownFrames } from './frameIds.ts';
import { MASKED_FIELD_KINDS } from '../shared/maskedFields.ts';
import { isJsonObject } from '../shared/json.ts';
import type { JsonObject, JsonValue } from '../shared/json.ts';
import type { ScrollBox } from './scrollMeasure.ts';

declare global {
  interface Window {
    __tarkFrameAgent?: boolean;
  }
}

export const FRAME_MIN_WIDTH = 200;
export const FRAME_MIN_HEIGHT = 100;
export const FRAME_TEXT_CAP = 60_000;

export interface FrameRequestPayload {
  shownFramePaths?: JsonValue;
  path?: JsonValue;
  action?: JsonValue;
  x?: JsonValue;
  y?: JsonValue;
  snap?: JsonValue;
  element_id?: JsonValue;
  direction?: JsonValue;
  bottomQuietMs?: JsonValue;
  maxMs?: JsonValue;
  quietMs?: JsonValue;
  delta?: JsonValue;
  to?: JsonValue;
}

export interface FrameRequest {
  action?: JsonValue;
  payload?: FrameRequestPayload;
}

export interface FrameTextResponse {
  success: true;
  text: string;
  skipped?: string;
  origin?: string;
  links?: Array<PageLink>;
}

export interface FrameMaskResponse {
  success: boolean;
  path?: string;
  error?: string;
}

export interface FramePointResponse {
  success: boolean;
  what: string;
  interactive?: boolean;
  fieldKind?: string;
  error?: string;
  isSubmitControl?: boolean;
  formTarget?: { formActionHost?: string; formMethod?: 'get' };
  formHasMaskedField?: boolean;
  snapped?: PointSnap;
  frame?: PointFrameRoute;
  frameUnresolvable?: boolean;
}

export interface FrameErrorResponse {
  success: false;
  error: string;
}

export type FrameMessageResponse =
  | FrameTextResponse
  | FrameMaskResponse
  | FramePointResponse
  | ScrollActionResponse
  | FrameErrorResponse;

export async function answerFrameMessage(
  request: FrameRequest | JsonObject | null | undefined,
  doc: Document,
  win: Window
): Promise<FrameMessageResponse | null> {
  const action = request && typeof request.action === 'string' ? request.action : '';
  const payload = request && isJsonObject(request.payload) ? request.payload : undefined;
  const host = (() => {
    try {
      return win.location.host || win.location.protocol;
    } catch {
      return 'another site';
    }
  })();
  switch (action) {
    case 'FRAME_TEXT': {
      const width = win.innerWidth || 0;
      const height = win.innerHeight || 0;
      if (width < FRAME_MIN_WIDTH || height < FRAME_MIN_HEIGHT) return { success: true, text: '', skipped: `the frame is only ${width}x${height}` };
      const text = extractFullPageTextFromDocument(doc, win);
      let origin: string;
      try {
        origin = win.location.origin;
      } catch {
        origin = host;
      }
      let base: string;
      try {
        base = win.location.href;
      } catch {
        base = 'https://localhost/';
      }
      if (!origin || origin === 'null') origin = base || host;
      return { success: true, origin, text: String(text || '').slice(0, FRAME_TEXT_CAP), links: collectLinks(readRootOf(doc), base) };
    }
    case 'FRAME_MASK': {
      const path = framePathOf(win);
      if (!path || !path.length) return { success: false, error: 'the frame path could not be read' };
      maskSensitiveFields(doc, win, shownFrames(payload && payload.shownFramePaths));
      return { success: true, path: pathKey(path) };
    }
    case 'FRAME_MASK_CHECK': {
      const path = framePathOf(win);
      const samePath = !!path && pathKey(path) === String(payload && payload.path);
      return { success: samePath && masksStillHold(doc) };
    }
    case 'FRAME_UNMASK':
      removeSensitiveMasks(doc);
      return { success: true };
    case 'FRAME_SCROLL': {
      const frameWords = `the embedded frame (${host})`;
      const label = (box: ScrollBox, words: string) => (box ? `${words} in ${frameWords}` : frameWords);
      const result = await runScrollAction(payload, doc, win, { framePathOf: framePathKeyOf, label });
      return result || { success: false, error: `unknown scroll action ${JSON.stringify(payload && payload.action)}` };
    }
    case 'FRAME_DESCRIBE_POINT': {
      let x = Number(payload && payload.x);
      let y = Number(payload && payload.y);
      const snap = payload && payload.snap ? snapPoint(doc, x, y) : null;
      if (snap) {
        x = snap.x;
        y = snap.y;
      }
      const point = describePoint(doc, x, y);
      if (point.fieldKind && MASKED_FIELD_KINDS.has(point.fieldKind)) {
        return {
          success: false,
          fieldKind: point.fieldKind,
          what: point.what,
          error: maskedFieldRefusal(point.fieldKind)
        };
      }
      const out: FramePointResponse = {
        success: true,
        what: point.what,
        interactive: point.interactive
      };
      if (point.isSubmitControl) out.isSubmitControl = true;
      if (point.formTarget) out.formTarget = point.formTarget;
      if (point.formHasMaskedField) out.formHasMaskedField = true;
      if (snap) out.snapped = snap;
      if (point.frame) out.frame = point.frame;
      if (point.frameUnresolvable) out.frameUnresolvable = true;
      return out;
    }
    case 'FRAME_VERIFY_CLICK_POINT': {
      const x = Number(payload && payload.x);
      const y = Number(payload && payload.y);
      const point = describePoint(doc, x, y);
      const out: FramePointResponse = {
        success: true,
        what: point.what
      };
      if (point.fieldKind) out.fieldKind = point.fieldKind;
      if (point.isSubmitControl) out.isSubmitControl = true;
      if (point.formTarget) out.formTarget = point.formTarget;
      if (point.formHasMaskedField) out.formHasMaskedField = true;
      if (point.frame) out.frame = point.frame;
      if (point.frameUnresolvable) out.frameUnresolvable = true;
      return out;
    }
  }
  return null;
}

export function installFrameAgent(win: Window & typeof globalThis): void {
  if (!win || win.top === win || win.__tarkFrameAgent) return;
  const runtime = win.chrome && win.chrome.runtime;
  if (!runtime || !runtime.onMessage) return;
  win.__tarkFrameAgent = true;
  runtime.onMessage.addListener((request: JsonValue, _sender: chrome.runtime.MessageSender, sendResponse: (r: FrameMessageResponse) => void) => {
    if (!isJsonObject(request) || typeof request.action !== 'string' || !request.action.startsWith('FRAME_')) return false;
    const actionName = request.action;
    answerFrameMessage(request, win.document, win).then(
      (answer) => sendResponse(answer || { success: false, error: `unknown frame action ${actionName}` }),
      (error: unknown) => {
        const message = error && typeof error === 'object' && 'message' in error && error.message
          ? String(error.message)
          : String(error);
        sendResponse({ success: false, error: message });
      }
    );
    return true;
  });
}

if (typeof window !== 'undefined') installFrameAgent(window);
