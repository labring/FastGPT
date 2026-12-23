import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetWorker,
  mockEnqueue,
  getScheduledTime,
  getPendingScheduleIds,
  getScheduledTimes,
  upsertScheduler,
  addJob,
  iterateSchedulerIds,
  removeSchedulerByKey,
  advanceAutoSync,
  iterateAutoSyncSchedules
} = vi.hoisted(() => ({
  getScheduledTime: vi.fn(),
  getPendingScheduleIds: vi.fn(),
  getScheduledTimes: vi.fn(),
  upsertScheduler: vi.fn(),
  addJob: vi.fn(),
  iterateSchedulerIds: vi.fn(),
  removeSchedulerByKey: vi.fn(),
  advanceAutoSync: vi.fn(),
  iterateAutoSyncSchedules: vi.fn(),
  mockGetWorker: vi.fn(),
  mockEnqueue: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (original) => ({
  ...(await original<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: () => ({ iterateAutoSyncSchedules, advanceAutoSync })
}));

vi.mock('@fastgpt/dal/redis/bullmq', () => ({
  SKIP_DATASET_SYNC: Symbol('skipped'),
  datasetSyncMQService: {
    getWorker: mockGetWorker,
    getScheduledTime,
    getPendingScheduleIds,
    getScheduledTimes,
    upsertScheduler,
    addJob,
    iterateSchedulerIds,
    removeSchedulerByKey
  }
}));

vi.mock('@fastgpt/service/core/dataset/datasetPermissionSync', () => ({
  enqueueDatasetPermissionSync: mockEnqueue
}));

import { SKIP_DATASET_SYNC } from '@fastgpt/dal/redis/bullmq';
import {
  type DatasetSyncJobData,
  getDatasetSyncWorker,
  reconcileDatasetSyncSchedulers
} from '@fastgpt/service/core/dataset/datasetSync';

/** 取出包装后的 processor；包装逻辑本身不依赖 BullMQ。 */
const getWrappedProcessor = () => {
  const wrapped = mockGetWorker.mock.calls[0][0] as (
    job: {
      data: DatasetSyncJobData;
      updateData?: (data: DatasetSyncJobData) => Promise<void>;
      repeatJobKey?: string;
      attemptsStarted?: number;
    },
    token?: string
  ) => Promise<unknown>;
  return wrapped;
};

describe('dataset sync scheduling and permission sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnqueue.mockResolvedValue(undefined);
    iterateSchedulerIds.mockImplementation(async function* () {});
    removeSchedulerByKey.mockResolvedValue(true);
  });

  it('skips disabled, rescheduled and concurrently advanced schedules', async () => {
    const processor = vi.fn();
    getDatasetSyncWorker(processor);
    const job = {
      data: { datasetId: 'dataset-1' },
      repeatJobKey: 'dataset-1',
      attemptsStarted: 1,
      updateData: vi.fn()
    };
    for (const plans of [
      [],
      [{ nextSyncAt: new Date(Date.now() + 60000) }],
      [{ nextSyncAt: new Date(0) }]
    ]) {
      iterateAutoSyncSchedules.mockReturnValueOnce(plans);
      advanceAutoSync.mockResolvedValue(false);
      await getWrappedProcessor()(job);
    }
    expect(advanceAutoSync).toHaveBeenCalledTimes(1);
    expect(processor).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('advances a due schedule on retry only if it was not already advanced', async () => {
    const processor = vi.fn();
    getDatasetSyncWorker(processor);
    const job = {
      data: { datasetId: 'dataset-1' },
      repeatJobKey: 'dataset-1',
      attemptsStarted: 2,
      updateData: vi.fn()
    };
    const next = new Date(Date.now() + 60000);
    getScheduledTime.mockResolvedValueOnce(next);
    iterateAutoSyncSchedules
      .mockReturnValueOnce([{ nextSyncAt: new Date(0) }])
      .mockReturnValueOnce([{ nextSyncAt: next }]);
    advanceAutoSync.mockResolvedValueOnce(true);
    await getWrappedProcessor()(job);
    const data = { ...job.data, scheduledFor: 0, advancedTo: next.getTime() };
    expect(job.updateData).toHaveBeenCalledWith(data);
    const retry = { ...job, data, attemptsStarted: 3 };
    await getWrappedProcessor()(retry);
    // 关闭再重开后，不论新计划是否已经到期，旧重试都不能接管它。
    for (const timestamp of [next.getTime() + 1000, Date.now() - 1000]) {
      iterateAutoSyncSchedules.mockReturnValueOnce([{ nextSyncAt: new Date(timestamp) }]);
      await getWrappedProcessor()(retry);
    }
    expect(advanceAutoSync).toHaveBeenCalledExactlyOnceWith({
      datasetId: 'dataset-1',
      expected: new Date(0),
      next
    });
    expect(processor).toHaveBeenCalledTimes(2);
  });

  it.each(['active', 'backoff'])('leaves the first claim to the %s legacy job', async (state) => {
    const processor = vi.fn();
    getDatasetSyncWorker(processor);
    const datasetId = 'legacy';
    const next = new Date(Date.now() + 60000);
    const job = { data: { datasetId }, repeatJobKey: datasetId, updateData: vi.fn() };
    iterateAutoSyncSchedules.mockReturnValue([{ _id: datasetId }]);
    if (state === 'backoff') {
      getScheduledTime.mockRejectedValueOnce(new Error('read failed'));
      await expect(getWrappedProcessor()(job)).rejects.toThrow('read failed');
    }
    getScheduledTimes.mockResolvedValueOnce([{ status: 'fulfilled', value: next }]);
    getPendingScheduleIds.mockResolvedValueOnce(new Set([datasetId]));
    await reconcileDatasetSyncSchedulers(vi.fn());
    expect(getPendingScheduleIds).toHaveBeenCalledWith(new Map([[datasetId, next]]));
    expect(advanceAutoSync).not.toHaveBeenCalled();
    expect(upsertScheduler).not.toHaveBeenCalled();

    getScheduledTime.mockResolvedValueOnce(next);
    advanceAutoSync.mockResolvedValueOnce(true);
    await getWrappedProcessor()(job);
    expect(processor).toHaveBeenCalledOnce();
    expect(advanceAutoSync).toHaveBeenCalledExactlyOnceWith({ datasetId, expected: null, next });
  });

  it('reads pending jobs only for legacy batches and only after looking up their schedules', async () => {
    const next = new Date(Date.now() + 60000);
    const rows = Array.from({ length: 201 }, (_, i) => ({
      _id: String(i),
      nextSyncAt: i < 100 ? undefined : next
    }));
    iterateAutoSyncSchedules.mockReturnValueOnce(rows);
    getScheduledTimes.mockImplementation(async (ids: string[]) =>
      ids.map((id) =>
        id === '1'
          ? { status: 'rejected', reason: new Error('read failed') }
          : { status: 'fulfilled', value: next }
      )
    );
    getPendingScheduleIds.mockResolvedValueOnce(new Set(['0']));
    advanceAutoSync.mockResolvedValue(true);
    await reconcileDatasetSyncSchedulers(vi.fn());
    expect(getScheduledTimes.mock.calls.map(([ids]) => ids.length)).toEqual([100, 100, 1]);
    expect(getScheduledTime).not.toHaveBeenCalled();
    expect(getPendingScheduleIds).toHaveBeenCalledTimes(1);
    expect(getScheduledTimes).toHaveBeenCalledBefore(getPendingScheduleIds);
    // 0 在途，1 读取失败，均不能回填；同批其余 98 条正常处理。
    expect(advanceAutoSync).toHaveBeenCalledTimes(98);
    expect(upsertScheduler).not.toHaveBeenCalled();
  });

  it('keeps the future scheduler if a worker advances Mongo during recovery', async () => {
    const next = new Date(Date.now() + 60000);
    const row = { _id: 'dataset-1', nextSyncAt: new Date(0) };
    iterateAutoSyncSchedules
      .mockReturnValueOnce([row])
      .mockReturnValueOnce([{ ...row, nextSyncAt: next }]);
    getScheduledTimes.mockResolvedValueOnce([{ status: 'fulfilled', value: next }]);
    await reconcileDatasetSyncSchedulers(vi.fn());
    expect(upsertScheduler).not.toHaveBeenCalled();
    expect(addJob).not.toHaveBeenCalled();
  });

  it('only catches up the missed period without overwriting the future scheduler', async () => {
    const next = new Date(Date.now() + 60000);
    const row = { _id: 'dataset-1', nextSyncAt: new Date(100) };
    iterateAutoSyncSchedules.mockReturnValueOnce([row]).mockReturnValueOnce([row]);
    getScheduledTimes.mockResolvedValueOnce([{ status: 'fulfilled', value: next }]);
    await reconcileDatasetSyncSchedulers(vi.fn());
    expect(upsertScheduler).not.toHaveBeenCalled();
    expect(addJob).toHaveBeenCalledExactlyOnceWith({ datasetId: row._id, scheduledFor: 100 });
    const processor = vi.fn();
    getDatasetSyncWorker(processor);
    iterateAutoSyncSchedules.mockReturnValueOnce([{ ...row, nextSyncAt: next }]);
    await expect(getWrappedProcessor()({ data: addJob.mock.calls[0][0] })).resolves.toBe(
      SKIP_DATASET_SYNC
    );
    expect(processor).not.toHaveBeenCalled();
  });

  it('enqueues a permission sync after a successful dataset sync', async () => {
    const processor = vi.fn().mockResolvedValue('done');
    getDatasetSyncWorker(processor);

    const job = { data: { datasetId: 'dataset-1' } };
    await expect(getWrappedProcessor()(job, 'token')).resolves.toBe('done');

    expect(processor).toHaveBeenCalledWith(job, 'token');
    expect(mockEnqueue).toHaveBeenCalledWith({ datasetId: 'dataset-1' });
  });

  it('enqueues after a failed sync and rethrows the original error', async () => {
    const error = new Error('sync failed');
    getDatasetSyncWorker(vi.fn().mockRejectedValue(error));

    await expect(getWrappedProcessor()({ data: { datasetId: 'dataset-1' } })).rejects.toBe(error);
    expect(mockEnqueue).toHaveBeenCalledWith({ datasetId: 'dataset-1' });
  });

  it('removes legacy uppercase scheduler physical keys without deleting active lowercase schedulers across enabled and disabled states', async () => {
    const datasetId = '65f000000000000000000b01';
    const upperKey = datasetId.toUpperCase();
    const future = new Date(Date.now() + 60_000);

    // 1. 启用状态：存在历史大写旧键，先补建小写调度，再仅按物理键删除大写旧键
    iterateAutoSyncSchedules.mockImplementationOnce(async function* () {
      yield { _id: datasetId, nextSyncAt: future };
    });
    getScheduledTimes.mockResolvedValueOnce([{ status: 'fulfilled', value: undefined }]);
    iterateAutoSyncSchedules.mockImplementationOnce(async function* () {
      yield { _id: datasetId, nextSyncAt: future };
    });
    iterateSchedulerIds.mockImplementationOnce(async function* () {
      yield [upperKey, datasetId];
    });
    iterateAutoSyncSchedules.mockImplementationOnce(async function* () {
      yield { _id: datasetId, nextSyncAt: future };
    });

    await reconcileDatasetSyncSchedulers(() => {});
    expect(upsertScheduler).toHaveBeenCalledWith({ datasetId }, future.getTime());
    expect(removeSchedulerByKey).toHaveBeenCalledTimes(1);
    expect(removeSchedulerByKey).toHaveBeenCalledWith(upperKey);

    // 2. 关闭状态：同步已关闭，枚举到历史大写旧键后按物理键原样清理
    removeSchedulerByKey.mockClear();
    iterateAutoSyncSchedules.mockImplementationOnce(async function* () {});
    iterateSchedulerIds.mockImplementationOnce(async function* () {
      yield [upperKey];
    });
    iterateAutoSyncSchedules.mockImplementationOnce(async function* () {});

    await reconcileDatasetSyncSchedulers(() => {});
    expect(removeSchedulerByKey).toHaveBeenCalledTimes(1);
    expect(removeSchedulerByKey).toHaveBeenCalledWith(upperKey);
  });
});
