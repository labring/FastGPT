/**
 * Agent Sandbox OTel Metrics（事件驱动 Counter / Histogram，无进程内周期扫表 Gauge）。
 *
 * 严格约束标签低基数，并为长耗时启动/恢复/归档声明覆盖至 600,000ms 的显式 Histogram 桶边界。
 */
import type { Counter, Histogram, Meter } from '@opentelemetry/api';
import type {
  OpenSandboxRuntime,
  SandboxErrorCategory,
  SandboxEventOperation
} from '@fastgpt/global/core/ai/sandbox/type';
import { getMeter } from '../../../../common/metrics';
import { getAgentSandboxOpenSandboxConfig } from '../config';
import type { SandboxAdmissionReason } from './diagnostic';

export const SANDBOX_METER_NAME = 'fastgpt.sandbox';

/** 覆盖 50ms 快路径到 47s/60s 冷启动、120s Pod 就绪超时及 600s 大归档流的显式分桶边界（单位 ms）。 */
export const SANDBOX_DURATION_BUCKET_BOUNDARIES = [
  50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 30000, 45000, 60000, 90000, 120000, 180000,
  300000, 600000
] as const;

export type SandboxMetricStage =
  | 'ensure_volume'
  | 'provider_ensure'
  | 'archive_upload'
  | 'archive_restore'
  | 'provider_delete'
  | 'volume_delete';

export type SandboxUpstreamStatusBucket = 'none' | '4xx' | '502' | '503' | '504' | '5xx';
export type SandboxRuntimeLabel = OpenSandboxRuntime | 'unknown';
export type SandboxOrphanResource = 'container' | 'volume';

type SandboxMetricInstruments = {
  meter: Meter;
  lifecycleOperations: Counter;
  lifecycleDuration: Histogram;
  stageDuration: Histogram;
  admissionRejections: Counter;
  orphanReconciled: Counter;
};

let cachedInstruments: SandboxMetricInstruments | undefined;

const getInstruments = (): SandboxMetricInstruments => {
  const meter = getMeter(SANDBOX_METER_NAME);
  if (cachedInstruments && cachedInstruments.meter === meter) {
    return cachedInstruments;
  }

  const boundaries = [...SANDBOX_DURATION_BUCKET_BOUNDARIES];
  cachedInstruments = {
    meter,
    lifecycleOperations: meter.createCounter('fastgpt.sandbox.lifecycle.operations', {
      description: 'Total Agent Sandbox lifecycle operations by outcome and error category',
      unit: '1'
    }),
    lifecycleDuration: meter.createHistogram('fastgpt.sandbox.lifecycle.duration', {
      description: 'End-to-end Agent Sandbox lifecycle operation duration',
      unit: 'ms',
      advice: { explicitBucketBoundaries: boundaries }
    }),
    stageDuration: meter.createHistogram('fastgpt.sandbox.stage.duration', {
      description: 'Agent Sandbox individual I/O stage duration',
      unit: 'ms',
      advice: { explicitBucketBoundaries: boundaries }
    }),
    admissionRejections: meter.createCounter('fastgpt.sandbox.admission.rejections', {
      description: 'Total Agent Sandbox admission rejections by reason',
      unit: '1'
    }),
    orphanReconciled: meter.createCounter('fastgpt.sandbox.orphan.reconciled', {
      description: 'Total Agent Sandbox orphan containers and volumes reconciled or failed',
      unit: '1'
    })
  };
  return cachedInstruments;
};

/** 安全读取当前 OpenSandbox 运行时标签（配置未就绪或单测部分 mock 时回退 `'unknown'`）。 */
export const getSandboxRuntimeLabel = (): SandboxRuntimeLabel => {
  try {
    const runtime = getAgentSandboxOpenSandboxConfig().runtime;
    return runtime === 'docker' || runtime === 'kubernetes' ? runtime : 'unknown';
  } catch {
    return 'unknown';
  }
};

/** 将上游 HTTP 状态码收敛为 6 桶低基数标签，防止 OTel 指标时间序列基数膨胀。 */
export const toUpstreamStatusBucket = (status?: number): SandboxUpstreamStatusBucket => {
  if (status === undefined || !Number.isInteger(status) || status < 400) {
    return 'none';
  }
  if (status < 500) {
    return '4xx';
  }
  if (status === 502) return '502';
  if (status === 503) return '503';
  if (status === 504) return '504';
  if (status < 600) return '5xx';
  return 'none';
};

/** 记录单次生命周期操作次数与端到端耗时；成功时固定 `error_category='none'` 与 `upstream_status='none'`。 */
export const recordSandboxLifecycleMetric = (params: {
  operation: SandboxEventOperation;
  outcome: 'ok' | 'error';
  durationMs: number;
  errorCategory?: SandboxErrorCategory;
  upstreamStatus?: number;
}): void => {
  const instruments = getInstruments();
  const runtime = getSandboxRuntimeLabel();
  const safeDurationMs =
    Number.isFinite(params.durationMs) && params.durationMs >= 0 ? params.durationMs : 0;

  instruments.lifecycleOperations.add(1, {
    operation: params.operation,
    outcome: params.outcome,
    error_category: params.outcome === 'ok' ? 'none' : (params.errorCategory ?? 'unknown'),
    upstream_status:
      params.outcome === 'ok' ? 'none' : toUpstreamStatusBucket(params.upstreamStatus),
    runtime
  });
  instruments.lifecycleDuration.record(safeDurationMs, {
    operation: params.operation,
    outcome: params.outcome,
    runtime
  });
};

/** 记录单个核心 I/O 阶段耗时（直接承接冷启动/恢复 P95/P99 监控，不做硬编码 slow_start warn）。 */
export const recordSandboxStageDuration = (params: {
  stage: SandboxMetricStage;
  outcome: 'ok' | 'error';
  durationMs: number;
}): void => {
  const instruments = getInstruments();
  const runtime = getSandboxRuntimeLabel();
  const safeDurationMs =
    Number.isFinite(params.durationMs) && params.durationMs >= 0 ? params.durationMs : 0;

  instruments.stageDuration.record(safeDurationMs, {
    stage: params.stage,
    outcome: params.outcome,
    runtime
  });
};

/** 100% 精确记录准入拦截次数（不受事件表 60s 进程内去重影响）。 */
export const recordSandboxAdmissionRejection = (params: {
  reason: SandboxAdmissionReason;
}): void => {
  const instruments = getInstruments();
  instruments.admissionRejections.add(1, {
    reason: params.reason,
    runtime: getSandboxRuntimeLabel()
  });
};

/** 记录双向孤儿 GC 命中回收或失败计数。 */
export const recordSandboxOrphanReconciled = (params: {
  resource: SandboxOrphanResource;
  outcome: 'ok' | 'error';
}): void => {
  const instruments = getInstruments();
  instruments.orphanReconciled.add(1, {
    resource: params.resource,
    outcome: params.outcome,
    runtime: getSandboxRuntimeLabel()
  });
};

/** 重置缓存的 OTel Meter 句柄（仅供单测切换 MeterProvider 时调用）。 */
export const resetSandboxMetricsForTest = (): void => {
  cachedInstruments = undefined;
};
