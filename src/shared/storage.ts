import { openArchive, read, write } from './archive/database.ts';
import { save, load, recent, remove } from './archive/chats.ts';
import type { Attachment } from './archive/chats.ts';
import { DEFAULT_NVIDIA_LLM_TIMEOUT_MS, endpointHostOf, endpointOriginOf, insecureHttpKeyError, isLoopbackHost } from '../background/llm/settings.ts';
import { isJsonObject } from './json.ts';
import type { JsonObject, JsonValue } from './json.ts';

export interface ContextWindowMap {
  [model: string]: number;
}

export interface ContextWindowPatch {
  [model: string]: number | null;
}

export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  llmTimeoutMs?: number;
  modelContextWindow?: ContextWindowMap;
}

export interface ProviderConfigs {
  [providerId: string]: ProviderConfig;
}

export type ProviderProtocol = 'openai' | 'anthropic';

export interface CustomProvider {
  id: string;
  displayName: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  models: Array<string>;
  keyMode: 'apiKey' | 'none';
  llmTimeoutMs?: number;
  allowInsecureHttp?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CustomProviders {
  [providerId: string]: CustomProvider;
}

export const CUSTOM_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

export const BUILTIN_PROVIDER_IDS: ReadonlyArray<string> = ['openrouter', 'agent_router', 'gemini', 'ollama', 'openai', 'openai_compatible', 'anthropic', 'nvidia'];

export const MAX_CUSTOM_PROVIDERS = 20;

export { DEFAULT_CONTEXT_WINDOW } from './tokens.ts';

export interface Settings {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  providerConfigs: ProviderConfigs;
  temperature: number;
  maxSteps: number;
  llmTimeoutMs: number;
  ollamaNumCtx: number;
  ollamaNumPredict: number;
  maxTokens?: number;
  contextWindow?: ContextWindowMap;
  actionDelayMs: number;
  autoScroll: boolean;
  theme: string;
  systemInstructions: string;
  effortDefault?: 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  autoApprove?: boolean;
  modelTier?: 'auto' | 'small' | 'large';
  screenshots: boolean;
  developerMode: boolean;
  customProviders?: CustomProviders;
  research: ResearchSettings;
}

export type ResearchBackend = 'duckduckgo' | 'searxng';

export interface ResearchSettings {
  enabled: boolean;
  backend: ResearchBackend;
  searxngUrl: string;
}

export const DEFAULT_RESEARCH: ResearchSettings = { enabled: true, backend: 'duckduckgo', searxngUrl: '' };

export function normalizeResearch(raw: unknown): ResearchSettings {
  const r = raw && typeof raw === 'object' ? (raw as Partial<ResearchSettings>) : {};
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_RESEARCH.enabled,
    backend: r.backend === 'searxng' || r.backend === 'duckduckgo' ? r.backend : DEFAULT_RESEARCH.backend,
    searxngUrl: typeof r.searxngUrl === 'string' ? r.searxngUrl.trim() : DEFAULT_RESEARCH.searxngUrl
  };
}

export const screenshotsAlwaysOn = true;

export interface SavedSession {
  bytes?: number;
  id: string;
  task?: string;
  timestamp?: string;
  model?: string;
  provider?: string;
  history?: Array<JsonValue>;
  planSteps?: Array<JsonValue>;
  status?: string;
  records?: Array<JsonObject>;
  pageUrl?: string;
  savedAt?: number;
}

export type SavedSessionSummary = Omit<SavedSession, 'history' | 'planSteps' | 'records' | 'pageUrl'>;

export function chatKey(id: string): string {
  return `sf:chat:${id}`;
}

export const CHAT_INDEX_KEY = 'sf:chats';
export const LEGACY_SESSIONS_KEY = 'saved_sessions';

export const MAX_SAVED_CHATS = 50;

function chatSummary(chat: SavedSession): SavedSessionSummary {
  const { history: _h, planSteps: _p, records: _r, pageUrl: _u, ...rest } = chat;
  return rest;
}

function localArea(): chrome.storage.LocalStorageArea | null {
  return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local ? chrome.storage.local : null;
}

function lastStorageError(): string | null {
  if (typeof chrome === 'undefined') return null;
  const err = chrome.runtime?.lastError;
  if (!err) return null;
  return typeof err.message === 'string' && err.message ? err.message : String(err);
}

interface LocalStorageItems {
  agent_settings?: Partial<Settings>;
  models_cache?: ModelsCache;
  models_ctx_cache?: ModelsCtxCache;
  'sf:chats'?: Array<SavedSessionSummary>;
  saved_sessions?: Array<SavedSession>;
  [key: string]: JsonValue | Partial<Settings> | ModelsCache | ModelsCtxCache | Array<SavedSessionSummary> | Array<SavedSession> | SavedSession | undefined;
}

function isOptionalString(value: JsonValue | undefined): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: JsonValue | undefined): boolean {
  return value === undefined || typeof value === 'number';
}

function hasValidSessionFields(value: JsonObject): boolean {
  return isOptionalString(value.goal)
    && isOptionalString(value.task)
    && isOptionalString(value.timestamp)
    && isOptionalString(value.status)
    && isOptionalString(value.model)
    && isOptionalString(value.provider)
    && isOptionalString(value.pageUrl)
    && isOptionalNumber(value.savedAt);
}

function isSavedSessionSummary(value: unknown): value is SavedSessionSummary {
  return isJsonObject(value) && typeof value.id === 'string' && hasValidSessionFields(value);
}

function isSavedSession(value: LocalStorageItems[string]): value is SavedSession {
  return isJsonObject(value)
    && typeof value.id === 'string'
    && hasValidSessionFields(value)
    && (value.history === undefined || Array.isArray(value.history))
    && (value.planSteps === undefined || Array.isArray(value.planSteps))
    && (value.records === undefined || Array.isArray(value.records));
}

function localGet(keys: Array<string>): Promise<LocalStorageItems> {
  const area = localArea();
  if (!area) return Promise.resolve({});
  return new Promise((resolve, reject) => {
    area.get(keys, (res: LocalStorageItems) => {
      const err = lastStorageError();
      if (err) { reject(new Error(err)); return; }
      resolve(res || {});
    });
  });
}

function localSet(items: LocalStorageItems): Promise<void> {
  const area = localArea();
  if (!area) return Promise.resolve();
  return new Promise((resolve, reject) => {
    area.set(items, () => {
      const err = lastStorageError();
      if (err) { reject(new Error(err)); return; }
      resolve();
    });
  });
}

function localRemove(keys: Array<string>): Promise<void> {
  const area = localArea();
  if (!area || !keys.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    area.remove(keys, () => {
      const err = lastStorageError();
      if (err) { reject(new Error(err)); return; }
      resolve();
    });
  });
}

let migration: Promise<void> | undefined;
async function migrateChats(db: IDBDatabase): Promise<void> {
  const marker = 'local-v1';
  if (await read(db.transaction('metadata').objectStore('metadata').get(marker))) return;
  const area = localArea();
  if (!area) throw new Error('Chrome local storage unavailable.');
  const source = await localGet([CHAT_INDEX_KEY, LEGACY_SESSIONS_KEY]);
  const index = source['sf:chats'];
  const ids = (Array.isArray(index) ? index : []).filter(isSavedSessionSummary).map(s => chatKey(s.id));
  const keys = area.getKeys ? (await area.getKeys()).filter(key => key.startsWith('sf:chat:')) : ids;
  const legacy = source.saved_sessions;
  const chats = new Map<string, SavedSession>();
  const collect = (chat: LocalStorageItems[string], key?: string) => {
    if (isSavedSession(chat) && chat.id && (!key || chatKey(chat.id) === key)
      && chat.history?.every(row => isJsonObject(row) && typeof row.type === 'string')) {
      if (key || !chats.has(chat.id)) chats.set(chat.id, chat);
    } else {
      console.warn('Tark left an unreadable chat in Chrome local storage.');
    }
  };
  if (Array.isArray(legacy)) for (const chat of legacy) collect(chat);
  for (const key of new Set([...ids, ...keys])) collect((await localGet([key]))[key], key);
  let order = chats.size;
  for (const chat of chats.values()) {
    await save(db, { ...chat, savedAt: chat.savedAt ?? order-- }, undefined, true);
    const copy = await load(db, chat.id);
    if (!copy && !await read(db.transaction('metadata').objectStore('metadata').get(['deleted', chat.id]))) {
      throw new Error('Could not verify local chat migration.');
    }
  }
  await write(db, async tx => { tx.objectStore('metadata').put(true, marker); });
}

export async function archive(): Promise<IDBDatabase> {
  const db = await openArchive();
  const ready = migration ??= migrateChats(db);
  try {
    await ready;
  } catch (error) {
    if (migration === ready) migration = undefined;
    throw error;
  }
  return db;
}

async function removeLegacyChat(id: string): Promise<void> {
  const source = await localGet([CHAT_INDEX_KEY, LEGACY_SESSIONS_KEY]);
  const updated: LocalStorageItems = {};
  if (Array.isArray(source.saved_sessions)) updated.saved_sessions = source.saved_sessions.filter(s => s?.id !== id);
  if (Array.isArray(source['sf:chats'])) updated['sf:chats'] = source['sf:chats'].filter(s => s?.id !== id);
  if (Object.keys(updated).length) await localSet(updated);
  await localRemove([chatKey(id)]);
}

async function chatIndex(): Promise<Array<SavedSessionSummary>> {
  const res = await localGet([CHAT_INDEX_KEY, LEGACY_SESSIONS_KEY]);
  const rawIndex = res['sf:chats'];
  const rawLegacy = res.saved_sessions;
  const index = Array.isArray(rawIndex) ? rawIndex.filter(isSavedSessionSummary) : null;
  const legacy = Array.isArray(rawLegacy) ? rawLegacy.filter(isSavedSession) : null;
  if (!legacy) return index || [];
  const moved = legacy.filter((s) => s && typeof s.id === 'string').slice(0, MAX_SAVED_CHATS);
  const known = new Set((index || []).map((s) => s.id));
  const merged = [...(index || []), ...moved.filter((s) => !known.has(s.id)).map(chatSummary)].slice(0, MAX_SAVED_CHATS);
  const surviving = new Set(merged.map((s) => s.id));
  const items: LocalStorageItems = { [CHAT_INDEX_KEY]: merged };
  for (const chat of moved) if (!known.has(chat.id) && surviving.has(chat.id)) items[chatKey(chat.id)] = chat;
  await localSet(items);
  await localRemove([LEGACY_SESSIONS_KEY]);
  return merged;
}

let chatWrites: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = chatWrites.then(work, work);
  chatWrites = next.catch(() => {});
  return next;
}

let settingsWrites: Promise<unknown> = Promise.resolve();
function serializedSettings<T>(work: () => Promise<T>): Promise<T> {
  const next = settingsWrites.then(work, work);
  settingsWrites = next.catch(() => {});
  return next;
}

let cacheWrites: Promise<unknown> = Promise.resolve();
function serializedCache<T>(work: () => Promise<T>): Promise<T> {
  const next = cacheWrites.then(work, work);
  cacheWrites = next.catch(() => {});
  return next;
}

interface ModelsCacheEntry {
  timestamp: number;
  models: Array<string>;
}

interface ModelsCache {
  [key: string]: ModelsCacheEntry;
}

interface ModelsCtxCache {
  [provider: string]: ContextWindowMap;
}

export function mergeContextWindow(stored: ContextWindowMap | undefined, patch: ContextWindowPatch | undefined): ContextWindowMap {
  const out: ContextWindowMap = { ...(stored || {}) };
  for (const [key, value] of Object.entries(patch || {})) {
    const n = Number(value);
    if (value !== null && Number.isFinite(n) && n > 0) out[key] = Math.round(n);
    else delete out[key];
  }
  return out;
}

export const DEFAULT_PROVIDER_CONFIGS: ProviderConfigs = {
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', apiKey: '', model: 'anthropic/claude-3.5-sonnet' },
  agent_router: { baseUrl: 'https://agentrouter.org/v1', apiKey: '', model: 'claude-3-5-sonnet' },
  gemini: { baseUrl: '', apiKey: '', model: 'gemini-1.5-flash' },
  ollama: { baseUrl: 'http://localhost:11434', apiKey: '', model: 'qwen3.8:27b-mlx' },
  openai: { baseUrl: 'https://api.openai.com', apiKey: '', model: 'gpt-4o-mini' },
  openai_compatible: { baseUrl: 'https://api.groq.com/openai/v1', apiKey: '', model: 'llama-3.3-70b-versatile' },
  anthropic: { baseUrl: 'https://api.anthropic.com', apiKey: '', model: 'claude-3-5-sonnet-20241022' },
  nvidia: { baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: '', model: 'meta/llama-3.3-70b-instruct', llmTimeoutMs: DEFAULT_NVIDIA_LLM_TIMEOUT_MS }
};

const LEGACY_DEFAULT_SYSTEM_INSTRUCTIONS = 'You are Tarka, an autonomous web browsing AI agent. Your goal is to help the user complete tasks on the web efficiently and accurately.';

export const DEFAULT_SETTINGS: Settings = {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434',
  apiKey: '',
  model: 'qwen3.8:27b-mlx',
  providerConfigs: DEFAULT_PROVIDER_CONFIGS,
  customProviders: {},
  temperature: 0.1,
  maxSteps: 250,
  llmTimeoutMs: 120_000,
  ollamaNumCtx: 8192,
  ollamaNumPredict: 8192,
  actionDelayMs: 1000,
  autoScroll: true,
  theme: 'system',
  systemInstructions: 'You are Tark, an autonomous web browsing AI agent. Your goal is to help the user complete tasks on the web efficiently and accurately.',
  effortDefault: 'medium',
  autoApprove: true,
  modelTier: 'auto',
  screenshots: true,
  developerMode: false,
  research: { ...DEFAULT_RESEARCH },
};

export function sanitizeCustomProviders(raw: unknown): CustomProviders {
  if (!isJsonObject(raw)) return {};
  const out: CustomProviders = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isJsonObject(value)) continue;
    const id = typeof value.id === 'string' && value.id ? value.id : key;
    if (!CUSTOM_PROVIDER_ID_PATTERN.test(id)) continue;
    if (BUILTIN_PROVIDER_IDS.includes(id)) continue;
    if (value.protocol !== 'openai' && value.protocol !== 'anthropic') continue;
    const item: CustomProvider = {
      id,
      displayName: typeof value.displayName === 'string' && value.displayName.trim() ? value.displayName.trim() : id,
      protocol: value.protocol,
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
      models: Array.isArray(value.models) ? value.models.filter((m): m is string => typeof m === 'string') : [],
      keyMode: value.keyMode === 'none' ? 'none' : 'apiKey',
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
      updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0
    };
    if (typeof value.llmTimeoutMs === 'number' && value.llmTimeoutMs > 0) item.llmTimeoutMs = value.llmTimeoutMs;
    if (value.allowInsecureHttp === true) item.allowInsecureHttp = true;
    out[id] = item;
  }
  return out;
}

function resolveStoredProvider(raw: unknown, customProviders: CustomProviders): string {
  const provider = typeof raw === 'string' && raw ? raw : DEFAULT_SETTINGS.provider;
  if (provider === 'agent_router' || provider === 'openai_compatible') return DEFAULT_SETTINGS.provider;
  if (BUILTIN_PROVIDER_IDS.includes(provider)) return provider;
  if (customProviders[provider]) return provider;
  return DEFAULT_SETTINGS.provider;
}

export interface CustomProviderInput {
  id: string;
  displayName?: string;
  protocol: string;
  baseUrl: string;
  models?: Array<string>;
  apiKey?: string;
  keyMode?: string;
  llmTimeoutMs?: number;
  allowInsecureHttp?: boolean;
}

export type SaveCustomProviderResult =
  | { ok: true; settings: Settings; provider: CustomProvider; keyCleared: boolean }
  | { ok: false; error: string };

export async function saveCustomProvider(input: CustomProviderInput): Promise<SaveCustomProviderResult> {
  const id = (input.id || '').trim();
  if (!CUSTOM_PROVIDER_ID_PATTERN.test(id)) {
    return { ok: false, error: 'Provider ID must be lowercase letters, digits and dashes, starting with a letter, up to 32 characters.' };
  }
  if (BUILTIN_PROVIDER_IDS.includes(id)) {
    return { ok: false, error: `"${id}" is a built-in provider and cannot be replaced. Choose another ID.` };
  }
  if (input.protocol !== 'openai' && input.protocol !== 'anthropic') {
    return { ok: false, error: 'API protocol must be OpenAI Chat Completions or Anthropic Messages.' };
  }
  const protocol = input.protocol;
  const baseUrl = (input.baseUrl || '').trim();
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, error: 'Base URL must be a full URL, for example https://gateway.example/v1.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Base URL must start with http:// or https:// (got ${parsed.protocol}).` };
  }

  const models: Array<string> = [];
  for (const raw of Array.isArray(input.models) ? input.models : []) {
    if (typeof raw !== 'string') continue;
    const model = raw.trim();
    if (!model) continue;
    if (/[\n\t\r]/.test(model)) {
      return { ok: false, error: `Model id "${model.slice(0, 40)}" contains a line break. Model ids are single-line.` };
    }
    if (!models.includes(model)) models.push(model);
  }

  return serializedSettings(async (): Promise<SaveCustomProviderResult> => {
    const current = await readSettingsUnlocked();
    const existing = current.customProviders?.[id];
    const isNew = !existing;
    if (isNew && Object.keys(current.customProviders || {}).length >= MAX_CUSTOM_PROVIDERS) {
      return { ok: false, error: `At most ${MAX_CUSTOM_PROVIDERS} custom providers can be stored. Delete one to add another.` };
    }

    const previousConfig = current.providerConfigs?.[id] || {};
    const originChanged = Boolean(existing && endpointOriginOf(existing.baseUrl) !== endpointOriginOf(baseUrl));
    const keyWillBeCarried = input.keyMode !== 'none'
      && ((typeof input.apiKey === 'string' && input.apiKey.trim() !== '') || (!originChanged && Boolean(previousConfig.apiKey)));
    const allowInsecureHttp = input.allowInsecureHttp === true;
    if (parsed.protocol === 'http:' && keyWillBeCarried && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
      return {
        ok: false,
        error: 'A plain http:// endpoint would send the API key unencrypted. Use https://, or a loopback address (localhost, 127.0.0.1), or tick "Allow insecure http" in the dialog if this server can only do http.',
      };
    }

    const now = Date.now();
    const provider: CustomProvider = {
      id,
      displayName: (input.displayName || '').trim() || endpointHostOf(baseUrl) || id,
      protocol,
      baseUrl,
      models,
      keyMode: input.keyMode === 'none' ? 'none' : 'apiKey',
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    if (typeof input.llmTimeoutMs === 'number' && input.llmTimeoutMs > 0) provider.llmTimeoutMs = input.llmTimeoutMs;
    if (input.allowInsecureHttp === true) provider.allowInsecureHttp = true;

    const customProviders: CustomProviders = { ...(current.customProviders || {}), [id]: provider };

    const inputKey = typeof input.apiKey === 'string'
      ? input.apiKey.trim().replace(/^Bearer\s+/i, '').replaceAll(/^["']|["']$/g, '')
      : undefined;
    const apiKey = originChanged ? '' : (inputKey !== undefined ? inputKey : (previousConfig.apiKey || ''));
    const nextConfig: ProviderConfig = {
      baseUrl,
      apiKey,
      model: previousConfig.model || ''
    };
    if (typeof input.llmTimeoutMs === 'number' && input.llmTimeoutMs > 0) nextConfig.llmTimeoutMs = input.llmTimeoutMs;
    const providerConfigs: ProviderConfigs = {
      ...current.providerConfigs,
      [id]: nextConfig
    };

    const settings = await writeSettingsUnlocked({
      customProviders,
      providerConfigs,
    });
    return { ok: true, settings, provider, keyCleared: originChanged };
  });
}

async function readSettingsUnlocked(): Promise<Settings> {
  if (!localArea()) return { ...DEFAULT_SETTINGS };
  const result = await localGet(['agent_settings']);
  const rawSettings = result.agent_settings;
  const loaded: Partial<Settings> = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
    ? { ...rawSettings }
    : {};
  Reflect.deleteProperty(loaded, 'engine');
  if (loaded.maxSteps === 25) {
    loaded.maxSteps = 250;
  }
  const mergedConfigs: ProviderConfigs = { ...DEFAULT_PROVIDER_CONFIGS, ...(loaded.providerConfigs || {}) };
  const customProviders = sanitizeCustomProviders(loaded.customProviders);
  const provider = resolveStoredProvider(loaded.provider, customProviders);
  if (provider === 'nvidia' && !mergedConfigs.nvidia?.llmTimeoutMs) {
    if (!mergedConfigs.nvidia) {
      mergedConfigs.nvidia = { ...DEFAULT_PROVIDER_CONFIGS.nvidia };
    }
    mergedConfigs.nvidia.llmTimeoutMs = DEFAULT_NVIDIA_LLM_TIMEOUT_MS;
  }
  const activeCfg: Partial<ProviderConfig> = mergedConfigs[provider] || {};

  const apiKey = (loaded.apiKey !== undefined && loaded.apiKey !== '')
    ? loaded.apiKey
    : (activeCfg.apiKey || '');
  const baseUrl = (loaded.baseUrl !== undefined && loaded.baseUrl !== '')
    ? loaded.baseUrl
    : (activeCfg.baseUrl || '');
  const model = (loaded.model !== undefined && loaded.model !== '')
    ? loaded.model
    : (activeCfg.model || DEFAULT_SETTINGS.model);
  const systemInstructions =
    loaded.systemInstructions === undefined || loaded.systemInstructions === LEGACY_DEFAULT_SYSTEM_INSTRUCTIONS
      ? DEFAULT_SETTINGS.systemInstructions
      : loaded.systemInstructions;

  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...loaded,
    provider,
    apiKey,
    baseUrl,
    model,
    systemInstructions,
    providerConfigs: mergedConfigs,
    customProviders,
    developerMode: loaded.developerMode === true,
    research: normalizeResearch(loaded.research),
    contextWindow: loaded.contextWindow || {},
    screenshots: true
  };
  Reflect.deleteProperty(settings, 'engine');
  Reflect.deleteProperty(settings, 'showElementBadges');
  Reflect.deleteProperty(settings, 'allowExecuteJs');
  Reflect.deleteProperty(settings, 'allowInsecureHttp');
  Reflect.deleteProperty(settings, 'effortAdaptive');
  return settings;
}

async function writeSettingsUnlocked(newSettings: Partial<Settings>): Promise<Settings> {
  Reflect.deleteProperty(newSettings, 'engine');
  const current = await readSettingsUnlocked();
  const activeProvider = newSettings.provider || current.provider;

  const updatedProviderConfigs: ProviderConfigs = {
    ...(current.providerConfigs || DEFAULT_PROVIDER_CONFIGS),
    ...(newSettings.providerConfigs || {})
  };

  if (newSettings.apiKey !== undefined || newSettings.baseUrl !== undefined || newSettings.model !== undefined) {
    const existingTimeout = updatedProviderConfigs[activeProvider]?.llmTimeoutMs;
    updatedProviderConfigs[activeProvider] = {
      baseUrl: newSettings.baseUrl !== undefined ? newSettings.baseUrl : (updatedProviderConfigs[activeProvider]?.baseUrl || ''),
      apiKey: newSettings.apiKey !== undefined ? newSettings.apiKey : (updatedProviderConfigs[activeProvider]?.apiKey || ''),
      model: newSettings.model !== undefined ? newSettings.model : (updatedProviderConfigs[activeProvider]?.model || '')
    };
    if (existingTimeout !== undefined) {
      updatedProviderConfigs[activeProvider].llmTimeoutMs = existingTimeout;
    }
  }

  if (newSettings.llmTimeoutMs !== undefined && activeProvider === 'nvidia') {
    if (!updatedProviderConfigs.nvidia) {
      updatedProviderConfigs.nvidia = { ...DEFAULT_PROVIDER_CONFIGS.nvidia };
    }
    updatedProviderConfigs.nvidia.llmTimeoutMs = newSettings.llmTimeoutMs;
  }

  const activeCfg: Partial<ProviderConfig> = updatedProviderConfigs[activeProvider] || {};
  const apiKey = (newSettings.apiKey !== undefined ? newSettings.apiKey : activeCfg.apiKey) ?? '';
  const baseUrl = (newSettings.baseUrl !== undefined ? newSettings.baseUrl : activeCfg.baseUrl) ?? '';
  const model = (newSettings.model !== undefined ? newSettings.model : activeCfg.model) ?? '';

  const updated: Settings = {
    ...current,
    ...newSettings,
    provider: activeProvider,
    apiKey,
    baseUrl,
    model,
    providerConfigs: updatedProviderConfigs,
    contextWindow: mergeContextWindow(current.contextWindow, newSettings.contextWindow),
    research: normalizeResearch({ ...current.research, ...(newSettings.research || {}) })
  };
  Reflect.deleteProperty(updated, 'engine');

  if (activeProvider === 'nvidia' && newSettings.llmTimeoutMs !== undefined) {
    updated.llmTimeoutMs = current.llmTimeoutMs !== undefined ? current.llmTimeoutMs : DEFAULT_SETTINGS.llmTimeoutMs;
  }

  const transportChanged = newSettings.baseUrl !== undefined
    || newSettings.apiKey !== undefined
    || newSettings.provider !== undefined
    || newSettings.providerConfigs !== undefined;
  if (transportChanged && activeProvider !== 'ollama' && !updated.customProviders?.[activeProvider]) {
    const transportErr = insecureHttpKeyError(baseUrl, apiKey || '', { label: activeProvider });
    if (transportErr) throw new Error(transportErr);
  }

  await localSet({ agent_settings: updated });
  return updated;
}

export const Storage = {
  async getSettings(): Promise<Settings> {
    await settingsWrites;
    return readSettingsUnlocked();
  },

  async saveSettings(newSettings: Partial<Settings>): Promise<Settings> {
    return serializedSettings(() => writeSettingsUnlocked(newSettings));
  },

  async getCachedModels(cacheKey: string): Promise<Array<string> | null> {
    await cacheWrites;
    if (!localArea()) return null;
    const res = await localGet(['models_cache']);
    const entry = (res.models_cache || {})[cacheKey];
    if (entry && (Date.now() - entry.timestamp < 3_600_000)) {
      return entry.models;
    }
    return null;
  },

  async saveCachedModels(cacheKey: string, models: Array<string>): Promise<void> {
    return serializedCache(async () => {
      if (!localArea()) return;
      const res = await localGet(['models_cache']);
      const cache: ModelsCache = { ...(res.models_cache || {}) };
      cache[cacheKey] = {
        timestamp: Date.now(),
        models
      };
      await localSet({ models_cache: cache });
    });
  },

  async getCachedContextWindows(provider: string): Promise<ContextWindowMap | null> {
    await cacheWrites;
    if (!localArea()) return null;
    const res = await localGet(['models_ctx_cache']);
    return res.models_ctx_cache?.[provider] || null;
  },

  async saveCachedContextWindows(provider: string, windows: ContextWindowMap): Promise<void> {
    return serializedCache(async () => {
      if (!localArea()) return;
      const res = await localGet(['models_ctx_cache']);
      const cache: ModelsCtxCache = { ...(res.models_ctx_cache || {}) };
      cache[provider] = { ...windows };
      await localSet({ models_ctx_cache: cache });
    });
  },

  async purgeCachedModelsForProvider(providerId: string): Promise<void> {
    return serializedCache(async () => {
      if (!localArea()) return;
      const res = await localGet(['models_cache', 'models_ctx_cache']);
      const cache = res.models_cache || {};
      const prefix = `${providerId}_`;
      const kept: ModelsCache = {};
      let removed = false;
      for (const [key, entry] of Object.entries(cache)) {
        if (key.startsWith(prefix)) {
          removed = true;
          continue;
        }
        kept[key] = entry;
      }
      const ctxCache: ModelsCtxCache = { ...(res.models_ctx_cache || {}) };
      const ctxRemoved = providerId in ctxCache;
      if (!removed && !ctxRemoved) return;
      if (ctxRemoved) delete ctxCache[providerId];
      await localSet({ models_cache: kept, models_ctx_cache: ctxCache });
    });
  },

  async deleteCustomProvider(providerId: string): Promise<Settings | null> {
    const next = await serializedSettings(async () => {
      const current = await readSettingsUnlocked();
      if (!current.customProviders || !current.customProviders[providerId]) return null;
      const customProviders: CustomProviders = { ...current.customProviders };
      delete customProviders[providerId];
      const providerConfigs: ProviderConfigs = { ...current.providerConfigs };
      delete providerConfigs[providerId];
      const wasActive = current.provider === providerId;
      const provider = wasActive ? DEFAULT_SETTINGS.provider : current.provider;
      const activeCfg = providerConfigs[provider] || {};
      const updated: Settings = {
        ...current,
        provider,
        apiKey: activeCfg.apiKey ?? undefined,
        baseUrl: activeCfg.baseUrl ?? undefined,
        model: activeCfg.model ?? undefined,
        customProviders,
        providerConfigs
      };
      await localSet({ agent_settings: updated });
      return readSettingsUnlocked();
    });
    if (!next) return null;
    await this.purgeCachedModelsForProvider(providerId);
    return next;
  },

  async getSessions(limit = Infinity): Promise<Array<SavedSessionSummary>> {
    if (typeof indexedDB !== 'undefined') return recent(await archive(), limit);
    return serialized(() => chatIndex());
  },

  async getChat(id: string): Promise<SavedSession | null> {
    if (!id) return null;
    if (typeof indexedDB !== 'undefined') {
      const chat = await load(await archive(), id);
      if (chat && !isSavedSession(chat)) throw new Error('Invalid saved chat.');
      return chat;
    }
    await serialized(() => chatIndex());
    const res = await localGet([chatKey(id)]);
    const chat = res[chatKey(id)];
    return isSavedSession(chat) && chat.id === id ? chat : null;
  },

  async getPicture(id: string, imageId: string): Promise<Blob | null> {
    const blob = await read<unknown>((await archive()).transaction('images').objectStore('images').get([id, imageId]));
    if (blob === undefined) return null;
    if (!(blob instanceof Blob)) throw new Error('Invalid saved screenshot.');
    return blob;
  },

  async saveChat(chat: SavedSession, picture?: Attachment): Promise<void> {
    if (typeof indexedDB !== 'undefined') return save(await archive(), chat, picture);
    if (!chat || typeof chat.id !== 'string' || !chat.id) return;
    await serialized(async () => {
      const index = await chatIndex();
      const rest = index.filter((s) => s.id !== chat.id);
      const next = [chatSummary(chat), ...rest];
      const kept = next.slice(0, MAX_SAVED_CHATS);
      const dropped = next.slice(MAX_SAVED_CHATS).map((s) => chatKey(s.id));
      await localSet({ [chatKey(chat.id)]: chat, [CHAT_INDEX_KEY]: kept });
      await localRemove(dropped);
    });
  },

  async deleteSession(sessionId: string): Promise<Array<SavedSessionSummary>> {
    return serialized(async () => {
      if (typeof indexedDB !== 'undefined') {
        const db = await archive();
        await remove(db, sessionId);
        await removeLegacyChat(sessionId);
        return recent(db, MAX_SAVED_CHATS);
      }
      const index = await chatIndex();
      const updated = index.filter((s) => s.id !== sessionId);
      await localSet({ [CHAT_INDEX_KEY]: updated });
      await localRemove([chatKey(sessionId)]);
      return updated;
    });
  }
};
