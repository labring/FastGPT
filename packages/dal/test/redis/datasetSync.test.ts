import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  DatasetSyncMQService,
  SKIP_DATASET_SYNC,
  type DatasetSyncJobData
} from '@fastgpt/dal/redis/bullmq/services/datasetSync';
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';
import {
  createBinding as createBullMQBinding,
  getWrappedProcessor as getWrappedBullMQProcessor,
  type QueueStub
} from './bullmqTestHelpers';

const createBinding = (queue: QueueStub) => createBullMQBinding({ queue });

type FakeJob = {
  id: string;
  name: string;
  data: DatasetSyncJobData;
  remove: Mock<() => Promise<void>>;
};

const getWrappedProcessor = (binding: ReturnType<typeof createBinding>) =>
  getWrappedBullMQProcessor<FakeJob>(binding);

const createJob = (overrides: Partial<FakeJob> = {}): FakeJob => ({
  id: '10',
  name: 'dataset-1',
  data: { datasetId: 'dataset-1' },
  remove: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  ...overrides
});

const createFailedJob = ({
  id,
  name,
  datasetId
}: {
  id: string;
  name: string;
  datasetId: string;
}) => ({
  id,
  name,
  data: { datasetId },
  remove: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
});

describe('DatasetSyncMQService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers the worker with a processor wrapper and single local concurrency', () => {
    const binding = createBinding({});
    const processor = vi.fn();
    new DatasetSyncMQService(binding).getWorker(processor);

    const [[name, wrappedProcessor, opts]] = binding.getWorkerSpy.mock.calls;

    expect(name).toBe(QueueNames.datasetSync);
    expect(wrappedProcessor).not.toBe(processor);
    expect(typeof wrappedProcessor).toBe('function');
    expect(opts).toMatchObject({ concurrency: 1 });
  });

  it('runs the processor, then clears older failures of the same dataset', async () => {
    const sameDataset = createFailedJob({ id: '8', name: 'dataset-1', datasetId: 'dataset-1' });
    const otherDataset = createFailedJob({ id: '9', name: 'dataset-2', datasetId: 'dataset-2' });
    const newer = createFailedJob({ id: '11', name: 'dataset-1', datasetId: 'dataset-1' });
    const queue = {
      getFailedCount: vi.fn().mockResolvedValue(3),
      getFailed: vi.fn().mockResolvedValue([sameDataset, otherDataset, newer])
    };
    const binding = createBinding(queue);
    const processor = vi.fn().mockResolvedValue('done');
    new DatasetSyncMQService(binding).getWorker(processor);

    const job = createJob();
    await expect(getWrappedProcessor(binding)(job, 'token')).resolves.toBe('done');

    expect(processor).toHaveBeenCalledWith(job, 'token');
    expect(queue.getFailed).toHaveBeenCalledWith(0, 2);
    expect(sameDataset.remove).toHaveBeenCalledTimes(1);
    expect(otherDataset.remove).not.toHaveBeenCalled();
    expect(newer.remove).not.toHaveBeenCalled();
  });

  it('keeps previous failures when a stale catch-up skips the business processor', async () => {
    const queue = {
      getFailedCount: vi.fn().mockResolvedValue(1),
      getFailed: vi.fn().mockResolvedValue([])
    };
    const binding = createBinding(queue);
    new DatasetSyncMQService(binding).getWorker(vi.fn().mockResolvedValue(SKIP_DATASET_SYNC));

    await expect(
      getWrappedProcessor(binding)(createJob({ data: { datasetId: 'dataset-1', scheduledFor: 1 } }))
    ).resolves.toBeUndefined();
    expect(queue.getFailedCount).not.toHaveBeenCalled();
  });

  it('does not clean failed jobs when the processor throws', async () => {
    const queue = { getFailedCount: vi.fn(), getFailed: vi.fn() };
    const binding = createBinding(queue);
    new DatasetSyncMQService(binding).getWorker(vi.fn().mockRejectedValue(new Error('boom')));

    await expect(getWrappedProcessor(binding)(createJob(), 'token')).rejects.toThrow('boom');
    expect(queue.getFailedCount).not.toHaveBeenCalled();
  });

  it('skips the failed scan when there is no failure', async () => {
    const queue = { getFailedCount: vi.fn().mockResolvedValue(0), getFailed: vi.fn() };
    const binding = createBinding(queue);
    new DatasetSyncMQService(binding).getWorker(vi.fn().mockResolvedValue('done'));

    await expect(getWrappedProcessor(binding)(createJob(), 'token')).resolves.toBe('done');
    expect(queue.getFailed).not.toHaveBeenCalled();
  });

  it('caps the failed scan at 1000 records', async () => {
    const queue = {
      getFailedCount: vi.fn().mockResolvedValue(10_000),
      getFailed: vi.fn().mockResolvedValue([])
    };
    const binding = createBinding(queue);
    new DatasetSyncMQService(binding).getWorker(vi.fn().mockResolvedValue('done'));

    await getWrappedProcessor(binding)(createJob(), 'token');
    expect(queue.getFailed).toHaveBeenCalledWith(0, 999);
  });

  it('keeps the job successful when a failed record cannot be removed', async () => {
    const failed = createFailedJob({ id: '8', name: 'dataset-1', datasetId: 'dataset-1' });
    failed.remove.mockRejectedValueOnce(new Error('redis down'));
    const queue = {
      getFailedCount: vi.fn().mockResolvedValue(1),
      getFailed: vi.fn().mockResolvedValue([failed])
    };
    const binding = createBinding(queue);
    new DatasetSyncMQService(binding).getWorker(vi.fn().mockResolvedValue('done'));

    await expect(getWrappedProcessor(binding)(createJob(), 'token')).resolves.toBe('done');
    expect(binding.logger.warn).toHaveBeenCalledWith(
      '[datasetSync] remove failed job failed',
      expect.objectContaining({ datasetId: 'dataset-1', jobId: '8' })
    );
  });

  it('keeps the job successful when the failed scan throws', async () => {
    const queue = {
      getFailedCount: vi.fn().mockRejectedValue(new Error('redis down')),
      getFailed: vi.fn()
    };
    const binding = createBinding(queue);
    new DatasetSyncMQService(binding).getWorker(vi.fn().mockResolvedValue('done'));

    await expect(getWrappedProcessor(binding)(createJob(), 'token')).resolves.toBe('done');
    expect(binding.logger.warn).toHaveBeenCalledWith(
      '[datasetSync] remove failed jobs failed',
      expect.objectContaining({ datasetId: 'dataset-1', jobId: '10' })
    );
  });

  it('matches legacy uppercase 24-hex repeat jobs in getPendingScheduleIds while preserving non-hex case', async () => {
    const lowerId = '65f000000000000000000b01';
    const upperId = lowerId.toUpperCase();
    const upperPlanId = '65F000000000000000000B02';
    const lowerPlanId = upperPlanId.toLowerCase();
    const queue = {
      getRanges: vi
        .fn()
        .mockResolvedValueOnce([
          `repeat:${upperId}:1000`,
          `repeat:${lowerPlanId}:1000`,
          'repeat:Legacy-NonHex:1000',
          'repeat:legacy-nonhex:1000'
        ])
    };
    const service = new DatasetSyncMQService(createBinding(queue));

    const pending = await service.getPendingScheduleIds(
      new Map<string, Date | undefined>([
        [lowerId, undefined],
        [upperPlanId, undefined],
        ['Legacy-NonHex', undefined]
      ])
    );

    expect(pending).toEqual(new Set([lowerId, lowerPlanId, 'Legacy-NonHex']));
    expect(pending.has('legacy-nonhex')).toBe(false);
  });
});
