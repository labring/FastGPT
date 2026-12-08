import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let histogramRecord: ReturnType<typeof vi.fn>;
let counterAdd: ReturnType<typeof vi.fn>;
let createHistogram: ReturnType<typeof vi.fn>;
let createCounter: ReturnType<typeof vi.fn>;
let getMeter: ReturnType<typeof vi.fn>;
let createDbRuntimeMetrics: typeof import('@fastgpt/service/common/metrics/db').createDbRuntimeMetrics;

describe('createDbRuntimeMetrics', () => {
  // common/db/dalRuntime 会在全局 setup 阶段提前加载 metrics/db，因此先重置模块注册表再注入 OTel mock。
  beforeEach(async () => {
    vi.resetModules();
    histogramRecord = vi.fn();
    counterAdd = vi.fn();
    createHistogram = vi.fn(() => ({ record: histogramRecord }));
    createCounter = vi.fn(() => ({ add: counterAdd }));
    getMeter = vi.fn(() => ({ createHistogram, createCounter }));

    vi.doMock('@fastgpt-sdk/otel/metrics', () => ({
      getMeter
    }));

    ({ createDbRuntimeMetrics } = await import('@fastgpt/service/common/metrics/db'));
  });

  afterEach(() => {
    vi.doUnmock('@fastgpt-sdk/otel/metrics');
    vi.resetModules();
  });

  it('records dual-engine operation count and duration with low-cardinality pool_role and outcome attributes', () => {
    const metrics = createDbRuntimeMetrics();

    expect(getMeter).toHaveBeenCalledWith('fastgpt.db.runtime');
    expect(createHistogram).toHaveBeenCalledWith(
      'fastgpt.db.operation.duration',
      expect.objectContaining({ unit: 'ms' })
    );
    expect(createCounter).toHaveBeenCalledWith('fastgpt.db.operations.total', expect.any(Object));

    metrics.operationCompleted?.({
      dialect: 'oceanbase',
      datasource: 'main',
      table: 'app_registrations',
      operation: 'select',
      durationMs: 14.5,
      success: true,
      readReplica: true
    });

    expect(counterAdd).toHaveBeenNthCalledWith(1, 1, {
      dialect: 'oceanbase',
      datasource: 'main',
      operation: 'select',
      outcome: 'success',
      pool_role: 'read_replica'
    });
    expect(histogramRecord).toHaveBeenNthCalledWith(1, 14.5, {
      dialect: 'oceanbase',
      datasource: 'main',
      operation: 'select',
      outcome: 'success',
      pool_role: 'read_replica'
    });

    metrics.operationCompleted?.({
      dialect: 'oceanbase',
      datasource: 'log',
      table: 'app_chat_logs',
      operation: 'insert',
      durationMs: 22,
      success: false
    });
    expect(counterAdd).toHaveBeenNthCalledWith(2, 1, {
      dialect: 'oceanbase',
      datasource: 'log',
      operation: 'insert',
      outcome: 'error',
      pool_role: 'log'
    });

    // 非法耗时值安全钳制为 0，且主写池归类为 primary
    metrics.operationCompleted?.({
      dialect: 'mongo',
      datasource: 'main',
      table: 'apps',
      operation: 'find',
      durationMs: -3,
      success: true
    });
    expect(histogramRecord).toHaveBeenNthCalledWith(3, 0, {
      dialect: 'mongo',
      datasource: 'main',
      operation: 'find',
      outcome: 'success',
      pool_role: 'primary'
    });
  });
});
