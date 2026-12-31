import { normalizeTabUrl } from '../browser/tabSession.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';

export const REPEAT_HINT_PREFIX = 'Hint (repeated step):';

export const ALREADY_OPEN_TAB = /^Tab \[\d+\] already has /;

export const STALL_AT = 8;

export const STALL_TEXT = `You have taken ${STALL_AT} steps without new data or a finished plan step. Say in reason what you are looking for and whether the tools can show it. Then save what you have with save_data, mark finished plan steps with update_plan, take a different approach, or finish with outcome partial and say what is missing.`;

export const STALL_END_TEXT = `STALLED: ${STALL_AT * 2} steps in a row brought no new data and finished no plan step. Call finish now with what you have (save nothing more), with outcome partial, and say what is missing and why.`;

export const STALL_FALLBACK_TEXT = `The run stopped: it made no progress for ${STALL_AT * 2} steps in a row.`;

export interface StepContext {
  planFirst?: boolean;
  url?: string;
  tabId?: number;
  taskProgress?: boolean;
  neutral?: boolean;
}

export const REFLECTION_TEXT = 'Your last steps changed nothing on the page: say what failed, then choose a different approach (another tool, keyboard, research) or finish with what you know and the exact next steps for the user.';

export const REFLECTION_WINDOW = 6;
export const REFLECTION_THRESHOLD = 4;
export const REPEAT_AT = 2;
export const COORDINATE_GRID = 24;

const READ_TOOLS = new Set(['read_page', 'query_table', 'get_page_elements', 'find', 'take_screenshot', 'web_search', 'fetch_url', 'list_tabs']);

const TAB_TOOLS = new Set(['open_tab', 'switch_tab', 'close_tab']);

const NOT_COUNTED = new Set(['update_plan', 'save_data', 'finish']);

const QUIET_OBSERVATION = /(^|\n)Observation: nothing in view changed/;
const DID_NOT_MOVE = /^Did not move:/;
const SAME_NOTE = /^(Same picture as your last screenshot\.|Same text as your last read\.)/m;

function normalizedElementId(raw: JsonValue | undefined): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

function isCoordClick(tool: string, args: JsonObject | null | undefined): boolean {
  if (tool !== 'click' || !args) return false;
  if (normalizedElementId(args.element_id) !== undefined) return false;
  const x = args.x;
  const y = args.y;
  return x !== null && x !== undefined && x !== '' && y !== null && y !== undefined && y !== ''
    && Number.isFinite(Number(x)) && Number.isFinite(Number(y));
}

function normalizedValue(key: string, value: JsonValue | undefined): JsonValue | undefined {
  if ((key === 'x' || key === 'y') && Number.isFinite(Number(value)) && value !== null && value !== '') {
    return Math.round(Number(value) / COORDINATE_GRID);
  }
  if (typeof value === 'string') return value.replaceAll(/\s+/g, ' ').trim();
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v));
  return value;
}

export function stepKey(tool: string, args: JsonObject | null | undefined): string {
  const source = args && typeof args === 'object' ? args : {};
  const parts: Array<string> = [];
  for (const key of Object.keys(source).sort()) {
    if (key === 'reason') continue;
    if (key === 'element_id') {
      const id = normalizedElementId(source[key]);
      if (id !== undefined) parts.push(`element_id=${id}`);
      continue;
    }
    const rawVal = tool === 'open_tab' && key === 'url' && typeof source[key] === 'string'
      ? normalizeTabUrl(source[key])
      : source[key];
    const value = normalizedValue(key, rawVal);
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${key}=${JSON.stringify(value)}`);
  }
  return `${tool}(${parts.join(',')})`;
}

type Verdict = 'progress' | 'none' | 'pending';

function stripSameNote(text: string): string {
  return String(text || '').replace(SAME_NOTE, '').trim();
}

export function actionChangedNothing(tool: string, result: string): boolean {
  const text = String(result || '');
  if ((tool === 'scroll' || tool === 'go_back' || tool === 'go_forward' || tool === 'switch_tab' || tool === 'open_tab') && DID_NOT_MOVE.test(text)) return true;
  return QUIET_OBSERVATION.test(text);
}

export function repeatHint(tool: string, times: number): string {
  const head = `${REPEAT_HINT_PREFIX} you ran this same ${tool} ${times} times and it changed nothing.`;
  switch (tool) {
    case 'click':
      return `${head} Do not click it again. If it is a code editor or text area, call type with its element_id and mode="replace" (or click inside once, then type without element_id). Otherwise check the target with find or read_page, or use the keyboard (press_key).`;
    case 'scroll':
      return `${head} The page or panel did not move. Pass the element_id of the panel you want to move, or its x and y from a screenshot, or click inside the panel and press_key PageDown.`;
    case 'read_page':
    case 'get_page_elements':
    case 'find':
      return `${head} You got the same text again. Read another part with read_page {part}, read one element with element_id, or search the page with find.`;
    case 'query_table':
      return `${head} You got the same table result again. Adjust filter, group_by, columns, or table index, or use read_page instead.`;
    case 'web_search':
      return `${head} Search with other words, or read one of the results with fetch_url.`;
    case 'fetch_url':
      return `${head} You got the same text again. Read another part with part, look for lines with query, or fetch another address.`;
    case 'take_screenshot':
      return `${head} The picture did not change. Act on the page or read it instead of taking another screenshot.`;
    case 'type':
      return `${head} Click into the field first and type without element_id, or press_key select_all before you type.`;
    case 'hover':
      return `${head} Hovering there revealed nothing new. Click the element, use find, or take a different approach.`;
    case 'open_tab':
      return `${head} That URL is already open or was already opened. Work in the existing tab, navigate a temporary tab directly, or close finished tabs with close_tab.`;
    case 'wait':
      return `${head} Waiting did not change the page. Read the page or take a screenshot to check its state, take another action, or finish if nothing more can progress.`;
    default:
      return `${head} Do not repeat it: choose another tool or another approach.`;
  }
}

export interface ProgressNote {
  hint: string | null;
  reflect: boolean;
  stall: 0 | 1 | 2;
  noProgressInWindow: number;
  repeats: number;
}

interface StepEntry {
  tool: string;
  key: string;
  result: string;
  verdict: Verdict;
}

export type DiffPolarity = 'add' | 'remove' | 'both' | 'none';

export const SCROLL_STREAK_LIMIT = 6;

export function observationClause(text: string): string {
  const m = /(?:^|\n)(Observation:[^\n]*)/.exec(String(text || ''));
  return m ? m[1].trim() : '';
}

export function diffPolarity(text: string): DiffPolarity {
  const obs = observationClause(text);
  const m = /text in view changed \(([^;]*)\)(?:;|$)/.exec(obs);
  if (!m) return 'none';
  const inner = m[1].trim();
  const hasAdd = inner.startsWith('+"');
  const hasRemove = inner.startsWith('-"') || inner.includes('" -"');
  if (hasAdd && hasRemove) return 'both';
  if (hasAdd) return 'add';
  if (hasRemove) return 'remove';
  return 'none';
}

export function mergeScrollInterval(intervals: Array<[number, number]>, next: [number, number]): Array<[number, number]> {
  const lo = Math.min(next[0], next[1]);
  const hi = Math.max(next[0], next[1]);
  const pair: [number, number] = [lo, hi];
  const sorted = [...intervals, pair].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (!last || span[0] > last[1] + 1) {
      merged.push([span[0], span[1]]);
    } else if (span[1] > last[1]) {
      last[1] = span[1];
    }
  }
  return merged;
}

export class ProgressTracker {
  private steps: Array<StepEntry> = [];
  private noProgressByKey = new Map<string, number>();
  private lastReflectionAt = Number.NEGATIVE_INFINITY;
  private sinceProgress = 0;
  private stalls = 0;
  private readPlaces = new Set<string>();
  private lastUrlByTab = new Map<string, string>();
  private visitedScrolls = new Map<string, Array<[number, number]>>();
  private revisitScrollStreak = new Map<string, number>();
  private forwardScrollStreak = new Map<string, number>();
  private actedKeysByTab = new Map<string, Set<string>>();
  private recentMutatingByTab = new Map<string, Array<{ key: string; polarity: DiffPolarity; obs: string; url: string }>>();
  private coordClickStreakByTab = new Map<string, number>();
  private openedUrls = new Set<string>();

  reset(): void {
    this.steps = [];
    this.noProgressByKey.clear();
    this.lastReflectionAt = Number.NEGATIVE_INFINITY;
    this.sinceProgress = 0;
    this.stalls = 0;
    this.readPlaces.clear();
    this.lastUrlByTab.clear();
    this.visitedScrolls.clear();
    this.revisitScrollStreak.clear();
    this.forwardScrollStreak.clear();
    this.actedKeysByTab.clear();
    this.recentMutatingByTab.clear();
    this.coordClickStreakByTab.clear();
    this.openedUrls.clear();
  }

  private clearScrollVisits(tabScope?: string): void {
    if (!tabScope) {
      this.visitedScrolls.clear();
      this.revisitScrollStreak.clear();
      this.forwardScrollStreak.clear();
      return;
    }
    this.revisitScrollStreak.delete(tabScope);
    this.forwardScrollStreak.delete(tabScope);
    const prefix = `${tabScope}|`;
    for (const k of Array.from(this.visitedScrolls.keys())) {
      if (k.startsWith(prefix)) this.visitedScrolls.delete(k);
    }
  }

  private parseScrollMove(text: string): { label: string; dir: 'up' | 'down'; moved: number; top: number; max: number; grew: boolean } | null {
    const match = /^Scrolled (.+?) (down|up) (\d+)px, now at (\d+) of (\d+)px/.exec(text);
    if (!match) return null;
    const dir = match[2] === 'up' ? 'up' : 'down';
    return {
      label: match[1],
      dir,
      moved: Number(match[3]),
      top: Number(match[4]),
      max: Number(match[5]),
      grew: text.includes('more content loaded below')
    };
  }

  get stepsSinceProgress(): number {
    return this.sinceProgress;
  }

  private movedTask(tool: string, args: JsonObject, text: string, verdict: Verdict, ctx: StepContext): boolean {
    if (ctx.taskProgress) return true;
    if (NOT_COUNTED.has(tool)) return false;
    if (/^Error:/.test(text) || /^Refused:/.test(text)) return false;
    if (tool === 'navigate' || tool === 'go_back' || tool === 'go_forward') return verdict !== 'none';
    if (tool === 'open_tab') {
      if (verdict !== 'progress' || ALREADY_OPEN_TAB.test(text)) return false;
      const target = typeof args.url === 'string' ? normalizeTabUrl(args.url) : '';
      const finalUrl = typeof ctx.url === 'string' ? normalizeTabUrl(ctx.url) : '';
      const already = (Boolean(target) && this.openedUrls.has(target)) || (Boolean(finalUrl) && this.openedUrls.has(finalUrl));
      if (target) this.openedUrls.add(target);
      if (finalUrl) this.openedUrls.add(finalUrl);
      return !already;
    }
    if (!READ_TOOLS.has(tool)) return verdict === 'progress';
    const place = (key: string) => {
      if (this.readPlaces.has(key)) return false;
      this.readPlaces.add(key);
      return true;
    };
    const tabScope = ctx.tabId !== undefined ? `tab:${ctx.tabId} ` : '';
    if (tool === 'read_page' && normalizedElementId(args.element_id) === undefined) {
      return place(`${tabScope}page ${ctx.url || ''} part ${Number(args.part) || 1}`);
    }
    if (tool === 'query_table' && verdict === 'progress' && !/^No data tables or grids found/.test(text)) {
      return place(`${tabScope}table ${ctx.url || ''} ${stepKey(tool, args)}`);
    }
    if (tool === 'get_page_elements' && verdict === 'progress' && Boolean(text.trim()) && text.trim() !== '(no interactive elements found)') {
      return place(`${tabScope}elements ${ctx.url || ''}`);
    }
    if (tool === 'take_screenshot' && verdict === 'progress' && !SAME_NOTE.test(text)) {
      return place(`${tabScope}shot ${ctx.url || ''}`);
    }
    if (tool === 'web_search') return place(`search ${normalizedValue('query', args.query)}`);
    if (tool === 'fetch_url') return place(`fetch ${String(args.url || '')} part ${Number(args.part) || 1} ${normalizedValue('query', args.query) || ''}`);
    return false;
  }

  private stallOf(tool: string, args: JsonObject, text: string, verdict: Verdict, ctx: StepContext): 0 | 1 | 2 {
    if (ctx.neutral) return 0;
    if (this.movedTask(tool, args, text, verdict, ctx)) {
      this.sinceProgress = 0;
      this.stalls = 0;
      return 0;
    }
    this.sinceProgress += 1;
    if (this.sinceProgress < STALL_AT) return 0;
    this.sinceProgress = 0;
    this.stalls += 1;
    return this.stalls >= 2 ? 2 : 1;
  }

  get count(): number {
    return this.steps.length;
  }

  private isOscillating(key: string, text: string): { a: string; b: string } | null {
    if (this.steps.length < 3) return null;
    const s0 = this.steps.at(-3);
    const s1 = this.steps.at(-2);
    const s2 = this.steps.at(-1);
    if (!s0 || !s1 || !s2) return null;
    if (s0.key !== s2.key || s1.key !== key || s0.key === s1.key) return null;
    if (stripSameNote(s0.result) !== stripSameNote(s2.result)) return null;
    if (stripSameNote(s1.result) !== stripSameNote(text)) return null;
    return { a: s0.tool, b: s1.tool };
  }

  record(tool: string, args: JsonObject | null | undefined, result: string, ctx: StepContext = {}): ProgressNote {
    const nothing: ProgressNote = { hint: null, reflect: false, stall: 0, noProgressInWindow: this.noProgressInWindow(), repeats: 0 };
    if (ctx.planFirst) return nothing;
    const tabScope = ctx.tabId !== undefined ? `tab:${ctx.tabId}` : 'default';
    if (typeof ctx.url === 'string' && ctx.url) {
      const prevUrl = this.lastUrlByTab.get(tabScope);
      if (prevUrl !== undefined && prevUrl !== ctx.url) {
        for (const existing of Array.from(this.noProgressByKey.keys())) {
          if (ctx.tabId !== undefined ? existing.startsWith(`tab:${ctx.tabId}:`) : !existing.startsWith('tab:')) {
            this.noProgressByKey.delete(existing);
          }
        }
        this.clearScrollVisits(tabScope);
        this.actedKeysByTab.delete(tabScope);
        this.recentMutatingByTab.delete(tabScope);
        this.coordClickStreakByTab.delete(tabScope);
      }
      this.lastUrlByTab.set(tabScope, ctx.url);
    }
    if (ctx.taskProgress) {
      this.clearScrollVisits(ctx.tabId !== undefined ? tabScope : undefined);
      this.forwardScrollStreak.clear();
      if (ctx.tabId !== undefined) {
        this.actedKeysByTab.delete(tabScope);
        this.recentMutatingByTab.delete(tabScope);
        this.coordClickStreakByTab.delete(tabScope);
      } else {
        this.actedKeysByTab.clear();
        this.recentMutatingByTab.clear();
        this.coordClickStreakByTab.clear();
      }
    }
    if (NOT_COUNTED.has(tool)) {
      if (tool === 'finish') return nothing;
      return { ...nothing, stall: this.stallOf(tool, args || {}, String(result || ''), 'none', ctx) };
    }
    const rawKey = stepKey(tool, args);
    const key = ctx.tabId !== undefined ? `tab:${ctx.tabId}:${rawKey}` : rawKey;
    const text = String(result || '');
    const openUrl = tool === 'open_tab' && typeof args?.url === 'string' ? normalizeTabUrl(args.url) : '';
    const openFinalUrl = tool === 'open_tab' && typeof ctx.url === 'string' ? normalizeTabUrl(ctx.url) : '';
    const wasOpenedBefore = tool === 'open_tab'
      && ((Boolean(openUrl) && this.openedUrls.has(openUrl)) || (Boolean(openFinalUrl) && this.openedUrls.has(openFinalUrl)));
    let verdict = this.verdictOf(tool, key, text, wasOpenedBefore);
    let coordStreak = 0;
    const coordClick = isCoordClick(tool, args);
    if (coordClick && (verdict === 'none' || /^Error:/.test(text))) {
      coordStreak = (this.coordClickStreakByTab.get(tabScope) || 0) + 1;
      this.coordClickStreakByTab.set(tabScope, coordStreak);
      if (coordStreak >= 2) verdict = 'none';
    } else if (tool === 'get_page_elements' || tool === 'find' || (!READ_TOOLS.has(tool) && !TAB_TOOLS.has(tool) && tool !== 'wait' && verdict === 'progress')) {
      this.coordClickStreakByTab.delete(tabScope);
    }
    let isScrollRevisit = false;
    let revisitStreak = 0;
    let isLongScroll = false;
    let longScrollStreak = 0;
    let isToggleLoop = false;
    if (tool === 'scroll' && !DID_NOT_MOVE.test(text) && !/^(?:Error|Refused):/.test(text)) {
      const moved = this.parseScrollMove(text);
      if (moved) {
        const visitKey = `${tabScope}|${ctx.url || ''}|${moved.label}`;
        const origin = Math.max(0, moved.dir === 'down' ? moved.top - moved.moved : moved.top + moved.moved);
        let seen = this.visitedScrolls.get(visitKey) ?? [];
        if (seen.length === 0) seen = [[origin, origin]];
        const tol = Math.min(120, Math.floor(moved.moved * 0.5));
        const revisited = !moved.grew && seen.some(([lo, hi]) => moved.top >= lo - tol && moved.top <= hi + tol);
        if (revisited) {
          verdict = 'none';
          isScrollRevisit = true;
          revisitStreak = (this.revisitScrollStreak.get(tabScope) || 0) + 1;
          this.revisitScrollStreak.set(tabScope, revisitStreak);
        } else {
          const isJump = args?.direction === 'top' || args?.direction === 'bottom';
          const span: [number, number] = isJump ? [moved.top, moved.top] : [Math.min(origin, moved.top), Math.max(origin, moved.top)];
          this.visitedScrolls.set(visitKey, mergeScrollInterval(seen, span));
          this.revisitScrollStreak.delete(tabScope);
          longScrollStreak = (this.forwardScrollStreak.get(tabScope) || 0) + 1;
          this.forwardScrollStreak.set(tabScope, longScrollStreak);
          if (longScrollStreak >= SCROLL_STREAK_LIMIT) {
            verdict = 'none';
            isLongScroll = true;
          }
        }
      }
    } else if (tool === 'open_tab' && verdict === 'progress' && !ALREADY_OPEN_TAB.test(text) && !wasOpenedBefore && !/^(?:Error|Refused):/.test(text)) {
      this.forwardScrollStreak.clear();
    } else if (tool === 'find' && verdict === 'progress' && !/^(?:Error|Refused):/.test(text)) {
      this.forwardScrollStreak.delete(tabScope);
    } else if ((tool === 'navigate' || tool === 'go_back' || tool === 'go_forward') && verdict === 'progress') {
      this.forwardScrollStreak.delete(tabScope);
      this.recentMutatingByTab.delete(tabScope);
    } else if (!READ_TOOLS.has(tool) && !TAB_TOOLS.has(tool) && tool !== 'wait' && verdict === 'progress' && !/^(?:Error|Refused):/.test(text)) {
      const acted = this.actedKeysByTab.get(tabScope) ?? new Set<string>();
      const majorViewChange = /(^|\n)(The view changed a lot:|NOW ON:)/.test(text);
      const navigatedView = /(^|\n)NOW ON:/.test(text);
      const isDismissKey = tool === 'press_key' && /^(?:escape|esc|tab)$/i.test(String(args?.key ?? '').trim());
      if (navigatedView) {
        this.recentMutatingByTab.delete(tabScope);
      } else {
        const obs = observationClause(text);
        const polarity = diffPolarity(text);
        const curUrl = ctx.url || '';
        const recent = this.recentMutatingByTab.get(tabScope) ?? [];
        if (recent.length >= 2) {
          const prev2 = recent.at(-2);
          const prev1 = recent.at(-1);
          if (prev2 && prev1) {
            const sameControl = prev2.key === key && prev1.key === key && prev2.url === curUrl && prev1.url === curUrl;
            const altPolarity = (prev2.polarity === 'add' && prev1.polarity === 'remove' && polarity === 'add')
              || (prev2.polarity === 'remove' && prev1.polarity === 'add' && polarity === 'remove');
            const twoCycleObs = Boolean(obs) && prev2.obs === obs && prev1.obs !== obs;
            if (sameControl && (altPolarity || twoCycleObs)) {
              isToggleLoop = true;
              verdict = 'none';
            }
          }
        }
        this.recentMutatingByTab.set(tabScope, [...recent, { key, polarity, obs, url: curUrl }].slice(-2));
      }
      if (!isToggleLoop && (!isDismissKey || majorViewChange)) {
        this.forwardScrollStreak.delete(tabScope);
        if (!acted.has(key) || majorViewChange) {
          acted.add(key);
          this.actedKeysByTab.set(tabScope, acted);
          this.clearScrollVisits(tabScope);
        }
      }
    }
    const osc = ctx.taskProgress ? null : this.isOscillating(key, text);
    const stall = this.stallOf(tool, args || {}, text, osc ? 'none' : verdict, ctx);

    const previous = this.steps.at(-1);
    if (previous && previous.verdict === 'pending' && tool !== 'wait') {
      const unchangedRead = READ_TOOLS.has(tool) && verdict === 'none';
      previous.verdict = unchangedRead ? 'none' : 'progress';
      if (unchangedRead) this.bump(previous.key);
    }

    this.steps.push({ tool, key, result: text, verdict });
    let repeats = 0;
    if (verdict === 'none' && !isScrollRevisit && !isLongScroll && !isToggleLoop) repeats = this.bump(key);

    let consecutiveWaits = 0;
    if (tool === 'wait' && verdict !== 'progress') {
      for (let i = this.steps.length - 1; i >= 0 && this.steps[i].tool === 'wait' && this.steps[i].verdict !== 'progress'; i--) {
        consecutiveWaits++;
      }
    }

    const inWindow = this.noProgressInWindow();
    const byIdentity = READ_TOOLS.has(tool) || /^Error:/.test(text) || (tool === 'open_tab' && (ALREADY_OPEN_TAB.test(text) || wasOpenedBefore));
    const times = byIdentity ? repeats + 1 : repeats;
    let hint: string | null = null;
    if (isToggleLoop) {
      hint = 'Hint (toggle loop): you clicked this same control repeatedly and it is toggling the same UI open and closed. Stop clicking it: call get_page_elements or find to get the new element IDs inside the opened panel, or click a visible option by coordinates from the screenshot.';
      repeats = 3;
    } else if (isScrollRevisit) {
      if (revisitStreak >= 2) {
        hint = 'Hint (repeated scroll): you already scrolled through this part of the page without acting or saving data. Use find, an on-page filter/search, scroll direction "top"/"bottom", or finish with what you found.';
        repeats = revisitStreak;
      }
    } else if (isLongScroll) {
      hint = `Hint (long scroll): you have scrolled ${longScrollStreak} screens in a row without acting on any item, using find/search/filter, or saving data. Stop scrolling blindly: test/open a visible candidate item, use find or an on-page filter/search, or finish with what you have.`;
      repeats = longScrollStreak;
    } else if (coordClick && coordStreak >= 2 && repeats < REPEAT_AT) {
      hint = `Hint (coordinate clicks): your last ${coordStreak} coordinate clicks changed nothing or failed. Stop guessing x/y coordinates: call get_page_elements or find and act using element_id.`;
      repeats = Math.max(repeats, coordStreak);
    } else if (verdict === 'none' && times >= REPEAT_AT) {
      hint = repeatHint(tool, times);
    }
    if (!hint && osc) {
      hint = `Hint (oscillating): you alternated between ${osc.a} and ${osc.b} twice with the same outcomes. Stop repeating this pair and choose a different approach.`;
      repeats = Math.max(repeats, 2);
    } else if (!hint && tool === 'wait' && verdict !== 'progress' && consecutiveWaits >= 4) {
      hint = repeatHint('wait', consecutiveWaits);
      repeats = consecutiveWaits;
    }
    const reflect = inWindow >= REFLECTION_THRESHOLD && this.steps.length - this.lastReflectionAt >= REFLECTION_WINDOW;
    if (reflect) this.lastReflectionAt = this.steps.length;
    return { hint, reflect, stall, noProgressInWindow: inWindow, repeats };
  }

  private bump(key: string): number {
    const n = (this.noProgressByKey.get(key) || 0) + 1;
    this.noProgressByKey.set(key, n);
    return n;
  }

  private noProgressInWindow(): number {
    return this.steps.slice(-REFLECTION_WINDOW).filter((s) => s.verdict === 'none').length;
  }

  private verdictOf(tool: string, key: string, text: string, wasOpenedBefore = false): Verdict {
    if (tool === 'wait') {
      if (/The page updated since your last view:/.test(text)) return 'progress';
      if (actionChangedNothing(tool, text)) return 'none';
      if (/(^|\n)Observation: unknown\b/.test(text)) return 'pending';
      if (/(^|\n)Observation:[^\n]*text in view unknown/.test(text) && !/(url now |focus moved to |scrolled )/.test(text)) return 'pending';
      if (/\bNOW ON:/.test(text) || /(^|\n)Observation:/.test(text)) return 'progress';
      return 'pending';
    }
    if (READ_TOOLS.has(tool)) {
      if (SAME_NOTE.test(text)) return 'none';
      const earlier = [...this.steps].reverse().find((s) => s.key === key);
      return earlier && earlier.result === text ? 'none' : 'progress';
    }
    if (actionChangedNothing(tool, text)) return 'none';
    if (tool === 'open_tab' && (ALREADY_OPEN_TAB.test(text) || wasOpenedBefore)) return 'none';
    if (/^Error:/.test(text)) {
      const earlier = [...this.steps].reverse().find((s) => s.key === key);
      if (earlier && earlier.result === text) return 'none';
    }
    return 'progress';
  }
}
