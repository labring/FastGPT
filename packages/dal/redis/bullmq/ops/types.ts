import type { OpsQueueJobState } from '@fastgpt/global/common/opsQueue/constants';

/** 巡检器只读 Redis Pipeline 最小契约（真实 ioredis `RedisClient` 结构兼容，同时免去测试双强转）。 */
export type BullMQOpsRedisPipeline = {
  llen(key: string): unknown;
  lindex(key: string, index: number): unknown;
  lrange(key: string, start: number, stop: number): unknown;
  zcard(key: string): unknown;
  zrange(key: string, min: number | string, max: number | string): unknown;
  zrange(
    key: string,
    min: number | string,
    max: number | string,
    withScores: 'WITHSCORES'
  ): unknown;
  zrevrange(key: string, start: number, stop: number): unknown;
  hget(key: string, field: string): unknown;
  hmget(key: string, ...fields: string[]): unknown;
  hgetall(key: string): unknown;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
};

export type BullMQOpsRedisClient = {
  pipeline: () => BullMQOpsRedisPipeline;
};

/** 单个 BullMQ 队列在主 Redis 中的实时 O(1) 快照。 */
export type RawBullMQQueueSnapshot = {
  queueName: string;
  counts: {
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
    completed: number;
    waitingChildren: number;
  };
  isPaused: boolean;
  schedulerCount: number;
  /** 队头等待中任务的最长排队等待时长（ms，已扣除 delay 延迟等待窗口；无等待任务时为 0）。 */
  oldestWaitingMs: number;
  /** 该队列在 Redis 任一状态集合或定时规则中是否存在数据（用于废弃队列残留判定）。 */
  hasData: boolean;
};

/**
 * 从 Redis Job Hash 只读读取的原始任务快照（仅供服务端白名单脱敏投影消费，严禁直接返回给 API/前端）。
 */
export type RawBullMQJobSnapshot = {
  id: string;
  name: string;
  state: OpsQueueJobState;
  /** 未脱敏的原始载荷，必须经服务层按队列白名单投影后才可对外输出。 */
  rawData: unknown;
  timestamp: number | undefined;
  delay: number;
  /** 仅 `delayed` 态存在：解码 BullMQ v5 score 位移后的预计到期时间（ms）。 */
  delayUntilMs: number | undefined;
  processedOn: number | undefined;
  finishedOn: number | undefined;
  attemptsMade: number;
  maxAttempts: number;
  stalledCount: number;
  failedReason: string | undefined;
  stacktrace: string[];
  repeatJobKey: string | undefined;
};

/** 从 Redis Job Scheduler（`repeat`）只读读取的定时规则快照（`rawData` 必须经白名单脱敏投影）。 */
export type RawBullMQSchedulerSnapshot = {
  key: string;
  name: string;
  nextRunMs: number | undefined;
  pattern: string | undefined;
  everyMs: number | undefined;
  tz: string | undefined;
  iterationCount: number | undefined;
  limit: number | undefined;
  endDateMs: number | undefined;
  /** 未脱敏的模板数据，必须经服务层按队列白名单投影后才可对外输出。 */
  rawData: unknown;
};

export type BullMQOpsInspectorOptions = {
  /** 注入共享非阻塞命令连接（缺省复用 `getRedisRuntime().getCommandConnection()`，零新增连接）。 */
  getClient?: () => BullMQOpsRedisClient;
  /** BullMQ 物理键前缀，默认 `'bull'`。 */
  prefix?: string;
  /** 时钟来源，便于单测确定性校验 Queue Lag。 */
  now?: () => number;
};

export type ListBullMQJobsParams = {
  queueName: string;
  state: OpsQueueJobState;
  offset: number;
  limit: number;
};

export type ListBullMQJobsResult = {
  total: number;
  list: RawBullMQJobSnapshot[];
};

export type ListBullMQSchedulersParams = {
  queueName: string;
  offset: number;
  limit: number;
};

export type ListBullMQSchedulersResult = {
  total: number;
  list: RawBullMQSchedulerSnapshot[];
};
