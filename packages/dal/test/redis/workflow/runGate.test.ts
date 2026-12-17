import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getWorkflowRunGateKey,
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  WORKFLOW_RUN_GATE_TTL_SECONDS,
  WorkflowRunGateStore,
  type WorkflowRunGateRedisClient
} from '@fastgpt/dal/redis/workflow/runGate';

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
    delete: vi.fn(async (key) => hashes.delete(key)),
    expire: vi.fn(async ({ key }) => hashes.has(key)),
    evalScript: vi.fn(async ({ script, keys, args = [] }) => {
      const key = keys[0];
      const argv = args.map(String);

      if (script.includes('-- wf:gate:init')) {
        if (hashes.has(key)) return 0;
        hashes.set(
          key,
          new Map([
            ['epoch', argv[0]],
            ['hasEmittedVisibleStream', '0'],
            ['inFlightWriteCount', '0'],
            ['handoffRequested', '0'],
            ['handoffReason', ''],
            ['leaseExpectedValue', argv[2] ?? ''],
            ['usageId', argv[3] ?? ''],
            ['chatId', argv[4] ?? ''],
            ['responseChatItemId', argv[5] ?? ''],
            ['humanDataId', argv[6] ?? '']
          ])
        );
        return 1;
      }

      const hash = hashes.get(key);
      if (script.includes('-- wf:gate:visible')) {
        if (!hash || Number(hash.get('epoch') ?? '0') !== Number(argv[0])) return 0;
        hash.set('hasEmittedVisibleStream', '1');
        return 1;
      }
      if (script.includes('-- wf:gate:enter_write')) {
        if (!hash || Number(hash.get('epoch') ?? '0') !== Number(argv[0])) return -1;
        const next = Number(hash.get('inFlightWriteCount') ?? '0') + 1;
        hash.set('inFlightWriteCount', String(next));
        return next;
      }
      if (script.includes('-- wf:gate:leave_write')) {
        if (!hash || Number(hash.get('epoch') ?? '0') !== Number(argv[0])) return -1;
        const next = Math.max(0, Number(hash.get('inFlightWriteCount') ?? '0') - 1);
        hash.set('inFlightWriteCount', String(next));
        return next;
      }
      if (script.includes('-- wf:gate:patch')) {
        if (!hash || Number(hash.get('epoch') ?? '0') !== Number(argv[0])) return 0;
        for (let i = 2; i + 1 < argv.length; i += 2) {
          hash.set(argv[i], argv[i + 1]);
        }
        return 1;
      }
      if (script.includes('-- wf:gate:handoff')) {
        if (!hash) return ['rejected', 'missing'];
        const curEpoch = Number(hash.get('epoch') ?? '0');
        if (curEpoch !== Number(argv[0])) return ['rejected', 'stale_epoch'];
        if (hash.get('hasEmittedVisibleStream') === '1') return ['rejected', 'visible_stream'];
        if (Number(hash.get('inFlightWriteCount') ?? '0') > 0)
          return ['rejected', 'in_flight_write'];
        if (curEpoch >= Number(argv[1])) return ['rejected', 'max_epochs'];
        hash.set('handoffRequested', '1');
        hash.set('handoffReason', argv[2] ?? '');
        if (argv[3]) hash.set('leaseExpectedValue', argv[3]);
        return ['allowed', 'ok'];
      }
      if (script.includes('-- wf:gate:claim_takeover')) {
        if (!hash) {
          return ['missing', 'missing', argv[0], '0', '0', '0', '', '', '', '', '', ''];
        }
        const curEpoch = Number(hash.get('epoch') ?? '0');
        const visible = hash.get('hasEmittedVisibleStream') ?? '0';
        const inFlight = Number(hash.get('inFlightWriteCount') ?? '0');
        const handoffReq = hash.get('handoffRequested') ?? '0';
        const handoffReason = hash.get('handoffReason') ?? '';
        const leaseVal = hash.get('leaseExpectedValue') ?? '';
        const usageId = hash.get('usageId') ?? '';
        const chatId = hash.get('chatId') ?? '';
        const responseChatItemId = hash.get('responseChatItemId') ?? '';
        const humanDataId = hash.get('humanDataId') ?? '';
        const targetEpoch = Number(argv[0]);
        const maxEpochs = Number(argv[1]);
        if (targetEpoch <= curEpoch) {
          return [
            'stale_epoch',
            'stale_epoch',
            String(curEpoch),
            visible,
            String(inFlight),
            handoffReq,
            handoffReason,
            leaseVal,
            usageId,
            chatId,
            responseChatItemId,
            humanDataId
          ];
        }
        hash.set('epoch', String(targetEpoch));
        hash.set('handoffRequested', '0');
        let decision = 'resume';
        let reason = 'ok';
        if (visible === '1') {
          decision = 'redline_interrupted';
          reason = 'visible_stream';
        } else if (inFlight > 0) {
          decision = 'redline_interrupted';
          reason = 'in_flight_write';
        } else if (targetEpoch > maxEpochs) {
          decision = 'redline_interrupted';
          reason = 'max_epochs';
        }
        return [
          decision,
          reason,
          String(targetEpoch),
          visible,
          String(inFlight),
          handoffReq,
          handoffReason,
          leaseVal,
          usageId,
          chatId,
          responseChatItemId,
          humanDataId
        ];
      }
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

    await expect(
      store.initGate({
        runId: 'run-gate-1',
        epoch: 1,
        leaseExpectedValue: 'lease-v1',
        usageId: 'usage-1',
        chatId: 'chat-1',
        responseChatItemId: 'resp-1',
        humanDataId: 'human-1'
      })
    ).resolves.toBe(true);
    await expect(store.initGate({ runId: 'run-gate-1', epoch: 1 })).resolves.toBe(false);

    await expect(store.getGate('run-gate-1')).resolves.toEqual({
      epoch: 1,
      hasEmittedVisibleStream: false,
      inFlightWriteCount: 0,
      handoffRequested: false,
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
    await expect(store.deleteGate('run-gate-1')).resolves.toBe(true);
    await expect(store.getGate('run-gate-1')).resolves.toBeUndefined();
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

    const firstClaim = await store.claimTakeoverEpoch({ runId: 'run-gate-2', targetEpoch: 2 });
    expect(firstClaim.decision).toBe('resume');
    expect(firstClaim.reason).toBe('ok');
    expect(firstClaim.epoch).toBe(2);
    expect(firstClaim.gate?.leaseExpectedValue).toBe('lease-worker-1');
    expect(firstClaim.gate?.usageId).toBe('usage-2');
    expect(firstClaim.gate?.handoffReason).toBe('shutdown');

    const duplicateClaim = await store.claimTakeoverEpoch({ runId: 'run-gate-2', targetEpoch: 2 });
    expect(duplicateClaim.decision).toBe('stale_epoch');

    await expect(
      store.requestHandoffIfSafe({ runId: 'run-gate-2', expectedEpoch: 2 })
    ).resolves.toEqual({ allowed: false, reason: 'max_epochs' });
    const thirdClaim = await store.claimTakeoverEpoch({ runId: 'run-gate-2', targetEpoch: 3 });
    expect(thirdClaim.decision).toBe('redline_interrupted');
    expect(thirdClaim.reason).toBe('max_epochs');

    await store.initGate({ runId: 'run-gate-3', epoch: 1 });
    await store.enterNonIdempotentWrite({ runId: 'run-gate-3', epoch: 1 });
    await expect(
      store.requestHandoffIfSafe({ runId: 'run-gate-3', expectedEpoch: 1 })
    ).resolves.toEqual({ allowed: false, reason: 'in_flight_write' });
    const inFlightClaim = await store.claimTakeoverEpoch({ runId: 'run-gate-3', targetEpoch: 2 });
    expect(inFlightClaim.decision).toBe('redline_interrupted');
    expect(inFlightClaim.reason).toBe('in_flight_write');

    const missingClaim = await store.claimTakeoverEpoch({
      runId: 'run-gate-missing',
      targetEpoch: 2
    });
    expect(missingClaim.decision).toBe('missing');
    expect(missingClaim.reason).toBe('missing');
  });
});
