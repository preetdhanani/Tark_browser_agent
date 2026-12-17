import test from 'node:test';
import assert from 'node:assert/strict';
import { doClick } from '../../src/content/actions.ts';
import type { ActionExecutionContext } from '../../src/content/actions.ts';
import { clearActiveHighlights, highlightElement } from '../../src/content/cursor.ts';

class FakeMouseEvent {
  type: string;
  constructor(type: string) {
    this.type = type;
  }
}

function contextOver(el: any, calls: Array<string>): ActionExecutionContext {
  return {
    resolveElement: () => el,
    highlightElement: (target: Element | null) => { calls.push(`highlight:${target === el}`); },
    showClickEffect: () => { calls.push('effect'); },
    animateCursor: () => {},
    describeElement: () => 'target',
    setFieldValue: () => ({ success: true }),
    doClick: () => ({ success: true }),
    doType: () => ({ success: true })
  };
}

test('doClick uses structural focus and click checks on plain non-HTML nodes', () => {
  const calls: Array<string> = [];
  const el = {
    tagName: 'g',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    dispatchEvent: (ev: { type: string }) => { calls.push(ev.type); },
    focus: () => { calls.push('focus'); },
    click: () => { calls.push('click'); }
  };
  const res = doClick(1, contextOver(el, calls), { MouseEvent: FakeMouseEvent } as unknown as Window & typeof globalThis);
  assert.equal(res.success, true);
  assert.equal(calls.includes('highlight:true'), true);
  assert.equal(calls.includes('focus'), true);
  assert.equal(calls.filter((call) => call === 'click').length, 1);
});

test('doClick ignores non-function focus and click fields and falls back to a synthetic click', () => {
  const calls: Array<string> = [];
  const el = {
    tagName: 'g',
    focus: 'not-a-function',
    click: 'not-a-function',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    dispatchEvent: (ev: { type: string }) => { calls.push(ev.type); }
  };
  const res = doClick(1, contextOver(el, calls), { MouseEvent: FakeMouseEvent } as unknown as Window & typeof globalThis);
  assert.equal(res.success, true);
  assert.equal(calls.includes('focus'), false);
  assert.equal(calls.filter((call) => call === 'click').length, 1, 'the synthetic click fallback still fires');
});

test('highlightElement accepts plain styled nodes and skips nodes without a style object', () => {
  assert.doesNotThrow(() => highlightElement({ tagName: 'g' } as unknown as Element));
  assert.doesNotThrow(() => highlightElement({ tagName: 'g', style: null } as unknown as Element));
  const node = { style: { outline: '', outlineOffset: '', transition: '' } } as unknown as Element;
  highlightElement(node);
  assert.equal((node as any).style.outline, '3px solid #ff7a00');
  clearActiveHighlights();
  assert.equal((node as any).style.outline, '');
});
