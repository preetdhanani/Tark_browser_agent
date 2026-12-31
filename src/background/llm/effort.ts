
import { isJsonObject, readJsonBoolean, readJsonString } from '../../shared/json.ts';
import type { JsonObject } from '../../shared/json.ts';
import { baseUrlOf, providerOf } from './settings.ts';
import { Logger } from '../../shared/logger.ts';
import { ensureExtensionOriginStripped } from './originHeader.ts';
import type { LlmSettings } from './types.ts';

export type EffortLevel = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const EFFORT_LEVELS: Array<EffortLevel> = ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max'];

export type EffortDialect =
  | 'openai' | 'anthropic-budget' | 'anthropic-adaptive' | 'gemini-budget' | 'gemini-level'
  | 'ollama-bool' | 'ollama-level' | 'nemotron' | 'openrouter' | 'none';

export type EffortSource = 'endpoint' | 'registry' | 'learned' | 'custom' | 'none';

export interface EffortSupport {
  dialect: EffortDialect;
  levels: Array<EffortLevel>;
  values?: Array<string>;
  source: EffortSource;
  note: string;
}

export function normalizeEffort(raw: unknown): EffortLevel {
  const value = String(raw ?? '').trim().toLowerCase();
  for (const level of EFFORT_LEVELS) {
    if (level === value) return level;
  }
  return 'auto';
}

const THINKING_LEVELS: Array<EffortLevel> = ['low', 'medium', 'high', 'xhigh', 'max'];

export function nearestSupportedLevel(level: EffortLevel, levels: Array<EffortLevel>): EffortLevel {
  if (levels.includes(level)) return level;
  const thinking = levels.filter((l) => l !== 'auto' && (level === 'off' || l !== 'off'));
  if (level === 'auto' || thinking.length === 0) return 'auto';
  const order: Array<EffortLevel> = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
  const want = order.indexOf(level);
  return thinking.reduce((best, l) => (Math.abs(order.indexOf(l) - want) < Math.abs(order.indexOf(best) - want) ? l : best), thinking[0]);
}

export function oneLevelLower(level: EffortLevel): EffortLevel {
  const at = THINKING_LEVELS.indexOf(level);
  return at > 0 ? THINKING_LEVELS[at - 1] : level;
}

export function routineEffortOf(level: EffortLevel): EffortLevel {
  if (level === 'high' || level === 'xhigh' || level === 'max') return 'medium';
  return level;
}


const VALUE_LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const OFF_VALUES = ['none', 'minimal'];

function rank(value: string): number {
  return VALUE_LADDER.indexOf(value.toLowerCase());
}

function cleanValues(values: Array<unknown>): Array<string> {
  const seen = new Set<string>();
  for (const value of values) {
    const normalized = String(value).toLowerCase();
    if (rank(normalized) >= 0) seen.add(normalized);
  }
  return [...seen].sort((a, b) => rank(a) - rank(b));
}

export function nativeValue(level: EffortLevel, values: Array<string>): string | null {
  if (level === 'auto' || values.length === 0) return null;
  if (level === 'off') return OFF_VALUES.find((v) => values.includes(v)) ?? null;
  const thinking = values.filter((v) => !OFF_VALUES.includes(v));
  if (thinking.length === 0) return null;
  if (level === 'max') return thinking.at(-1) ?? null;
  if (thinking.includes(level)) return level;
  const want = rank(level);
  return thinking.reduce((best, v) => (Math.abs(rank(v) - want) < Math.abs(rank(best) - want) ? v : best), thinking[0]);
}


export interface DiscoveredReasoning {
  reasoning: boolean;
  dialect?: EffortDialect;
  values?: Array<string>;
}

const discovered = new Map<string, DiscoveredReasoning>();

const REFUSED_TTL_MS = 5 * 60 * 1000;

const refused = new Map<string, number>();

function isRefused(key: string): boolean {
  const until = refused.get(key);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    refused.delete(key);
    return false;
  }
  return true;
}

export function effortKey(settings: LlmSettings, model = settings.model || ''): string {
  return `${providerOf(settings)}|${baseUrlOf(settings) || 'default'}|${String(model).trim()}`;
}

const EFFORT_DIALECTS: ReadonlyArray<EffortDialect> = [
  'openai',
  'anthropic-budget',
  'anthropic-adaptive',
  'gemini-budget',
  'gemini-level',
  'ollama-bool',
  'ollama-level',
  'nemotron',
  'openrouter',
  'none'
];

function parseEffortDialect(raw: string | undefined): EffortDialect | undefined {
  if (!raw) return undefined;
  for (const dialect of EFFORT_DIALECTS) {
    if (dialect === raw) return dialect;
  }
  return undefined;
}

function parseDiscoveredReasoning(raw: unknown): DiscoveredReasoning | null {
  if (!isJsonObject(raw)) return null;
  const reasoning = readJsonBoolean(raw, 'reasoning');
  if (reasoning === undefined) return null;
  const entry: DiscoveredReasoning = { reasoning };
  const dialect = parseEffortDialect(readJsonString(raw, 'dialect'));
  if (dialect !== undefined) entry.dialect = dialect;
  if (Array.isArray(raw.values)) {
    const vals: Array<string> = [];
    for (const v of raw.values) {
      if (typeof v === 'string') vals.push(v);
    }
    entry.values = vals;
  }
  return entry;
}

export function rememberDiscovered(settings: LlmSettings, model: string, found: DiscoveredReasoning): void {
  const entry: DiscoveredReasoning = { reasoning: found.reasoning };
  if (found.dialect !== undefined) entry.dialect = found.dialect;
  if (found.values) entry.values = cleanValues(found.values);
  discovered.set(effortKey(settings, model), entry);
  scheduleSave();
}

const STORAGE_KEY = 'effort_capabilities';
let loaded: Promise<void> | null = null;
let saveQueued = false;

function storageArea(): chrome.storage.LocalStorageArea | null {
  return typeof chrome !== 'undefined' && chrome.storage?.local ? chrome.storage.local : null;
}

export function loadDiscovered(): Promise<void> {
  if (loaded) return loaded;
  const area = storageArea();
  loaded = !area ? Promise.resolve() : new Promise<void>((resolve) => {
    try {
      area.get([STORAGE_KEY], (res: JsonObject) => {
        const kept = res?.[STORAGE_KEY];
        if (isJsonObject(kept)) {
          for (const [key, value] of Object.entries(kept)) {
            if (discovered.has(key)) continue;
            const parsed = parseDiscoveredReasoning(value);
            if (parsed) discovered.set(key, parsed);
          }
        }
        resolve();
      });
    } catch {
      resolve();
    }
  });
  return loaded;
}

function scheduleSave(): void {
  const area = storageArea();
  if (!area || saveQueued) return;
  saveQueued = true;
  void loadDiscovered().then(() => {
    saveQueued = false;
    try {
      void area.set({ [STORAGE_KEY]: Object.fromEntries(discovered) });
    } catch (error) {
      Logger.debug('ApiClients', `[EFFORT] Failed to save capabilities: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

export function rememberRefused(settings: LlmSettings): void {
  const key = effortKey(settings);
  if (isRefused(key)) return;
  refused.set(key, Date.now() + REFUSED_TTL_MS);
  Logger.info('ApiClients', `[EFFORT] ${key} refused the reasoning fields; skipping them temporarily for this model.`);
}

const REJECTED_VARIANT_RE = /(?:invalid value(?:\s+for\s+[^\n:]+)?|unknown variant|unsupported(?:\s+reasoning_effort)?\s+value)[:\s]*[`'"]([^`'"]+)[`'"]/i;

function rejectedEffortList(text: string, sentValue: string): Array<string> | null {
  const list = /\breasoning_effort\s+must be one of:\s*([a-z]+(?:\s*,\s*[a-z]+)+)/i.exec(text)?.[1];
  if (!list) return null;
  const values = cleanValues(list.split(/\s*,\s*/));
  return values.length >= 2 && !values.includes(sentValue.toLowerCase()) ? values : null;
}

function rejectedVariantList(text: string, sentValue: string): Array<string> | null {
  const variant = REJECTED_VARIANT_RE.exec(text || '')?.[1];
  if (!variant || variant.toLowerCase() !== sentValue.toLowerCase()) return null;
  const listed = /(?:expected one of|supported values(?:\s+are)?[:]?|must be one of)\s*([^\n"}]+)/i.exec(text || '');
  if (!listed) return null;
  return cleanValues([...listed[1].matchAll(/[`'"]([a-z_]+)[`'"]/gi)].map((m) => m[1]));
}

export function learnValuesFromError(settings: LlmSettings, dialect: EffortDialect, text: string, sentValue: string): boolean {
  const values = rejectedVariantList(text, sentValue) ?? (dialect === 'openai' ? rejectedEffortList(text, sentValue) : null);
  if (!values || values.length < 2) return false;
  const key = effortKey(settings);
  const before = discovered.get(key)?.values?.join(',');
  if (before === values.join(',')) return false;
  discovered.set(key, { reasoning: true, dialect, values });
  scheduleSave();
  Logger.info('ApiClients', `[EFFORT] ${key} accepts ${values.join(', ')}; using those from now on.`);
  return true;
}

export function clearEffortCache(): void {
  loaded = null;
  discovered.clear();
  refused.clear();
  ollamaAsked.clear();
}


const GROQ_HOST = /(^|\.)groq\.com$/i;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

const CLAUDE_ADAPTIVE = /claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4-[7-9]|[5-9])|claude-(?:fable|mythos)/;
const CLAUDE_BUDGET = /claude-3-7|claude-(?:opus|sonnet|haiku)-4/;

export function registryDialect(provider: string, model: string, baseUrl = ''): EffortDialect | null {
  const m = model.toLowerCase();
  switch (provider) {
    case 'openai':
      return /(^|\/)(o\d|gpt-5|gpt-[6-9])/.test(m) ? 'openai' : null;
    case 'anthropic':
      if (CLAUDE_ADAPTIVE.test(m)) return 'anthropic-adaptive';
      return CLAUDE_BUDGET.test(m) ? 'anthropic-budget' : null;
    case 'gemini':
      if (/gemini-(?:[3-9])/.test(m)) return 'gemini-level';
      if (/gemini-2\.5/.test(m)) return 'gemini-budget';
      return null;
    case 'nvidia':
      if (/gpt-oss/.test(m)) return 'openai';
      if (/nemotron/.test(m)) return 'nemotron';
      return null;
    case 'openrouter':
      return 'openrouter';
    case 'openai_compatible':
      if (!GROQ_HOST.test(hostOf(baseUrl))) return null;
      return /gpt-oss|qwen/.test(m) ? 'openai' : null;
    case 'ollama':
      return /gpt-oss/.test(m) ? 'ollama-level' : null;
    default:
      return null;
  }
}

function registryValues(dialect: EffortDialect, model: string): Array<string> | undefined {
  const m = model.toLowerCase();
  switch (dialect) {
    case 'openai':
      if (/gpt-oss/.test(m)) return ['low', 'medium', 'high'];
      if (/qwen/.test(m)) return ['none', 'low', 'medium', 'high'];
      if (/(^|\/)o\d/.test(m)) return ['low', 'medium', 'high'];
      if (/gpt-5(?:-mini|-nano)?(?:-\d{4}|$)/.test(m)) return ['minimal', 'low', 'medium', 'high'];
      if (/gpt-5\.1/.test(m)) return ['none', 'low', 'medium', 'high'];
      return ['none', 'low', 'medium', 'high', 'xhigh'];
    case 'anthropic-adaptive':
      return ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
    case 'openrouter':
      return ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
    case 'ollama-level':
      return ['low', 'medium', 'high'];
    case 'gemini-level':
      return ['low', 'medium', 'high'];
    default:
      return undefined;
  }
}

function isValueDialect(dialect: EffortDialect): boolean {
  return dialect === 'openai' || dialect === 'anthropic-adaptive' || dialect === 'openrouter' || dialect === 'ollama-level' || dialect === 'gemini-level';
}


const NOTE_REASONS = 'This model can reason. Effort sets how much it thinks before each step.';

function customValues(dialect: EffortDialect): Array<string> | undefined {
  switch (dialect) {
    case 'openai':
    case 'anthropic-adaptive':
    case 'openrouter':
      return ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
    default:
      return undefined;
  }
}

function fallbackValues(dialect: EffortDialect, model: string): Array<string> | undefined {
  if (dialect === 'openai' || dialect === 'openrouter' || dialect === 'anthropic-adaptive') {
    return ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  }
  return registryValues(dialect, model);
}

function supportOf(dialect: EffortDialect, source: EffortSource, note: string, values: Array<string> | undefined, model: string): EffortSupport {
  if (dialect === 'none') return { dialect, levels: ['auto'], source, note };
  if (isValueDialect(dialect) && values?.length) {
    const withOff = dialect === 'anthropic-adaptive' && !values.includes('none') ? ['none', ...values] : values;
    return { dialect, levels: [...EFFORT_LEVELS], values: withOff, source, note };
  }
  if (dialect === 'ollama-bool') return { dialect, levels: [...EFFORT_LEVELS], source, note };
  if (dialect === 'gemini-budget' && /2\.5-pro/i.test(model)) {
    return { dialect, levels: [...EFFORT_LEVELS], values: values?.length ? values : ['low', 'medium', 'high', 'xhigh', 'max'], source, note };
  }
  return { dialect, levels: [...EFFORT_LEVELS], source, note };
}

export function effortSupportOf(settings: LlmSettings): EffortSupport {
  const provider = providerOf(settings);
  const model = String(settings.model || '').trim();
  if (!model) return supportOf('none', 'none', 'Pick a model first.', undefined, model);
  const custom = settings.customProviders?.[provider];
  const key = effortKey(settings, model);
  if (isRefused(key)) {
    return supportOf('none', 'learned', 'This model refused the reasoning setting, so nothing is sent.', undefined, model);
  }
  const found = discovered.get(key);
  if (found && !found.reasoning) {
    return supportOf('none', 'endpoint', 'The provider reports that this model does not reason.', undefined, model);
  }
  const customDialect: EffortDialect | null = custom
    ? (custom.protocol === 'anthropic'
      ? (CLAUDE_ADAPTIVE.test(model.toLowerCase()) ? 'anthropic-adaptive' : 'anthropic-budget')
      : 'openai')
    : null;
  const listed = custom ? null : registryDialect(provider, model, baseUrlOf(settings) || settings.providerConfigs?.[provider]?.baseUrl || '');
  if (found?.reasoning) {
    const dialect = found.dialect || customDialect || listed || defaultDialectOf(provider);
    if (dialect !== 'none') {
      const vals = found.values?.length
        ? found.values
        : (custom ? customValues(dialect) : (listed ? registryValues(dialect, model) : fallbackValues(dialect, model)));
      return supportOf(dialect, 'endpoint', NOTE_REASONS, vals, model);
    }
  }
  if (custom && customDialect) {
    return supportOf(customDialect, 'custom', NOTE_REASONS, customValues(customDialect), model);
  }
  if (listed) return supportOf(listed, 'registry', NOTE_REASONS, registryValues(listed, model), model);
  const fallback = defaultDialectOf(provider);
  if (fallback !== 'none') {
    return supportOf(fallback, 'registry', NOTE_REASONS, fallbackValues(fallback, model), model);
  }
  return supportOf('none', 'none', 'This model has no reasoning setting that Tark knows.', undefined, model);
}

function defaultDialectOf(provider: string): EffortDialect {
  switch (provider) {
    case 'openai':
    case 'openai_compatible':
    case 'nvidia':
    case 'agent_router':
      return 'openai';
    case 'ollama': return 'ollama-bool';
    case 'openrouter': return 'openrouter';
    case 'gemini': return 'gemini-budget';
    case 'anthropic': return 'anthropic-budget';
    default: return 'none';
  }
}

const ollamaAsked = new Map<string, number>();
const OLLAMA_ASK_AGAIN_MS = 5 * 60 * 1000;
export const OLLAMA_SHOW_TIMEOUT_MS = 5000;

export async function resolveEffortSupport(settings: LlmSettings, signal?: AbortSignal): Promise<EffortSupport> {
  await loadDiscovered();
  const provider = providerOf(settings);
  const model = String(settings.model || '').trim();
  if (provider === 'ollama' && model && !settings.customProviders?.[provider]) {
    const key = effortKey(settings, model);
    const askedAt = ollamaAsked.get(key);
    if (!discovered.has(key) && (askedAt === undefined || Date.now() - askedAt > OLLAMA_ASK_AGAIN_MS)) {
      ollamaAsked.set(key, Date.now());
      const found = await probeOllamaThinking(settings, model, signal);
      if (found) rememberDiscovered(settings, model, found);
    }
  }
  return effortSupportOf(settings);
}

export interface OllamaShowPayload {
  thinking?: { values?: Array<string | boolean> } | null;
  capabilities?: Array<string> | null;
}

export interface OpenRouterModelCapability {
  id?: string;
  supported_parameters?: Array<string>;
  reasoning?: { supported_efforts?: Array<string> } | null;
}

export interface GeminiModelCapability {
  name?: string;
  thinking?: boolean;
}

export interface AnthropicEffortSupportMap {
  [level: string]: { supported?: boolean } | undefined;
}

export interface AnthropicModelCapability {
  id?: string;
  capabilities?: {
    thinking?: {
      supported?: boolean;
      types?: {
        adaptive?: { supported?: boolean };
        enabled?: { supported?: boolean };
      };
    };
    effort?: AnthropicEffortSupportMap;
  };
}

export function readOllamaShow(data: OllamaShowPayload | JsonObject | null | undefined, model: string): DiscoveredReasoning | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const thinkingObj = data.thinking && typeof data.thinking === 'object' && !Array.isArray(data.thinking) ? data.thinking : null;
  const values = thinkingObj && Array.isArray(thinkingObj.values) ? thinkingObj.values : undefined;
  if (values) {
    const levels: Array<string> = [];
    for (const v of values) {
      if (typeof v === 'string') levels.push(v);
    }
    if (levels.length) return { reasoning: true, dialect: 'ollama-level', values: levels };
    return values.includes(true) ? { reasoning: true, dialect: 'ollama-bool' } : { reasoning: false };
  }
  if (!Array.isArray(data.capabilities)) return null;
  if (!data.capabilities.includes('thinking')) return { reasoning: false };
  return { reasoning: true, dialect: /gpt-oss/i.test(model) ? 'ollama-level' : 'ollama-bool' };
}

async function probeOllamaThinking(settings: LlmSettings, model: string, signal?: AbortSignal): Promise<DiscoveredReasoning | null> {
  const baseUrl = (baseUrlOf(settings) || 'http://localhost:11434').replace(/\/+$/, '');
  const timeout = AbortSignal.timeout(OLLAMA_SHOW_TIMEOUT_MS);
  try {
    const showUrl = `${baseUrl}/api/show`;
    await ensureExtensionOriginStripped(showUrl);
    const res = await fetch(showUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    return isJsonObject(raw) ? readOllamaShow(raw, model) : null;
  } catch {
    return null;
  }
}

export function rememberOpenRouterList(settings: LlmSettings, entries: Array<OpenRouterModelCapability | JsonObject> | null | undefined): void {
  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.id !== 'string' || !Array.isArray(entry.supported_parameters)) continue;
    const reasoning = entry.supported_parameters.includes('reasoning');
    const reasoningObj = entry.reasoning && typeof entry.reasoning === 'object' && !Array.isArray(entry.reasoning) ? entry.reasoning : null;
    const rawEfforts = reasoningObj && Array.isArray(reasoningObj.supported_efforts) ? reasoningObj.supported_efforts : undefined;
    const efforts: Array<string> = [];
    if (rawEfforts) {
      for (const item of rawEfforts) {
        if (typeof item === 'string') efforts.push(item);
      }
    }
    const found: DiscoveredReasoning = { reasoning, dialect: 'openrouter' };
    if (efforts.length) found.values = efforts;
    rememberDiscovered(settings, entry.id, found);
  }
}

export function rememberGeminiList(settings: LlmSettings, entries: Array<string | GeminiModelCapability | JsonObject> | null | undefined): void {
  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.name !== 'string' || typeof entry.thinking !== 'boolean') continue;
    const id = entry.name.replace(/^models\//, '');
    const dialect: EffortDialect = /gemini-(?:[3-9])/i.test(id) ? 'gemini-level' : 'gemini-budget';
    rememberDiscovered(settings, id, { reasoning: entry.thinking, dialect });
  }
}

export function rememberAnthropicList(settings: LlmSettings, entries: Array<AnthropicModelCapability | JsonObject> | null | undefined): void {
  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const caps = entry.capabilities && typeof entry.capabilities === 'object' && !Array.isArray(entry.capabilities) ? entry.capabilities : null;
    const thinking = caps && caps.thinking && typeof caps.thinking === 'object' && !Array.isArray(caps.thinking) ? caps.thinking : null;
    if (typeof entry.id !== 'string' || !thinking || typeof thinking.supported !== 'boolean') continue;
    if (!thinking.supported) {
      rememberDiscovered(settings, entry.id, { reasoning: false });
      continue;
    }
    const types = thinking.types && typeof thinking.types === 'object' && !Array.isArray(thinking.types) ? thinking.types : null;
    const adaptiveObj = types && types.adaptive && typeof types.adaptive === 'object' && !Array.isArray(types.adaptive) ? types.adaptive : null;
    const adaptive = adaptiveObj?.supported === true;
    const effortMap = caps?.effort && typeof caps.effort === 'object' && !Array.isArray(caps.effort) ? caps.effort : null;
    const efforts: Array<string> = [];
    if (effortMap) {
      for (const [k, v] of Object.entries(effortMap)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && v.supported === true) efforts.push(k);
      }
    }
    if (adaptive) {
      const found: DiscoveredReasoning = { reasoning: true, dialect: 'anthropic-adaptive' };
      if (efforts.length) found.values = efforts;
      rememberDiscovered(settings, entry.id, found);
    } else {
      rememberDiscovered(settings, entry.id, { reasoning: true, dialect: 'anthropic-budget' });
    }
  }
}


export const EFFORT_BUDGET: Record<'low' | 'medium' | 'high' | 'xhigh' | 'max', number> = {
  low: 1024,
  medium: 4096,
  high: 12_000,
  xhigh: 18_000,
  max: 24_000
};

const ANSWER_ROOM = 8192;

const MAX_TOKENS_CAP = 32_000;

function roomFor(budget: number): number {
  return Math.min(budget + ANSWER_ROOM, MAX_TOKENS_CAP);
}

export interface EffortPatch {
  set: JsonObject;
  remove: Array<string>;
  minMaxTokens?: number;
  maxTokensField?: 'max_completion_tokens';
}

export const NO_PATCH: EffortPatch = { set: {}, remove: [] };

export const EFFORT_FIELDS = ['reasoning_effort', 'reasoning_budget', 'chat_template_kwargs', 'thinking', 'output_config', 'reasoning'];

function budgetOf(level: EffortLevel): number {
  return level === 'off' || level === 'auto' ? 0 : EFFORT_BUDGET[level];
}

export function effortPatch(dialect: EffortDialect, level: EffortLevel, values: Array<string> = []): EffortPatch {
  if (level === 'auto' || dialect === 'none') return NO_PATCH;
  const thinking = level !== 'off';
  const budget = budgetOf(level);
  switch (dialect) {
    case 'openai': {
      const value = nativeValue(level, values);
      if (!value) return NO_PATCH;
      return { set: { reasoning_effort: value }, remove: [] };
    }
    case 'anthropic-budget':
      return thinking
        ? { set: { thinking: { type: 'enabled', budget_tokens: budget } }, remove: ['temperature'], minMaxTokens: roomFor(budget) }
        : NO_PATCH;
    case 'anthropic-adaptive': {
      if (!thinking) return { set: { thinking: { type: 'disabled' } }, remove: ['temperature'] };
      const value = nativeValue(level, values.filter((v) => v !== 'none'));
      const set: JsonObject = { thinking: { type: 'adaptive' } };
      if (value) set.output_config = { effort: value };
      return { set, remove: ['temperature'], minMaxTokens: roomFor(budget) };
    }
    case 'nemotron':
      return thinking
        ? { set: { chat_template_kwargs: { enable_thinking: true }, reasoning_budget: budget }, remove: [], minMaxTokens: roomFor(budget) }
        : { set: { chat_template_kwargs: { enable_thinking: false } }, remove: [] };
    case 'openrouter': {
      const value = nativeValue(level, values);
      if (!value) return NO_PATCH;
      const patch: EffortPatch = { set: { reasoning: { effort: value } }, remove: [] };
      if (thinking) patch.minMaxTokens = roomFor(budget);
      return patch;
    }
    default:
      return NO_PATCH;
  }
}

export function openaiReasoningBody(patch: EffortPatch): EffortPatch {
  if (!('reasoning_effort' in patch.set)) return patch;
  return { ...patch, remove: [...patch.remove, 'temperature'], maxTokensField: 'max_completion_tokens' };
}

export function ollamaThink(dialect: EffortDialect, level: EffortLevel, values: Array<string> = []): boolean | string | undefined {
  if (level === 'auto') return undefined;
  if (dialect === 'ollama-bool') return level !== 'off';
  if (dialect === 'ollama-level') {
    const value = nativeValue(level === 'off' ? 'low' : level, values.length ? values : ['low', 'medium', 'high']);
    return value ?? undefined;
  }
  return undefined;
}

export function geminiThinkingConfig(dialect: EffortDialect, level: EffortLevel, values: Array<string> = []): { thinkingBudget?: number; thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' } | undefined {
  if (level === 'auto') return undefined;
  if (dialect === 'gemini-budget') {
    if (level === 'off') {
      return { thinkingBudget: values.length > 0 && !values.includes('none') ? EFFORT_BUDGET.low : 0 };
    }
    return { thinkingBudget: budgetOf(level) };
  }
  if (dialect === 'gemini-level') {
    const value = nativeValue(level === 'off' ? 'low' : level, values.length ? values : ['low', 'medium', 'high']);
    if (value === 'low') return { thinkingLevel: 'LOW' };
    if (value === 'medium') return { thinkingLevel: 'MEDIUM' };
    if (value === 'high' || value === 'xhigh' || value === 'max') return { thinkingLevel: 'HIGH' };
    return undefined;
  }
  return undefined;
}

export function applyEffortPatch(base: JsonObject, patch: EffortPatch): JsonObject {
  if (!Object.keys(patch.set).length && !patch.remove.length && !patch.maxTokensField && !patch.minMaxTokens) return base;
  const body: JsonObject = { ...base };
  for (const field of patch.remove) delete body[field];
  const current = Number(body.max_tokens) || 0;
  const wanted = Math.max(current, patch.minMaxTokens || 0);
  if (patch.maxTokensField) {
    delete body.max_tokens;
    if (wanted) body[patch.maxTokensField] = wanted;
  } else if (wanted) {
    body.max_tokens = wanted;
  }
  return Object.assign(body, patch.set);
}

const EFFORT_REFUSAL_PHRASE = /unsupported|not supported|does not support|unrecognized|unknown (?:parameter|field|argument|property|option|variant)|extra[ _](?:inputs?|fields?)|not (?:permitted|allowed)|unexpected (?:keyword|field|parameter|property)|disallowed|invalid (?:parameter|field|option|value|argument)|cannot be (?:used|set)/i;

export function refusedEffortField(status: number | undefined, text: string, sent: JsonObject, raisedTokens = false): boolean {
  if (status !== 400 && status !== 422) return false;
  const body = text || '';
  if (typeof sent.reasoning_effort === 'string' && rejectedEffortList(body, sent.reasoning_effort)) return true;
  if (EFFORT_REFUSAL_PHRASE.test(body)) {
    for (const field of Object.keys(sent)) {
      if (new RegExp(`(?<![a-z_])${field}(?![a-z_])`, 'i').test(body)) return true;
    }
  }
  if (/does not support thinking/i.test(body) && 'think' in sent) return true;
  const variant = REJECTED_VARIANT_RE.exec(body)?.[1];
  if (variant && JSON.stringify(sent).toLowerCase().includes(`"${variant.toLowerCase()}"`)) return true;
  return raisedTokens && /max_tokens|max_completion_tokens|max_output_tokens/i.test(body);
}
