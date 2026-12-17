import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getWorkflowRunGateKey,
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  WORKFLOW_RUN_GATE_TTL_SECONDS,
  WorkflowRunGateStore,
  type WorkflowRunGateRedisClient
} from '@fastgpt/dal/redis/workflow/runGate';
import { evalWorkflowRunGateScriptInMemory } from './runGateMockHelper';

const createInMemoryRunGateRedis = (): WorkflowRunGateRedisClient => {
  const hashes = new Map<string, Map<string, string>>();

  return {
    getHashAll: vi.fn(async (key) => {
      const hash = hashes.get(key);
      if (!hash) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of hash.entries()) out[k] = v;
      return out;
    }),
    expire: vi.fn(async ({ key }) => hashes.has(key)),
    evalScript: vi.fn(async ({ script, keys, args = [] }) => {
      const key = keys[0];
      const evaluated = evalWorkflowRunGateScriptInMemory({
        script,
        key,
        argv: args,
        hasKey: (targetKey) => hashes.has(targetKey),
        getHash: (targetKey) => hashes.get(targetKey),
        getOrCreateHash: (targetKey) => {
          let existing = hashes.get(targetKey);
          if (!existing) {
            existing = new Map();
            hashes.set(targetKey, existing);
          }
          return existing;
        },
        deleteKey: (targetKey) => hashes.delete(targetKey)
      });
      if (evaluated.handled) return evaluated.result;
      throw new Error(`Unexpected script: ${script}`);
    })
  };
};

describe('WorkflowRunGateStore', () => {
  let store: WorkflowRunGateStore;

  beforeEach(() => {
    store = new WorkflowRunGateStore({ redis: createInMemoryRunGateRedis() });
  });

  it('initializes gate once, tracks visible stream and inFlightWrite refcount, and blocks stale-epoch mutations', async () => {
    expect(getWorkflowRunGateKey('run-gate-1')).toBe('wf:gate:run-gate-1');
    expect(WORKFLOW_RUN_GATE_TTL_SECONDS).toBe(600);
    expect(MAX_WORKFLOW_RECOVERY_EPOCHS).toBe(2);

    const memoExpiresAtMs = Date.now() + 60_000;
    await expect(
      store.initGate({
        runId: 'run-gate-1',
        epoch: 1,
        leaseExpectedValue: 'lease-v1',
        usageId: 'usage-1',
        chatId: 'chat-1',
        responseChatItemId: 'resp-1',
        humanDataId: 'human-1',
        memoExpiresAtMs
      })
    ).resolves.toBe(true);
    await expect(store.initGate({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(false);

    await expect(store.getGate('run-gate-1')).resolves.toEqual({
      epoch: 1,
      hasEmittedVisibleStream: false,
      inFlightWriteCount: 0,
      handoffRequested: false,
      memoExpiresAtMs,
      leaseExpectedValue: 'lease-v1',
      usageId: 'usage-1',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      humanDataId: 'human-1'
    });

    await expect(store.enterNonIdempotentWrite({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(1);
    await expect(store.enterNonIdempotentWrite({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(2);
    await expect(store.enterNonIdempotentWrite({ runId: 'run-gate-1', epoch: 9 })).resolves.toBe(
      -1
    );
    await expect(store.leaveNonIdempotentWrite({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(1);
    await expect(store.leaveNonIdempotentWrite({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(0);
    await expect(store.leaveNonIdempotentWrite({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(0);

    await expect(store.markVisibleStreamEmitted({ runId: 'run-gate-1', epoch: 2 })).resolves.toBe(
      false
    );
    await expect(store.markVisibleStreamEmitted({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(
      true
    );

    const state = await store.getGate('run-gate-1');
    expect(state?.hasEmittedVisibleStream).toBe(true);
    expect(state?.inFlightWriteCount).toBe(0);

    await expect(store.touchGate('run-gate-1')).resolves.toBe(true);
    // 按代次原子终态认领与条件删除：显式区分 ok / conflict / missing，旧代次绝不可抢占或删除当前代次闸门
    await expect(
      store.patchMetadata({ runId: 'run-gate-1', epoch: 2, usageId: 'stale' })
    ).resolves.toBe('conflict');
    await expect(
      store.patchMetadata({ runId: 'run-gate-1', epoch: 1, usageId: 'usage-updated' })
    ).resolves.toBe('ok');
    await expect(
      store.claimTerminalIfEpochMatches({ runId: 'run-gate-1', expectedEpoch: 2 })
    ).resolves.toBe('conflict');
    await expect(
      store.claimTerminalIfEpochMatches({ runId: 'run-gate-1', expectedEpoch: 1 })
    ).resolves.toBe('ok');
    await expect(
      store.claimTerminalIfEpochMatches({ runId: 'run-gate-1', expectedEpoch: 1 })
    ).resolves.toBe('conflict');
    await expect(
      store.deleteGateIfEpochMatches({ runId: 'run-gate-1', expectedEpoch: 2 })
    ).resolves.toBe(false);
    await expect(store.getGate('run-gate-1')).resolves.toBeDefined();
    await expect(
      store.deleteGateIfEpochMatches({ runId: 'run-gate-1', expectedEpoch: 1 })
    ).resolves.toBe(true);
    await expect(store.getGate('run-gate-1')).resolves.toBeUndefined();
    await expect(
      store.patchMetadata({ runId: 'run-gate-1', epoch: 1, usageId: 'after-delete' })
    ).resolves.toBe('missing');
    await expect(
      store.claimTerminalIfEpochMatches({ runId: 'run-gate-1', expectedEpoch: 1 })
    ).resolves.toBe('missing');
  });

  it('enforces dual red-line gates on requestHandoffIfSafe and claimTakeoverEpoch', async () => {
    await store.initGate({
      runId: 'run-gate-2',
      epoch: 1,
      leaseExpectedValue: 'lease-1',
      usageId: 'usage-2'
    });
    await expect(
      store.requestHandoffIfSafe({
        runId: 'run-gate-2',
        expectedEpoch: 1,
        reason: 'shutdown',
        leaseExpectedValue: 'lease-worker-1'
      })
    ).resolves.toEqual({ allowed: true, reason: 'ok' });

    const firstClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-2',
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(firstClaim.decision).toBe('resume');
    expect(firstClaim.reason).toBe('ok');
    expect(firstClaim.epoch).toBe(2);
    expect(firstClaim.gate?.leaseExpectedValue).toBe('lease-worker-1');
    expect(firstClaim.gate?.usageId).toBe('usage-2');
    expect(firstClaim.gate?.handoffReason).toBe('shutdown');

    // 迟到旧 job（expectedFromEpoch=1）严禁覆盖已推进至 epoch=2 的活跃代次
    const duplicateClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-2',
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(duplicateClaim.decision).toBe('stale_epoch');
    expect(duplicateClaim.epoch).toBe(2);

    await expect(
      store.requestHandoffIfSafe({ runId: 'run-gate-2', expectedEpoch: 2 })
    ).resolves.toEqual({ allowed: false, reason: 'max_epochs' });
    const thirdClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-2',
      expectedFromEpoch: 2,
      targetEpoch: 3
    });
    expect(thirdClaim.decision).toBe('redline_interrupted');
    expect(thirdClaim.reason).toBe('max_epochs');

    await store.initGate({ runId: 'run-gate-3', epoch: 1 });
    await store.enterNonIdempotentWrite({ runId: 'run-gate-3', epoch: 1 });
    await expect(
      store.requestHandoffIfSafe({ runId: 'run-gate-3', expectedEpoch: 1 })
    ).resolves.toEqual({ allowed: false, reason: 'in_flight_write' });
    const inFlightClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-3',
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(inFlightClaim.decision).toBe('redline_interrupted');
    expect(inFlightClaim.reason).toBe('in_flight_write');

    // sealTerminal(zombie_timeout) 封口后彻底拒绝后续接管；claimTerminalIfEpochMatches(terminal) 后崩溃重投则走 terminal_sealed 红线收敛
    await store.initGate({ runId: 'run-gate-sealed', epoch: 1 });
    await expect(
      store.sealTerminal({ runId: 'run-gate-sealed', reason: 'zombie_timeout' })
    ).resolves.toBe(true);
    const sealedClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-sealed',
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(sealedClaim.decision).toBe('stale_epoch');

    await store.initGate({ runId: 'run-gate-commit-crash', epoch: 1 });
    await expect(
      store.claimTerminalIfEpochMatches({ runId: 'run-gate-commit-crash', expectedEpoch: 1 })
    ).resolves.toBe('ok');
    const commitCrashClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-commit-crash',
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(commitCrashClaim.decision).toBe('redline_interrupted');
    expect(commitCrashClaim.reason).toBe('terminal_sealed');
    expect(commitCrashClaim.epoch).toBe(2);

    // 超出 24h 备忘窗口后，交接与接管均须 fail-closed 拒绝（memo_expired）
    const expiredAt = 1_700_000_000_000;
    await store.initGate({ runId: 'run-gate-expired', epoch: 1, memoExpiresAtMs: expiredAt });
    await expect(
      store.requestHandoffIfSafe({
        runId: 'run-gate-expired',
        expectedEpoch: 1,
        nowMs: expiredAt
      })
    ).resolves.toEqual({ allowed: false, reason: 'memo_expired' });
    const expiredClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-expired',
      expectedFromEpoch: 1,
      targetEpoch: 2,
      nowMs: expiredAt
    });
    expect(expiredClaim.decision).toBe('redline_interrupted');
    expect(expiredClaim.reason).toBe('memo_expired');

    const missingClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-missing',
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(missingClaim.decision).toBe('missing');
    expect(missingClaim.reason).toBe('missing');
  });
});
