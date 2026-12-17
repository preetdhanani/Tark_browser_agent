export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function raceTimeout<T>(
  ms: number,
  signal: AbortSignal | undefined,
  run: (finish: (value: T) => void, fail: (err: Error) => void) => void,
  onTimeout: () => Error
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      fail(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    const timer = setTimeout(() => fail(onTimeout()), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      run(finish, fail);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export interface IdleWatchdog {
  signal: AbortSignal;
  touch: () => void;
  stop: () => void;
}

export function createIdleWatchdog(
  idleMs: number,
  signal: AbortSignal | null | undefined,
  onTimeout: () => Error
): IdleWatchdog {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    signal?.removeEventListener('abort', stop);
  };
  const arm = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (stopped || controller.signal.aborted || signal?.aborted) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      controller.abort(onTimeout());
    }, idleMs);
  };
  const callSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  signal?.addEventListener('abort', stop, { once: true });
  arm();
  return {
    signal: callSignal,
    touch: () => arm(),
    stop
  };
}
