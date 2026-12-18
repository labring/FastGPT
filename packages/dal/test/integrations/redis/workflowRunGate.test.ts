import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import {
  getWorkflowRunGateKey,
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  WorkflowRunGateStore
} from '@fastgpt/dal/redis/workflow/runGate';

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

describeWithRedis('WorkflowRunGateStore Lua Redis integration', () => {
  const ns = `wf-gate-int-${process.pid}-${Date.now()}`;
  const runIds = [
    'safe-handoff',
    'visible-redline',
    'inflight-redline',
    'zombie-seal',
    'memo-expired'
  ].map((name) => `${ns}:${name}`);
  let client: Redis;
  let store: WorkflowRunGateStore;

  beforeAll(async () => {
    client = new Redis(redisUrl!, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await client.connect();
    const adapter = new RedisCacheAdapter({ getCommandClient: () => client });
    store = new WorkflowRunGateStore({ redis: adapter, ttlSeconds: 120 });
  });

  afterAll(async () => {
    if (!client) return;
    await client
      .del(...runIds.map((runId) => `fastgpt:${getWorkflowRunGateKey(runId)}`))
      .catch(() => undefined);
    await client.quit();
  });

  it('executes all 10 WorkflowRunGateStore Lua scripts atomically on real Redis', async () => {
    const [safeRunId, visibleRunId, inFlightRunId, sealRunId, expiredRunId] = runIds;

    // 1. init / patch / handoff / claimTakeoverEpoch（含源代次 CAS 防迟到旧 job 误杀）
    await expect(
      store.initGate({
        runId: safeRunId,
        epoch: 1,
        leaseExpectedValue: 'lease-v1',
        usageId: 'usage-1',
        chatId: 'chat-1',
        responseChatItemId: 'resp-1',
        humanDataId: 'human-1'
      })
    ).resolves.toBe(true);
    await expect(store.initGate({ runId: safeRunId, epoch: 1 })).resolves.toBe(false);

    await expect(
      store.patchMetadata({
        runId: safeRunId,
        epoch: 1,
        leaseExpectedValue: 'lease-v2',
        usageId: 'usage-2'
      })
    ).resolves.toBe('ok');
    await expect(
      store.patchMetadata({
        runId: safeRunId,
        epoch: 2,
        usageId: 'stale-ignored'
      })
    ).resolves.toBe('conflict');

    await expect(
      store.requestHandoffIfSafe({
        runId: safeRunId,
        expectedEpoch: 1,
        maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS,
        reason: 'shutdown',
        leaseExpectedValue: 'lease-v3'
      })
    ).resolves.toEqual({ allowed: true, reason: 'ok' });

    const claimed = await store.claimTakeoverEpoch({
      runId: safeRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2,
      maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS
    });
    expect(claimed.decision).toBe('resume');
    expect(claimed.epoch).toBe(2);
    expect(claimed.gate?.leaseExpectedValue).toBe('lease-v3');
    expect(claimed.gate?.humanDataId).toBe('human-1');

    // 迟到旧 job_1(expectedFromEpoch=1) 尝试接管已被推进至 epoch=2 的闸门：严格返回 stale_epoch 且不改写 hash
    const staleLateJob = await store.claimTakeoverEpoch({
      runId: safeRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2,
      maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS
    });
    expect(staleLateJob.decision).toBe('stale_epoch');
    expect(staleLateJob.epoch).toBe(2);
    expect((await store.getGate(safeRunId))?.epoch).toBe(2);
    expect((await store.getGate(safeRunId))?.terminalSealed).toBeUndefined();

    // 2. visible_stream 红线拦截并自动封口
    await store.initGate({ runId: visibleRunId, epoch: 1 });
    await expect(store.markVisibleStreamEmitted({ runId: visibleRunId, epoch: 1 })).resolves.toBe(
      true
    );
    await expect(
      store.requestHandoffIfSafe({ runId: visibleRunId, expectedEpoch: 1 })
    ).resolves.toEqual({ allowed: false, reason: 'visible_stream' });
    const visibleClaim = await store.claimTakeoverEpoch({
      runId: visibleRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(visibleClaim.decision).toBe('redline_interrupted');
    expect(visibleClaim.reason).toBe('visible_stream');
    expect((await store.getGate(visibleRunId))?.terminalSealed).toBe(true);

    // 3. in_flight_write 引用计数与红线拦截
    await store.initGate({ runId: inFlightRunId, epoch: 1 });
    await expect(store.enterNonIdempotentWrite({ runId: inFlightRunId, epoch: 1 })).resolves.toBe(
      1
    );
    await expect(store.enterNonIdempotentWrite({ runId: inFlightRunId, epoch: 1 })).resolves.toBe(
      2
    );
    await expect(store.leaveNonIdempotentWrite({ runId: inFlightRunId, epoch: 1 })).resolves.toBe(
      1
    );
    const inFlightClaim = await store.claimTakeoverEpoch({
      runId: inFlightRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(inFlightClaim.decision).toBe('redline_interrupted');
    expect(inFlightClaim.reason).toBe('in_flight_write');

    // 4. sealTerminal 原子封口阻断后续所有写入与迟到接管
    await store.initGate({ runId: sealRunId, epoch: 1 });
    await expect(store.sealTerminal({ runId: sealRunId, reason: 'zombie_timeout' })).resolves.toBe(
      true
    );
    await expect(store.markVisibleStreamEmitted({ runId: sealRunId, epoch: 1 })).resolves.toBe(
      false
    );
    await expect(store.enterNonIdempotentWrite({ runId: sealRunId, epoch: 1 })).resolves.toBe(-1);
    const sealedClaim = await store.claimTakeoverEpoch({
      runId: sealRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(sealedClaim.decision).toBe('stale_epoch');
    expect(await client.ttl(`fastgpt:${getWorkflowRunGateKey(sealRunId)}`)).toBeGreaterThan(0);

    // 5. claimTerminalIfEpochMatches & deleteGateIfEpochMatches 按代次条件认领/清理，显式区分 ok / conflict / missing，及 memo_expired 拦截
    await expect(
      store.claimTerminalIfEpochMatches({ runId: safeRunId, expectedEpoch: 1 })
    ).resolves.toBe('conflict');
    await expect(
      store.claimTerminalIfEpochMatches({ runId: safeRunId, expectedEpoch: 2 })
    ).resolves.toBe('ok');
    await expect(
      store.deleteGateIfEpochMatches({ runId: safeRunId, expectedEpoch: 1 })
    ).resolves.toBe(false);
    await expect(
      store.deleteGateIfEpochMatches({ runId: safeRunId, expectedEpoch: 2 })
    ).resolves.toBe(true);
    await expect(store.getGate(safeRunId)).resolves.toBeUndefined();
    await expect(
      store.patchMetadata({ runId: safeRunId, epoch: 2, usageId: 'after-delete' })
    ).resolves.toBe('missing');
    await expect(
      store.claimTerminalIfEpochMatches({ runId: safeRunId, expectedEpoch: 2 })
    ).resolves.toBe('missing');

    const expiredAt = 1_700_000_000_000;
    await store.initGate({ runId: expiredRunId, epoch: 1, memoExpiresAtMs: expiredAt });
    await expect(
      store.requestHandoffIfSafe({ runId: expiredRunId, expectedEpoch: 1, nowMs: expiredAt })
    ).resolves.toEqual({ allowed: false, reason: 'memo_expired' });
    const expiredClaim = await store.claimTakeoverEpoch({
      runId: expiredRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2,
      nowMs: expiredAt
    });
    expect(expiredClaim.decision).toBe('redline_interrupted');
    expect(expiredClaim.reason).toBe('memo_expired');
  });
});
