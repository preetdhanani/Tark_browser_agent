
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import type { EndReason, HistoryEntry } from '../types.ts';

export interface ToolCallInput {
  name: string;
  args: JsonObject;
}

export function mapToolToAction(name: string, args: JsonObject | null): JsonObject | null {
  const a = args || {};
  switch (name) {
    case 'read_page': {
      const out: JsonObject = { action: 'read_page' };
      if (typeof a.part === 'number' && Number.isInteger(a.part) && a.part > 1) out.part = a.part;
      if (a.element_id !== undefined && a.element_id !== null) out.element_id = a.element_id;
      return out;
    }
    case 'query_table': {
      const out: JsonObject = { action: 'query_table' };
      if (a.source === 'saved' || a.source === 'page') out.source = a.source;
      if (typeof a.table === 'number' && Number.isInteger(a.table) && a.table >= 1) out.table = a.table;
      if (typeof a.group_by === 'string' && a.group_by.trim()) out.group_by = a.group_by;
      return out;
    }
    case 'get_page_elements':
      return { action: 'get_page_elements' };
    case 'find':
      return { action: 'find_elements', query: a.query };
    case 'click': {
      const hasCoords = a.x !== undefined && a.x !== null && a.y !== undefined && a.y !== null;
      const out: JsonObject = hasCoords
        ? { action: 'click', x: a.x, y: a.y }
        : { action: 'click', element_id: a.element_id };
      if (a.button === 'right') out.button = 'right';
      if (a.click_count === 2 || a.click_count === 3) out.click_count = a.click_count;
      return out;
    }
    case 'hover':
      return a.x !== undefined && a.x !== null && a.y !== undefined && a.y !== null
        ? { action: 'hover', x: a.x, y: a.y }
        : { action: 'hover', element_id: a.element_id };
    case 'take_screenshot':
      return { action: 'take_screenshot' };
    case 'type': {
      const out: JsonObject = a.element_id !== undefined && a.element_id !== null
        ? { action: 'type', element_id: a.element_id, text: a.text }
        : { action: 'type', text: a.text };
      if (a.mode === 'append' || a.mode === 'insert') out.mode = a.mode;
      return out;
    }
    case 'press_key':
      return Array.isArray(a.modifiers) && a.modifiers.length
        ? { action: 'press_key', key: a.key, modifiers: a.modifiers }
        : { action: 'press_key', key: a.key };
    case 'scroll': {
      const hasCoords = a.x !== undefined && a.x !== null && a.y !== undefined && a.y !== null;
      const out: JsonObject = a.element_id !== undefined && a.element_id !== null
        ? { action: 'scroll', direction: a.direction, element_id: a.element_id }
        : hasCoords
          ? { action: 'scroll', direction: a.direction, x: a.x, y: a.y }
          : { action: 'scroll', direction: a.direction };
      if ((a.direction === 'up' || a.direction === 'down') && typeof a.pages === 'number' && Number.isInteger(a.pages) && a.pages > 1) {
        out.pages = Math.min(5, a.pages);
      }
      return out;
    }
    case 'navigate':
      return { action: 'navigate', url: a.url };
    case 'open_tab':
      return { action: 'open_tab', url: a.url };
    case 'list_tabs':
      return { action: 'list_tabs' };
    case 'switch_tab':
      return { action: 'switch_tab', tab_id: a.tab_id };
    case 'close_tab':
      return a.tab_id !== undefined && a.tab_id !== null
        ? { action: 'close_tab', tab_id: a.tab_id }
        : { action: 'close_tab' };
    case 'web_search':
      return { action: 'web_search', query: a.query };
    case 'fetch_url': {
      const out: JsonObject = { action: 'fetch_url', url: a.url };
      if (typeof a.part === 'number' && Number.isInteger(a.part) && a.part > 1) out.part = a.part;
      if (typeof a.query === 'string' && a.query.trim()) out.query = a.query;
      return out;
    }
    case 'wait':
      return { action: 'wait', amount: a.amount };
    case 'go_back':
      return { action: 'go_back' };
    case 'go_forward':
      return { action: 'go_forward' };
    case 'update_plan':
      return null;
    case 'save_data':
      return { action: 'save_data', count: Array.isArray(a.records) ? a.records.length : 0 };
    case 'finish':
      return { action: 'finish' };
    default:
      return { action: name };
  }
}

const RESULT_SUMMARY_MAX = 200;

export function summarizeToolResult(text: string): string {
  const t = String(text || '');
  return t.length <= RESULT_SUMMARY_MAX ? t : `${t.slice(0, RESULT_SUMMARY_MAX - 1)}…`;
}

export function userGoalEntry(
  turn: number,
  prompt: string,
  image?: { imageId: string; imageWidth: number; imageHeight: number }
): HistoryEntry {
  const entry: HistoryEntry = { type: 'user_goal', turn, prompt, timestamp: new Date().toLocaleTimeString(), isNewRun: true };
  if (image) {
    entry.imageId = image.imageId;
    entry.imageWidth = image.imageWidth;
    entry.imageHeight = image.imageHeight;
  }
  return entry;
}

export function agentResponseEntry(
  step: number,
  thought: string,
  action: JsonObject | null,
  rawResponse: string,
  reasoning = ''
): HistoryEntry {
  return reasoning
    ? { type: 'agent_response', step, thought, action, rawResponse, reasoning }
    : { type: 'agent_response', step, thought, action, rawResponse };
}

function makeExecutionResult(step: number, success: boolean, message: string, label?: string): Extract<HistoryEntry, { type: 'execution_result' }> {
  const entry: Extract<HistoryEntry, { type: 'execution_result' }> = success
    ? { type: 'execution_result', step, success: true, message }
    : { type: 'execution_result', step, success: false, error: message };
  if (label) entry.label = label;
  return entry;
}

export function executionResultEntry(step: number, success: boolean, message: string, _table?: JsonValue, label?: string): HistoryEntry {
  return makeExecutionResult(step, success, message, label);
}

export function elementRowLabel(line: string): string {
  const text = String(line || '');
  const labelled = /\blabel="([^"]+)"/.exec(text)?.[1];
  if (labelled) return labelled.trim();
  return (/"([^"]+)"/.exec(text.replace(/^\s*\[\d+\]\s*/, ''))?.[1] || '').trim();
}

export function screenshotResultEntry(
  step: number,
  success: boolean,
  message: string,
  image?: { imageId: string; imageWidth: number; imageHeight: number }
): HistoryEntry {
  const entry = makeExecutionResult(step, success, message);
  if (!image) return entry;
  entry.imageId = image.imageId;
  entry.imageWidth = image.imageWidth;
  entry.imageHeight = image.imageHeight;
  return entry;
}

export function errorEntry(content: string): HistoryEntry {
  return { type: 'error', content };
}

export const STOPPED_TEXT = 'The run was stopped before it finished.';

export function partialResultEntry(answer: string, reason: EndReason): HistoryEntry {
  return { type: 'partial_result', answer, table: null, reason };
}

export type FinishOutcome = 'done' | 'partial' | 'blocked';
export const FINISH_OUTCOMES: ReadonlyArray<FinishOutcome> = ['done', 'partial', 'blocked'];

export function finishOutcomeOf(value: JsonValue | undefined): FinishOutcome | undefined {
  return value === 'done' || value === 'partial' || value === 'blocked' ? value : undefined;
}

export interface FinishFile {
  name: string;
  mime: string;
  content: string;
}

export function finishEntry(answer: string, evidence = '', table?: JsonValue, outcome?: FinishOutcome, files?: Array<FinishFile>): HistoryEntry {
  const entry: Extract<HistoryEntry, { type: 'finish' }> = evidence ? { type: 'finish', answer, evidence } : { type: 'finish', answer };
  if (table) entry.table = table;
  if (outcome) entry.outcome = outcome;
  if (files && files.length) entry.files = files.map((f) => ({ name: f.name, mime: f.mime, content: f.content }));
  return entry;
}
