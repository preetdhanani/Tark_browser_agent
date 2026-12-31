import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { Storage, chatKey } from '../../src/shared/storage.ts';

const row = { type: 'user_goal', prompt: 'first', turn: 1, imageId: 'pic' };
const old = { id: 'old', history: [row] };
const local = { saved_sessions: [old, { id: 'newer', history: [row] }], [chatKey('newer')]: { id: 'newer', task: 'latest', history: [row] }, 'sf:chats': [{ id: 'newer' }] };
globalThis.chrome = { storage: { local: {
  getKeys: async () => Object.keys(local),
  get(keys, cb) { cb(Object.fromEntries(keys.map(k => [k, local[k]]))); },
  set(data, cb) { Object.assign(local, data); cb(); },
  remove(keys, cb) { keys.forEach(k => delete local[k]); cb(); }
} } };

test('both local formats migrate without pruning the rollback copy or replacing newer rows', async () => {
  assert.equal((await Storage.getChat('newer'))?.task, 'latest');
  assert.deepEqual((await Storage.getChat('old')).history, [row]);
  assert.equal(local.saved_sessions.length, 2);
});

test('deletion fences delayed saves, removes legacy copies and deletes the scoped screenshot', async () => {
  const blob = new Blob(['frame'], {type: 'image/png'});
  await Storage.saveChat(old, { imageId: 'pic', blob });
  assert.equal(await (await Storage.getPicture('old', 'pic')).text(), 'frame');
  assert.equal(await Storage.getPicture('newer', 'pic'), null);
  await Storage.deleteSession('old');
  await Storage.saveChat(old, { imageId: 'pic', blob });
  assert.equal(await Storage.getChat('old'), null);
  assert.equal(await Storage.getPicture('old', 'pic'), null);
  assert.equal(local.saved_sessions.some(s => s.id === 'old'), false);
});

test('more than fifty chats, all rows and records survive, without provider payloads', async () => {
  const history = [row, {type:'agent_response', rawResponse:'sensitive', reasoning:'private'}, {type:'finish', answer:'x'.repeat(900_000), records:[{a:1}]}];
  await Storage.saveChat({id:'big', history, savedAt:1});
  for (let i=0; i<51; i++) await Storage.saveChat({id:String(i), history:[row], savedAt:2+i});
  const all = await Storage.getSessions();
  assert.ok(all.length > 51);
  assert.equal((await Storage.getSessions(50)).length, 50);
  const saved = await Storage.getChat('big');
  assert.equal(saved.history[1].reasoning, undefined);
  assert.equal(saved.history[1].rawResponse, '');
  assert.deepEqual(saved.history[2], history[2]);
  assert.equal(local[chatKey('big')], undefined);
});

test('storage sizes use the byte count of the stored data', async () => {
  const {formatBytes} = await import('../../src/shared/archive/preferences.ts');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(12 * 1024 * 1024), '12.0 MB');
});

test('concurrent opens reuse one handle and a forced close reconnects without losing rows', async () => {
  const { archive } = await import('../../src/shared/storage.ts');
  const { forceCloseDatabase } = await import('fake-indexeddb');
  const [a, b] = await Promise.all([archive(), archive()]);
  assert.equal(a, b);
  const closed = new Promise(resolve => { a.addEventListener('close', resolve); });
  forceCloseDatabase(a);
  await closed;
  assert.notEqual(await archive(), a);
  assert.equal((await Storage.getChat('big')).history[2].answer.length, 900_000);
  assert.equal(await Storage.getChat('old'), null);
});

test('one failed event rolls back a whole write, including its image', async () => {
  const chat = {id:'invalid', history:[row, {bad:'row'}]};
  await assert.rejects(Storage.saveChat(chat, {imageId:'pic',blob:new Blob(['frame'])}),/Invalid chat history/);
  assert.equal(await Storage.getChat(chat.id), null);
  assert.equal(await Storage.getPicture(chat.id,'pic'), null);
  await Storage.saveChat({...chat, history:[row]});
  assert.equal((await Storage.getChat(chat.id)).history.length, 1);
});

test('the writer respects image consent and saves text if a picture exceeds quota', async (t) => {
  const { ArchiveWriter, pictureData } = await import('../../src/background/runner/archiveWriter.ts');
  const warnings = [];
  const writer = new ArchiveWriter((id, message) => warnings.push([id,message]));
  const frame = {data:btoa('a'.repeat(256 * 1024)),mediaType:'image/png'};
  const add = async (id, keep) => {
    local['sf:savePictures'] = keep;
    writer.enqueue({id,history:[row]},'pic',Promise.resolve(frame));
    await writer.pending;
    return Storage.getPicture(id,'pic');
  };
  const get = chrome.storage.local.get;
  t.mock.method(chrome.storage.local, 'get', (keys,cb) => cb ? get(keys, cb) : Promise.resolve({[keys]:local[keys]}));
  assert.equal(await add('off',false), null);
  assert.deepEqual(await pictureData(await add('on',true)),frame);
  assert.equal(warnings.length,0);
  await Storage.saveChat({ id: 'full', history: [row] });
  t.mock.method(IDBObjectStore.prototype, 'add', function () {
    assert.equal(this.name, 'images');
    throw new DOMException('Disk full', 'QuotaExceededError');
  }, { times: 1 });
  assert.equal(await add('full',true),null);
  assert.equal((await Storage.getChat('full')).history[0].prompt,'first');
  assert.match(warnings[0][1],/Screenshot not saved.*Disk full/);
});
