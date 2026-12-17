import { baseUrlOf, endpointHostOf, endpointOriginOf, isLoopbackHost } from '../llm/settings.ts';
import { toolBaseUrlOf } from '../llm/index.ts';
import type { LlmSettings } from '../llm/types.ts';
import { raceTimeout } from '../timing.ts';

export type SchedulerTarget = {
  key: string;
  limit: number;
};

export type AcquireSlotOptions = {
  key: string;
  limit: number;
  signal?: AbortSignal;
  waitTimeoutMs?: number;
  onQueued?: (aheadCount: number) => void;
};

export type ModelScheduler = {
  runWithSlot<T>(options: AcquireSlotOptions, work: () => Promise<T>): Promise<T>;
  activeCount(key: string): number;
  queuedCount(key: string): number;
};

type Waiter = {
  grant: () => void;
  fail: (error: Error) => void;
};

type SchedulerState = {
  active: number;
  queue: Array<Waiter>;
};

export function schedulerTargetOf(providerId: string, settings: LlmSettings): SchedulerTarget {
  const url = providerId === 'ollama' ? baseUrlOf(settings) : toolBaseUrlOf(settings, providerId);
  const key = endpointOriginOf(url) || providerId;
  const serialized = Boolean(settings.customProviders?.[providerId]) || providerId === 'ollama' || isLoopbackHost(endpointHostOf(url));
  return { key, limit: serialized ? 1 : Number.POSITIVE_INFINITY };
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

async function awaitTimeout(queued: Promise<void>, waitTimeoutMs: number, timeoutError: Error, cancel: () => void): Promise<void> {
  try {
    await raceTimeout<void>(
      waitTimeoutMs,
      undefined,
      (finish, fail) => {
        queued.then(finish, fail);
      },
      () => timeoutError
    );
  } catch (error) {
    if (error === timeoutError) cancel();
    throw error;
  }
}

function acquire(state: SchedulerState, options: AcquireSlotOptions): Promise<void> {
  const timeoutError = new Error('Timed out waiting for a model slot.');
  let cancel: (() => void) | null = null;
  const queued = new Promise<void>((resolve, reject) => {
    let waiterState: 'waiting' | 'granted' | 'settled' = 'waiting';
    const finish = (error?: Error) => {
      if (waiterState === 'settled') return;
      options.signal?.removeEventListener('abort', onAbort);
      const index = state.queue.indexOf(waiter);
      if (index !== -1) state.queue.splice(index, 1);
      if (error) {
        waiterState = 'settled';
        reject(error);
      } else {
        waiterState = 'granted';
        resolve();
      }
    };
    const onAbort = () => finish(abortError(options.signal));
    const waiter: Waiter = {
      grant: () => finish(),
      fail: (error: Error) => finish(error)
    };
    cancel = () => {
      if (waiterState === 'granted') {
        waiterState = 'settled';
        release(state);
        return;
      }
      finish(timeoutError);
    };
    if (options.signal?.aborted) {
      finish(abortError(options.signal));
      return;
    }
    state.queue.push(waiter);
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
  if (options.waitTimeoutMs === undefined) return queued;
  return awaitTimeout(queued, options.waitTimeoutMs, timeoutError, () => cancel?.());
}

function release(state: SchedulerState): void {
  state.active -= 1;
  const next = state.queue.shift();
  if (!next) return;
  state.active += 1;
  next.grant();
}

export function createModelScheduler(): ModelScheduler {
  const states = new Map<string, SchedulerState>();
  const stateOf = (key: string): SchedulerState => {
    const existing = states.get(key);
    if (existing) return existing;
    const created: SchedulerState = { active: 0, queue: [] };
    states.set(key, created);
    return created;
  };
  return {
    async runWithSlot<T>(options: AcquireSlotOptions, work: () => Promise<T>): Promise<T> {
      if (!Number.isFinite(options.limit) || options.limit <= 0) return await work();
      const state = stateOf(options.key);
      if (state.active < options.limit && state.queue.length === 0) {
        state.active += 1;
        try {
          return await work();
        } finally {
          release(state);
        }
      }
      options.onQueued?.(state.queue.length + 1);
      await acquire(state, options);
      try {
        return await work();
      } finally {
        release(state);
      }
    },
    activeCount(key: string): number {
      return states.get(key)?.active ?? 0;
    },
    queuedCount(key: string): number {
      return states.get(key)?.queue.length ?? 0;
    }
  };
}

export const modelScheduler = createModelScheduler();
