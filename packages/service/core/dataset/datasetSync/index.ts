/**
 * Dataset sync 领域对 DAL 队列合同的薄入口。
 *
 * 队列、scheduler 和状态转换集中在 DAL `redis/bullmq/services/datasetSync`；app/pro 的
 * processor 仍留在各自领域目录，避免 DAL 依赖具体向量库和爬虫实现。
 */
export { datasetSyncMQService } from '@fastgpt/dal/redis/bullmq';
export type { DatasetSyncJobData } from '@fastgpt/dal/redis/bullmq';

import { injectRepo } from '@fastgpt/dal/db/container';
import type { DatasetSyncSchedule } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { getLogger, LogCategories } from '../../../common/logger';
import { datasetSyncIntervalMs } from '@fastgpt/global/core/dataset/constants';
import { recoverJobs } from '../../../common/system/mqRecovery';
import {
  datasetSyncMQService,
  SKIP_DATASET_SYNC,
  type DatasetSyncJobData
} from '@fastgpt/dal/redis/bullmq';
import { enqueueDatasetPermissionSync } from '../datasetPermissionSync';

export const addDatasetSyncJob = (data: DatasetSyncJobData) => datasetSyncMQService.addJob(data);
export const getDatasetSyncDatasetStatus = (datasetId: string) =>
  datasetSyncMQService.getDatasetStatus(datasetId);

/** 复用主库的启用条件，只读取指定知识库当前的计划。 */
async function readSyncPlan(datasetId: string) {
  const [plan] = await Array.fromAsync(
    injectRepo(DatasetRepoToken).iterateAutoSyncSchedules([datasetId])
  );
  return plan;
}

/**
 * 注册内容同步 worker，并在结束后补一轮文件权限同步。
 *
 * 权限同步的触发放在这一层而不是 processor 内：旧版 pro 的每日同步不会主动入队，
 * 按旧指针部署时由这里保证外部撤权仍能收敛。入队自身会校验 `permissionSync` 并吞掉错误；
 * 新版 pro 的重复入队由 datasetId 去重键吸收。
 */
export const getDatasetSyncWorker = (
  processor: Parameters<typeof datasetSyncMQService.getWorker>[0]
) =>
  datasetSyncMQService.getWorker(async (job, token) => {
    const { scheduledFor, advancedTo } = job.data;
    if (job.repeatJobKey || scheduledFor !== undefined) {
      const datasetId = String(job.data.datasetId);
      const plan = await readSyncPlan(datasetId);
      if (!plan) return SKIP_DATASET_SYNC;
      const now = Date.now();
      const due = plan.nextSyncAt?.getTime();
      if (due !== undefined && due > now) {
        // 仅允许推进过当前计划的任务重试。关闭再开启会产生新的计划时间。
        if (advancedTo !== due) return SKIP_DATASET_SYNC;
      } else {
        if (scheduledFor !== undefined && scheduledFor !== due) return SKIP_DATASET_SYNC;
        const scheduled = await datasetSyncMQService.getScheduledTime(datasetId);
        const next =
          scheduled && scheduled.getTime() > now
            ? scheduled
            : new Date(now + datasetSyncIntervalMs);
        // 先记到当前 Job，再推进 Mongo，避免推进后进程退出导致同一轮无法重试。
        await job.updateData({ ...job.data, scheduledFor: due, advancedTo: next.getTime() });
        const advanced = await injectRepo(DatasetRepoToken).advanceAutoSync({
          datasetId,
          expected: plan.nextSyncAt ?? null,
          next
        });
        if (!advanced) return SKIP_DATASET_SYNC;
      }
    }
    try {
      return await processor(job, token);
    } finally {
      await enqueueDatasetPermissionSync({ datasetId: String(job.data.datasetId) });
    }
  });
export const getDatasetSyncJobScheduler = (datasetId: string) =>
  datasetSyncMQService.getScheduler(datasetId);
export const removeDatasetSyncJobScheduler = (datasetId: string) =>
  datasetSyncMQService.removeScheduler(datasetId);

const logger = getLogger(LogCategories.MODULE.DATASET);

/** 首次启用、关闭均在事务提交后按主库最新值对齐。Redis 故障交给统一补建重试。 */
export async function refreshDatasetSyncSchedule(datasetId: string) {
  try {
    const plan = await readSyncPlan(datasetId);
    if (!plan) await datasetSyncMQService.removeScheduler(datasetId);
    else await datasetSyncMQService.upsertScheduler({ datasetId }, plan.nextSyncAt?.getTime());
  } catch (error) {
    logger.error('Failed to refresh dataset sync schedule', { datasetId, error });
  }
}

/** 启用的计划按 Mongo 时间补齐；漏跑多天只创建一次立即可执行的调度。 */
export async function reconcileDatasetSyncSchedulers(assertValid: () => void) {
  const repo = injectRepo(DatasetRepoToken);
  // 先读整批调度，再查在途任务。若 BullMQ 已预排明天，仍让本期 Worker 首次推进旧库计划。
  async function* readBatch(batch: DatasetSyncSchedule[]) {
    assertValid();
    const times = await datasetSyncMQService.getScheduledTimes(batch.map((row) => row._id));
    const legacy = new Map<string, Date | undefined>();
    for (const [i, row] of batch.entries()) {
      const result = times[i];
      if (!row.nextSyncAt && result.status === 'fulfilled') legacy.set(row._id, result.value);
    }
    const pending = legacy.size
      ? await datasetSyncMQService.getPendingScheduleIds(legacy)
      : undefined;
    for (const [i, row] of batch.entries()) {
      if (!pending?.has(row._id)) yield { ...row, result: times[i] };
    }
  }

  async function* schedules() {
    let batch: DatasetSyncSchedule[] = [];
    for await (const row of repo.iterateAutoSyncSchedules()) {
      batch.push(row);
      if (batch.length === 100) {
        yield* readBatch(batch);
        batch = [];
      }
    }
    if (batch.length) yield* readBatch(batch);
  }

  await recoverJobs({
    rows: schedules(),
    assertValid,
    enqueue: async ({ _id: datasetId, nextSyncAt, result }) => {
      if (result.status === 'rejected') throw result.reason;
      const scheduled = result.value;
      // 老版本没有保存时间。保留现有调度；两侧都没有时间时从下一周期开始。
      if (!nextSyncAt) {
        nextSyncAt = scheduled ?? new Date(Date.now() + datasetSyncIntervalMs);
        if (!(await repo.advanceAutoSync({ datasetId, expected: null, next: nextSyncAt }))) return;
      }
      const now = Date.now();
      if (
        scheduled &&
        (scheduled.getTime() === nextSyncAt.getTime() ||
          (scheduled.getTime() <= now && nextSyncAt.getTime() <= now))
      )
        return;
      // 扫描到投递之间，Worker 可能已推进计划，用户也可能已关闭或重设同步。
      const current = await readSyncPlan(datasetId);
      if (current?.nextSyncAt?.getTime() !== nextSyncAt.getTime()) return;
      assertValid();
      if (scheduled && nextSyncAt.getTime() <= now) {
        // BullMQ 在 Worker 执行前就安排下一期。只补本期，由 Mongo 条件更新决定谁执行。
        await datasetSyncMQService.addJob({ datasetId, scheduledFor: nextSyncAt.getTime() });
        return;
      }
      await datasetSyncMQService.upsertScheduler({ datasetId }, nextSyncAt.getTime());
    }
  });

  for await (const ids of datasetSyncMQService.iterateSchedulerIds()) {
    assertValid();
    const stale = new Set(ids);
    for await (const row of repo.iterateAutoSyncSchedules(ids)) stale.delete(row._id);
    for (const schedulerKey of stale) {
      assertValid();
      await datasetSyncMQService.removeSchedulerByKey(schedulerKey);
    }
  }
}
