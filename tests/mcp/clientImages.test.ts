/**
 * The picture's journey through the MCP client: src/background/mcp/client.ts.
 *
 * The rule that shapes the whole design: a `role:'tool'` message can only carry TEXT on every
 * provider (OpenAI's own type says so, and Ollama's converter builds `images` only for a user
 * message). So a picture travels in ONE `role:'user'` message AFTER the complete tool block.
 *
 * Getting this shape wrong is quiet and expensive: an interleaved user message breaks the
 * tool-call pairing that OpenAI-compatible servers and Ollama's chat template validate, and the
 * run dies with an opaque 400 on a round where the model asked for two tools.
 *
 * What these tests hold on to:
 *   1. The picture is NOT in the tool message; it is in a user message that follows the block.
 *   2. With two tool calls in one round the order is assistant, tool, tool, user - never
 *      assistant, tool, user, tool.
 *   3. The history row carries the picture's id and size, and NOT the bytes.
 *   4. After three pictures, only the last two keep their bytes, and the tool block above the
 *      trimmed one is still contiguous.
 *   5. A provider that refuses a picture does not end the run: the round is retried once without
 *      the pictures, and the tool is no longer offered.
 *   6. A model known to be blind is not offered the screenshot tool at all.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { KEPT_PICTURES, TarkMCPClient, TRIMMED_PICTURE_TEXT, UNSEEN_PICTURE_TEXT, carriesPicture, looksLikeImageRejection, pictureBlocks, stripPictures, trimPictures } from '../../src/background/mcp/client.ts';
import { SAME_PICTURE_NOTE } from '../../src/background/mcp/server.ts';
import type { Message } from '../../src/background/mcp/client.ts';
import type { RunRecorder } from '../../src/background/mcp/client.ts';
import { cdp } from '../../src/background/browser/cdp.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import { fakeDom, link } from '../helpers/fakeDom.ts';
import { clearVisionCache } from '../../src/background/llm/vision.ts';
import type { RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import type { ScreenshotDeps } from '../../src/background/browser/screenshot.ts';
import type { HistoryEntry, RunStatus } from '../../src/background/types.ts';
import type { JsonObject } from '../../src/shared/json.ts';

const PAGE_URL = 'https://shop.test/items';

/** A JPEG header that says w by h, base64. */
function jpeg(w: number, h: number): string {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    (h >> 8) & 0xff, h & 0xff,
    (w >> 8) & 0xff, w & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9
  ]).toString('base64');
}

/** One tool call of a provider answer. */
function toolCall(name: string, args: JsonObject = {}, id = 'call_1') {
  return {
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      },
      finish_reason: 'tool_calls'
    }]
  };
}

/** Two tool calls in one round, which is the round the shape has to survive. */
function twoToolCalls(first: { name: string; args?: JsonObject }, second: { name: string; args?: JsonObject }) {
  return {
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: first.name, arguments: JSON.stringify(first.args ?? {}) } },
          { id: 'c2', type: 'function', function: { name: second.name, arguments: JSON.stringify(second.args ?? {}) } }
        ]
      },
      finish_reason: 'tool_calls'
    }]
  };
}

function makeRecorder(contextWindowTokens?: number) {
  const history: Array<HistoryEntry> = [];
  const planSteps: Array<{ text: string; status: string }> = [];
  const statuses: Array<{ status: RunStatus; pauseReason?: string | null }> = [];
  const recorder: RunRecorder = {
    contextWindowTokens,
    history,
    planSteps,
    autoApprovePlan: true,
    recordEntry: (entry) => { history.push(entry); },
    setRunStatus: (status, pauseReason) => { statuses.push({ status, pauseReason }); },
    setPlanSteps: (steps) => { planSteps.length = 0; planSteps.push(...steps); },
    setPendingApproval: () => {},
    resolvePendingApproval: (status, pauseReason) => { statuses.push({ status, pauseReason }); },
    endRun: (status, row) => { if (row) history.push(row); statuses.push({ status }); return true; }
  };
  return { recorder, history, statuses };
}

function makeRuntime(): RunRuntime {
  return {
    threadId: '101',
    ownerTabId: 101,
    bootId: 'boot-1',
    control: {
      pauseRequested: false,
      stopRequested: false,
      stepSignal: () => new AbortController().signal,
      abortStep: () => {},
      isUserAbort: () => false,
      snapshot: () => ({ pauseRequested: false, stopRequested: false })
    },
    tabs: { activeTabId: 101, ownerTabId: 101 },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: async () => ({ provider: 'openrouter', model: 'test-model' } as any),
    llm: { complete: async () => ({ text: '', provider: 'p', model: 'm', meta: {} }) },
    browser: {
      tabInfo: async (id: number) => {
        const tab = await (globalThis as any).chrome.tabs.get(id).catch(() => null);
        if (!tab) return null;
        return { url: tab.url ?? '', title: tab.title ?? '', windowId: 1, groupId: -1, status: 'complete' };
      },
      isTabInScope: async () => true,
      waitForTabComplete: async () => {},
      waitDomQuiet: async () => {}
    } as any,
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} }
  };
}

/** A capture path that answers with a picture of the given size, and nothing from Chrome. */
function changingCapture(width = 1280, height = 720): (tabId: number) => ScreenshotDeps {
  let seq = 0;
  return () => ({
    isTabInScope: async () => true,
    sendCommand: async () => ({ data: jpeg(width, height) }),
    page: {
      tabUrl: async () => PAGE_URL,
      probe: async () => ({ width, height, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 }),
      signature: async () => {
        seq += 1;
        return { interactiveHash: 'a', textHash: `b-${seq}` };
      },
      hideUi: async () => true,
      showUi: async () => {}
    }
  });
}

function fakeCapture(width = 1280, height = 720): (tabId: number) => ScreenshotDeps {
  return () => ({
    isTabInScope: async () => true,
    sendCommand: async () => ({ data: jpeg(width, height) }),
    page: {
      tabUrl: async () => PAGE_URL,
      probe: async () => ({ width, height, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 }),
      signature: async () => ({ interactiveHash: 'a', textHash: 'b' }),
      hideUi: async () => true,
      showUi: async () => {}
    }
  });
}

/** A client over a fake page, with the model answered over the wire. Screenshots are scripted, not Chrome's. */
function withClient(
  t: any,
  options: {
    replies: Array<JsonObject>;
    provider?: string;
    capture?: (tabId: number) => ScreenshotDeps;
    capabilities?: Array<string>;
    screenshots?: string;
    contextWindowTokens?: number;
  }
) {
  clearVisionCache();
  const agentSettings: JsonObject = {
    provider: options.provider ?? 'openrouter',
    model: 'test-model',
    // The key the LLM layer's missing-key check reads before a request is dispatched.
    apiKey: 'test-key',
    maxSteps: 20,
    actionDelayMs: 1
  };
  if (options.screenshots) agentSettings.screenshots = options.screenshots;
  const fc = fakeChrome({
    tabs: { list: [{ id: 101, url: PAGE_URL, title: 'Items', windowId: 1 }] },
    tabGroups: true,
    dom: true,
    storage: {
      local: {
        data: {
          agent_settings: agentSettings
        }
      }
    },
    debugger: { commands: { 'Emulation.setFocusEmulationEnabled': {}, 'Input.dispatchMouseEvent': {} } },
    scripting: { executeScript: [{ result: 800 }] }
  });
  const restore = fc.install();
  t.after(async () => {
    await cdp.detachAll();
    restore();
  });
  const site = fakeDom({
    pages: [{ url: PAGE_URL, title: 'Items', text: ['Item 42 available for 99 USD'], elements: [link('Item 42 Details', PAGE_URL)] }]
  });
  site.attach(fc, 101);

  const requests: Array<{ url: string; body: any }> = [];
  const realFetch = globalThis.fetch;
  let index = 0;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const raw = typeof init?.body === 'string' ? init.body : '';
    let body: any;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    requests.push({ url, body });
    // Ollama's capability probe, so the vision check can answer for an Ollama model.
    if (url.endsWith('/api/show')) {
      return new Response(JSON.stringify({ model_info: {}, capabilities: options.capabilities ?? ['completion', 'tools'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    const reply: any = options.replies[index++];
    if (!reply) {
      return new Response(JSON.stringify({ error: { message: 'the model stopped answering' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    // The marker a test uses for "the provider refused this request".
    if (reply.__httpError) {
      return new Response(JSON.stringify({ error: { message: reply.message, metadata: reply.metadata } }), {
        status: reply.status ?? 400,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const runtime = makeRuntime();
  const rec = makeRecorder(options.contextWindowTokens);
  const client = new TarkMCPClient(runtime, rec.recorder);
  client.setScreenshotDeps(options.capture ?? fakeCapture());
  return { fc, site, client, rec, requests, runtime };
}

/** The messages of one request, as the provider received them. */
const messagesOf = (request: { body: any }): Array<any> => request.body?.messages ?? [];

function messageHistoryOf(client: TarkMCPClient): Array<Message> {
  return (client as any).messageHistory;
}

// ---------------------------------------------------------------------------------------------
// The message shape
// ---------------------------------------------------------------------------------------------

test('the picture is in a user message after the tool block, never in the tool message', async (t) => {
  const { client, requests } = withClient(t, {
    capture: changingCapture(),
    replies: [toolCall('take_screenshot'), toolCall('finish', { outcome: 'done', answer: 'It is there.' })]
  });
  await client.startTask('Look at the page');

  // The second request is the one that carries the picture back to the model.
  const messages = messagesOf(requests[1]);
  const toolMessages = messages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 1);
  assert.equal(typeof toolMessages[0].content, 'string', 'a tool message carries text only');
  assert.doesNotMatch(String(toolMessages[0].content), /base64,/, 'and no image data');

  // The opening picture of the page is in the first turn; the round's own picture follows its
  // tool block, so exactly one picture message comes after the tool result.
  const toolIndex = messages.indexOf(toolMessages[0]);
  const picture = messages.slice(toolIndex).filter(carriesPicture);
  assert.equal(picture.length, 1, 'exactly one message carries the picture of this round');
  assert.equal(picture[0].role, 'user', 'a picture travels in a user message');
  assert.ok(Array.isArray(picture[0].content));
  assert.ok(messages.indexOf(picture[0]) > toolIndex, 'the picture follows the tool result');
});

test('with two tool calls in one round the block stays contiguous: assistant, tool, tool, user', async (t) => {
  // This is the round that breaks an interleaved design. OpenAI-compatible servers validate that
  // the tool messages match the assistant's tool_calls array as one block.
  const { client, requests } = withClient(t, {
    capture: changingCapture(),
    replies: [
      twoToolCalls({ name: 'take_screenshot' }, { name: 'read_page' }),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  await client.startTask('Look, then read');

  const messages = messagesOf(requests[1]);
  const roles = messages.map((m) => m.role);
  const assistantAt = roles.lastIndexOf('assistant');
  assert.deepEqual(roles.slice(assistantAt), ['assistant', 'tool', 'tool', 'user'],
    'the two tool results are one block, and the picture follows it');
});

test('two pictures in one round travel in one user message, each with its own label', async (t) => {
  const { client, requests } = withClient(t, {
    capture: changingCapture(),
    replies: [
      twoToolCalls({ name: 'take_screenshot' }, { name: 'take_screenshot' }),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  await client.startTask('Look twice');

  const messages = messagesOf(requests[1]);
  const round = messages.slice(messages.map((m) => m.role).lastIndexOf('assistant'));
  const pictures = round.filter(carriesPicture);
  assert.equal(pictures.length, 1, 'one message, not one per tool call');
  const blocks = pictures[0].content as Array<any>;
  assert.equal(blocks.filter((b) => b.type === 'image_url').length, 2);
  // The run state rides on the last message of the request as one more text block (withRunState).
  assert.equal(blocks.filter((b) => b.type === 'text' && !String(b.text).startsWith('[Run state]')).length, 2, 'each picture has a label');
});

test('the picture reaches the provider as an OpenAI image_url data URL', async (t) => {
  const { client, requests } = withClient(t, {
    replies: [toolCall('take_screenshot'), toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Look at the page');

  const picture = messagesOf(requests[1]).filter(carriesPicture)[0];
  const image = (picture.content as Array<any>).find((b) => b.type === 'image_url');
  assert.match(image.image_url.url, /^data:image\/jpeg;base64,/);
});

test('the history row carries the picture id and size, and never the bytes', async (t) => {
  const { client, rec } = withClient(t, {
    replies: [toolCall('take_screenshot'), toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Look at the page');

  const row = rec.history.find((r) => (r as any).type === 'execution_result' && (r as any).imageId) as any;
  assert.ok(row, 'the step that took the picture has a row with an id');
  assert.equal(typeof row.imageId, 'string');
  assert.equal(row.imageWidth, 1280);
  assert.equal(row.imageHeight, 720);
  assert.doesNotMatch(JSON.stringify(row), /base64,|"data"/, 'no bytes in a history row');
});

test('the panel row says the picture was taken, not the whole base64', async (t) => {
  const { client, rec } = withClient(t, {
    replies: [toolCall('take_screenshot'), toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Look at the page');
  const row = rec.history.find((r) => (r as any).type === 'execution_result' && (r as any).imageId) as any;
  assert.match(row.message, /Captured the visible page/);
  assert.ok(row.message.length < 300, 'the row is a summary');
});

// ---------------------------------------------------------------------------------------------
// Trimming
// ---------------------------------------------------------------------------------------------

test('pictureBlocks puts each picture in its own text block pair', () => {
  const blocks = pictureBlocks([
    { type: 'image', data: 'AAA', mediaType: 'image/jpeg', imageId: 'a', imageWidth: 800, imageHeight: 600 },
    { type: 'image', data: 'BBB', mediaType: 'image/png', imageId: 'b', imageWidth: 400, imageHeight: 300 }
  ]);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].type, 'text');
  assert.match((blocks[0] as any).text, /800x600/);
  assert.equal(blocks[1].type, 'image_url');
  assert.equal((blocks[1] as any).image_url.url, 'data:image/jpeg;base64,AAA');
  assert.equal((blocks[3] as any).image_url.url, 'data:image/png;base64,BBB');
});

test('only the last two pictures keep their bytes, and the older one becomes text', () => {
  const history: Array<Message> = [];
  for (let i = 0; i < 3; i++) {
    history.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'take_screenshot', arguments: '{}' } }] }, { role: 'tool', tool_call_id: `c${i}`, content: `shot ${i}` }, {
      role: 'user',
      content: [
        { type: 'text', text: `picture ${i}` },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,IMG${i}` } }
      ]
    });
  }

  const trimmed = trimPictures(history);
  const withPictures = trimmed.filter(carriesPicture);
  assert.equal(withPictures.length, KEPT_PICTURES, 'only the last two keep their bytes');
  assert.equal(KEPT_PICTURES, 2, 'two, so a before and an after can be compared');
  assert.equal(trimmed.length, history.length, 'no message is added or removed');

  // The trimmed message keeps its text and says the picture is gone.
  const first = trimmed[2];
  assert.equal(first.role, 'user', 'still a user message, so the tool block is untouched');
  assert.equal(typeof first.content, 'string');
  assert.match(String(first.content), /picture 0/);
  assert.match(String(first.content), new RegExp(TRIMMED_PICTURE_TEXT.replaceAll(/[[\]]/g, String.raw`\$&`)));
});

test('the tool block above a trimmed picture is still contiguous', () => {
  const history: Array<Message> = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'take_screenshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'user', content: [{ type: 'text', text: 'p' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,A' } }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'take_screenshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'ok' },
    { role: 'user', content: [{ type: 'text', text: 'q' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,B' } }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c3', function: { name: 'take_screenshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: 'ok' },
    { role: 'user', content: [{ type: 'text', text: 'r' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,C' } }] }
  ];
  const trimmed = trimPictures(history);
  const roles = trimmed.map((m) => m.role);
  assert.deepEqual(roles, ['assistant', 'tool', 'user', 'assistant', 'tool', 'user', 'assistant', 'tool', 'user']);
  assert.equal(trimmed[0].tool_calls?.length, 1, 'the tool call that produced the trimmed picture is still there');
  assert.equal(trimmed[1].tool_call_id, 'c1');
});

test('the trim does not touch a history with two pictures or fewer', () => {
  const history: Array<Message> = [
    { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,A' } }] }
  ];
  assert.equal(trimPictures(history), history, 'the same array is returned, untouched');
});

test('stripPictures removes every picture and says so in its place', () => {
  const history: Array<Message> = [
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'user', content: [{ type: 'text', text: 'Here is the picture' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,A' } }] }
  ];
  const stripped = stripPictures(history);
  assert.equal(stripped.filter(carriesPicture).length, 0, 'no picture is left');
  assert.match(String(stripped[1].content), new RegExp(UNSEEN_PICTURE_TEXT.replaceAll(/[[\]]/g, String.raw`\$&`)));
  assert.match(String(stripped[1].content), /Here is the picture/, 'the label is kept');
  assert.equal(stripped[0].content, 'ok', 'the tool message is untouched');
});

test('only an image error is read as a refusal, not every provider failure', () => {
  assert.equal(looksLikeImageRejection('API error: 400 {"error":"this model does not support image input"}'), true);
  assert.equal(looksLikeImageRejection('API error: 422 unsupported image_url content'), true);
  // A timeout, a 500, or a 401 is not evidence about pictures, and retrying it as text would
  // hide a real failure.
  assert.equal(looksLikeImageRejection('API error: 500 internal server error'), false);
  assert.equal(looksLikeImageRejection('API error: 401 invalid api key'), false);
  assert.equal(looksLikeImageRejection('This operation was aborted'), false);
  assert.equal(looksLikeImageRejection(''), false);
});

// ---------------------------------------------------------------------------------------------
// The provider refuses the picture
// ---------------------------------------------------------------------------------------------

test('a context overflow never resends a request that already lost its opening picture during fitting', async (t) => {
  const { client, requests, rec } = withClient(t, {
    contextWindowTokens: 8192,
    replies: [
      { __httpError: true, status: 400, message: 'maximum context length exceeded' },
      toolCall('finish', { outcome: 'done', answer: 'unexpected retry' })
    ]
  });
  await client.startTask('Look');

  assert.equal(messagesOf(requests[0]).some(carriesPicture), false);
  assert.equal(requests.length, 1, 'fitting already removed the only picture');
  const failure = rec.history.find((entry) => entry.type === 'error');
  assert.ok(failure);
  assert.match(String(failure.content), /maximum context length exceeded/);
  assert.match(String(failure.content), /larger context window/i);
});

test('a second context overflow ends the run with actionable guidance', async (t) => {
  const { client, requests, rec } = withClient(t, {
    contextWindowTokens: 128_000,
    replies: [
      { __httpError: true, status: 400, message: 'context length exceeded' },
      { __httpError: true, status: 400, message: 'prompt is too long' }
    ]
  });
  await client.startTask('Look');

  assert.equal(requests.length, 2);
  const failure = rec.history.find((entry) => entry.type === 'error');
  assert.ok(failure);
  assert.match(String(failure.content), /prompt is too long/);
  assert.match(String(failure.content), /larger context window/i);
});

for (const contextWindowTokens of [128_000, 256_000, 1_000_000]) {
  test(`a ${contextWindowTokens}-token window retries a context overflow once with a smaller request`, async (t) => {
    const { client, requests, rec } = withClient(t, {
      contextWindowTokens,
      replies: [
        { __httpError: true, status: 400, message: 'maximum context length exceeded' },
        toolCall('finish', { outcome: 'done', answer: 'done' })
      ]
    });
    await client.startTask('Look');

    assert.equal(requests.length, 2);
    assert.ok(messagesOf(requests[0]).some(carriesPicture));
    assert.equal(messagesOf(requests[1]).some(carriesPicture), false);
    assert.ok(JSON.stringify(requests[1].body).length < JSON.stringify(requests[0].body).length);
    assert.ok(rec.history.some((entry) => entry.type === 'finish'));
  });
}

const screeningOutage = 'content safety screening is temporarily unavailable';
const routedOutage = JSON.stringify({ error: { message: screeningOutage } });

for (const provider of ['nvidia', 'openrouter']) {
  test(`${provider} image screening outage retries with page text and stays text-only for this run`, async (t) => {
    const failure = provider === 'nvidia' ? { message: screeningOutage } : {
      message: 'Provider returned error', metadata: { raw: routedOutage, previous_errors: [{ code: 429 }] }
    };
    const { client, requests, rec } = withClient(t, {
      provider,
      replies: [
        { __httpError: true, status: 503, ...failure },
        toolCall('get_page_elements'),
        toolCall('finish', { outcome: 'done', answer: 'Items' })
      ]
    });
    await client.startTask('Read the title');
    assert.equal(requests.length, 3);
    assert.ok(messagesOf(requests[0]).some(carriesPicture));
    for (const request of requests.slice(1)) {
      assert.equal(request.url, requests[0].url);
      assert.equal(messagesOf(request).some(carriesPicture), false);
      assert.match(JSON.stringify(request.body.messages), /Read the title/);
      assert.match(JSON.stringify(request.body.messages), /Item 42/);
      assert.doesNotMatch(JSON.stringify(request.body.messages), /Opening screenshot of the current screen is attached/);
      assert.doesNotMatch(JSON.stringify(request.body.tools), /"name":"take_screenshot"/);
    }
    assert.ok(rec.history.some((entry) => entry.type === 'finish'));
    assert.ok(rec.history.some((entry) => entry.type === 'user_goal' && entry.imageId));
  });
}

test('a different 503 with an old screening outage keeps vision on retry', async (t) => {
  const { client, requests } = withClient(t, {
    replies: [
      { __httpError: true, status: 503, message: 'Provider returned error', metadata: { raw: 'busy', previous_errors: [{ raw: routedOutage }] } },
      toolCall('finish', { outcome: 'done', answer: 'OK' })
    ]
  });
  await client.startTask('Read the title');
  assert.equal(requests.length, 2);
  assert.ok(messagesOf(requests[1]).some(carriesPicture));
});

test('a 503 on an already text-only request uses the normal retry budget', async (t) => {
  const { client, requests, rec } = withClient(t, {
    contextWindowTokens: 8192,
    replies: Array.from({ length: 6 }, () => ({ __httpError: true, status: 503, message: screeningOutage }))
  });
  await client.startTask('Read the title');
  assert.equal(requests.length, 5);
  assert.ok(requests.every((request) => !messagesOf(request).some(carriesPicture)));
  const failure = rec.history.find((entry) => entry.type === 'error');
  assert.ok(failure);
  assert.match(failure.content, /screening.*503/i);
  assert.doesNotMatch(failure.content, /connection error|\{/i);
});

test('a screening refusal is never retried without the image', async (t) => {
  const { client, requests } = withClient(t, {
    replies: [{ __httpError: true, status: 403, message: 'Content rejected by safety screening', metadata: { raw: routedOutage } }]
  });
  await client.startTask('Read the title');
  assert.equal(requests.length, 1);
});

test('the panel distinguishes a rate limit and insufficient balance from a network failure', async (t) => {
  const { client, requests, rec, runtime } = withClient(t, {
    replies: [
      { __httpError: true, status: 429, message: 'Too many requests. Please try again later.' },
      { __httpError: true, status: 403, message: 'Insufficient balance. (request id: abc)' }
    ]
  });
  const phases: Array<string> = [];
  runtime.emit.setPhase = (text) => { phases.push(text); };
  await client.startTask('Read the title');
  assert.equal(requests.length, 2);
  assert.ok(phases.some((text) => /rate limit.*429.*retry/i.test(text)));
  const failure = rec.history.find((entry) => entry.type === 'error');
  assert.ok(failure);
  assert.match(failure.content, /insufficient balance.*403/i);
  assert.doesNotMatch(failure.content, /connection error|request id/i);
});

test('a provider that refuses the picture does not end the run: the round is retried without it', async (t) => {
  const { client, requests, rec } = withClient(t, {
    replies: [
      toolCall('take_screenshot'),
      // The provider rejects the request that carried the picture.
      { __httpError: true, status: 400, message: 'this model does not support image input' },
      toolCall('finish', { outcome: 'done', answer: 'The page is fine.' })
    ]
  });
  await client.startTask('Look at the page');

  const runs = rec.history.filter((r) => (r as any).type === 'finish');
  assert.equal(runs.length, 1, 'the run still finished');
  assert.match((runs[0] as any).answer, /The page is fine/);

  // The retry request has no picture in it.
  assert.ok(requests.length >= 3, 'the round was retried');
  const retry = requests[2];
  assert.equal(retry.body.messages.filter(carriesPicture).length, 0, 'the retry carries no picture');
});

test('after a refusal the screenshot tool is no longer offered', async (t) => {
  clearVisionCache();
  const { client, requests } = withClient(t, {
    replies: [
      toolCall('take_screenshot'),
      { __httpError: true, status: 400, message: 'this model does not support image input' },
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  await client.startTask('Look at the page');
  const lastRequest = requests.at(-1);
  assert.ok(lastRequest);
  const toolNames = (lastRequest.body.tools || []).map((tool: any) => tool.function?.name ?? tool.name);
  assert.equal(toolNames.includes('take_screenshot'), false, 'the model stops asking for pictures it cannot have');
});

test('a refused picture is answered honestly if the model asks again anyway', async (t) => {
  const { client, rec } = withClient(t, {
    replies: [
      toolCall('take_screenshot'),
      { __httpError: true, status: 400, message: 'this model does not support image input' },
      toolCall('take_screenshot'),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  await client.startTask('Look at the page');
  const rows = rec.history.filter((r) => (r as any).type === 'execution_result');
  const refusal = rows.find((r: any) => /cannot see pictures/.test(String(r.error || r.message)));
  assert.ok(refusal, 'the second call is refused in words the model can act on');
});

// ---------------------------------------------------------------------------------------------
// A model known to be blind
// ---------------------------------------------------------------------------------------------

test('an Ollama model whose capabilities do not list vision is never sent a picture', async (t) => {
  // Ollama says which models can see. A model it reports as text-only gets no opening picture and
  // no camera: a picture would be ignored or rejected, and every round would pay for it.
  clearVisionCache();
  const { client, requests } = withClient(t, {
    provider: 'ollama',
    replies: [toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Summarize the page');
  const first = requests.find((r) => r.url.endsWith('/api/chat'));
  assert.ok(first, 'the model was called');
  const toolNames = new Set((first.body.tools || []).map((tool: any) => tool.function?.name ?? tool.name));
  assert.equal(toolNames.has('take_screenshot'), false, 'take_screenshot is not offered to a blind model');
  assert.equal(toolNames.has('read_page'), true, 'and it keeps the tools it can use');
  assert.ok(!(first.body.messages as Array<any>).some((m) => Array.isArray(m.images) && m.images.length > 0), 'and no picture was sent');
});

test('the first request carries a picture of the page, right after the task', async (t) => {
  // Screenshots are always on: the model sees the page before it acts, not only its text.
  clearVisionCache();
  const { client, requests } = withClient(t, {
    provider: 'ollama',
    capabilities: ['completion', 'tools', 'vision'],
    replies: [toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('What is on the page?');
  const first = requests.find((r) => r.url.endsWith('/api/chat'));
  const messages = first!.body.messages as Array<any>;
  const taskAt = messages.findIndex((m) => m.role === 'user' && /TASK:/.test(String(m.content)));
  assert.ok(taskAt >= 0, 'the task is there');
  assert.ok(Array.isArray(messages[taskAt]?.images) && messages[taskAt].images.length === 1, 'and the merged opening user message carries the picture');
  assert.equal(messages.some((m, i) => i > 0 && m.role === 'user' && messages[i - 1].role === 'user'), false, 'never sends two consecutive user messages');
});

// ---------------------------------------------------------------------------------------------
// The screenshots setting, which is the user's switch and must not be decoration
// ---------------------------------------------------------------------------------------------

/** The system prompt of the first request, as one string. */
const systemPromptOf = (request: { body: any }): string =>
  messagesOf(request).filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');

test('off: the camera is still offered - screenshots are mandatory now', async (t) => {
  // Screenshots are always on: no setting can turn them off. The model keeps the tool.
  const { client, requests } = withClient(t, {
    provider: 'ollama',
    capabilities: ['completion', 'tools', 'vision'],
    screenshots: 'off',
    replies: [toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Summarize the page');
  const first = requests.find((r) => r.url.endsWith('/api/chat'));
  assert.ok(first, 'the model was called');
  const toolNames = new Set((first.body.tools || []).map((tool: any) => tool.function?.name ?? tool.name));
  assert.equal(toolNames.has('take_screenshot'), true, 'screenshots are always on even when a stored "off" lingered');
  assert.equal(toolNames.has('read_page'), true, 'the rest of the tools stay');
});

test('always: the prompt carries no "look first" rule because every page load already gets a picture', async (t) => {
  const { client, requests } = withClient(t, {
    screenshots: 'always',
    replies: [toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Click the green button');
  const prompt = systemPromptOf(requests[0]);
  assert.doesNotMatch(prompt, /as your FIRST\s+action of every step/i, 'auto mode does not force a per-step picture');
  // The general SEEING rule is still there so the model knows it can ask for more pictures.
  assert.match(prompt, /SEEING THE PAGE/);
});

test('auto: the prompt carries no always rule, so a normal run is not forced to look', async (t) => {
  const { client, requests } = withClient(t, {
    replies: [toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Summarize the page');
  const prompt = systemPromptOf(requests[0]);
  assert.doesNotMatch(prompt, /as your FIRST\s+action of every step/i, 'auto does not force a picture');
  // The general rule is still there: auto means "when the text is not enough", not "never".
  assert.match(prompt, /SEEING THE PAGE/);
});

test('beginTurn attaches the opening screenshot to user_goal without bytes, pins it, and instructs inspecting it first', async (t) => {
  const { client, requests, rec } = withClient(t, {
    replies: [toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Inspect the page and plan');

  const goalRow = rec.history.find((r) => r.type === 'user_goal') as any;
  assert.ok(goalRow, 'user_goal row exists');
  assert.equal(typeof goalRow.imageId, 'string');
  assert.equal(goalRow.imageWidth, 1280);
  assert.equal(goalRow.imageHeight, 720);
  assert.doesNotMatch(JSON.stringify(goalRow), /base64,|"data"/, 'no bytes in user_goal row');
  assert.ok(await client.getScreenshot(goalRow.imageId), 'opening screenshot is stored and retrievable');

  const firstUser = messagesOf(requests[0]).find((m) => m.role === 'user');
  const firstUserText = Array.isArray(firstUser.content)
    ? firstUser.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n')
    : String(firstUser.content);
  assert.match(firstUserText, /Opening screenshot of the current screen is attached/);
});

test('a multi-round screenshot run keeps at most KEPT_PICTURES picture messages in the transcript', async (t) => {
  const { client, requests, rec } = withClient(t, {
    capture: changingCapture(),
    replies: [
      toolCall('take_screenshot', {}, 's1'),
      toolCall('take_screenshot', {}, 's2'),
      toolCall('take_screenshot', {}, 's3'),
      toolCall('take_screenshot', {}, 's4'),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  const fetchBefore = globalThis.fetch;
  let maxPictures = 0;
  const seen: Array<number> = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const count = messageHistoryOf(client).filter(carriesPicture).length;
    seen.push(count);
    maxPictures = Math.max(maxPictures, count);
    return fetchBefore(input, init);
  };
  await client.startTask('Look four times');
  assert.ok(rec.history.filter((r) => r.type === 'execution_result' && r.imageId).length >= 4, 'four screenshots were taken');
  assert.ok(seen.length >= 5, 'the transcript was observed through the run');
  assert.ok(maxPictures <= KEPT_PICTURES, `at most ${KEPT_PICTURES} picture messages are kept (saw ${maxPictures})`);
  assert.ok(messageHistoryOf(client).filter(carriesPicture).length <= KEPT_PICTURES);
  assert.equal(requests.length, 5);
});

test('releaseTranscript empties the transcript but keeps stored screenshots for getScreenshot', async (t) => {
  const { client, rec } = withClient(t, {
    replies: [toolCall('take_screenshot', {}, 's1'), toolCall('finish', { outcome: 'done', answer: 'done' })]
  });
  await client.startTask('Look at the page');
  let openingId = '';
  const shotIds: Array<string> = [];
  for (const row of rec.history) {
    if (row.type === 'user_goal' && row.imageId) openingId = row.imageId;
    if (row.type === 'execution_result' && row.imageId) shotIds.push(row.imageId);
  }
  assert.ok(openingId, 'the opening screenshot has an id');
  assert.ok(shotIds.length >= 1, 'the tool screenshot has an id');
  assert.ok(messageHistoryOf(client).length > 0, 'the run built a transcript');
  client.releaseTranscript();
  assert.equal(messageHistoryOf(client).length, 0, 'the transcript is empty');
  assert.ok(await client.getScreenshot(openingId), 'the opening screenshot still resolves');
  assert.ok(await client.getScreenshot(shotIds.at(-1) || ''), 'the recent screenshot still resolves');
});

test('a stop during an in-flight tool call does not repopulate the released transcript', async (t) => {
  const base = fakeCapture()(101);
  let captures = 0;
  let markThirdStarted: () => void = () => {};
  const thirdStarted = new Promise<void>((resolve) => { markThirdStarted = resolve; });
  let releaseThird: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseThird = resolve; });
  const capture = () => ({
    ...base,
    sendCommand: async () => {
      captures += 1;
      if (captures === 3) {
        markThirdStarted();
        await gate;
      }
      return { data: jpeg(1280, 720) };
    }
  });
  const { client } = withClient(t, {
    capture,
    replies: [
      twoToolCalls({ name: 'take_screenshot' }, { name: 'take_screenshot' }),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  const running = client.startTask('Look twice');
  await thirdStarted;
  assert.ok(messageHistoryOf(client).length > 0, 'the round is in flight with its transcript');
  client.stop();
  client.releaseTranscript();
  assert.equal(messageHistoryOf(client).length, 0, 'the stop released the transcript');
  releaseThird();
  await running;
  assert.equal(messageHistoryOf(client).length, 0, 'the interrupted round did not repopulate the transcript');
});

test('consecutive identical take_screenshot calls keep the live image without re-attaching or evicting an earlier distinct screenshot', async (t) => {
  let phase: 'a' | 'b' = 'a';
  let bCalls = 0;
  const bytesA = jpeg(1280, 720);
  const bytesB1 = jpeg(1024, 768);
  const bytesB2 = jpeg(1024, 769);
  const capture = (): ScreenshotDeps => ({
    isTabInScope: async () => true,
    sendCommand: async (_tabId, method) => {
      if (phase === 'a') return { data: bytesA };
      if (method === 'Page.captureScreenshot') bCalls += 1;
      return { data: bCalls === 2 ? bytesB2 : bytesB1 };
    },
    page: {
      tabUrl: async () => PAGE_URL,
      probe: async () => (phase === 'a'
        ? { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 }
        : { width: 1024, height: 768, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 }),
      signature: async () => ({ interactiveHash: 'a', textHash: phase }),
      hideUi: async () => true,
      showUi: async () => {}
    }
  });

  let callIndex = 0;
  const { client, requests, rec } = withClient(t, {
    capture,
    replies: [
      toolCall('take_screenshot', {}, 's1'),
      toolCall('take_screenshot', {}, 's2'),
      toolCall('take_screenshot', {}, 's3'),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await fetchBefore(input, init);
    callIndex += 1;
    if (callIndex === 1) phase = 'b';
    return res;
  };

  await client.startTask('Compare two views without duplicating the second');

  const finalMessages = messagesOf(requests.at(-1)!);
  const toolMessages = finalMessages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 3);
  assert.ok(String(toolMessages[1].content).startsWith(SAME_PICTURE_NOTE), 'second identical screenshot keeps SAME_PICTURE_NOTE prefix');
  assert.ok(String(toolMessages[2].content).startsWith(SAME_PICTURE_NOTE), 'third identical screenshot keeps SAME_PICTURE_NOTE prefix');
  assert.match(String(toolMessages[1].content), /not re-attached/i);
  assert.match(String(toolMessages[2].content), /not re-attached/i);

  const pictureMessages = finalMessages.filter(carriesPicture);
  assert.equal(pictureMessages.length, KEPT_PICTURES, 'only the two distinct screenshots remain attached');
  const imageUrls = pictureMessages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.filter((b: any) => b.type === 'image_url').map((b: any) => String(b.image_url.url))
      : []
  );
  assert.deepEqual(imageUrls, [
    `data:image/jpeg;base64,${bytesA}`,
    `data:image/jpeg;base64,${bytesB1}`
  ], 'earlier distinct screenshot A is not evicted and B is not duplicated');
  assert.ok(rec.history.filter((r) => r.type === 'execution_result' && r.imageId).length >= 3);
});

test('take_screenshot on an unchanged page re-attaches the image after the prior copy was evicted', async (t) => {
  const { client, requests } = withClient(t, {
    contextWindowTokens: 128_000,
    replies: [
      toolCall('read_page', {}, 'r1'),
      { __httpError: true, status: 400, message: 'maximum context length exceeded' },
      toolCall('take_screenshot', {}, 's1'),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  await client.startTask('Recover screenshot after overflow eviction');

  assert.equal(requests.length, 4);
  assert.equal(messagesOf(requests[2]).some(carriesPicture), false, 'overflow shrink evicted the opening picture');
  assert.equal(messagesOf(requests[3]).some(carriesPicture), true, 'take_screenshot re-attached the picture even though the page did not change');
});

test('take_screenshot on an unchanged page re-attaches after stripPictures or trimPictures eviction', async (t) => {
  const { client, requests } = withClient(t, {
    replies: [
      toolCall('take_screenshot', {}, 's1'),
      toolCall('finish', { outcome: 'done', answer: 'done' })
    ]
  });
  const fetchBefore = globalThis.fetch;
  let count = 0;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await fetchBefore(input, init);
    count += 1;
    if (count === 1) {
      const history = messageHistoryOf(client);
      const stripped = stripPictures(history);
      history.splice(0, history.length, ...stripped);
    }
    return res;
  };
  await client.startTask('Re-attach after stripPictures');

  assert.equal(requests.length, 2);
  const lastRound = messagesOf(requests[1]).slice(messagesOf(requests[1]).map((m) => m.role).lastIndexOf('assistant'));
  assert.equal(lastRound.some(carriesPicture), true, 'stripped screenshot is re-attached on take_screenshot');
});
