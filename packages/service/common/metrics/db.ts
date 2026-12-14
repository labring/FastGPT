import type { DbMetrics } from '@fastgpt/dal/db/types';
import { getMeter } from '@fastgpt-sdk/otel/metrics';

/**
 * 将 DAL Database Runtime 的操作耗时与成败上报绑定到应用 OpenTelemetry meter。
 *
 * - Runtime 本身不依赖 `@fastgpt-sdk/otel`，单测可直接替换或走无 provider 的 no-op meter；
 * - 严格仅使用低基数维度标签（`dialect` / `datasource` / `operation` / `outcome` / `pool_role`），
 *   严禁将高基数查询条件或绑定参数写入指标属性。
 */
export const createDbRuntimeMetrics = (): DbMetrics => {
  const meter = getMeter('fastgpt.db.runtime');
  const operationDuration = meter.createHistogram('fastgpt.db.operation.duration', {
    description: 'Database operation duration',
    unit: 'ms'
  });
  const operationsTotal = meter.createCounter('fastgpt.db.operations.total', {
    description: 'Total database operations'
  });

  return {
    operationCompleted: ({
      dialect,
      datasource,
      effectiveDatasource,
      operation,
      durationMs,
      success,
      readReplica
    }) => {
      const physicalDatasource = effectiveDatasource ?? datasource;
      const attributes = {
        dialect,
        datasource,
        operation,
        outcome: success ? 'success' : 'error',
        pool_role: readReplica ? 'read_replica' : physicalDatasource === 'log' ? 'log' : 'primary'
      };
      const safeDurationMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
      operationsTotal.add(1, attributes);
      operationDuration.record(safeDurationMs, attributes);
    }
  };
};
