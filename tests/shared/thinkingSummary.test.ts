import test from 'node:test';
import assert from 'node:assert/strict';

import {
  capReasoning,
  phasePreview,
  REASONING_HISTORY_MAX_CHARS,
  summarizeThinking,
  THINKING_PREVIEW_MAX_CHARS
} from '../../src/shared/thinkingSummary.ts';

test('capReasoning normalizes blank runs and truncates at word boundaries', () => {
  assert.equal(capReasoning('   '), '');
  assert.equal(capReasoning('line 1  \r\n\r\n\r\n\r\n  line 2\t\there'), 'line 1\n\nline 2 here');
  const words = Array.from({ length: 300 }, (_, i) => `word${i}`).join(' ');
  const capped = capReasoning(words);
  assert.ok(capped.length <= REASONING_HISTORY_MAX_CHARS);
  assert.ok(capped.endsWith('…'));
});

test('summarizeThinking handles empty, thought-only, and reasoning-only inputs', () => {
  assert.deepEqual(summarizeThinking('', ''), { preview: '', full: '', truncated: false });

  const shortThought = summarizeThinking('Click Submit to run tests');
  assert.equal(shortThought.preview, 'Click Submit to run tests');
  assert.equal(shortThought.full, 'Click Submit to run tests');
  assert.equal(shortThought.truncated, false);

  const shortReasoning = summarizeThinking('', 'Okay, let me click the Submit button now.');
  assert.equal(shortReasoning.preview, 'let me click the Submit button now.');
  assert.equal(shortReasoning.truncated, false);
});

test('summarizeThinking builds a medium-level preview and full expand text when reasoning is long', () => {
  const longReasoning = 'Okay, the test cases all passed with 0 ms runtime. Now I should click Submit to submit the solution and verify whether LeetCode accepts the full submission. After that I will go back to the problem list and pick the next unlocked item in order.';
  const res = summarizeThinking('Click Submit to verify acceptance', longReasoning);
  assert.ok(res.preview.length <= THINKING_PREVIEW_MAX_CHARS);
  assert.equal(res.truncated, true);
  assert.ok(res.full.includes('Click Submit to verify acceptance'));
  assert.ok(res.full.includes('next unlocked item in order'));
});

test('summarizeThinking deduplicates overlapping thought and reasoning', () => {
  const res = summarizeThinking(
    'Click the Submit button',
    'I will click the Submit button now to check the solution against all hidden test cases and confirm the final verdict on screen.'
  );
  assert.equal(res.full.split('Click the Submit button').length - 1, 0);
  assert.ok(res.preview.toLowerCase().includes('click the submit button'));
});

test('phasePreview returns a concise single line', () => {
  assert.equal(phasePreview(''), '');
  const line = phasePreview('Okay, \n\nchecking   the status of the   submission\nand reading results ' + 'x'.repeat(120));
  assert.equal(line.includes('\n'), false);
  assert.ok(line.length <= 96);
  assert.ok(line.endsWith('…'));
});

test('summarizeThinking does not split sentences on numbered list markers', () => {
  const res = summarizeThinking('', 'I now have all the information I need from the page. Let me compile the items: 1. First item details here. 2. Second item details here. 3. Third item.');
  assert.equal(res.preview.endsWith('1.'), false);
  assert.ok(res.preview.includes('First item details here.'));
});
