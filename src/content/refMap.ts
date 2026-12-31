
export type ElementEntry = Element | WeakRef<Element>;
export type ElementMap = Map<number, ElementEntry>;

export interface ResolveElementResult {
  success: boolean;
  element?: Element;
  stale?: boolean;
  error?: string;
}

export function generateDocId(cryptoObj: Crypto | null = typeof crypto !== 'undefined' ? crypto : null): string {
  try {
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const buf = new Uint32Array(2);
      cryptoObj.getRandomValues(buf);
      return `${buf[0].toString(36)}-${buf[1].toString(36)}`;
    }
  } catch {
    return Math.random().toString(36).slice(2);
  }
  return Math.random().toString(36).slice(2);
}

export function isAttached(el: Element, doc?: Document | null): boolean {
  const connected = (el as Element & { isConnected?: boolean }).isConnected;
  if (typeof connected === 'boolean') return connected && (!doc || !el.ownerDocument || el.ownerDocument === doc);
  return !(doc && typeof doc.contains === 'function' && !doc.contains(el));
}

function isWeakRefElement(entry: ElementEntry): entry is WeakRef<Element> {
  return typeof WeakRef !== 'undefined' && entry instanceof WeakRef;
}

export function getElementFromMap(
  map: ElementMap,
  id: number | string,
  doc: Document | null = typeof document !== 'undefined' ? document : null
): Element | null {
  const entry = map.get(Number(id));
  if (!entry) return null;
  const el = isWeakRefElement(entry) ? entry.deref() : entry;
  if (!el) return null;

  if (!isAttached(el, doc)) return null;
  return el;
}

export function resolveElementWithStatus(
  map: ElementMap,
  id: number | string,
  currentDocId: string,
  expectedDocId?: string,
  doc: Document | null = typeof document !== 'undefined' ? document : null
): ResolveElementResult {
  if (expectedDocId && currentDocId && expectedDocId !== currentDocId) {
    return {
      success: false,
      stale: true,
      error: `Document navigated (expected ${expectedDocId}, got ${currentDocId}).`
    };
  }
  const numericId = Number(id);
  const entry = Number.isFinite(numericId) ? map.get(numericId) : undefined;
  if (!entry) {
    return {
      success: false,
      stale: true,
      error: `Element [${id}] is not in the current element list. Call get_page_elements or find to get valid element IDs.`
    };
  }
  const el = getElementFromMap(map, id, doc);
  if (!el) {
    return {
      success: false,
      stale: true,
      error: `Element [${id}] is no longer attached to the document.`
    };
  }
  return { success: true, element: el };
}
