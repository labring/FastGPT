import { bullMQ, type BullMQBinding } from '../binding';
import { removeSupersededFailedJobs } from '../failed-job-cleanup';
import { QueueNames } from '../names';
import { defaultWorkerOptions, fastRetryJobOptions } from '../options';
import type { Processor, Queue, Worker } from '../types';
import { DatasetStatusEnum, datasetSyncIntervalMs } from '@fastgpt/global/core/dataset/constants';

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
        const datasetId = String(job.data.datasetId);

        await removeSupersededFailedJobs({
          queue: this.getQueue(),
          job,
          match: (failedJob) => String(failedJob.data?.datasetId ?? '') === datasetId,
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
    const datasetId = String(data.datasetId);
    const id =
      data.scheduledFor === undefined ? datasetId : `catchup-${datasetId}-${data.scheduledFor}`;
    return this.getQueue().add(datasetId, data, { deduplication: { id } });
  }

  /** 将 BullMQ 状态转换为业务侧 dataset sync 状态。 */
  async getDatasetStatus(datasetId: string) {
    const queue = this.getQueue();
    const jobId = await queue.getDeduplicationJobId(datasetId);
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
    const datasetId = String(data.datasetId);

    return this.getQueue().upsertJobScheduler(
      datasetId,
      {
        every: datasetSyncIntervalMs,
        startDate: startDate ?? new Date().getTime() + datasetSyncIntervalMs
      },
      {
        name: datasetId,
        data
      }
    );
  }

  /** 每日调度的 next 是周期起点，真实执行时刻还包含当日偏移。仅有调度元数据也视为漏投。 */
  async getScheduledTime(datasetId: string) {
    const scheduler = await this.getScheduler(datasetId);
    if (!scheduler?.next) return;
    const job = await this.getQueue().getJob(`repeat:${datasetId}:${scheduler.next}`);
    if (!job) return;
    // timestamp 包含创建任务的耗时，用它反推会导致每轮都误判为调度漂移。
    return new Date(scheduler.next + (job.opts.repeat?.offset ?? 0));
  }

  /** 仅供旧库首次回填使用。手动同步没有 repeatJobKey，不占用每日计划。 */
  async hasActiveSchedule(datasetId: string) {
    const active = await this.getQueue().getActive(0, -1);
    return active.some((job) => job.repeatJobKey === datasetId);
  }

  /** 从后向前核对，删除当前页的多余项不影响尚未访问的下标。 */
  async *iterateSchedulerIds() {
    const queue = this.getQueue();
    for (let end = await queue.getJobSchedulersCount(); end > 0; end -= 100) {
      const page = await queue.getJobSchedulers(Math.max(0, end - 100), end - 1, true);
      yield page.map((item) => item.key);
    }
  }

  /** 读取 dataset sync scheduler。 */
  getScheduler(datasetId: string) {
    return this.getQueue().getJobScheduler(String(datasetId));
  }

  /** 删除 dataset sync scheduler。 */
  removeScheduler(datasetId: string) {
    return this.getQueue().removeJobScheduler(String(datasetId));
  }
}

export const datasetSyncMQService = new DatasetSyncMQService();
