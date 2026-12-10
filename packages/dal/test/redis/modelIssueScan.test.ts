import { DelayedError } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ModelIssueScanMQService,
  type ModelIssueScanData,
  type ModelIssueScanJobData,
  type ModelStatusChange
} from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { LeaseCache, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';
import { createBinding, getWrappedProcessor } from './bullmqTestHelpers';

const broken: ModelStatusChange = {
  modelId: 'model-a',
  modelScope: 'system',
  revision: 1,
  initialStatus: 'active',
  nextStatus: 'disabled'
};
const recovered: ModelStatusChange = {
  ...broken,
  revision: 2,
  initialStatus: 'disabled',
  nextStatus: 'active'
};
const hour = 3_600_000;
const openedAt = 1_000_000;
const dueAt = openedAt + hour;
const initialChange = {
  initialStatus: 'active',
  modelScope: 'system',
  wasActive: true,
  window: { firstRevision: 1, lastRevision: 1, nextStatus: 'disabled' }
} as const;
const initialJobData = {
  scope: 'system',
  deliveredRevision: 1,
  delta: { dueAt, changes: { 'model-a': initialChange } }
} satisfies ModelIssueScanJobData;

const makeJob = (data: ModelIssueScanJobData = initialJobData) => {
  const job = {
    id: 'job-1',
    deduplicationId: 'system',
    data,
    moveToDelayed: vi.fn().mockResolvedValue(undefined),
    updateData: vi.fn(async (data: ModelIssueScanJobData) => {
      job.data = data;
    })
  };
  return job;
};

const makeService = () => {
  const queue = {
    getDeduplicationJobId: vi.fn().mockResolvedValue(null),
    getJob: vi.fn().mockResolvedValue(undefined),
    add: vi.fn().mockResolvedValue({ id: 'job-2' }),
    removeDeduplicationKey: vi.fn().mockResolvedValue(1)
  };
  const binding = createBinding({ queue });
  const lease = { signal: new AbortController().signal, assertValid: vi.fn() };
  const leaseCache = new LeaseCache();
  const withLease = vi.spyOn(leaseCache, 'withLease').mockImplementation(({ fn }) => fn(lease));
  vi.spyOn(leaseCache, 'withConcurrency').mockImplementation(({ fn }) => fn(lease));

  const service = new ModelIssueScanMQService(binding, leaseCache);
  const acknowledge = vi.fn<(revision: number) => Promise<void>>().mockResolvedValue(undefined);
  const deliver = (revision: number, changes: readonly ModelStatusChange[]) =>
    service.deliverPending(
      { scope: 'system' },
      { load: async () => [{ revision, changes }], acknowledge }
    );

  return {
    queue,
    withLease,
    lease,
    service,
    deliver,
    acknowledge,
    binding
  };
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('model issue scan queue', () => {
  it('opens a one-hour fixed window and merges with the original state', async () => {
    vi.stubEnv('MODEL_ISSUE_SCAN_DELAY_MS', undefined);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    const { queue, deliver, acknowledge } = makeService();
    await deliver(1, [broken]);
    expect(queue.add).toHaveBeenCalledWith(QueueNames.modelIssueScan, initialJobData, {
      timestamp: openedAt,
      delay: hour,
      deduplication: { id: 'system' }
    });

    const job = makeJob();
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockResolvedValue(job);
    clock.mockReturnValue(openedAt + 5_000);
    await deliver(2, [
      { ...broken, revision: 2, initialStatus: 'disabled', nextStatus: 'upcoming_deprecation' },
      { ...broken, revision: 2, modelId: 'model-b', nextStatus: 'invalid' }
    ]);
    expect(job.updateData).toHaveBeenCalledWith({
      scope: 'system',
      deliveredRevision: 2,
      delta: {
        dueAt,
        changes: {
          'model-a': {
            ...initialChange,
            window: { firstRevision: 1, lastRevision: 2, nextStatus: 'upcoming_deprecation' }
          },
          'model-b': {
            ...initialChange,
            window: { firstRevision: 2, lastRevision: 2, nextStatus: 'invalid' }
          }
        }
      }
    });
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(acknowledge.mock.calls).toEqual([[1], [2]]);
  });

  it('cancels reverted delta entries and retains reconciliation at the same deadline', async () => {
    const { queue, deliver, acknowledge } = makeService();
    const job = makeJob({
      scope: 'system',
      deliveredRevision: 1,
      delta: { dueAt, changes: { 'model-a': initialChange, 'model-b': initialChange } }
    });
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockResolvedValue(job);

    await deliver(2, [recovered]);
    expect(job.data.delta?.changes).toEqual({ 'model-b': initialChange });
    await deliver(3, [{ ...recovered, modelId: 'model-b', revision: 3 }]);
    expect(job.data).toEqual({
      scope: 'system',
      deliveredRevision: 3,
      reconciliation: {
        dueAt,
        changes: {
          'model-a': expect.objectContaining({ initialStatus: 'active', wasActive: true }),
          'model-b': expect.objectContaining({ initialStatus: 'active', wasActive: true })
        }
      }
    });
    expect(queue.removeDeduplicationKey).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(acknowledge.mock.calls).toEqual([[2], [3]]);
  });

  it('merges into a BullMQ active job until the worker claims it', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(dueAt);
    const { queue, service, binding, deliver, acknowledge } = makeService();
    const job = makeJob();
    const workerSnapshot = makeJob();
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockResolvedValue(job);
    await deliver(2, [{ ...broken, modelId: 'model-b', revision: 2 }]);
    expect(queue.add).not.toHaveBeenCalled();
    expect(queue.removeDeduplicationKey).not.toHaveBeenCalled();

    const processor = vi.fn();
    const confirm = vi.fn(async (_scope: { scope: string }, revision: number) => {
      expect(queue.removeDeduplicationKey).not.toHaveBeenCalled();
      await acknowledge(revision);
    });
    service.getWorker(processor, confirm);
    await getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(workerSnapshot, 'token');
    expect(queue.removeDeduplicationKey).toHaveBeenCalledWith('system');
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ scope: 'system' }, 2);
    expect(processor).toHaveBeenCalledWith(
      {
        scope: 'system',
        changes: {
          'model-a': initialChange,
          'model-b': {
            ...initialChange,
            window: { ...initialChange.window, firstRevision: 2, lastRevision: 2 }
          }
        }
      },
      expect.any(Function)
    );
  });

  it('retries a failed reconciliation without scheduling the next window again', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(dueAt);
    const { queue, service, binding } = makeService();
    const reconciliation = { dueAt, changes: { 'model-a': initialChange } };
    const delta = { dueAt: dueAt + 5_000, changes: { 'model-b': initialChange } };
    const job = makeJob({ scope: 'system', reconciliation, delta, deliveredRevision: 3 });
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockResolvedValue(job);

    const error = new Error('Scan temporarily failed');
    const processor = vi
      .fn<(data: ModelIssueScanData) => Promise<void>>()
      .mockRejectedValueOnce(error);
    const confirm = vi.fn().mockResolvedValue(undefined);
    service.getWorker(processor, confirm);
    const process = getWrappedProcessor<ReturnType<typeof makeJob>>(binding);
    await expect(process(job, 'token')).rejects.toBe(error);
    expect(job.data).toEqual({ scope: 'system', reconciliation });
    expect(queue.add).toHaveBeenCalledWith(
      QueueNames.modelIssueScan,
      { scope: 'system', delta },
      { deduplication: { id: 'system' }, timestamp: dueAt, delay: 5_000 }
    );

    queue.getDeduplicationJobId.mockResolvedValue('job-2');
    await process(job, 'token');
    expect(queue.add).toHaveBeenCalledOnce();
    expect(queue.removeDeduplicationKey).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ scope: 'system' }, 3);
    expect(processor.mock.calls.map(([data]) => data.changes)).toEqual([
      reconciliation.changes,
      reconciliation.changes
    ]);
  });

  it('fences team and system work for team jobs that carry a system model', async () => {
    const { queue, service, binding, withLease, lease } = makeService();
    const data = {
      scope: 'team',
      teamId: 'team-a',
      changes: { 'model-c': { initialStatus: 'active', modelScope: 'system' } }
    } satisfies ModelIssueScanData;
    const { changes, ...scope } = data;
    const job = makeJob({ ...scope, delta: { dueAt, changes } });
    queue.getJob.mockResolvedValue(job);
    const processor = vi.fn(async (_data: ModelIssueScanData, assertActive: () => void) => {
      assertActive();
    });
    service.getWorker(processor);
    await getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(job, 'token');
    expect(withLease.mock.calls.map(([options]) => options.key)).toEqual([
      'model-issue-scan:run:team:team-a',
      'model-issue-scan:run:system'
    ]);
    expect(processor).toHaveBeenCalledWith(data, expect.any(Function));
    expect(lease.assertValid).toHaveBeenCalled();
  });

  it('reschedules a contending job without releasing its deduplication key', async () => {
    const { queue, service, binding, withLease } = makeService();
    withLease.mockRejectedValue(new RedisLeaseUnavailableError({ key: 'system', label: 'scan' }));
    const processor = vi.fn();
    const confirm = vi.fn().mockResolvedValue(undefined);
    service.getWorker(processor, confirm);
    vi.spyOn(Date, 'now').mockReturnValue(dueAt);
    const job = makeJob();
    const process = getWrappedProcessor<ReturnType<typeof makeJob>>(binding);
    await expect(process(job, 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(dueAt + 60_000, 'token');
    expect(queue.removeDeduplicationKey).not.toHaveBeenCalled();
    expect(processor).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
});
