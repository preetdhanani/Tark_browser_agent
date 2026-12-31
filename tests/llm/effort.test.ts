/**
 * The model's reasoning effort: src/background/llm/effort.ts and the tool-call wire in llm/index.ts.
 *
 * Before this, the composer's effort reached AgentRunner.startTask and was never read: every
 * request went out with no reasoning field, whatever the user picked. These tests pin:
 *   1. which provider + model takes which dialect, and that a custom endpoint takes none;
 *   2. the exact request fields of every level in every dialect;
 *   3. what the endpoints report (OpenRouter, Gemini, Anthropic, Ollama) wins over the built-in list;
 *   4. a refused field or value never ends a run: the round is sent again, learned or without it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyEffortPatch,
  nearestSupportedLevel,
  clearEffortCache,
  effortPatch,
  effortSupportOf,
  geminiThinkingConfig,
  learnValuesFromError,
  nativeValue,
  normalizeEffort,
  ollamaThink,
  oneLevelLower,
  routineEffortOf,
  readOllamaShow,
  refusedEffortField,
  rememberAnthropicList,
  rememberGeminiList,
  rememberOpenRouterList,
  resolveEffortSupport
} from '../../src/background/llm/effort.ts';
import { callProviderWithTools } from '../../src/background/llm/index.ts';
import type { LlmSettings } from '../../src/background/llm/types.ts';
import { fetchAvailableModels } from '../../src/background/llm/models.ts';
import { jsonResponse, spyFetch } from '../helpers/llmWire.ts';
import type { SentRequest } from '../helpers/llmWire.ts';
import { isJsonObject } from '../../src/shared/json.ts';
import type { JsonObject, JsonValue } from '../../src/shared/json.ts';

function bodyOf(request: SentRequest | undefined): JsonObject {
  assert.ok(request && isJsonObject(request.body), 'expected JSON object request body');
  return request.body;
}

function listOf(value: JsonValue | undefined): Array<JsonValue> {
  assert.ok(Array.isArray(value), 'expected array');
  return value;
}

function objOf(value: JsonValue | undefined): JsonObject {
  assert.ok(isJsonObject(value), 'expected object');
  return value;
}

const TOOLS = [{ name: 'finish', description: 'Done', inputSchema: { type: 'object', properties: { answer: { type: 'string' } } } }];
const HISTORY = [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'Go' }];

const openaiReply = (message: JsonObject = { content: 'ok' }) => jsonResponse({ choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }] });

const NEMOTRON = { provider: 'nvidia', apiKey: 'nvapi-test', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b' };

test.beforeEach(() => clearEffortCache());

test('levels: xhigh is distinct from max, unknown is auto, and a routine step is one level less but never below low', () => {
  assert.equal(normalizeEffort('xhigh'), 'xhigh');
  assert.equal(normalizeEffort('HIGH'), 'high');
  assert.equal(normalizeEffort('bogus'), 'auto');
  assert.equal(normalizeEffort(undefined), 'auto');
  assert.equal(oneLevelLower('max'), 'xhigh');
  assert.equal(oneLevelLower('xhigh'), 'high');
  assert.equal(oneLevelLower('medium'), 'low');
  assert.equal(oneLevelLower('low'), 'low');
  assert.equal(oneLevelLower('off'), 'off');
  assert.equal(oneLevelLower('auto'), 'auto');
  assert.equal(routineEffortOf('max'), 'medium');
  assert.equal(routineEffortOf('xhigh'), 'medium');
  assert.equal(routineEffortOf('high'), 'medium');
  assert.equal(routineEffortOf('medium'), 'medium');
  assert.equal(routineEffortOf('low'), 'low');
  assert.equal(routineEffortOf('off'), 'off');
  assert.equal(routineEffortOf('auto'), 'auto');
});

test('custom endpoints and unknown built-in models also expose all effort levels and use their protocol dialect', () => {
  const openaiCustom = {
    provider: 'my-gw',
    model: 'custom/model-1',
    customProviders: { 'my-gw': { id: 'my-gw', displayName: 'Gateway', protocol: 'openai', baseUrl: 'https://gw.example/v1', keyMode: 'key', models: [] } }
  } as any;
  const openaiSupport = effortSupportOf(openaiCustom);
  assert.equal(openaiSupport.dialect, 'openai');
  assert.equal(openaiSupport.source, 'custom');
  assert.deepEqual(openaiSupport.levels, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);

  const antCustom = {
    provider: 'my-ant',
    model: 'claude-proxy',
    customProviders: { 'my-ant': { id: 'my-ant', displayName: 'Ant', protocol: 'anthropic', baseUrl: 'https://ant.example/v1', keyMode: 'key', models: [] } }
  } as any;
  const antSupport = effortSupportOf(antCustom);
  assert.equal(antSupport.dialect, 'anthropic-budget');
  assert.equal(antSupport.source, 'custom');
  assert.deepEqual(antSupport.levels, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);

  assert.equal(effortSupportOf({ provider: 'openai_compatible', baseUrl: 'http://localhost:8000/v1', model: 'qwen3-32b' }).dialect, 'openai');
  assert.equal(effortSupportOf({ provider: 'openai_compatible', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' }).dialect, 'openai');
  assert.equal(effortSupportOf({ provider: 'openai_compatible', model: 'openai/gpt-oss-120b' }).dialect, 'openai');
});

test('all models with a reasoning dialect expose all 7 UI effort options while mapping wire values accurately', () => {
  const of = (settings: any) => effortSupportOf(settings);
  const ALL_SEVEN = ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max'];
  assert.equal(of(NEMOTRON).dialect, 'nemotron');
  assert.deepEqual(of(NEMOTRON).levels, ALL_SEVEN);
  assert.equal(of({ provider: 'nvidia', model: 'meta/llama-3.3-70b-instruct' }).dialect, 'openai');
  assert.equal(of({ provider: 'nvidia', model: 'openai/gpt-oss-120b' }).dialect, 'openai');
  assert.deepEqual(of({ provider: 'nvidia', model: 'openai/gpt-oss-120b' }).levels, ALL_SEVEN);
  assert.deepEqual(of({ provider: 'nvidia', model: 'openai/gpt-oss-120b' }).values, ['low', 'medium', 'high']);
  assert.equal(of({ provider: 'openai', model: 'gpt-4o-mini' }).dialect, 'openai');
  assert.deepEqual(of({ provider: 'openai', model: 'o3' }).levels, ALL_SEVEN);
  assert.deepEqual(of({ provider: 'openai', model: 'gpt-5' }).values, ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(of({ provider: 'openai', model: 'gpt-5.5' }).levels, ALL_SEVEN);
  assert.equal(of({ provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' }).dialect, 'anthropic-budget');
  assert.equal(of({ provider: 'anthropic', model: 'claude-opus-5-5' }).dialect, 'anthropic-adaptive');
  assert.equal(of({ provider: 'anthropic', model: 'claude-opus-4-7' }).dialect, 'anthropic-adaptive');
  assert.equal(of({ provider: 'anthropic', model: 'claude-3-5-sonnet-20241022' }).dialect, 'anthropic-budget');
  assert.equal(of({ provider: 'gemini', model: 'gemini-2.5-flash' }).dialect, 'gemini-budget');
  assert.deepEqual(of({ provider: 'gemini', model: 'gemini-2.5-pro' }).levels, ALL_SEVEN);
  assert.deepEqual(of({ provider: 'gemini', model: 'gemini-2.5-pro' }).values, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(of({ provider: 'gemini', model: 'gemini-3-pro' }).dialect, 'gemini-level');
  assert.equal(of({ provider: 'gemini', model: 'gemini-1.5-flash' }).dialect, 'gemini-budget');
  assert.equal(of({ provider: 'ollama', model: 'gpt-oss:20b' }).dialect, 'ollama-level');
  assert.equal(of({ provider: 'ollama', model: 'llama3.1:8b' }).dialect, 'ollama-bool');
  assert.equal(of({ provider: 'agent_router', model: 'claude-3-5-sonnet' }).dialect, 'openai');
});

test('a level maps onto the values a model accepts: same value, else the nearest, max is the strongest, off is none or minimal', () => {
  assert.equal(nativeValue('medium', ['low', 'medium', 'high']), 'medium');
  assert.equal(nativeValue('max', ['low', 'medium', 'high']), 'high');
  assert.equal(nativeValue('max', ['none', 'low', 'medium', 'high', 'xhigh']), 'xhigh');
  assert.equal(nativeValue('off', ['low', 'medium', 'high']), null);
  assert.equal(nativeValue('off', ['minimal', 'low']), 'minimal');
  assert.equal(nativeValue('off', ['none', 'minimal', 'low']), 'none');
  assert.equal(nativeValue('medium', ['low', 'high']), 'low', 'a tie takes the weaker one');
  assert.equal(nativeValue('auto', ['low']), null);
});

test('the request fields of every dialect', () => {
  assert.deepEqual(effortPatch('nemotron', 'medium').set, { chat_template_kwargs: { enable_thinking: true }, reasoning_budget: 4096 });
  assert.deepEqual(effortPatch('nemotron', 'off').set, { chat_template_kwargs: { enable_thinking: false } });
  assert.deepEqual(effortPatch('nemotron', 'auto').set, {}, 'auto sends nothing');
  assert.deepEqual(effortPatch('none', 'high').set, {});
  assert.deepEqual(effortPatch('openai', 'high', ['low', 'medium', 'high']).set, { reasoning_effort: 'high' });
  assert.deepEqual(effortPatch('openai', 'off', ['low', 'medium', 'high']).set, {}, 'a level the model has no value for sends nothing');
  assert.deepEqual(effortPatch('anthropic-budget', 'low').set, { thinking: { type: 'enabled', budget_tokens: 1024 } });
  assert.deepEqual(effortPatch('anthropic-budget', 'low').remove, ['temperature']);
  assert.deepEqual(effortPatch('anthropic-adaptive', 'high', ['low', 'medium', 'high', 'xhigh', 'max']).set, { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
  assert.deepEqual(effortPatch('anthropic-adaptive', 'off').set, { thinking: { type: 'disabled' } });
  assert.deepEqual(effortPatch('openrouter', 'max', ['low', 'medium', 'high']).set, { reasoning: { effort: 'high' } });
  assert.deepEqual(effortPatch('openrouter', 'off', ['none', 'low']).set, { reasoning: { effort: 'none' } });
  assert.equal(ollamaThink('ollama-bool', 'off'), false);
  assert.equal(ollamaThink('ollama-bool', 'max'), true);
  assert.equal(ollamaThink('ollama-bool', 'auto'), undefined);
  assert.equal(ollamaThink('ollama-level', 'max', ['low', 'medium', 'high']), 'high');
  assert.equal(ollamaThink('ollama-level', 'off', ['low', 'medium', 'high']), 'low');
  assert.deepEqual(geminiThinkingConfig('gemini-budget', 'off'), { thinkingBudget: 0 });
  assert.deepEqual(geminiThinkingConfig('gemini-budget', 'high'), { thinkingBudget: 12_000 });
  assert.deepEqual(geminiThinkingConfig('gemini-level', 'medium'), { thinkingLevel: 'MEDIUM' });
  assert.equal(geminiThinkingConfig('gemini-level', 'auto'), undefined);
});

test('a budget raises max_tokens above it, and auto leaves the body alone', () => {
  const base = { model: 'm', temperature: 0.1, max_tokens: 8192 };
  const nemotron = applyEffortPatch(base, effortPatch('nemotron', 'max'));
  assert.equal(nemotron.max_tokens, 32_000, 'the budget plus room for the answer, capped at 32000');
  assert.equal(applyEffortPatch(base, effortPatch('nemotron', 'low')).max_tokens, 1024 + 8192);
  assert.equal(nemotron.temperature, 0.1);
  assert.equal(applyEffortPatch(base, effortPatch('nemotron', 'auto')), base, 'auto leaves the body as it was');
});

test('wire: NVIDIA Nemotron gets enable_thinking and a reasoning budget, and its reasoning_content comes back for the log', async (t) => {
  const sent = spyFetch(t, () => openaiReply({ content: 'ok', reasoning_content: 'I should finish.' }));
  const reply = await callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS, effort: 'low' });
  const body = bodyOf(sent[0]);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: true });
  assert.equal(body.reasoning_budget, 1024);
  assert.equal(body.max_tokens, 16_384);
  assert.equal(reply.reasoning, 'I should finish.');
  assert.equal(reply.effortSent?.dialect, 'nemotron');
  assert.deepEqual(reply.effortSent?.fields, { chat_template_kwargs: { enable_thinking: true }, reasoning_budget: 1024 });

  sent.length = 0;
  const auto = await callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS });
  const autoBody = bodyOf(sent[0]);
  for (const field of ['chat_template_kwargs', 'reasoning_budget', 'reasoning_effort']) assert.equal(field in autoBody, false, `auto sends no ${field}`);
  assert.equal(auto.effortSent, null);
});

test('wire: a custom OpenAI endpoint gets reasoning_effort (both xhigh and max), learns supported values, and falls back cleanly if refused', async (t) => {
  let calls = 0;
  const sent = spyFetch(t, () => {
    calls += 1;
    if (calls === 2) return jsonResponse({ error: { message: "Invalid value: 'max'. Supported values are: 'low', 'medium', 'high', 'xhigh'." } }, 400);
    if (calls === 4) return jsonResponse({ error: { message: 'Unsupported parameter: reasoning_effort' } }, 400);
    return openaiReply();
  });
  const settings = {
    provider: 'my-gw',
    model: 'custom/reasoner',
    apiKey: 'k',
    customProviders: { 'my-gw': { id: 'my-gw', displayName: 'Gateway', protocol: 'openai', baseUrl: 'https://gw.example/v1', keyMode: 'key', models: [] } }
  } as any;
  const replyXHigh = await callProviderWithTools('my-gw', settings, HISTORY, '', { tools: TOOLS, effort: 'xhigh' });
  assert.equal(bodyOf(sent[0]).reasoning_effort, 'xhigh');
  assert.equal(replyXHigh.effortSent?.level, 'xhigh');

  const replyMax = await callProviderWithTools('my-gw', settings, HISTORY, '', { tools: TOOLS, effort: 'max' });
  assert.equal(bodyOf(sent[1]).reasoning_effort, 'max');
  assert.equal(bodyOf(sent[2]).reasoning_effort, 'xhigh', 'learned Supported values are and retried with xhigh');
  assert.equal(replyMax.effortSent?.fields.reasoning_effort, 'xhigh');

  const replyFallback = await callProviderWithTools('my-gw', settings, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.equal('reasoning_effort' in bodyOf(sent[4]), false, 'refused effort retried without reasoning_effort');
  assert.equal(replyFallback.effortSent, null);
  assert.equal(effortSupportOf(settings).dialect, 'none');
});

test('a custom endpoint lists allowed reasoning_effort levels without quoting the rejected value', async (t) => {
  const settings = {
    provider: 'gw', model: 'reasoner', apiKey: 'key',
    customProviders: {
      gw: { id: 'gw', displayName: 'Gateway', protocol: 'openai', baseUrl: 'https://gw.example/v1', keyMode: 'apiKey', models: [], createdAt: 1, updatedAt: 1 }
    }
  } satisfies LlmSettings;
  const message = 'reasoning_effort must be one of: none, low, high, max (request id: abc)';
  const sent = spyFetch(t, (request) => bodyOf(request).reasoning_effort === 'medium'
    ? jsonResponse({ error: { message, type: 'invalid_request_error', param: 'reasoning_effort' } }, 400)
    : openaiReply());
  for (const effort of [routineEffortOf('max'), routineEffortOf('max'), normalizeEffort('max')]) {
    await callProviderWithTools('gw', settings, HISTORY, '', { tools: TOOLS, effort });
  }
  assert.deepEqual(sent.map((request) => bodyOf(request).reasoning_effort), ['medium', 'low', 'low', 'max']);
  assert.deepEqual(effortSupportOf(settings).values, ['none', 'low', 'high', 'max']);
  assert.equal(refusedEffortField(422, message, { reasoning_effort: 'medium' }), true);
  assert.equal(refusedEffortField(400, message, { reasoning_effort: 'high' }), false);
  assert.equal(refusedEffortField(400, message, { reasoning: { effort: 'medium' } }), false);
  assert.equal(refusedEffortField(400, 'other_' + message, { reasoning_effort: 'medium' }), false);
  assert.equal(refusedEffortField(503, message, { reasoning_effort: 'medium' }), false);
});

test('wire: OpenAI reasoning models get reasoning_effort, no temperature, and max_completion_tokens', async (t) => {
  const sent = spyFetch(t, () => openaiReply());
  await callProviderWithTools('openai', { provider: 'openai', apiKey: 'sk', model: 'o3' }, HISTORY, '', { tools: TOOLS, effort: 'medium' });
  const body = bodyOf(sent[0]);
  assert.equal(body.reasoning_effort, 'medium');
  assert.equal('temperature' in body, false);
  assert.equal('max_tokens' in body, false);
  assert.equal(body.max_completion_tokens, 16_384);

  sent.length = 0;
  await callProviderWithTools('openai', { provider: 'openai', apiKey: 'sk', model: 'gpt-4o-mini' }, HISTORY, '', { tools: TOOLS, effort: 'high' });
  const miniBody = bodyOf(sent[0]);
  assert.equal(miniBody.reasoning_effort, 'high');
  assert.equal(miniBody.temperature, 0.1, 'non-reasoner OpenAI model keeps temperature and max_tokens');
});

test('wire: a 400 that lists the accepted values is learned, the round is sent again with one of them, and later calls use it', async (t) => {
  let calls = 0;
  const sent = spyFetch(t, () => {
    calls += 1;
    return calls === 1
      ? jsonResponse({ message: 'unknown variant `xhigh`, expected one of `none`, `low`, `medium`, `high`', code: 400 }, 400)
      : openaiReply();
  });
  const settings = { provider: 'openai', apiKey: 'sk', model: 'gpt-5.9-preview' };
  const reply = await callProviderWithTools('openai', settings, HISTORY, '', { tools: TOOLS, effort: 'max' });
  assert.equal(bodyOf(sent[0]).reasoning_effort, 'xhigh');
  assert.equal(bodyOf(sent[1]).reasoning_effort, 'high', 'max is now the strongest accepted value');
  assert.equal(reply.effortSent?.fields.reasoning_effort, 'high');
  assert.deepEqual(effortSupportOf(settings).levels, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortSupportOf(settings).values, ['none', 'low', 'medium', 'high']);
});

test('wire: a 400 that refuses the field sends the round again without it, and the model never gets it again', async (t) => {
  let calls = 0;
  const sent = spyFetch(t, () => {
    calls += 1;
    return calls === 1 ? jsonResponse({ message: 'Validation: Unsupported parameter(s): `reasoning_budget`', code: 400 }, 400) : openaiReply();
  });
  const reply = await callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.equal(sent.length, 2);
  assert.equal('reasoning_budget' in bodyOf(sent[1]), false);
  assert.equal(reply.effortSent, null);
  assert.equal(effortSupportOf(NEMOTRON).source, 'learned');

  await callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.equal(sent.length, 3, 'one request: nothing to refuse any more');
  assert.equal('reasoning_budget' in bodyOf(sent[2]), false);
});

test('wire: a 400 about something else is not taken for a refused effort', async (t) => {
  const sent = spyFetch(t, () => jsonResponse({ message: 'Invalid image', code: 400 }, 400));
  // The tool path words a failure like the chat path does (W2-L4): the curated provider text.
  await assert.rejects(callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS, effort: 'high' }), /NVIDIA API Error \(400\): .*Invalid image/s);
  assert.equal(sent.length, 1);
  assert.equal(effortSupportOf(NEMOTRON).source, 'registry');
});

test('wire: Ollama gets think from /api/show, and a model that refuses it gets the round again without it', async (t) => {
  const sent = spyFetch(t, (request) => {
    if (request.url.endsWith('/api/show')) return jsonResponse({ capabilities: ['completion', 'tools', 'thinking'] });
    if (isJsonObject(request.body) && request.body.think !== undefined && request.body.model === 'old:1b') {
      return jsonResponse({ error: '"old:1b" does not support thinking' }, 400);
    }
    return jsonResponse({ message: { role: 'assistant', content: 'ok', thinking: 'hmm' }, done: true });
  });
  const reply = await callProviderWithTools('ollama', { provider: 'ollama', model: 'qwen3:8b', baseUrl: 'http://localhost:11434' }, HISTORY, '', { tools: TOOLS, effort: 'off' });
  const chat = sent.filter((r) => r.url.endsWith('/api/chat'));
  assert.equal(bodyOf(chat[0]).think, false);
  assert.equal(reply.reasoning, 'hmm');
  assert.equal(reply.effortSent?.dialect, 'ollama-bool');

  const old = await callProviderWithTools('ollama', { provider: 'ollama', model: 'old:1b', baseUrl: 'http://localhost:11434' }, HISTORY, '', { tools: TOOLS, effort: 'high' });
  const oldChat = sent.filter((r) => r.url.endsWith('/api/chat') && isJsonObject(r.body) && r.body.model === 'old:1b');
  assert.equal(oldChat.length, 2);
  assert.equal(bodyOf(oldChat[0]).think, true);
  assert.equal('think' in bodyOf(oldChat[1]), false);
  assert.equal(old.effortSent, null);
});

test('all UI levels are shown for Ollama on/off models while keeping off=false and thinking=true on the wire', async (t) => {
  spyFetch(t, () => jsonResponse({ capabilities: ['completion', 'tools', 'thinking'], thinking: { values: [true, false] } }));
  const support = await resolveEffortSupport({ provider: 'ollama', model: 'qwen3:8b' });
  assert.equal(support.dialect, 'ollama-bool');
  assert.deepEqual(support.levels, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('discovery: Ollama /api/show thinking.values decides the dialect and the levels', async () => {
  assert.deepEqual(readOllamaShow({ capabilities: ['thinking'], thinking: { values: ['low', 'medium', 'high'] } }, 'gpt-oss:20b'), { reasoning: true, dialect: 'ollama-level', values: ['low', 'medium', 'high'] });
  assert.deepEqual(readOllamaShow({ thinking: { values: [true, false] } }, 'qwen3'), { reasoning: true, dialect: 'ollama-bool' });
  assert.deepEqual(readOllamaShow({ thinking: { values: [false] } }, 'llama'), { reasoning: false });
  assert.deepEqual(readOllamaShow({ capabilities: ['completion', 'tools'] }, 'llama'), { reasoning: false });
  assert.equal(readOllamaShow({}, 'x'), null, 'an old server says nothing');
});

test('discovery: an Ollama model that reports no thinking takes no effort, even when the list would guess one', async (t) => {
  spyFetch(t, () => jsonResponse({ capabilities: ['completion', 'tools'] }));
  const support = await resolveEffortSupport({ provider: 'ollama', model: 'gpt-oss:20b' });
  assert.equal(support.dialect, 'none');
  assert.equal(support.source, 'endpoint');
});

test('discovery: OpenRouter, Gemini and Anthropic model lists say which models reason and with which values', () => {
  rememberOpenRouterList({ provider: 'openrouter' }, [
    { id: 'meta/llama-3', supported_parameters: ['tools'] },
    { id: 'deepseek/r1', supported_parameters: ['tools', 'reasoning'], reasoning: { supported_efforts: ['low', 'medium', 'high'] } }
  ]);
  assert.equal(effortSupportOf({ provider: 'openrouter', model: 'meta/llama-3' }).dialect, 'none');
  assert.deepEqual(effortSupportOf({ provider: 'openrouter', model: 'deepseek/r1' }).levels, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortSupportOf({ provider: 'openrouter', model: 'deepseek/r1' }).values, ['low', 'medium', 'high']);

  rememberGeminiList({ provider: 'gemini' }, [{ name: 'models/gemini-2.5-flash', thinking: true }, { name: 'models/gemini-2.0-flash', thinking: false }]);
  assert.equal(effortSupportOf({ provider: 'gemini', model: 'gemini-2.5-flash' }).source, 'endpoint');
  assert.equal(effortSupportOf({ provider: 'gemini', model: 'gemini-2.0-flash' }).dialect, 'none');

  rememberAnthropicList({ provider: 'anthropic' }, [
    { id: 'claude-x-adaptive', capabilities: { thinking: { supported: true, types: { adaptive: { supported: true } } }, effort: { low: { supported: true }, high: { supported: true }, max: { supported: true } } } },
    { id: 'claude-x-budget', capabilities: { thinking: { supported: true, types: { enabled: { supported: true } } } } },
    { id: 'claude-x-plain', capabilities: { thinking: { supported: false } } }
  ]);
  const adaptive = effortSupportOf({ provider: 'anthropic', model: 'claude-x-adaptive' });
  assert.equal(adaptive.dialect, 'anthropic-adaptive');
  assert.deepEqual(adaptive.levels, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(adaptive.values, ['none', 'low', 'high', 'max'], 'only the effort values the model lists, plus none for off');
  assert.equal(effortSupportOf({ provider: 'anthropic', model: 'claude-x-budget' }).dialect, 'anthropic-budget');
  assert.equal(effortSupportOf({ provider: 'anthropic', model: 'claude-x-plain' }).dialect, 'none');
});

test('discovery: the OpenRouter model fetch records reasoning support on the way', async (t) => {
  spyFetch(t, () => jsonResponse({ data: [{ id: 'x/thinker', supported_parameters: ['reasoning'] }, { id: 'x/plain', supported_parameters: ['tools'] }] }));
  await fetchAvailableModels({ provider: 'openrouter', apiKey: 'or' }, true);
  assert.equal(effortSupportOf({ provider: 'openrouter', model: 'x/thinker' }).source, 'endpoint');
  assert.equal(effortSupportOf({ provider: 'openrouter', model: 'x/plain' }).dialect, 'none');
});

test('learnValuesFromError reads the NIM wording and ignores a text without a list', () => {
  const settings = { provider: 'nvidia', model: 'x/y' };
  assert.equal(learnValuesFromError(settings, 'openai', 'unknown variant `zzz`, expected one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`', 'zzz'), true);
  assert.deepEqual(effortSupportOf(settings).levels, ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortSupportOf(settings).values, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(learnValuesFromError(settings, 'openai', 'Unsupported parameter(s): `reasoning_effort`', 'low'), false);
  // An "expected one of" about another field (tool_choice) is not the model's effort values.
  const other = { provider: 'nvidia', model: 'x/z' };
  assert.equal(learnValuesFromError(other, 'openai', 'tool_choice: unknown variant `any`, expected one of `none`, `auto`', 'low'), false);
  assert.equal(effortSupportOf(other).source, 'registry');
});

test('wire: Gemini gets generationConfig.thinkingConfig', async (t) => {
  const sent = spyFetch(t, () => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, index: 0 }] })}\r\n\r\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  ));
  const reply = await callProviderWithTools('gemini', { provider: 'gemini', apiKey: 'AIza', model: 'gemini-2.5-flash' }, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.deepEqual(objOf(bodyOf(sent[0]).generationConfig).thinkingConfig, { thinkingBudget: 12_000 });
  assert.deepEqual(reply.effortSent?.fields, { thinkingConfig: { thinkingBudget: 12_000 } });
});

test('Max never asks for more than 32000 tokens, the cap of Claude Opus 4', () => {
  const body = applyEffortPatch({ model: 'm', temperature: 0.1, max_tokens: 8192 }, effortPatch('anthropic-budget', 'max'));
  assert.equal(body.max_tokens, 32_000);
  assert.ok((body.thinking as any).budget_tokens < (body.max_tokens as number), 'the budget stays below max_tokens');
});

test('wire: a token limit raised by the effort and refused sends the round again without the effort', async (t) => {
  let calls = 0;
  const sent = spyFetch(t, () => (++calls === 1 ? jsonResponse({ error: { message: 'max_tokens: 32000 > 16000, which is the maximum allowed' } }, 400) : openaiReply()));
  await callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS, effort: 'max' });
  assert.equal(sent.length, 2);
  const body1 = bodyOf(sent[1]);
  assert.equal(body1.max_tokens, 16_384);
  assert.equal('reasoning_budget' in body1, false);
});

test('wire: a 400 that only mentions reasoning_details is not a refused effort', async (t) => {
  const sent = spyFetch(t, () => jsonResponse({ message: 'messages[2].reasoning_details is not allowed' }, 400));
  await assert.rejects(callProviderWithTools('openrouter', { provider: 'openrouter', apiKey: 'or', model: 'x/y' }, HISTORY, '', { tools: TOOLS, effort: 'high' }));
  assert.equal(sent.length, 1, 'no retry: the effort was not what was refused');
});

test('wire: OpenRouter reasoning_details go back to OpenRouter only', async (t) => {
  const history = [...HISTORY, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'finish', arguments: '{}' } }], reasoning_details: [{ type: 'reasoning.text', text: 'x' }] }, { role: 'tool', tool_call_id: 'c1', content: 'ok' }];
  const sent = spyFetch(t, () => openaiReply());
  await callProviderWithTools('openrouter', { provider: 'openrouter', apiKey: 'or', model: 'x/y' }, history, '', { tools: TOOLS });
  assert.ok(listOf(bodyOf(sent[0]).messages).some((m) => Array.isArray(objOf(m).reasoning_details)));
  await callProviderWithTools('nvidia', NEMOTRON, history, '', { tools: TOOLS });
  assert.ok(listOf(bodyOf(sent[1]).messages).every((m) => !('reasoning_details' in objOf(m))), 'NIM refuses unknown message fields');
});

test('wire: a level the model does not offer is sent as the nearest one it does (Off on Gemini 2.5 Pro is Low)', async (t) => {
  const sent = spyFetch(t, () => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, index: 0 }] })}\r\n\r\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  ));
  await callProviderWithTools('gemini', { provider: 'gemini', apiKey: 'AIza', model: 'gemini-2.5-pro' }, HISTORY, '', { tools: TOOLS, effort: 'off' });
  assert.deepEqual(objOf(bodyOf(sent[0]).generationConfig).thinkingConfig, { thinkingBudget: 1024 }, 'never thinkingBudget 0, which 2.5 Pro refuses');
  // Even after Gemini model list discovery populates endpoint capabilities, 2.5 Pro must still avoid 0.
  rememberGeminiList({ provider: 'gemini' }, [{ name: 'models/gemini-2.5-pro', thinking: true }]);
  await callProviderWithTools('gemini', { provider: 'gemini', apiKey: 'AIza', model: 'gemini-2.5-pro' }, HISTORY, '', { tools: TOOLS, effort: 'off' });
  assert.deepEqual(objOf(bodyOf(sent[1]).generationConfig).thinkingConfig, { thinkingBudget: 1024 });
});

test('wire: Gemini that refuses the thinkingConfig gets the round again without it', async (t) => {
  let calls = 0;
  const sent = spyFetch(t, () => (++calls === 1
    ? jsonResponse({ error: { code: 400, message: 'Thinking level is not supported for this model.', status: 'INVALID_ARGUMENT' } }, 400)
    : new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, index: 0 }] })}\r\n\r\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })));
  const reply = await callProviderWithTools('gemini', { provider: 'gemini', apiKey: 'AIza', model: 'gemini-3-flash' }, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.equal(sent.length, 2);
  const cfg = bodyOf(sent[1]).generationConfig;
  assert.equal(isJsonObject(cfg) ? cfg.thinkingConfig : undefined, undefined);
  assert.equal(reply.effortSent, null);
});

test('wire: OpenAI reasoning models never get a temperature, not even on Auto', async (t) => {
  const sent = spyFetch(t, () => openaiReply());
  await callProviderWithTools('openai', { provider: 'openai', apiKey: 'sk', model: 'gpt-5.5' }, HISTORY, '', { tools: TOOLS });
  const body = bodyOf(sent[0]);
  assert.equal('temperature' in body, false);
  assert.equal('max_tokens' in body, false);
  assert.equal(body.max_completion_tokens, 16_384);
});

test('a level that thinks is never sent as Off: Low on an on/off model is Medium (on), not Off', () => {
  assert.equal(nearestSupportedLevel('low', ['auto', 'off', 'medium']), 'medium');
  assert.equal(nearestSupportedLevel('max', ['auto', 'off', 'medium']), 'medium');
  assert.equal(nearestSupportedLevel('off', ['auto', 'low', 'medium', 'high']), 'low', 'Off on a model that cannot stop thinking is its lowest level');
  assert.equal(nearestSupportedLevel('high', ['auto', 'off']), 'auto', 'a thinking level is never Off: with nothing else, nothing is sent');
  assert.equal(nearestSupportedLevel('high', ['auto']), 'auto');
});

test('wire: built-in Anthropic on the tool path posts to /v1/messages and sends Messages effort field', async (t) => {
  const sent = spyFetch(t, () => new Response(JSON.stringify({
    content: [{ type: 'text', text: 'done' }],
    usage: { input_tokens: 5, output_tokens: 2 }
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const reply = await callProviderWithTools('anthropic', { provider: 'anthropic', apiKey: 'sk', model: 'claude-sonnet-4-5-20250929' }, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.equal(sent[0].url, 'https://api.anthropic.com/v1/messages');
  const body = bodyOf(sent[0]);
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 12_000 });
  assert.equal(body.max_tokens, 20_192);
  assert.equal(reply.effortSent?.dialect, 'anthropic-budget');
  assert.equal(reply.effortSent?.level, 'high');
});

test('Anthropic thinking and redacted_thinking blocks replay before tool_use, unsigned thinking drops, and OpenAI/Ollama strip thinkingBlocks', async (t) => {
  const { readAnthropicStream } = await import('../../src/background/llm/stream.ts');
  const { toAnthropicMessagesPayload } = await import('../../src/background/llm/anthropicTools.ts');
  const { toOllamaMessages, withTypedToolCalls } = await import('../../src/background/llm/index.ts');

  const sse = [
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"enc_xyz"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"thinking","thinking":"unsigned"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"tu_1","name":"finish","input":{"answer":"ok"}}}\n\n',
    'data: [DONE]\n\n'
  ].join('');
  const parsed = await readAnthropicStream(new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  assert.deepEqual(parsed.thinkingBlocks, [
    { type: 'thinking', thinking: 'step 1', signature: 'sig_abc' },
    { type: 'redacted_thinking', data: 'enc_xyz' }
  ]);

  const messages = [
    { role: 'user', content: 'Go' },
    {
      role: 'assistant',
      content: 'Calling finish',
      thinkingBlocks: parsed.thinkingBlocks,
      tool_calls: [{ id: 'tu_1', function: { name: 'finish', arguments: '{"answer":"ok"}' } }]
    },
    { role: 'tool', tool_call_id: 'tu_1', content: 'done' }
  ];
  const payload = toAnthropicMessagesPayload(messages);
  assert.deepEqual(payload.messages[1], {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'step 1', signature: 'sig_abc' },
      { type: 'redacted_thinking', data: 'enc_xyz' },
      { type: 'text', text: 'Calling finish' },
      { type: 'tool_use', id: 'tu_1', name: 'finish', input: { answer: 'ok' } }
    ]
  });

  assert.equal('thinkingBlocks' in withTypedToolCalls(messages)[1], false);
  assert.equal('thinkingBlocks' in toOllamaMessages(messages)[1], false);

  const sent = spyFetch(t, () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  const reply = await callProviderWithTools('anthropic', { provider: 'anthropic', apiKey: 'sk', model: 'claude-sonnet-4-5-20250929' }, [{ role: 'user', content: 'Go' }], '', { tools: TOOLS, effort: 'high' });
  assert.deepEqual(reply.thinkingBlocks, parsed.thinkingBlocks);
  assert.equal(sent.length, 1);
});

test('incidental 400 mentioning thinking does not disable effort, and refused effort expires after TTL', async (t) => {
  assert.equal(
    refusedEffortField(400, 'messages.1.content.0: Expected `thinking` or `redacted_thinking`, but found `tool_use`.', { thinking: { type: 'enabled' } }),
    false
  );
  assert.equal(
    refusedEffortField(400, 'Unsupported parameter: `thinking`', { thinking: { type: 'enabled' } }),
    true
  );

  let now = 1_000_000;
  const origNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = origNow; });

  let calls = 0;
  const sent = spyFetch(t, () => {
    calls += 1;
    return calls === 1 ? jsonResponse({ message: 'Unsupported parameter(s): `reasoning_budget`', code: 400 }, 400) : openaiReply();
  });
  await callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.equal(effortSupportOf(NEMOTRON).source, 'learned');

  now += 6 * 60 * 1000;
  assert.equal(effortSupportOf(NEMOTRON).source, 'registry');
  await callProviderWithTools('nvidia', NEMOTRON, HISTORY, '', { tools: TOOLS, effort: 'high' });
  assert.equal('reasoning_budget' in bodyOf(sent.at(-1)), true);
});

test('wire: custom Anthropic endpoint learns accepted adaptive effort values and falls back cleanly if refused', async (t) => {
  let calls = 0;
  const sent = spyFetch(t, () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: { message: 'unknown variant `max`, expected one of `low`, `medium`, `high`' } }, 400);
    if (calls === 3) return jsonResponse({ error: { message: 'Unsupported parameter: `thinking`' } }, 400);
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 4, output_tokens: 2 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });
  const settings = {
    provider: 'my-ant',
    model: 'claude-opus-4-7',
    customProviders: { 'my-ant': { id: 'my-ant', displayName: 'Ant Proxy', protocol: 'anthropic', baseUrl: 'https://ant.example/v1', keyMode: 'none', models: [] } }
  } as any;

  const learnedReply = await callProviderWithTools('my-ant', settings, HISTORY, '', { tools: TOOLS, effort: 'max' });
  assert.equal(objOf(bodyOf(sent[0]).output_config).effort, 'max');
  assert.equal(objOf(bodyOf(sent[1]).output_config).effort, 'high');
  assert.equal(learnedReply.effortSent?.level, 'max');

  const refusedReply = await callProviderWithTools('my-ant', settings, HISTORY, '', { tools: TOOLS, effort: 'medium' });
  assert.equal('thinking' in bodyOf(sent[3]), false);
  assert.equal(refusedReply.effortSent, null);
  assert.equal(effortSupportOf(settings).dialect, 'none');
});
