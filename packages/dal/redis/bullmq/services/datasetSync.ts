import { Job } from 'bullmq';
import { bullMQ, type BullMQBinding } from '../binding';
import { removeSupersededFailedJobs } from '../failed-job-cleanup';
import { QueueNames } from '../names';
import { defaultWorkerOptions, fastRetryJobOptions } from '../options';
import type { Processor, Queue, Worker } from '../types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetStatusEnum, datasetSyncIntervalMs } from '@fastgpt/global/core/dataset/constants';

// 仅在 Worker 包装层内传递。业务执行成功也可能返回 undefined，不能据此判断是否跳过。
export const SKIP_DATASET_SYNC = Symbol('skipDatasetSync');

export type DatasetSyncJobData = {
  datasetId: string;
  /** 本轮应跑时间，避免补跑或长时间积压的重试接管新周期。 */
  scheduledFor?: number;
  /** 本任务推进后的 Mongo 计划时间，供失败重试核对。 */
  advancedTo?: number;
};

/** Dataset sync 队列、scheduler 和状态转换的业务服务。 */
export class DatasetSyncMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取 dataset sync 队列；队列配置在首次使用时才交给 binding。 */
  getQueue(): Queue<DatasetSyncJobData> {
    return this.binding.getQueue<DatasetSyncJobData>(QueueNames.datasetSync, {
      defaultJobOptions: fastRetryJobOptions
    });
  }

  /**
   * 创建 dataset sync Worker；实际同步 processor 由 app/pro 注入。
   *
   * processor 成功后清理同库的历史失败记录：失败任务保留 1 万条且无 TTL，不回清只增不减。
   * 清理异常只告警，不能把已成功的同步判失败。
   */
  getWorker(processor: Processor<DatasetSyncJobData>): Worker<DatasetSyncJobData> {
    return this.binding.getWorker<DatasetSyncJobData>(
      QueueNames.datasetSync,
      async (job, token) => {
        const result = await processor(job, token);
        if (result === SKIP_DATASET_SYNC) return;
        const datasetId = normalizeEntityId(String(job.data.datasetId));

        await removeSupersededFailedJobs({
          queue: this.getQueue(),
          job,
          match: (failedJob) =>
            normalizeEntityId(String(failedJob.data?.datasetId ?? '')) === datasetId,
          onRemoveError: (failedJob, error) => {
            this.binding.getLogger().warn('[datasetSync] remove failed job failed', {
              datasetId,
              jobId: failedJob.id,
              error
            });
          }
        }).catch((error) => {
          this.binding.getLogger().warn('[datasetSync] remove failed jobs failed', {
            datasetId,
            jobId: job.id,
            error
          });
        });

        return result;
      },
      {
        concurrency: 1,
        ...defaultWorkerOptions
      }
    );
  }

  /** 手动同步和按周期补跑分别去重，避免过期的补跑吞掉手动请求。 */
  addJob(data: DatasetSyncJobData) {
    const datasetId = normalizeEntityId(String(data.datasetId));
    const normalizedData: DatasetSyncJobData = { ...data, datasetId };
    const id =
      data.scheduledFor === undefined ? datasetId : `catchup-${datasetId}-${data.scheduledFor}`;
    return this.getQueue().add(datasetId, normalizedData, { deduplication: { id } });
  }

  /** 将 BullMQ 状态转换为业务侧 dataset sync 状态。 */
  async getDatasetStatus(datasetId: string) {
    const queue = this.getQueue();
    const jobId = await queue.getDeduplicationJobId(normalizeEntityId(String(datasetId)));
    if (!jobId) {
      return { status: DatasetStatusEnum.active, errorMsg: undefined };
    }

    const job = await queue.getJob(jobId);
    if (!job) {
      return { status: DatasetStatusEnum.active, errorMsg: undefined };
    }

    const jobState = await job.getState();
    if (jobState === 'failed' || jobState === 'unknown') {
      return { status: DatasetStatusEnum.error, errorMsg: job.failedReason };
    }
    if (['waiting-children', 'waiting'].includes(jobState)) {
      return { status: DatasetStatusEnum.waiting, errorMsg: undefined };
    }
    if (jobState === 'active') {
      return { status: DatasetStatusEnum.syncing, errorMsg: undefined };
    }

    return { status: DatasetStatusEnum.active, errorMsg: undefined };
  }

  /** 创建或更新 dataset sync 的每日 scheduler。 */
  upsertScheduler(data: DatasetSyncJobData, startDate?: number) {
    const datasetId = normalizeEntityId(String(data.datasetId));

    return this.getQueue().upsertJobScheduler(
      datasetId,
      {
        every: datasetSyncIntervalMs,
        startDate: startDate ?? new Date().getTime() + datasetSyncIntervalMs
      },
      {
        name: datasetId,
        data: { ...data, datasetId }
      }
    );
  }

  /** 认领时读取当前计划，和批量补建共用任务存在性及周期偏移的判断。 */
  async getScheduledTime(datasetId: string) {
    const [result] = await this.getScheduledTimes([datasetId]);
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  }

  /** 每批两次流水线读取。先取 BullMQ 的周期起点，再只读对应任务的 opts，由 BullMQ 解码。 */
  async getScheduledTimes(datasetIds: string[]) {
    const normalizedDatasetIds = datasetIds.map((id) => normalizeEntityId(String(id)));
    const queue = this.getQueue();
    const client = await queue.client;
    const schedules = client.pipeline();
    for (const id of normalizedDatasetIds) schedules.zscore(queue.keys.repeat, id);
    const slots = await schedules.exec();
    if (!slots) throw new Error('Dataset scheduler lookup failed');

    const jobs = client.pipeline();
    for (const [i, [, slot]] of slots.entries()) {
      if (slot) jobs.hget(queue.toKey(`repeat:${normalizedDatasetIds[i]}:${slot}`), 'opts');
    }
    const options = await jobs.exec();
    if (!options) throw new Error('Dataset sync job lookup failed');

    // 只有存在调度的项才有第二次查询结果。读失败保留单条错误，不能当作任务丢失覆盖原计划。
    let index = 0;
    return Promise.allSettled(
      slots.map(async ([error, slot]) => {
        if (error) throw error;
        if (!slot) return;
        const [jobError, raw] = options[index++];
        if (jobError) throw jobError;
        if (!raw) return;
        const { repeat } = Job.optsFromJSON(String(raw));
        return new Date(Number(slot) + (repeat?.offset ?? 0));
      })
    );
  }

  /** 仅旧库首次回填时查未完成的定时任务。按原周期识别已取走的本期，退避和重新排队也保留认领权。 */
  async getPendingScheduleIds(plans: Map<string, Date | undefined>) {
    const normalizedPlans = new Map<string, Date | undefined>();
    for (const [rawDatasetId, next] of plans) {
      const normalizedId = normalizeEntityId(String(rawDatasetId));
      const existing = normalizedPlans.get(normalizedId);
      if (!normalizedPlans.has(normalizedId) || (!existing && next)) {
        normalizedPlans.set(normalizedId, next);
      }
    }

    const pending = new Set<string>();
    const queue = this.getQueue();
    for (let start = 0; ; start += 100) {
      const ids = await queue.getRanges(
        ['active', 'wait', 'paused', 'prioritized', 'delayed'],
        start,
        start + 99,
        true
      );
      for (const id of ids) {
        const [kind, rawDatasetId, slot] = id.split(':');
        if (kind !== 'repeat' || !rawDatasetId) continue;
        const datasetId = normalizeEntityId(rawDatasetId);
        if (!normalizedPlans.has(datasetId)) continue;
        const next = normalizedPlans.get(datasetId);
        // BullMQ 的定时 ID 以周期起点结尾，实际时间还含 offset，不能直接拿两者比较。
        if (
          !next ||
          Number(slot) < Math.floor(next.getTime() / datasetSyncIntervalMs) * datasetSyncIntervalMs
        ) {
          pending.add(datasetId);
        }
      }
      if (ids.length < 100) return pending;
    }
  }

  /** 清理只需 ID，不再逐个读取调度详情。从后向前删除不影响尚未访问的下标。 */
  async *iterateSchedulerIds() {
    const queue = this.getQueue();
    const client = await queue.client;
    for (let end = await queue.getJobSchedulersCount(); end > 0; end -= 100) {
      yield await client.zrange(queue.keys.repeat, Math.max(0, end - 100), end - 1);
    }
  }

  /** 读取 dataset sync scheduler。 */
  getScheduler(datasetId: string) {
    return this.getQueue().getJobScheduler(normalizeEntityId(String(datasetId)));
  }

  /** 按规范业务 ID 删除 dataset sync scheduler。 */
  removeScheduler(datasetId: string) {
    return this.getQueue().removeJobScheduler(normalizeEntityId(String(datasetId)));
  }

  /** 按枚举得到的 BullMQ 物理调度键原样删除（供对账清理历史大写残留键，避免误删新建的小写调度）。 */
  removeSchedulerByKey(schedulerKey: string) {
    return this.getQueue().removeJobScheduler(String(schedulerKey));
  }
}

export const datasetSyncMQService = new DatasetSyncMQService();
