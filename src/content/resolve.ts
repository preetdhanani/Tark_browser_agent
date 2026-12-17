
import type { ElementLocator } from './perception.ts';
import { isAttached } from './refMap.ts';

export interface ResolvedElement {
  element: Element | null;
  recoveredBy?: 'stable-id';
}

function isVisibleEnough(el: Element): boolean {
  if (typeof el.getBoundingClientRect !== 'function') return true;
  try {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  } catch {
    return true;
  }
}

export function resolveElementDetailed(
  elementId: number | string,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: (Window & typeof globalThis) | undefined = typeof window !== 'undefined' ? window : undefined
): ResolvedElement {
  const compressor = win && win.domCompressor ? win.domCompressor : null;
  const liveNode = compressor && typeof compressor.getElement === 'function' ? compressor.getElement(elementId) : null;

  if (liveNode && doc && isAttached(liveNode, doc)) {
    return { element: liveNode };
  }

  let locator: ElementLocator | null = null;
  if (compressor && Array.isArray(compressor.elements)) {
    const item = compressor.elements.find((e) => e.id === Number(elementId));
    if (item && item.locator) {
      locator = item.locator;
    }
  }

  if (!locator || !doc || locator.inShadow) {
    return { element: null };
  }

  const cssObj = (win && win.CSS) || (typeof CSS !== 'undefined' ? CSS : undefined);
  const escapeCss = (val: string) =>
    cssObj && typeof cssObj.escape === 'function' ? cssObj.escape(val) : val;

  const attached = (el: Element | null): el is Element =>
    !!el && typeof doc.contains === 'function' && doc.contains(el);

  if (locator.attrs) {
    if (locator.attrs.id && typeof doc.getElementById === 'function') {
      const el = doc.getElementById(locator.attrs.id);
      if (attached(el) && isVisibleEnough(el)) {
        return { element: el, recoveredBy: 'stable-id' };
      }
    }
    if (locator.attrs['data-testid'] && typeof doc.querySelectorAll === 'function') {
      let matches: Array<Element>;
      try {
        matches = Array.from(doc.querySelectorAll(`[data-testid="${escapeCss(locator.attrs['data-testid'])}"]`));
      } catch {
        matches = [];
      }
      if (matches.length === 1 && attached(matches[0]) && isVisibleEnough(matches[0])) {
        return { element: matches[0], recoveredBy: 'stable-id' };
      }
    }
    if (locator.attrs.name && typeof doc.querySelectorAll === 'function') {
      let matches: Array<Element>;
      try {
        matches = Array.from(doc.querySelectorAll(`[name="${escapeCss(locator.attrs.name)}"]`));
      } catch {
        matches = [];
      }
      if (matches.length === 1 && attached(matches[0]) && isVisibleEnough(matches[0])) {
        return { element: matches[0], recoveredBy: 'stable-id' };
      }
    }
  }

  return { element: null };
}

export function resolveElement(
  elementId: number | string,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: (Window & typeof globalThis) | undefined = typeof window !== 'undefined' ? window : undefined
): Element | null {
  return resolveElementDetailed(elementId, doc, win).element;
}
