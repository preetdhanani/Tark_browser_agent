import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';

function send(driver, tabId, action, payload) {
  return driver.evaluate((message) => chrome.runtime.sendMessage(message), { action, tabId, payload });
}

export async function captureChat(driver, tabId, state) {
  const pictures = [];
  for (const row of state.history) {
    if (!row.imageId) continue;
    const { imageId } = row;
    const shot = await send(driver, tabId, 'GET_SCREENSHOT', { imageId });
    assert.ok(shot.success && shot.data, `missing ${row.type} screenshot ${imageId}: ${shot.error}`);
    const bytes = Buffer.from(shot.data, 'base64');
    assert.ok(bytes.length > 0, `empty screenshot ${imageId}`);
    pictures.push({ imageId, mediaType: shot.mediaType, digest: createHash('sha256').update(bytes).digest('hex') });
  }
  assert.ok(state.history.some((row) => row.type === 'user_goal' && row.imageId), 'no opening screenshot');
  const rows = state.history.map(({ type, step, imageId, model, provider, resolvedModel }) => ({ type, step, imageId, model, provider, resolvedModel }));
  return { chatId: state.chatId, rows, pictures };
}

async function checkContextSettings(panel, archive) {
  await panel.click('.nav-btn[data-tab="settings"]');
  for (const [input, tokens] of [['128K', 128_000], ['256K', 256_000], ['1M', 1_000_000]]) {
    const actual = await panel.evaluate(async (value, wanted) => {
      const field = document.getElementById('contextWindowInput');
      field.scrollIntoView({ block: 'center' });
      const stored = new Promise((resolve, reject) => {
        function changed(changes, area) {
          const settings = changes.agent_settings?.newValue;
          if (area !== 'local' || !settings) return;
          const model = settings.providerConfigs[settings.provider]?.model || settings.model;
          if (settings.contextWindow?.[settings.provider + '|' + model] !== wanted) return;
          chrome.storage.onChanged.removeListener(changed);
          resolve({ provider: settings.provider, model, contextWindow: settings.contextWindow });
        }
        chrome.storage.onChanged.addListener(changed);
        AbortSignal.timeout(5000).addEventListener('abort', () => {
          chrome.storage.onChanged.removeListener(changed);
          reject(new Error('Context window was not saved for this model'));
        });
      });
      field.value = value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
      const result = await chrome.runtime.sendMessage({ action: 'GET_CONTEXT_WINDOW', payload: await stored });
      return result.window;
    }, input, tokens);
    assert.deepEqual(actual, { tokens, source: 'user' });
  }
  const file = path.join(archive.shotDir, archive.shotName + '-context.png');
  await panel.screenshot(file);
  archive.screenshots.push(file);
  console.log('Context window settings verified at 128K, 256K and 1M. Screenshot: ' + file);
}

async function checkPanel(ctx, tabId, archive, panelSurface) {
  const panel = await panelSurface(ctx, tabId);
  const name = `${archive.shotName}-restarted`;
  ctx.panelSurfaces.set(name, panel.real ? 'real Chrome side panel' : `panel page (fallback: ${panel.reason})`);
  try {
    assert.ok(await panel.waitForText('#timeline .act-group .act-head', 6000), 'reopened chat has no action group');
    if (!await panel.evaluate(() => !!document.querySelector('#timeline .act-group.open'))) {
      await panel.click('#timeline .act-group .act-head');
    }
    const shown = await panel.evaluate(async () => {
      const selector = '#timeline .act-group.open .act-captured img';
      const img = await new Promise((resolve) => {
        const observer = new MutationObserver(check);
        function check() {
          const image = document.querySelector(selector);
          if (image || document.querySelector('.act-captured .act-shot-gone')) {
            observer.disconnect();
            resolve(image);
          }
        }
        observer.observe(document.getElementById('timeline'), { childList: true, subtree: true });
        AbortSignal.timeout(6000).addEventListener('abort', () => { observer.disconnect(); resolve(null); });
        check();
      });
      if (!img) return null;
      await img.decode();
      return img.naturalWidth && img.getBoundingClientRect().width ? img.closest('[data-shot]').dataset.shot : null;
    });
    assert.equal(shown, archive.expected.pictures.at(-1).imageId, 'reopened panel did not display the last captured page');
    const file = path.join(archive.shotDir, `${name}-panel.png`);
    await panel.screenshot(file);
    archive.screenshots.push(file);
    console.log(`Restarted panel screenshot: ${file}`);
    await checkContextSettings(panel, archive);
  } finally {
    ctx.panel.pageErrors.push(...panel.errors());
    await panel.close();
  }
}

export async function verifyReopenedChat(ctx, tabId, archive, panelSurface) {
  const { expected } = archive;
  const payload = { sessionId: expected.chatId };
  const request = (action) => send(ctx.driver, tabId, action, payload);
  const fresh = await request('GET_AGENT_STATE');
  assert.equal(fresh.history.length, 0, 'expected a new runner');
  const loaded = await request('LOAD_CHAT');
  assert.ok(loaded.success, loaded.error);
  const state = await request('GET_AGENT_STATE');
  assert.deepEqual(await captureChat(ctx.driver, tabId, state), expected);
  await checkPanel(ctx, tabId, archive, panelSurface);
  const cleared = await request('CLEAR_HISTORY');
  assert.ok(cleared.success, cleared.error);
  const deleted = await request('DELETE_CHAT');
  assert.ok(deleted.success, deleted.error);
  const reopened = await request('LOAD_CHAT');
  assert.equal(reopened.success, false, 'deleted chat could still be opened');
  for (const { imageId } of expected.pictures) {
    const shot = await send(ctx.driver, tabId, 'GET_SCREENSHOT', { imageId });
    assert.equal(shot.success, false, `deleted screenshot ${imageId} still available`);
  }
  console.log(`Chromium restart: ${expected.rows.length} rows, ${expected.pictures.length} identical screenshots, panel display and deletion verified`);
}
