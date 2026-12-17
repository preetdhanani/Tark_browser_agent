export type RunTelemetrySummary = {
  stepCount: number;
  p50StepMs: number;
  p95StepMs: number;
  providerRetries: number;
  emptyRetries: number;
};

export interface RunTelemetry {
  recordStepLatency(ms: number): void;
  recordProviderRetry(): void;
  recordEmptyRetry(): void;
  summary(): RunTelemetrySummary;
  reset(): void;
}

export function percentileMs(samples: ReadonlyArray<number>, pct: number): number {
  if (samples.length === 0) return 0;
  const ordered = [...samples].sort((a, b) => a - b);
  const bounded = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
  const rank = (bounded / 100) * (ordered.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return ordered[lower];
  const weight = rank - lower;
  return ordered[lower] + (ordered[upper] - ordered[lower]) * weight;
}

export function createRunTelemetry(): RunTelemetry {
  const stepLatencies: Array<number> = [];
  let providerRetries = 0;
  let emptyRetries = 0;

  return {
    recordStepLatency(ms: number): void {
      if (!Number.isFinite(ms) || ms < 0) return;
      stepLatencies.push(ms);
    },

    recordProviderRetry(): void {
      providerRetries += 1;
    },

    recordEmptyRetry(): void {
      emptyRetries += 1;
    },

    summary(): RunTelemetrySummary {
      return {
        stepCount: stepLatencies.length,
        p50StepMs: percentileMs(stepLatencies, 50),
        p95StepMs: percentileMs(stepLatencies, 95),
        providerRetries,
        emptyRetries
      };
    },

    reset(): void {
      stepLatencies.length = 0;
      providerRetries = 0;
      emptyRetries = 0;
    }
  };
}
