import { Job } from 'bullmq';
import {
  OPS_QUEUE_DEFAULT_PAGE_SIZE,
  OPS_QUEUE_MAX_PAGE_SIZE
} from '@fastgpt/global/common/opsQueue/constants';
import { getRedisRuntime } from '../../runtime/connection';
import type {
  BullMQOpsInspectorOptions,
  BullMQOpsRedisClient,
  ListBullMQJobsParams,
  ListBullMQJobsResult,
  ListBullMQSchedulersParams,
  ListBullMQSchedulersResult,
  RawBullMQJobSnapshot,
  RawBullMQQueueSnapshot,
  RawBullMQSchedulerSnapshot
} from './types';

const DEFAULT_BULLMQ_PREFIX = 'bull';
/** BullMQ v5 `delayed` ZSET score 使用 12 位低位编码同毫秒序号（`timestamp * 0x1000 + seq`）。 */
const BULLMQ_DELAYED_SCORE_SHIFT = 0x1000;
const BULLMQ_WAIT_MARKER_PREFIX = '0:';

const JOB_HASH_FIELDS = [
  'name',
  'data',
  'opts',
  'timestamp',
  'delay',
  'processedOn',
  'finishedOn',
  'failedReason',
  'stacktrace',
  'attemptsMade',
  'atm',
  'stc',
  'rjk'
] as const;

type PipelineResultEntry = [error: Error | null, result: unknown];

const clampOffset = (offset: number): number =>
  Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;

const clampLimit = (limit: number): number => {
  if (!Number.isFinite(limit) || limit <= 0) return OPS_QUEUE_DEFAULT_PAGE_SIZE;
  return Math.min(OPS_QUEUE_MAX_PAGE_SIZE, Math.floor(limit));
};

const toNonNegInt = (value: unknown): number => {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
};

const toOptionalTimestamp = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
};

const toOptionalNonNegInt = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
};

const safeJsonParse = (raw: unknown): unknown => {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

const safeParseStacktrace = (raw: unknown): string[] => {
  const parsed = safeJsonParse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
};

const isWaitMarker = (entry: unknown): boolean =>
  typeof entry === 'string' && entry.startsWith(BULLMQ_WAIT_MARKER_PREFIX);

/**
 * 解析 `LRANGE key -2 -1` 的列表尾部（BullMQ FIFO 以 LPUSH 入队，最旧任务位于列表最右端 `-1`）：
 * 若 `-1` 为 BullMQ v5 历史遗留的 `"0:"` marker，只读扣减计数并取 `-2` 作为真实队头，绝不修改 Redis。
 */
const resolveWaitListHead = ({
  rawLen,
  tailItems
}: {
  rawLen: number;
  tailItems: unknown;
}): { count: number; headJobId: string | undefined } => {
  const list = Array.isArray(tailItems)
    ? tailItems.filter((v): v is string => typeof v === 'string')
    : [];
  const last = list.length > 0 ? list[list.length - 1] : undefined;
  if (last !== undefined && isWaitMarker(last)) {
    const count = Math.max(0, rawLen - 1);
    const prev = list.length >= 2 ? list[list.length - 2] : undefined;
    return {
      count,
      headJobId: count > 0 && prev && !isWaitMarker(prev) ? prev : undefined
    };
  }
  return {
    count: rawLen,
    headJobId: rawLen > 0 ? last : undefined
  };
};

const parseJobOptsSafely = (rawOpts: unknown): ReturnType<typeof Job.optsFromJSON> => {
  if (typeof rawOpts !== 'string' || rawOpts.length === 0) return {};
  try {
    return Job.optsFromJSON(rawOpts);
  } catch {
    return {};
  }
};

/**
 * 计算等待队列中单个队头任务的真实排队等待时长：
 * - BullMQ v5 `promoteDelayedJobs.lua` 在到期晋升至 `wait` 时会执行 `HSET jobKey delay 0`，
 *   但原始 `opts` JSON 保留了预设 `delay`，因此必须取 `Math.max(hashDelay, optsDelay)`；
 * - 若失败重试后重新回队，按 `finishedOn` / `processedOn` 作为不早于上次执行的就绪起点，防止误报滞留。
 */
const computeWaitingLagMs = ({
  timestamp,
  hashDelay,
  optsDelay,
  processedOn,
  finishedOn,
  nowMs
}: {
  timestamp: number | undefined;
  hashDelay: number;
  optsDelay: number;
  processedOn: number | undefined;
  finishedOn: number | undefined;
  nowMs: number;
}): number => {
  if (timestamp === undefined) return 0;
  const effectiveDelay = Math.max(0, hashDelay, optsDelay);
  const readyAt = Math.max(timestamp + effectiveDelay, finishedOn ?? 0, processedOn ?? 0);
  return Math.max(0, nowMs - readyAt);
};

const assertPipelineResults = (
  results: PipelineResultEntry[] | null,
  operation: string
): PipelineResultEntry[] => {
  if (!results) {
    throw new Error(`Redis pipeline returned null during ${operation}`);
  }
  for (const [error] of results) {
    if (error) {
      throw error;
    }
  }
  return results;
};

/**
 * BullMQ 只读运维巡检器（DAL 层）：
 * - 严格复用单条共享非阻塞 Redis 命令连接（绝不遍历 `bullMQ.getQueue()` 创建空闲连接）；
 * - 严禁 `KEYS *` / 全量扫描，全部操作基于已知队列键 O(1) Pipeline 或有界分页（单页 `<= 50`）；
 * - 仅返回原始结构化快照，任务载荷脱敏由上层服务通过白名单投影完成。
 */
export class BullMQOpsInspector {
  private readonly getClient: () => BullMQOpsRedisClient;
  private readonly prefix: string;
  private readonly now: () => number;

  constructor(options: BullMQOpsInspectorOptions = {}) {
    this.getClient = options.getClient ?? (() => getRedisRuntime().getCommandConnection());
    this.prefix = options.prefix ?? DEFAULT_BULLMQ_PREFIX;
    this.now = options.now ?? (() => Date.now());
  }

  private queueKey(queueName: string, suffix: string): string {
    return `${this.prefix}:${queueName}:${suffix}`;
  }

  /**
   * 单次批量巡检多个队列的实时水位、暂停态、定时规则数与队头排队时长（最多 2 次 Redis Pipeline RTT）。
   */
  async inspectQueues(queueNames: readonly string[]): Promise<RawBullMQQueueSnapshot[]> {
    if (queueNames.length === 0) return [];

    const client = this.getClient();
    const nowMs = this.now();

    // 1. Pipeline 1：每个队列 13 条 O(1) 命令，一次性读回计数、暂停标志与队头候选 ID。
    const metaPipeline = client.pipeline();
    for (const queueName of queueNames) {
      metaPipeline.llen(this.queueKey(queueName, 'wait'));
      metaPipeline.llen(this.queueKey(queueName, 'paused'));
      metaPipeline.zcard(this.queueKey(queueName, 'prioritized'));
      metaPipeline.llen(this.queueKey(queueName, 'active'));
      metaPipeline.zcard(this.queueKey(queueName, 'delayed'));
      metaPipeline.zcard(this.queueKey(queueName, 'failed'));
      metaPipeline.zcard(this.queueKey(queueName, 'completed'));
      metaPipeline.zcard(this.queueKey(queueName, 'waiting-children'));
      metaPipeline.zcard(this.queueKey(queueName, 'repeat'));
      metaPipeline.hget(this.queueKey(queueName, 'meta'), 'paused');
      metaPipeline.lrange(this.queueKey(queueName, 'wait'), -2, -1);
      metaPipeline.lrange(this.queueKey(queueName, 'paused'), -2, -1);
      metaPipeline.zrange(this.queueKey(queueName, 'prioritized'), 0, 0);
    }

    const metaResults = assertPipelineResults(
      (await metaPipeline.exec()) as PipelineResultEntry[] | null,
      'inspectQueues.meta'
    );

    const COMMANDS_PER_QUEUE = 13;
    const baseSnapshots: Array<{
      snapshot: RawBullMQQueueSnapshot;
      headJobIds: string[];
    }> = [];

    for (let i = 0; i < queueNames.length; i++) {
      const queueName = queueNames[i]!;
      const offset = i * COMMANDS_PER_QUEUE;
      const waitRawLen = toNonNegInt(metaResults[offset]?.[1]);
      const pausedRawLen = toNonNegInt(metaResults[offset + 1]?.[1]);
      const prioritizedCount = toNonNegInt(metaResults[offset + 2]?.[1]);
      const activeCount = toNonNegInt(metaResults[offset + 3]?.[1]);
      const delayedCount = toNonNegInt(metaResults[offset + 4]?.[1]);
      const failedCount = toNonNegInt(metaResults[offset + 5]?.[1]);
      const completedCount = toNonNegInt(metaResults[offset + 6]?.[1]);
      const waitingChildrenCount = toNonNegInt(metaResults[offset + 7]?.[1]);
      const schedulerCount = toNonNegInt(metaResults[offset + 8]?.[1]);
      const isPaused = metaResults[offset + 9]?.[1] === '1';

      const waitHead = resolveWaitListHead({
        rawLen: waitRawLen,
        tailItems: metaResults[offset + 10]?.[1]
      });
      const pausedHead = resolveWaitListHead({
        rawLen: pausedRawLen,
        tailItems: metaResults[offset + 11]?.[1]
      });
      const prioritizedHeadRaw = metaResults[offset + 12]?.[1];
      const prioritizedHeadId =
        Array.isArray(prioritizedHeadRaw) && typeof prioritizedHeadRaw[0] === 'string'
          ? prioritizedHeadRaw[0]
          : undefined;

      const waitingCount = waitHead.count + pausedHead.count + prioritizedCount;
      const headJobIds = Array.from(
        new Set(
          [waitHead.headJobId, pausedHead.headJobId, prioritizedHeadId].filter(
            (id): id is string => typeof id === 'string' && id.length > 0
          )
        )
      );

      const hasData =
        waitingCount > 0 ||
        activeCount > 0 ||
        delayedCount > 0 ||
        failedCount > 0 ||
        completedCount > 0 ||
        waitingChildrenCount > 0 ||
        schedulerCount > 0 ||
        isPaused;

      baseSnapshots.push({
        snapshot: {
          queueName,
          counts: {
            waiting: waitingCount,
            active: activeCount,
            delayed: delayedCount,
            failed: failedCount,
            completed: completedCount,
            waitingChildren: waitingChildrenCount
          },
          isPaused,
          schedulerCount,
          oldestWaitingMs: 0,
          hasData
        },
        headJobIds
      });
    }

    // 2. Pipeline 2：仅对存在等待任务的队列探测队头 1~3 条候选任务的 timestamp/delay，计算最大 Queue Lag。
    const lagQueries: Array<{ queueIndex: number; jobKey: string }> = [];
    for (let i = 0; i < baseSnapshots.length; i++) {
      const entry = baseSnapshots[i]!;
      for (const jobId of entry.headJobIds) {
        lagQueries.push({
          queueIndex: i,
          jobKey: this.queueKey(entry.snapshot.queueName, jobId)
        });
      }
    }

    if (lagQueries.length > 0) {
      const lagPipeline = client.pipeline();
      for (const query of lagQueries) {
        lagPipeline.hmget(query.jobKey, 'timestamp', 'delay', 'opts', 'processedOn', 'finishedOn');
      }
      const lagResults = assertPipelineResults(
        (await lagPipeline.exec()) as PipelineResultEntry[] | null,
        'inspectQueues.lag'
      );

      for (let i = 0; i < lagQueries.length; i++) {
        const query = lagQueries[i]!;
        const fields = lagResults[i]?.[1];
        if (!Array.isArray(fields)) continue;
        const timestamp = toOptionalTimestamp(fields[0]);
        const hashDelay = toNonNegInt(fields[1]);
        const parsedOpts = parseJobOptsSafely(fields[2]);
        const optsDelay = toNonNegInt(parsedOpts.delay);
        const processedOn = toOptionalTimestamp(fields[3]);
        const finishedOn = toOptionalTimestamp(fields[4]);
        const lagMs = computeWaitingLagMs({
          timestamp,
          hashDelay,
          optsDelay,
          processedOn,
          finishedOn,
          nowMs
        });
        const snapshot = baseSnapshots[query.queueIndex]!.snapshot;
        if (lagMs > snapshot.oldestWaitingMs) {
          snapshot.oldestWaitingMs = lagMs;
        }
      }
    }

    return baseSnapshots.map((entry) => entry.snapshot);
  }

  /**
   * 按状态只读分页查询指定队列的任务详情（硬限单页 `<= 50`）：
   * - `failed`：按失败时间倒序（最新失败在前）；
   * - `waiting`：按 `prioritized -> wait -> paused` 队头最旧优先；
   * - `active`：按当前执行中列表顺序；
   * - `delayed`：按到期时间升序（最快到期在前），并解码 BullMQ v5 score 位移。
   */
  async listJobs({
    queueName,
    state,
    offset,
    limit
  }: ListBullMQJobsParams): Promise<ListBullMQJobsResult> {
    const safeOffset = clampOffset(offset);
    const safeLimit = clampLimit(limit);
    const client = this.getClient();

    let total = 0;
    let jobIds: string[] = [];
    const delayUntilByJobId = new Map<string, number>();

    if (state === 'failed') {
      const key = this.queueKey(queueName, 'failed');
      const pipeline = client.pipeline();
      pipeline.zcard(key);
      pipeline.zrevrange(key, safeOffset, safeOffset + safeLimit - 1);
      const results = assertPipelineResults(
        (await pipeline.exec()) as PipelineResultEntry[] | null,
        'listJobs.failed'
      );
      total = toNonNegInt(results[0]?.[1]);
      jobIds = Array.isArray(results[1]?.[1])
        ? results[1]![1].filter((v): v is string => typeof v === 'string')
        : [];
    } else if (state === 'active') {
      const key = this.queueKey(queueName, 'active');
      const pipeline = client.pipeline();
      pipeline.llen(key);
      pipeline.lrange(key, safeOffset, safeOffset + safeLimit - 1);
      const results = assertPipelineResults(
        (await pipeline.exec()) as PipelineResultEntry[] | null,
        'listJobs.active'
      );
      total = toNonNegInt(results[0]?.[1]);
      jobIds = Array.isArray(results[1]?.[1])
        ? results[1]![1].filter((v): v is string => typeof v === 'string')
        : [];
    } else if (state === 'delayed') {
      const key = this.queueKey(queueName, 'delayed');
      const pipeline = client.pipeline();
      pipeline.zcard(key);
      pipeline.zrange(key, safeOffset, safeOffset + safeLimit - 1, 'WITHSCORES');
      const results = assertPipelineResults(
        (await pipeline.exec()) as PipelineResultEntry[] | null,
        'listJobs.delayed'
      );
      total = toNonNegInt(results[0]?.[1]);
      const rawPairs = Array.isArray(results[1]?.[1]) ? results[1]![1] : [];
      for (let i = 0; i < rawPairs.length; i += 2) {
        const id = rawPairs[i];
        const rawScore = rawPairs[i + 1];
        if (typeof id !== 'string') continue;
        jobIds.push(id);
        const numericScore = Number(rawScore);
        if (Number.isFinite(numericScore) && numericScore > 0) {
          delayUntilByJobId.set(id, Math.floor(numericScore / BULLMQ_DELAYED_SCORE_SHIFT));
        }
      }
    } else {
      // waiting = prioritized (asc) + wait (FIFO oldest first) + paused (FIFO oldest first)
      const waitKey = this.queueKey(queueName, 'wait');
      const pausedKey = this.queueKey(queueName, 'paused');
      const prioritizedKey = this.queueKey(queueName, 'prioritized');

      const countPipeline = client.pipeline();
      countPipeline.zcard(prioritizedKey);
      countPipeline.llen(waitKey);
      countPipeline.lindex(waitKey, -1);
      countPipeline.llen(pausedKey);
      countPipeline.lindex(pausedKey, -1);
      const countResults = assertPipelineResults(
        (await countPipeline.exec()) as PipelineResultEntry[] | null,
        'listJobs.waiting.counts'
      );

      const prioritizedCount = toNonNegInt(countResults[0]?.[1]);
      const waitRawLen = toNonNegInt(countResults[1]?.[1]);
      const waitHasMarker = isWaitMarker(countResults[2]?.[1]);
      const waitCount = waitHasMarker ? Math.max(0, waitRawLen - 1) : waitRawLen;
      const pausedRawLen = toNonNegInt(countResults[3]?.[1]);
      const pausedHasMarker = isWaitMarker(countResults[4]?.[1]);
      const pausedCount = pausedHasMarker ? Math.max(0, pausedRawLen - 1) : pausedRawLen;

      total = prioritizedCount + waitCount + pausedCount;

      if (safeOffset < total) {
        const rangePipeline = client.pipeline();
        const slices: Array<{ kind: 'zset' | 'list-oldest-first' }> = [];

        let remainingOffset = safeOffset;
        let remainingLimit = safeLimit;

        if (remainingLimit > 0 && remainingOffset < prioritizedCount) {
          const take = Math.min(remainingLimit, prioritizedCount - remainingOffset);
          rangePipeline.zrange(prioritizedKey, remainingOffset, remainingOffset + take - 1);
          slices.push({ kind: 'zset' });
          remainingLimit -= take;
          remainingOffset = 0;
        } else {
          remainingOffset = Math.max(0, remainingOffset - prioritizedCount);
        }

        const pushOldestFirstListSlice = ({
          key,
          count,
          hasMarker
        }: {
          key: string;
          count: number;
          hasMarker: boolean;
        }) => {
          if (remainingLimit > 0 && remainingOffset < count) {
            const take = Math.min(remainingLimit, count - remainingOffset);
            const markerShift = hasMarker ? 1 : 0;
            // FIFO LPUSH 列表最旧在 -1；marker 占用 -1 时整体左移 1 位。
            const endFromRight = -(remainingOffset + 1 + markerShift);
            const startFromRight = -(remainingOffset + take + markerShift);
            rangePipeline.lrange(key, startFromRight, endFromRight);
            slices.push({ kind: 'list-oldest-first' });
            remainingLimit -= take;
            remainingOffset = 0;
          } else {
            remainingOffset = Math.max(0, remainingOffset - count);
          }
        };

        pushOldestFirstListSlice({ key: waitKey, count: waitCount, hasMarker: waitHasMarker });
        pushOldestFirstListSlice({
          key: pausedKey,
          count: pausedCount,
          hasMarker: pausedHasMarker
        });

        if (slices.length > 0) {
          const rangeResults = assertPipelineResults(
            (await rangePipeline.exec()) as PipelineResultEntry[] | null,
            'listJobs.waiting.ranges'
          );
          for (let i = 0; i < slices.length; i++) {
            const rawIds = rangeResults[i]?.[1];
            if (!Array.isArray(rawIds)) continue;
            const stringIds = rawIds.filter(
              (v): v is string => typeof v === 'string' && !isWaitMarker(v)
            );
            if (slices[i]!.kind === 'list-oldest-first') {
              stringIds.reverse();
            }
            jobIds.push(...stringIds);
          }
        }
      }
    }

    if (jobIds.length === 0) {
      return { total, list: [] };
    }

    // Pipeline 2：批量 HMGET 指定字段，不拉取无关大字段。
    const hashPipeline = client.pipeline();
    for (const jobId of jobIds) {
      hashPipeline.hmget(this.queueKey(queueName, jobId), ...JOB_HASH_FIELDS);
    }
    const hashResults = assertPipelineResults(
      (await hashPipeline.exec()) as PipelineResultEntry[] | null,
      'listJobs.hashes'
    );

    const list: RawBullMQJobSnapshot[] = [];
    for (let i = 0; i < jobIds.length; i++) {
      const id = jobIds[i]!;
      const values = hashResults[i]?.[1];
      if (!Array.isArray(values)) continue;
      // 任务在两次 Pipeline 之间已被消费删除（全列均为 null）时直接跳过。
      if (values.every((field) => field === null || field === undefined)) continue;

      const rawName = typeof values[0] === 'string' ? values[0] : '';
      const rawData = safeJsonParse(values[1]);
      const parsedOpts = parseJobOptsSafely(values[2]);
      const timestamp = toOptionalTimestamp(values[3]);
      const delay = Math.max(toNonNegInt(values[4]), toNonNegInt(parsedOpts.delay));
      const processedOn = toOptionalTimestamp(values[5]);
      const finishedOn = toOptionalTimestamp(values[6]);
      const failedReason =
        typeof values[7] === 'string' && values[7].length > 0 ? values[7] : undefined;
      const stacktrace = safeParseStacktrace(values[8]);
      const rawAttemptsMade =
        typeof values[9] === 'string' && values[9].length > 0 ? values[9] : values[10];
      const attemptsMade = toNonNegInt(rawAttemptsMade);
      const maxAttempts = Math.max(1, toNonNegInt(parsedOpts.attempts ?? 1));
      const stalledCount = toNonNegInt(values[11]);
      const repeatJobKey =
        typeof values[12] === 'string' && values[12].length > 0
          ? values[12]
          : typeof parsedOpts.repeatJobKey === 'string' && parsedOpts.repeatJobKey.length > 0
            ? parsedOpts.repeatJobKey
            : undefined;

      list.push({
        id,
        name: rawName,
        state,
        rawData,
        timestamp,
        delay,
        delayUntilMs: delayUntilByJobId.get(id),
        processedOn,
        finishedOn,
        attemptsMade,
        maxAttempts,
        stalledCount,
        failedReason,
        stacktrace,
        repeatJobKey
      });
    }

    return { total, list };
  }

  /**
   * 按下次触发时间升序只读分页查询队列的 BullMQ Job Schedulers（硬限单页 `<= 50`）。
   */
  async listSchedulers({
    queueName,
    offset,
    limit
  }: ListBullMQSchedulersParams): Promise<ListBullMQSchedulersResult> {
    const safeOffset = clampOffset(offset);
    const safeLimit = clampLimit(limit);
    const client = this.getClient();
    const repeatKey = this.queueKey(queueName, 'repeat');

    const indexPipeline = client.pipeline();
    indexPipeline.zcard(repeatKey);
    indexPipeline.zrange(repeatKey, safeOffset, safeOffset + safeLimit - 1, 'WITHSCORES');
    const indexResults = assertPipelineResults(
      (await indexPipeline.exec()) as PipelineResultEntry[] | null,
      'listSchedulers.index'
    );

    const total = toNonNegInt(indexResults[0]?.[1]);
    const rawPairs = Array.isArray(indexResults[1]?.[1]) ? indexResults[1]![1] : [];
    const entries: Array<{ key: string; nextRunMs: number | undefined }> = [];
    for (let i = 0; i < rawPairs.length; i += 2) {
      const key = rawPairs[i];
      if (typeof key !== 'string' || key.length === 0) continue;
      entries.push({
        key,
        nextRunMs: toOptionalTimestamp(rawPairs[i + 1])
      });
    }

    if (entries.length === 0) {
      return { total, list: [] };
    }

    const detailPipeline = client.pipeline();
    for (const entry of entries) {
      detailPipeline.hgetall(this.queueKey(queueName, `repeat:${entry.key}`));
    }
    const detailResults = assertPipelineResults(
      (await detailPipeline.exec()) as PipelineResultEntry[] | null,
      'listSchedulers.details'
    );

    const readHashString = (hashObj: Record<string, unknown>, key: string): string | undefined => {
      const value = hashObj[key];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    };

    const list: RawBullMQSchedulerSnapshot[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const rawHash = detailResults[i]?.[1];
      if (typeof rawHash !== 'object' || rawHash === null || Array.isArray(rawHash)) continue;
      // 定时规则在两次 Pipeline 之间已被并发删除时跳过空 Hash，避免返回空占位项。
      if (Object.keys(rawHash).length === 0) continue;

      const hash = rawHash as Record<string, unknown>;
      list.push({
        key: entry.key,
        name: readHashString(hash, 'name') ?? entry.key,
        nextRunMs: entry.nextRunMs,
        pattern: readHashString(hash, 'pattern'),
        everyMs: toOptionalNonNegInt(hash.every),
        tz: readHashString(hash, 'tz'),
        iterationCount: toOptionalNonNegInt(hash.ic),
        limit: toOptionalNonNegInt(hash.limit),
        endDateMs: toOptionalTimestamp(hash.endDate),
        rawData: safeJsonParse(readHashString(hash, 'data'))
      });
    }

    return { total, list };
  }
}

/** 默认复用进程级共享 Redis 命令连接的 BullMQ 只读巡检器单例。 */
export const bullMQOpsInspector = new BullMQOpsInspector();
