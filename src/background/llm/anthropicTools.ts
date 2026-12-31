import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject } from '../../shared/json.ts';
import { ProviderError, classifyProviderFailure, describeCustomFailure, describeFailure, retryAfterOf, scrubKey, wrapCustomFailure, wrapFailure } from './errors.ts';
import { normalizeFinishReason } from './completionPolicy.ts';
import type { NormalizedFinishReason } from './completionPolicy.ts';
import { NO_PATCH, applyEffortPatch, effortPatch, effortSupportOf, learnValuesFromError, refusedEffortField, rememberRefused } from './effort.ts';
import type { EffortLevel, EffortPatch, EffortSupport } from './effort.ts';
import { assertSecureCustomTransport, assertSecureEndpointTransport, watchFetch } from './factory.ts';
import { DEFAULT_MAX_TOKENS, baseUrlOf, endpointOriginOf, getApiKey, maxTokensOf, normalizeCustomAnthropicBase } from './settings.ts';
import { readAnthropicStream } from './stream.ts';
import type { AnthropicThinkingBlock, StreamStage } from './stream.ts';
import type { LlmSettings, TokenUsage } from './types.ts';

export interface ContentPart {
  type?: string;
  text?: string;
  image_url?: { url?: string };
}

export type MessageContent = string | Array<ContentPart> | null | undefined;

export interface ToolCallInput {
  id?: string;
  function?: { name?: string; arguments?: string | JsonObject };
}

export interface ToolMessage {
  role?: string;
  content?: MessageContent;
  tool_calls?: Array<ToolCallInput>;
  tool_call_id?: string;
  thinkingBlocks?: Array<AnthropicThinkingBlock>;
}

export interface ToolDefLike {
  name: string;
  description?: string;
  inputSchema: JsonObject;
}

interface EffortContext {
  support: EffortSupport;
  level: EffortLevel;
}

export interface EffortSentInfo {
  dialect: string;
  level: EffortLevel;
  source: string;
  fields: JsonObject;
}

export interface AnthropicToolResult {
  text?: string;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  reasoning?: string;
  thinkingBlocks?: Array<AnthropicThinkingBlock>;
  effortSent?: EffortSentInfo | null;
  usage?: TokenUsage;
  finishReason?: NormalizedFinishReason;
  rawFinishReason?: string;
}

type AnthropicBlock =
  | AnthropicThinkingBlock
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
  | { type: 'tool_use'; id: string; name: string; input: JsonObject }
  | { type: 'tool_result'; tool_use_id: string; content: string | Array<AnthropicBlock> };

type AnthropicTurn = {
  role: 'user' | 'assistant';
  content: string | Array<AnthropicBlock>;
};

export interface AnthropicMessagesPayload {
  system?: string;
  messages: Array<AnthropicTurn>;
}

interface AnthropicHeaders {
  [name: string]: string;
}

type AnthropicCacheControl = { type: 'ephemeral' };

type AnthropicToolPayload = {
  name: string;
  description: string;
  input_schema: JsonObject;
  cache_control?: AnthropicCacheControl;
};

function parseJsonObject(raw: string | JsonObject | undefined): JsonObject {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function contentTextOf(content: MessageContent): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text')
    .map((b) => String(b.text || ''))
    .join('\n\n');
}

function toAnthropicBlocks(content: MessageContent): Array<AnthropicBlock> {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: Array<AnthropicBlock> = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string' && part.text) {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
      const url = part.image_url.url;
      const match = /^data:([^;,]+);base64,(.+)$/i.exec(url);
      if (match) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } });
      } else {
        blocks.push({ type: 'image', source: { type: 'url', url } });
      }
    }
  }
  return blocks;
}

function pushUserBlocks(turns: Array<AnthropicTurn>, blocks: Array<AnthropicBlock>): void {
  if (blocks.length === 0) return;
  const last = turns.at(-1);
  if (last && last.role === 'user') {
    const textBlock: AnthropicBlock = { type: 'text', text: typeof last.content === 'string' ? last.content : '' };
    const existing: Array<AnthropicBlock> = typeof last.content === 'string'
      ? (last.content ? [textBlock] : [])
      : last.content;
    last.content = [...existing, ...blocks];
    return;
  }
  turns.push({ role: 'user', content: blocks });
}

export function toAnthropicMessagesPayload(messages: Array<ToolMessage>): AnthropicMessagesPayload {
  const systemParts: Array<string> = [];
  const turns: Array<AnthropicTurn> = [];

  for (const msg of messages || []) {
    const role = msg?.role;
    if (role === 'system') {
      const text = contentTextOf(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'assistant') {
      const thinking = Array.isArray(msg.thinkingBlocks)
        ? msg.thinkingBlocks.filter((b) => b && (b.type === 'redacted_thinking' ? typeof b.data === 'string' && b.data.length > 0 : b.type === 'thinking' && typeof b.signature === 'string' && b.signature.length > 0))
        : [];
      const blocks: Array<AnthropicBlock> = [...thinking, ...toAnthropicBlocks(msg.content)];
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (let i = 0; i < calls.length; i++) {
        const tc = calls[i];
        if (!tc?.function?.name) continue;
        blocks.push({
          type: 'tool_use',
          id: tc.id || `toolu_${i}`,
          name: tc.function.name,
          input: parseJsonObject(tc.function.arguments)
        });
      }
      turns.push({
        role: 'assistant',
        content: blocks.length ? blocks : [{ type: 'text', text: '' }]
      });
      continue;
    }
    if (role === 'tool') {
      const id = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
      const resultContent = typeof msg.content === 'string'
        ? msg.content
        : toAnthropicBlocks(msg.content);
      pushUserBlocks(turns, [{ type: 'tool_result', tool_use_id: id, content: resultContent }]);
      continue;
    }
    const userBlocks = toAnthropicBlocks(msg?.content);
    if (userBlocks.length > 0) {
      pushUserBlocks(turns, userBlocks);
    } else if (typeof msg?.content === 'string') {
      pushUserBlocks(turns, [{ type: 'text', text: msg.content }]);
    }
  }

  const system = systemParts.join('\n\n');
  const out: AnthropicMessagesPayload = { messages: turns };
  if (system) out.system = system;
  return out;
}

function anthropicEffortPatch(effort: EffortContext): EffortPatch {
  if (effort.support.dialect !== 'anthropic-budget' && effort.support.dialect !== 'anthropic-adaptive') {
    return NO_PATCH;
  }
  return effortPatch(effort.support.dialect, effort.level, effort.support.values);
}

export async function callAnthropicWithTools(
  settings: LlmSettings,
  messages: Array<ToolMessage>,
  tools: Array<ToolDefLike> | undefined,
  toolChoice: 'auto' | 'none',
  providerId: string,
  signal: AbortSignal,
  effort: EffortContext | null,
  onActivity?: () => void,
  onStage?: (stage: StreamStage) => void
): Promise<AnthropicToolResult> {
  const custom = settings.customProviders?.[providerId];
  const apiKey = getApiKey(settings, providerId);
  const rawBase = custom
    ? custom.baseUrl
    : (baseUrlOf(settings) || settings.providerConfigs?.anthropic?.baseUrl || '').trim();
  const root = rawBase ? normalizeCustomAnthropicBase(rawBase) : 'https://api.anthropic.com';
  const url = `${root}/v1/messages`;

  if (custom) assertSecureCustomTransport(custom, apiKey);
  else assertSecureEndpointTransport(url, apiKey, 'anthropic');

  const headers: AnthropicHeaders = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true'
  };
  if (custom?.keyMode !== 'none' && apiKey) {
    headers['x-api-key'] = apiKey;
  }

  const usePromptCache = !custom && root === 'https://api.anthropic.com';

  const anthropicTools: Array<AnthropicToolPayload> = (tools || []).map((t) => ({
    name: t.name,
    description: t.description || '',
    input_schema: t.inputSchema
  }));

  const { system, messages: anthropicMessages } = toAnthropicMessagesPayload(messages);
  const payload: JsonObject = {
    model: settings.model || 'claude-3-5-sonnet-20241022',
    messages: anthropicMessages,
    max_tokens: maxTokensOf(settings) || DEFAULT_MAX_TOKENS,
    temperature: settings.temperature ?? 0.1,
    stream: true
  };
  if (system) {
    payload.system = usePromptCache
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system;
  }
  if (anthropicTools.length) {
    const lastTool = anthropicTools.at(-1);
    if (usePromptCache && lastTool) lastTool.cache_control = { type: 'ephemeral' };
    payload.tools = anthropicTools;
    payload.tool_choice = { type: toolChoice === 'none' ? 'none' : 'auto' };
  }

  const watch = watchFetch({
    apiKey: custom?.keyMode === 'none' ? '' : apiKey,
    keepReply: true,
    refuseForeignRedirects: endpointOriginOf(url) || undefined
  });

  const effortSettings = { ...settings, provider: providerId };
  let current: EffortContext | null = effort;
  let sent: AnthropicToolResult['effortSent'] = null;
  let response: Response;

  for (let attempt = 0; ; attempt++) {
    const patch = current ? anthropicEffortPatch(current) : null;
    const fields = patch ? patch.set : {};
    sent = current && Object.keys(fields).length
      ? { dialect: current.support.dialect, level: current.level, source: current.support.source, fields }
      : null;
    const bodyToSend = patch && Object.keys(fields).length ? applyEffortPatch(payload, patch) : payload;
    response = await watch.fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyToSend),
      signal
    });
    if (response.ok || !sent || attempt >= 2) break;
    const text = watch.body() ?? await response.clone().text();
    if (!refusedEffortField(response.status, text, fields, Boolean(patch?.minMaxTokens || patch?.maxTokensField))) break;
    const sentEffort = isJsonObject(fields.output_config) && typeof fields.output_config.effort === 'string'
      ? fields.output_config.effort
      : '';
    if (attempt === 0 && sentEffort && current && learnValuesFromError(effortSettings, current.support.dialect, text, sentEffort)) {
      current = { support: effortSupportOf(effortSettings), level: current.level };
      if (current.support.dialect !== 'none') continue;
    }
    rememberRefused(effortSettings);
    current = null;
  }

  if (!response.ok) {
    const rawBody = watch.body() ?? scrubKey(await response.text(), apiKey);
    const error = Object.assign(new Error(rawBody), { status: response.status, headers: response.headers, rawBody });
    const context = { baseUrl: root, apiKey, rawBody };
    const proto = 'anthropic' as const;
    const customContext = { ...context, providerLabel: custom?.displayName || providerId, protocol: proto };
    const inner = custom
      ? describeCustomFailure(error, customContext)
      : describeFailure('anthropic', error, context);
    throw new ProviderError(
      custom ? wrapCustomFailure(inner, customContext) : wrapFailure('anthropic', inner, context),
      { status: response.status, kind: classifyProviderFailure(error).kind, retryAfterMs: retryAfterOf(error) }
    );
  }

  const parsed = await readAnthropicStream(response, onActivity, onStage);
  watch.recordBody(parsed.raw, response.status);
  const usage = parsed.usage;
  const finish: Pick<AnthropicToolResult, 'finishReason' | 'rawFinishReason'> = {};
  if (parsed.stopReason !== undefined) {
    finish.finishReason = normalizeFinishReason(parsed.stopReason);
    finish.rawFinishReason = parsed.stopReason;
  }

  if (parsed.toolCalls.length > 0) {
    const result: AnthropicToolResult = {
      tool_calls: parsed.toolCalls,
      effortSent: sent,
      ...finish
    };
    if (parsed.text) result.text = parsed.text;
    if (parsed.thinking) result.reasoning = parsed.thinking;
    if (parsed.thinkingBlocks?.length) result.thinkingBlocks = parsed.thinkingBlocks;
    if (usage) result.usage = usage;
    return result;
  }

  const result: AnthropicToolResult = {
    text: parsed.text || '',
    effortSent: sent,
    ...finish
  };
  if (parsed.thinking) result.reasoning = parsed.thinking;
  if (parsed.thinkingBlocks?.length) result.thinkingBlocks = parsed.thinkingBlocks;
  if (usage) result.usage = usage;
  return result;
}
