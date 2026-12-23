import { DelayedError } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ModelIssueScanMQService,
  getModelIssueScanTiming,
  type ModelIssueScanData,
  type ModelIssueScanJobData,
  type ModelStatusChange
} from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import type { PendingModelIssueScan } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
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
  delta: { revisions: [1], dueAt, changes: { 'model-a': initialChange } }
} satisfies ModelIssueScanJobData;

const makeJob = (data: ModelIssueScanJobData = initialJobData, attemptsMade = 0) => {
  const job = {
    id: 'job-1',
    deduplicationId: 'system',
    data,
    attemptsMade,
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
  const withConcurrency = vi
    .spyOn(leaseCache, 'withConcurrency')
    .mockImplementation(({ fn }) => fn(lease));

  const service = new ModelIssueScanMQService(binding, leaseCache);
  const acknowledge = vi
    .fn<(revisions: readonly number[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const load = vi.fn().mockResolvedValue([]);
  const getOutbox = vi.fn(() => ({ load, acknowledge }));
  const deliver = (revision: number, changes: readonly ModelStatusChange[]) =>
    service.deliverPending(
      { scope: 'system' },
      {
        load: async () => [{ revision, ...getModelIssueScanTiming(), changes }]
      }
    );

  return {
    queue,
    withLease,
    withConcurrency,
    lease,
    service,
    deliver,
    acknowledge,
    getOutbox,
    binding
  };
};

type InMemoryJobState = 'waiting' | 'active' | 'failed' | 'completed';

type QueueAddOptions = {
  jobId?: string;
  deduplication?: { id: string };
  [key: string]: unknown;
};

const createRevisionChange = (revision: number): ModelStatusChange => ({
  modelId: `model-${revision}`,
  modelScope: 'system',
  revision,
  initialStatus: 'active',
  nextStatus: 'disabled'
});

const createInMemoryJob = ({ id, data }: { id: string; data: ModelIssueScanJobData }) => {
  const job = {
    id,
    deduplicationId: 'system',
    data,
    attemptsMade: 0,
    state: 'waiting' as InMemoryJobState,
    getState: vi.fn(),
    retry: vi.fn(),
    moveToDelayed: vi.fn().mockResolvedValue(undefined),
    updateData: vi.fn(async (next: ModelIssueScanJobData) => {
      job.data = next;
    })
  };
  job.getState.mockImplementation(async () => job.state);
  job.retry.mockImplementation(async () => {
    job.state = 'waiting';
  });
  return job;
};

/** 内存队列桩：按 jobId 与 deduplicationId 记录等待/活动任务，供真实 deliverPending + Worker 交错回归。 */
const createInMemoryQueueFixture = () => {
  const jobs = new Map<string, ReturnType<typeof createInMemoryJob>>();
  const deduplication = new Map<string, string>();
  const added: Array<{ data: ModelIssueScanJobData; options: QueueAddOptions }> = [];
  const queue = {
    getDeduplicationJobId: vi.fn(),
    getJob: vi.fn(),
    add: vi.fn(),
    removeDeduplicationKey: vi.fn()
  };
  queue.getDeduplicationJobId.mockImplementation(async (dedupId: string) => {
    const jobId = deduplication.get(dedupId);
    return jobId !== undefined && jobs.has(jobId) ? jobId : null;
  });
  queue.getJob.mockImplementation(async (jobId: string) => jobs.get(jobId));
  queue.removeDeduplicationKey.mockImplementation(async (dedupId: string) =>
    deduplication.delete(dedupId) ? 1 : 0
  );
  queue.add.mockImplementation(
    async (_name: string, data: ModelIssueScanJobData, options?: QueueAddOptions) => {
      const jobId = options?.jobId ?? `auto-${jobs.size + 1}`;
      const existing = jobs.get(jobId);
      if (existing) return existing;
      const dedupId = options?.deduplication?.id;
      if (dedupId !== undefined) {
        const pendingId = deduplication.get(dedupId);
        const pending = pendingId ? jobs.get(pendingId) : undefined;
        if (pending) return pending;
      }
      const job = createInMemoryJob({ id: jobId, data });
      jobs.set(jobId, job);
      if (dedupId !== undefined) deduplication.set(dedupId, jobId);
      added.push({ data, options: options ?? {} });
      return job;
    }
  );
  return { queue, jobs, deduplication, added };
};

const createInterleavingScanFixture = () => {
  const queueState = createInMemoryQueueFixture();
  const binding = createBinding({ queue: queueState.queue });
  const lease = { signal: new AbortController().signal, assertValid: vi.fn() };
  const leaseCache = new LeaseCache();
  vi.spyOn(leaseCache, 'withLease').mockImplementation(({ fn }) => fn(lease));
  vi.spyOn(leaseCache, 'withConcurrency').mockImplementation(({ fn }) => fn(lease));
  const service = new ModelIssueScanMQService(binding, leaseCache);
  return { ...queueState, binding, lease, service };
};

const createRevisionOutbox = (revisionCount: number) => {
  const timing = getModelIssueScanTiming();
  const pending = new Map<number, PendingModelIssueScan>();
  for (let revision = 1; revision <= revisionCount; revision += 1) {
    pending.set(revision, {
      revision,
      ...timing,
      changes: [createRevisionChange(revision)]
    });
  }
  const load = vi.fn(async () =>
    Array.from(pending.values()).sort((left, right) => left.revision - right.revision)
  );
  const acknowledge = vi.fn(async (revisions: readonly number[]) => {
    for (const revision of revisions) pending.delete(revision);
  });
  return { pending, outbox: { load, acknowledge }, acknowledge };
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
      jobId: 'scan-system-1',
      timestamp: openedAt,
      delay: hour,
      deduplication: { id: 'system' }
    });

    const job = makeJob();
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockImplementation(async (id) => (id === job.id ? job : undefined));
    clock.mockReturnValue(openedAt + 5_000);
    await deliver(2, [
      { ...broken, revision: 2, initialStatus: 'disabled', nextStatus: 'upcoming_deprecation' },
      { ...broken, revision: 2, modelId: 'model-b', nextStatus: 'invalid' }
    ]);
    expect(job.updateData).toHaveBeenCalledWith({
      scope: 'system',
      delta: {
        revisions: [1, 2],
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
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('restores legacy work immediately after clearing a stale key and preserves the next deadline', async () => {
    const { queue, service } = makeService();
    vi.spyOn(Date, 'now').mockReturnValue(openedAt + 5000);
    queue.getDeduplicationJobId.mockResolvedValue('lost');
    await service.deliverPending(
      { scope: 'system' },
      {
        load: async () => [
          { revision: 1, changes: [broken] },
          { revision: 2, createdAt: openedAt, dueAt, changes: [recovered] }
        ]
      }
    );
    expect(queue.removeDeduplicationKey).toHaveBeenCalledWith('system');
    expect(queue.add.mock.calls.map(([, , options]) => options.delay)).toEqual([0, hour - 5000]);
  });

  it('cancels reverted delta entries and retains reconciliation at the same deadline', async () => {
    const { queue, deliver, acknowledge } = makeService();
    const job = makeJob({
      scope: 'system',
      delta: {
        revisions: [1],
        dueAt,
        changes: { 'model-a': initialChange, 'model-b': initialChange }
      }
    });
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockImplementation(async (id) => (id === job.id ? job : undefined));

    await deliver(2, [recovered]);
    expect(job.data.delta?.changes).toEqual({ 'model-b': initialChange });
    await deliver(3, [{ ...recovered, modelId: 'model-b', revision: 3 }]);
    expect(job.data).toEqual({
      scope: 'system',
      reconciliation: {
        revisions: [1, 2, 3],
        dueAt,
        changes: {
          'model-a': expect.objectContaining({ initialStatus: 'active', wasActive: true }),
          'model-b': expect.objectContaining({ initialStatus: 'active', wasActive: true })
        }
      }
    });
    expect(queue.removeDeduplicationKey).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('merges into a BullMQ active job until the worker claims it', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(dueAt);
    const { queue, service, binding, deliver, acknowledge, getOutbox } = makeService();
    const job = makeJob();
    const workerSnapshot = makeJob();
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockImplementation(async (id) => (id === job.id ? job : undefined));
    await deliver(2, [{ ...broken, modelId: 'model-b', revision: 2 }]);
    expect(queue.add).not.toHaveBeenCalled();
    expect(queue.removeDeduplicationKey).not.toHaveBeenCalled();

    const processor = vi.fn();
    service.getWorker(processor, getOutbox);
    await getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(workerSnapshot, 'token');
    expect(queue.removeDeduplicationKey).toHaveBeenCalledWith('system');
    expect(getOutbox).toHaveBeenCalledExactlyOnceWith({ scope: 'system' });
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith([1, 2]);
    expect(processor).toHaveBeenCalledBefore(acknowledge);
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
    const { queue, service, binding, acknowledge, getOutbox } = makeService();
    const reconciliation = { revisions: [1, 2], dueAt, changes: { 'model-a': initialChange } };
    const delta = { revisions: [3], dueAt: dueAt + 5_000, changes: { 'model-b': initialChange } };
    const job = makeJob({ scope: 'system', reconciliation, delta });
    queue.getDeduplicationJobId.mockResolvedValue(job.id);
    queue.getJob.mockImplementation(async (id) => (id === job.id ? job : undefined));

    const error = new Error('Scan temporarily failed');
    const processor = vi
      .fn<(data: ModelIssueScanData) => Promise<void>>()
      .mockRejectedValueOnce(error);
    service.getWorker(processor, getOutbox);
    const process = getWrappedProcessor<ReturnType<typeof makeJob>>(binding);
    await expect(process(job, 'token')).rejects.toBe(error);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(job.data).toEqual({ scope: 'system', reconciliation });
    expect(queue.add).toHaveBeenCalledWith(
      QueueNames.modelIssueScan,
      { scope: 'system', delta },
      { jobId: 'scan-system-3', deduplication: { id: 'system' }, timestamp: dueAt, delay: 5_000 }
    );

    queue.getDeduplicationJobId.mockResolvedValue('job-2');
    await process(job, 'token');
    expect(queue.add).toHaveBeenCalledOnce();
    expect(queue.removeDeduplicationKey).toHaveBeenCalledOnce();
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith([1, 2]);
    expect(processor.mock.calls.map(([data]) => data.changes)).toEqual([
      reconciliation.changes,
      reconciliation.changes
    ]);
  });

  it('retains the original legacy payload without acknowledging an unknown range', async () => {
    const { queue, service, binding, getOutbox, acknowledge } = makeService();
    const job = makeJob({
      scope: 'system',
      deliveredRevision: 7,
      delta: { dueAt, changes: { 'model-a': initialChange } }
    });
    queue.getJob.mockResolvedValue(job);
    const processor = vi.fn();
    service.getWorker(processor, getOutbox);
    await getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(job, 'token');
    expect(processor).toHaveBeenCalledWith(
      { scope: 'system', changes: { 'model-a': initialChange } },
      expect.any(Function)
    );
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('fences team and system work for team jobs that carry a system model', async () => {
    const { queue, service, binding, withLease, lease, getOutbox, acknowledge } = makeService();
    const data = {
      scope: 'team',
      teamId: 'team-a',
      changes: { 'model-c': { initialStatus: 'active', modelScope: 'system' } }
    } satisfies ModelIssueScanData;
    const { changes, ...scope } = data;
    const job = makeJob({ ...scope, delta: { dueAt, changes } });
    queue.getJob.mockImplementation(async (id) => (id === job.id ? job : undefined));
    const processor = vi.fn(async (_data: ModelIssueScanData, assertActive: () => void) => {
      assertActive();
    });
    service.getWorker(processor, getOutbox);
    await getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(job, 'token');
    expect(withLease.mock.calls.map(([options]) => options.key)).toEqual([
      'model-issue-scan:run:team:team-a',
      'model-issue-scan:run:system'
    ]);
    expect(processor).toHaveBeenCalledWith(data, expect.any(Function));
    expect(acknowledge).not.toHaveBeenCalled();
    expect(lease.assertValid).toHaveBeenCalled();
  });

  it('leaves the batch pending when the run lease is lost during scanning', async () => {
    const { queue, service, binding, lease, getOutbox, acknowledge } = makeService();
    const job = makeJob();
    queue.getJob.mockResolvedValue(job);
    service.getWorker(async () => {
      lease.assertValid.mockImplementation(() => {
        throw new Error('Lease lost');
      });
    }, getOutbox);
    await expect(
      getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(job, 'token')
    ).rejects.toThrow('Lease lost');
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('reschedules a contending job without releasing its deduplication key', async () => {
    const { queue, service, binding, withLease, getOutbox, acknowledge } = makeService();
    withLease.mockRejectedValue(new RedisLeaseUnavailableError({ key: 'system', label: 'scan' }));
    const processor = vi.fn();
    service.getWorker(processor, getOutbox);
    vi.spyOn(Date, 'now').mockReturnValue(dueAt);
    const job = makeJob();
    const process = getWrappedProcessor<ReturnType<typeof makeJob>>(binding);
    await expect(process(job, 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(dueAt + 60_000, 'token');
    expect(queue.removeDeduplicationKey).not.toHaveBeenCalled();
    expect(processor).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('acknowledges scanned revisions in bounded batches without touching concurrent additions', async () => {
    const { queue, service, binding } = makeService();
    const pending = new Map<number, PendingModelIssueScan>();
    for (let revision = 1; revision <= 802; revision++) {
      pending.set(revision, { revision, changes: [] });
    }
    const acknowledged: number[][] = [];
    const outbox = {
      load: vi.fn(async () => Array.from(pending.values())),
      acknowledge: vi.fn(async (revisions: readonly number[]) => {
        acknowledged.push([...revisions]);
        for (const revision of revisions) {
          pending.delete(revision);
        }
      })
    };
    const revisions = Array.from({ length: 801 }, (_, index) => index + 1);
    const job = makeJob({
      scope: 'system',
      delta: { dueAt, changes: {}, revisions }
    });
    queue.getJob.mockResolvedValue(job);
    const processor = vi.fn(async () => undefined);
    service.getWorker(processor, () => outbox);

    await getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(job, 'token');

    expect(processor).toHaveBeenCalledTimes(1);
    expect(acknowledged.map((chunk) => [chunk.length, chunk[0], chunk.at(-1)])).toEqual([
      [400, 402, 801],
      [400, 2, 401],
      [1, 1, 1]
    ]);
    expect(Array.from(pending.keys())).toEqual([802]);
  });

  it('retries remaining acknowledgement batches after lease loss between chunks', async () => {
    const { queue, service, binding, lease } = makeService();
    const pending = new Map<number, PendingModelIssueScan>();
    for (let revision = 1; revision <= 801; revision++) {
      pending.set(revision, { revision, changes: [] });
    }
    const revisions = Array.from({ length: 801 }, (_, index) => index + 1);
    const acknowledged: number[][] = [];
    let leaseLost = false;
    lease.assertValid.mockImplementation(() => {
      if (leaseLost) throw new Error('Lease lost');
    });
    const outbox = {
      load: vi.fn(async () => Array.from(pending.values())),
      acknowledge: vi.fn(async (chunk: readonly number[]) => {
        acknowledged.push([...chunk]);
        for (const revision of chunk) {
          pending.delete(revision);
        }
        if (acknowledged.length === 1) {
          leaseLost = true;
        }
      })
    };
    const job = makeJob({
      scope: 'system',
      delta: { dueAt, changes: {}, revisions }
    });
    queue.getJob.mockResolvedValue(job);
    const processor = vi.fn(async () => undefined);
    service.getWorker(processor, () => outbox);
    const process = getWrappedProcessor<ReturnType<typeof makeJob>>(binding);

    await expect(process(job, 'token')).rejects.toThrow('Lease lost');
    expect(processor).toHaveBeenCalledTimes(1);
    expect(acknowledged).toEqual([revisions.slice(401)]);
    expect(Array.from(pending.keys())).toEqual(revisions.slice(0, 401));
    expect(outbox.load).not.toHaveBeenCalled();

    leaseLost = false;
    job.attemptsMade = 1;
    await process(job, 'token');
    expect(processor).toHaveBeenCalledTimes(2);
    expect(outbox.load).toHaveBeenCalledTimes(1);
    expect(acknowledged).toEqual([
      revisions.slice(401),
      revisions.slice(401),
      revisions.slice(1, 401),
      revisions.slice(0, 1)
    ]);
    expect(Array.from(pending.keys())).toEqual([]);
  });

  it.each([400, 401])(
    'does not dispatch a duplicate tail scan when backfill runs after the first acknowledgement batch (%i revisions)',
    async (revisionCount) => {
      const { jobs, added, binding, service } = createInterleavingScanFixture();
      const { pending, outbox, acknowledge } = createRevisionOutbox(revisionCount);
      await service.deliverPending({ scope: 'system' }, outbox);
      expect(added).toHaveLength(1);
      const job = jobs.get('scan-system-1');
      if (!job) throw new Error('Expected initial scan job');

      let ackBatches = 0;
      acknowledge.mockImplementation(async (revisions) => {
        for (const revision of revisions) pending.delete(revision);
        ackBatches += 1;
        if (ackBatches === 1) {
          // 模拟首批确认后、后续批次确认前，定时补建扫描当前剩余待办。
          await service.deliverPending({ scope: 'system' }, outbox);
        }
      });

      const scannedPayloads: string[][] = [];
      const processor = vi.fn(async (data: ModelIssueScanData) => {
        scannedPayloads.push(Object.keys(data.changes));
      });
      service.getWorker(processor, () => outbox);
      const processJob = getWrappedProcessor<ReturnType<typeof createInMemoryJob>>(binding);
      job.state = 'active';
      await processJob(job, 'token');
      job.state = 'completed';

      // 若补建误投递了尾批新任务，继续执行内存队列中残留任务以暴露重复扫描。
      for (const queued of jobs.values()) {
        if (queued.state !== 'waiting') continue;
        queued.state = 'active';
        await processJob(queued, 'token');
        queued.state = 'completed';
      }

      expect(scannedPayloads).toHaveLength(1);
      expect(scannedPayloads[0]).toHaveLength(revisionCount);
      expect(new Set(scannedPayloads[0]).size).toBe(revisionCount);
      expect(scannedPayloads[0]).toContain(`model-${revisionCount}`);
      expect(processor).toHaveBeenCalledTimes(1);
      expect(added).toHaveLength(1);
      expect(jobs.size).toBe(1);
      expect(Array.from(pending.keys())).toEqual([]);
    }
  );

  it('recovers the claimed job instead of dispatching a duplicate tail job when the first acknowledgement batch is interrupted', async () => {
    const { jobs, added, binding, lease, service } = createInterleavingScanFixture();
    const { pending, outbox, acknowledge } = createRevisionOutbox(401);
    await service.deliverPending({ scope: 'system' }, outbox);
    expect(added).toHaveLength(1);
    const job = jobs.get('scan-system-1');
    if (!job) throw new Error('Expected initial scan job');

    let attempt = 1;
    let ackBatches = 0;
    let leaseLost = false;
    lease.assertValid.mockImplementation(() => {
      if (leaseLost) throw new Error('Lease lost');
    });
    acknowledge.mockImplementation(async (revisions) => {
      for (const revision of revisions) pending.delete(revision);
      ackBatches += 1;
      if (attempt === 1 && ackBatches === 1) {
        leaseLost = true;
      }
    });

    const scannedPayloads: number[] = [];
    const processor = vi.fn(async (data: ModelIssueScanData) => {
      scannedPayloads.push(Object.keys(data.changes).length);
    });
    service.getWorker(processor, () => outbox);
    const processJob = getWrappedProcessor<ReturnType<typeof createInMemoryJob>>(binding);
    job.state = 'active';
    await expect(processJob(job, 'token')).rejects.toThrow('Lease lost');
    expect(processor).toHaveBeenCalledTimes(1);
    expect(ackBatches).toBe(1);
    expect(Array.from(pending.keys())).toEqual([1]);

    // 模拟 Worker 失权失败后，补建在下一轮执行前读取剩余待办：应按首修订号找回原任务并重试。
    job.state = 'failed';
    job.attemptsMade = 1;
    leaseLost = false;
    await service.deliverPending({ scope: 'system' }, outbox);
    expect(job.retry).toHaveBeenCalledExactlyOnceWith('failed');
    expect(added).toHaveLength(1);
    expect(jobs.has('scan-system-401')).toBe(false);

    attempt = 2;
    job.state = 'active';
    await processJob(job, 'token');
    expect(processor).toHaveBeenCalledTimes(2);
    expect(scannedPayloads).toEqual([401, 401]);
    expect(Array.from(pending.keys())).toEqual([]);
    expect(added).toHaveLength(1);
  });

  it('skips rescan when the retry has no pending scanned revisions left', async () => {
    const { queue, service, binding } = makeService();
    const outbox = {
      load: vi.fn(async () => []),
      acknowledge: vi.fn(async () => undefined)
    };
    const job = makeJob(initialJobData, 1);
    queue.getJob.mockResolvedValue(job);
    const processor = vi.fn(async () => undefined);
    service.getWorker(processor, () => outbox);

    await getWrappedProcessor<ReturnType<typeof makeJob>>(binding)(job, 'token');

    expect(outbox.load).toHaveBeenCalledTimes(1);
    expect(processor).not.toHaveBeenCalled();
    expect(outbox.acknowledge).not.toHaveBeenCalled();
  });

  it('normalizes uppercase 24-hex teamId in deduplication ID, lease key, and job payload', async () => {
    const { queue, service, withConcurrency } = makeService();
    const teamId = '6b23a389681a1ecb8ac18a01';
    const expectedDedupId = `team:${teamId}`;
    vi.spyOn(Date, 'now').mockReturnValue(1_000);

    await service.deliverPending(
      { scope: 'team', teamId: teamId.toUpperCase() },
      {
        load: async () => [
          {
            revision: 1,
            createdAt: 1_000,
            dueAt,
            changes: [
              {
                modelId: 'model-a',
                modelScope: 'team',
                revision: 1,
                initialStatus: 'active',
                nextStatus: 'disabled'
              }
            ]
          }
        ]
      }
    );

    expect(withConcurrency).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `model-issue-scan:enqueue:${expectedDedupId}`
      })
    );
    expect(queue.add).toHaveBeenCalledWith(
      QueueNames.modelIssueScan,
      expect.objectContaining({ scope: 'team', teamId }),
      expect.objectContaining({
        jobId: `scan-${encodeURIComponent(expectedDedupId)}-1`,
        deduplication: { id: expectedDedupId }
      })
    );
  });
});
