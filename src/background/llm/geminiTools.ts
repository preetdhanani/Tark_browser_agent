import { isJsonObject, readJsonString } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { ProviderError, classifyProviderFailure, describeFailure, retryAfterOf, scrubKey, wrapFailure } from './errors.ts';
import { normalizeFinishReason } from './completionPolicy.ts';
import type { NormalizedFinishReason } from './completionPolicy.ts';
import { refusedEffortField, rememberRefused } from './effort.ts';
import type { EffortLevel, EffortSupport } from './effort.ts';
import { assertSecureEndpointTransport, watchFetch } from './factory.ts';
import { DEFAULT_MAX_TOKENS, baseUrlOf, endpointOriginOf, getApiKey, maxTokensOf } from './settings.ts';
import { readGeminiStream } from './stream.ts';
import type { StreamStage, StreamToolCall } from './stream.ts';
import type { CompletionOptions, LlmSettings, TokenUsage } from './types.ts';

interface ContentPart {
  type?: string;
  text?: string;
  image_url?: { url?: string };
}

type MessageContent = string | Array<ContentPart> | null | undefined;

interface ToolCallInput {
  id?: string;
  function?: { name?: string; arguments?: string | JsonObject };
  thoughtSignature?: string;
}

interface ToolMessage {
  role?: string;
  content?: MessageContent;
  tool_calls?: Array<ToolCallInput>;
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

interface EffortSentInfo {
  dialect: string;
  level: EffortLevel;
  source: string;
  fields: JsonObject;
}

interface GeminiToolResult {
  text?: string;
  tool_calls?: Array<StreamToolCall>;
  reasoning?: string;
  effortSent?: EffortSentInfo | null;
  usage?: TokenUsage;
  finishReason?: NormalizedFinishReason;
  rawFinishReason?: string;
}

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: JsonObject }; thoughtSignature?: string }
  | { functionResponse: { name: string; response: { result: string } } };

interface GeminiContent {
  role: 'user' | 'model';
  parts: Array<GeminiPart>;
}

export interface GeminiContentsPayload {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<GeminiContent>;
}

interface GeminiToolDeclaration {
  name: string;
  description: string;
  parameters: JsonObject;
}

interface GeminiGenerationConfig {
  temperature: number;
  maxOutputTokens: number;
  thinkingConfig?: CompletionOptions['thinkingConfig'];
}

interface GeminiToolsRequestBody {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<GeminiContent>;
  tools?: Array<{ functionDeclarations: Array<GeminiToolDeclaration> }>;
  toolConfig?: { functionCallingConfig: { mode: 'NONE' | 'AUTO' } };
  generationConfig: GeminiGenerationConfig;
}

function toThinkingConfigJson(cfg: NonNullable<CompletionOptions['thinkingConfig']>): JsonObject {
  const out: JsonObject = {};
  if (cfg.thinkingBudget !== undefined) out.thinkingBudget = cfg.thinkingBudget;
  if (cfg.thinkingLevel !== undefined) out.thinkingLevel = cfg.thinkingLevel;
  return out;
}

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

function textOnlyOf(content: MessageContent): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text')
    .map((b) => String(b.text || ''))
    .join('\n\n');
}

function toGeminiParts(content: MessageContent): Array<GeminiPart> {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: Array<GeminiPart> = [];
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

export function sanitizeGeminiSchema(schema: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(schema || {})) {
    if (key === 'additionalProperties' || key === '$schema') continue;
    if (key === 'properties' && isJsonObject(value)) {
      const props: JsonObject = {};
      for (const [pKey, pVal] of Object.entries(value)) {
        props[pKey] = isJsonObject(pVal) ? sanitizeGeminiSchema(pVal) : pVal;
      }
      out.properties = props;
    } else if (key === 'items' && isJsonObject(value)) {
      out.items = sanitizeGeminiSchema(value);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map((item): JsonValue => (isJsonObject(item) ? sanitizeGeminiSchema(item) : item));
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function toGeminiContentsPayload(messages: Array<ToolMessage>): GeminiContentsPayload {
  const systemParts: Array<string> = [];
  const contents: Array<GeminiContent> = [];
  const callNames = new Map<string, string>();

  const pushUserParts = (parts: Array<GeminiPart>) => {
    if (parts.length === 0) return;
    const prev = contents.at(-1);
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
        const fnCall = {
          name: tc.function.name,
          args: parseJsonObject(tc.function.arguments)
        };
        parts.push(
          tc.thoughtSignature
            ? { functionCall: fnCall, thoughtSignature: tc.thoughtSignature }
            : { functionCall: fnCall }
        );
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
  const out: GeminiContentsPayload = { contents };
  if (systemText) out.systemInstruction = { parts: [{ text: systemText }] };
  return out;
}

export async function callGeminiWithTools(
  settings: LlmSettings,
  messages: Array<ToolMessage>,
  tools: Array<ToolDefLike> | undefined,
  toolChoice: 'auto' | 'none',
  signal: AbortSignal,
  effort: EffortContext | null,
  thinkingConfig: CompletionOptions['thinkingConfig'] | undefined,
  onActivity?: () => void,
  onStage?: (stage: StreamStage) => void
): Promise<GeminiToolResult> {
  const apiKey = getApiKey(settings, 'gemini');
  const configuredBase = (baseUrlOf(settings) || settings.providerConfigs?.gemini?.baseUrl || '').trim().replace(/\/+$/, '');
  const base = configuredBase || 'https://generativelanguage.googleapis.com/v1beta';
  const modelName = settings.model || 'gemini-1.5-flash';
  const url = `${base}/models/${modelName}:streamGenerateContent?alt=sse`;

  assertSecureEndpointTransport(url, apiKey, 'gemini');

  const declarations: Array<GeminiToolDeclaration> = (tools || []).map((t) => ({
    name: t.name,
    description: t.description || '',
    parameters: sanitizeGeminiSchema(t.inputSchema)
  }));

  const { systemInstruction, contents } = toGeminiContentsPayload(messages);
  const maxOutputTokens = maxTokensOf(settings) || DEFAULT_MAX_TOKENS;

  const buildBody = (cfg: CompletionOptions['thinkingConfig'] | undefined): GeminiToolsRequestBody => {
    const generationConfig: GeminiGenerationConfig = {
      temperature: settings.temperature ?? 0.1,
      maxOutputTokens
    };
    if (cfg) generationConfig.thinkingConfig = cfg;
    const body: GeminiToolsRequestBody = { contents, generationConfig };
    if (systemInstruction) body.systemInstruction = systemInstruction;
    if (declarations.length) {
      body.tools = [{ functionDeclarations: declarations }];
      body.toolConfig = { functionCallingConfig: { mode: toolChoice === 'none' ? 'NONE' : 'AUTO' } };
    }
    return body;
  };

  const watch = watchFetch({
    apiKey,
    keepReply: true,
    refuseForeignRedirects: endpointOriginOf(url) || undefined
  });

  let sent: GeminiToolResult['effortSent'] = thinkingConfig && effort
    ? {
        dialect: effort.support.dialect,
        level: effort.level,
        source: effort.support.source,
        fields: { thinkingConfig: toThinkingConfigJson(thinkingConfig) }
      }
    : null;
  let response = await watch.fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(buildBody(thinkingConfig)),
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
      const parsedErr: unknown = JSON.parse(rawBody);
      const errObj = isJsonObject(parsedErr) && isJsonObject(parsedErr.error) ? parsedErr.error : null;
      const errMsg = errObj ? readJsonString(errObj, 'message') : undefined;
      if (errMsg) message = scrubKey(errMsg, apiKey);
    } catch {
      Logger.debug('ApiClients', '[GEMINI] Error response body was not JSON');
    }
    const error = Object.assign(new Error(message), { status: response.status, headers: response.headers, rawBody });
    const inner = describeFailure('gemini', error, { baseUrl: base, apiKey, rawBody });
    throw new ProviderError(wrapFailure('gemini', inner, { baseUrl: base, apiKey, rawBody }), {
      status: response.status,
      kind: classifyProviderFailure(error).kind,
      retryAfterMs: retryAfterOf(error)
    });
  }

  const parsed = await readGeminiStream(response, onActivity, onStage);
  watch.recordBody(parsed.raw, response.status);
  const usage = parsed.usage;
  const finish: Pick<GeminiToolResult, 'finishReason' | 'rawFinishReason'> = {};
  if (parsed.finishReason !== undefined) {
    finish.finishReason = normalizeFinishReason(parsed.finishReason);
    finish.rawFinishReason = parsed.finishReason;
  }

  if (parsed.toolCalls.length > 0) {
    const result: GeminiToolResult = {
      tool_calls: parsed.toolCalls,
      effortSent: sent,
      ...finish
    };
    if (parsed.text) result.text = parsed.text;
    if (parsed.thinking) result.reasoning = parsed.thinking;
    if (usage) result.usage = usage;
    return result;
  }

  const result: GeminiToolResult = {
    text: parsed.text || '',
    effortSent: sent,
    ...finish
  };
  if (parsed.thinking) result.reasoning = parsed.thinking;
  if (usage) result.usage = usage;
  return result;
}
