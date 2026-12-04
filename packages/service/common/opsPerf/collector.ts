import { addDays } from 'date-fns';
import type z from 'zod';
import {
  isSafeOpsPerfPathKey,
  OPS_PERF_BUCKET_RETENTION_DAYS,
  OPS_PERF_DOMAIN_CONFIG,
  OPS_PERF_EVENT_RETENTION_DAYS,
  OpsPerfErrorCodeValues,
  type OpsPerfDomain,
  type OpsPerfErrorCode,
  type OpsPerfEventReason,
  type OpsPerfEventStatus
} from '@fastgpt/global/common/opsPerf/constants';
import {
  addHistogramValue,
  computeIntervalUnionMs
} from '@fastgpt/global/common/opsPerf/histogram';
import type {
  DatasetEmbeddingMetrics,
  DatasetQueryExtensionMetrics,
  DatasetRerankMetrics,
  DatasetSearchBucketStages,
  DatasetSearchMetrics,
  OpsPerfDomainPayloadMap,
  OpsPerfEventStageTiming
} from '@fastgpt/global/common/opsPerf/type';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpsPerfBucketRepoToken } from '@fastgpt/dal/db/repos/opsPerfBucket/repo';
import { MergeOpsPerfBucketItemWriteSchema } from '@fastgpt/dal/db/repos/opsPerfBucket/repo.type';
import { OpsPerfEventRepoToken } from '@fastgpt/dal/db/repos/opsPerfEvent/repo';
import { CreateOpsPerfEventWriteSchema } from '@fastgpt/dal/db/repos/opsPerfEvent/repo.type';
import { getLogger, LogCategories } from '../logger';
import { isProVersion } from '../system/constants';

const logger = getLogger(LogCategories.EVENT.OPS_PERF);
const opsPerfBucketRepo = injectRepo(OpsPerfBucketRepoToken);
const opsPerfEventRepo = injectRepo(OpsPerfEventRepoToken);

const FLUSH_INTERVAL_MS = 10_000;
const MAX_BUCKET_BUFFER_SIZE = 2_000;
const MAX_EVENT_BUFFER_SIZE = 500;
const NORMAL_EVENT_SAMPLE_RATE = 0.02;
const MAX_NORMAL_SAMPLE_EVENTS_PER_WINDOW = 200;
const ALLOWED_ERROR_CODES = new Set<string>(OpsPerfErrorCodeValues);

const DATASET_SEARCH_BUCKET_STAGE_KEYS: Readonly<Record<keyof DatasetSearchBucketStages, true>> = {
  queryExtension: true,
  imageCaption: true,
  filter: true,
  embeddingApi: true,
  vectorRoute: true,
  vectorLeaseWait: true,
  vectorRecall: true,
  vectorHydrate: true,
  fullTextRecall: true,
  fullTextHydrate: true,
  rerank: true,
  postProcess: true,
  vectorPipeline: true,
  fullTextPipeline: true,
  dbPipeline: true
};

const DATASET_SEARCH_METRIC_KEYS: Readonly<Record<keyof DatasetSearchMetrics, true>> = {
  rerankFallbackCount: true,
  pgHnswCount: true,
  pgExactCount: true,
  totalDatasetCount: true,
  totalResultCount: true,
  totalEmbeddingTokens: true,
  totalRerankTokens: true,
  droppedEventCount: true
};

const DATASET_EMBEDDING_METRIC_KEYS: Readonly<Record<keyof DatasetEmbeddingMetrics, true>> = {
  totalInputs: true,
  totalTokens: true
};

const DATASET_RERANK_METRIC_KEYS: Readonly<Record<keyof DatasetRerankMetrics, true>> = {
  fallbackCount: true,
  totalCandidates: true,
  totalInputTokens: true
};

const DATASET_QUERY_EXT_METRIC_KEYS: Readonly<Record<keyof DatasetQueryExtensionMetrics, true>> = {
  invalidJsonCount: true,
  totalInputTokens: true,
  totalOutputTokens: true,
  totalEmbeddingTokens: true,
  totalGeneratedQueries: true
};

const hasAllowedKey = <K extends string>(
  allowed: Readonly<Record<K, true>>,
  key: string
): key is K => Object.hasOwn(allowed, key);

export type BufferedBucketEntry = z.output<typeof MergeOpsPerfBucketItemWriteSchema>;
export type BufferedEventEntry = z.output<typeof CreateOpsPerfEventWriteSchema>;

type OpsPerfBufferState = {
  buckets: Map<string, BufferedBucketEntry>;
  events: BufferedEventEntry[];
  normalSamplesInWindow: number;
  droppedBuckets: number;
  droppedEvents: number;
  shutdownRegistered: boolean;
  timerStarted: boolean;
  flushing: boolean;
  /** 刷盘期间收到高水位或并发刷盘唤醒时置 true，由唯一刷盘循环在当前批次结束后继续消费下一批。 */
  flushRequested: boolean;
  /** 仅用于测试控制是否在达到单点高水位时自动触发异步提前刷盘（默认非测试环境开启）。 */
  autoFlushOnHighWatermark?: boolean;
};

// Next.js instrumentation 与 API route 可能打包在独立模块副本中，通过 globalThis Symbol 共享同一缓冲。
const BUFFER_SYMBOL = Symbol.for('fastgpt.opsPerf.buffer');

const isOpsPerfBufferState = (value: unknown): value is OpsPerfBufferState =>
  typeof value === 'object' &&
  value !== null &&
  'buckets' in value &&
  value.buckets instanceof Map &&
  'events' in value &&
  Array.isArray(value.events);

const getBufferState = (): OpsPerfBufferState => {
  const existing: unknown = Reflect.get(globalThis, BUFFER_SYMBOL);
  if (isOpsPerfBufferState(existing)) {
    return existing;
  }
  const state: OpsPerfBufferState = {
    buckets: new Map(),
    events: [],
    normalSamplesInWindow: 0,
    droppedBuckets: 0,
    droppedEvents: 0,
    shutdownRegistered: false,
    timerStarted: false,
    flushing: false,
    flushRequested: false
  };
  Reflect.set(globalThis, BUFFER_SYMBOL, state);
  return state;
};

const isTestRuntime = () => process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';

const shouldAutoFlushOnHighWatermark = (state: OpsPerfBufferState) =>
  state.autoFlushOnHighWatermark ?? !isTestRuntime();

/** 标记高水位待刷盘；若当前已有写者在刷盘则仅记录待续刷标志，否则立刻启动唯一写者异步消费。 */
const requestHighWatermarkFlush = (state: OpsPerfBufferState) => {
  if (!shouldAutoFlushOnHighWatermark(state)) return;
  state.flushRequested = true;
  if (state.flushing) return;
  void flushOpsPerfBuffer().catch((error) => {
    logger.error('Ops perf high-watermark flush failed', { error });
  });
};

/**
 * 惰性幂等启动当前进程的定时刷盘器（10 秒间隔 + 退出前兜底刷盘）。
 *
 * 这样不仅 app 进程启动时可显式注册，pro 等其他引入 @fastgpt/service 并执行检索的进程，
 * 首次产生埋点时也会自动拉起唯一刷盘定时器，避免跨进程漏注册导致内存缓冲只进不出。
 */
const ensureOpsPerfFlushTimer = () => {
  const state = getBufferState();
  if (!state.shutdownRegistered) {
    state.shutdownRegistered = true;
    const onShutdown = () => {
      void flushOpsPerfBuffer().catch(() => {});
    };
    process.once('SIGTERM', onShutdown);
    process.once('SIGINT', onShutdown);
  }

  if (state.timerStarted) return;
  state.timerStarted = true;

  const timer = setInterval(() => {
    void flushOpsPerfBuffer().catch((error) => {
      logger.error('Ops perf scheduled flush failed', { error });
    });
  }, FLUSH_INTERVAL_MS);
  // unref 确保短生命周期 CLI / 脚本进程不会被后台定时器阻塞退出
  timer.unref?.();
};

/** 对齐到 UTC 整点小时起点，保证多实例跨时区写入同一小时桶。 */
export const alignToUtcHour = (date: Date): Date => {
  const aligned = new Date(date.getTime());
  aligned.setUTCMinutes(0, 0, 0);
  return aligned;
};

/** 按 key 字典序生成确定性维度键，避免对象属性顺序差异产生重复桶。 */
export const buildOpsPerfDimKey = (dims: object): string => {
  const keys = Object.keys(dims).sort();
  return keys
    .map((key) => {
      const value = Reflect.get(dims, key);
      const normalized =
        value === undefined || value === null ? 'unknown' : String(value).slice(0, 128);
      return `${key}=${normalized}`;
    })
    .join('|');
};

const normalizeDurationMs = (ms: number): number => {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 100) / 100;
};

const createBufferedBucketEntry = (params: {
  domain: OpsPerfDomain;
  bucketTime: Date;
  dimKey: string;
  dims: object;
  totalMs: number;
}): BufferedBucketEntry | undefined => {
  const parsed = MergeOpsPerfBucketItemWriteSchema.safeParse({
    schemaVersion: 1,
    domain: params.domain,
    granularity: '1h',
    bucketTime: params.bucketTime,
    expireAt: addDays(params.bucketTime, OPS_PERF_BUCKET_RETENTION_DAYS),
    dimKey: params.dimKey,
    dims: { ...params.dims },
    total: {
      count: 0,
      errorCount: 0,
      sumMs: 0,
      maxMs: params.totalMs,
      hist: {}
    },
    stages: {},
    metrics: {}
  });
  if (!parsed.success) {
    logger.warn('Skipped invalid ops perf bucket dims', {
      domain: params.domain,
      issues: parsed.error.issues
    });
    return undefined;
  }
  return parsed.data;
};

const accumulateAllowedMetrics = <K extends string>(
  target: Partial<Record<K, number>>,
  allowedKeys: Readonly<Record<K, true>>,
  rawMetrics: Partial<Record<string, number>>
) => {
  for (const [metricKey, delta] of Object.entries(rawMetrics)) {
    if (
      !hasAllowedKey(allowedKeys, metricKey) ||
      typeof delta !== 'number' ||
      !Number.isFinite(delta) ||
      delta <= 0
    ) {
      continue;
    }
    target[metricKey] = (target[metricKey] ?? 0) + delta;
  }
};

export type RecordOpsPerfInput<D extends OpsPerfDomain> = {
  domain: D;
  createTime?: Date;
  totalMs: number;
  status: OpsPerfEventStatus;
  errorCode?: OpsPerfErrorCode;
  teamId?: string;
  resourceIds?: string[];
  dims: OpsPerfDomainPayloadMap[D]['dims'];
  stages?: Partial<Record<string, OpsPerfEventStageTiming>>;
  /** 采集层保留的各阶段真实子区间列表，用于在计算复合链路并集前避免被外包区间压平。 */
  stageSpans?: Partial<Record<string, ReadonlyArray<{ start: number; end: number }>>>;
  metrics?: Partial<Record<string, number>>;
  detail?: OpsPerfDomainPayloadMap[D]['detail'];
  /** 是否允许进入单点采样队列；伴生域（rerank/queryExtension）默认 false，只写聚合桶。 */
  recordEvent?: boolean;
  /** 跳过 isProVersion 检查，仅用于单测或显式测试。 */
  force?: boolean;
  /** 仅用于单测控制采样随机数。 */
  randomValue?: number;
};

/**
 * 将单次执行的性能快照合入内存小时聚合桶，并按规则决定是否留存单点排查样本。
 *
 * - 纯内存操作，不执行任何网络或数据库 I/O，绝不阻断调用方主链路
 * - 商业版守卫：未激活商业版时直接跳过（除非显式 force）
 * - 内存有界：聚合桶上限 2000 个，单点上限 500 条，超限平滑丢弃并计告警
 */
export const enqueueOpsPerfRecord = <D extends OpsPerfDomain>(
  input: RecordOpsPerfInput<D>
): void => {
  if (!input.force && !isProVersion()) return;

  try {
    const state = getBufferState();
    // 非单测环境下首次写入自动确保当前进程（含 app / pro / worker）刷盘定时器已就绪
    if (!isTestRuntime()) {
      ensureOpsPerfFlushTimer();
    }
    const createTime = input.createTime ?? new Date();
    const bucketTime = alignToUtcHour(createTime);
    const totalMs = normalizeDurationMs(input.totalMs);
    const isError = input.status === 'error';
    const isDegraded = input.status === 'degraded';

    const dimKey = buildOpsPerfDimKey(input.dims);
    const mapKey = `${input.domain}|1h|${bucketTime.getTime()}|${dimKey}`;

    // 1. 合入小时聚合桶
    const bucket = (() => {
      const existing = state.buckets.get(mapKey);
      if (existing) return existing;
      if (state.buckets.size >= MAX_BUCKET_BUFFER_SIZE) {
        state.droppedBuckets += 1;
        return undefined;
      }
      const created = createBufferedBucketEntry({
        domain: input.domain,
        bucketTime,
        dimKey,
        dims: input.dims,
        totalMs
      });
      if (!created) return undefined;
      state.buckets.set(mapKey, created);
      return created;
    })();

    if (bucket) {
      bucket.total.count += 1;
      if (isError) bucket.total.errorCount += 1;
      bucket.total.sumMs += totalMs;
      if (totalMs > bucket.total.maxMs) bucket.total.maxMs = totalMs;
      addHistogramValue({ hist: bucket.total.hist, durationMs: totalMs });

      if (bucket.domain === 'dataset.search' && input.stages) {
        const searchBucketStages = bucket.stages;
        const accumulateBucketStage = ({
          stageKey,
          stageMs,
          stageErrors
        }: {
          stageKey: string;
          stageMs: number;
          stageErrors: number;
        }) => {
          if (!hasAllowedKey(DATASET_SEARCH_BUCKET_STAGE_KEYS, stageKey)) return;
          const stageAccum =
            searchBucketStages[stageKey] ??
            (searchBucketStages[stageKey] = {
              count: 0,
              errorCount: 0,
              sumMs: 0,
              maxMs: stageMs,
              hist: {}
            });

          stageAccum.count += 1;
          stageAccum.errorCount += stageErrors;
          stageAccum.sumMs += stageMs;
          if (stageMs > stageAccum.maxMs) stageAccum.maxMs = stageMs;
          addHistogramValue({ hist: stageAccum.hist, durationMs: stageMs });
        };

        for (const [stageKey, timing] of Object.entries(input.stages)) {
          if (!timing || !isSafeOpsPerfPathKey(stageKey)) continue;
          accumulateBucketStage({
            stageKey,
            stageMs: normalizeDurationMs(timing.ms),
            stageErrors: timing.errorCount ?? 0
          });
        }

        const compositeStages = OPS_PERF_DOMAIN_CONFIG[input.domain]?.compositeStages;
        if (compositeStages && compositeStages.length > 0) {
          for (const { key: targetKey, members } of compositeStages) {
            const intervals: Array<{ start: number; end: number }> = [];
            let hasAny = false;
            let combinedErrors = 0;
            for (const key of members) {
              const timing = input.stages[key];
              const rawSpans = input.stageSpans?.[key];
              if (!timing && (!rawSpans || rawSpans.length === 0)) continue;
              hasAny = true;
              if (rawSpans && rawSpans.length > 0) {
                for (const span of rawSpans) {
                  const start = normalizeDurationMs(span.start);
                  const end = Math.max(start, normalizeDurationMs(span.end));
                  intervals.push({ start, end });
                }
              } else if (timing) {
                const start = normalizeDurationMs(timing.offsetMs);
                const end = start + normalizeDurationMs(timing.ms);
                intervals.push({ start, end });
              }
              combinedErrors += timing?.errorCount ?? 0;
            }
            if (hasAny) {
              // 按成员阶段真实子区间并集结算，既排除重试空档，也去重并行阶段重叠时间。
              accumulateBucketStage({
                stageKey: targetKey,
                stageMs: computeIntervalUnionMs(intervals),
                stageErrors: combinedErrors
              });
            }
          }
        }
      }

      if (input.metrics) {
        switch (bucket.domain) {
          case 'dataset.search':
            accumulateAllowedMetrics(bucket.metrics, DATASET_SEARCH_METRIC_KEYS, input.metrics);
            break;
          case 'dataset.embedding':
            accumulateAllowedMetrics(bucket.metrics, DATASET_EMBEDDING_METRIC_KEYS, input.metrics);
            break;
          case 'dataset.rerank':
            accumulateAllowedMetrics(bucket.metrics, DATASET_RERANK_METRIC_KEYS, input.metrics);
            break;
          case 'dataset.queryExtension':
            accumulateAllowedMetrics(bucket.metrics, DATASET_QUERY_EXT_METRIC_KEYS, input.metrics);
            break;
        }
      }
    }

    // 2. 按有界优先级留痕策略决定是否入队单点样本：
    // 异常/降级优先于正常 2% 采样保留；单刷盘窗口达到 MAX_EVENT_BUFFER_SIZE 且无可淘汰正常样本时，
    // 保护性丢弃溢出单点（绝不反压阻塞检索主链路），同时在对应小时桶累加 droppedEventCount 供看板显式提示缺口。
    if (input.recordEvent === false) return;

    const reason = ((): OpsPerfEventReason | undefined => {
      if (isError) return 'error';
      if (isDegraded) return 'degraded';
      const rand = input.randomValue ?? Math.random();
      if (
        rand < NORMAL_EVENT_SAMPLE_RATE &&
        state.normalSamplesInWindow < MAX_NORMAL_SAMPLE_EVENTS_PER_WINDOW
      ) {
        state.normalSamplesInWindow += 1;
        return 'sample';
      }
      return undefined;
    })();

    if (!reason) return;

    if (state.events.length >= MAX_EVENT_BUFFER_SIZE) {
      // 优先丢弃已有普通采样点，保底异常/降级样本不因正常采样爆仓而丢失
      if (reason === 'sample') {
        state.droppedEvents += 1;
        requestHighWatermarkFlush(state);
        return;
      }
      const sampleIdx = state.events.findIndex((item) => item.reason === 'sample');
      if (sampleIdx !== -1) {
        state.events.splice(sampleIdx, 1);
      } else {
        state.droppedEvents += 1;
        if (bucket && bucket.domain === 'dataset.search') {
          bucket.metrics.droppedEventCount = (bucket.metrics.droppedEventCount ?? 0) + 1;
        }
        requestHighWatermarkFlush(state);
        return;
      }
    }

    const resourceIds = (input.resourceIds ?? []).filter(Boolean);
    const validTeamId =
      input.teamId && isValidEntityId(input.teamId) ? normalizeEntityId(input.teamId) : undefined;

    const cleanStages: Record<string, OpsPerfEventStageTiming> = {};
    if (input.stages) {
      for (const [stageKey, timing] of Object.entries(input.stages)) {
        if (!timing || !isSafeOpsPerfPathKey(stageKey)) continue;
        cleanStages[stageKey] = {
          offsetMs: normalizeDurationMs(timing.offsetMs),
          ms: normalizeDurationMs(timing.ms),
          ...(timing.endOffsetMs !== undefined
            ? { endOffsetMs: normalizeDurationMs(timing.endOffsetMs) }
            : {}),
          ...(timing.callCount !== undefined && timing.callCount > 0
            ? { callCount: timing.callCount }
            : {}),
          ...(timing.errorCount !== undefined && timing.errorCount > 0
            ? { errorCount: timing.errorCount }
            : {})
        };
      }
    }

    const cleanDetail: Record<string, unknown> = {};
    if (input.detail) {
      for (const [k, v] of Object.entries(input.detail)) {
        if (v !== undefined && v !== null) {
          cleanDetail[k] = v;
        }
      }
    }

    const safeErrorCode =
      input.errorCode && ALLOWED_ERROR_CODES.has(input.errorCode) ? input.errorCode : undefined;

    const parsedEvent = CreateOpsPerfEventWriteSchema.safeParse({
      schemaVersion: 1,
      domain: input.domain,
      createTime,
      expireAt: addDays(createTime, OPS_PERF_EVENT_RETENTION_DAYS),
      reason,
      status: input.status,
      ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
      ...(validTeamId ? { teamId: validTeamId } : {}),
      resourceIds,
      totalMs,
      dims: { ...input.dims },
      stages: cleanStages,
      detail: cleanDetail
    });
    if (!parsedEvent.success) {
      logger.warn('Skipped invalid ops perf event payload', {
        domain: input.domain,
        issues: parsedEvent.error.issues
      });
      return;
    }

    state.events.push(parsedEvent.data);

    // 达到单点缓冲高水位时，于所有同步写缓冲完成后请求异步提前刷盘（若正在刷盘则保留待续刷标志）
    if (state.events.length >= MAX_EVENT_BUFFER_SIZE) {
      requestHighWatermarkFlush(state);
    }
  } catch (error) {
    logger.warn('Failed to enqueue ops perf record', { error });
  }
};

/**
 * 将内存缓冲的小时聚合桶和单点样本批量刷入日志库仓储。
 *
 * - 单写者串行循环：先原子换出队列确保刷盘期间新指标不丢不重；若刷盘期间再次收到高水位或并发刷盘请求，
 *   保留 `flushRequested` 标志并在当前批次写完后立即继续消费下一批，避免持续高峰丢唤醒
 */
export const flushOpsPerfBuffer = async (): Promise<{
  bucketsFlushed: number;
  eventsFlushed: number;
}> => {
  const state = getBufferState();
  if (state.flushing) {
    if (state.buckets.size > 0 || state.events.length > 0) {
      state.flushRequested = true;
    }
    return { bucketsFlushed: 0, eventsFlushed: 0 };
  }
  if (state.buckets.size === 0 && state.events.length === 0) {
    state.normalSamplesInWindow = 0;
    state.flushRequested = false;
    return { bucketsFlushed: 0, eventsFlushed: 0 };
  }

  state.flushing = true;
  let totalBucketsFlushed = 0;
  let totalEventsFlushed = 0;

  try {
    while (true) {
      state.flushRequested = false;
      if (state.buckets.size === 0 && state.events.length === 0) {
        state.normalSamplesInWindow = 0;
        break;
      }

      const bucketEntries = Array.from(state.buckets.values());
      const eventEntries = state.events;
      const droppedBuckets = state.droppedBuckets;
      const droppedEvents = state.droppedEvents;

      state.buckets = new Map();
      state.events = [];
      state.normalSamplesInWindow = 0;
      state.droppedBuckets = 0;
      state.droppedEvents = 0;

      if (droppedBuckets > 0 || droppedEvents > 0) {
        logger.warn('Ops perf buffer reached capacity and dropped items', {
          droppedBuckets,
          droppedEvents
        });
      }

      const bucketsFlushed = await (async () => {
        if (bucketEntries.length === 0) return 0;
        try {
          await opsPerfBucketRepo.mergeBucketIncrements({ items: bucketEntries });
          return bucketEntries.length;
        } catch (error) {
          logger.error('Ops perf bucket merge failed', { error });
          return 0;
        }
      })();

      const eventsFlushed = await (async () => {
        if (eventEntries.length === 0) return 0;
        try {
          await opsPerfEventRepo.insertManyUnordered({ items: eventEntries });
          return eventEntries.length;
        } catch (error) {
          logger.error('Ops perf event insert failed', { error });
          return 0;
        }
      })();

      if (bucketsFlushed > 0 || eventsFlushed > 0) {
        logger.debug('Ops perf buffer flushed', { bucketsFlushed, eventsFlushed });
      }

      totalBucketsFlushed += bucketsFlushed;
      totalEventsFlushed += eventsFlushed;

      if (!state.flushRequested) {
        break;
      }
    }

    return { bucketsFlushed: totalBucketsFlushed, eventsFlushed: totalEventsFlushed };
  } finally {
    state.flushing = false;
  }
};

/** 仅用于测试重置内存缓冲与定时器状态。 */
export const resetOpsPerfBufferForTest = (options?: { autoFlushOnHighWatermark?: boolean }) => {
  const state = getBufferState();
  state.buckets = new Map();
  state.events = [];
  state.normalSamplesInWindow = 0;
  state.droppedBuckets = 0;
  state.droppedEvents = 0;
  state.flushing = false;
  state.flushRequested = false;
  state.timerStarted = false;
  state.autoFlushOnHighWatermark = options?.autoFlushOnHighWatermark;
};

/** 仅用于测试读取当前内存缓冲快照。 */
export const getOpsPerfBufferSnapshotForTest = () => {
  const state = getBufferState();
  return {
    buckets: Array.from(state.buckets.values()),
    events: [...state.events],
    timerStarted: state.timerStarted
  };
};

/**
 * 启动运维性能缓冲定时刷新循环（每 10 秒落库一次），幂等且支持退出前尽力刷新。
 * 社区版未启用商业版授权时不注册定时器；若后续运行时授权变更启用，首次入队会自动惰性拉起。
 */
export const opsPerfTimerProcess = async () => {
  if (!isProVersion()) return;
  ensureOpsPerfFlushTimer();
  await flushOpsPerfBuffer();
};
