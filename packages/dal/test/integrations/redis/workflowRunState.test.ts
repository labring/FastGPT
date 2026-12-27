import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { WorkflowRunStateStore } from '@fastgpt/dal/redis/workflow/runState';

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

describeWithRedis('WorkflowRunStateStore real Redis Lua integration', () => {
  let client: Redis;
  let store: WorkflowRunStateStore;
  const runIds: string[] = [];

  beforeAll(async () => {
    client = new Redis(redisUrl!, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await client.connect();
    const adapter = new RedisCacheAdapter({ getCommandClient: () => client });
    store = new WorkflowRunStateStore({ redis: adapter });
  });

  afterAll(async () => {
    for (const runId of runIds) {
      for (let epoch = 1; epoch <= 6; epoch += 1) {
        await store
          .deleteStateIfEpochMatches({ runId, expectedEpoch: epoch })
          .catch(() => undefined);
      }
    }
    if (client) {
      await client.quit().catch(() => undefined);
    }
  });

  it('executes all Lua scripts atomically across 3 auto-resumes, dirty visible stream latch, rollback, and terminal seal', async () => {
    const runId = `it-run-state-${createEntityId()}`;
    runIds.push(runId);

    expect(
      await store.initRun({
        runId,
        epoch: 1,
        usageId: 'usage-it-1',
        leaseExpectedValue: 'lease-it-1'
      })
    ).toBe(true);
    expect(await store.initRun({ runId, epoch: 1 })).toBe(false);

    expect(await store.setInFlightVisibleStream({ runId, epoch: 1, inFlight: true })).toBe(true);
    const planned1 = await store.planRecovery({ runId, fromEpoch: 1, trigger: 'shutdown' });
    expect(planned1.decision).toBe('schedule');
    expect(planned1.epoch).toBe(2);

    // 校验回滚再重新调度
    expect(await store.rollbackScheduledRecovery({ runId, fromEpoch: 1 })).toBe(true);
    expect((await store.getState(runId))?.phase).toBe('running');

    for (const [fromEpoch, dirtyAtCrash, expectedRecoveredDirty] of [
      [1, false, false],
      [2, true, true],
      [3, false, true]
    ] as const) {
      expect(
        await store.setInFlightVisibleStream({ runId, epoch: fromEpoch, inFlight: dirtyAtCrash })
      ).toBe(true);
      const plan = await store.planRecovery({ runId, fromEpoch, trigger: 'stall' });
      expect(plan).toMatchObject({
        decision: 'schedule',
        epoch: fromEpoch + 1,
        state: {
          phase: 'scheduled',
          epoch: fromEpoch,
          scheduledEpoch: fromEpoch + 1,
          inFlightVisibleStream: dirtyAtCrash
        }
      });

      // scheduled(E+1) 下真实 Lua：stall 命中 already_scheduled，同代与迟到旧代 shutdown 均准确还原 (epoch, scheduledEpoch)
      expect(await store.planRecovery({ runId, fromEpoch, trigger: 'stall' })).toMatchObject({
        decision: 'already_scheduled',
        reason: 'ok',
        epoch: fromEpoch + 1,
        state: { phase: 'scheduled', epoch: fromEpoch, scheduledEpoch: fromEpoch + 1 }
      });
      expect(await store.planRecovery({ runId, fromEpoch, trigger: 'shutdown' })).toMatchObject({
        decision: 'stale_epoch',
        reason: 'stale_epoch',
        epoch: fromEpoch,
        state: { phase: 'scheduled', epoch: fromEpoch, scheduledEpoch: fromEpoch + 1 }
      });
      if (fromEpoch > 1) {
        expect(
          await store.planRecovery({ runId, fromEpoch: fromEpoch - 1, trigger: 'shutdown' })
        ).toMatchObject({
          decision: 'stale_epoch',
          reason: 'stale_epoch',
          epoch: fromEpoch,
          state: { phase: 'scheduled', epoch: fromEpoch, scheduledEpoch: fromEpoch + 1 }
        });
      }

      const act = await store.activateScheduledEpoch({ runId, targetEpoch: fromEpoch + 1 });
      expect(act.decision).toBe('activated');
      expect(act.epoch).toBe(fromEpoch + 1);
      expect(act.state).toMatchObject({
        usageId: 'usage-it-1',
        inFlightVisibleStream: false,
        recoveredWithDirtyVisibleStream: expectedRecoveredDirty
      });
    }

    // 第 4 次异常触达上限
    const capped = await store.planRecovery({ runId, fromEpoch: 4, trigger: 'stall' });
    expect(capped.decision).toBe('settle_interrupted');
    expect(capped.reason).toBe('max_epochs');
    expect(capped.epoch).toBe(5);
    expect(capped.state?.phase).toBe('terminal_sealed');

    // claimTerminal + deleteIfEpoch
    const termRunId = `it-run-term-${createEntityId()}`;
    runIds.push(termRunId);
    await store.initRun({ runId: termRunId, epoch: 1 });
    expect(await store.claimTerminalIfEpochMatches({ runId: termRunId, expectedEpoch: 1 })).toBe(
      'ok'
    );
    expect(await store.claimTerminalIfEpochMatches({ runId: termRunId, expectedEpoch: 1 })).toBe(
      'conflict'
    );
    expect(await store.deleteStateIfEpochMatches({ runId: termRunId, expectedEpoch: 2 })).toBe(
      false
    );
    expect(await store.deleteStateIfEpochMatches({ runId: termRunId, expectedEpoch: 1 })).toBe(
      true
    );
    expect(await store.getState(termRunId)).toBeUndefined();
  });
});
