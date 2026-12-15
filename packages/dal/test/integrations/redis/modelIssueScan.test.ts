import { randomUUID } from 'node:crypto';
import type { PendingModelIssueScan } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelIssueScanMQService,
  modelIssueScanMQService,
  getModelIssueScanTiming,
  type ModelStatusChange,
  type ModelIssueScanData
} from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { BullMQBinding } from '@fastgpt/dal/redis/bullmq/binding';
import { LeaseCache } from '@fastgpt/dal/redis/caches';
import { closeRedisRuntime, configureRedisRuntime } from '@fastgpt/dal/redis/runtime';

const redisUrl = process.env.REDIS_INTEGRATION_URL;
type StatusChange = Omit<ModelStatusChange, 'revision'>;
const broken: StatusChange = {
  modelId: 'first-model',
  modelScope: 'team',
  initialStatus: 'active',
  nextStatus: 'disabled'
};

describe.skipIf(!redisUrl)('model issue scan queue with Redis', () => {
  const teamId = randomUUID();
  const scope = { scope: 'team', teamId } as const;
  const dedupId = `team:${teamId}`;
  const service = modelIssueScanMQService;

  const createOutbox = () => {
    let revision = 0;
    let batches: PendingModelIssueScan[] = [];
    return {
      commit(changes: readonly StatusChange[]) {
        revision += 1;
        batches.push({
          revision,
          ...getModelIssueScanTiming(),
          changes: changes.map((change) => ({ ...change, revision }))
        });
      },
      load: async () => batches,
      acknowledge: vi.fn(async (revisions: readonly number[]) => {
        batches = batches.filter((batch) => !revisions.includes(batch.revision));
      })
    };
  };
  let outbox: ReturnType<typeof createOutbox>;
  const deliver = (runner: ModelIssueScanMQService, changes: readonly StatusChange[]) => {
    outbox.commit(changes);
    return runner.deliverPending(scope, outbox);
  };
  const getOutbox: Parameters<ModelIssueScanMQService['getWorker']>[1] = (context) => {
    expect(context).toEqual(scope);
    return outbox;
  };

  const getPending = async () =>
    (await service.getQueue().getJobs(['delayed', 'wait'])).filter(
      ({ data }) => data.scope === 'team' && data.teamId === teamId
    );

  const makeManualRunner = () => {
    const binding = new BullMQBinding();
    const getWorker = binding.getWorker.bind(binding);
    vi.spyOn(binding, 'getWorker').mockImplementation((name, processor, options) =>
      getWorker(name, processor, { ...options, autorun: false })
    );
    return new ModelIssueScanMQService(binding);
  };

  beforeEach(() => {
    if (!redisUrl) throw new Error('Missing Redis integration URL');
    configureRedisRuntime({ redisUrl });
    outbox = createOutbox();
    vi.stubEnv('MODEL_ISSUE_SCAN_DELAY_MS', '3600000');
  });

  afterEach(async () => {
    try {
      for (const job of await getPending()) await job.remove();
    } finally {
      vi.unstubAllEnvs();
      await closeRedisRuntime();
    }
  });

  it('keeps changes until scanning succeeds and restores a lost job at its original deadline', async () => {
    const runner = makeManualRunner();
    const openedAt = Date.now();
    const deadline = openedAt + 3_600_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    try {
      await deliver(runner, [broken]);
      expect(outbox.acknowledge).not.toHaveBeenCalled();
      const [original] = await getPending();
      await original.remove();

      clock.mockReturnValue(openedAt + 5_000);
      await runner.deliverPending(scope, outbox);
      await runner.deliverPending(scope, outbox);
      const pending = await getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].timestamp + pending[0].delay).toBe(deadline);

      const scan = vi.fn(async () => {
        expect(await outbox.load()).toHaveLength(1);
        await runner.deliverPending(scope, outbox);
        expect(await getPending()).toHaveLength(0);
      });
      clock.mockReturnValue(deadline);
      const worker = runner.getWorker(scan, getOutbox);
      const job = await worker.getNextJob('confirm', { block: false });
      expect(job?.id).toBe(pending[0].id);
      await worker.processJob(job, 'confirm', () => false, new Set());
      expect(scan).toHaveBeenCalledOnce();
      expect(await outbox.load()).toEqual([]);
      await runner.deliverPending(scope, outbox);
      expect(await getPending()).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('requeues an exhausted scan once and skips a retry after Mongo committed the acknowledgement', async () => {
    const runner = makeManualRunner();
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    const scan = vi.fn(async () => {}).mockRejectedValueOnce(new Error('Scan failed'));
    const worker = runner.getWorker(scan, getOutbox);
    try {
      outbox.commit([broken]);
      clock.mockReturnValue(startedAt + 3_600_001);
      await runner.deliverPending(scope, outbox);
      const first = await worker.getNextJob('first', { block: false });
      expect(first?.delay).toBe(0);
      first.opts.attempts = 1;
      await worker.processJob(first, 'first', () => false, new Set());
      expect(await first.getState()).toBe('failed');
      expect(outbox.acknowledge).not.toHaveBeenCalled();
      expect(await outbox.load()).toHaveLength(1);

      await runner.deliverPending(scope, outbox);
      await runner.deliverPending(scope, outbox);
      expect(await getPending()).toHaveLength(1);
      const retry = await worker.getNextJob('retry', { block: false });
      expect(retry?.id).toBe(first.id);
      const commit = outbox.acknowledge.getMockImplementation();
      if (!commit) throw new Error('Missing outbox acknowledgement');
      outbox.acknowledge.mockImplementationOnce(async (revisions) => {
        await commit(revisions);
        throw new Error('Mongo acknowledgement response lost');
      });
      await worker.processJob(retry, 'retry', () => false, new Set());
      expect(await outbox.load()).toEqual([]);
      clock.mockReturnValue(startedAt + 3_620_000);
      const last = await worker.getNextJob('last', { block: false });
      expect(last?.id).toBe(first.id);
      await worker.processJob(last, 'last', () => false, new Set());
      expect(scan).toHaveBeenCalledTimes(2);
      expect(outbox.acknowledge).toHaveBeenCalledOnce();
      expect(await getPending()).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('executes A at its original deadline and hands off B without a second pending job', async () => {
    const runner = makeManualRunner();
    const first = { ...broken, modelId: 'A' };
    const second = { ...broken, modelId: 'B' };
    const openedAt = Date.now();
    const firstDeadline = openedAt + 3_600_000;
    const secondOpenedAt = openedAt + 5_000;
    const secondDeadline = secondOpenedAt + 3_600_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);

    try {
      await deliver(runner, [first]);
      clock.mockReturnValue(openedAt + 1_000);
      await deliver(runner, [{ ...first, initialStatus: 'disabled', nextStatus: 'active' }]);
      clock.mockReturnValue(secondOpenedAt);
      await deliver(runner, [second]);

      const pending = await getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].timestamp + pending[0].delay).toBe(firstDeadline);

      const executions: { models: string[]; at: number; pending: number; active: number }[] = [];
      const worker = runner.getWorker(async ({ changes }) => {
        executions.push({
          models: Object.keys(changes),
          at: Date.now(),
          pending: (await getPending()).length,
          active: await runner.getQueue().getActiveCount()
        });
      }, getOutbox);
      const take = (token: string, now: number) => {
        clock.mockReturnValue(now);
        return worker.getNextJob(token, { block: false });
      };

      expect(await take('first', firstDeadline - 1)).toBeUndefined();
      const firstJob = await take('first', firstDeadline);
      expect(firstJob?.id).toBe(pending[0].id);
      await worker.processJob(firstJob, 'first', () => false, new Set());

      expect((await outbox.load()).map(({ revision }) => revision)).toEqual([3]);
      const continuation = await getPending();
      expect(continuation).toHaveLength(1);
      expect(continuation[0].id).not.toBe(firstJob.id);
      expect(continuation[0].timestamp + continuation[0].delay).toBe(secondDeadline);
      expect(await runner.getQueue().getDeduplicationJobId(dedupId)).toBe(continuation[0].id);

      expect(await take('second', secondDeadline - 1)).toBeUndefined();
      const secondJob = await take('second', secondDeadline);
      expect(secondJob?.id).toBe(continuation[0].id);
      await worker.processJob(secondJob, 'second', () => false, new Set());

      expect(await outbox.load()).toEqual([]);
      expect(executions).toEqual([
        { models: ['A'], at: firstDeadline, pending: 1, active: 1 },
        { models: ['B'], at: secondDeadline, pending: 0, active: 1 }
      ]);
      expect(await getPending()).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps B on schedule if its handoff fails and C opens a window before A retries', async () => {
    const runner = makeManualRunner();
    const queue = runner.getQueue();
    const first = { ...broken, modelId: 'A' };
    const startedAt = Date.now();
    const firstDeadline = startedAt + 3_600_000;
    const secondOpenedAt = startedAt + 30_000;
    const secondDeadline = secondOpenedAt + 3_600_000;
    const thirdOpenedAt = firstDeadline + 1_000;
    const thirdDeadline = thirdOpenedAt + 3_600_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    const scans: string[][] = [];

    try {
      await deliver(runner, [first]);
      clock.mockReturnValue(startedAt + 1_000);
      await deliver(runner, [{ ...first, initialStatus: 'disabled', nextStatus: 'active' }]);
      clock.mockReturnValue(secondOpenedAt);
      await deliver(runner, [{ ...broken, modelId: 'B' }]);

      const worker = runner.getWorker(async ({ changes }) => {
        scans.push(Object.keys(changes));
      }, getOutbox);
      const take = (token: string, now: number) => {
        clock.mockReturnValue(now);
        return worker.getNextJob(token, { block: false });
      };
      const queueAdd = vi
        .spyOn(queue, 'add')
        .mockRejectedValueOnce(new Error('Redis rejected the continuation'));
      const failed = await take('first-attempt', firstDeadline);
      if (!failed?.id) throw new Error('Expected A to be due with a job ID');
      await worker.processJob(failed, 'first-attempt', () => false, new Set());
      queueAdd.mockRestore();
      expect((await queue.getJob(failed.id))?.failedReason).toBe('Redis rejected the continuation');

      clock.mockReturnValue(thirdOpenedAt);
      await deliver(runner, [{ ...broken, modelId: 'C' }]);
      const retry = await take('first-retry', firstDeadline + 5_000);
      expect(retry?.id).toBe(failed.id);
      await worker.processJob(retry, 'first-retry', () => false, new Set());
      expect(scans).toEqual([['A']]);
      await runner.deliverPending(scope, outbox);
      expect((await getPending()).map(({ data }) => data.delta?.dueAt).sort()).toEqual([
        secondDeadline,
        thirdDeadline
      ]);

      expect(await take('before-B', secondDeadline - 1)).toBeUndefined();
      const second = await take('second', secondDeadline);
      expect(second).toBeDefined();
      await worker.processJob(second, 'second', () => false, new Set());
      expect(scans).toEqual([['A'], ['B']]);

      expect(await take('before-C', thirdDeadline - 1)).toBeUndefined();
      const third = await take('third', thirdDeadline);
      expect(third).toBeDefined();
      await worker.processJob(third, 'third', () => false, new Set());
      expect(scans).toEqual([['A'], ['B'], ['C']]);
      expect(await getPending()).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['retry only', 'both jobs'])(
    'restores a lost retry without advancing the next window (lost %s)',
    async (missing) => {
      const runner = makeManualRunner();
      const started = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
      const scans: string[][] = [];
      const scan = vi
        .fn(async ({ changes }: ModelIssueScanData) => {
          scans.push(Object.keys(changes));
        })
        .mockRejectedValueOnce(new Error('Scan failed'));
      try {
        await deliver(runner, [broken]);
        clock.mockReturnValue(started + 3_600_000);
        const worker = runner.getWorker(scan, getOutbox);
        const job = await worker.getNextJob('first', { block: false });
        await worker.processJob(job, 'first', () => false, new Set());
        await deliver(runner, [{ ...broken, modelId: 'second' }]);
        clock.mockReturnValue(started + 3_605_000);
        await deliver(runner, [{ ...broken, modelId: 'third' }]);
        await job.remove();
        if (missing === 'both jobs') {
          // 补建时的延迟配置已变化，不能用它推断已提交批次的窗口。
          vi.stubEnv('MODEL_ISSUE_SCAN_DELAY_MS', '7200000');
          const [later] = await getPending();
          await later.remove();
        }
        await runner.deliverPending(scope, outbox);
        await runner.deliverPending(scope, outbox);
        const restored = await worker.getNextJob('restore', { block: false });
        expect(restored?.data.delta?.revisions).toEqual([1]);
        await worker.processJob(restored, 'restore', () => false, new Set());
        expect(scans).toEqual([[broken.modelId]]);
        expect(await outbox.load()).toMatchObject([{ revision: 2 }, { revision: 3 }]);
        const [later] = await getPending();
        expect(later.timestamp + later.delay).toBe(started + 7_200_000);
        clock.mockReturnValue(started + 7_200_000);
        const next = await worker.getNextJob('next', { block: false });
        expect(next?.data.delta?.revisions).toEqual([2, 3]);
        await worker.processJob(next, 'next', () => false, new Set());
        expect(scans).toEqual([[broken.modelId], ['second', 'third']]);
        expect(await outbox.load()).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('keeps reconciliation at the original deadline when new delta windows open and cancel', async () => {
    const anchor = {
      ...broken,
      modelId: 'anchor-model',
      initialStatus: 'disabled',
      nextStatus: 'active'
    } as const;
    await deliver(service, [broken, anchor]);
    const queue = service.getQueue();
    const id = await queue.getDeduplicationJobId(dedupId);
    if (!id) throw new Error('Expected a deduplicated job');
    const initialJob = await queue.getJob(id);
    if (!initialJob) throw new Error('Expected a pending scan');
    expect(await initialJob.getState()).toBe('delayed');

    const newlyBroken = { ...broken, modelId: 'second-model' };
    const restored = {
      ...broken,
      initialStatus: 'disabled',
      nextStatus: 'active'
    } as const;
    await Promise.all([deliver(service, [newlyBroken]), deliver(service, [restored])]);
    expect(await queue.getDeduplicationJobId(dedupId)).toBe(id);
    const updatedJob = await queue.getJob(id);
    expect(updatedJob).toMatchObject({
      delay: initialJob.delay,
      timestamp: initialJob.timestamp,
      data: {
        ...scope,
        delta: {
          changes: {
            'anchor-model': expect.objectContaining({
              initialStatus: 'disabled',
              modelScope: 'team'
            }),
            'second-model': expect.objectContaining({ initialStatus: 'active', modelScope: 'team' })
          }
        }
      }
    });
    expect(updatedJob?.data.delta?.changes).not.toHaveProperty('first-model');

    await deliver(service, [
      { ...restored, modelId: newlyBroken.modelId },
      {
        ...anchor,
        initialStatus: anchor.nextStatus,
        nextStatus: anchor.initialStatus
      }
    ]);
    expect((await getPending()).map((job) => job.id)).toEqual([id]);
    const deadline = initialJob.timestamp + initialJob.delay;
    const reconciliationChanges = {
      'first-model': expect.objectContaining({ initialStatus: 'active', wasActive: true }),
      'anchor-model': expect.objectContaining({ initialStatus: 'disabled', wasActive: true }),
      'second-model': expect.objectContaining({ initialStatus: 'active', wasActive: true })
    };
    expect((await queue.getJob(id))?.data).toEqual({
      ...scope,
      reconciliation: { revisions: [1, 2, 3, 4], dueAt: deadline, changes: reconciliationChanges }
    });

    const next = { ...broken, modelId: 'next-window-model' };
    const newAnchorChange = { ...anchor, nextStatus: 'upcoming_deprecation' } as const;
    await deliver(service, [next, newAnchorChange]);
    expect((await getPending()).map((job) => job.id)).toEqual([id]);
    expect((await queue.getJob(id))?.data).toMatchObject({
      reconciliation: { dueAt: deadline, changes: reconciliationChanges },
      delta: {
        changes: {
          [next.modelId]: expect.objectContaining({ initialStatus: 'active', wasActive: true }),
          [anchor.modelId]: expect.objectContaining({ initialStatus: 'disabled', wasActive: false })
        }
      }
    });

    await deliver(service, [
      { ...restored, modelId: next.modelId },
      {
        ...newAnchorChange,
        initialStatus: newAnchorChange.nextStatus,
        nextStatus: newAnchorChange.initialStatus
      }
    ]);
    expect(await queue.getDeduplicationJobId(dedupId)).toBe(id);
    const reconciliations = await getPending();
    expect(reconciliations.map((job) => job.id)).toEqual([id]);
    expect(reconciliations[0].data.delta).toBeUndefined();
    expect(reconciliations[0].data.reconciliation).toMatchObject({
      dueAt: deadline,
      changes: { [next.modelId]: { wasActive: true }, [anchor.modelId]: { wasActive: true } }
    });
  });

  it('delivers in Mongo commit order when the later notification reaches Redis first', async () => {
    outbox.commit([broken]);
    outbox.commit([{ ...broken, initialStatus: 'disabled', nextStatus: 'upcoming_deprecation' }]);
    await service.deliverPending(scope, outbox);

    const queue = service.getQueue();
    const pendingId = await queue.getDeduplicationJobId(dedupId);
    if (!pendingId) throw new Error('Expected a pending scan');
    await service.deliverPending(scope, outbox);

    expect(outbox.acknowledge).not.toHaveBeenCalled();
    expect(await outbox.load()).toHaveLength(2);
    expect(await queue.getDeduplicationJobId(dedupId)).toBe(pendingId);
    expect((await queue.getJob(pendingId))?.data).toMatchObject({
      delta: {
        revisions: [1, 2],
        changes: {
          [broken.modelId]: {
            initialStatus: 'active',
            modelScope: 'team',
            wasActive: true,
            window: { firstRevision: 1, lastRevision: 2, nextStatus: 'upcoming_deprecation' }
          }
        }
      }
    });
  });

  it('keeps the next window mergeable when BullMQ activates it before the run lease is free', async () => {
    const running = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const attemptingSecond = Promise.withResolvers<void>();
    const continueSecond = Promise.withResolvers<void>();
    const leaseCache = new LeaseCache();
    const withLease = leaseCache.withLease.bind(leaseCache);
    let runAttempts = 0;
    vi.spyOn(leaseCache, 'withLease').mockImplementation(async (options) => {
      if (options.key === `model-issue-scan:run:${dedupId}` && ++runAttempts === 2) {
        attemptingSecond.resolve();
        await continueSecond.promise;
      }
      return withLease(options);
    });
    const runner = new ModelIssueScanMQService(undefined, leaseCache);
    const queue = runner.getQueue();
    vi.stubEnv('MODEL_ISSUE_SCAN_DELAY_MS', '10');
    runner.getWorker(async () => {
      running.resolve();
      await releaseFirst.promise;
    }, getOutbox);
    try {
      await deliver(runner, [broken]);
      await running.promise;

      const next = { ...broken, modelId: 'next-model' };
      const third = { ...broken, modelId: 'third-model' };
      await deliver(runner, [next]);
      await attemptingSecond.promise;
      const pendingId = await queue.getDeduplicationJobId(dedupId);
      if (!pendingId) throw new Error('Expected a deduplicated scan');
      const pending = await queue.getJob(pendingId);
      if (!pending) throw new Error('Expected an activated scan');
      expect(await pending.getState()).toBe('active');
      await deliver(runner, [third]);
      continueSecond.resolve();

      await vi.waitFor(async () => expect(await pending.getState()).toBe('delayed'));
      expect(await queue.getDeduplicationJobId(dedupId)).toBe(pendingId);
      expect(Object.keys((await queue.getJob(pendingId))?.data.delta?.changes ?? {})).toEqual([
        next.modelId,
        third.modelId
      ]);
    } finally {
      continueSecond.resolve();
      releaseFirst.resolve();
    }
  });
});
