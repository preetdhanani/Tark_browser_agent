import { isJsonObject, parseJsonObject, readJsonNumber, readJsonString } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { GEMINI_EMPTY_TEXT, UnreadableReplyError } from './errors.ts';
import { usageOfOllama, usageOfOpenAI } from './usage.ts';
import type { TokenUsage } from './types.ts';

export class OllamaParseError extends Error {
  readonly rawLine: string;
  constructor(message: string, rawLine: string) {
    super(message);
    this.name = 'OllamaParseError';
    this.rawLine = rawLine;
  }
}

export type StreamStage = 'thinking' | 'answering' | 'tool';

export interface StreamToolCall {
  id: string;
  function: { name: string; arguments: string };
  thoughtSignature?: string;
}

export interface OpenAiStreamResult {
  content: string;
  model?: string;
  reasoning?: string;
  reasoningDetails?: Array<JsonValue>;
  toolCalls: Array<StreamToolCall>;
  usage?: TokenUsage;
  finishReason?: string;
  raw: string;
}

export type AnthropicThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

export interface AnthropicStreamResult {
  text: string;
  thinking?: string;
  thinkingBlocks?: Array<AnthropicThinkingBlock>;
  toolCalls: Array<StreamToolCall>;
  usage?: TokenUsage;
  stopReason?: string;
  raw: string;
}

export interface GeminiStreamResult {
  text: string;
  thinking?: string;
  toolCalls: Array<StreamToolCall>;
  usage?: TokenUsage;
  finishReason?: string;
  raw: string;
}

export interface OllamaStreamResult {
  content: string;
  thinking: string;
  toolCalls: Array<StreamToolCall>;
  usage?: TokenUsage;
  doneReason?: string;
  promptEvalCount?: number;
  raw: string;
}

interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string;
  id?: string;
  name?: string;
  input?: JsonObject;
}

export function anthropicTextOf(blocks: Array<ContentBlock> | undefined): string {
  if (!Array.isArray(blocks)) return '';
  let out = '';
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') out += block.text;
  }
  return out;
}

function parseJsonObjects(raw: string): Array<JsonObject> | null {
  const parsed: unknown = JSON.parse(raw);
  if (isJsonObject(parsed)) return [parsed];
  if (!Array.isArray(parsed)) return null;
  const out: Array<JsonObject> = [];
  for (const item of parsed) {
    if (!isJsonObject(item)) return null;
    out.push(item);
  }
  return out;
}

async function readBodyChunks(
  response: Response,
  onText: (chunk: string) => void,
  touch?: () => void
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) {
    const full = await response.text();
    if (full) {
      touch?.();
      onText(full);
    }
    return;
  }
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        touch?.();
        const text = decoder.decode(value, { stream: true });
        if (text) onText(text);
      }
    }
    const tail = decoder.decode();
    if (tail) onText(tail);
  } finally {
    try {
      reader.releaseLock();
    } catch (releaseError) {
      Logger.debug('ApiClients', `[STREAM] Failed to release reader lock: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`);
    }
  }
}

async function readSseOrJson(
  response: Response,
  touch: (() => void) | undefined,
  onEvent: (payload: string) => void
): Promise<{ mode: 'sse' | 'json'; raw: string }> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  let mode: 'unknown' | 'sse' | 'json' = contentType.includes('text/event-stream')
    ? 'sse'
    : contentType.includes('application/json')
      ? 'json'
      : 'unknown';
  let raw = '';
  let lineBuf = '';
  let pendingData: Array<string> = [];

  const flushEvent = (eof: boolean) => {
    if (pendingData.length === 0) return;
    const payload = pendingData.join('\n').trim();
    pendingData = [];
    if (!payload || payload === '[DONE]') return;
    try {
      onEvent(payload);
    } catch (error) {
      if (error instanceof UnreadableReplyError) throw error;
      throw new Error(
        eof ? 'Provider returned a truncated SSE stream' : `Malformed SSE event: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  };

  const feedSse = (segment: string) => {
    lineBuf += segment;
    let idx = lineBuf.indexOf('\n');
    while (idx !== -1) {
      const line = lineBuf.slice(0, idx).replace(/\r$/, '');
      lineBuf = lineBuf.slice(idx + 1);
      if (line === '') {
        flushEvent(false);
      } else if (line.startsWith('data:')) {
        const val = line.slice(5);
        pendingData.push(val.startsWith(' ') ? val.slice(1) : val);
      }
      idx = lineBuf.indexOf('\n');
    }
  };

  await readBodyChunks(
    response,
    (chunk) => {
      raw += chunk;
      if (mode === 'sse') {
        feedSse(chunk);
        return;
      }
      if (mode === 'json') return;
      const trimmed = raw.trimStart();
      if (!trimmed) return;
      if (trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':')) {
        mode = 'sse';
        feedSse(raw);
      } else {
        mode = 'json';
      }
    },
    touch
  );

  if (mode === 'unknown') {
    const trimmed = raw.trim();
    if (!trimmed) mode = 'json';
    else if (trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':')) {
      mode = 'sse';
      feedSse(raw);
    } else {
      mode = 'json';
    }
  }

  if (mode === 'sse') {
    const trailing = lineBuf.replace(/\r$/, '').trim();
    if (trailing) {
      if (trailing.startsWith('data:')) {
        const val = trailing.slice(5);
        pendingData.push(val.startsWith(' ') ? val.slice(1) : val);
      } else if (!trailing.startsWith(':')) {
        throw new Error('Provider returned a truncated SSE stream');
      }
    }
    flushEvent(true);
  }

  return { mode, raw };
}

function parseJsonOrThrow(raw: string, status: number): JsonObject {
  let parsed: JsonObject | null;
  try {
    parsed = parseJsonObject(raw);
  } catch (error) {
    throw new UnreadableReplyError(status, new Error('Invalid JSON', { cause: error }));
  }
  if (!parsed) {
    throw new UnreadableReplyError(status, new Error('Not a chat reply'));
  }
  return parsed;
}

function textValueOfOpenAiContent(content: JsonValue | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const block of content) {
    if (isJsonObject(block) && block.type === 'text' && typeof block.text === 'string') {
      out += block.text;
    }
  }
  return out;
}

function readErrorMessage(err: JsonValue): string {
  if (typeof err === 'string') return err;
  if (isJsonObject(err)) {
    const msg = readJsonString(err, 'message');
    if (msg) return msg;
  }
  return JSON.stringify(err);
}

function readAnthropicContentBlocks(rawList: Array<JsonValue>): Array<ContentBlock> {
  const blocks: Array<ContentBlock> = [];
  for (const item of rawList) {
    if (!isJsonObject(item)) continue;
    const block: ContentBlock = {};
    const type = readJsonString(item, 'type');
    if (type !== undefined) block.type = type;
    const text = readJsonString(item, 'text');
    if (text !== undefined) block.text = text;
    const thinking = readJsonString(item, 'thinking');
    if (thinking !== undefined) block.thinking = thinking;
    const signature = readJsonString(item, 'signature');
    if (signature !== undefined) block.signature = signature;
    const data = readJsonString(item, 'data');
    if (data !== undefined) block.data = data;
    const id = readJsonString(item, 'id');
    if (id !== undefined) block.id = id;
    const name = readJsonString(item, 'name');
    if (name !== undefined) block.name = name;
    if (isJsonObject(item.input)) block.input = item.input;
    blocks.push(block);
  }
  return blocks;
}

export async function readOpenAiStream(response: Response, touch?: () => void, onStage?: (stage: StreamStage) => void): Promise<OpenAiStreamResult> {
  let content = '';
  let resolvedModel: string | undefined;
  let reasoning = '';
  const reasoningDetails: Array<JsonValue> = [];
  const toolMap = new Map<number, { id: string; name: string; arguments: string }>();
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  let hadEvent = false;
  let streamError: string | undefined;

  const { mode, raw } = await readSseOrJson(response, touch, (payload) => {
    const chunk = parseJsonObject(payload);
    hadEvent = true;
    if (!chunk) return;
    if (chunk.error) {
      streamError = readErrorMessage(chunk.error);
      return;
    }
    const chunkModel = readJsonString(chunk, 'model');
    if (chunkModel) resolvedModel = chunkModel;
    const chunkUsage = usageOfOpenAI(chunk);
    if (chunkUsage) usage = chunkUsage;
    const choice = Array.isArray(chunk.choices) && isJsonObject(chunk.choices[0]) ? chunk.choices[0] : null;
    if (!choice) return;
    const choiceFinish = readJsonString(choice, 'finish_reason');
    if (choiceFinish !== undefined) finishReason = choiceFinish;
    const delta = isJsonObject(choice.delta) ? choice.delta : (isJsonObject(choice.message) ? choice.message : null);
    if (!delta) return;
    let deltaText = '';
    if (typeof delta.content === 'string') deltaText = delta.content;
    else if (Array.isArray(delta.content)) deltaText = textValueOfOpenAiContent(delta.content);
    if (deltaText.length > 0) {
      content += deltaText;
      onStage?.('answering');
    }
    const thought = readJsonString(delta, 'reasoning_content') ?? readJsonString(delta, 'reasoning');
    if (thought && thought.length > 0) {
      reasoning += thought;
      onStage?.('thinking');
    }
    if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) {
      reasoningDetails.push(...delta.reasoning_details);
      onStage?.('thinking');
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      onStage?.('tool');
      for (let i = 0; i < delta.tool_calls.length; i++) {
        const tc = delta.tool_calls[i];
        if (!isJsonObject(tc)) continue;
        const idx = readJsonNumber(tc, 'index') ?? i;
        const entry = toolMap.get(idx) || { id: '', name: '', arguments: '' };
        const id = readJsonString(tc, 'id');
        if (id) entry.id = id;
        const fn = isJsonObject(tc.function) ? tc.function : null;
        if (fn) {
          const fnName = readJsonString(fn, 'name');
          if (fnName) entry.name += fnName;
          if (typeof fn.arguments === 'string') entry.arguments += fn.arguments;
          else if (isJsonObject(fn.arguments)) entry.arguments += JSON.stringify(fn.arguments);
        }
        toolMap.set(idx, entry);
      }
    }
  });

  if (streamError) throw new Error(streamError);

  if (mode === 'json') {
    const data = parseJsonOrThrow(raw, response.status);
    if (data.error || (!Array.isArray(data.choices) && !data.output)) {
      throw new UnreadableReplyError(response.status, new Error('Not a chat reply'));
    }
    const choice = Array.isArray(data.choices) && isJsonObject(data.choices[0]) ? data.choices[0] : null;
    if (!choice && !data.output) {
      throw new UnreadableReplyError(response.status, new Error('Not a chat reply'));
    }
    const msg = choice && isJsonObject(choice.message) ? choice.message : null;
    const firstOutput = Array.isArray(data.output) && isJsonObject(data.output[0]) ? data.output[0] : null;
    const firstContent = firstOutput && Array.isArray(firstOutput.content) && isJsonObject(firstOutput.content[0]) ? firstOutput.content[0] : null;
    const outputText = firstContent ? (readJsonString(firstContent, 'text') ?? '') : '';
    const msgContent = msg && msg.content !== undefined
      ? textValueOfOpenAiContent(msg.content)
      : (choice ? (readJsonString(choice, 'text') ?? outputText) : outputText);
    const thought = msg ? (readJsonString(msg, 'reasoning_content') ?? readJsonString(msg, 'reasoning')) : undefined;
    const toolCalls: Array<StreamToolCall> = [];
    if (msg && Array.isArray(msg.tool_calls)) {
      for (let i = 0; i < msg.tool_calls.length; i++) {
        const tc = msg.tool_calls[i];
        if (!isJsonObject(tc)) continue;
        const fn = isJsonObject(tc.function) ? tc.function : null;
        toolCalls.push({
          id: readJsonString(tc, 'id') || `call_${i}`,
          function: {
            name: (fn && readJsonString(fn, 'name')) || '',
            arguments: fn && typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn?.arguments ?? {})
          }
        });
      }
    }
    const result: OpenAiStreamResult = { content: msgContent, toolCalls, usage: usageOfOpenAI(data), raw };
    const dataModel = readJsonString(data, 'model');
    if (dataModel) result.model = dataModel;
    if (thought) result.reasoning = thought;
    if (msg && Array.isArray(msg.reasoning_details) && msg.reasoning_details.length) result.reasoningDetails = msg.reasoning_details;
    const choiceFinish = choice ? readJsonString(choice, 'finish_reason') : undefined;
    if (choiceFinish !== undefined) result.finishReason = choiceFinish;
    return result;
  }

  if (!hadEvent) {
    throw new UnreadableReplyError(response.status, new Error('Empty SSE stream'));
  }

  const toolCalls: Array<StreamToolCall> = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => tc.name)
    .map(([idx, tc]) => ({
      id: tc.id || `call_${idx}`,
      function: {
        name: tc.name,
        arguments: tc.arguments || '{}'
      }
    }));

  const result: OpenAiStreamResult = { content, toolCalls, raw };
  if (resolvedModel) result.model = resolvedModel;
  if (reasoning) result.reasoning = reasoning;
  if (reasoningDetails.length) result.reasoningDetails = reasoningDetails;
  if (usage) result.usage = usage;
  if (finishReason) result.finishReason = finishReason;
  return result;
}

function validAnthropicThinkingBlocks(blocks: Array<AnthropicThinkingBlock>): Array<AnthropicThinkingBlock> {
  return blocks.filter((b) => (b.type === 'redacted_thinking' ? b.data.length > 0 : b.signature.length > 0));
}

function anthropicPromptTokens(u: JsonObject): number | undefined {
  const inTok = readJsonNumber(u, 'input_tokens');
  const cacheCreate = readJsonNumber(u, 'cache_creation_input_tokens');
  const cacheRead = readJsonNumber(u, 'cache_read_input_tokens');
  if (inTok === undefined && cacheCreate === undefined && cacheRead === undefined) return undefined;
  return (inTok ?? 0) + (cacheCreate ?? 0) + (cacheRead ?? 0);
}

export async function readAnthropicStream(response: Response, touch?: () => void, onStage?: (stage: StreamStage) => void): Promise<AnthropicStreamResult> {
  let text = '';
  let thinking = '';
  const thinkingBlocksMap = new Map<number, AnthropicThinkingBlock>();
  const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;
  let stopReason: string | undefined;
  let hadEvent = false;
  let streamError: string | undefined;

  const { mode, raw } = await readSseOrJson(response, touch, (payload) => {
    const chunk = parseJsonObject(payload);
    hadEvent = true;
    if (!chunk) return;
    const chunkType = readJsonString(chunk, 'type');
    if (chunkType === 'error' || chunk.error) {
      const errObj = isJsonObject(chunk.error) ? chunk.error : null;
      streamError = (errObj && readJsonString(errObj, 'message')) || readJsonString(chunk, 'message') || 'Anthropic stream error';
      return;
    }
    if (chunkType === 'message_start') {
      const msg = isJsonObject(chunk.message) ? chunk.message : null;
      const u = msg && isJsonObject(msg.usage) ? msg.usage : null;
      const prompt = u ? anthropicPromptTokens(u) : undefined;
      if (prompt !== undefined) {
        inputTokens = prompt;
        hasUsage = true;
      }
      const outTok = u ? readJsonNumber(u, 'output_tokens') : undefined;
      if (outTok !== undefined) {
        outputTokens = outTok;
        hasUsage = true;
      }
    } else if (chunkType === 'content_block_start') {
      const block = isJsonObject(chunk.content_block) ? chunk.content_block : null;
      const idx = readJsonNumber(chunk, 'index') ?? 0;
      const blockType = block ? readJsonString(block, 'type') : undefined;
      if (block && blockType === 'text') {
        const blockText = readJsonString(block, 'text');
        if (blockText !== undefined && blockText.length > 0) {
          text += blockText;
          onStage?.('answering');
        }
      } else if (block && blockType === 'thinking') {
        onStage?.('thinking');
        const initialThinking = readJsonString(block, 'thinking') ?? '';
        const initialSignature = readJsonString(block, 'signature') ?? '';
        thinkingBlocksMap.set(idx, { type: 'thinking', thinking: initialThinking, signature: initialSignature });
        thinking += initialThinking;
      } else if (block && blockType === 'redacted_thinking') {
        onStage?.('thinking');
        const data = readJsonString(block, 'data');
        if (data !== undefined) thinkingBlocksMap.set(idx, { type: 'redacted_thinking', data });
      } else if (block && blockType === 'tool_use') {
        const name = readJsonString(block, 'name');
        if (name !== undefined) {
          onStage?.('tool');
          const initialJson = isJsonObject(block.input) && Object.keys(block.input).length > 0
            ? JSON.stringify(block.input)
            : '';
          toolBlocks.set(idx, { id: readJsonString(block, 'id') || `toolu_${idx}`, name, json: initialJson });
        }
      }
    } else if (chunkType === 'content_block_delta') {
      const delta = isJsonObject(chunk.delta) ? chunk.delta : null;
      const idx = readJsonNumber(chunk, 'index') ?? 0;
      const deltaType = delta ? readJsonString(delta, 'type') : undefined;
      if (delta && deltaType === 'text_delta') {
        const deltaText = readJsonString(delta, 'text');
        if (deltaText !== undefined && deltaText.length > 0) {
          text += deltaText;
          onStage?.('answering');
        }
      } else if (delta && deltaType === 'thinking_delta') {
        const deltaThinking = readJsonString(delta, 'thinking');
        if (deltaThinking !== undefined && deltaThinking.length > 0) {
          onStage?.('thinking');
          thinking += deltaThinking;
          const entry = thinkingBlocksMap.get(idx);
          if (entry?.type === 'thinking') entry.thinking += deltaThinking;
        }
      } else if (delta && deltaType === 'signature_delta') {
        const deltaSignature = readJsonString(delta, 'signature');
        if (deltaSignature !== undefined) {
          const entry = thinkingBlocksMap.get(idx);
          if (entry?.type === 'thinking') entry.signature += deltaSignature;
        }
      } else if (delta && deltaType === 'input_json_delta') {
        const partial = readJsonString(delta, 'partial_json');
        if (partial !== undefined) {
          if (partial.length > 0) onStage?.('tool');
          const entry = toolBlocks.get(idx);
          if (entry) entry.json += partial;
        }
      }
    } else if (chunkType === 'message_delta') {
      const delta = isJsonObject(chunk.delta) ? chunk.delta : null;
      const reason = delta ? readJsonString(delta, 'stop_reason') : undefined;
      if (reason !== undefined) stopReason = reason;
      const u = isJsonObject(chunk.usage) ? chunk.usage : null;
      const outTok = u ? readJsonNumber(u, 'output_tokens') : undefined;
      if (outTok !== undefined) {
        outputTokens = outTok;
        hasUsage = true;
      }
      const prompt = u ? anthropicPromptTokens(u) : undefined;
      if (prompt !== undefined) {
        inputTokens = prompt;
        hasUsage = true;
      }
    }
  });

  if (streamError) throw new Error(streamError);

  if (mode === 'json') {
    const data = parseJsonOrThrow(raw, response.status);
    if (data.error || data.type === 'error' || !Array.isArray(data.content)) {
      throw new UnreadableReplyError(response.status, new Error('Not a chat reply'));
    }
    const blocks = readAnthropicContentBlocks(data.content);
    const joinedText = anthropicTextOf(blocks);
    let joinedThinking = '';
    const rawThinkingBlocks: Array<AnthropicThinkingBlock> = [];
    const toolCalls: Array<StreamToolCall> = [];
    for (const b of blocks) {
      if (b.type === 'thinking' && typeof b.thinking === 'string') {
        joinedThinking += b.thinking;
      }
      if (b.type === 'thinking' && typeof b.signature === 'string') {
        rawThinkingBlocks.push({ type: 'thinking', thinking: typeof b.thinking === 'string' ? b.thinking : '', signature: b.signature });
      } else if (b.type === 'redacted_thinking' && typeof b.data === 'string') {
        rawThinkingBlocks.push({ type: 'redacted_thinking', data: b.data });
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        toolCalls.push({
          id: b.id || `toolu_${toolCalls.length}`,
          function: {
            name: b.name,
            arguments: JSON.stringify(b.input ?? {})
          }
        });
      }
    }
    const thinkingBlocks = validAnthropicThinkingBlocks(rawThinkingBlocks);
    const dataUsage = isJsonObject(data.usage) ? data.usage : null;
    const usage = dataUsage
      ? { promptTokens: anthropicPromptTokens(dataUsage) ?? 0, outputTokens: readJsonNumber(dataUsage, 'output_tokens') ?? 0 }
      : undefined;
    const result: AnthropicStreamResult = { text: joinedText, toolCalls, raw };
    if (joinedThinking) result.thinking = joinedThinking;
    if (thinkingBlocks.length) result.thinkingBlocks = thinkingBlocks;
    if (usage) result.usage = usage;
    const dataStopReason = readJsonString(data, 'stop_reason');
    if (dataStopReason !== undefined) result.stopReason = dataStopReason;
    return result;
  }

  if (!hadEvent) {
    throw new UnreadableReplyError(response.status, new Error('Empty SSE stream'));
  }

  const thinkingBlocks = validAnthropicThinkingBlocks(
    Array.from(thinkingBlocksMap.entries()).sort((a, b) => a[0] - b[0]).map(([, b]) => b)
  );
  const toolCalls: Array<StreamToolCall> = Array.from(toolBlocks.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, b]) => ({
      id: b.id,
      function: {
        name: b.name,
        arguments: b.json.trim() || '{}'
      }
    }));

  const result: AnthropicStreamResult = { text, toolCalls, raw };
  if (thinking) result.thinking = thinking;
  if (thinkingBlocks.length) result.thinkingBlocks = thinkingBlocks;
  if (hasUsage) result.usage = { promptTokens: inputTokens, outputTokens };
  if (stopReason) result.stopReason = stopReason;
  return result;
}

export async function readGeminiStream(response: Response, touch?: () => void, onStage?: (stage: StreamStage) => void): Promise<GeminiStreamResult> {
  let text = '';
  let thinking = '';
  const toolCalls: Array<StreamToolCall> = [];
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  let hadData = false;
  let streamError: string | undefined;

  const applyCandidatePayload = (chunk: JsonObject) => {
    if (chunk.error) {
      streamError = readErrorMessage(chunk.error);
      return;
    }
    const candidate = Array.isArray(chunk.candidates) && isJsonObject(chunk.candidates[0]) ? chunk.candidates[0] : null;
    const candidateFinish = candidate ? readJsonString(candidate, 'finishReason') : undefined;
    if (candidateFinish !== undefined) finishReason = candidateFinish;
    const candidateContent = candidate && isJsonObject(candidate.content) ? candidate.content : null;
    const parts = candidateContent && Array.isArray(candidateContent.parts) ? candidateContent.parts : [];
    for (const part of parts) {
      if (!isJsonObject(part)) continue;
      const partText = readJsonString(part, 'text');
      if (part.thought === true && partText) {
        thinking += partText;
        onStage?.('thinking');
      } else if (partText && partText.length > 0) {
        text += partText;
        onStage?.('answering');
      }
      const fn = isJsonObject(part.functionCall) ? part.functionCall : null;
      const fnName = fn ? readJsonString(fn, 'name') : undefined;
      if (fn && fnName) {
        onStage?.('tool');
        const sig = readJsonString(part, 'thoughtSignature') ?? readJsonString(fn, 'thoughtSignature');
        const tc: StreamToolCall = {
          id: `call_${toolCalls.length}`,
          function: {
            name: fnName,
            arguments: JSON.stringify(fn.args ?? {})
          }
        };
        if (sig) tc.thoughtSignature = sig;
        toolCalls.push(tc);
      }
    }
    const meta = isJsonObject(chunk.usageMetadata) ? chunk.usageMetadata : null;
    if (meta) {
      usage = {
        promptTokens: readJsonNumber(meta, 'promptTokenCount') ?? 0,
        outputTokens: readJsonNumber(meta, 'candidatesTokenCount') ?? 0
      };
    }
  };

  const { mode, raw } = await readSseOrJson(response, touch, (payload) => {
    const chunk = parseJsonObject(payload);
    hadData = true;
    if (chunk) applyCandidatePayload(chunk);
  });

  if (streamError) throw new Error(streamError);

  if (mode === 'json') {
    let items: Array<JsonObject> | null;
    try {
      items = parseJsonObjects(raw);
    } catch (error) {
      throw new Error('[GoogleGenerativeAI Error]: Failed to parse stream', { cause: error });
    }
    if (!items) {
      throw new Error('[GoogleGenerativeAI Error]: Failed to parse stream');
    }
    for (const item of items) {
      if (!Array.isArray(item.candidates) && !item.error) {
        throw new Error('[GoogleGenerativeAI Error]: Failed to parse stream');
      }
      hadData = true;
      applyCandidatePayload(item);
      if (streamError) throw new Error(streamError);
    }
  }

  if (!hadData) {
    throw new Error('[GoogleGenerativeAI Error]: Failed to parse stream');
  }
  if (!text && !thinking && toolCalls.length === 0) {
    throw new Error(GEMINI_EMPTY_TEXT);
  }

  const result: GeminiStreamResult = { text, toolCalls, raw };
  if (thinking) result.thinking = thinking;
  if (usage) result.usage = usage;
  if (finishReason) result.finishReason = finishReason;
  return result;
}

export async function readOllamaStream(response: Response, touch?: () => void, onStage?: (stage: StreamStage) => void): Promise<OllamaStreamResult> {
  let content = '';
  let thinking = '';
  const toolCalls: Array<StreamToolCall> = [];
  let promptEvalCount: number | undefined;
  let evalCount: number | undefined;
  let doneReason: string | undefined;
  let parsedAny = false;
  let raw = '';
  let lineBuf = '';

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonObject | null;
    try {
      parsed = parseJsonObject(trimmed);
    } catch {
      throw new OllamaParseError(`Failed to parse Ollama reply: ${trimmed.slice(0, 200)}`, trimmed);
    }
    parsedAny = true;
    if (!parsed) return;
    const errText = readJsonString(parsed, 'error');
    if (errText) throw new Error(errText);
    const msg = isJsonObject(parsed.message) ? parsed.message : null;
    if (msg) {
      const msgContent = readJsonString(msg, 'content');
      if (msgContent !== undefined && msgContent.length > 0) {
        content += msgContent;
        onStage?.('answering');
      }
      const msgThinking = readJsonString(msg, 'thinking');
      if (msgThinking !== undefined && msgThinking.length > 0) {
        thinking += msgThinking;
        onStage?.('thinking');
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        onStage?.('tool');
        for (const tc of msg.tool_calls) {
          if (!isJsonObject(tc)) continue;
          const fn = isJsonObject(tc.function) ? tc.function : null;
          const fnName = fn ? readJsonString(fn, 'name') : undefined;
          if (!fn || !fnName) continue;
          toolCalls.push({
            id: readJsonString(tc, 'id') || `call_${toolCalls.length}`,
            function: {
              name: fnName,
              arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
            }
          });
        }
      }
    }
    const reason = readJsonString(parsed, 'done_reason');
    if (reason !== undefined) doneReason = reason;
    const promptCount = readJsonNumber(parsed, 'prompt_eval_count');
    if (promptCount !== undefined) promptEvalCount = promptCount;
    const evalTok = readJsonNumber(parsed, 'eval_count');
    if (evalTok !== undefined) evalCount = evalTok;
  };

  await readBodyChunks(
    response,
    (chunk) => {
      raw += chunk;
      lineBuf += chunk;
      let idx = lineBuf.indexOf('\n');
      while (idx !== -1) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        processLine(line);
        idx = lineBuf.indexOf('\n');
      }
    },
    touch
  );

  if (lineBuf.trim()) {
    processLine(lineBuf);
  }

  if (!parsedAny) {
    throw new Error(`Failed to parse Ollama reply: ${raw.trim().slice(0, 200)}`);
  }

  const usage = usageOfOllama({ prompt_eval_count: promptEvalCount ?? null, eval_count: evalCount ?? null });
  const result: OllamaStreamResult = { content, thinking, toolCalls, raw };
  if (usage) result.usage = usage;
  if (doneReason) result.doneReason = doneReason;
  if (typeof promptEvalCount === 'number') result.promptEvalCount = promptEvalCount;
  return result;
}
