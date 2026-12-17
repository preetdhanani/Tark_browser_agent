/**
 * Helper for tests that need DOM/browser globals installed on `globalThis` during execution.
 *
 * Captures previous property descriptors (including accessors and undefined entries) and restores
 * them reliably after execution, ensuring no globals leak across serial test runs.
 */

export type PropertyDescriptorMap = Map<string, PropertyDescriptor>;

export function installGlobals<T extends object>(stubs: T): () => void {
  const saved: PropertyDescriptorMap = new Map();
  const unexisted: Set<string> = new Set();

  for (const [name, value] of Object.entries(stubs)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    if (desc) {
      saved.set(name, desc);
    } else {
      unexisted.add(name);
    }

    Object.defineProperty(globalThis, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: true
    });
  }

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;

    for (const name of unexisted) {
      Reflect.deleteProperty(globalThis, name);
    }
    for (const [name, desc] of saved) {
      Object.defineProperty(globalThis, name, desc);
    }
  };
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

export function withGlobals<T, S extends object>(
  stubs: S,
  fn: () => Promise<T>
): Promise<T>;
export function withGlobals<T, S extends object>(
  stubs: S,
  fn: () => T
): T;
export function withGlobals<T, S extends object>(
  stubs: S,
  fn: () => T | Promise<T>
): T | Promise<T> {
  const restore = installGlobals(stubs);
  try {
    const result = fn();
    if (isPromiseLike(result)) {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}
