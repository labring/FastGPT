import { bullMQ, type BullMQBinding } from '../binding';
import { QueueNames } from '../names';
import {
  WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS,
  workflowLegacyWorkerOptions,
  workflowQueueOptions,
  workflowWorkerOptions
} from '../options';
import type { Job, Processor, Queue, Worker, WorkerOptions } from '../types';

export type WorkflowRealtimeRunKind = 'appChat' | 'appTest' | 'skillDebug';

export type WorkflowRealtimeJobData = {
  runId: string;
  epoch: number;
  kind: WorkflowRealtimeRunKind;
};

export const WORKFLOW_REALTIME_RUN_JOB_NAME = 'workflow_realtime_run';
/** 在线实时工作流 Worker 默认并发度（阶段一采用模块常量，暂不开放后台运行配置）。 */
export const WORKFLOW_REALTIME_DEFAULT_CONCURRENCY = 50;

/**
 * 构造实时工作流运行的稳定去重 jobId（使用 `-` 分隔以兼容 BullMQ 自定义 jobId 规范）。
 */
export const buildWorkflowRealtimeJobId = ({
  runId,
  epoch
}: {
  runId: string;
  epoch: number;
}): string => `workflow-realtime-${runId}-${epoch}`;

/**
 * 原子移除仅处于等待态（`wait`/`paused`/`prioritized`/`delayed` 且未加锁、不在 `completed`/`failed`/`active`）
 * 的 BullMQ 实时工作流任务。
 *
 * 严禁直接调用 `job.remove()`：BullMQ `removeJob-2.lua` 在 `:lock` 已释放时会无条件删除 `completed`/`failed`
 * 保留任务与防重放去重键 `de:` 并返回 `1`，导致快速完结的请求被上游误判为未开跑而覆写 `failChatRound`。
 */
const REMOVE_PENDING_WORKFLOW_JOB_SCRIPT = `
local prefix = ARGV[1]
local jobId = ARGV[2]
local jobKey = KEYS[1]

if redis.call("EXISTS", jobKey .. ":lock") == 1 then
  return 0
end
if redis.call("ZSCORE", prefix .. "completed", jobId) or redis.call("ZSCORE", prefix .. "failed", jobId) then
  return 0
end

local prev = nil
if redis.call("LREM", prefix .. "wait", 1, jobId) == 1 then
  prev = "wait"
elseif redis.call("LREM", prefix .. "paused", 1, jobId) == 1 then
  prev = "paused"
elseif redis.call("ZREM", prefix .. "prioritized", jobId) == 1 then
  prev = "prioritized"
elseif redis.call("ZREM", prefix .. "delayed", jobId) == 1 then
  prev = "delayed"
else
  return 0
end

local deid = redis.call("HGET", jobKey, "deid")
if deid then
  local deKey = prefix .. "de:" .. deid
  if redis.call("GET", deKey) == jobId then
    redis.call("DEL", deKey)
  end
end

redis.call("DEL", jobKey, jobKey .. ":logs", jobKey .. ":dependencies", jobKey .. ":processed", jobKey .. ":failed", jobKey .. ":unsuccessful")
local maxEvents = tonumber(redis.call("HGET", prefix .. "meta", "opts.maxLen.events")) or 10000
redis.call("XADD", prefix .. "events", "MAXLEN", "~", maxEvents, "*", "event", "removed", "jobId", jobId, "prev", prev)
return 1
`;

const ALIVE_JOB_STATES = new Set([
  'waiting',
  'waiting-children',
  'delayed',
  'prioritized',
  'active'
]);

export type WorkflowRealtimeQueueClient<DataType = WorkflowRealtimeJobData> = Pick<
  Queue<DataType>,
  'add' | 'getJob' | 'toKey'
> & {
  client: Promise<{
    eval: (script: string, numkeys: number, ...args: Array<string | number>) => Promise<unknown>;
  }>;
};

export type WorkflowRealtimeMQBinding = {
  getQueue: <DataType = WorkflowRealtimeJobData>(
    name: QueueNames,
    opts?: Parameters<BullMQBinding['getQueue']>[1]
  ) => WorkflowRealtimeQueueClient<DataType>;
  getWorker: BullMQBinding['getWorker'];
};

/**
 * 在线实时对话工作流队列服务（与后台异步定时工作流队列物理隔离）。
 */
export class WorkflowRealtimeMQService {
  constructor(private readonly binding: WorkflowRealtimeMQBinding = bullMQ) {}

  /** 获取阶段二在线实时工作流队列（`workflowRealtimeV2`，与旧版 `workflowRealtime` 物理隔离防旧消费者误接交接/stall 任务）。 */
  getQueue(): WorkflowRealtimeQueueClient {
    return this.binding.getQueue<WorkflowRealtimeJobData>(
      QueueNames.workflowRealtimeV2,
      workflowQueueOptions
    );
  }

  /**
   * 创建阶段二在线实时工作流 Worker（`workflowRealtimeV2`，默认并发 50、`maxStalledCount: 1`、`lockDuration: 30_000`）。
   */
  getWorker(
    processor: Processor<WorkflowRealtimeJobData>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<WorkflowRealtimeJobData> {
    return this.binding.getWorker<WorkflowRealtimeJobData>(
      QueueNames.workflowRealtimeV2,
      processor,
      {
        ...workflowWorkerOptions,
        ...opts,
        concurrency: opts?.concurrency ?? WORKFLOW_REALTIME_DEFAULT_CONCURRENCY
      }
    );
  }

  /** 滚动升级期排空旧版 `workflowRealtime` 队列的兼容 Worker（严格 `maxStalledCount: 0`）。 */
  getLegacyDrainWorker(
    processor: Processor<WorkflowRealtimeJobData>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<WorkflowRealtimeJobData> {
    return this.binding.getWorker<WorkflowRealtimeJobData>(QueueNames.workflowRealtime, processor, {
      ...workflowLegacyWorkerOptions,
      ...opts,
      concurrency: opts?.concurrency ?? WORKFLOW_REALTIME_DEFAULT_CONCURRENCY
    });
  }

  /**
   * 按 `(runId, epoch)` 投递轻量实时运行指针（仅含 ID，大载荷放在 `wf:input:{runId}`）。
   */
  enqueueRun({
    runId,
    epoch,
    kind
  }: WorkflowRealtimeJobData): Promise<Job<WorkflowRealtimeJobData>> {
    const jobId = buildWorkflowRealtimeJobId({ runId, epoch });
    const payload: WorkflowRealtimeJobData = {
      runId,
      epoch,
      kind
    };

    return this.getQueue().add(WORKFLOW_REALTIME_RUN_JOB_NAME, payload, {
      jobId,
      deduplication: {
        id: jobId,
        ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS
      }
    });
  }

  /**
   * 原子尝试移除尚未被 Worker 认领的排队任务（用于排队超时 503 护栏与 v1 客户端提前断连取消）。
   *
   * 仅当任务处于 `wait`/`paused`/`prioritized`/`delayed` 且未加锁时移除并返回 `true`；
   * 若任务处于 `active`/`completed`/`failed` 或不存在则一律返回 `false`，不删除已完成/失败保留记录与去重键。
   */
  async removePendingJob({ runId, epoch }: { runId: string; epoch: number }): Promise<boolean> {
    const jobId = buildWorkflowRealtimeJobId({ runId, epoch });
    const queue = this.getQueue();
    const client = await queue.client;
    const prefix = queue.toKey('');
    const jobKey = queue.toKey(jobId);

    const removed = await client.eval(REMOVE_PENDING_WORKFLOW_JOB_SCRIPT, 1, jobKey, prefix, jobId);
    return removed === 1 || removed === '1';
  }

  /**
   * 探测实时任务在 BullMQ 中是否仍处于存活状态（waiting/delayed/prioritized/active）。
   * 供无持久化会话（无 `generationLease`）在观察者 65s 静默期探活；Redis 异常原样上抛供上层下轮重试。
   */
  async isJobAlive({ runId, epoch }: { runId: string; epoch: number }): Promise<boolean> {
    const jobId = buildWorkflowRealtimeJobId({ runId, epoch });
    const job = await this.getQueue().getJob(jobId);
    if (!job) return false;
    const state = await job.getState();
    return ALIVE_JOB_STATES.has(state);
  }

  /** 检查实时任务记录是否存在于 BullMQ（含等待/运行/已完成/已失败态），供入队应答丢失后的安全归属核验。 */
  async hasJob({ runId, epoch }: { runId: string; epoch: number }): Promise<boolean> {
    const jobId = buildWorkflowRealtimeJobId({ runId, epoch });
    return Boolean(await this.getQueue().getJob(jobId));
  }
}

export const workflowRealtimeMQService = new WorkflowRealtimeMQService();
