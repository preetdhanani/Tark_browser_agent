/**
 * The repeat guard of the tool loop (src/background/mcp/progress.ts): what makes two steps the
 * same, when a step changed nothing, when the per-tool hint comes, and when the one reflection
 * note is due. Pure code, so every rule is checked here without a browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  diffPolarity,
  mergeScrollInterval,
  observationClause,
  ProgressTracker,
  REFLECTION_THRESHOLD,
  REFLECTION_WINDOW,
  REPEAT_HINT_PREFIX,
  repeatHint,
  SCROLL_STREAK_LIMIT,
  stepKey
} from '../../src/background/mcp/progress.ts';
import { observationLine, SAME_PICTURE_NOTE, SAME_TEXT_NOTE } from '../../src/background/mcp/server.ts';
import { PLAN_FIRST_TEXT } from '../../src/background/mcp/client.ts';

/** The server's own quiet observation, so the tracker is checked against the real wording. */
const QUIET = observationLine({
  base: true, url: 'https://a.test/', urlChanged: false, focus: null, focusChanged: false,
  scroll: { x: 0, y: 0 }, scrollChanged: false, container: null, textHash: 'h', textChanged: false,
  added: '', removed: '', changedChars: 0
});
const CHANGED = observationLine({
  base: true, url: 'https://a.test/', urlChanged: false, focus: null, focusChanged: false,
  scroll: { x: 0, y: 0 }, scrollChanged: false, container: null, textHash: 'h2', textChanged: true,
  added: 'Saved', removed: '', changedChars: 5
});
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
  assert.match(second.hint!, /type with its element_id and mode="replace"/);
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

test('diffPolarity, observationClause, and mergeScrollInterval handle observation lines and overlapping spans', () => {
  const openRes = 'Clicked element [141]: open filter\nObservation: focus moved to "1"; text in view changed (+"Status Difficulty Topics"); scroll unchanged; url unchanged\nThe view changed: a fresh screenshot of it is attached.';
  const closeRes = 'Clicked element [141]: close filter\nObservation: focus still on "1"; text in view changed (-"Status Difficulty Topics"); scroll unchanged; url unchanged';
  const bothRes = 'Clicked element [141]\nObservation: text in view changed (+"New" -"Old"); scroll unchanged; url unchanged';
  const focusHyphenRes = 'Clicked element [141]\nObservation: focus moved to "Status - filter"; text in view changed (+"Open"); scroll unchanged; url unchanged';

  assert.match(observationClause(openRes), /^Observation: focus moved to/);
  assert.equal(diffPolarity(openRes), 'add');
  assert.equal(diffPolarity(closeRes), 'remove');
  assert.equal(diffPolarity(bothRes), 'both');
  assert.equal(diffPolarity(focusHyphenRes), 'add');
  assert.equal(diffPolarity('Clicked element [141]\nObservation: nothing in view changed'), 'none');

  assert.deepEqual(mergeScrollInterval([[0, 1000]], [900, 1900]), [[0, 1900]]);
  assert.deepEqual(mergeScrollInterval([[0, 500], [1000, 1500]], [400, 1100]), [[0, 1500]]);
  assert.deepEqual(mergeScrollInterval([[0, 500]], [2000, 2000]), [[0, 500], [2000, 2000]]);
});

test('same-element toggle loop triggers Hint (toggle loop) even with varying reason, find in between, and preserves visitedScrolls', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://list.test/', tabId: 1 };

  const open1 = 'Clicked element [141]: first click\nObservation: focus moved to "1"; text in view changed (+"Status Difficulty Topics"); scroll unchanged; url unchanged';
  const close1 = 'Clicked element [141]: second click\nObservation: focus still on "1"; text in view changed (-"Status Difficulty Topics"); scroll unchanged; url unchanged';
  const open2 = 'Clicked element [141]: third click\nObservation: focus moved to "1"; text in view changed (+"Status Difficulty Topics"); scroll unchanged; url unchanged';
  const close2 = 'Clicked element [141]: fourth click\nObservation: focus still on "1"; text in view changed (-"Status Difficulty Topics"); scroll unchanged; url unchanged';

  assert.equal(t.record('click', { element_id: 141, reason: 'open' }, open1, ctx).hint, null);
  t.record('scroll', { direction: 'down', pages: 3 }, 'Scrolled the page down 1914px, now at 1914 of 10000px.', ctx);
  t.record('scroll', { direction: 'down', pages: 3 }, 'Scrolled the page down 1914px, now at 3828 of 10000px.', ctx);

  assert.equal(t.record('click', { element_id: 141, reason: 'close' }, close1, ctx).hint, null);
  assert.equal(t.stepsSinceProgress, 0);

  // An intervening find must not clear the toggle state
  t.record('find', { query: 'Status' }, 'No element on this page matches "Status".', ctx);

  const third = t.record('click', { element_id: 141, reason: 'open again' }, open2, ctx);
  assert.match(third.hint || '', /Hint \(toggle loop\)/);
  assert.doesNotMatch(third.hint || '', /changed nothing/);
  assert.ok(t.stepsSinceProgress >= 2);

  const fourth = t.record('click', { element_id: 141, reason: 'close again' }, close2, ctx);
  assert.match(fourth.hint || '', /Hint \(toggle loop\)/);

  // visitedScrolls must still be intact after a toggle loop
  t.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1276px, now at 1276 of 10000px.', ctx);
  const rev = t.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1276px, now at 2552 of 10000px.', ctx);
  assert.match(rev.hint || '', /Hint \(repeated scroll\)/);
});

test('toggle loop does not false-trigger on major pagination or identical save/add clicks', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://list.test/', tabId: 1 };

  for (let i = 0; i < 4; i++) {
    const pageClick = 'Clicked element [42]\nObservation: text in view changed (+"Row 1")\nThe view changed a lot: a fresh screenshot of it is attached.';
    const note = t.record('click', { element_id: 42 }, pageClick, ctx);
    assert.doesNotMatch(note.hint || '', /Hint \(toggle loop\)/);
  }

  const u = new ProgressTracker();
  for (let i = 0; i < 4; i++) {
    const addClick = 'Clicked element [5]\nObservation: text in view changed (+"Added item"); scroll unchanged; url unchanged';
    const note = u.record('click', { element_id: 5 }, addClick, ctx);
    assert.doesNotMatch(note.hint || '', /Hint \(toggle loop\)/);
  }
});

test('interval-based scroll revisit catches mixed step sizes, leaves bottom jumps as point-only, and allows small final scrolls', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://list.test/', tabId: 1 };

  t.record('scroll', { direction: 'down', pages: 3 }, 'Scrolled the page down 1914px, now at 1914 of 27000px.', ctx);
  t.record('scroll', { direction: 'down', pages: 3 }, 'Scrolled the page down 1914px, now at 3828 of 27000px.', ctx);
  t.record('scroll', { direction: 'top' }, 'Scrolled the page up 3828px, now at 0 of 27000px, the top.', ctx);
  assert.equal(t.stepsSinceProgress, 1);

  // Mixed step size (1276px) landing inside [0, 3828] is caught as a revisit immediately
  const mixed = t.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1276px, now at 1276 of 27000px.', ctx);
  assert.match(mixed.hint || '', /Hint \(repeated scroll\)/);
  assert.equal(t.stepsSinceProgress, 2);

  // A direct bottom jump records only the bottom endpoint, not the skipped middle [0..26000]
  const j = new ProgressTracker();
  j.record('scroll', { direction: 'bottom' }, 'Scrolled the page down 26000px, now at 26000 of 26000px, the bottom.', ctx);
  const mid = j.record('scroll', { direction: 'up', pages: 5 }, 'Scrolled the page up 3000px, now at 10000 of 26000px.', ctx);
  assert.equal(mid.hint, null);
  assert.equal(j.stepsSinceProgress, 0);

  // Small 40px scroll to the bottom must NOT false-trigger revisit
  const s = new ProgressTracker();
  s.record('scroll', { direction: 'down', pages: 5 }, 'Scrolled the page down 2950px, now at 2950 of 2990px.', ctx);
  const lastBit = s.record('scroll', { direction: 'down', pages: 1 }, 'Scrolled the page down 40px, now at 2990 of 2990px, the bottom.', ctx);
  assert.equal(lastBit.hint, null);
  assert.equal(s.stepsSinceProgress, 0);
});

test('consecutive no-progress or failed coordinate clicks at different coordinates trigger coordinate-click hint across screenshots and reset on get_page_elements', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://editor.test/', tabId: 7 };
  const quiet = 'Clicked at (600, 210) in the picture\nObservation: nothing in view changed; focus unchanged; url unchanged';
  const errLayout = 'Error: the controls on the page have moved since that screenshot, so the picture no longer shows where things are. Take a new screenshot, or click by element_id.';

  assert.equal(t.record('click', { x: 600, y: 210 }, quiet, ctx).hint, null);
  t.record('take_screenshot', {}, 'Captured the visible page (1260x956, image/jpeg).', ctx);
  const second = t.record('click', { x: 530, y: 220 }, errLayout, ctx);
  assert.match(second.hint || '', /Hint \(coordinate clicks\)/);
  assert.match(second.hint || '', /get_page_elements or find/);

  // Intervening get_page_elements clears the coordinate-click streak.
  t.record('get_page_elements', {}, '[1] textarea "Code editor"', ctx);
  const afterList = t.record('click', { x: 700, y: 240 }, quiet, ctx);
  assert.equal(afterList.hint, null);
});

test('long forward scroll streak warns at limit without misreporting did not move, and resets on find/open_tab/cross-tab save_data', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://list.test/', tabId: 1 };

  for (let i = 1; i < SCROLL_STREAK_LIMIT; i++) {
    const note = t.record('scroll', { direction: 'down', pages: 3 }, `Scrolled the page down 2000px, now at ${i * 2000} of 50000px.`, ctx);
    assert.equal(note.hint, null);
    assert.equal(t.stepsSinceProgress, 0);
  }
  const sixth = t.record('scroll', { direction: 'down', pages: 3 }, `Scrolled the page down 2000px, now at ${SCROLL_STREAK_LIMIT * 2000} of 50000px.`, ctx);
  assert.match(sixth.hint || '', /Hint \(long scroll\)/);
  assert.doesNotMatch(sixth.hint || '', /did not move/);
  assert.equal(t.stepsSinceProgress, 1);

  // find or save_data on another tab resets forwardScrollStreak for tab 1
  t.record('save_data', { records: [{ id: 1 }] }, 'Saved 1 new record (1 in total).', { url: 'https://list.test/item/1', tabId: 2, taskProgress: true });
  const afterSave = t.record('scroll', { direction: 'down', pages: 3 }, 'Scrolled the page down 2000px, now at 14000 of 50000px.', ctx);
  assert.equal(afterSave.hint, null);
  assert.equal(t.stepsSinceProgress, 0);
});

test('press_key Escape and Tab without major view change do not wipe visitedScrolls or forwardScrollStreak', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://list.test/', tabId: 1 };

  t.record('scroll', { direction: 'down', pages: 3 }, 'Scrolled the page down 2000px, now at 2000 of 20000px.', ctx);
  t.record('scroll', { direction: 'down', pages: 3 }, 'Scrolled the page down 2000px, now at 4000 of 20000px.', ctx);
  t.record('press_key', { key: 'Escape' }, 'Pressed Escape\nObservation: text in view changed (-"Modal"); scroll unchanged; url unchanged', ctx);
  t.record('press_key', { key: 'Tab' }, 'Pressed Tab\nObservation: focus moved to "Next"; scroll unchanged; url unchanged', ctx);

  t.record('scroll', { direction: 'up', pages: 2 }, 'Scrolled the page up 1500px, now at 2500 of 20000px.', ctx);
  const rev = t.record('scroll', { direction: 'up', pages: 2 }, 'Scrolled the page up 1500px, now at 1000 of 20000px.', ctx);
  assert.match(rev.hint || '', /Hint \(repeated scroll\)/);
});

test('open_tab counts as progress once per URL, but duplicate/reused/already-open URLs do not reset stall or scroll streak and trigger repeatHint', () => {
  const t = new ProgressTracker();
  const listCtx = { url: 'https://list.test/', tabId: 1 };

  for (let i = 1; i < SCROLL_STREAK_LIMIT - 1; i++) {
    t.record('scroll', { direction: 'down', pages: 3 }, `Scrolled the page down 2000px, now at ${i * 2000} of 50000px.`, listCtx);
  }
  const freshOpen = t.record('open_tab', { url: 'https://x.test' }, 'Opened new tab [2] at https://x.test/ (main tab [1] stays open). Active tab is now [2].', { url: 'https://x.test/final', tabId: 2 });
  assert.equal(freshOpen.hint, null);
  assert.equal(t.stepsSinceProgress, 0);

  const dupSameUrl = t.record('open_tab', { url: 'https://x.test/' }, 'Tab [2] already has https://x.test/ open. Switched active tab to [2] instead of opening a duplicate tab.', { url: 'https://x.test/', tabId: 2 });
  assert.match(dupSameUrl.hint || '', /Hint \(repeated step\):.*open_tab/);
  assert.equal(t.stepsSinceProgress, 1, 'reusing already-open URL must not reset stepsSinceProgress');

  const didNotMove = t.record('open_tab', { url: 'https://x.test/' }, 'Did not move: tab [2] is already on https://x.test/.', { url: 'https://x.test/', tabId: 2 });
  assert.match(didNotMove.hint || '', /Hint \(repeated step\):.*open_tab/);
  assert.equal(t.stepsSinceProgress, 2);

  t.record('close_tab', { tab_id: 2 }, 'Closed tab [2]. Active tab is now [1].', listCtx);
  const reopenRedirected = t.record('open_tab', { url: 'https://x.test/final' }, 'Opened new tab [3] at https://x.test/final.', { url: 'https://x.test/final', tabId: 3 });
  assert.match(reopenRedirected.hint || '', /Hint \(repeated step\):.*open_tab/);
  assert.ok(t.stepsSinceProgress >= 1, 'reopening a previously visited redirected URL must not reset stall counter');
});

test('first-time get_page_elements and take_screenshot per (tab, url) reset stepsSinceProgress once, while repeats still increment', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://app.test/view', tabId: 1 };
  t.record('wait', { amount: 1 }, 'Waited 1s', ctx);
  t.record('wait', { amount: 1 }, 'Waited 1s', ctx);
  assert.equal(t.stepsSinceProgress, 2);

  t.record('get_page_elements', {}, '[1] button "Submit"', ctx);
  assert.equal(t.stepsSinceProgress, 0, 'first element list on a URL resets stall');
  t.record('get_page_elements', {}, '[1] button "Submit" (v2)', ctx);
  assert.equal(t.stepsSinceProgress, 1, 'second element list on same URL counts toward stall');

  t.record('take_screenshot', {}, 'Captured the visible page (800x600, image/png).', ctx);
  assert.equal(t.stepsSinceProgress, 0, 'first fresh screenshot on a URL resets stall');
  t.record('take_screenshot', {}, 'Same picture as your last screenshot. Captured the visible page (800x600, image/png).', ctx);
  assert.equal(t.stepsSinceProgress, 1, 'repeat screenshot counts toward stall');
});

test('press_key select_all reporting selection changed counts as progress without false repeat hints', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://app.test/editor', tabId: 1 };
  const selected = 'Pressed Meta+A (select all)\nObservation: focus still on "textbox \\"Code\\"", caret line "x"; selection changed; text in view unchanged; scroll unchanged; url unchanged';
  const r1 = t.record('press_key', { key: 'select_all' }, selected, ctx);
  const r2 = t.record('press_key', { key: 'select_all' }, selected, ctx);
  assert.equal(r1.hint, null);
  assert.equal(r2.hint, null);
  assert.equal(t.stepsSinceProgress, 0);
});

test('large >=300-char dropdown/drawer toggle loop with "The view changed a lot:" triggers Hint (toggle loop), preserves visitedScrolls once active, and NOW ON: clears recentMutatingByTab', () => {
  const t = new ProgressTracker();
  const ctx = { url: 'https://shop.test/catalog', tabId: 1 };
  const largePayload = 'Category A Category B Category C '.repeat(12).trim();
  assert.ok(largePayload.length >= 300);

  const openRes = `Clicked element [8]: open menu\nObservation: focus moved to "button"; text in view changed (+"${largePayload}"); scroll unchanged; url unchanged\nThe view changed a lot: a fresh screenshot of it is attached.`;
  const closeRes = `Clicked element [8]: close menu\nObservation: focus still on "button"; text in view changed (-"${largePayload}"); scroll unchanged; url unchanged\nThe view changed a lot: a fresh screenshot of it is attached.`;

  const c1 = t.record('click', { element_id: 8, reason: 'open drawer' }, openRes, ctx);
  assert.equal(c1.hint, null);
  assert.equal(t.stepsSinceProgress, 0);

  const c2 = t.record('click', { element_id: 8, reason: 'close drawer' }, closeRes, ctx);
  assert.equal(c2.hint, null);
  assert.equal(t.stepsSinceProgress, 0);

  // Record visited scroll positions before toggle loop triggers
  t.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1200px, now at 1200 of 10000px.', ctx);
  t.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1200px, now at 2400 of 10000px.', ctx);

  const c3 = t.record('click', { element_id: 8, reason: 'open drawer again' }, openRes, ctx);
  assert.match(c3.hint || '', /Hint \(toggle loop\)/);
  assert.equal(t.stepsSinceProgress, 1);

  const c4 = t.record('click', { element_id: 8, reason: 'close drawer again' }, closeRes, ctx);
  assert.match(c4.hint || '', /Hint \(toggle loop\)/);
  assert.equal(t.stepsSinceProgress, 2);

  // visitedScrolls must be preserved once isToggleLoop is true
  const rev1 = t.record('scroll', { direction: 'up', pages: 1 }, 'Scrolled the page up 600px, now at 1800 of 10000px.', ctx);
  assert.equal(rev1.hint, null);
  const rev2 = t.record('scroll', { direction: 'up', pages: 1 }, 'Scrolled the page up 600px, now at 1200 of 10000px.', ctx);
  assert.match(rev2.hint || '', /Hint \(repeated scroll\)/);

  // NOW ON: click clears recentMutatingByTab even before ctx.url changes
  const navT = new ProgressTracker();
  navT.record('click', { element_id: 8, reason: 'open menu' }, openRes, ctx);
  const navRes = 'Clicked element [8]: navigate\nObservation: url changed\nNOW ON: https://shop.test/next';
  const nav = navT.record('click', { element_id: 8, reason: 'follow link' }, navRes, ctx);
  assert.equal(nav.hint, null);
  assert.equal(navT.stepsSinceProgress, 0);

  const postNavOpen = navT.record('click', { element_id: 8, reason: 'reopen after nav' }, openRes, ctx);
  assert.equal(postNavOpen.hint, null);
  assert.equal(navT.stepsSinceProgress, 0);
});

test('non-regression: pagination Next, Load more, and 3-slide carousel with "The view changed a lot:" keep hint null and stepsSinceProgress 0', () => {
  const ctx = { url: 'https://list.test/items', tabId: 1 };

  // 1. Pagination Next (+"Row 11..." -"Row 1..." + "The view changed a lot:") clears visitedScrolls
  const pag = new ProgressTracker();
  pag.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1200px, now at 1200 of 5000px.', ctx);
  pag.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1200px, now at 2400 of 5000px.', ctx);
  for (let page = 1; page <= 4; page++) {
    const nextRow = page * 10 + 1;
    const prevRow = (page - 1) * 10 + 1;
    const res = `Clicked element [20]: next page\nObservation: text in view changed (+"Row ${nextRow}..." -"Row ${prevRow}..."); scroll unchanged; url unchanged\nThe view changed a lot: a fresh screenshot of it is attached.`;
    const note = pag.record('click', { element_id: 20 }, res, ctx);
    assert.equal(note.hint, null);
    assert.equal(pag.stepsSinceProgress, 0);
  }
  const postPagScroll = pag.record('scroll', { direction: 'down', pages: 2 }, 'Scrolled the page down 1200px, now at 1200 of 5000px.', ctx);
  assert.equal(postPagScroll.hint, null);
  assert.equal(pag.stepsSinceProgress, 0);

  // 2. Load more (+"Item 11..." + "The view changed a lot:")
  const loadMore = new ProgressTracker();
  for (let batch = 1; batch <= 4; batch++) {
    const itemNum = batch * 10 + 1;
    const res = `Clicked element [21]: load more\nObservation: text in view changed (+"Item ${itemNum}..."); scroll unchanged; url unchanged\nThe view changed a lot: a fresh screenshot of it is attached.`;
    const note = loadMore.record('click', { element_id: 21 }, res, ctx);
    assert.equal(note.hint, null);
    assert.equal(loadMore.stepsSinceProgress, 0);
  }

  // 3. 3-slide carousel (S1->S2->S3->S1 + "The view changed a lot:")
  const carousel = new ProgressTracker();
  const transitions = [
    ['S1', 'S2'],
    ['S2', 'S3'],
    ['S3', 'S1'],
    ['S1', 'S2'],
  ];
  for (const [fromSlide, toSlide] of transitions) {
    const res = `Clicked element [22]: next slide\nObservation: text in view changed (+"${toSlide}" -"${fromSlide}"); scroll unchanged; url unchanged\nThe view changed a lot: a fresh screenshot of it is attached.`;
    const note = carousel.record('click', { element_id: 22 }, res, ctx);
    assert.equal(note.hint, null);
    assert.equal(carousel.stepsSinceProgress, 0);
  }
});
