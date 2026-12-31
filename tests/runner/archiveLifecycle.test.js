import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { fakeChrome } from '../helpers/fakeChrome.ts';
import { createFakeStorage } from '../helpers/fakeStorageSession.ts';
import { AgentRunner } from '../../src/background/runner/AgentRunner.ts';
import { Storage } from '../../src/shared/storage.ts';
import { runSnapshotKey } from '../../src/background/runner/runSnapshot.ts';

const goal = { type: 'user_goal', prompt: 'Check the page', timestamp: '12:00', isNewRun: true, turn: 1 };

function setup(t, tabId) {
  const store = createFakeStorage({ local: { data: { 'sf:savePictures': true } } });
  const restore = fakeChrome({ storage: store, tabs: { list: [{ id: tabId, windowId: 1, url: 'https://example.com' }] } }).install();
  t.after(restore);
  return store;
}

test('a chat with 12 MiB of captures survives a new runner without filling local storage', async t => {
  const store = setup(t, 200);
  const a = new AgentRunner(200);
  await a.restorePromise;
  const bytes = 'x'.repeat(256 * 1024 - 3);
  const data = imageId => btoa(bytes + imageId);
  a.mcpClient = { getScreenshot: async id => ({ data: data(id), mediaType: 'image/png' }) };
  a.runModel = { model: 'first', provider: 'one' };
  a.recordEntry({ ...goal, imageId: '000' });
  for (let i = 1; i < 48; i++) {
    a.recordEntry({ type:'execution_result', step:i, imageId: String(i).padStart(3, '0'), success:true });
  }
  a.recordEntry({type:'finish', answer:'x'.repeat(850_000), records:[{name:'A'}]});
  a.runModel = { model: 'second', provider: 'two' };
  a.recordEntry({ ...goal, turn: 2 });
  a.recordEntry({type:'finish', answer:'Done'});
  await a.writer.pending;
  assert.equal(a.getState().archiveWarning, undefined);
  const id = a.chatId;
  assert.ok(store.local.bytesInUse() < 1024);
  const b = new AgentRunner(201);
  await b.restorePromise;
  const restored = new AgentRunner(200);
  await restored.restorePromise;
  assert.equal(restored.history.length, a.history.length);
  assert.equal(restored.history[0].model, 'first');
  assert.equal(restored.history.at(-2).model, 'second');
  assert.equal(restored.history.at(-3).records[0].name, 'A');
  assert.deepEqual((await Storage.getChat(id)).history, restored.history);
  for (let i = 0; i < 48; i++) {
    const key = String(i).padStart(3, '0');
    assert.ok((await restored.getScreenshot(key)).data === data(key));
  }
  assert.equal((await b.loadChat(id)).success, false);
  await Storage.deleteSession(id);
  const deleted = new AgentRunner(200);
  await deleted.restorePromise;
  assert.equal(deleted.history.length, 0);
});

test('incognito keeps live history only', async t => {
  const store = setup(t, 202);
  t.mock.method(chrome.tabs, 'get', (id, cb) => cb({ id, incognito:true }));
  const runner = new AgentRunner(202);
  await runner.restorePromise;
  runner.recordEntry(goal);
  await runner.writer.pending;
  assert.equal(runner.history.length,1);
  assert.equal(store.snapshot().session[runSnapshotKey(202)], undefined);
  assert.equal(await Storage.getChat(runner.chatId), null);
});
