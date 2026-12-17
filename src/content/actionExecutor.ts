
import { renderBadges, removeBadges } from './badges.ts';
import type { BadgeElementItem } from './badges.ts';
import {
  ensureCursorOverlay,
  animateCursor,
  showClickEffect,
  highlightElement,
  clearActiveHighlights
} from './cursor.ts';
import { maskSensitiveFields, masksStillHold, removeSensitiveMasks, describePoint, snapPoint, maskedFieldRefusal } from './screenshotPrivacy.ts';
import type { PointDescription, PointSnap } from './screenshotPrivacy.ts';
import { resolveElement, resolveElementDetailed } from './resolve.ts';
import { framePathKeyOf, shownFrames } from './frameIds.ts';
import { describeElement, setFieldValue, doClick, doType, execute } from './actions.ts';
import type { ActionExecutionContext, ActionPayload, ClickResult, ExecuteActionResult, SetFieldValueResult, TypeResult } from './actions.ts';
import type { ScrollActionResponse } from './scrollActions.ts';
import type { JsonObject } from '../shared/json.ts';

export class ActionExecutor implements ActionExecutionContext {
  badgeContainer: HTMLElement | null;
  cursorContainer: HTMLElement | null;
  cursorEl: HTMLElement | null;
  cursorFadeTimer: ReturnType<typeof setTimeout> | null;
  hiddenUi = new Map<HTMLElement, string>();
  doc?: Document;
  win?: Window & typeof globalThis;

  constructor(doc?: Document, win?: Window & typeof globalThis) {
    this.badgeContainer = null;
    this.cursorContainer = null;
    this.cursorEl = null;
    this.cursorFadeTimer = null;
    this.doc = doc;
    this.win = win;
  }

  private getDoc(): Document | null {
    return this.doc || (typeof document !== 'undefined' ? document : null);
  }

  private getWin(): (Window & typeof globalThis) | undefined {
    return this.win || (typeof window !== 'undefined' ? window : undefined);
  }

  renderBadges(elements: Array<BadgeElementItem>): void {
    this.badgeContainer = renderBadges(elements, this.getDoc(), this.getWin());
  }

  removeBadges(): void {
    removeBadges(this.badgeContainer, this.getDoc());
    this.badgeContainer = null;
  }

  ensureCursorOverlay(): void {
    const state = ensureCursorOverlay(this.cursorContainer, this.cursorEl, this.getDoc());
    this.cursorContainer = state.container;
    this.cursorEl = state.pointer;
  }

  animateCursor(x: number, y: number): void {
    this.ensureCursorOverlay();
    animateCursor(
      x,
      y,
      this.cursorEl,
      () => this.cursorFadeTimer,
      (t) => {
        this.cursorFadeTimer = t;
      }
    );
  }

  showClickEffect(x: number, y: number): void {
    this.ensureCursorOverlay();
    this.animateCursor(x, y);
    showClickEffect(x, y, this.cursorContainer, this.cursorEl, this.getDoc());
  }

  highlightElement(el: Element | null): void {
    highlightElement(el);
  }

  hideAgentUi(shownFramePaths: unknown = []): void {
    clearActiveHighlights();
    const doc = this.getDoc();
    if (!doc || !doc.getElementById) return;
    const containers = ['tark-badge-container', 'tark-cursor-container'];
    for (const id of containers) {
      const el = doc.getElementById(id);
      if (!el || !el.style) continue;
      if (!this.hiddenUi.has(el)) this.hiddenUi.set(el, el.style.visibility);
      el.style.visibility = 'hidden';
    }
    maskSensitiveFields(doc, this.getWin(), shownFrames(shownFramePaths));
  }

  masksHold(): boolean {
    return masksStillHold(this.getDoc());
  }

  framePathOf(frame: HTMLIFrameElement): string | null {
    return framePathKeyOf(frame);
  }

  showAgentUi(): void {
    for (const [el, visibility] of this.hiddenUi) {
      if (el && el.style) el.style.visibility = visibility;
    }
    this.hiddenUi.clear();
    removeSensitiveMasks(this.getDoc());
  }

  describePoint(x: number, y: number): PointDescription {
    const doc = this.getDoc();
    if (!doc) return { what: 'nothing', interactive: false };
    return describePoint(doc, x, y);
  }

  snapPoint(x: number, y: number): PointSnap | null {
    const doc = this.getDoc();
    if (!doc) return null;
    return snapPoint(doc, x, y);
  }

  maskedFieldRefusal(kind: string): string {
    return maskedFieldRefusal(kind);
  }

  resolveElement(elementId: number | string): Element | null {
    return resolveElement(elementId, this.getDoc(), this.getWin());
  }

  resolveElementDetailed(elementId: number | string): { element: Element | null; recoveredBy?: 'stable-id' } {
    return resolveElementDetailed(elementId, this.getDoc(), this.getWin());
  }

  describeElement(el: Element | null): string {
    return describeElement(el);
  }

  setFieldValue(el: Element, text: unknown): SetFieldValueResult {
    return setFieldValue(el, text);
  }

  doClick(elementId: number | string): ClickResult {
    return doClick(elementId, this, this.getWin());
  }

  doType(elementId: number | string, text: unknown, submit: unknown = false, mode: 'replace' | 'append' | 'insert' = 'replace'): TypeResult {
    return doType(elementId, text, submit, this, mode);
  }

  execute(actionPayload: ActionPayload | JsonObject): Promise<ExecuteActionResult | ScrollActionResponse | null> {
    return execute(actionPayload, this, this.getDoc(), this.getWin());
  }
}
