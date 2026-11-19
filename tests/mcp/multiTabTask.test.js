import test from 'node:test';
import assert from 'node:assert/strict';
import { MULTI_TAB_PROMPT, TASKS, multiTabPageProblems } from './tasks.mjs';

const task = TASKS['web-multi-tab-check'];

test('web-multi-tab-check starts on notebook.html and requires open_tab, close_tab, headline, and KEEP_THIS_EDIT', () => {
  assert.equal(task.page, 'notebook.html');
  assert.equal(task.web, true);
  assert.equal(task.prompt, MULTI_TAB_PROMPT);
  assert.match(task.prompt, /\{FIXTURE_ORIGIN\}\/cookie-banner\.html/);

  const goodSteps = [
    { action: { action: 'open_tab', url: 'http://127.0.0.1:8765/cookie-banner.html' } },
    { action: { action: 'close_tab' } }
  ];
  assert.equal(task.check({ answer: 'Headline: The Old Lighthouse Reopens. Cell 2 still has KEEP_THIS_EDIT.', steps: goodSteps }), true);
  assert.equal(task.check({ answer: 'Headline: The Old Lighthouse Reopens. Cell 2 was reset.', steps: goodSteps }), false);
  assert.equal(task.check({ answer: 'Cell 2 has KEEP_THIS_EDIT.', steps: goodSteps }), false);
  assert.equal(task.check({ answer: 'Lighthouse and KEEP_THIS_EDIT', steps: [{ action: { action: 'navigate' } }] }), false);
  assert.equal(task.check({ answer: 'Lighthouse and KEEP_THIS_EDIT', steps: [{ action: { action: 'open_tab' } }] }), false);
});

test('multiTabPageProblems verifies unsaved cell 2 edit, consent cookie, and no leftover tabs', async () => {
  const makePage = ({ url, code, cookies }) => ({
    evaluate: async () => ({ url, code }),
    cookies: async () => cookies
  });
  const makeDriver = (tabs) => ({
    evaluate: async (fn, keep) => {
      const prev = globalThis.chrome;
      globalThis.chrome = { tabs: { query: async () => tabs } };
      try {
        return await fn(keep);
      } finally {
        globalThis.chrome = prev;
      }
    }
  });

  const ok = await multiTabPageProblems(
    makePage({
      url: 'http://127.0.0.1:8765/notebook.html',
      code: "print('KEEP_THIS_EDIT')",
      cookies: [{ name: 'cookie_consent', value: 'all' }]
    }),
    {
      tabId: 2,
      tabIdsBefore: new Set([1]),
      driver: makeDriver([
        { id: 1, url: 'chrome-extension://abc/driver.html' },
        { id: 2, url: 'http://127.0.0.1:8765/notebook.html' }
      ])
    }
  );
  assert.deepEqual(ok, []);

  const bad = await multiTabPageProblems(
    makePage({
      url: 'http://127.0.0.1:8765/cookie-banner.html',
      code: 'import os',
      cookies: []
    }),
    {
      tabId: 2,
      tabIdsBefore: new Set([1]),
      driver: makeDriver([
        { id: 1, url: 'chrome-extension://abc/driver.html' },
        { id: 2, url: 'http://127.0.0.1:8765/notebook.html' },
        { id: 3, url: 'http://127.0.0.1:8765/cookie-banner.html' }
      ])
    }
  );
  assert.equal(bad.length, 4);
  assert.match(bad.join('\n'), /notebook\.html/);
  assert.match(bad.join('\n'), /KEEP_THIS_EDIT/);
  assert.match(bad.join('\n'), /cookie_consent/);
  assert.match(bad.join('\n'), /left 1 temporary tab/);
});
