
export const REPEAT_HINT_PREFIX = 'Hint (repeated step):';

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

const READ_TOOLS = new Set(['read_page', 'get_page_elements', 'find', 'take_screenshot', 'web_search', 'fetch_url', 'list_tabs']);

const TAB_TOOLS = new Set(['open_tab', 'switch_tab', 'close_tab']);

const NOT_COUNTED = new Set(['update_plan', 'save_data', 'finish']);

const QUIET_OBSERVATION = /(^|\n)Observation: nothing in view changed/;
const DID_NOT_MOVE = /^Did not move:/;
const SAME_NOTE = /^(Same picture as your last screenshot\.|Same text as your last read\.)/m;

function normalizedElementId(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

function normalizedValue(key: string, value: unknown): unknown {
  if ((key === 'x' || key === 'y') && Number.isFinite(Number(value)) && value !== null && value !== '') {
    return Math.round(Number(value) / COORDINATE_GRID);
  }
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v));
  return value;
}

export function stepKey(tool: string, args: Record<string, any> | null | undefined): string {
  const source = args && typeof args === 'object' ? args : {};
  const parts: string[] = [];
  for (const key of Object.keys(source).sort()) {
    if (key === 'reason') continue;
    if (key === 'element_id') {
      const id = normalizedElementId(source[key]);
      if (id !== undefined) parts.push(`element_id=${id}`);
      continue;
    }
    const value = normalizedValue(key, source[key]);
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
  if ((tool === 'scroll' || tool === 'go_back' || tool === 'go_forward' || tool === 'switch_tab') && DID_NOT_MOVE.test(text)) return true;
  return QUIET_OBSERVATION.test(text);
}

export function repeatHint(tool: string, times: number): string {
  const head = `${REPEAT_HINT_PREFIX} you ran this same ${tool} ${times} times and it changed nothing.`;
  switch (tool) {
    case 'click':
      return `${head} Do not click it again. If it is a code editor or text area: click inside it once, then press_key select_all, then type without element_id. Otherwise check the target with find or read_page, or use the keyboard (press_key).`;
    case 'scroll':
      return `${head} The page or panel did not move. Pass the element_id of the panel you want to move, or its x and y from a screenshot, or click inside the panel and press_key PageDown.`;
    case 'read_page':
    case 'get_page_elements':
    case 'find':
      return `${head} You got the same text again. Read another part with read_page {part}, read one element with element_id, or search the page with find.`;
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

export class ProgressTracker {
  private steps: StepEntry[] = [];
  private noProgressByKey = new Map<string, number>();
  private lastReflectionAt = Number.NEGATIVE_INFINITY;
  private sinceProgress = 0;
  private stalls = 0;
  private readPlaces = new Set<string>();
  private lastUrlByTab = new Map<string, string>();
  private visitedScrolls = new Map<string, number[]>();
  private revisitScrollStreak = new Map<string, number>();
  private actedKeysByTab = new Map<string, Set<string>>();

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
    this.actedKeysByTab.clear();
  }

  private clearScrollVisits(tabScope?: string): void {
    if (!tabScope) {
      this.visitedScrolls.clear();
      this.revisitScrollStreak.clear();
      return;
    }
    this.revisitScrollStreak.delete(tabScope);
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

  private movedTask(tool: string, args: Record<string, any>, text: string, verdict: Verdict, ctx: StepContext): boolean {
    if (ctx.taskProgress) return true;
    if (NOT_COUNTED.has(tool)) return false;
    if (/^Error:/.test(text) || /^Refused:/.test(text)) return false;
    if (tool === 'navigate' || tool === 'go_back' || tool === 'go_forward') return verdict !== 'none';
    if (!READ_TOOLS.has(tool)) return verdict === 'progress';
    const place = (key: string) => {
      if (this.readPlaces.has(key)) return false;
      this.readPlaces.add(key);
      return true;
    };
    if (tool === 'read_page' && normalizedElementId(args.element_id) === undefined) {
      const tabScope = ctx.tabId !== undefined ? `tab:${ctx.tabId} ` : '';
      return place(`${tabScope}page ${ctx.url || ''} part ${Number(args.part) || 1}`);
    }
    if (tool === 'web_search') return place(`search ${normalizedValue('query', args.query)}`);
    if (tool === 'fetch_url') return place(`fetch ${String(args.url || '')} part ${Number(args.part) || 1} ${normalizedValue('query', args.query) || ''}`);
    return false;
  }

  private stallOf(tool: string, args: Record<string, any>, text: string, verdict: Verdict, ctx: StepContext): 0 | 1 | 2 {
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
    const s0 = this.steps[this.steps.length - 3];
    const s1 = this.steps[this.steps.length - 2];
    const s2 = this.steps[this.steps.length - 1];
    if (s0.key !== s2.key || s1.key !== key || s0.key === s1.key) return null;
    if (stripSameNote(s0.result) !== stripSameNote(s2.result)) return null;
    if (stripSameNote(s1.result) !== stripSameNote(text)) return null;
    return { a: s0.tool, b: s1.tool };
  }

  record(tool: string, args: Record<string, any> | null | undefined, result: string, ctx: StepContext = {}): ProgressNote {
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
      }
      this.lastUrlByTab.set(tabScope, ctx.url);
    }
    if (ctx.taskProgress) {
      this.clearScrollVisits(ctx.tabId !== undefined ? tabScope : undefined);
      if (ctx.tabId !== undefined) this.actedKeysByTab.delete(tabScope);
      else this.actedKeysByTab.clear();
    }
    if (NOT_COUNTED.has(tool)) {
      if (tool === 'finish') return nothing;
      return { ...nothing, stall: this.stallOf(tool, args || {}, String(result || ''), 'none', ctx) };
    }
    const rawKey = stepKey(tool, args);
    const key = ctx.tabId !== undefined ? `tab:${ctx.tabId}:${rawKey}` : rawKey;
    const text = String(result || '');
    let verdict = this.verdictOf(tool, key, text);
    let isScrollRevisit = false;
    let revisitStreak = 0;
    if (tool === 'scroll' && !DID_NOT_MOVE.test(text) && !/^(?:Error|Refused):/.test(text)) {
      const moved = this.parseScrollMove(text);
      if (moved) {
        const visitKey = `${tabScope}|${ctx.url || ''}|${moved.label}`;
        const seen = this.visitedScrolls.get(visitKey) ?? [];
        if (seen.length === 0) {
          const origin = Math.max(0, moved.dir === 'down' ? moved.top - moved.moved : moved.top + moved.moved);
          seen.push(origin);
        }
        const nearPx = Math.min(350, Math.max(60, moved.moved));
        const revisited = !moved.grew && seen.some((prev) => Math.abs(moved.top - prev) < nearPx);
        if (revisited) {
          verdict = 'none';
          isScrollRevisit = true;
          revisitStreak = (this.revisitScrollStreak.get(tabScope) || 0) + 1;
          this.revisitScrollStreak.set(tabScope, revisitStreak);
        } else {
          seen.push(moved.top);
          this.visitedScrolls.set(visitKey, seen);
          this.revisitScrollStreak.delete(tabScope);
        }
      }
    } else if (!READ_TOOLS.has(tool) && !TAB_TOOLS.has(tool) && tool !== 'wait' && verdict === 'progress' && !/^(?:Error|Refused):/.test(text)) {
      const acted = this.actedKeysByTab.get(tabScope) ?? new Set<string>();
      const majorViewChange = /(^|\n)(The view changed a lot:|NOW ON:)/.test(text);
      if (!acted.has(key) || majorViewChange) {
        acted.add(key);
        this.actedKeysByTab.set(tabScope, acted);
        this.clearScrollVisits(tabScope);
      }
    }
    const osc = ctx.taskProgress ? null : this.isOscillating(key, text);
    const stall = this.stallOf(tool, args || {}, text, osc ? 'none' : verdict, ctx);

    const previous = this.steps[this.steps.length - 1];
    if (previous && previous.verdict === 'pending' && tool !== 'wait') {
      const unchangedRead = READ_TOOLS.has(tool) && verdict === 'none';
      previous.verdict = unchangedRead ? 'none' : 'progress';
      if (unchangedRead) this.bump(previous.key);
    }

    this.steps.push({ tool, key, result: text, verdict });
    let repeats = 0;
    if (verdict === 'none' && !isScrollRevisit) repeats = this.bump(key);

    let consecutiveWaits = 0;
    if (tool === 'wait' && verdict !== 'progress') {
      for (let i = this.steps.length - 1; i >= 0 && this.steps[i].tool === 'wait' && this.steps[i].verdict !== 'progress'; i--) {
        consecutiveWaits++;
      }
    }

    const inWindow = this.noProgressInWindow();
    const byIdentity = READ_TOOLS.has(tool) || /^Error:/.test(text);
    const times = byIdentity ? repeats + 1 : repeats;
    let hint: string | null = null;
    if (isScrollRevisit) {
      if (revisitStreak >= 2) {
        hint = 'Hint (repeated scroll): you already scrolled through this part of the page without acting or saving data. Use find, an on-page filter/search, scroll direction "top"/"bottom", or finish with what you found.';
        repeats = revisitStreak;
      }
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

  private verdictOf(tool: string, key: string, text: string): Verdict {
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
    if (/^Error:/.test(text)) {
      const earlier = [...this.steps].reverse().find((s) => s.key === key);
      if (earlier && earlier.result === text) return 'none';
    }
    return 'progress';
  }
}
