import { ProviderError, classifyProviderFailure, describeCustomFailure, describeFailure, retryAfterOf, scrubKey, wrapCustomFailure, wrapFailure } from './errors.ts';
import { NO_PATCH, applyEffortPatch, effortPatch, refusedEffortField, rememberRefused } from './effort.ts';
import type { EffortLevel, EffortPatch, EffortSupport } from './effort.ts';
import { assertSecureCustomTransport, assertSecureEndpointTransport, watchFetch } from './factory.ts';
import { DEFAULT_MAX_TOKENS, baseUrlOf, endpointOriginOf, getApiKey, maxTokensOf, normalizeCustomAnthropicBase } from './settings.ts';
import { readAnthropicStream } from './stream.ts';
import type { LlmSettings, TokenUsage } from './types.ts';

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];

interface JsonObject {
  [key: string]: JsonValue | undefined;
}

interface ContentPart {
  type?: string;
  text?: string;
  image_url?: { url?: string };
}

type MessageContent = string | ContentPart[] | null | undefined;

interface ToolCallInput {
  id?: string;
  function?: { name?: string; arguments?: string | JsonObject };
}

interface ToolMessage {
  role?: string;
  content?: MessageContent;
  tool_calls?: ToolCallInput[];
  tool_call_id?: string;
}

interface ToolDefLike {
  name: string;
  description?: string;
  inputSchema: JsonObject;
}

interface EffortContext {
  support: EffortSupport;
  level: EffortLevel;
}

interface AnthropicToolResult {
  text?: string;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  reasoning?: string;
  effortSent?: { dialect: string; level: EffortLevel; source: string; fields: Record<string, unknown> } | null;
  usage?: TokenUsage;
}

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
  | { type: 'tool_use'; id: string; name: string; input: JsonObject }
  | { type: 'tool_result'; tool_use_id: string; content: string | AnthropicBlock[] };

interface AnthropicTurn {
  role: 'user' | 'assistant';
  content: string | AnthropicBlock[];
}

function parseJsonObject(raw: string | JsonObject | undefined): JsonObject {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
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

function toAnthropicBlocks(content: MessageContent): AnthropicBlock[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: AnthropicBlock[] = [];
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

function pushUserBlocks(turns: AnthropicTurn[], blocks: AnthropicBlock[]): void {
  if (blocks.length === 0) return;
  const last = turns[turns.length - 1];
  if (last && last.role === 'user') {
    const textBlock: AnthropicBlock = { type: 'text', text: typeof last.content === 'string' ? last.content : '' };
    const existing: AnthropicBlock[] = typeof last.content === 'string'
      ? (last.content ? [textBlock] : [])
      : last.content;
    last.content = [...existing, ...blocks];
    return;
  }
  turns.push({ role: 'user', content: blocks });
}

export function toAnthropicMessagesPayload(messages: ToolMessage[]): {
  system?: string;
  messages: AnthropicTurn[];
} {
  const systemParts: string[] = [];
  const turns: AnthropicTurn[] = [];

  for (const msg of messages || []) {
    const role = msg?.role;
    if (role === 'system') {
      const text = contentTextOf(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'assistant') {
      const blocks = toAnthropicBlocks(msg.content);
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
  return {
    ...(system ? { system } : {}),
    messages: turns
  };
}

function anthropicEffortPatch(effort: EffortContext): EffortPatch {
  if (effort.support.dialect !== 'anthropic-budget' && effort.support.dialect !== 'anthropic-adaptive') {
    return NO_PATCH;
  }
  return effortPatch(effort.support.dialect, effort.level, effort.support.values);
}

export async function callAnthropicWithTools(
  settings: LlmSettings,
  messages: ToolMessage[],
  tools: ToolDefLike[] | undefined,
  toolChoice: 'auto' | 'none',
  providerId: string,
  signal: AbortSignal,
  effort: EffortContext | null,
  onActivity?: () => void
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

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true'
  };
  if (custom?.keyMode !== 'none' && apiKey) {
    headers['x-api-key'] = apiKey;
  }

  const anthropicTools = (tools || []).map((t) => ({
    name: t.name,
    description: t.description || '',
    input_schema: t.inputSchema
  }));

  const { system, messages: anthropicMessages } = toAnthropicMessagesPayload(messages);
  const payload = {
    model: settings.model || 'claude-3-5-sonnet-20241022',
    ...(system ? { system } : {}),
    messages: anthropicMessages,
    ...(anthropicTools.length ? { tools: anthropicTools, tool_choice: { type: toolChoice === 'none' ? 'none' : 'auto' } } : {}),
    max_tokens: maxTokensOf(settings) || DEFAULT_MAX_TOKENS,
    temperature: settings.temperature ?? 0.1,
    stream: true
  };

  const watch = watchFetch({
    apiKey: custom?.keyMode === 'none' ? '' : apiKey,
    keepReply: true,
    refuseForeignRedirects: endpointOriginOf(url) || undefined
  });

  const effortSettings = { ...settings, provider: providerId };
  let current: EffortContext | null = custom ? null : effort;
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
    if (response.ok || !sent || attempt >= 1) break;
    const text = watch.body() ?? await response.clone().text();
    if (!refusedEffortField(response.status, text, fields, Boolean(patch?.minMaxTokens || patch?.maxTokensField))) break;
    rememberRefused(effortSettings);
    current = null;
  }

  if (!response.ok) {
    const rawBody = watch.body() ?? scrubKey(await response.text(), apiKey);
    const error = Object.assign(new Error(rawBody), { status: response.status, headers: response.headers, rawBody });
    const context = { baseUrl: root, apiKey, rawBody };
    const proto: 'anthropic' = 'anthropic';
    const customContext = { ...context, providerLabel: custom?.displayName || providerId, protocol: proto };
    const inner = custom
      ? describeCustomFailure(error, customContext)
      : describeFailure('anthropic', error, context);
    throw new ProviderError(
      custom ? wrapCustomFailure(inner, customContext) : wrapFailure('anthropic', inner, context),
      { status: response.status, kind: classifyProviderFailure(error).kind, retryAfterMs: retryAfterOf(error) }
    );
  }

  const parsed = await readAnthropicStream(response, onActivity);
  watch.recordBody(parsed.raw, response.status);
  const usage = parsed.usage;

  if (parsed.toolCalls.length > 0) {
    return {
      tool_calls: parsed.toolCalls,
      ...(parsed.text ? { text: parsed.text } : {}),
      ...(parsed.thinking ? { reasoning: parsed.thinking } : {}),
      effortSent: sent,
      ...(usage ? { usage } : {})
    };
  }

  return {
    text: parsed.text || '',
    ...(parsed.thinking ? { reasoning: parsed.thinking } : {}),
    effortSent: sent,
    ...(usage ? { usage } : {})
  };
}
