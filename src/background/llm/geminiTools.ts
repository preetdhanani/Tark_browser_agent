import { ProviderError, classifyProviderFailure, describeFailure, retryAfterOf, scrubKey, wrapFailure } from './errors.ts';
import { refusedEffortField, rememberRefused } from './effort.ts';
import type { EffortLevel, EffortSupport } from './effort.ts';
import { assertSecureEndpointTransport, watchFetch } from './factory.ts';
import { DEFAULT_MAX_TOKENS, baseUrlOf, endpointOriginOf, getApiKey, maxTokensOf } from './settings.ts';
import { readGeminiStream } from './stream.ts';
import type { CompletionOptions, LlmSettings, TokenUsage } from './types.ts';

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

interface GeminiToolResult {
  text?: string;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  reasoning?: string;
  effortSent?: { dialect: string; level: EffortLevel; source: string; fields: Record<string, unknown> } | null;
  usage?: TokenUsage;
}

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: JsonObject } }
  | { functionResponse: { name: string; response: { result: string } } };

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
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

function textOnlyOf(content: MessageContent): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text')
    .map((b) => String(b.text || ''))
    .join('\n\n');
}

function toGeminiParts(content: MessageContent): GeminiPart[] {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: GeminiPart[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push({ text: block.text });
    } else if (block.type === 'image_url' && typeof block.image_url?.url === 'string') {
      const match = /^data:([^;,]+);base64,(.+)$/i.exec(block.image_url.url);
      if (match) {
        parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
    }
  }
  return parts;
}

function isPlainRecord(val: JsonValue | undefined): val is JsonObject {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function sanitizeGeminiSchema(schema: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(schema || {})) {
    if (key === 'additionalProperties' || key === '$schema') continue;
    if (key === 'properties' && isPlainRecord(value)) {
      const props: JsonObject = {};
      for (const [pKey, pVal] of Object.entries(value)) {
        props[pKey] = isPlainRecord(pVal) ? sanitizeGeminiSchema(pVal) : pVal;
      }
      out.properties = props;
    } else if (key === 'items' && isPlainRecord(value)) {
      out.items = sanitizeGeminiSchema(value);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map((item) => (isPlainRecord(item) ? sanitizeGeminiSchema(item) : item));
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function toGeminiContentsPayload(messages: ToolMessage[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: GeminiContent[];
} {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];
  const callNames = new Map<string, string>();

  const pushUserParts = (parts: GeminiPart[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === 'user') {
      prev.parts.push(...parts);
    } else {
      contents.push({ role: 'user', parts: [...parts] });
    }
  };

  for (const msg of messages || []) {
    const role = msg?.role;
    if (role === 'system') {
      const text = textOnlyOf(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'assistant') {
      const parts = toGeminiParts(msg.content);
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (const tc of calls) {
        if (!tc?.function?.name) continue;
        if (tc.id) callNames.set(tc.id, tc.function.name);
        parts.push({
          functionCall: {
            name: tc.function.name,
            args: parseJsonObject(tc.function.arguments)
          }
        });
      }
      if (parts.length === 0) parts.push({ text: '' });
      contents.push({ role: 'model', parts });
      continue;
    }
    if (role === 'tool') {
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
      const name = callNames.get(callId) || 'tool';
      pushUserParts([{
        functionResponse: {
          name,
          response: { result: textOnlyOf(msg.content) }
        }
      }]);
      continue;
    }
    const userParts = toGeminiParts(msg?.content);
    if (userParts.length > 0) pushUserParts(userParts);
    else if (typeof msg?.content === 'string') pushUserParts([{ text: msg.content }]);
  }

  const systemText = systemParts.join('\n\n');
  return {
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents
  };
}

export async function callGeminiWithTools(
  settings: LlmSettings,
  messages: ToolMessage[],
  tools: ToolDefLike[] | undefined,
  toolChoice: 'auto' | 'none',
  signal: AbortSignal,
  effort: EffortContext | null,
  thinkingConfig: CompletionOptions['thinkingConfig'] | undefined,
  onActivity?: () => void
): Promise<GeminiToolResult> {
  const apiKey = getApiKey(settings, 'gemini');
  const configuredBase = (baseUrlOf(settings) || settings.providerConfigs?.gemini?.baseUrl || '').trim().replace(/\/+$/, '');
  const base = configuredBase || 'https://generativelanguage.googleapis.com/v1beta';
  const modelName = settings.model || 'gemini-1.5-flash';
  const url = `${base}/models/${modelName}:streamGenerateContent?alt=sse`;

  assertSecureEndpointTransport(url, apiKey, 'gemini');

  const declarations = (tools || []).map((t) => ({
    name: t.name,
    description: t.description || '',
    parameters: sanitizeGeminiSchema(t.inputSchema)
  }));

  const { systemInstruction, contents } = toGeminiContentsPayload(messages);
  const maxOutputTokens = maxTokensOf(settings) || DEFAULT_MAX_TOKENS;

  const buildBody = (cfg: CompletionOptions['thinkingConfig'] | undefined) => ({
    ...(systemInstruction ? { systemInstruction } : {}),
    contents,
    ...(declarations.length
      ? {
          tools: [{ functionDeclarations: declarations }],
          toolConfig: { functionCallingConfig: { mode: toolChoice === 'none' ? 'NONE' : 'AUTO' } }
        }
      : {}),
    generationConfig: {
      temperature: settings.temperature ?? 0.1,
      maxOutputTokens,
      ...(cfg ? { thinkingConfig: cfg } : {})
    }
  });

  const watch = watchFetch({
    apiKey,
    keepReply: true,
    refuseForeignRedirects: endpointOriginOf(url) || undefined
  });

  let activeCfg = thinkingConfig;
  let sent: GeminiToolResult['effortSent'] = activeCfg && effort
    ? { dialect: effort.support.dialect, level: effort.level, source: effort.support.source, fields: { thinkingConfig: activeCfg } }
    : null;
  let response = await watch.fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(buildBody(activeCfg)),
    signal
  });

  if (!response.ok && sent && !signal.aborted) {
    const rawErr = watch.body() ?? await response.clone().text();
    if (refusedEffortField(response.status, rawErr, {
      thinkingConfig: 1,
      thinkingBudget: 1,
      thinkingLevel: 1,
      thinking_config: 1,
      thinking_budget: 1,
      thinking_level: 1,
      thinking: 1
    })) {
      rememberRefused({ ...settings, provider: 'gemini' });
      activeCfg = undefined;
      sent = null;
      response = await watch.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(buildBody(undefined)),
        signal
      });
    }
  }

  if (!response.ok) {
    const rawBody = watch.body() ?? scrubKey(await response.text(), apiKey);
    let message = rawBody;
    try {
      const parsedErr = JSON.parse(rawBody);
      if (parsedErr?.error?.message) message = scrubKey(parsedErr.error.message, apiKey);
    } catch {
      void 0;
    }
    const error = Object.assign(new Error(message), { status: response.status, headers: response.headers, rawBody });
    const inner = describeFailure('gemini', error, { baseUrl: base, apiKey, rawBody });
    throw new ProviderError(wrapFailure('gemini', inner, { baseUrl: base, apiKey, rawBody }), {
      status: response.status,
      kind: classifyProviderFailure(error).kind,
      retryAfterMs: retryAfterOf(error)
    });
  }

  const parsed = await readGeminiStream(response, onActivity);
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
