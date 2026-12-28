import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_WORKFLOW_RECOVERY_ATTEMPTS,
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  WorkflowRunStateStore,
  type WorkflowRunStateRedisClient
} from '@fastgpt/dal/redis/workflow/runState';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { evalWorkflowRunStateScriptInMemory } from './runStateMockHelper';

const createInMemoryRunStateRedis = (): WorkflowRunStateRedisClient => {
  const hashes = new Map<string, Map<string, string>>();
  const keyOf = (key: unknown) => String(key);

  return {
    evalScript: async ({ script, keys, args = [] }) => {
      const k = keyOf(keys[0]);
      const outcome = evalWorkflowRunStateScriptInMemory({
        script,
        key: k,
        argv: args,
        hasKey: (target) => hashes.has(target),
        getHash: (target) => hashes.get(target),
        getOrCreateHash: (target) => {
          let existing = hashes.get(target);
          if (!existing) {
            existing = new Map<string, string>();
            hashes.set(target, existing);
          }
          return existing;
        },
        deleteKey: (target) => hashes.delete(target)
      });
      if (!outcome.handled) {
        throw new Error(`Unhandled runState script: ${script.slice(0, 64)}`);
      }
      return outcome.result;
    },
    getHashAll: async (key) => {
      const hash = hashes.get(keyOf(key));
      if (!hash) return {};
      return Object.fromEntries(hash.entries());
    },
    expire: async ({ key }) => hashes.has(keyOf(key))
  };
};

describe('WorkflowRunStateStore 3-state machine (running / scheduled / terminal_sealed)', () => {
  let store: WorkflowRunStateStore;

  beforeEach(() => {
    store = new WorkflowRunStateStore({ redis: createInMemoryRunStateRedis() });
  });

  it('initializes epoch 1 atomically, rejects duplicate init, and supports metadata patch + inFlightVisibleStream toggle', async () => {
    const runId = `run-state-init-${createEntityId()}`;

    expect(
      await store.initRun({
        runId,
        epoch: 1,
        leaseExpectedValue: 'lease-v1'
      })
    ).toBe(true);
    expect(await store.initRun({ runId, epoch: 1 })).toBe(false);

    const initial = await store.getState(runId);
    expect(initial).toMatchObject({
      epoch: 1,
      scheduledEpoch: 0,
      phase: 'running',
      inFlightVisibleStream: false,
      recoveredWithDirtyVisibleStream: false,
      leaseExpectedValue: 'lease-v1'
    });

    expect(
      await store.patchMetadata({
        runId,
        epoch: 1,
        usageId: 'usage-1',
        chatId: 'chat-1',
        responseChatItemId: 'resp-1',
        humanDataId: 'human-1'
      })
    ).toBe('ok');
    expect(
      await store.patchMetadata({
        runId,
        epoch: 2,
        usageId: 'wrong-epoch'
      })
    ).toBe('conflict');
    expect(
      await store.patchMetadata({
        runId: `missing-${createEntityId()}`,
        epoch: 1,
        usageId: 'missing'
      })
    ).toBe('missing');

    expect(await store.setInFlightVisibleStream({ runId, epoch: 2, inFlight: true })).toBe(false);
    expect(await store.setInFlightVisibleStream({ runId, epoch: 1, inFlight: true })).toBe(true);

    expect(await store.getState(runId)).toMatchObject({
      epoch: 1,
      phase: 'running',
      inFlightVisibleStream: true,
      recoveredWithDirtyVisibleStream: false,
      usageId: 'usage-1',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      humanDataId: 'human-1'
    });

    // 流式节点落备忘后清回 false
    expect(await store.setInFlightVisibleStream({ runId, epoch: 1, inFlight: false })).toBe(true);
    expect((await store.getState(runId))?.inFlightVisibleStream).toBe(false);
  });

  it('supports up to MAX_WORKFLOW_RECOVERY_ATTEMPTS (3) automatic resumes across epochs 1..4, latches recoveredWithDirtyVisibleStream, and caps on 4th failure', async () => {
    expect(MAX_WORKFLOW_RECOVERY_ATTEMPTS).toBe(3);
    expect(MAX_WORKFLOW_RECOVERY_EPOCHS).toBe(4);

    const runId = `run-state-3resumes-${createEntityId()}`;
    await store.initRun({
      runId,
      epoch: 1,
      usageId: 'usage-multi',
      leaseExpectedValue: 'lease-shared'
    });

    // Epoch 1 -> 2（场景 2：流式节点已备忘清位 inFlightVisibleStream=false -> recoveredWithDirtyVisibleStream=false）
    // Epoch 2 -> 3（场景 1：流式节点中途崩溃 inFlightVisibleStream=true -> recoveredWithDirtyVisibleStream=true）
    // Epoch 3 -> 4（连续崩溃且 epoch 3 未再写出新可见流 inFlightVisibleStream=false -> 粘性保持 recoveredWithDirtyVisibleStream=true）
    for (const [fromEpoch, trigger, dirtyAtCrash, expectedRecoveredDirty] of [
      [1, 'shutdown', false, false],
      [2, 'stall', true, true],
      [3, 'stall', false, true]
    ] as const) {
      await store.setInFlightVisibleStream({
        runId,
        epoch: fromEpoch,
        inFlight: dirtyAtCrash
      });

      const plan = await store.planRecovery({
        runId,
        fromEpoch,
        trigger
      });
      const expectedScheduled = {
        phase: 'scheduled',
        epoch: fromEpoch,
        scheduledEpoch: fromEpoch + 1
      };
      expect(plan).toMatchObject({
        decision: 'schedule',
        reason: 'ok',
        epoch: fromEpoch + 1,
        state: {
          ...expectedScheduled,
          inFlightVisibleStream: dirtyAtCrash,
          usageId: 'usage-multi'
        }
      });

      // scheduled 阶段阻断原代次元数据回写、终态认领及 shutdown 重复规划；同代/迟到旧代冲突与激活冲突均准确还原真实 (epoch, scheduledEpoch)。
      expect(await store.patchMetadata({ runId, epoch: fromEpoch, usageId: 'late-patch' })).toBe(
        'conflict'
      );
      expect(await store.claimTerminalIfEpochMatches({ runId, expectedEpoch: fromEpoch })).toBe(
        'conflict'
      );
      for (const staleFrom of fromEpoch > 1 ? [fromEpoch, fromEpoch - 1] : [fromEpoch]) {
        expect(
          await store.planRecovery({ runId, fromEpoch: staleFrom, trigger: 'shutdown' })
        ).toMatchObject({
          decision: 'stale_epoch',
          reason: 'stale_epoch',
          epoch: fromEpoch,
          state: expectedScheduled
        });
      }
      expect(await store.planRecovery({ runId, fromEpoch, trigger: 'stall' })).toMatchObject({
        decision: 'already_scheduled',
        reason: 'ok',
        epoch: fromEpoch + 1,
        state: expectedScheduled
      });
      expect(
        await store.activateScheduledEpoch({ runId, targetEpoch: fromEpoch + 2 })
      ).toMatchObject({
        decision: 'stale_epoch',
        epoch: fromEpoch,
        state: expectedScheduled
      });

      const activated = await store.activateScheduledEpoch({
        runId,
        targetEpoch: fromEpoch + 1
      });
      expect(activated.decision).toBe('activated');
      expect(activated.reason).toBe('ok');
      expect(activated.epoch).toBe(fromEpoch + 1);
      expect(activated.state).toMatchObject({
        epoch: fromEpoch + 1,
        scheduledEpoch: 0,
        phase: 'running',
        inFlightVisibleStream: false,
        recoveredWithDirtyVisibleStream: expectedRecoveredDirty,
        usageId: 'usage-multi',
        reason: trigger
      });
    }

    // 第 4 次异常（epoch=4，已达 MAX_WORKFLOW_RECOVERY_EPOCHS=4）：
    // shutdown 拒绝交接保持 running（供当前存活 Worker 立即落盘），stall 直接熔断为 terminal_sealed(epoch=5)
    const shutdownExhausted = await store.planRecovery({
      runId,
      fromEpoch: 4,
      trigger: 'shutdown'
    });
    expect(shutdownExhausted).toMatchObject({
      decision: 'rejected',
      reason: 'max_epochs',
      epoch: 4,
      state: { phase: 'running', epoch: 4 }
    });

    const stallExhausted = await store.planRecovery({
      runId,
      fromEpoch: 4,
      trigger: 'stall'
    });
    expect(stallExhausted.decision).toBe('settle_interrupted');
    expect(stallExhausted.reason).toBe('max_epochs');
    expect(stallExhausted.epoch).toBe(5);
    expect(stallExhausted.state?.phase).toBe('terminal_sealed');
    expect(stallExhausted.state?.reason).toBe('max_epochs');
  });

  it('supports rollbackScheduledRecovery on enqueue failure and seals scheduled state when stall hits maxEpochs=0', async () => {
    const runId = `run-state-rollback-${createEntityId()}`;
    await store.initRun({
      runId,
      epoch: 1
    });

    const planned = await store.planRecovery({
      runId,
      fromEpoch: 1,
      trigger: 'shutdown'
    });
    expect(planned.decision).toBe('schedule');

    expect(await store.rollbackScheduledRecovery({ runId, fromEpoch: 1 })).toBe(true);
    expect(await store.rollbackScheduledRecovery({ runId, fromEpoch: 1 })).toBe(false);
    expect(await store.getState(runId)).toMatchObject({
      epoch: 1,
      scheduledEpoch: 0,
      phase: 'running'
    });

    // scheduled(2) 状态下若通过 maxEpochs=0 执行条件封口，stall 直接收敛为 terminal_sealed(2)
    const scheduledSealRunId = `run-state-sched-seal-${createEntityId()}`;
    await store.initRun({
      runId: scheduledSealRunId,
      epoch: 1
    });
    expect(
      (
        await store.planRecovery({
          runId: scheduledSealRunId,
          fromEpoch: 1,
          trigger: 'shutdown'
        })
      ).decision
    ).toBe('schedule');
    const sealed = await store.planRecovery({
      runId: scheduledSealRunId,
      fromEpoch: 1,
      trigger: 'stall',
      maxEpochs: 0
    });
    expect(sealed).toMatchObject({
      decision: 'settle_interrupted',
      reason: 'max_epochs',
      epoch: 2
    });
    expect(sealed.state?.phase).toBe('terminal_sealed');
  });

  it('enforces claimTerminalIfEpochMatches, terminal_sealed crash convergence, sealTerminal, and epoch-guarded deletion', async () => {
    const runId = `run-state-terminal-${createEntityId()}`;
    await store.initRun({ runId, epoch: 1 });

    expect(
      await store.claimTerminalIfEpochMatches({
        runId,
        expectedEpoch: 1,
        reason: 'completed'
      })
    ).toBe('ok');
    expect(
      await store.claimTerminalIfEpochMatches({
        runId,
        expectedEpoch: 1,
        reason: 'completed'
      })
    ).toBe('conflict');

    const stallAfterSeal = await store.planRecovery({
      runId,
      fromEpoch: 1,
      trigger: 'stall'
    });
    expect(stallAfterSeal.decision).toBe('settle_interrupted');
    expect(stallAfterSeal.reason).toBe('terminal_sealed');
    expect(stallAfterSeal.epoch).toBe(2);
    expect(stallAfterSeal.state?.phase).toBe('terminal_sealed');

    expect(await store.deleteStateIfEpochMatches({ runId, expectedEpoch: 1 })).toBe(false);
    expect(await store.getState(runId)).toBeDefined();

    expect(await store.deleteStateIfEpochMatches({ runId, expectedEpoch: 2 })).toBe(true);
    expect(await store.getState(runId)).toBeUndefined();

    const sealRunId = `run-state-seal-${createEntityId()}`;
    expect(await store.claimTerminalIfEpochMatches({ runId: sealRunId, expectedEpoch: 1 })).toBe(
      'missing'
    );
    await store.sealTerminal({ runId: sealRunId, reason: 'observer_timeout' });
    expect(await store.getState(sealRunId)).toMatchObject({
      epoch: 1,
      phase: 'terminal_sealed',
      reason: 'observer_timeout'
    });
  });

  it('blocks shutdown handoff and stall recovery once marked nonReplayable, and distinguishes ok/conflict/missing', async () => {
    const missingRunId = `run-state-nonreplay-missing-${createEntityId()}`;
    expect(await store.markNonReplayable(missingRunId, 1)).toBe('missing');

    const runId = `run-state-nonreplay-${createEntityId()}`;
    await store.initRun({ runId, epoch: 1 });
    expect((await store.getState(runId))?.nonReplayable).toBe(false);

    expect(await store.markNonReplayable(runId)).toBe('ok');
    expect((await store.getState(runId))?.nonReplayable).toBe(true);

    const shutdownPlan = await store.planRecovery({ runId, fromEpoch: 1, trigger: 'shutdown' });
    expect(shutdownPlan).toMatchObject({
      decision: 'rejected',
      reason: 'non_replayable',
      epoch: 1
    });
    expect(shutdownPlan.state?.phase).toBe('running');

    const stallPlan = await store.planRecovery({ runId, fromEpoch: 1, trigger: 'stall' });
    expect(stallPlan).toMatchObject({
      decision: 'settle_interrupted',
      reason: 'non_replayable',
      epoch: 2
    });
    expect(stallPlan.state?.phase).toBe('terminal_sealed');

    // scheduled(2) 态或错 epoch 调 markNonReplayable 返回 conflict，且 activateScheduledEpoch(2) 正常放行
    const raceRunId = `run-state-nonreplay-race-${createEntityId()}`;
    await store.initRun({ runId: raceRunId, epoch: 1 });
    expect(
      (await store.planRecovery({ runId: raceRunId, fromEpoch: 1, trigger: 'shutdown' })).decision
    ).toBe('schedule');
    expect(await store.markNonReplayable(raceRunId, 1)).toBe('conflict');
    expect(await store.markNonReplayable(raceRunId, 2)).toBe('conflict');
    expect(await store.activateScheduledEpoch({ runId: raceRunId, targetEpoch: 2 })).toMatchObject({
      decision: 'activated',
      epoch: 2
    });
    expect(await store.markNonReplayable(raceRunId, 1)).toBe('conflict');
    expect(await store.markNonReplayable(raceRunId, 2)).toBe('ok');
    expect(
      (await store.planRecovery({ runId: raceRunId, fromEpoch: 2, trigger: 'stall' })).decision
    ).toBe('settle_interrupted');
  });
});
