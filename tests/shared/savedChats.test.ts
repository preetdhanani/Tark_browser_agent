/**
 * Recent tasks in storage (src/shared/storage.ts): each chat under its own key, plus a small index.
 *
 * What these tests hold on to:
 *   1. A saved chat is its own key (sf:chat:<id>) and the index lists it newest first, without its
 *      rows: a save writes one chat, not all fifty.
 *   2. Saving the same chat again replaces it and moves it to the top: a resumed chat stays one entry.
 *   3. The old list (saved_sessions, one array of whole chats) is read once and moved: each chat to
 *      its own key, the index written, the old array removed.
 *   4. Deleting a chat removes its key (and the records its rows keep) and its index entry.
 *   5. Past MAX_SAVED_CHATS the oldest chats go, with their keys.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { JsonObject } from '../../src/shared/json.ts';
import { isJsonObject } from '../../src/shared/json.ts';

const data: JsonObject = {};
globalThis.chrome = {
  storage: {
    local: {
      get: (keys: Array<string>, cb: (items: JsonObject) => void) => {
        const out: JsonObject = {};
        for (const k of keys) if (data[k] !== undefined) out[k] = structuredClone(data[k]);
        cb(out);
      },
      set: (items: JsonObject, cb?: () => void) => { Object.assign(data, structuredClone(items)); cb?.(); },
      remove: (keys: Array<string>, cb?: () => void) => { for (const k of keys) delete data[k]; cb?.(); }
    }
  }
} as unknown as typeof chrome;

const { Storage, CHAT_INDEX_KEY, LEGACY_SESSIONS_KEY, MAX_SAVED_CHATS, chatKey } = await import('../../src/shared/storage.ts');

const clear = () => { for (const k of Object.keys(data)) delete data[k]; };
const goal = (prompt: string) => ({ type: 'user_goal', turn: 1, prompt, timestamp: '10:00', isNewRun: true });

test('a saved chat is its own key, and the index lists it newest first without its rows', async () => {
  clear();
  await Storage.saveChat({ id: 'c1', task: 'Task 1', history: [goal('Task 1')], planSteps: [], status: 'idle' });
  await Storage.saveChat({ id: 'c2', task: 'Task 2', history: [goal('Task 2')], planSteps: [], status: 'running', records: [{ name: 'a' }], pageUrl: 'https://x.test/' });
  const index = await Storage.getSessions();
  assert.deepEqual(index.map((s) => s.id), ['c2', 'c1']);
  assert.equal('history' in index[0], false, 'the index has no rows');
  assert.equal('records' in index[0], false, 'nor records');
  assert.equal('pageUrl' in index[0], false, 'nor the page');
  assert.equal(index[0].status, 'running');
  const chat = await Storage.getChat('c2');
  assert.equal(chat?.history?.length, 1);
  assert.deepEqual(chat?.records, [{ name: 'a' }]);
  assert.ok(data[chatKey('c1')] && data[chatKey('c2')], 'each chat has its own key');
  assert.equal(await Storage.getChat('nope'), null);
});

test('saving a chat again replaces it and moves it to the top: one entry per chat', async () => {
  clear();
  await Storage.saveChat({ id: 'a', task: 'A', history: [goal('A')] });
  await Storage.saveChat({ id: 'b', task: 'B', history: [goal('B')] });
  await Storage.saveChat({ id: 'a', task: 'A', history: [goal('A'), goal('resume')] });
  const index = await Storage.getSessions();
  assert.deepEqual(index.map((s) => s.id), ['a', 'b']);
  assert.equal((await Storage.getChat('a'))?.history?.length, 2);
});

test('the old saved_sessions list is moved once: each chat to its own key, then removed', async () => {
  clear();
  data[LEGACY_SESSIONS_KEY] = [
    { id: 'old1', task: 'Old 1', timestamp: 't1', model: 'm', history: [goal('Old 1')], planSteps: [] },
    { id: 'old2', task: 'Old 2', timestamp: 't2', model: 'm', history: [goal('Old 2')], planSteps: [] }
  ];
  const index = await Storage.getSessions();
  assert.deepEqual(index.map((s) => s.id), ['old1', 'old2'], 'the order is kept');
  assert.equal(data[LEGACY_SESSIONS_KEY], undefined, 'the old array is gone');
  assert.deepEqual((data[CHAT_INDEX_KEY] as Array<any>).map((s) => s.id), ['old1', 'old2']);
  assert.equal((await Storage.getChat('old2'))?.task, 'Old 2');
});

test('deleting a chat removes its key and its index entry', async () => {
  clear();
  await Storage.saveChat({ id: 'keep', task: 'Keep', history: [goal('Keep')] });
  await Storage.saveChat({ id: 'gone', task: 'Gone', history: [goal('Gone')], records: [{ secret: 'x' }] });
  const after = await Storage.deleteSession('gone');
  assert.deepEqual(after.map((s) => s.id), ['keep']);
  assert.equal(data[chatKey('gone')], undefined, 'the chat and its records are removed');
  assert.equal(await Storage.getChat('gone'), null);
});

test('past the cap the oldest chats go, with their keys', async () => {
  clear();
  for (let i = 0; i <= MAX_SAVED_CHATS; i++) await Storage.saveChat({ id: `c${i}`, task: `T${i}`, history: [goal(`T${i}`)] });
  const index = await Storage.getSessions();
  assert.equal(index.length, MAX_SAVED_CHATS);
  assert.equal(index[0].id, `c${MAX_SAVED_CHATS}`);
  assert.equal(data[chatKey('c0')], undefined, 'the oldest chat\'s key is removed');
  assert.ok(data[chatKey('c1')]);
});

test('the legacy migration writes a chat key only for a chat that survives the index cut', async () => {
  // An index that already holds entries pushes part of the legacy list past MAX_SAVED_CHATS.
  // Those chats are not listed - and must not get a key either, or their rows (with whatever a
  // row keeps) sit in storage forever under a key nothing ever reads or cleans.
  clear();
  for (let i = 0; i < MAX_SAVED_CHATS; i++) await Storage.saveChat({ id: `kept-${i}`, task: `K${i}`, history: [goal(`K${i}`)] });
  const legacy = Array.from({ length: 10 }, (_, i) => ({ id: `old-${i}`, task: `Old ${i}`, timestamp: 't', model: 'm', history: [goal(`Old ${i}`)], planSteps: [] }));
  data[LEGACY_SESSIONS_KEY] = legacy;
  const index = await Storage.getSessions();
  assert.equal(index.length, MAX_SAVED_CHATS, 'the index is cut at the cap');
  const listed = new Set(index.map((s) => s.id));
  for (const chat of legacy) {
    if (listed.has(chat.id)) assert.ok(data[chatKey(chat.id)], `${chat.id} is listed and has its key`);
    else assert.equal(data[chatKey(chat.id)], undefined, `${chat.id} fell past the cut and got no key`);
  }
  assert.equal(data[LEGACY_SESSIONS_KEY], undefined, 'the old array is gone either way');
});

test('non-array chat storage is ignored without crashing or touching saved chat keys', async () => {
  clear();
  data[CHAT_INDEX_KEY] = { not: 'an array' };
  data[LEGACY_SESSIONS_KEY] = 'not an array';
  data[chatKey('corrupt')] = { id: 'corrupt', history: 'bad', savedAt: 'later' };
  assert.deepEqual(await Storage.getSessions(), [], 'non-array storage reads as an empty list');
  assert.equal(await Storage.getChat('corrupt'), null, 'a malformed chat record is rejected');
  assert.deepEqual(await Storage.deleteSession('missing'), []);
});

test('malformed entries are dropped while valid chats survive in the index and legacy list', async () => {
  clear();
  data[CHAT_INDEX_KEY] = [
    { id: 'index-good', task: 'Index good', timestamp: 't', model: 'm', provider: 'p', status: 'idle', savedAt: 100 },
    { id: 42, task: 'bad id' },
    null,
    'not an object',
    { id: 'bad-task', task: 7 },
    { id: 'bad-goal', goal: { prompt: 'wrong shape' } },
    { id: 'bad-timestamp', timestamp: false },
    { id: 'bad-status', status: [] },
    { id: 'bad-model', model: {} },
    { id: 'bad-provider', provider: 1 },
    { id: 'bad-pageUrl', pageUrl: [] },
    { id: 'bad-savedAt', savedAt: '100' }
  ];
  data[LEGACY_SESSIONS_KEY] = [
    { id: 'legacy-good', task: 'Legacy good', timestamp: 't', model: 'm', provider: 'p', status: 'idle', history: [], planSteps: [], records: [], pageUrl: 'https://x.test/', savedAt: 200 },
    { id: 'bad-history', history: 'not an array' },
    { id: 'bad-planSteps', planSteps: { text: 'x' } },
    { id: 'bad-records', records: 'not an array' },
    { id: 'bad-legacy-task', task: 5 },
    null,
    17
  ];
  const index = await Storage.getSessions();
  assert.deepEqual(index.map((s) => s.id), ['index-good', 'legacy-good']);
  assert.equal(data[LEGACY_SESSIONS_KEY], undefined, 'the legacy list is removed after migration');
  assert.deepEqual((data[CHAT_INDEX_KEY] as Array<any>).map((s) => s.id), ['index-good', 'legacy-good']);
  assert.equal((await Storage.getChat('legacy-good'))?.task, 'Legacy good');
  const movedChat = data[chatKey('legacy-good')];
  assert.equal(isJsonObject(movedChat) ? movedChat.id : null, 'legacy-good', 'the valid legacy chat is moved to its own key');
  for (const id of ['bad-history', 'bad-planSteps', 'bad-records', 'bad-legacy-task']) {
    assert.equal(data[chatKey(id)], undefined, `${id} is not migrated`);
  }
});
