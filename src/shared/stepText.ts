
import type { JsonObject } from './json.ts';

const MODIFIER_NAMES: Map<string, string> = new Map([
  ['ctrl', 'Ctrl'],
  ['alt', 'Alt'],
  ['shift', 'Shift'],
  ['meta', 'Meta'],
]);

function short(value: unknown, max = 80): string {
  const text = String(value ?? '').replaceAll(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isPoint(x: unknown, y: unknown): boolean {
  const real = (v: unknown) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
  return real(x) && real(y);
}

export function describeStep(tool: string, args: JsonObject = {}, label = ''): string {
  const target = label ? short(label.replace(/^\s*\[\d+\]\s*/, '').replace(/^([a-z0-9-]+)\[[^\]]*\]/i, '$1'), 60) : '';
  const element = (id: unknown) => `element [${id}]${target ? ` ${target}` : ''}`;
  let what: string;
  switch (tool) {
    case 'navigate': what = `Opening ${short(args.url, 120)}`; break;
    case 'open_tab': what = `Opening ${short(args.url, 120)} in a new tab`; break;
    case 'list_tabs': what = 'Listing open tabs in the Tark group'; break;
    case 'switch_tab': what = `Switching to tab [${args.tab_id}]`; break;
    case 'close_tab': what = args.tab_id !== undefined && args.tab_id !== null ? `Closing tab [${args.tab_id}]` : 'Closing the current temporary tab'; break;
    case 'click': {
      const verb = args.button === 'right' ? 'Right-clicking' : args.click_count === 2 ? 'Double-clicking' : args.click_count === 3 ? 'Triple-clicking' : 'Clicking';
      what = args.element_id !== undefined && args.element_id !== null
        ? `${verb} ${element(args.element_id)}`
        : isPoint(args.x, args.y)
          ? `${verb} at (${args.x}, ${args.y}) on the screenshot`
          : `${verb} at a point on the screenshot`;
      break;
    }
    case 'hover':
      what = args.element_id !== undefined && args.element_id !== null
        ? `Hovering over ${element(args.element_id)}`
        : isPoint(args.x, args.y)
          ? `Hovering at (${args.x}, ${args.y}) on the screenshot`
          : 'Hovering at a point on the screenshot';
      break;
    case 'type': {
      const into = args.element_id !== undefined && args.element_id !== null ? element(args.element_id) : 'the focused element';
      const verb = args.mode === 'append' ? 'Appending' : args.mode === 'insert' ? 'Inserting' : 'Typing';
      const prep = args.mode === 'append' ? 'to' : 'into';
      const len = String(args.text ?? '').length;
      what = `${verb} ${len} ${len === 1 ? 'character' : 'characters'} ${prep} ${into}${args.submit ? ' and submitting' : ''}`;
      break;
    }
    case 'press_key': {
      const mods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : [];
      const key = args.key === 'select_all' ? 'select all' : String(args.key ?? '');
      what = `Pressing ${[...mods.map((m: string) => MODIFIER_NAMES.get(m) || m), key].join('+')}`;
      break;
    }
    case 'scroll': {
      const dir = typeof args.direction === 'string' && args.direction ? args.direction : 'down';
      const pages = typeof args.pages === 'number' ? args.pages : 0;
      const move = dir === 'top' || dir === 'bottom'
        ? `Scrolling to the ${dir}`
        : `Scrolling ${dir}${Number.isInteger(pages) && pages > 1 ? ` (${pages} screens)` : ''}`;
      what = `${move}${args.element_id !== undefined && args.element_id !== null ? ` the area of ${element(args.element_id)}` : isPoint(args.x, args.y) ? ` at (${args.x}, ${args.y}) on the screenshot` : ''}`;
      break;
    }
    case 'read_page': {
      const partNum = typeof args.part === 'number' ? args.part : 0;
      const part = Number.isInteger(partNum) && partNum > 1 ? ` (part ${partNum})` : '';
      what = args.element_id !== undefined && args.element_id !== null ? `Reading the text of ${element(args.element_id)}${part}` : `Reading the page text${part}`;
      break;
    }
    case 'query_table': {
      const where = args.source === 'saved' ? 'saved records' : 'page tables';
      const which = typeof args.table === 'number' ? ` #${args.table}` : '';
      what = `Querying ${where}${which}`;
      break;
    }
    case 'web_search': what = `Searching the web for "${short(args.query, 80)}"`; break;
    case 'fetch_url': {
      const partNum = typeof args.part === 'number' ? args.part : 0;
      const part = Number.isInteger(partNum) && partNum > 1 ? ` (part ${partNum})` : '';
      const lines = typeof args.query === 'string' && args.query.trim() ? `, lines with "${short(args.query, 40)}"` : '';
      what = `Fetching ${short(args.url, 120)}${part}${lines}`;
      break;
    }
    case 'get_page_elements': what = 'Listing the elements on the page it can act on'; break;
    case 'find': what = `Searching the page for "${short(args.query, 60)}"`; break;
    case 'take_screenshot': what = 'Taking a screenshot to look at the page'; break;
    case 'wait': what = `Waiting ${Number(args.amount) || 0} s for the page`; break;
    case 'go_back': what = 'Going back to the previous page'; break;
    case 'go_forward': what = 'Going forward'; break;
    case 'update_plan': {
      const steps = Array.isArray(args.plan) ? args.plan.length : 0;
      const done = Array.isArray(args.done) ? args.done.length : 0;
      what = steps
        ? `Planning the work in ${steps} step${steps === 1 ? '' : 's'}`
        : `Marking ${done} plan step${done === 1 ? '' : 's'} done`;
      break;
    }
    case 'save_data': {
      const n = Array.isArray(args.records) ? args.records.length : 0;
      what = `Saving ${n} record${n === 1 ? '' : 's'}`;
      break;
    }
    case 'finish': what = 'Finishing with the answer'; break;
    default: what = `Calling ${tool}`;
  }
  const reason = short(args.reason, 140);
  return reason ? `${what} - ${reason}` : what;
}
