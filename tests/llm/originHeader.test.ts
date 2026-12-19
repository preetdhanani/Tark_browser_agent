import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ORIGIN_STRIP_RULE_BASE,
  ORIGIN_STRIP_RULE_LIMIT,
  ensureExtensionOriginStripped,
  resetOriginStripCache
} from '../../src/background/llm/originHeader.ts';
import { watchFetch } from '../../src/background/llm/factory.ts';
import { describeCustomFailure } from '../../src/background/llm/errors.ts';
import { isJsonObject } from '../../src/shared/json.ts';
import { fakeChrome } from '../helpers/fakeChrome.ts';

test('ensureExtensionOriginStripped registers one anchored session rule per origin, strips only Origin, and survives SW restart', async (t) => {
  resetOriginStripCache();
  const fc = fakeChrome({ declarativeNetRequest: true });
  const restore = fc.install();
  t.after(() => {
    resetOriginStripCache();
    restore();
  });

  await Promise.all([
    ensureExtensionOriginStripped('https://api.tokenrouter.com/v1/chat/completions'),
    ensureExtensionOriginStripped('https://api.tokenrouter.com/v1/models'),
    ensureExtensionOriginStripped('http://127.0.0.1:11434/api/chat')
  ]);

  const rules = fc.declarativeNetRequest.sessionRules();
  assert.equal(rules.length, 2, 'concurrent calls to same origin coalesce into one rule; different origins get distinct IDs');
  assert.equal(rules[0].id, ORIGIN_STRIP_RULE_BASE);
  assert.equal(rules[1].id, ORIGIN_STRIP_RULE_BASE + 1);
  assert.deepEqual(rules[0].action, {
    type: 'modifyHeaders',
    requestHeaders: [{ header: 'origin', operation: 'remove' }]
  });
  assert.deepEqual(rules[0].condition, {
    urlFilter: '|https://api.tokenrouter.com/',
    initiatorDomains: [fc.chrome.runtime.id],
    resourceTypes: ['xmlhttprequest', 'other']
  });
  assert.ok(isJsonObject(rules[1].condition));
  assert.equal(rules[1].condition.urlFilter, '|http://127.0.0.1:11434/');

  const callsBeforeRestart = fc.callsTo('declarativeNetRequest.updateSessionRules').length;
  await ensureExtensionOriginStripped('https://api.tokenrouter.com/v1/other');
  assert.equal(fc.callsTo('declarativeNetRequest.updateSessionRules').length, callsBeforeRestart, 'cached origin skips duplicate DNR updates');

  resetOriginStripCache();
  await ensureExtensionOriginStripped('https://api.tokenrouter.com/v1/chat/completions');
  assert.equal(fc.declarativeNetRequest.sessionRules().length, 2, 're-registering after SW restart uses removeRuleIds and never collides');
});

test('ensureExtensionOriginStripped bounds rule count via FIFO eviction and stays silent when DNR is absent', async (t) => {
  resetOriginStripCache();
  const fcNoDnr = fakeChrome({ tabs: { list: [] } });
  const restoreNoDnr = fcNoDnr.install();
  try {
    await ensureExtensionOriginStripped('https://api.tokenrouter.com/v1/chat/completions');
    fcNoDnr.assertClean();
  } finally {
    restoreNoDnr();
  }

  resetOriginStripCache();
  const fc = fakeChrome({ declarativeNetRequest: true });
  const restore = fc.install();
  t.after(() => {
    resetOriginStripCache();
    restore();
  });

  for (let i = 0; i < ORIGIN_STRIP_RULE_LIMIT + 3; i++) {
    await ensureExtensionOriginStripped(`https://origin-${i}.example/v1/chat/completions`);
  }
  const rules = fc.declarativeNetRequest.sessionRules();
  assert.equal(rules.length, ORIGIN_STRIP_RULE_LIMIT, 'session rule count stays capped at ORIGIN_STRIP_RULE_LIMIT');
  assert.ok(rules.some((r) => isJsonObject(r.condition) && r.condition.urlFilter === `|https://origin-${ORIGIN_STRIP_RULE_LIMIT + 2}.example/`));

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 200 });
  t.after(() => { globalThis.fetch = realFetch; });

  resetOriginStripCache();
  const watch = watchFetch({ refuseForeignRedirects: 'https://gw.tokenrouter.test' });
  await watch.fetch('https://gw.tokenrouter.test/v1/chat/completions', { method: 'POST' });
  assert.ok(
    fc.declarativeNetRequest.sessionRules().some((r) => isJsonObject(r.condition) && r.condition.urlFilter === '|https://gw.tokenrouter.test/'),
    'watchFetch registers Origin stripping rule before dispatching fetch'
  );
});

test('describeCustomFailure omits empty trailing colon and adds 403 diagnostic guidance', () => {
  const err403Empty = Object.assign(new Error('403 status code (no body)'), { status: 403 });
  const msg403 = describeCustomFailure(err403Empty, {
    providerLabel: 'api.tokenrouter.com',
    protocol: 'openai',
    baseUrl: 'https://api.tokenrouter.com/v1',
    apiKey: 'sk-test'
  });
  assert.doesNotMatch(msg403, /:\s*$/);
  assert.match(msg403, /returned 403 at https:\/\/api\.tokenrouter\.com\/v1 \(access refused/);

  const errWithBody = Object.assign(new Error('403'), { status: 403 });
  const msgBody = describeCustomFailure(errWithBody, {
    providerLabel: 'api.tokenrouter.com',
    protocol: 'openai',
    baseUrl: 'https://api.tokenrouter.com/v1',
    rawBody: '{"error":"bad key"}'
  });
  assert.match(msgBody, /returned 403 at https:\/\/api\.tokenrouter\.com\/v1: \{"error":"bad key"\}/);
});
