
import type { JsonValue } from '../shared/json.ts';
import { pickScrollTarget, positionOf, scrollInstantly, scrollToEdge, settledPosition, stepOf, visibleRect } from './scrollMeasure.ts';
import type { ScrollBox, ScrollPosition } from './scrollMeasure.ts';
import { isAttached } from './refMap.ts';
import { deepHit } from './screenshotPrivacy.ts';

const FRAME_MIN_SHARE = 0.3;

export interface ContentOffset {
  left: number;
  top: number;
}

export interface FrameRoute {
  path: string;
  offset: ContentOffset;
  point?: { x: number; y: number };
}

export interface ScrollEnv {
  resolveElement?: (id: number | string) => Element | null;
  framePathOf?: (frame: HTMLIFrameElement) => string | null;
  label?: (box: ScrollBox, label: string) => string;
}

export interface ScrollPayload {
  action?: JsonValue;
  element_id?: JsonValue;
  direction?: JsonValue;
  x?: JsonValue;
  y?: JsonValue;
  bottomQuietMs?: JsonValue;
  maxMs?: JsonValue;
  quietMs?: JsonValue;
  delta?: JsonValue;
  to?: JsonValue;
}

export interface ScrollActionResult extends ScrollPosition {
  moved?: number;
  label?: string;
  point?: { x: number; y: number };
  step?: number;
  frame?: FrameRoute;
}

export interface ScrollActionSuccess {
  success: true;
  result: ScrollActionResult;
}

export interface ScrollActionFailure {
  success: false;
  error: string;
}

export type ScrollActionResponse = ScrollActionSuccess | ScrollActionFailure;

let scrollBox: ScrollBox = null;

function liveScrollBox(doc: Document): ScrollBox {
  return scrollBox && isAttached(scrollBox, doc) ? scrollBox : null;
}

function positionPayload(position: ScrollPosition): ScrollPosition {
  return { top: position.top, max: position.max, height: position.height, atTop: position.atTop, atBottom: position.atBottom };
}

function contentOffset(frame: HTMLIFrameElement, win: Window): ContentOffset {
  const r = frame.getBoundingClientRect();
  let padLeft: number;
  let padTop: number;
  try {
    const style = win.getComputedStyle(frame);
    padLeft = Number.parseFloat(style.paddingLeft || '') || 0;
    padTop = Number.parseFloat(style.paddingTop || '') || 0;
  } catch {
    padLeft = 0;
    padTop = 0;
  }
  return { left: r.left + (frame.clientLeft || 0) + padLeft, top: r.top + (frame.clientTop || 0) + padTop };
}

function isFrame(el: Element | null | undefined): el is HTMLIFrameElement {
  return !!el && (el.tagName || '').toLowerCase() === 'iframe';
}

export function frameToScroll(
  doc: Document,
  win: Window,
  at: { direction: 'up' | 'down'; element?: Element | null; point?: { x: number; y: number } | null; hit?: Element | null; before: ScrollPosition },
  framePathOf: ((frame: HTMLIFrameElement) => string | null) | undefined
): FrameRoute | null {
  if (!framePathOf || at.element) return null;
  const pathOf = (frame: HTMLIFrameElement) => {
    try {
      const path = framePathOf(frame);
      return typeof path === 'string' && path !== '' ? path : null;
    } catch {
      return null;
    }
  };
  if (at.point) {
    if (!isFrame(at.hit)) return null;
    const path = pathOf(at.hit);
    if (!path) return null;
    const offset = contentOffset(at.hit, win);
    return { path, offset, point: { x: Math.round(at.point.x - offset.left), y: Math.round(at.point.y - offset.top) } };
  }
  const stuck = at.direction === 'down' ? at.before.atBottom : at.before.atTop;
  if (!stuck) return null;
  const viewport = (win.innerWidth || 0) * (win.innerHeight || 0);
  let best: HTMLIFrameElement | null = null;
  let bestArea = 0;
  for (const frame of Array.from(doc.querySelectorAll<HTMLIFrameElement>('iframe'))) {
    const r = visibleRect(frame, win);
    const area = r ? (r.right - r.left) * (r.bottom - r.top) : 0;
    if (area > bestArea) {
      best = frame;
      bestArea = area;
    }
  }
  if (!best || viewport <= 0 || bestArea < viewport * FRAME_MIN_SHARE) return null;
  const path = pathOf(best);
  return path ? { path, offset: contentOffset(best, win) } : null;
}

export async function runScrollAction(
  payload: ScrollPayload | null | undefined,
  doc: Document | null | undefined,
  win: Window | null | undefined,
  env: ScrollEnv = {}
): Promise<ScrollActionResponse | null> {
  const p = payload ?? {};
  const action = typeof p.action === 'string' ? p.action : '';
  const direction = typeof p.direction === 'string' ? p.direction : undefined;
  const element_id = typeof p.element_id === 'number' || typeof p.element_id === 'string' ? p.element_id : null;
  if (!action || !['scroll', 'scroll_target', 'scroll_measure', 'scroll_fallback', 'scroll_jump'].includes(action)) return null;
  if (!doc || !win) return { success: false, error: 'scroll needs a page.' };
  const words = (box: ScrollBox, label: string) => (env.label ? env.label(box, label) : label);
  const bottomQuietMs = Number(p.bottomQuietMs) > 0 ? Number(p.bottomQuietMs) : undefined;
  switch (action) {
    case 'scroll': {
      const picked = pickScrollTarget(doc, win, {});
      const before = positionOf(picked.box, doc, win);
      const sign = direction === 'up' ? -1 : 1;
      scrollInstantly(picked.box, win, sign * stepOf(before));
      const after = positionOf(picked.box, doc, win);
      return { success: true, result: { moved: after.top - before.top, label: words(picked.box, picked.label), ...positionPayload(after) } };
    }
    case 'scroll_target': {
      let element: Element | null = null;
      if (element_id !== null) {
        element = env.resolveElement ? env.resolveElement(element_id) : null;
        if (!element) return { success: false, error: `Element [${element_id}] is not on this page any more. Get the element list again, or scroll without element_id.` };
      }
      const hasPoint = Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)) && p.x !== null && p.y !== null && p.x !== undefined && p.y !== undefined;
      const point = hasPoint ? { x: Number(p.x), y: Number(p.y) } : null;
      const hit = point ? deepHit(doc, point.x, point.y) : null;
      const picked = pickScrollTarget(doc, win, { element, point, hit, direction: direction === 'up' ? 'up' : 'down' });
      scrollBox = picked.box;
      const before = positionOf(picked.box, doc, win);
      const frame = frameToScroll(doc, win, { direction: direction === 'up' ? 'up' : 'down', element, point, hit, before }, env.framePathOf);
      const result: ScrollActionResult = {
        point: picked.point,
        label: words(picked.box, picked.label),
        step: stepOf(before),
        ...positionPayload(before)
      };
      if (frame) result.frame = frame;
      return { success: true, result };
    }
    case 'scroll_measure': {
      const box = liveScrollBox(doc);
      const rawMaxMs = Number(p.maxMs) > 0 ? Number(p.maxMs) : undefined;
      const maxMs = bottomQuietMs ? Math.max(rawMaxMs ?? 1500, bottomQuietMs + 800) : rawMaxMs;
      const settled = await settledPosition(() => positionOf(box, doc, win), {
        quietMs: Number(p.quietMs) > 0 ? Number(p.quietMs) : undefined,
        bottomQuietMs,
        maxMs
      });
      return { success: true, result: positionPayload(settled) };
    }
    case 'scroll_fallback': {
      const box = liveScrollBox(doc);
      scrollInstantly(box, win, Number(p.delta) || 0);
      const maxMs = bottomQuietMs ? Math.max(1500, bottomQuietMs + 800) : 600;
      const settled = await settledPosition(() => positionOf(box, doc, win), { quietMs: 80, bottomQuietMs, maxMs });
      return { success: true, result: positionPayload(settled) };
    }
    case 'scroll_jump': {
      const box = liveScrollBox(doc);
      const to = p.to === 'top' ? 'top' : 'bottom';
      scrollToEdge(box, doc, win, to);
      const jumpBottomQuiet = to === 'bottom' ? (bottomQuietMs ?? 650) : undefined;
      const settled = await settledPosition(() => positionOf(box, doc, win), {
        quietMs: 80,
        bottomQuietMs: jumpBottomQuiet,
        maxMs: to === 'bottom' ? Math.max(1600, (jumpBottomQuiet ?? 650) + 800) : 600
      });
      return { success: true, result: positionPayload(settled) };
    }
  }
  return null;
}
