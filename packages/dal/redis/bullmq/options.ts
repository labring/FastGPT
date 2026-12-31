import type { JobsOptions, QueueOptions, WorkerOptions } from 'bullmq';

/**
 * 可选的 BullMQ 队列键前缀（`BULLMQ_QUEUE_PREFIX`）；未设置时回落 BullMQ 默认前缀 `bull`。
 *
 * 作用范围仅限 BullMQ 队列键（队列、任务与去重键）：
 * - 只隔离 BullMQ 队列，不隔离普通运行态 Redis 键；缓存、工作流运行状态、租约等仍按 `fastgpt:` 物理前缀共享。
 * - 因此共用同一 Redis 的环境仍需各自独立的 Redis DB 或实例，并同步隔离其余状态配置，不能只靠该前缀做完整环境隔离。
 * - 切换前缀前需排空旧前缀下的等待、延迟与执行中任务，并让生产端与消费端同时切换，否则旧前缀任务不会被新 Worker 处理。
 */
export const getBullMQPrefix = (value = process.env.BULLMQ_QUEUE_PREFIX): string | undefined => {
  const trimmed = value?.trim();
  return trimmed || undefined;
};

/** 统一的失败任务保留上限数量：10,000 条，不定时删除（不设 age） */
export const DEFAULT_FAILED_JOB_RETENTION_COUNT = 10000;

/** 统一的失败任务保留策略：仅按数量保留最新 10000 条，不设置按时间的 age 清理 */
export const defaultRemoveOnFail = {
  count: DEFAULT_FAILED_JOB_RETENTION_COUNT
};

/** 统一的成功完成任务清理策略：完成时立即移除 */
export const defaultRemoveOnComplete = true;

/** 默认指数退避重试策略（基础延迟 5000ms） */
export const defaultExponentialBackoff: NonNullable<JobsOptions['backoff']> = {
  type: 'exponential',
  delay: 5000
};

/** 快速指数退避重试策略（基础延迟 1000ms） */
export const fastExponentialBackoff: NonNullable<JobsOptions['backoff']> = {
  type: 'exponential',
  delay: 1000
};

/**
 * 默认 Job 选项：
 * - 尝试次数：10
 * - 重试退避：5s 指数退避 (5s, 10s, 20s, ...)
 * - 成功完成：立即清理
 * - 失败任务：保留 10000 条，不设置时间过期
 */
export const defaultJobOptions: JobsOptions = {
  attempts: 10,
  backoff: defaultExponentialBackoff,
  removeOnComplete: defaultRemoveOnComplete,
  removeOnFail: defaultRemoveOnFail
};

/**
 * 快速/轻量业务 Job 选项（如 datasetSync、evaluation 等）：
 * - 尝试次数：3
 * - 重试退避：1s 指数退避 (1s, 2s, 4s, ...)
 * - 成功完成：立即清理
 * - 失败任务：保留 10000 条，不设置时间过期
 */
export const fastRetryJobOptions: JobsOptions = {
  attempts: 3,
  backoff: fastExponentialBackoff,
  removeOnComplete: defaultRemoveOnComplete,
  removeOnFail: defaultRemoveOnFail
};

/**
 * 默认队列级选项包装
 */
export const defaultQueueOptions: Omit<QueueOptions, 'connection'> = {
  defaultJobOptions
};

/**
 * 默认 Worker 选项（统一失败保留 10000 条）
 */
export const defaultWorkerOptions: Omit<WorkerOptions, 'connection'> = {
  removeOnFail: defaultRemoveOnFail
};

/**
 * 工作流 Worker 锁时长（30s，BullMQ 每 15s 自动续期）与停滞扫描周期（10s）：
 * - 硬崩后最坏 stall 重投耗时 `<= lockDuration + stalledInterval = 40s`，
 *   严格小于 60s 生成租约 TTL 与 65s 观察者防假死超时，留出 ≥20s 余量确保前端不提前报 zombie 错误。
 */
export const WORKFLOW_LOCK_DURATION_MS = 30_000;
export const WORKFLOW_STALLED_INTERVAL_MS = 10_000;

/** 工作流优雅停机触发本地 shutdown 信号后的默认收尾落库宽限时间（5s，与服务层共享单一事实源）。 */
export const DEFAULT_WORKFLOW_SHUTDOWN_GRACE_MS = 5_000;

/**
 * 工作流已完成任务的短期保留时长（5 分钟）：
 * 防止生产者入队后尚未收到 Redis ACK 即断线、而 Worker 已快速完成并删键，
 * 导致 ioredis 重连重发未确认 `add` 命令时同一 `jobId` 被二次执行。
 */
export const WORKFLOW_COMPLETED_JOB_RETENTION_AGE_SECONDS = 300;

/** 工作流定时触发入队去重窗口（10 分钟，高吞吐下即便触发 count 裁剪仍由 TTL 去重键阻止重放）。 */
export const WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS = 10 * 60_000;

/** 工作流已完成任务统一保留策略（同时兼容 JobsOptions 与 WorkerOptions）。 */
export const workflowRemoveOnComplete = {
  age: WORKFLOW_COMPLETED_JOB_RETENTION_AGE_SECONDS,
  count: DEFAULT_FAILED_JOB_RETENTION_COUNT
};

/**
 * 工作流 Run 级 Job 选项：
 * - 尝试次数：1（严格 At-Most-Once，禁止静默重放非幂等外部副作用与重复扣费）
 * - 成功完成：短期保留 5 分钟（上限 10000 条）覆盖生产者断线重发窗口，防止同 jobId 被重放
 * - 失败任务：保留 10000 条供排查
 */
export const workflowJobOptions: JobsOptions = {
  attempts: 1,
  removeOnComplete: workflowRemoveOnComplete,
  removeOnFail: defaultRemoveOnFail
};

/** 工作流队列级选项包装（统一注入 `workflowJobOptions`）。 */
export const workflowQueueOptions: Omit<QueueOptions, 'connection'> = {
  defaultJobOptions: workflowJobOptions
};

/**
 * 工作流 Worker 选项：
 * - `maxStalledCount: 1`：每个代次独立对应 `job(runId, epoch)`，单代次硬崩由 BullMQ 停滞重投触发一次统一恢复调度，
 *   由 `wf:run:{runId}` 状态机决定投递下一代次（默认最多自动续跑 3 次，即 `epoch 1..4`）或收敛落盘 `interrupted`；
 *   配合 `attempts: 1`，普通业务报错仍绝不重试
 * - `lockDuration: 30_000` + `stalledInterval: 10_000`：保证硬崩检测上限 ≤40s，严格小于 60s 生成租约与 65s 观察者超时，
 *   同时天然为连续硬崩提供 30~40s 冷却间隔
 * - 成功完成短期保留 5 分钟防断线重发、失败保留 10000 条
 */
export const workflowWorkerOptions: Omit<WorkerOptions, 'connection'> = {
  maxStalledCount: 1,
  lockDuration: WORKFLOW_LOCK_DURATION_MS,
  stalledInterval: WORKFLOW_STALLED_INTERVAL_MS,
  removeOnComplete: workflowRemoveOnComplete,
  removeOnFail: defaultRemoveOnFail
};
