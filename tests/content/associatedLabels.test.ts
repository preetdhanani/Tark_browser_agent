import test from 'node:test';
import assert from 'node:assert/strict';
import { associatedLabelText } from '../../src/content/perception.ts';

interface FakeElOptions {
  tag?: string;
  labels?: unknown;
  attrs?: Record<string, string>;
  ownerDocument?: { getElementById(id: string): { textContent?: string } | null };
}

function el(opts: FakeElOptions = {}): Element {
  const attrs = opts.attrs ?? {};
  return {
    tagName: (opts.tag ?? 'div').toUpperCase(),
    id: '',
    textContent: '',
    labels: opts.labels,
    ownerDocument: opts.ownerDocument,
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null)
  } as unknown as Element;
}

test('associatedLabelText ignores null, non-object and non-array-like labels', () => {
  for (const labels of [null, undefined, 'Email', 42, {}, { length: '1' }, { 0: { textContent: 'No length' } }]) {
    const withFallback = el({
      tag: 'input',
      labels,
      attrs: { 'aria-labelledby': 'label-id' },
      ownerDocument: { getElementById: (id) => (id === 'label-id' ? { textContent: 'Fallback label' } : null) }
    });
    assert.equal(associatedLabelText(withFallback), 'Fallback label', `labels ${JSON.stringify(labels)} falls through`);
    assert.equal(associatedLabelText(el({ tag: 'input', labels })), '', `labels ${JSON.stringify(labels)} resolves nothing`);
  }
});

test('associatedLabelText resolves label elements for non-input elements with a labels list', () => {
  for (const tag of ['select', 'textarea', 'input']) {
    const node = el({ tag, labels: { 0: { textContent: ' Country ' }, length: 1 } });
    assert.equal(associatedLabelText(node), 'Country', tag);
  }
  const multiple = el({ tag: 'select', labels: [{ textContent: ' First ' }, { textContent: ' Second ' }] });
  assert.equal(associatedLabelText(multiple), 'First Second', 'multiple labels join in order');
});
