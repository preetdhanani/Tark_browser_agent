import { isJsonObject, readJsonString } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import {
  ProviderError,
  agentRouterAuthText,
  agentRouterEmptyText,
  assertApiKey,
  classifyProviderFailure,
  describeAgentRouterFailure,
  isAgentRouterAuthFailure,
  statusOf,
  wrapAgentRouterFailure
} from './errors.ts';
import { assertSecureEndpointTransport, notifyCallbacks, textOfChoices, watchFetch } from './factory.ts';
import { agentRouterHeaders } from './models.ts';
import { baseUrlOf, endpointOriginOf, getApiKey, maxTokensOf, modelOf, withV1 } from './settings.ts';
import { readAnthropicStream, readOpenAiStream } from './stream.ts';
import type { ChatTurn, CompletionOptions, LlmSettings } from './types.ts';

const DEFAULT_BASE_URL = 'https://agentrouter.org/v1';
const DEFAULT_MODEL = 'claude-3-5-sonnet';

export async function callAgentRouter(
  settings: LlmSettings,
  messages: Array<ChatTurn>,
  systemPrompt: string,
  options: CompletionOptions = {}
): Promise<string> {
  const apiKey = getApiKey(settings, 'agent_router');
  assertApiKey('agent_router', apiKey);

  const baseUrl = withV1(baseUrlOf(settings) || DEFAULT_BASE_URL);
  assertSecureEndpointTransport(baseUrl, apiKey, 'AgentRouter');
  const model = modelOf(settings) || DEFAULT_MODEL;
  const temperature = settings.temperature ?? 0.1;
  const signal = options.signal ?? undefined;
  const startTime = Date.now();

  const headers = {
    ...agentRouterHeaders(apiKey),
    'content-type': 'application/json'
  };

  notifyCallbacks(options.callbacks, 'AgentRouterClient');

  const fail = (inner: string, cause?: unknown): never => {
    const errorForCallback = new Error(inner);
    notifyCallbacks(options.callbacks, 'AgentRouterClient', errorForCallback);
    if (!signal?.aborted) Logger.error('AgentRouterClient', '[NETWORK] Failed request to AgentRouter', inner);
    const failure = classifyProviderFailure(cause);
    throw new ProviderError(wrapAgentRouterFailure(inner), {
      status: failure.status,
      kind: failure.kind,
      retryAfterMs: failure.retryAfterMs
    });
  };

  const messagesUrl = `${baseUrl.replace(/\/v1$/, '')}/v1/messages`;
  const messagesBody = {
    model,
    system: systemPrompt,
    messages: messages.map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content
    })),
    max_tokens: maxTokensOf(settings),
    temperature,
    stream: true
  };

  const watch = watchFetch({
    apiKey,
    keepReply: true,
    refuseForeignRedirects: endpointOriginOf(baseUrl) || undefined
  });
  let rawBody: string | undefined;

  try {
    const response = await watch.fetch(messagesUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(messagesBody),
      signal
    });

    if (response.ok) {
      try {
        const res = await readAnthropicStream(response, options.onActivity);
        rawBody = res.raw;
        watch.recordBody(res.raw, response.status);
        if (res.text) {
          Logger.debug('ApiClients', `[NETWORK] 200 OK (${Date.now() - startTime}ms) - Retrieved output from AgentRouter (${model}), length: ${res.text.length} chars`);
          return res.text;
        }
        Logger.warn('ApiClients', `[PAYLOAD_WARN] Messages endpoint returned 200 OK but text content was empty. Payload: ${JSON.stringify({ content: [], stop_reason: res.stopReason ?? null })}`);
      } catch (error) {
        rawBody = watch.body() || rawBody;
        const foreign = textOfChoices(rawBody);
        if (foreign) {
          Logger.debug('ApiClients', `[NETWORK] 200 OK (${Date.now() - startTime}ms) - Retrieved output from AgentRouter (${model}), length: ${foreign.length} chars`);
          return foreign;
        }
        throw error;
      }
    } else {
      rawBody = watch.body() ?? await response.text();
      const err = new Error(rawBody || `HTTP ${response.status}`);
      Object.assign(err, { status: response.status, headers: response.headers, rawBody });
      throw err;
    }
  } catch (error) {
    if (signal?.aborted) {
      const reason: unknown = signal.reason;
      const msg = reason instanceof Error
        ? reason.message
        : (isJsonObject(reason) ? readJsonString(reason, 'message') : undefined);
      return fail(String(msg || reason || 'aborted'), error);
    }

    const status = statusOf(error);
    if (status === undefined) {
      return fail(describeAgentRouterFailure(error, { rawBody: watch.body(), apiKey }), error);
    }
    if (status === 401 || isAgentRouterAuthFailure(error, rawBody)) {
      return fail(agentRouterAuthText(error, { rawBody, apiKey }), error);
    }
    Logger.warn('AgentRouterClient', '[NETWORK] Messages endpoint failed, trying the chat completions endpoint', describeAgentRouterFailure(error, { rawBody: watch.body() || rawBody, apiKey }));
  }

  const completionsUrl = `${baseUrl}/chat/completions`;
  const completionsBody = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      ...messages
    ],
    temperature,
    stream: true
  };

  try {
    const response = await watch.fetch(completionsUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(completionsBody),
      signal
    });

    if (!response.ok) {
      const bodyText = watch.body() ?? await response.text();
      const err = new Error(bodyText || `HTTP ${response.status}`);
      Object.assign(err, { status: response.status, headers: response.headers, rawBody: bodyText });
      return fail(describeAgentRouterFailure(err, { rawBody: bodyText, apiKey }), err);
    }

    let parsed;
    try {
      parsed = await readOpenAiStream(response, options.onActivity);
    } catch (error) {
      const captured = watch.body();
      return fail(describeAgentRouterFailure(error, { rawBody: captured, apiKey }), error);
    }
    watch.recordBody(parsed.raw, response.status);
    if (!parsed.content) {
      const payload = { content: '', stop_reason: parsed.finishReason ?? null };
      return fail(agentRouterEmptyText(payload, apiKey));
    }

    Logger.debug('ApiClients', `[NETWORK] 200 OK (${Date.now() - startTime}ms) - Retrieved output via completions fallback, length: ${parsed.content.length} chars`);
    return parsed.content;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    return fail(describeAgentRouterFailure(error, { rawBody: watch.body(), apiKey }), error);
  }
}
