import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeFinishReason, resolveOpenAiCompletionPolicy } from '../../src/background/llm/completionPolicy.ts';
import { callProviderWithTools } from '../../src/background/llm/index.ts';
import type { CustomProvider } from '../../src/shared/storage.ts';
import { isJsonObject } from '../../src/shared/json.ts';
import type { JsonObject } from '../../src/shared/json.ts';
import { jsonResponse, spyFetch } from '../helpers/llmWire.ts';
import type { SentRequest } from '../helpers/llmWire.ts';

function bodyOf(request: SentRequest | undefined): JsonObject {
  assert.ok(request && isJsonObject(request.body), 'expected JSON object request body');
  return request.body;
}

const CUSTOM: CustomProvider = {
  id: 'my-gw',
  displayName: 'Gateway',
  protocol: 'openai',
  baseUrl: 'https://gw.example/v1',
  models: ['my-model'],
  keyMode: 'apiKey',
  createdAt: 0,
  updatedAt: 0
};

const TOOLS = [{ name: 'finish', description: 'Done', inputSchema: { type: 'object', properties: { answer: { type: 'string' } } } }];

const customSettings = (extra: { temperature?: number; maxTokens?: number } = {}) => ({
  provider: 'my-gw',
  apiKey: 'sk-test',
  model: 'my-model',
  customProviders: { 'my-gw': CUSTOM },
  ...extra
});

test('normalizeFinishReason maps every provider spelling to one of four values', () => {
  assert.equal(normalizeFinishReason(undefined), undefined);
  assert.equal(normalizeFinishReason(''), undefined);

  for (const raw of ['length', 'max_tokens', 'max_output_tokens', 'MAX_TOKENS', '  max_tokens  ']) {
    assert.equal(normalizeFinishReason(raw), 'length', raw);
  }
  for (const raw of ['tool_calls', 'tool_use', 'TOOL_CALLS']) {
    assert.equal(normalizeFinishReason(raw), 'tool_calls', raw);
  }
  for (const raw of ['stop', 'end_turn', 'STOP', ' End_Turn ']) {
    assert.equal(normalizeFinishReason(raw), 'stop', raw);
  }
  for (const raw of ['content_filter', 'safety', 'something_new', '   ']) {
    assert.equal(normalizeFinishReason(raw), 'other', raw);
  }
});

test('a custom OpenAI provider omits sampling and output caps it was not given', () => {
  assert.deepEqual(resolveOpenAiCompletionPolicy({ providerId: 'my-gw', settings: {}, custom: CUSTOM, openaiReasoner: false }), {});
  assert.deepEqual(resolveOpenAiCompletionPolicy({ providerId: 'my-gw', settings: { temperature: 0.1 }, custom: CUSTOM, openaiReasoner: false }), {}, 'the default 0.1 is omitted');
  assert.deepEqual(resolveOpenAiCompletionPolicy({ providerId: 'my-gw', settings: { maxTokens: 0 }, custom: CUSTOM, openaiReasoner: false }), {});
  assert.deepEqual(resolveOpenAiCompletionPolicy({ providerId: 'my-gw', settings: { maxTokens: Number.NaN }, custom: CUSTOM, openaiReasoner: false }), {});
});

test('a custom OpenAI provider sends what the user configured, never max_completion_tokens', () => {
  const configured = resolveOpenAiCompletionPolicy({ providerId: 'my-gw', settings: { temperature: 0.7, maxTokens: 32_768 }, custom: CUSTOM, openaiReasoner: false });
  assert.deepEqual(configured, { temperature: 0.7, maxTokens: 32_768 });
  assert.equal('maxCompletionTokens' in configured, false);

  const explicitDefault = resolveOpenAiCompletionPolicy({ providerId: 'my-gw', settings: { temperature: 0.1 }, custom: CUSTOM, openaiReasoner: false, temperatureSet: true });
  assert.deepEqual(explicitDefault, { temperature: 0.1 }, 'an explicitly set 0.1 is kept');

  const zero = resolveOpenAiCompletionPolicy({ providerId: 'my-gw', settings: { temperature: 0 }, custom: CUSTOM, openaiReasoner: false });
  assert.deepEqual(zero, { temperature: 0 }, 'zero is a real choice, not the default');
});

test('built-in providers keep their old request shape', () => {
  const reasoner = resolveOpenAiCompletionPolicy({ providerId: 'openai', settings: { model: 'o3' }, openaiReasoner: true });
  assert.deepEqual(reasoner, { maxCompletionTokens: 16_384 });
  assert.equal('temperature' in reasoner, false);

  const plain = resolveOpenAiCompletionPolicy({ providerId: 'openai', settings: { model: 'gpt-4o-mini' }, openaiReasoner: false });
  assert.deepEqual(plain, { temperature: 0.1, maxTokens: 16_384 });

  const tuned = resolveOpenAiCompletionPolicy({ providerId: 'openrouter', settings: { temperature: 0.7, maxTokens: 1000 }, openaiReasoner: false });
  assert.deepEqual(tuned, { temperature: 0.1, maxTokens: 1000 }, 'built-ins keep the fixed 0.1 and the configured cap');
});

test('wire: a custom OpenAI provider sends no temperature or output cap by default, and reports its finish reason', async (t) => {
  const sent = spyFetch(t, () => jsonResponse({
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'tool_calls' }]
  }));

  const reply = await callProviderWithTools('my-gw', customSettings(), [{ role: 'user', content: 'Go' }], '', { tools: TOOLS });
  const body = bodyOf(sent[0]);

  assert.equal('temperature' in body, false, 'the custom server keeps its own sampling default');
  assert.equal('max_tokens' in body, false, 'the custom server keeps its own output cap');
  assert.equal('max_completion_tokens' in body, false);
  assert.equal(reply.finishReason, 'tool_calls');
  assert.equal(reply.rawFinishReason, 'tool_calls');
});

test('wire: configured custom sampling and caps reach the request, and a length finish is normalized', async (t) => {
  const sent = spyFetch(t, () => jsonResponse({
    choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }]
  }));

  const reply = await callProviderWithTools('my-gw', customSettings({ temperature: 0.7, maxTokens: 32_768 }), [{ role: 'user', content: 'Go' }], '', { tools: TOOLS });
  const body = bodyOf(sent[0]);

  assert.equal(body.temperature, 0.7);
  assert.equal(body.max_tokens, 32_768);
  assert.equal('max_completion_tokens' in body, false);
  assert.equal(reply.finishReason, 'length');
  assert.equal(reply.rawFinishReason, 'length');
});
