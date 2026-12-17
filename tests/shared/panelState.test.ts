import test from 'node:test';
import assert from 'node:assert/strict';

import { capPanelEntries, formatPhaseBannerText, matchesSessionLog } from '../../src/shared/panelState.ts';

test('a pending approval outranks the pause reason, the phase and the step fallback', () => {
  assert.equal(
    formatPhaseBannerText({
      pendingApproval: true,
      pauseReasonText: 'Paused by you. Press Resume to continue.',
      currentPhase: 'Retrying in 5s...',
      stepCount: 7
    }),
    'Waiting for your approval'
  );
  assert.equal(formatPhaseBannerText({ pendingApproval: true }), 'Waiting for your approval');
});

test('a non-empty pause reason outranks the phase and the step fallback', () => {
  assert.equal(
    formatPhaseBannerText({
      pauseReasonText: 'Paused. Press Resume to continue.',
      currentPhase: 'Inspecting the page...',
      stepCount: 3
    }),
    'Paused. Press Resume to continue.'
  );
});

test('an empty pause reason falls through to the current phase', () => {
  assert.equal(formatPhaseBannerText({ pauseReasonText: '', currentPhase: 'Inspecting the page...' }), 'Inspecting the page...');
});

test('the current phase covers retry and queue phases', () => {
  assert.equal(formatPhaseBannerText({ currentPhase: 'Retrying in 5s...' }), 'Retrying in 5s...');
  assert.equal(formatPhaseBannerText({ currentPhase: 'Queued behind another run...' }), 'Queued behind another run...');
  assert.equal(formatPhaseBannerText({ currentPhase: 'Waiting for the model...' }), 'Waiting for the model...');
});

test('an empty current phase falls back to the step sentence', () => {
  assert.equal(formatPhaseBannerText({ currentPhase: '', stepCount: 4 }), 'Processing step 4...');
  assert.equal(formatPhaseBannerText({ stepCount: 12 }), 'Processing step 12...');
});

test('the step fallback renders 0 for zero and for an absent step count', () => {
  assert.equal(formatPhaseBannerText({ stepCount: 0 }), 'Processing step 0...');
  assert.equal(formatPhaseBannerText({}), 'Processing step 0...');
  assert.equal(formatPhaseBannerText({ pendingApproval: false, pauseReasonText: '', currentPhase: '' }), 'Processing step 0...');
});

test('entries under the cap come back as an equal copy', () => {
  const entries = ['a', 'b'];
  const capped = capPanelEntries(entries, 5);
  assert.deepEqual(capped, ['a', 'b']);
  assert.notEqual(capped, entries);
});

test('entries exactly at the cap come back whole', () => {
  const entries = ['a', 'b', 'c'];
  const capped = capPanelEntries(entries, 3);
  assert.deepEqual(capped, ['a', 'b', 'c']);
  assert.notEqual(capped, entries);
});

test('entries over the cap keep the newest tail', () => {
  assert.deepEqual(capPanelEntries([1, 2, 3, 4, 5], 2), [4, 5]);
  assert.deepEqual(capPanelEntries(['a', 'b', 'c', 'd'], 3), ['b', 'c', 'd']);
});

test('a fractional cap keeps the floor of the newest entries', () => {
  assert.deepEqual(capPanelEntries([1, 2, 3, 4, 5], 2.9), [4, 5]);
});

test('a fractional cap below one keeps nothing', () => {
  assert.deepEqual(capPanelEntries([1, 2, 3], 0.5), []);
});

test('a non-positive or non-finite cap keeps nothing', () => {
  assert.deepEqual(capPanelEntries([1, 2, 3], 0), []);
  assert.deepEqual(capPanelEntries([1, 2, 3], -2), []);
  assert.deepEqual(capPanelEntries([1, 2, 3], Number.NaN), []);
  assert.deepEqual(capPanelEntries([1, 2, 3], Number.POSITIVE_INFINITY), []);
});

test('a missing or null session log entry never matches', () => {
  const seenIds = new Set(['log_1']);
  assert.equal(matchesSessionLog(null, seenIds), false);
  assert.equal(matchesSessionLog(undefined, seenIds), false);
});

test('an already seen session log id does not match again', () => {
  const seenIds = new Set(['log_1', '']);
  assert.equal(matchesSessionLog({ id: 'log_1', timestamp: '10:00' }, seenIds), false);
  assert.equal(matchesSessionLog({ id: '' }, seenIds), false);
});

test('a new session log id, or an entry without an id, matches', () => {
  const seenIds = new Set(['log_1']);
  assert.equal(matchesSessionLog({ id: 'log_2', timestamp: '10:01' }, seenIds), true);
  assert.equal(matchesSessionLog({ timestamp: '10:02' }, seenIds), true);
  assert.equal(matchesSessionLog({ id: 'log_1' }, new Set()), true);
});
