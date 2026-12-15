import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetWorker,
  mockEnqueue,
  getScheduledTime,
  hasActiveSchedule,
  upsertScheduler,
  addJob,
  advanceAutoSync,
  iterateAutoSyncSchedules
} = vi.hoisted(() => ({
  getScheduledTime: vi.fn(),
  hasActiveSchedule: vi.fn(),
  upsertScheduler: vi.fn(),
  addJob: vi.fn(),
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
  datasetSyncMQService: {
    getWorker: mockGetWorker,
    getScheduledTime,
    hasActiveSchedule,
    upsertScheduler,
    addJob,
    iterateSchedulerIds: () => []
  }
}));

vi.mock('@fastgpt/service/core/dataset/datasetPermissionSync', () => ({
  enqueueDatasetPermissionSync: mockEnqueue
}));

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

  it('leaves the first claim to the active legacy job when BullMQ already scheduled tomorrow', async () => {
    const processor = vi.fn();
    getDatasetSyncWorker(processor);
    const datasetId = 'dataset-1';
    const next = new Date(Date.now() + 60000);
    const row: { _id: string; nextSyncAt?: Date } = { _id: datasetId };
    iterateAutoSyncSchedules.mockReturnValue([row]);
    advanceAutoSync.mockImplementation(async ({ next }) => {
      row.nextSyncAt = next;
      return true;
    });
    getScheduledTime.mockResolvedValue(next);
    hasActiveSchedule.mockResolvedValueOnce(true);
    await reconcileDatasetSyncSchedulers(vi.fn());
    expect(row.nextSyncAt).toBeUndefined();
    await getWrappedProcessor()({
      data: { datasetId },
      repeatJobKey: datasetId,
      updateData: vi.fn()
    });
    expect(row.nextSyncAt).toEqual(next);
    expect(processor).toHaveBeenCalledTimes(1);
    expect(upsertScheduler).not.toHaveBeenCalled();
  });

  it('keeps the future scheduler if a worker advances Mongo during recovery', async () => {
    const next = new Date(Date.now() + 60000);
    const row = { _id: 'dataset-1', nextSyncAt: new Date(0) };
    iterateAutoSyncSchedules
      .mockReturnValueOnce([row])
      .mockReturnValueOnce([{ ...row, nextSyncAt: next }]);
    getScheduledTime.mockResolvedValueOnce(next);
    await reconcileDatasetSyncSchedulers(vi.fn());
    expect(upsertScheduler).not.toHaveBeenCalled();
    expect(addJob).not.toHaveBeenCalled();
  });

  it('only catches up the missed period without overwriting the future scheduler', async () => {
    const next = new Date(Date.now() + 60000);
    const row = { _id: 'dataset-1', nextSyncAt: new Date(100) };
    iterateAutoSyncSchedules.mockReturnValueOnce([row]).mockReturnValueOnce([row]);
    getScheduledTime.mockResolvedValueOnce(next);
    await reconcileDatasetSyncSchedulers(vi.fn());
    expect(upsertScheduler).not.toHaveBeenCalled();
    expect(addJob).toHaveBeenCalledExactlyOnceWith({ datasetId: row._id, scheduledFor: 100 });
    const processor = vi.fn();
    getDatasetSyncWorker(processor);
    iterateAutoSyncSchedules.mockReturnValueOnce([{ ...row, nextSyncAt: next }]);
    await getWrappedProcessor()({ data: addJob.mock.calls[0][0] });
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
});
