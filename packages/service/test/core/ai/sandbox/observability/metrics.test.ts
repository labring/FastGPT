import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const counters = new Map<string, { options: unknown; add: ReturnType<typeof vi.fn> }>();
  const histograms = new Map<string, { options: unknown; record: ReturnType<typeof vi.fn> }>();
  const meter = {
    createCounter: vi.fn((name: string, options?: unknown) => {
      const add = vi.fn();
      counters.set(name, { options, add });
      return { add };
    }),
    createHistogram: vi.fn((name: string, options?: unknown) => {
      const record = vi.fn();
      histograms.set(name, { options, record });
      return { record };
    })
  };
  return {
    counters,
    histograms,
    meter,
    getMeter: vi.fn(() => meter),
    runtime: 'kubernetes' as 'docker' | 'kubernetes'
  };
});

vi.mock('@fastgpt/service/common/metrics', () => ({
  getMeter: mocks.getMeter
}));

vi.mock('@fastgpt/service/core/ai/sandbox/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/config')>()),
  getAgentSandboxOpenSandboxConfig: () => ({ runtime: mocks.runtime })
}));

import {
  recordSandboxAdmissionRejection,
  recordSandboxLifecycleMetric,
  recordSandboxOrphanReconciled,
  recordSandboxStageDuration,
  resetSandboxMetricsForTest,
  SANDBOX_DURATION_BUCKET_BOUNDARIES,
  SANDBOX_METER_NAME,
  toUpstreamStatusBucket
} from '@fastgpt/service/core/ai/sandbox/observability/metrics';

describe('sandbox OTel metrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.counters.clear();
    mocks.histograms.clear();
    mocks.runtime = 'kubernetes';
    resetSandboxMetricsForTest();
  });

  afterEach(() => {
    resetSandboxMetricsForTest();
  });

  it('buckets upstream HTTP statuses into 6 low-cardinality buckets', () => {
    expect(toUpstreamStatusBucket(undefined)).toBe('none');
    expect(toUpstreamStatusBucket(200)).toBe('none');
    expect(toUpstreamStatusBucket(400)).toBe('4xx');
    expect(toUpstreamStatusBucket(404)).toBe('4xx');
    expect(toUpstreamStatusBucket(429)).toBe('4xx');
    expect(toUpstreamStatusBucket(500)).toBe('5xx');
    expect(toUpstreamStatusBucket(502)).toBe('502');
    expect(toUpstreamStatusBucket(503)).toBe('503');
    expect(toUpstreamStatusBucket(504)).toBe('504');
    expect(toUpstreamStatusBucket(507)).toBe('5xx');
    expect(toUpstreamStatusBucket(600)).toBe('none');
  });

  it('registers explicit duration bucket boundaries covering 50ms to 600,000ms and records lifecycle & stage metrics', () => {
    recordSandboxLifecycleMetric({
      operation: 'provision',
      outcome: 'ok',
      durationMs: 47_500,
      errorCategory: 'pod_ready_timeout',
      upstreamStatus: 504
    });

    expect(mocks.getMeter).toHaveBeenCalledWith(SANDBOX_METER_NAME);
    expect(mocks.counters.get('fastgpt.sandbox.lifecycle.operations')?.add).toHaveBeenCalledWith(
      1,
      {
        operation: 'provision',
        outcome: 'ok',
        error_category: 'none',
        upstream_status: 'none',
        runtime: 'kubernetes'
      }
    );

    const lifecycleHist = mocks.histograms.get('fastgpt.sandbox.lifecycle.duration');
    expect(lifecycleHist?.options).toMatchObject({
      unit: 'ms',
      advice: { explicitBucketBoundaries: [...SANDBOX_DURATION_BUCKET_BOUNDARIES] }
    });
    expect(lifecycleHist?.record).toHaveBeenCalledWith(47_500, {
      operation: 'provision',
      outcome: 'ok',
      runtime: 'kubernetes'
    });

    recordSandboxLifecycleMetric({
      operation: 'provision',
      outcome: 'error',
      durationMs: 120_050,
      errorCategory: 'pod_ready_timeout',
      upstreamStatus: 504
    });
    expect(
      mocks.counters.get('fastgpt.sandbox.lifecycle.operations')?.add
    ).toHaveBeenLastCalledWith(1, {
      operation: 'provision',
      outcome: 'error',
      error_category: 'pod_ready_timeout',
      upstream_status: '504',
      runtime: 'kubernetes'
    });

    recordSandboxStageDuration({
      stage: 'provider_ensure',
      outcome: 'ok',
      durationMs: 47_000
    });
    const stageHist = mocks.histograms.get('fastgpt.sandbox.stage.duration');
    expect(stageHist?.options).toMatchObject({
      unit: 'ms',
      advice: { explicitBucketBoundaries: [...SANDBOX_DURATION_BUCKET_BOUNDARIES] }
    });
    expect(stageHist?.record).toHaveBeenCalledWith(47_000, {
      stage: 'provider_ensure',
      outcome: 'ok',
      runtime: 'kubernetes'
    });
  });

  it('records admission rejections and orphan reconciliation counters with runtime labels', () => {
    mocks.runtime = 'docker';
    recordSandboxAdmissionRejection({ reason: 'system_quota' });
    recordSandboxAdmissionRejection({ reason: 'disk_quota' });
    recordSandboxOrphanReconciled({ resource: 'volume', outcome: 'ok' });
    recordSandboxOrphanReconciled({ resource: 'container', outcome: 'error' });

    const admissionCounter = mocks.counters.get('fastgpt.sandbox.admission.rejections')?.add;
    expect(admissionCounter).toHaveBeenNthCalledWith(1, 1, {
      reason: 'system_quota',
      runtime: 'docker'
    });
    expect(admissionCounter).toHaveBeenNthCalledWith(2, 1, {
      reason: 'disk_quota',
      runtime: 'docker'
    });

    const orphanCounter = mocks.counters.get('fastgpt.sandbox.orphan.reconciled')?.add;
    expect(orphanCounter).toHaveBeenNthCalledWith(1, 1, {
      resource: 'volume',
      outcome: 'ok',
      runtime: 'docker'
    });
    expect(orphanCounter).toHaveBeenNthCalledWith(2, 1, {
      resource: 'container',
      outcome: 'error',
      runtime: 'docker'
    });
  });
});
