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

export interface StreamToolCall {
  id: string;
  function: { name: string; arguments: string };
}

export interface OpenAiStreamResult {
  content: string;
  reasoning?: string;
  reasoningDetails?: object[];
  toolCalls: StreamToolCall[];
  usage?: TokenUsage;
  finishReason?: string;
  raw: string;
}

export interface AnthropicStreamResult {
  text: string;
  thinking?: string;
  toolCalls: StreamToolCall[];
  usage?: TokenUsage;
  stopReason?: string;
  raw: string;
}

export interface GeminiStreamResult {
  text: string;
  thinking?: string;
  toolCalls: StreamToolCall[];
  usage?: TokenUsage;
  finishReason?: string;
  raw: string;
}

export interface OllamaStreamResult {
  content: string;
  thinking: string;
  toolCalls: StreamToolCall[];
  usage?: TokenUsage;
  doneReason?: string;
  promptEvalCount?: number;
  raw: string;
}

interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, string | number | boolean | null | object>;
}

export function anthropicTextOf(blocks: ContentBlock[] | undefined): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text || '')
    .join('');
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
    } catch {
      void 0;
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
  let pendingData: string[] = [];

  const flushEvent = (eof: boolean) => {
    if (pendingData.length === 0) return;
    const payload = pendingData.join('\n').trim();
    pendingData = [];
    if (!payload || payload === '[DONE]') return;
    try {
      onEvent(payload);
    } catch (err) {
      if (err instanceof UnreadableReplyError) throw err;
      throw new Error(eof ? 'Provider returned a truncated SSE stream' : `Malformed SSE event: ${err instanceof Error ? err.message : String(err)}`);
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

function parseJsonOrThrow(raw: string, status: number) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new UnreadableReplyError(status, new Error('Invalid JSON'));
  }
}

function textValueOfOpenAiContent(content: string | ContentBlock[] | null | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text || '')
    .join('');
}

export async function readOpenAiStream(response: Response, touch?: () => void): Promise<OpenAiStreamResult> {
  let content = '';
  let reasoning = '';
  const reasoningDetails: object[] = [];
  const toolMap = new Map<number, { id: string; name: string; arguments: string }>();
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  let hadEvent = false;
  let streamError: string | undefined;

  const { mode, raw } = await readSseOrJson(response, touch, (payload) => {
    const chunk = JSON.parse(payload);
    hadEvent = true;
    if (chunk?.error) {
      streamError = typeof chunk.error === 'string' ? chunk.error : (chunk.error.message || JSON.stringify(chunk.error));
      return;
    }
    const chunkUsage = usageOfOpenAI(chunk);
    if (chunkUsage) usage = chunkUsage;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
    const delta = choice.delta || choice.message;
    if (!delta) return;
    if (typeof delta.content === 'string') content += delta.content;
    else if (Array.isArray(delta.content)) content += textValueOfOpenAiContent(delta.content);
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (typeof thought === 'string' && thought) reasoning += thought;
    if (Array.isArray(delta.reasoning_details)) reasoningDetails.push(...delta.reasoning_details);
    if (Array.isArray(delta.tool_calls)) {
      for (let i = 0; i < delta.tool_calls.length; i++) {
        const tc = delta.tool_calls[i];
        const idx = typeof tc?.index === 'number' ? tc.index : i;
        const entry = toolMap.get(idx) || { id: '', name: '', arguments: '' };
        if (typeof tc?.id === 'string' && tc.id) entry.id = tc.id;
        if (typeof tc?.function?.name === 'string' && tc.function.name) entry.name += tc.function.name;
        if (typeof tc?.function?.arguments === 'string') entry.arguments += tc.function.arguments;
        else if (tc?.function?.arguments && typeof tc.function.arguments === 'object') {
          entry.arguments += JSON.stringify(tc.function.arguments);
        }
        toolMap.set(idx, entry);
      }
    }
  });

  if (streamError) throw new Error(streamError);

  if (mode === 'json') {
    const data = parseJsonOrThrow(raw, response.status);
    if (!data || typeof data !== 'object' || data.error || (!Array.isArray(data.choices) && !data.output)) {
      throw new UnreadableReplyError(response.status, new Error('Not a chat reply'));
    }
    const choice = data.choices?.[0];
    if (!choice && !data.output) {
      throw new UnreadableReplyError(response.status, new Error('Not a chat reply'));
    }
    const msg = choice?.message || {};
    const msgContent = msg.content !== undefined
      ? textValueOfOpenAiContent(msg.content)
      : (typeof choice?.text === 'string' ? choice.text : (data.output?.[0]?.content?.[0]?.text || ''));
    const thought = msg.reasoning_content ?? msg.reasoning;
    const toolCalls: StreamToolCall[] = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((tc: { id?: string; function?: { name?: string; arguments?: string | object } }, i: number) => ({
          id: tc.id || `call_${i}`,
          function: {
            name: tc.function?.name || '',
            arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {})
          }
        }))
      : [];
    return {
      content: msgContent,
      ...(typeof thought === 'string' && thought ? { reasoning: thought } : {}),
      ...(Array.isArray(msg.reasoning_details) && msg.reasoning_details.length ? { reasoningDetails: msg.reasoning_details } : {}),
      toolCalls,
      usage: usageOfOpenAI(data),
      ...(typeof choice?.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
      raw
    };
  }

  if (!hadEvent) {
    throw new UnreadableReplyError(response.status, new Error('Empty SSE stream'));
  }

  const toolCalls: StreamToolCall[] = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => tc.name)
    .map(([idx, tc]) => ({
      id: tc.id || `call_${idx}`,
      function: {
        name: tc.name,
        arguments: tc.arguments || '{}'
      }
    }));

  return {
    content,
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningDetails.length ? { reasoningDetails } : {}),
    toolCalls,
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
    raw
  };
}

export async function readAnthropicStream(response: Response, touch?: () => void): Promise<AnthropicStreamResult> {
  let text = '';
  let thinking = '';
  const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;
  let stopReason: string | undefined;
  let hadEvent = false;
  let streamError: string | undefined;

  const { mode, raw } = await readSseOrJson(response, touch, (payload) => {
    const chunk = JSON.parse(payload);
    hadEvent = true;
    if (chunk?.type === 'error' || chunk?.error) {
      streamError = chunk.error?.message || chunk.message || 'Anthropic stream error';
      return;
    }
    if (chunk?.type === 'message_start') {
      const u = chunk.message?.usage;
      if (u && typeof u.input_tokens === 'number') {
        inputTokens = u.input_tokens;
        hasUsage = true;
      }
      if (u && typeof u.output_tokens === 'number') {
        outputTokens = u.output_tokens;
        hasUsage = true;
      }
    } else if (chunk?.type === 'content_block_start') {
      const block = chunk.content_block;
      const idx = typeof chunk.index === 'number' ? chunk.index : 0;
      if (block?.type === 'text' && typeof block.text === 'string') {
        text += block.text;
      } else if (block?.type === 'thinking' && typeof block.thinking === 'string') {
        thinking += block.thinking;
      } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
        const initialJson = block.input && typeof block.input === 'object' && Object.keys(block.input).length > 0
          ? JSON.stringify(block.input)
          : '';
        toolBlocks.set(idx, { id: block.id || `toolu_${idx}`, name: block.name, json: initialJson });
      }
    } else if (chunk?.type === 'content_block_delta') {
      const delta = chunk.delta;
      const idx = typeof chunk.index === 'number' ? chunk.index : 0;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        text += delta.text;
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        thinking += delta.thinking;
      } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const entry = toolBlocks.get(idx);
        if (entry) entry.json += delta.partial_json;
      }
    } else if (chunk?.type === 'message_delta') {
      if (typeof chunk.delta?.stop_reason === 'string') stopReason = chunk.delta.stop_reason;
      if (typeof chunk.usage?.output_tokens === 'number') {
        outputTokens = chunk.usage.output_tokens;
        hasUsage = true;
      }
      if (typeof chunk.usage?.input_tokens === 'number') {
        inputTokens = chunk.usage.input_tokens;
        hasUsage = true;
      }
    }
  });

  if (streamError) throw new Error(streamError);

  if (mode === 'json') {
    const data = parseJsonOrThrow(raw, response.status);
    if (!data || typeof data !== 'object' || data.error || data.type === 'error' || !Array.isArray(data.content)) {
      throw new UnreadableReplyError(response.status, new Error('Not a chat reply'));
    }
    const blocks: ContentBlock[] = data.content;
    const joinedText = anthropicTextOf(blocks);
    const joinedThinking = blocks
      .filter((b) => b?.type === 'thinking' && typeof b.thinking === 'string')
      .map((b) => b.thinking || '')
      .join('');
    const toolCalls: StreamToolCall[] = blocks
      .filter((b) => b?.type === 'tool_use' && typeof b.name === 'string')
      .map((b, i) => ({
        id: b.id || `toolu_${i}`,
        function: {
          name: b.name || '',
          arguments: JSON.stringify(b.input ?? {})
        }
      }));
    const usage = data.usage ? { promptTokens: data.usage.input_tokens ?? 0, outputTokens: data.usage.output_tokens ?? 0 } : undefined;
    return {
      text: joinedText,
      ...(joinedThinking ? { thinking: joinedThinking } : {}),
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(typeof data.stop_reason === 'string' ? { stopReason: data.stop_reason } : {}),
      raw
    };
  }

  if (!hadEvent) {
    throw new UnreadableReplyError(response.status, new Error('Empty SSE stream'));
  }

  const toolCalls: StreamToolCall[] = Array.from(toolBlocks.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, b]) => ({
      id: b.id,
      function: {
        name: b.name,
        arguments: b.json.trim() || '{}'
      }
    }));

  return {
    text,
    ...(thinking ? { thinking } : {}),
    toolCalls,
    ...(hasUsage ? { usage: { promptTokens: inputTokens, outputTokens } } : {}),
    ...(stopReason ? { stopReason } : {}),
    raw
  };
}

export async function readGeminiStream(response: Response, touch?: () => void): Promise<GeminiStreamResult> {
  let text = '';
  let thinking = '';
  const toolCalls: StreamToolCall[] = [];
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  let hadData = false;
  let streamError: string | undefined;

  const applyCandidatePayload = (chunk: {
    error?: string | { message?: string };
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: object } }> };
    }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  }) => {
    if (chunk?.error) {
      streamError = typeof chunk.error === 'string' ? chunk.error : (chunk.error.message || JSON.stringify(chunk.error));
      return;
    }
    const candidate = chunk?.candidates?.[0];
    if (typeof candidate?.finishReason === 'string') finishReason = candidate.finishReason;
    for (const part of candidate?.content?.parts ?? []) {
      if (part?.thought === true && typeof part.text === 'string' && part.text) {
        thinking += part.text;
      } else if (typeof part?.text === 'string' && part.text) {
        text += part.text;
      }
      if (part?.functionCall && typeof part.functionCall.name === 'string' && part.functionCall.name) {
        toolCalls.push({
          id: `call_${toolCalls.length}`,
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {})
          }
        });
      }
    }
    if (chunk?.usageMetadata) {
      usage = {
        promptTokens: chunk.usageMetadata.promptTokenCount ?? 0,
        outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0
      };
    }
  };

  const { mode, raw } = await readSseOrJson(response, touch, (payload) => {
    const chunk = JSON.parse(payload);
    hadData = true;
    applyCandidatePayload(chunk);
  });

  if (streamError) throw new Error(streamError);

  if (mode === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('[GoogleGenerativeAI Error]: Failed to parse stream');
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (!item || typeof item !== 'object' || (!Array.isArray(item.candidates) && !item.error)) {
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

  return {
    text,
    ...(thinking ? { thinking } : {}),
    toolCalls,
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
    raw
  };
}

export async function readOllamaStream(response: Response, touch?: () => void): Promise<OllamaStreamResult> {
  let content = '';
  let thinking = '';
  const toolCalls: StreamToolCall[] = [];
  let promptEvalCount: number | undefined;
  let evalCount: number | undefined;
  let doneReason: string | undefined;
  let parsedAny = false;
  let raw = '';
  let lineBuf = '';

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new OllamaParseError(`Failed to parse Ollama reply: ${trimmed.slice(0, 200)}`, trimmed);
    }
    parsedAny = true;
    if (typeof parsed?.error === 'string' && parsed.error) throw new Error(parsed.error);
    if (typeof parsed?.message?.content === 'string') content += parsed.message.content;
    if (typeof parsed?.message?.thinking === 'string') thinking += parsed.message.thinking;
    if (Array.isArray(parsed?.message?.tool_calls)) {
      for (const tc of parsed.message.tool_calls) {
        if (!tc?.function?.name) continue;
        toolCalls.push({
          id: tc.id || `call_${toolCalls.length}`,
          function: {
            name: tc.function.name,
            arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {})
          }
        });
      }
    }
    if (typeof parsed?.done_reason === 'string') doneReason = parsed.done_reason;
    if (typeof parsed?.prompt_eval_count === 'number') promptEvalCount = parsed.prompt_eval_count;
    if (typeof parsed?.eval_count === 'number') evalCount = parsed.eval_count;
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

  const usage = usageOfOllama({ prompt_eval_count: promptEvalCount, eval_count: evalCount });
  return {
    content,
    thinking,
    toolCalls,
    ...(usage ? { usage } : {}),
    ...(doneReason ? { doneReason } : {}),
    ...(typeof promptEvalCount === 'number' ? { promptEvalCount } : {}),
    raw
  };
}
