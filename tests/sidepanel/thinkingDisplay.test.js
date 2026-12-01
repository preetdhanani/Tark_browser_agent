import test from 'node:test';
import assert from 'node:assert/strict';

import { install, settle } from './fakePanelDom.js';

const { getEl } = install();

const {
  renderState,
  initTimelineInteraction,
  initEventListeners,
  loadSettings
} = await import('../../sidepanel/sidepanel.js');

initEventListeners();
await loadSettings();
initTimelineInteraction();

let ver = 100;
function stateWithHistory(history) {
  ver += 1;
  return {
    status: 'running',
    task: 'Solve tasks',
    history,
    planSteps: [],
    stepCount: history.filter((h) => h.type === 'agent_response').length,
    stateVersion: ver,
    bootId: 'boot-thinking',
    chatId: 'chat_thinking'
  };
}

test('short thinking renders inline by default without clickable has-why semantics', () => {
  renderState(stateWithHistory([
    { type: 'user_goal', turn: 1, prompt: 'Test', timestamp: '10:00', isNewRun: true },
    { type: 'agent_response', step: 1, thought: 'Read the page first', action: { action: 'read_page' }, rawResponse: '{}' },
    { type: 'execution_result', step: 1, success: true, message: 'ok' }
  ]));
  const timeline = getEl('timeline').innerHTML;
  assert.match(timeline, /<div class="act-why act-why-preview">Read the page first<\/div>/);
  assert.doesNotMatch(timeline, /class="act-row[^"]*has-why/);
  assert.doesNotMatch(timeline, /act-why-full/);
});

test('long reasoning renders medium-level preview and toggles to full without double display across re-renders', async () => {
  const longReasoning = 'First I inspect the list of items on screen to separate locked entries from unlocked ones. '
    + 'Next I navigate to the first available entry, read its full constraints, draft a clean solution, and verify the test output before moving on.';
  const history = [
    { type: 'user_goal', turn: 1, prompt: 'Test', timestamp: '10:00', isNewRun: true },
    {
      type: 'agent_response',
      step: 1,
      thought: 'Open the first unlocked item',
      reasoning: longReasoning,
      action: { action: 'click', element_id: 5 },
      rawResponse: '{}'
    },
    { type: 'execution_result', step: 1, success: true, message: 'ok' }
  ];
  renderState(stateWithHistory(history));
  const timeline = getEl('timeline');
  assert.match(timeline.innerHTML, /class="act-row[^"]*has-why"[^>]*role="button"[^>]*aria-expanded="false"/);
  assert.match(timeline.innerHTML, /<div class="act-why act-why-preview act-why-expandable" data-row="1:1" >[\s\S]*?<span class="act-why-more">more<\/span><\/div>/);
  assert.match(timeline.innerHTML, /<div class="act-why act-why-full act-why-expandable" data-row="1:1" hidden>[\s\S]*?<span class="act-why-more">less<\/span><\/div>/);

  const previewEl = { hidden: false };
  const fullEl = { hidden: true };
  const rowBtn = { expanded: 'false', setAttribute(k, v) { if (k === 'aria-expanded') this.expanded = v; } };
  const item = {
    querySelector(sel) {
      if (sel === '.act-why-preview') return previewEl;
      if (sel === '.act-why-full') return fullEl;
      if (sel === '.act-row.has-why') return rowBtn;
      return null;
    }
  };
  const trigger = {
    getAttribute(k) { return k === 'data-row' ? '1:1' : null; },
    getBoundingClientRect() { return { top: 100, bottom: 120 }; },
    closest(sel) {
      if (sel.includes('act-why-expandable')) return trigger;
      if (sel === '.act-item') return item;
      return null;
    }
  };

  await timeline.dispatchEvent({ type: 'click', target: trigger });
  await settle();
  assert.equal(previewEl.hidden, true);
  assert.equal(fullEl.hidden, false);
  assert.equal(rowBtn.expanded, 'true');

  renderState(stateWithHistory(history));
  assert.match(timeline.innerHTML, /class="act-row[^"]*has-why"[^>]*aria-expanded="true"/);
  assert.match(timeline.innerHTML, /<div class="act-why act-why-preview act-why-expandable" data-row="1:1" hidden>/);
  assert.match(timeline.innerHTML, /<div class="act-why act-why-full act-why-expandable" data-row="1:1" >/);
});
