import { isJsonObject, readJsonString } from '../../shared/json.ts';
import type { JsonObject } from '../../shared/json.ts';
import { UnreadableReplyError, scrubKey, statusOf } from './errors.ts';
import { ensureExtensionOriginStripped } from './originHeader.ts';
import { Logger } from '../../shared/logger.ts';
import {
  baseUrlOf,
  endpointHostOf,
  endpointOriginOf,
  insecureHttpKeyError,
  isLoopbackHost,
  maxTokensOf,
  modelOf,
  normalizeCustomAnthropicBase,
  normalizeCustomOpenaiBase,
  normalizeNvidiaBaseUrl,
  parseIpv4Octets,
  stripHostPort,
  withV1
} from './settings.ts';
import { readAnthropicStream, readGeminiStream, readOpenAiStream } from './stream.ts';
import { usageOfOpenAI } from './usage.ts';
import type { CustomProvider } from '../../shared/storage.ts';
import type { ChatProvider, ChatTurn, CompletionOptions, LlmSettings, TokenUsage } from './types.ts';

const OPENAI_BASE_URL = 'https://api.openai.com';
const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const OPENROUTER_HEADERS = { 'HTTP-Referer': 'https://github.com/preetdhanani/Tark_browser_agent', 'X-Title': 'Tark AI Agent' };


export class SystemMessage {
  readonly role = 'system';
  content: string;
  constructor(content: string) {
    this.content = content;
  }
  get text(): string {
    return this.content;
  }
}

export class HumanMessage {
  readonly role = 'user';
  content: string;
  constructor(content: string) {
    this.content = content;
  }
  get text(): string {
    return this.content;
  }
}

export class AIMessage {
  readonly role = 'assistant';
  content: string;
  public usage?: TokenUsage;
  public usage_metadata?: { input_tokens: number; output_tokens: number };
  constructor(content: string, options?: { usage?: TokenUsage }) {
    this.content = content;
    if (options?.usage) this.usage = options.usage;
  }
  get text(): string {
    return this.content;
  }
}

export type BaseMessage = (SystemMessage | HumanMessage | AIMessage) & { text: string; usage?: TokenUsage };

export function toLangChainMessages(turns: Array<ChatTurn>, systemPrompt: string): Array<BaseMessage> {
  return [
    new SystemMessage(systemPrompt),
    ...turns.map((turn) => (turn.role === 'assistant' ? new AIMessage(turn.content) : new HumanMessage(turn.content)))
  ];
}

export interface InvokeOptions {
  signal?: AbortSignal;
  callbacks?: unknown;
  onActivity?: () => void;
}

export interface ProviderCall {
  baseUrl?: string;
  logTag: string;
  logTarget: string;
  invoke(messages: Array<BaseMessage> | Array<ChatTurn>, options?: InvokeOptions): Promise<BaseMessage>;
  lastBody(): string | undefined;
}

const SDK_HEADER = /^(?:accept|user-agent|x-stainless-.+)$/;

export interface FetchWatchOptions {
  apiKey?: string;
  headers?: Record<string, string>;
  stripSdkHeaders?: boolean;
  removeHeaders?: Array<string>;
  keepReply?: boolean;
  refuseForeignRedirects?: string;
}

interface RequestHeaders {
  [name: string]: string;
}

export interface LlmCallbackLike {
  handleLLMError?: (error: Error | JsonObject | string) => void;
  handleChatModelStart?: (serialized: { id: Array<string> }) => void;
}

interface GeminiGenerationConfig {
  temperature: number;
  thinkingConfig?: CompletionOptions['thinkingConfig'];
}

interface GeminiCallTurn {
  role: 'user' | 'model';
  parts: Array<{ text: string }>;
}

interface GeminiGenerateBody {
  systemInstruction: { parts: Array<{ text: string }> };
  contents: Array<GeminiCallTurn>;
  generationConfig: GeminiGenerationConfig;
}

export function isLlmCallback(value: unknown): value is LlmCallbackLike {
  return isJsonObject(value)
    && (('handleLLMError' in value && typeof value.handleLLMError === 'function')
      || ('handleChatModelStart' in value && typeof value.handleChatModelStart === 'function'));
}

function withWireHeaders(init: RequestInit | undefined, { headers, stripSdkHeaders, removeHeaders }: FetchWatchOptions): RequestInit | undefined {
  if (!headers && !stripSdkHeaders && !(removeHeaders && removeHeaders.length)) return init;
  const merged = new Headers(init?.headers);
  if (stripSdkHeaders) {
    for (const name of Array.from(merged.keys())) {
      if (SDK_HEADER.test(name)) merged.delete(name);
    }
  }
  for (const [name, value] of Object.entries(headers ?? {})) merged.set(name, value);
  for (const name of removeHeaders ?? []) merged.delete(name);
  return { ...init, headers: merged };
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function hostForErrorText(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return 'an unreadable location';
  }
}

async function foreignRedirectOf(
  response: Response,
  requestUrl: string,
  requestInit: RequestInit | undefined,
  endpointOrigin: string
): Promise<Response> {
  const redirected = response.type === 'opaqueredirect' || isRedirectStatus(response.status);
  if (!redirected) return response;

  let destination: string | null = null;
  if (response.type === 'opaqueredirect') {
    try {
      const probe = await fetch(requestUrl, { method: 'GET', redirect: 'follow', signal: requestInit?.signal });
      destination = probe.url || null;
    } catch {
      throw new Error('The endpoint redirected to another location. The request was not followed, so the destination could not be verified.');
    }
  } else {
    const location = response.headers.get('location');
    if (location) {
      try {
        destination = new URL(location, requestUrl).href;
      } catch {
        destination = null;
      }
    }
  }
  if (!destination) {
    throw new Error('The endpoint redirected to another location. The request was not followed.');
  }
  let destinationOrigin: string;
  try {
    destinationOrigin = new URL(destination).origin;
  } catch {
    throw new Error('The endpoint redirected to an unreadable location. The request was not followed.');
  }
  if (destinationOrigin !== endpointOrigin) {
    throw new Error(`The endpoint redirected to ${hostForErrorText(destination)}, which is not ${hostForErrorText(endpointOrigin)}. The request was not followed.`);
  }
  return fetch(requestUrl, { ...requestInit, redirect: 'follow' });
}

export function watchFetch(options: FetchWatchOptions = {}) {
  let body: string | undefined;
  let answered: number | undefined;
  let rejected = false;
  return {
    body: () => body,
    recordBody(text: string, status = answered ?? 200): void {
      body = scrubKey(text, options.apiKey);
      answered = status;
    },
    asAnswered(error: unknown, signal?: AbortSignal | null): Error {
      if (statusOf(error) !== undefined || rejected || answered === undefined || signal?.aborted) {
        if (error instanceof Error) return error;
        if (isJsonObject(error)) {
          return Object.assign(new Error(readJsonString(error, 'message') || JSON.stringify(error), { cause: error }), error);
        }
        return new Error(String(error), { cause: error });
      }
      return new UnreadableReplyError(answered, error);
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const requestUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url);
      await ensureExtensionOriginStripped(requestUrl);
      let response: Response;
      try {
        const requestInit = withWireHeaders(init, options);
        response = await fetch(input, options.refuseForeignRedirects
          ? { ...requestInit, redirect: 'manual' }
          : requestInit);
        if (options.refuseForeignRedirects) {
          response = await foreignRedirectOf(response, requestUrl, requestInit, options.refuseForeignRedirects);
        }
      } catch (error) {
        rejected = true;
        throw error;
      }
      if (response.ok && !options.keepReply) return response;
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (response.ok && (contentType.includes('text/event-stream') || contentType.includes('application/x-ndjson'))) {
        answered = response.status;
        return response;
      }
      let text: string;
      try {
        text = await response.clone().text();
      } catch {
        if (response.ok) {
          rejected = true;
          return response;
        }
        text = '';
      }
      if (response.ok) {
        body = text;
        answered = response.status;
        return response;
      }
      const clean = scrubKey(text, options.apiKey);
      body = clean;
      if (clean === text) return response;
      const headers = new Headers(response.headers);
      for (const name of ['content-length', 'content-encoding', 'transfer-encoding']) headers.delete(name);
      return new Response(clean, { status: response.status, statusText: response.statusText, headers });
    }) as typeof fetch
  };
}

export function textOfChoices(raw: string | undefined): string {
  try {
    const parsed: unknown = JSON.parse(raw ?? '');
    if (!isJsonObject(parsed) || !Array.isArray(parsed.choices)) return '';
    const choice = parsed.choices[0];
    if (!isJsonObject(choice)) return '';
    const msg = isJsonObject(choice.message) ? choice.message : null;
    const content = msg && msg.content !== undefined ? msg.content : choice.text;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    let out = '';
    for (const part of content) {
      if (isJsonObject(part)) {
        const text = readJsonString(part, 'text');
        if (text) out += text;
      }
    }
    return out;
  } catch {
    return '';
  }
}

export function notifyCallbacks(callbacks: unknown, providerName: string, error?: Error | JsonObject | string): void {
  if (!callbacks) return;
  const list = Array.isArray(callbacks) ? callbacks : [callbacks];
  for (const cb of list) {
    if (!isLlmCallback(cb)) continue;
    if (error) {
      if (typeof cb.handleLLMError === 'function') {
        try {
          cb.handleLLMError(error);
        } catch {
          Logger.debug('ApiClients', `[CALLBACK] handleLLMError threw for ${providerName}`);
        }
      }
    } else if (typeof cb.handleChatModelStart === 'function') {
      try {
        cb.handleChatModelStart({ id: ['test', providerName] });
      } catch {
        Logger.debug('ApiClients', `[CALLBACK] handleChatModelStart threw for ${providerName}`);
      }
    }
  }
}

function toPlainMessages(messages: Array<BaseMessage> | Array<ChatTurn>): Array<ChatTurn> {
  return messages.map((m) => {
    let role = m.role;
    if (!role) {
      if (m instanceof AIMessage) role = 'assistant';
      else if (m instanceof SystemMessage) role = 'system';
      else role = 'user';
    }
    const content = typeof m.content === 'string' ? m.content : ('text' in m && typeof m.text === 'string' ? m.text : String(m.content ?? ''));
    return { role, content };
  });
}

function isDeveloperRoleModel(model: string): boolean {
  return /^(?:o[1-9]|gpt-[56](?!.*-chat))/.test(model || '');
}

function openaiFamilyCall(provider: 'openrouter' | 'openai' | 'openai_compatible' | 'nvidia', settings: LlmSettings, apiKey: string): ProviderCall {
  const openrouter = provider === 'openrouter';
  const rawBaseUrl = baseUrlOf(settings);
  let baseURL: string;
  if (openrouter) {
    baseURL = OPENROUTER_BASE_URL;
  } else if (provider === 'nvidia') {
    baseURL = normalizeNvidiaBaseUrl(rawBaseUrl);
  } else {
    const defaultBaseUrl = provider === 'openai_compatible' ? GROQ_BASE_URL : OPENAI_BASE_URL;
    let base = rawBaseUrl || defaultBaseUrl;
    base = base.replace(/\/+(?:chat\/completions|models)\/?$/i, '');
    baseURL = withV1(base);
  }

  const defaultModel = openrouter
    ? 'anthropic/claude-3.5-sonnet'
    : (provider === 'nvidia' ? 'meta/llama-3.3-70b-instruct' : 'gpt-4o-mini');
  const model = modelOf(settings) || defaultModel;
  const isDev = isDeveloperRoleModel(model);

  const headers: RequestHeaders = {
    'content-type': 'application/json'
  };
  if (apiKey) {
    headers['authorization'] = `Bearer ${apiKey}`;
  }
  if (openrouter) {
    headers['http-referer'] = OPENROUTER_HEADERS['HTTP-Referer'];
    headers['x-title'] = OPENROUTER_HEADERS['X-Title'];
  }

  const logTag = provider === 'nvidia'
    ? 'NvidiaClient'
    : (openrouter ? 'OpenRouterClient' : 'OpenAIClient');

  const watch = watchFetch({
    apiKey,
    keepReply: true,
    refuseForeignRedirects: endpointOriginOf(baseURL) || undefined
  });

  return {
    baseUrl: baseURL,
    logTag,
    logTarget: openrouter ? 'OpenRouter' : `${baseURL}/chat/completions`,
    invoke: async (messages, options = {}) => {
      assertSecureEndpointTransport(baseURL, apiKey, provider);
      notifyCallbacks(options.callbacks, logTag);
      try {
        const plainMessages = toPlainMessages(messages).map((m) => {
          if (isDev && m.role === 'system') return { ...m, role: 'developer' };
          return m;
        });
        const body = {
          model,
          messages: plainMessages,
          temperature: settings.temperature ?? 0.1,
          stream: true
        };
        const url = `${baseURL}/chat/completions`;
        const response = await watch.fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: options.signal
        });

        if (!response.ok) {
          const rawText = watch.body() ?? scrubKey(await response.text(), apiKey);
          watch.recordBody(rawText, response.status);
          const error = new Error(rawText);
          Object.assign(error, { status: response.status, headers: response.headers, rawBody: rawText });
          throw error;
        }

        const parsed = await readOpenAiStream(response, options.onActivity);
        watch.recordBody(parsed.raw, response.status);
        const reply = new AIMessage(parsed.content);
        if (parsed.usage) reply.usage = parsed.usage;
        return reply;
      } catch (error) {
        const wrapped = watch.asAnswered(error, options.signal);
        notifyCallbacks(options.callbacks, logTag, wrapped);
        throw wrapped;
      }
    },
    lastBody: watch.body
  };
}

function anthropicCall(settings: LlmSettings, apiKey: string): ProviderCall {
  const model = modelOf(settings) || 'claude-3-5-sonnet-20241022';
  const headers: RequestHeaders = {
    'anthropic-dangerous-direct-browser-access': 'true',
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
    'x-api-key': apiKey
  };
  const watch = watchFetch({
    apiKey,
    keepReply: true,
    refuseForeignRedirects: 'https://api.anthropic.com'
  });

  return {
    logTag: 'AnthropicClient',
    logTarget: 'Anthropic',
    invoke: async (messages, options = {}) => {
      notifyCallbacks(options.callbacks, 'AnthropicClient');
      try {
        const plain = toPlainMessages(messages);
        const systemMessage = plain.find((m) => m.role === 'system');
        const turns = plain.filter((m) => m.role !== 'system').map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content
        }));
        const body = {
          model,
          system: systemMessage?.content || 'SYS',
          messages: turns,
          max_tokens: maxTokensOf(settings),
          temperature: settings.temperature ?? 0.1,
          stream: true
        };

        const response = await watch.fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: options.signal
        });

        if (!response.ok) {
          const rawText = watch.body() ?? scrubKey(await response.text(), apiKey);
          watch.recordBody(rawText, response.status);
          const error = new Error(rawText);
          Object.assign(error, { status: response.status, headers: response.headers, rawBody: rawText });
          throw error;
        }

        const parsed = await readAnthropicStream(response, options.onActivity);
        watch.recordBody(parsed.raw, response.status);
        const reply = new AIMessage(parsed.text);
        if (parsed.usage) reply.usage = parsed.usage;
        return reply;
      } catch (error) {
        const wrapped = watch.asAnswered(error, options.signal);
        notifyCallbacks(options.callbacks, 'AnthropicClient', wrapped);
        throw wrapped;
      }
    },
    lastBody: watch.body
  };
}

function geminiCall(settings: LlmSettings, apiKey: string, thinkingConfig?: CompletionOptions['thinkingConfig']): ProviderCall {
  const modelName = modelOf(settings) || 'gemini-1.5-flash';
  const watch = watchFetch({
    apiKey,
    keepReply: true,
    refuseForeignRedirects: 'https://generativelanguage.googleapis.com'
  });

  return {
    logTag: 'GeminiClient',
    logTarget: `Gemini (${modelName})`,
    invoke: async (messages, options = {}) => {
      notifyCallbacks(options.callbacks, 'GeminiClient');
      try {
        const plain = toPlainMessages(messages);
        const systemMessage = plain.find((m) => m.role === 'system');
        const turns: Array<GeminiCallTurn> = plain.filter((m) => m.role !== 'system').map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }]
        }));

        const generationConfig: GeminiGenerationConfig = {
          temperature: settings.temperature ?? 0.1
        };
        if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
        const body: GeminiGenerateBody = {
          systemInstruction: { parts: [{ text: systemMessage?.content || 'SYS' }] },
          contents: turns,
          generationConfig
        };

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:streamGenerateContent?alt=sse`;
        const response = await watch.fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify(body),
          signal: options.signal
        });

        if (!response.ok) {
          const rawText = watch.body() ?? scrubKey(await response.text(), apiKey);
          watch.recordBody(rawText, response.status);
          let message = rawText;
          try {
            const parsed: unknown = JSON.parse(rawText);
            const errObj = isJsonObject(parsed) && isJsonObject(parsed.error) ? parsed.error : null;
            const errMsg = errObj ? readJsonString(errObj, 'message') : undefined;
            if (errMsg) {
              message = scrubKey(errMsg, apiKey);
            }
          } catch {
            Logger.debug('ApiClients', '[GEMINI] Non-JSON error body');
          }
          const error = new Error(message);
          Object.assign(error, { status: response.status, headers: response.headers, rawBody: rawText });
          throw error;
        }

        const parsed = await readGeminiStream(response, options.onActivity);
        watch.recordBody(parsed.raw, response.status);
        const reply = new AIMessage(parsed.text);
        if (parsed.usage) {
          reply.usage = parsed.usage;
          reply.usage_metadata = { input_tokens: parsed.usage.promptTokens, output_tokens: parsed.usage.outputTokens };
        }
        return reply;
      } catch (error) {
        const wrappedError = error instanceof Error ? error : (isJsonObject(error) ? error : String(error));
        notifyCallbacks(options.callbacks, 'GeminiClient', wrappedError);
        throw error;
      }
    },
    lastBody: watch.body
  };
}

export function createProviderCall(provider: ChatProvider, settings: LlmSettings, apiKey: string, thinkingConfig?: CompletionOptions['thinkingConfig']): ProviderCall {
  switch (provider) {
    case 'anthropic': return anthropicCall(settings, apiKey);
    case 'gemini': return geminiCall(settings, apiKey, thinkingConfig);
    default: return openaiFamilyCall(provider, settings, apiKey);
  }
}


const CUSTOM_LOG_TAG = 'CustomClient';
const HTTP_NOTE_LOGGED = new Set<string>();
const ENDPOINT_STRATEGY_LOG = new Map<string, 'chat/completions' | 'responses'>();

export class InsecureTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsecureTransportError';
  }
}

export function assertSecureCustomTransport(descriptor: CustomProvider, apiKey: string): void {
  const err = insecureHttpKeyError(descriptor.baseUrl, apiKey, {
    label: descriptor.displayName || descriptor.id,
    allowInsecureHttp: descriptor.allowInsecureHttp === true,
    keyMode: descriptor.keyMode
  });
  if (err) throw new InsecureTransportError(err);
}

export function assertSecureEndpointTransport(
  baseUrl: string | undefined | null,
  apiKey: string | undefined | null,
  label: string,
  allowInsecureHttp = false
): void {
  const err = insecureHttpKeyError(baseUrl, apiKey, { label, allowInsecureHttp });
  if (err) throw new InsecureTransportError(err);
}

export function isPrivateHost(host: string): boolean {
  const h = stripHostPort(host);
  if (!h) return false;
  if (isLoopbackHost(h)) return true;
  if (h === 'host.docker.internal' || h.endsWith('.local') || h.endsWith('.lan')) return true;
  const octets = parseIpv4Octets(h);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function isResponsesApiError(message: string): boolean {
  const m = message || '';
  return /\/v1\/responses/i.test(m) && (/\/v1\/chat\/completions/i.test(m) || /not support.*chat\/completions/i.test(m));
}

function customOpenaiCall(descriptor: CustomProvider, settings: LlmSettings, apiKey: string, origin: string, model: string, strategy: 'chat/completions' | 'responses' = 'chat/completions'): ProviderCall {
  const baseURL = normalizeCustomOpenaiBase(descriptor.baseUrl);
  const watch = watchFetch({ apiKey, keepReply: true, refuseForeignRedirects: origin });

  const headers: RequestHeaders = { 'content-type': 'application/json' };
  if (apiKey) headers['authorization'] = `Bearer ${apiKey}`;

  return {
    baseUrl: baseURL,
    logTag: CUSTOM_LOG_TAG,
    logTarget: strategy === 'responses' ? `${baseURL}/responses` : `${baseURL}/chat/completions`,
    invoke: async (messages, options = {}) => {
      notifyCallbacks(options.callbacks, CUSTOM_LOG_TAG);
      const plain = toPlainMessages(messages);
      const isDev = isDeveloperRoleModel(model);
      const plainMessages = plain.map((m) => (isDev && m.role === 'system' ? { ...m, role: 'developer' } : m));

      const sendRequest = async (useResponses: boolean) => {
        const url = useResponses ? `${baseURL}/responses` : `${baseURL}/chat/completions`;
        const body = useResponses
          ? { model, input: plainMessages, temperature: settings.temperature ?? 0.1 }
          : { model, messages: plainMessages, temperature: settings.temperature ?? 0.1, stream: true };

        const response = await watch.fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: options.signal
        });

        if (!response.ok) {
          const rawText = watch.body() ?? scrubKey(await response.text(), apiKey);
          const err = new Error(rawText);
          Object.assign(err, { status: response.status, headers: response.headers, rawBody: rawText });
          throw err;
        }

        if (!useResponses) {
          const parsed = await readOpenAiStream(response, options.onActivity);
          watch.recordBody(parsed.raw, response.status);
          return new AIMessage(parsed.content, parsed.usage ? { usage: parsed.usage } : undefined);
        }

        const rawText = await response.text();
        watch.recordBody(rawText, response.status);

        let data: JsonObject | null;
        try {
          const parsedRaw: unknown = JSON.parse(rawText);
          data = isJsonObject(parsedRaw) ? parsedRaw : null;
        } catch {
          throw new UnreadableReplyError(response.status, new Error('Invalid JSON'));
        }

        if (!data || data.error || (!Array.isArray(data.choices) && !data.output)) {
          throw new UnreadableReplyError(response.status, new Error('Not a chat reply'));
        }

        let text = textOfChoices(rawText);
        if (!text && useResponses) {
          const firstOut = Array.isArray(data.output) && isJsonObject(data.output[0]) ? data.output[0] : null;
          const firstContent = firstOut && Array.isArray(firstOut.content) && isJsonObject(firstOut.content[0]) ? firstOut.content[0] : null;
          text = firstContent ? (readJsonString(firstContent, 'text') ?? '') : '';
        }
        const usage = usageOfOpenAI(data);
        return new AIMessage(text, usage ? { usage } : undefined);
      };

      try {
        return await sendRequest(strategy === 'responses');
      } catch (error) {
        const rawBody = watch.body()
          || (isJsonObject(error) ? readJsonString(error, 'rawBody') : undefined)
          || (error instanceof Error ? error.message : '');
        if (strategy !== 'responses' && isResponsesApiError(rawBody)) {
          recordResponsesApiStrategy(origin);
          try {
            return await sendRequest(true);
          } catch (retryError) {
            throw watch.asAnswered(retryError, options.signal);
          }
        }
        throw watch.asAnswered(error, options.signal);
      }
    },
    lastBody: watch.body
  };
}

function customAnthropicCall(descriptor: CustomProvider, settings: LlmSettings, apiKey: string, origin: string, model: string): ProviderCall {
  const base = normalizeCustomAnthropicBase(descriptor.baseUrl);
  const watch = watchFetch({
    apiKey,
    stripSdkHeaders: true,
    keepReply: true,
    refuseForeignRedirects: origin,
    headers: { 'anthropic-dangerous-direct-browser-access': 'true' },
    removeHeaders: apiKey ? [] : ['x-api-key']
  });

  const headers: RequestHeaders = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true'
  };
  if (apiKey) headers['x-api-key'] = apiKey;

  return {
    baseUrl: `${base}/v1`,
    logTag: CUSTOM_LOG_TAG,
    logTarget: `${base}/v1/messages`,
    invoke: async (messages, options = {}) => {
      notifyCallbacks(options.callbacks, CUSTOM_LOG_TAG);
      const plain = toPlainMessages(messages);
      const systemMessage = plain.find((m) => m.role === 'system');
      const turns = plain.filter((m) => m.role !== 'system').map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content
      }));

      const body = {
        model,
        system: systemMessage?.content || 'SYS',
        messages: turns,
        max_tokens: maxTokensOf(settings),
        temperature: settings.temperature ?? 0.1,
        stream: true
      };

      try {
        const response = await watch.fetch(`${base}/v1/messages`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: options.signal
        });

        if (!response.ok) {
          const rawText = watch.body() ?? scrubKey(await response.text(), apiKey);
          const err = new Error(rawText);
          Object.assign(err, { status: response.status, headers: response.headers, rawBody: rawText });
          throw err;
        }

        const parsed = await readAnthropicStream(response, options.onActivity);
        watch.recordBody(parsed.raw, response.status);
        return new AIMessage(parsed.text, parsed.usage ? { usage: parsed.usage } : undefined);
      } catch (error) {
        throw watch.asAnswered(error, options.signal);
      }
    },
    lastBody: watch.body
  };
}

export function createCustomProviderCall(descriptor: CustomProvider, settings: LlmSettings, apiKey: string): ProviderCall {
  const origin = endpointOriginOf(descriptor.baseUrl);
  if (!origin) {
    throw new Error(`${descriptor.displayName || descriptor.id} has an unusable base URL (${descriptor.baseUrl || 'empty'}). Open Settings and correct it.`);
  }

  assertSecureCustomTransport(descriptor, apiKey);

  if (origin.startsWith('http:')) {
    const host = endpointHostOf(descriptor.baseUrl) || '';
    if (host && !isPrivateHost(host) && !HTTP_NOTE_LOGGED.has(origin)) {
      HTTP_NOTE_LOGGED.add(origin);
      Logger.info('Llm', `[CUSTOM] ${descriptor.displayName || descriptor.id} is called over plain HTTP (http://${host}). The key travels unencrypted; prefer https when the server offers it.`);
    }
  }

  if (descriptor.protocol !== 'openai' && descriptor.protocol !== 'anthropic') {
    throw new Error(`${descriptor.displayName || descriptor.id} has an unknown API protocol (${String(descriptor.protocol) || 'empty'}). Open Settings, press Edit provider, and pick OpenAI Chat Completions or Anthropic Messages.`);
  }

  const model = modelOf(settings);
  if (!model) {
    throw new Error(`No model is selected for ${descriptor.displayName || descriptor.id}. Pick one in Settings, or type the model id under Custom model name.`);
  }

  if (descriptor.protocol === 'anthropic') {
    return customAnthropicCall(descriptor, settings, apiKey, origin, model);
  }

  const resolvedStrategy = ENDPOINT_STRATEGY_LOG.get(origin) ?? 'chat/completions';
  return customOpenaiCall(descriptor, settings, apiKey, origin, model, resolvedStrategy);
}

export function recordResponsesApiStrategy(origin: string): void {
  ENDPOINT_STRATEGY_LOG.set(origin, 'responses');
  Logger.debug('CustomClient', `[ENDPOINT_DETECT] ${origin} uses OpenAI Responses API (/v1/responses) instead of /v1/chat/completions`);
}
