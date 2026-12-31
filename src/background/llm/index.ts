import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { callAgentRouter } from './agentRouter.ts';
import { callAnthropicWithTools } from './anthropicTools.ts';
import { normalizeFinishReason, resolveOpenAiCompletionPolicy } from './completionPolicy.ts';
import type { NormalizedFinishReason } from './completionPolicy.ts';
import { withDeadline } from './deadline.ts';
import { GEMINI_EMPTY_TEXT, ProviderError, assertApiKey, classifyProviderFailure, describeAgentRouterFailure, describeCustomFailure, describeFailure, describeOllamaFailure, providerIssue, retryAfterOf, scrubKey, statusOf, wrapAgentRouterFailure, wrapCustomFailure, wrapFailure } from './errors.ts';
import { assertSecureCustomTransport, assertSecureEndpointTransport, createCustomProviderCall, createProviderCall, toLangChainMessages, watchFetch } from './factory.ts';
import type { ProviderCall } from './factory.ts';
import { callGeminiWithTools } from './geminiTools.ts';
import { callOllama } from './ollama.ts';
import { resetOriginStripCache } from './originHeader.ts';
import { NVIDIA_BASE_URL, baseUrlOf, endpointOriginOf, getApiKey, normalizeCustomOpenaiBase, normalizeNvidiaBaseUrl, providerOf, timeoutMsOf, timeoutSourceOf, withV1 } from './settings.ts';
import { readOllamaStream, readOpenAiStream } from './stream.ts';
import type { AnthropicThinkingBlock, StreamStage } from './stream.ts';
export type { StreamStage } from './stream.ts';
import { getEffectiveContextWindow } from './models.ts';
import { NO_PATCH, applyEffortPatch, effortPatch, effortSupportOf, geminiThinkingConfig, learnValuesFromError, nearestSupportedLevel, ollamaThink, openaiReasoningBody, refusedEffortField, registryDialect, rememberRefused, resolveEffortSupport } from './effort.ts';
import type { EffortLevel, EffortPatch, EffortSupport } from './effort.ts';
import { isChatProvider } from './types.ts';
import { usageOfMessage } from './usage.ts';
import type { ChatProvider, ChatTurn, CompletionOptions, LlmSettings, TokenUsage } from './types.ts';

export { fetchAvailableModels, getFallbackModels } from './models.ts';
export { ProviderTimeoutError, isUserAbort, userAbortReason } from './deadline.ts';
export { DEFAULT_MAX_TOKENS } from './settings.ts';
export { usageOfMessage, usageOfOllama, usageOfOpenAI } from './usage.ts';
export type { ChatTurn, CompletionOptions, LlmSettings, TokenUsage } from './types.ts';

export interface ToolCall {
  id: string;
  function: { name: string; arguments: string };
  thoughtSignature?: string;
}

export type ContentPart = {
  type?: string;
  text?: string;
  image_url?: { url?: string };
};

export type LlmToolCallInput = {
  id?: string;
  type?: string;
  thoughtSignature?: string;
  function?: {
    name?: string;
    arguments?: string | JsonObject;
  };
};

export interface LlmMessage {
  role?: string;
  content?: string | Array<ContentPart> | null;
  tool_calls?: Array<LlmToolCallInput>;
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning_details?: Array<JsonValue | unknown>;
  thinkingBlocks?: Array<AnthropicThinkingBlock>;
  images?: Array<string>;
}

export type OllamaToolCall = {
  id?: string;
  type?: string;
  function: {
    name?: string;
    arguments: JsonObject;
  };
};

export type OllamaMessage = {
  role?: string;
  content?: string | Array<ContentPart> | null;
  tool_calls?: Array<OllamaToolCall>;
  tool_call_id?: string;
  thinking?: string;
  images?: Array<string>;
};

export type TypedToolCall = {
  id?: string;
  type: 'function';
  function: {
    name?: string;
    arguments: string;
  };
};

export type TypedToolMessage = {
  role?: string;
  content?: string | Array<ContentPart> | null;
  tool_calls?: Array<TypedToolCall>;
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning_details?: Array<JsonValue>;
  images?: Array<string>;
};

type OllamaToolChatOptions = {
  temperature: number;
  num_ctx: number;
  num_predict?: number;
};

export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema: JsonObject;
}

export interface EffortSentInfo {
  dialect: string;
  level: EffortLevel;
  source: string;
  fields: JsonObject;
}

export interface ProviderOptions {
  tools?: Array<ToolDefinition>;
  toolChoice?: 'auto' | 'none';
  signal?: AbortSignal;
  effort?: EffortLevel;
  onStage?: (stage: StreamStage) => void;
}

export interface ToolReply {
  text?: string;
  tool_calls?: Array<ToolCall>;
  resolvedModel?: string;
  reasoning?: string;
  thinkingBlocks?: Array<AnthropicThinkingBlock>;
  reasoningDetails?: Array<JsonValue>;
  effortSent?: EffortSentInfo | null;
  usage?: TokenUsage;
  finishReason?: NormalizedFinishReason;
  rawFinishReason?: string;
}

export interface PromptTurnsResult {
  systemPrompt: string;
  turns: Array<ChatTurn>;
}

export interface ParsedToolCall {
  name: string;
  arguments: JsonObject;
}

interface RequestHeaders {
  [name: string]: string;
}

const OPENAI_TOOL_PROVIDERS = new Set(['openai', 'openai_compatible', 'openrouter', 'groq', 'nvidia', 'agent_router']);
const REASONING_DETAILS_REFUSED = new Set<string>();
const REASONING_CONTENT_REFUSED = new Set<string>();

export function resetToolClientCaches(): void {
  REASONING_DETAILS_REFUSED.clear();
  REASONING_CONTENT_REFUSED.clear();
  resetOriginStripCache();
}

function toThinkingConfigJson(cfg: NonNullable<CompletionOptions['thinkingConfig']>): JsonObject {
  const out: JsonObject = {};
  if (cfg.thinkingBudget !== undefined) out.thinkingBudget = cfg.thinkingBudget;
  if (cfg.thinkingLevel !== undefined) out.thinkingLevel = cfg.thinkingLevel;
  return out;
}

export async function callProviderWithTools(
  providerId: string,
  settings: LlmSettings,
  messages: Array<LlmMessage>,
  systemPrompt: string,
  options: ProviderOptions = {}
): Promise<ToolReply> {
  const formattedMessages: Array<LlmMessage> = systemPrompt
    ? [{ role: 'system', content: systemPrompt }, ...messages]
    : messages;
  const toolChoice = options.toolChoice ?? 'auto';
  const custom = settings.customProviders?.[providerId];
  if (!custom && (isChatProvider(providerId) || providerId === 'agent_router')) {
    assertApiKey(providerId, getApiKey(settings, providerId));
  }
  const effortSettings = { ...settings, provider: providerId };
  const asked = options.effort ?? 'auto';
  const effort: EffortSupport | null = asked === 'auto' ? null : await resolveEffortSupport(effortSettings, options.signal);
  const level = effort ? nearestSupportedLevel(asked, effort.levels) : 'auto';
  const callEffort: CallEffort | null = effort !== null && effort.dialect !== 'none' && level !== 'auto'
    ? { support: effort, level }
    : null;

  return withDeadline({ provider: providerId, timeoutMs: timeoutMsOf(settings), signal: options.signal, source: timeoutSourceOf(settings) }, async (callSignal, touch): Promise<ToolReply> => {
    if (providerId === 'ollama') {
      return callOllamaWithTools(settings, formattedMessages, options.tools, toolChoice, callSignal, callEffort, touch, options.onStage);
    }
    if (providerId === 'anthropic' || custom?.protocol === 'anthropic') {
      return callAnthropicWithTools(settings, formattedMessages, options.tools, toolChoice, providerId, callSignal, callEffort, touch, options.onStage);
    }
    if (providerId === 'gemini') {
      const thinkingConfig = callEffort ? geminiThinkingConfig(callEffort.support.dialect, callEffort.level, callEffort.support.values) : undefined;
      return callGeminiWithTools(settings, formattedMessages, options.tools, toolChoice, callSignal, callEffort, thinkingConfig, touch, options.onStage);
    }
    if (OPENAI_TOOL_PROVIDERS.has(providerId) || custom?.protocol === 'openai') {
      return callOpenAICompatibleWithTools(settings, formattedMessages, options.tools, toolChoice, providerId, callSignal, callEffort, touch, options.onStage);
    }
    const thinkingConfig = callEffort ? geminiThinkingConfig(callEffort.support.dialect, callEffort.level, callEffort.support.values) : undefined;
    try {
      const reply = await callWithPromptEngineering(settings, formattedMessages, options.tools, callSignal, thinkingConfig, touch);
      const effortSent: ToolReply['effortSent'] = thinkingConfig && callEffort
        ? { dialect: callEffort.support.dialect, level: callEffort.level, source: callEffort.support.source, fields: { thinkingConfig: toThinkingConfigJson(thinkingConfig) } }
        : null;
      return { ...reply, effortSent };
    } catch (error) {
      const refused = thinkingConfig && !callSignal.aborted && refusedEffortField(
        statusOf(error),
        error instanceof Error ? error.message : String(error),
        {
          thinkingConfig: toThinkingConfigJson(thinkingConfig),
          thinkingBudget: 1,
          thinkingLevel: 1,
          thinking_config: 1,
          thinking_budget: 1,
          thinking_level: 1,
          thinking: 1
        }
      );
      if (!refused) throw error;
      rememberRefused(effortSettings);
      return { ...await callWithPromptEngineering(settings, formattedMessages, options.tools, callSignal, undefined, touch), effortSent: null };
    }
  });
}

interface CallEffort {
  support: EffortSupport;
  level: EffortLevel;
}

export async function callProvider(provider: string, settings: LlmSettings, messages: Array<ChatTurn>, systemPrompt: string, options: CompletionOptions = {}): Promise<string> {
  if (provider === 'ollama') return callOllama(settings, messages, systemPrompt, options);
  if (provider === 'agent_router') return callAgentRouter(settings, messages, systemPrompt, options);
  const custom = settings.customProviders?.[provider];
  const apiKey = getApiKey(settings, provider);
  let call: ProviderCall;
  let chatProvider: ChatProvider;
  if (custom) {
    call = createCustomProviderCall(custom, settings, apiKey);
    chatProvider = custom.protocol;
  } else {
    if (!isChatProvider(provider)) throw new Error(`Unsupported LLM provider: ${provider}`);
    chatProvider = provider;
    assertApiKey(chatProvider, apiKey);
    call = createProviderCall(chatProvider, settings, apiKey, options.thinkingConfig);
  }

  const startTime = Date.now();
  try {
    const reply = await call.invoke(toLangChainMessages(messages, systemPrompt), { signal: options.signal ?? undefined, callbacks: options.callbacks });
    const usage = usageOfMessage(reply);
    if (usage) options.onUsage?.(usage);
    const text = reply.text;
    if (chatProvider === 'gemini' && !text && !custom) throw new Error(GEMINI_EMPTY_TEXT);
    Logger.debug('ApiClients', `[NETWORK] 200 OK (${Date.now() - startTime}ms) - Output length: ${text.length} chars`);
    return text;
  } catch (error) {
    const context = { baseUrl: call.baseUrl, apiKey, rawBody: call.lastBody() };
    const inner = custom
      ? describeCustomFailure(error, { ...context, providerLabel: custom.displayName || provider, protocol: custom.protocol })
      : describeFailure(chatProvider, error, context);
    if (!options.signal?.aborted) Logger.error(call.logTag, `[NETWORK] Failed request to ${call.logTarget}`, inner);
    const failure = classifyProviderFailure(error);
    throw new ProviderError(custom
      ? wrapCustomFailure(inner, { ...context, providerLabel: custom.displayName || provider, protocol: custom.protocol })
      : wrapFailure(chatProvider, inner, context), { status: failure.status, kind: failure.kind, retryAfterMs: failure.retryAfterMs });
  }
}

export async function generateCompletion(
  settings: LlmSettings,
  messages: Array<ChatTurn>,
  systemPrompt: string,
  options: CompletionOptions = {}
): Promise<string> {
  const provider = providerOf(settings);
  const timeoutMs = timeoutMsOf(settings);

  Logger.debug('ApiClients', `[NETWORK] Dispatching completion request to provider [${provider}] with model [${settings.model}] (timeout ${Math.round(timeoutMs / 1000)}s)`);

  const startedAt = Date.now();
  try {
    return await withDeadline({ provider, timeoutMs, signal: options.signal, source: timeoutSourceOf(settings) }, (callSignal, touch) =>
      callProvider(provider, settings, messages, systemPrompt, { ...options, signal: callSignal, onActivity: touch }));
  } catch (error) {
    Logger.warn('ApiClients', `[NETWORK_ABORTED] Completion via [${provider}] ended after ${Date.now() - startedAt}ms: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

function toJsonArray(values: Array<JsonValue | unknown>): Array<JsonValue> {
  const out: Array<JsonValue> = [];
  for (const item of values) {
    if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      out.push(item);
    } else if (Array.isArray(item)) {
      out.push(toJsonArray(item));
    } else if (isJsonObject(item)) {
      out.push(item);
    }
  }
  return out;
}

function buildOllamaMessageFrom(message: LlmMessage, contentOverride?: string, images?: Array<string>): OllamaMessage {
  const out: OllamaMessage = {};
  if (message.role !== undefined) out.role = message.role;
  if (contentOverride !== undefined) out.content = contentOverride;
  else if (message.content !== undefined) out.content = message.content;
  if (message.tool_call_id !== undefined) out.tool_call_id = message.tool_call_id;
  if (message.role === 'assistant' && typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    out.thinking = message.reasoning_content;
  }
  if (images && images.length > 0) out.images = images;
  else if (message.images !== undefined) out.images = message.images;
  if (Array.isArray(message.tool_calls)) {
    out.tool_calls = message.tool_calls.map((call) => ({
      id: call.id,
      type: call.type,
      function: {
        name: call.function?.name,
        arguments: typeof call.function?.arguments === 'string'
          ? argumentsOf(call.function.arguments)
          : (call.function?.arguments ?? {})
      }
    }));
  }
  return out;
}

function withObjectToolArguments(messages: ReadonlyArray<LlmMessage>): Array<OllamaMessage> {
  return (messages || []).map((message) => buildOllamaMessageFrom(message));
}

function argumentsOf(raw: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const DATA_URL_PREFIX = /^data:[^;,]*;base64,/i;

export function stripDataUrl(url: string): string {
  return String(url || '').replace(DATA_URL_PREFIX, '');
}

export function toOllamaMessage(message: LlmMessage): OllamaMessage | LlmMessage {
  if (!message || !Array.isArray(message.content)) return message;
  const texts: Array<string> = [];
  const images: Array<string> = [];
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block?.type === 'image_url' && typeof block.image_url?.url === 'string') images.push(stripDataUrl(block.image_url.url));
  }
  const out: LlmMessage = {
    ...message,
    content: texts.join('\n\n')
  };
  if (images.length > 0) out.images = images;
  return out;
}

function toOllamaContent(message: OllamaMessage): OllamaMessage {
  if (!Array.isArray(message.content)) return message;
  const texts: Array<string> = [];
  const images: Array<string> = [];
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block?.type === 'image_url' && typeof block.image_url?.url === 'string') images.push(stripDataUrl(block.image_url.url));
  }
  const out: OllamaMessage = {
    ...message,
    content: texts.join('\n\n')
  };
  if (images.length > 0) out.images = images;
  return out;
}

export function toOllamaMessages(messages: ReadonlyArray<LlmMessage>): Array<OllamaMessage> {
  return withObjectToolArguments(messages).map(toOllamaContent);
}

export function assertToolSchema(tool: { name: string; inputSchema: JsonValue | undefined }): void {
  const { name, inputSchema: s } = tool;
  const at = (field: string) => `Tool "${name}": inputSchema.${field}`;
  if (!isJsonObject(s)) throw new Error(`${at('')} must be an object`);
  if (s.type !== 'object') throw new Error(`${at('type')} must be "object"`);
  if (s.properties !== undefined && !isJsonObject(s.properties)) {
    throw new Error(`${at('properties')} must be an object`);
  }
  if (s.required !== undefined && !Array.isArray(s.required)) throw new Error(`${at('required')} must be an array of strings`);
  if (Array.isArray(s.required) && s.required.some((item) => typeof item !== 'string')) {
    throw new Error(`${at('required')} must be an array of strings`);
  }
  if (s.enum !== undefined && !Array.isArray(s.enum)) throw new Error(`${at('enum')} must be an array`);
  for (const field of ['allOf', 'anyOf', 'oneOf']) {
    const value = s[field];
    if (value !== undefined && (!Array.isArray(value) || value.some((item) => item === null || typeof item !== 'object'))) {
      throw new Error(`${at(field)} must be an array of schema objects`);
    }
  }
  if (isJsonObject(s.properties)) {
    for (const [key, prop] of Object.entries(s.properties)) {
      if (!isJsonObject(prop)) continue;
      if (prop.type === 'array' && !isJsonObject(prop.items)) {
        throw new Error(`${at(`properties.${key}.items`)} must be a schema object`);
      }
    }
  }
}

function finishReasonFields(raw: string | undefined): Pick<ToolReply, 'finishReason' | 'rawFinishReason'> {
  const fields: Pick<ToolReply, 'finishReason' | 'rawFinishReason'> = {};
  if (raw !== undefined) {
    fields.finishReason = normalizeFinishReason(raw);
    fields.rawFinishReason = raw;
  }
  return fields;
}

async function callOllamaWithTools(
  settings: LlmSettings,
  messages: Array<LlmMessage>,
  tools: Array<ToolDefinition> | undefined,
  toolChoice: 'auto' | 'none',
  signal: AbortSignal,
  effort: CallEffort | null,
  onActivity?: () => void,
  onStage?: (stage: StreamStage) => void
): Promise<ToolReply> {
  (tools || []).forEach(assertToolSchema);
  const baseUrl = (baseUrlOf(settings) || 'http://localhost:11434').replace(/\/+$/, '');
  const url = `${baseUrl}/api/chat`;

  const ollamaTools = (tools || []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema
    }
  }));

  const numCtx = (await getEffectiveContextWindow(settings)).tokens;
  const numPredict = Number(settings.ollamaNumPredict) > 0 ? Number(settings.ollamaNumPredict) : undefined;

  const chatOptions: OllamaToolChatOptions = {
    temperature: 0.1,
    num_ctx: numCtx
  };
  if (numPredict) chatOptions.num_predict = numPredict;
  const payload: JsonObject = {
    model: settings.model,
    messages: toOllamaMessages(messages),
    tools: ollamaTools,
    tool_choice: toolChoice === 'none' ? 'none' : 'auto',
    stream: true,
    options: chatOptions
  };
  const think = effort ? ollamaThink(effort.support.dialect, effort.level, effort.support.values) : undefined;
  const watch = watchFetch({ refuseForeignRedirects: endpointOriginOf(baseUrl) || undefined });
  const post = (body: JsonObject) => watch.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });

  let sent: ToolReply['effortSent'] = think !== undefined && effort
    ? { dialect: effort.support.dialect, level: effort.level, source: effort.support.source, fields: { think } }
    : null;
  let response = await post(think === undefined ? payload : { ...payload, think });
  if (!response.ok && sent) {
    const text = await response.clone().text();
    if (refusedEffortField(response.status, text, { think })) {
      rememberRefused(settings);
      sent = null;
      response = await post(payload);
    }
  }

  if (!response.ok) {
    const rawBody = await response.text();
    const error = Object.assign(new Error(rawBody || `Ollama API error (${response.status})`), { status: response.status, headers: response.headers, rawBody });
    throw new ProviderError(
      describeOllamaFailure(error, { url, model: String(settings.model || ''), rawBody }),
      { status: response.status, kind: classifyProviderFailure(error).kind, retryAfterMs: retryAfterOf(error) }
    );
  }

  const parsed = await readOllamaStream(response, onActivity, onStage);
  const reasoning = parsed.thinking ? parsed.thinking : undefined;
  const usage = parsed.usage;
  const finish = finishReasonFields(parsed.doneReason);

  if (parsed.toolCalls.length > 0) {
    const reply: ToolReply = {
      tool_calls: parsed.toolCalls,
      reasoning,
      effortSent: sent,
      ...finish
    };
    if (parsed.content) reply.text = parsed.content;
    if (usage) reply.usage = usage;
    return reply;
  }

  const reply: ToolReply = { text: parsed.content || '', reasoning, effortSent: sent, ...finish };
  if (usage) reply.usage = usage;
  return reply;
}

function sentValueOf(fields: JsonObject): string {
  if (typeof fields.reasoning_effort === 'string') return fields.reasoning_effort;
  if (isJsonObject(fields.reasoning) && typeof fields.reasoning.effort === 'string') return fields.reasoning.effort;
  if (isJsonObject(fields.output_config) && typeof fields.output_config.effort === 'string') return fields.output_config.effort;
  return '';
}

function withoutReasoningDetails(message: TypedToolMessage): TypedToolMessage {
  if (!('reasoning_details' in message) && !('thinkingBlocks' in message)) return message;
  const copy = { ...message };
  delete copy.reasoning_details;
  return copy;
}

function withoutReasoningContent(message: TypedToolMessage): TypedToolMessage {
  if (!('reasoning_content' in message)) return message;
  const copy = { ...message };
  delete copy.reasoning_content;
  return copy;
}

function openaiEffortPatch(providerId: string, effort: CallEffort, openaiReasoner: boolean): EffortPatch {
  if (effort.support.dialect === 'anthropic-budget' || effort.support.dialect === 'anthropic-adaptive') return NO_PATCH;
  const patch = effortPatch(effort.support.dialect, effort.level, effort.support.values);
  return providerId === 'openai' && openaiReasoner ? openaiReasoningBody(patch) : patch;
}

async function callOpenAICompatibleWithTools(
  settings: LlmSettings,
  messages: Array<LlmMessage>,
  tools: Array<ToolDefinition> | undefined,
  toolChoice: 'auto' | 'none',
  providerId: string,
  signal: AbortSignal,
  effort: CallEffort | null,
  onActivity?: () => void,
  onStage?: (stage: StreamStage) => void
): Promise<ToolReply> {
  (tools || []).forEach(assertToolSchema);
  const baseUrl = toolBaseUrlOf(settings, providerId);
  const url = `${baseUrl}/chat/completions`;

  const custom = settings.customProviders?.[providerId];
  if (custom) assertSecureCustomTransport(custom, getApiKey(settings, providerId));
  else assertSecureEndpointTransport(baseUrl, getApiKey(settings, providerId), providerId);

  const openaiTools = (tools || []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema
    }
  }));

  const endpointKey = `${providerId}|${url}|${String(settings.model || '')}`;
  const stripReasoning = providerId === 'nvidia' || REASONING_DETAILS_REFUSED.has(endpointKey);
  const stripReasoningContent = providerId === 'openai' || REASONING_CONTENT_REFUSED.has(endpointKey);
  let currentMessages = withTypedToolCalls(messages);
  if (stripReasoning) currentMessages = currentMessages.map(withoutReasoningDetails);
  if (stripReasoningContent) currentMessages = currentMessages.map(withoutReasoningContent);

  const openaiReasoner = providerId === 'openai' && registryDialect('openai', String(settings.model || '')) === 'openai';
  const completionPolicy = resolveOpenAiCompletionPolicy({ providerId, settings, custom, openaiReasoner });
  const payload: JsonObject = {
    model: settings.model,
    messages: currentMessages,
    tools: openaiTools,
    tool_choice: toolChoice === 'none' ? 'none' : 'auto',
    stream: true
  };
  if (completionPolicy.temperature !== undefined) payload.temperature = completionPolicy.temperature;
  if (completionPolicy.maxTokens !== undefined) payload.max_tokens = completionPolicy.maxTokens;
  if (completionPolicy.maxCompletionTokens !== undefined) payload.max_completion_tokens = completionPolicy.maxCompletionTokens;

  const apiKey = getApiKey(settings, providerId);
  const headers: RequestHeaders = { 'Content-Type': 'application/json' };
  if (custom?.keyMode !== 'none') headers.Authorization = `Bearer ${apiKey}`;
  const watch = watchFetch({
    apiKey: custom?.keyMode === 'none' ? '' : apiKey,
    keepReply: true,
    refuseForeignRedirects: endpointOriginOf(url) || undefined
  });
  const post = (body: JsonObject) => watch.fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal
  });

  const effortSettings = { ...settings, provider: providerId };
  let current: CallEffort | null = effort;
  let response: Response;
  let sent: ToolReply['effortSent'] = null;
  let strippedByRetry = false;
  let strippedContentByRetry = false;
  let effortAttempts = 0;
  for (;;) {
    const patch = current ? openaiEffortPatch(providerId, current, openaiReasoner) : null;
    const fields = patch ? patch.set : {};
    sent = current && Object.keys(fields).length
      ? { dialect: current.support.dialect, level: current.level, source: current.support.source, fields }
      : null;
    response = await post(patch ? applyEffortPatch(payload, patch) : payload);
    if (response.ok) break;
    const text = watch.body() ?? await response.clone().text();
    const hasReasoningDetails = currentMessages.some((m) => 'reasoning_details' in m);
    if ((response.status === 400 || response.status === 422) && hasReasoningDetails && !strippedByRetry && /reasoning_details/i.test(text)) {
      REASONING_DETAILS_REFUSED.add(endpointKey);
      strippedByRetry = true;
      currentMessages = currentMessages.map(withoutReasoningDetails);
      payload.messages = currentMessages;
      continue;
    }
    const hasReasoningContent = currentMessages.some((m) => 'reasoning_content' in m);
    if ((response.status === 400 || response.status === 422) && hasReasoningContent && !strippedContentByRetry && /reasoning_content/i.test(text)) {
      REASONING_CONTENT_REFUSED.add(endpointKey);
      strippedContentByRetry = true;
      currentMessages = currentMessages.map(withoutReasoningContent);
      payload.messages = currentMessages;
      continue;
    }
    if (!sent || !patch || !current || effortAttempts >= 2) break;
    if (!refusedEffortField(response.status, text, fields, Boolean(patch.minMaxTokens || patch.maxTokensField))) break;
    if (effortAttempts === 0 && learnValuesFromError(effortSettings, current.support.dialect, text, sentValueOf(fields))) {
      current = { support: effortSupportOf(effortSettings), level: current.level };
      effortAttempts++;
      if (current.support.dialect !== 'none') continue;
    }
    rememberRefused(effortSettings);
    current = null;
    effortAttempts++;
  }

  if (!response.ok) {
    const rawBody = watch.body() ?? scrubKey(await response.text(), apiKey);
    const error = Object.assign(new Error(rawBody), { status: response.status, headers: response.headers, rawBody });
    const context = { baseUrl, apiKey, rawBody };
    const protocol: 'openai' | 'anthropic' = custom?.protocol === 'anthropic' ? 'anthropic' : 'openai';
    const customContext = { ...context, providerLabel: custom?.displayName || providerId, protocol };
    const chatProvider = isChatProvider(providerId) ? providerId : 'openai_compatible';
    const inner = custom
      ? describeCustomFailure(error, customContext)
      : providerId === 'agent_router'
        ? describeAgentRouterFailure(error, { rawBody, apiKey })
        : describeFailure(chatProvider, error, context);
    throw new ProviderError(
      custom
        ? wrapCustomFailure(inner, customContext)
        : providerId === 'agent_router'
          ? wrapAgentRouterFailure(inner)
          : wrapFailure(chatProvider, inner, context),
      { status: response.status, kind: classifyProviderFailure(error).kind, retryAfterMs: retryAfterOf(error), issue: providerIssue(response.status, rawBody) }
    );
  }

  const parsed = await readOpenAiStream(response, onActivity, onStage);
  watch.recordBody(parsed.raw, response.status);
  const reasoning = parsed.reasoning;
  const reasoningDetails = parsed.reasoningDetails;
  const usage = parsed.usage;
  const finish = finishReasonFields(parsed.finishReason);

  if (parsed.toolCalls.length > 0) {
    const reply: ToolReply = {
      tool_calls: parsed.toolCalls,
      reasoning,
      reasoningDetails,
      effortSent: sent,
      ...finish
    };
    if (parsed.model) reply.resolvedModel = parsed.model;
    if (parsed.content) reply.text = parsed.content;
    if (usage) reply.usage = usage;
    return reply;
  }

  const reply: ToolReply = { text: parsed.content || '', reasoning, reasoningDetails, effortSent: sent, ...finish };
  if (parsed.model) reply.resolvedModel = parsed.model;
  if (usage) reply.usage = usage;
  return reply;
}

const DEFAULT_TOOL_BASE_URLS = new Map<string, string>([
  ['openai', 'https://api.openai.com/v1'],
  ['openrouter', 'https://openrouter.ai/api/v1'],
  ['groq', 'https://api.groq.com/openai/v1'],
  ['nvidia', NVIDIA_BASE_URL],
  ['agent_router', 'https://agentrouter.org/v1'],
  ['anthropic', 'https://api.anthropic.com/v1']
]);

export function toolBaseUrlOf(settings: LlmSettings, provider: string): string {
  const custom = settings.customProviders?.[provider];
  if (custom) return normalizeCustomOpenaiBase(custom.baseUrl);
  const configured = baseUrlOf(settings) || (settings.providerConfigs?.[provider]?.baseUrl || '').trim();
  if (provider === 'nvidia') return normalizeNvidiaBaseUrl(configured);
  if (configured) return withV1(configured);
  return DEFAULT_TOOL_BASE_URLS.get(provider) || 'https://api.openai.com/v1';
}

export function withTypedToolCalls(messages: ReadonlyArray<LlmMessage>): Array<TypedToolMessage> {
  return (messages || []).map((message): TypedToolMessage => {
    const cleaned: TypedToolMessage = {};
    if (message.role !== undefined) cleaned.role = message.role;
    if (message.content !== undefined) cleaned.content = message.content;
    if (message.tool_call_id !== undefined) cleaned.tool_call_id = message.tool_call_id;
    if (message.images !== undefined) cleaned.images = message.images;
    if (Array.isArray(message.reasoning_details)) cleaned.reasoning_details = toJsonArray(message.reasoning_details);
    if (message.role === 'assistant' && typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0 && !(Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0)) {
      cleaned.reasoning_content = message.reasoning_content;
    }
    if (Array.isArray(message.tool_calls)) {
      cleaned.tool_calls = message.tool_calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.function?.name,
          arguments: typeof call.function?.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call.function?.arguments ?? {})
        }
      }));
    }
    return cleaned;
  });
}

export function toPromptTurns(messages: ReadonlyArray<LlmMessage>): PromptTurnsResult {
  const system: Array<string> = [];
  const turns: Array<ChatTurn> = [];
  const names = new Map<string, string>();
  const textOf = (content: LlmMessage['content']): string => Array.isArray(content)
    ? content.map((block) => (block?.type === 'text' ? (block.text ?? '') : '[a picture of the page, not shown to this model]')).join('\n\n')
    : String(content ?? '');
  for (const message of messages || []) {
    if (message?.role === 'system') {
      system.push(textOf(message.content));
    } else if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const said = message.tool_calls.map((call) => {
        if (call.id && call.function?.name) names.set(call.id, call.function.name);
        const args = typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {});
        return `\`\`\`json\n{"name": ${JSON.stringify(call.function?.name)}, "arguments": ${args || '{}'}}\n\`\`\``;
      });
      turns.push({ role: 'assistant', content: said.join('\n') });
    } else if (message?.role === 'tool') {
      turns.push({ role: 'user', content: `Result of ${names.get(message.tool_call_id || '') || 'the tool'}:\n${textOf(message.content)}` });
    } else if (message?.role === 'assistant') {
      turns.push({ role: 'assistant', content: textOf(message.content) });
    } else {
      turns.push({ role: 'user', content: textOf(message?.content) });
    }
  }
  return { systemPrompt: system.join('\n\n'), turns };
}

async function callWithPromptEngineering(
  settings: LlmSettings,
  messages: Array<LlmMessage>,
  tools: Array<ToolDefinition> | undefined,
  signal: AbortSignal,
  thinkingConfig?: CompletionOptions['thinkingConfig'],
  onActivity?: () => void
): Promise<ToolReply> {
  const toolDescriptions = (tools || []).map((t) =>
    `${t.name}: ${t.description}\nArgs: ${JSON.stringify(t.inputSchema)}`
  ).join('\n\n') || '';

  const { systemPrompt, turns } = toPromptTurns(messages);
  turns.push({
    role: 'user',
    content: `Available tools:\n${toolDescriptions}\n\nReply with a tool call in this format:\n\`\`\`json\n{"name": "tool_name", "arguments": {...}}\n\`\`\``
  });

  let usage: TokenUsage | undefined;
  const text = await callProvider(providerOf(settings), settings, turns, systemPrompt, { signal, thinkingConfig, onActivity, onUsage: (u) => { usage = u; } });

  const allowedTools = (tools || []).map((t) => String(t.name || '')).filter(Boolean);
  const toolCall = parseToolCallFromText(text, allowedTools.length ? allowedTools : undefined);
  if (toolCall) {
    const reply: ToolReply = {
      tool_calls: [{ id: `call_${Date.now()}`, function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments ?? {}) } }]
    };
    if (usage) reply.usage = usage;
    return reply;
  }

  const reply: ToolReply = { text };
  if (usage) reply.usage = usage;
  return reply;
}

export function parseToolCallFromText(text: string, allowedTools?: ReadonlyArray<string>): ParsedToolCall | null {
  const allowed = allowedTools ? new Set(allowedTools) : null;
  const matches = String(text || '').matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g);
  for (const match of matches) {
    try {
      const parsed: unknown = JSON.parse(match[1]);
      if (!isJsonObject(parsed)) continue;
      if (typeof parsed.name !== 'string' || !parsed.name) continue;
      if (allowed && !allowed.has(parsed.name)) continue;
      if (parsed.arguments !== undefined && !isJsonObject(parsed.arguments)) {
        continue;
      }
      return { name: parsed.name, arguments: parsed.arguments ?? {} };
    } catch {
      Logger.debug('ApiClients', '[TOOL_PARSE] Skipping malformed JSON candidate block');
    }
  }
  return null;
}
