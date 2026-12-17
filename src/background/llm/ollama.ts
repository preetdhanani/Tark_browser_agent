import { isJsonObject } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { ProviderError, classifyProviderFailure, describeOllamaFailure } from './errors.ts';
import { watchFetch } from './factory.ts';
import { baseUrlOf, endpointOriginOf, modelOf } from './settings.ts';
import { OllamaParseError, readOllamaStream } from './stream.ts';
import { getEffectiveContextWindow } from './models.ts';
import { toOllamaMessage } from './index.ts';
import type { LlmMessage, OllamaMessage } from './index.ts';
import type { ChatTurn, CompletionOptions, LlmSettings, TokenUsage } from './types.ts';

const DEFAULT_BASE_URL = 'http://localhost:11434';
const DEFAULT_MODEL = 'qwen2.5:14b';

const THINK_UNSUPPORTED = new Set<string>();
const SCHEMA_UNSUPPORTED = new Set<string>();

export function resetOllamaCaches(): void {
  THINK_UNSUPPORTED.clear();
  SCHEMA_UNSUPPORTED.clear();
}

const FIRST_LINE_LIMIT = 4096;

interface OllamaChatOptions {
  temperature: number;
  num_ctx: number;
  num_predict?: number;
}

interface OllamaChatPayload {
  model: string;
  messages: Array<OllamaMessage | LlmMessage>;
  stream: boolean;
  options: OllamaChatOptions;
  think?: boolean;
  format?: string | object;
}

function isForeignLine(line: string): boolean {
  if (!line) return false;
  try {
    const data: unknown = JSON.parse(line);
    if (!isJsonObject(data)) return true;
    return typeof data.error === 'string' ? false : !isJsonObject(data.message);
  } catch {
    return false;
  }
}

function retryAfterMsOf(response: Response): number | undefined {
  const msText = response.headers.get('retry-after-ms');
  const ms = Number(msText);
  if (msText?.trim() && Number.isFinite(ms) && ms >= 0) return ms;
  const seconds = response.headers.get('retry-after');
  const n = Number(seconds);
  if (seconds?.trim() && Number.isFinite(n) && n >= 0) return n * 1000;
  return undefined;
}

export async function callOllama(
  settings: LlmSettings,
  messages: Array<ChatTurn>,
  systemPrompt: string,
  options: CompletionOptions = {}
): Promise<string> {
  const baseUrl = (baseUrlOf(settings) || DEFAULT_BASE_URL).replace(/\/$/, '');
  const url = `${baseUrl}/api/chat`;
  const model = modelOf(settings) || DEFAULT_MODEL;
  const numPredict = Number(settings.ollamaNumPredict) > 0 ? Number(settings.ollamaNumPredict) : undefined;
  const signal = options.signal ?? undefined;
  const startTime = Date.now();

  const numCtx = (await getEffectiveContextWindow(settings)).tokens;

  let sendThink = !THINK_UNSUPPORTED.has(model);
  let format: string | object | undefined;
  if (options.schema && !SCHEMA_UNSUPPORTED.has(baseUrl)) format = options.schema;
  else if (options.json || options.schema) format = 'json';

  const formattedMessages: Array<OllamaMessage | LlmMessage> = [
    { role: 'system', content: systemPrompt },
    ...messages.map(toOllamaMessage)
  ];

  let rawBody: string | undefined;
  let fetchFailed = false;
  let foreignLine: string | undefined;
  let retryAfterMs: number | undefined;
  const watch = watchFetch({ refuseForeignRedirects: endpointOriginOf(baseUrl) || undefined });

  try {
    let content = '';
    let thinking = '';
    let usage: TokenUsage | undefined;
    let doneReason: string | undefined;
    let promptEvalCount: number | undefined;
    for (let retries = 0; ; retries++) {
      const chatOptions: OllamaChatOptions = {
        temperature: settings.temperature ?? 0.1,
        num_ctx: numCtx
      };
      if (numPredict) chatOptions.num_predict = numPredict;
      const payload: OllamaChatPayload = {
        model,
        messages: formattedMessages,
        stream: true,
        options: chatOptions
      };
      if (sendThink) payload.think = false;
      if (format) payload.format = format;

      let response: Response;
      try {
        response = await watch.fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal
        });
      } catch (error) {
        fetchFailed = true;
        throw error;
      }

      if (!response.ok) {
        retryAfterMs = retryAfterMsOf(response);
        rawBody = await response.text();
        const status = response.status;
        if (retries < 2 && (status === 400 || status === 422)) {
          if (sendThink && /think/i.test(rawBody)) {
            THINK_UNSUPPORTED.add(model);
            Logger.info('ApiClients', `[OLLAMA_THINK] Model [${model}] does not accept "think" - retrying without it and skipping the flag from now on.`);
            sendThink = false;
            continue;
          }
          if (format && typeof format === 'object' && /format|schema|grammar/i.test(rawBody)) {
            SCHEMA_UNSUPPORTED.add(baseUrl);
            Logger.warn('ApiClients', `[OLLAMA_SCHEMA] Ollama at ${baseUrl} rejected a JSON schema in "format" (${rawBody.slice(0, 160)}). Retrying with format:"json" and using that from now on; update Ollama to get schema-constrained actions.`);
            format = 'json';
            continue;
          }
        }
        const error = new Error(rawBody || `Ollama API error (${response.status})`);
        Object.assign(error, { status: response.status, headers: response.headers, rawBody });
        throw error;
      }

      try {
        const res = await readOllamaStream(response, options.onActivity);
        rawBody = res.raw;
        content = res.content;
        thinking = res.thinking;
        usage = res.usage;
        doneReason = res.doneReason;
        promptEvalCount = res.promptEvalCount;
      } catch (error) {
        if (error instanceof OllamaParseError) {
          const firstLine = error.rawLine.slice(0, FIRST_LINE_LIMIT).trim();
          if (firstLine && (isForeignLine(firstLine) || !firstLine.startsWith('{'))) {
            foreignLine = firstLine;
          }
        }
        throw error;
      }
      break;
    }

    if (signal?.aborted) throw signal.reason;

    const elapsed = Date.now() - startTime;
    if (usage) options.onUsage?.(usage);

    const text = content || '';
    const reasoning = thinking || '';
    const finalText = text.trim() ? text : (typeof reasoning === 'string' && reasoning.trim() ? reasoning : '');

    if (doneReason === 'length') {
      Logger.warn('ApiClients', `[OLLAMA_TRUNCATED] Model [${model}] hit the ${numPredict === undefined ? 'generation' : `${numPredict}-token generation`} cap mid-answer. The reply is incomplete; raise ollamaNumPredict if this repeats.`);
    }
    if (typeof promptEvalCount === 'number' && promptEvalCount > numCtx * 0.9) {
      Logger.warn('ApiClients', `[OLLAMA_CTX_PRESSURE] Prompt used ${promptEvalCount} of ${numCtx} context tokens. Ollama truncates from the front, which drops the system prompt first - raise ollamaNumCtx.`);
    }
    if (!finalText) {
      Logger.warn('ApiClients', `[OLLAMA_EMPTY] Model [${model}] returned no usable text (done_reason=${doneReason || 'unknown'}). The reply had ${text.length} content chars and ${typeof reasoning === 'string' ? reasoning.length : 0} thinking chars.`);
    }

    Logger.debug('ApiClients', `[NETWORK] 200 OK (${elapsed}ms) - Output length: ${finalText.length} chars`);
    return finalText;
  } catch (error) {
    const inner = describeOllamaFailure(error, { url, model, rawBody, fetchFailed, foreignLine });
    if (!signal?.aborted) Logger.error('OllamaClient', `[NETWORK] Failed connection to Ollama at ${url}`, inner);
    const failure = classifyProviderFailure(error);
    throw new ProviderError(inner, { status: failure.status, kind: failure.kind, retryAfterMs });
  }
}
