import test from 'node:test';
import assert from 'node:assert/strict';

import { createRunTelemetry, percentileMs } from '../../src/background/runner/runTelemetry.ts';

test('an empty run reports zero steps and zero retries', () => {
  const telemetry = createRunTelemetry();
  assert.deepEqual(telemetry.summary(), {
    stepCount: 0,
    p50StepMs: 0,
    p95StepMs: 0,
    providerRetries: 0,
    emptyRetries: 0
  });
});

test('a single step reports the same p50 and p95', () => {
  const telemetry = createRunTelemetry();
  telemetry.recordStepLatency(120);
  const summary = telemetry.summary();
  assert.equal(summary.stepCount, 1);
  assert.equal(summary.p50StepMs, 120);
  assert.equal(summary.p95StepMs, 120);
});

test('multi-step percentiles interpolate between ordered samples', () => {
  const telemetry = createRunTelemetry();
  for (const ms of [40, 10, 30, 20]) telemetry.recordStepLatency(ms);
  const summary = telemetry.summary();
  assert.equal(summary.stepCount, 4);
  assert.equal(summary.p50StepMs, 25);
  assert.equal(summary.p95StepMs, 38.5);
  assert.equal(percentileMs([5, 1, 3], 0), 1);
  assert.equal(percentileMs([5, 1, 3], 100), 5);
});

test('provider and empty retries are counted separately', () => {
  const telemetry = createRunTelemetry();
  telemetry.recordProviderRetry();
  telemetry.recordProviderRetry();
  telemetry.recordEmptyRetry();
  telemetry.recordEmptyRetry();
  telemetry.recordEmptyRetry();
  const summary = telemetry.summary();
  assert.equal(summary.providerRetries, 2);
  assert.equal(summary.emptyRetries, 3);
});

test('reset clears samples and retry counters', () => {
  const telemetry = createRunTelemetry();
  telemetry.recordStepLatency(10);
  telemetry.recordProviderRetry();
  telemetry.recordEmptyRetry();
  telemetry.reset();
  assert.deepEqual(telemetry.summary(), {
    stepCount: 0,
    p50StepMs: 0,
    p95StepMs: 0,
    providerRetries: 0,
    emptyRetries: 0
  });
});
