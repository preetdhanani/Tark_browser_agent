/**
 * The repeat guard of the tool loop (src/background/mcp/progress.ts): what makes two steps the
 * same, when a step changed nothing, when the per-tool hint comes, and when the one reflection
 * note is due. Pure code, so every rule is checked here without a browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ProgressTracker,
  REFLECTION_THRESHOLD,
  REFLECTION_WINDOW,
  REPEAT_HINT_PREFIX,
  repeatHint,
  stepKey
} from '../../src/background/mcp/progress.ts';
import { observationLine, SAME_PICTURE_NOTE, SAME_TEXT_NOTE } from '../../src/background/mcp/server.ts';
import { PLAN_FIRST_TEXT } from '../../src/background/mcp/client.ts';

/** The server's own quiet observation, so the tracker is checked against the real wording. */
const QUIET = observationLine({
  base: true, url: 'https://a.test/', urlChanged: false, focus: null, focusChanged: false,
  scroll: { x: 0, y: 0 }, scrollChanged: false, container: null, textHash: 'h', textChanged: false,
  added: '', removed: '', changedChars: 0
} as any);
const CHANGED = observationLine({
  base: true, url: 'https://a.test/', urlChanged: false, focus: null, focusChanged: false,
  scroll: { x: 0, y: 0 }, scrollChanged: false, container: null, textHash: 'h2', textChanged: true,
  added: 'Saved', removed: '', changedChars: 5
} as any);
const deadClick = `Clicked element [3]\n${QUIET}`;

test('stepKey: the reason is ignored, coordinates snap to 24 px, element ids are normalized', () => {
  assert.equal(stepKey('click', { x: 700, y: 410, reason: 'a' }), stepKey('click', { x: 705, y: 405, reason: 'b' }));
  assert.notEqual(stepKey('click', { x: 700, y: 420 }), stepKey('click', { x: 760, y: 420 }));
  assert.equal(stepKey('click', { element_id: '7' }), stepKey('click', { element_id: 7 }));
  assert.equal(stepKey('click', { element_id: 'None', x: 10, y: 10 }), stepKey('click', { x: 10, y: 10 }));
  assert.equal(stepKey('find', { query: '  Export   CSV ' }), stepKey('find', { query: 'Export CSV' }));
  assert.notEqual(stepKey('read_page', { part: 1 }), stepKey('read_page', { part: 2 }));
  assert.notEqual(stepKey('click', { element_id: 3 }), stepKey('scroll', { element_id: 3 }));
});

test('the second identical no-progress step gets the per-tool hint, the first does not', () => {
  const t = new ProgressTracker();
  assert.equal(t.record('click', { element_id: 3 }, deadClick).hint, null);
  const second = t.record('click', { element_id: 3, reason: 'again' }, deadClick);
  assert.ok(second.hint?.startsWith(REPEAT_HINT_PREFIX));
  assert.match(second.hint!, /press_key select_all, then type without element_id/);
  assert.equal(second.repeats, 2);
});

test('a step that changed something never gets a hint, even when repeated', () => {
  const t = new ProgressTracker();
  for (let i = 0; i < 5; i++) {
    const note = t.record('click', { element_id: 3 }, `Clicked element [3]\n${CHANGED}`);
    assert.equal(note.hint, null);
    assert.equal(note.reflect, false);
  }
});

test('per-tool hints: scroll that did not move, repeated read, repeated screenshot', () => {
  const t = new ProgressTracker();
  t.record('scroll', { direction: 'down' }, 'Did not move: the page did not scroll.');
  assert.match(t.record('scroll', { direction: 'down' }, 'Did not move: the page did not scroll.').hint || '', /element_id of the panel.*PageDown/);
  assert.equal(t.record('read_page', {}, 'Page text').hint, null);
  assert.match(t.record('read_page', {}, `${SAME_TEXT_NOTE}\nPage text`).hint || '', /read_page \{part\}.*element_id.*find/);
  assert.equal(t.record('take_screenshot', {}, 'Captured').hint, null);
  assert.match(t.record('take_screenshot', {}, `${SAME_PICTURE_NOTE} Captured`).hint || '', /picture did not change.*act/i);
  assert.match(repeatHint('navigate', 2), /choose another tool/);
});

test('a go_back or go_forward that did not move feeds the stall and repeat machinery, and a real move resets it', () => {
  // "Went back in history" for a tab that stayed put made every go_back look like progress and
  // reset the stall counter forever; the did-not-move wording is what the tracker reads.
  const t = new ProgressTracker();
  const stuck = 'Did not move: there is no earlier page in this tab\'s history.';
  assert.equal(t.record('go_back', { reason: 'first' }, stuck).hint, null, 'the first did-not-move gets no hint yet');
  assert.match(t.record('go_back', { reason: 'second' }, stuck).hint || '', /go_back/, 'the repeat gets the hint');
  const third = t.record('go_back', { reason: 'third' }, stuck);
  assert.ok(third.hint, 'the third one is told again');
  assert.ok(third.noProgressInWindow >= 3, 'the did-not-move steps count as no progress in the window');
  assert.equal(t.stepsSinceProgress, 3, 'three did-not-move moves fed the stall counter instead of resetting it');
  // A go_back that really moved the tab is progress again.
  t.record('go_back', { reason: 'now it works' }, 'Went back in history\n\nNOW ON: Items (https://shop.test/items)');
  assert.equal(t.stepsSinceProgress, 0, 'a real move resets the stall counter');
  // The same for go_forward.
  const f = new ProgressTracker();
  const stuckForward = 'Did not move: there is no later page in this tab\'s history.';
  f.record('go_forward', {}, stuckForward);
  assert.match(f.record('go_forward', {}, stuckForward).hint || '', /go_forward/);
  assert.equal(f.stepsSinceProgress, 2);
});

test('an element list or find that brings the same text again is no progress', () => {
  const t = new ProgressTracker();
  assert.equal(t.record('find', { query: 'x' }, '[1] button "X"').hint, null);
  assert.ok(t.record('find', { query: 'x' }, '[1] button "X"').hint);
  // A first error is not held against the run; the same error again is.
  const u = new ProgressTracker();
  assert.equal(u.record('click', { element_id: 9 }, 'Error: covered').hint, null);
  assert.ok(u.record('click', { element_id: 9 }, 'Error: covered').hint);
});

test(`the reflection comes after ${REFLECTION_THRESHOLD} no-progress steps within ${REFLECTION_WINDOW}, at most once per window`, () => {
  const t = new ProgressTracker();
  const notes = [];
  notes.push(t.record('get_page_elements', {}, '[3] button "Export"'));
  for (let i = 0; i < 4; i++) notes.push(t.record('click', { element_id: 3 }, deadClick));
  assert.deepEqual(notes.map((n) => n.reflect), [false, false, false, false, true]);
  // Still stuck: no second reflection until six more steps have passed.
  const more = [];
  for (let i = 0; i < 6; i++) more.push(t.record('click', { element_id: 3 }, deadClick).reflect);
  assert.deepEqual(more, [false, false, false, false, false, true]);
});

test('the window is run-wide: different stuck steps add up, progress in between dilutes them', () => {
  const t = new ProgressTracker();
  t.record('click', { x: 700, y: 420 }, deadClick);
  t.record('scroll', { direction: 'down' }, 'Did not move: x.');
  t.record('click', { element_id: 2 }, `ok\n${CHANGED}`);
  t.record('take_screenshot', {}, `${SAME_PICTURE_NOTE} Captured`);
  const fourth = t.record('press_key', { key: 'Tab' }, `Pressed Tab\n${QUIET}`);
  assert.equal(fourth.noProgressInWindow, 4);
  assert.equal(fourth.reflect, true);
  const v = new ProgressTracker();
  for (const tool of ['click', 'read_page', 'click', 'read_page', 'click', 'read_page']) {
    v.record(tool, { n: Math.random() }, tool === 'click' ? deadClick : 'new text');
  }
  assert.equal(v.record('read_page', { n: 1 }, 'fresh').reflect, false);
});

test('PLAN_FIRST refusals and update_plan never count, and update_plan does not reset the record', () => {
  const t = new ProgressTracker();
  for (let i = 0; i < 6; i++) {
    const note = t.record('click', { element_id: 3 }, PLAN_FIRST_TEXT, { planFirst: true });
    assert.equal(note.hint, null);
    assert.equal(note.reflect, false);
  }
  assert.equal(t.count, 0);
  t.record('click', { element_id: 3 }, deadClick);
  t.record('click', { element_id: 3 }, deadClick);
  t.record('update_plan', { plan: ['Try again'] }, 'Plan approved. Execute the plan step by step.');
  assert.equal(t.count, 2);
  t.record('click', { element_id: 3 }, deadClick);
  assert.equal(t.record('click', { element_id: 3 }, deadClick).reflect, true);
});

test('a wait counts only when the read after it is unchanged', () => {
  const t = new ProgressTracker();
  t.record('wait', { amount: 2 }, 'Waited 2s');
  t.record('read_page', {}, 'Page text v1');
  t.record('wait', { amount: 2 }, 'Waited 2s');
  const changed = t.record('read_page', {}, 'Page text v2');
  assert.equal(changed.noProgressInWindow, 0, 'a wait followed by new text is progress');
  t.record('wait', { amount: 2 }, 'Waited 2s');
  const same = t.record('read_page', {}, `${SAME_TEXT_NOTE}\nPage text v2`);
  assert.equal(same.noProgressInWindow, 2, 'the wait and the unchanged read both changed nothing');
  // A pending wait never counts on its own.
  const u = new ProgressTracker();
  for (let i = 0; i < 3; i++) u.record('wait', { amount: 1 }, 'Waited 1s');
  assert.equal(u.record('wait', { amount: 1 }, 'Waited 1s').noProgressInWindow, 0);
});

test('reset clears the record for a new task', () => {
  const t = new ProgressTracker();
  t.record('click', { element_id: 3 }, deadClick);
  t.reset();
  assert.equal(t.record('click', { element_id: 3 }, deadClick).hint, null);
});

test('wait observation counts productive waits as progress, unknown stays pending, and URL change clears tab repeat counts', () => {
  const t = new ProgressTracker();
  for (let i = 0; i < 4; i++) {
    const note = t.record('wait', { amount: 2 }, `Waited 2s\n${CHANGED}`, { url: 'https://p.test/a', tabId: 1 });
    assert.equal(note.hint, null, 'productive waits must not trigger repeat hint');
  }
  assert.equal(t.stepsSinceProgress, 0);

  t.record('wait', { amount: 2 }, 'Waited 2s\nObservation: unknown (the page did not answer the effect probe)', { url: 'https://p.test/a', tabId: 1 });
  assert.equal(t.stepsSinceProgress, 1, 'unknown probe must not reset stepsSinceProgress');

  const quietWait = `Waited 2s\n${QUIET}`;
  assert.equal(t.record('wait', { amount: 2 }, quietWait, { url: 'https://p.test/a', tabId: 1 }).hint, null);
  assert.match(t.record('wait', { amount: 2 }, quietWait, { url: 'https://p.test/a', tabId: 1 }).hint || '', /Read the page or take a screenshot/);

  t.record('click', { element_id: 6 }, deadClick, { url: 'https://p.test/a', tabId: 1 });
  const crossPage = t.record('click', { element_id: 6 }, deadClick, { url: 'https://p.test/b', tabId: 1 });
  assert.equal(crossPage.hint, null, 'navigating to a new URL clears repeat counts from the previous URL');
});

test('scroll thrashing over revisited positions triggers Hint (repeated scroll) and stall, while forward scrolls on small panels and acting reset cleanly', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://list.test/', tabId: 1 };
  // Small panel (step 160px) scrolling steadily forward must NOT trigger revisit warnings
  for (const top of [160, 320, 480, 640]) {
    const note = t.record('scroll', { direction: 'down' }, `Scrolled the panel down 160px, now at ${top} of 3000px.`, ctx);
    assert.equal(note.hint, null);
  }
  assert.equal(t.stepsSinceProgress, 0);

  // Scrolling back over already-visited positions counts as no progress and emits repeated-scroll hint (not "did not move")
  const rev1 = t.record('scroll', { direction: 'up' }, 'Scrolled the panel up 160px, now at 480 of 3000px.', ctx);
  assert.equal(t.stepsSinceProgress, 1);
  assert.equal(rev1.hint, null);
  const rev2 = t.record('scroll', { direction: 'up' }, 'Scrolled the panel up 160px, now at 320 of 3000px.', ctx);
  assert.equal(t.stepsSinceProgress, 2);
  assert.match(rev2.hint || '', /Hint \(repeated scroll\)/);
  assert.doesNotMatch(rev2.hint || '', /did not move/);

  // A dead click does NOT reset visited scroll history
  t.record('click', { element_id: 9 }, deadClick, ctx);
  const rev3 = t.record('scroll', { direction: 'up' }, 'Scrolled the panel up 160px, now at 160 of 3000px.', ctx);
  assert.match(rev3.hint || '', /Hint \(repeated scroll\)/);

  // Infinite scroll growth resets streak and counts as progress
  const grew = t.record('scroll', { direction: 'down' }, 'Scrolled the panel down 160px, now at 320 of 4200px, and more content loaded below.', ctx);
  assert.equal(grew.hint, null);
  assert.equal(t.stepsSinceProgress, 0);

  // Productive click or save_data clears visited scroll history
  t.record('click', { element_id: 2 }, `Clicked element [2]\n${CHANGED}`, ctx);
  const afterClick = t.record('scroll', { direction: 'down' }, 'Scrolled the panel down 160px, now at 160 of 4200px.', ctx);
  assert.equal(afterClick.hint, null);
  assert.equal(t.stepsSinceProgress, 0);

  // Pre-sleep wait page refresh counts as progress even if Observation line says nothing in view changed during sleep
  const waitRefresh = t.record('wait', { amount: 2 }, `Waited 2s\n${QUIET}\nThe page updated since your last view: a fresh screenshot is attached.`, ctx);
  assert.equal(waitRefresh.hint, null);
  assert.equal(t.stepsSinceProgress, 0);
});

test('repeated toggle clicks and tab switches do not clear visited scroll history, while major view replacement does', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://list.test/', tabId: 1 };

  t.record('scroll', { direction: 'down' }, 'Scrolled the panel down 200px, now at 200 of 3000px.', ctx);
  t.record('scroll', { direction: 'down' }, 'Scrolled the panel down 200px, now at 400 of 3000px.', ctx);

  // First toggle click is new, so it clears once; re-scroll and toggle again (e.g. close/reopen same filter)
  t.record('click', { element_id: 42 }, 'Clicked element [42]\nObservation: focus moved to "button"; text in view changed (+"Filter"); scroll unchanged; url unchanged', ctx);
  t.record('scroll', { direction: 'down' }, 'Scrolled the panel down 200px, now at 200 of 3000px.', ctx);
  t.record('scroll', { direction: 'down' }, 'Scrolled the panel down 200px, now at 400 of 3000px.', ctx);

  // Second click on the same toggle button without major view change must NOT clear visitedScrolls
  t.record('click', { element_id: 42 }, 'Clicked element [42]\nObservation: focus moved to "button"; text in view changed (-"Filter"); scroll unchanged; url unchanged', ctx);
  // switch_tab must NOT clear visitedScrolls either
  t.record('switch_tab', { tab_id: 2 }, 'Switched active tab to [2]', ctx);

  const rev1 = t.record('scroll', { direction: 'up' }, 'Scrolled the panel up 200px, now at 200 of 3000px.', ctx);
  assert.equal(rev1.hint, null);
  const rev2 = t.record('scroll', { direction: 'up' }, 'Scrolled the panel up 200px, now at 0 of 3000px.', ctx);
  assert.match(rev2.hint || '', /Hint \(repeated scroll\)/);

  // Repeated Next-page button click that replaces the list ("The view changed a lot:") clears visitedScrolls cleanly
  t.record('click', { element_id: 42 }, 'Clicked element [42]\nObservation: text in view changed\nThe view changed a lot: a fresh screenshot of it is attached.', ctx);
  const nextPageScroll = t.record('scroll', { direction: 'down' }, 'Scrolled the panel down 200px, now at 200 of 3000px.', ctx);
  assert.equal(nextPageScroll.hint, null);
});
