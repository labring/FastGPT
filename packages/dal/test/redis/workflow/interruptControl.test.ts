import { describe, expect, it, vi } from 'vitest';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  getWorkflowCommandChannel,
  getWorkflowInterruptControlKeys,
  WorkflowInterruptControlStore,
  type WorkflowInterruptControlRedisClient
} from '@fastgpt/dal/redis/workflow/interruptControl';
import { toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime/keyspace';

const makeInterrupt = (id: string, nodeName = 'Form Node'): PendingInterruptEntry => ({
  interruptId: id,
  scopePath: `root/${id}`,
  priority: 1,
  rootEntryNodeId: id,
  sourceNodeId: id,
  nodeName,
  prompt: {
    type: 'userSelect',
    params: {
      description: 'Choose',
      userSelectOptions: [{ key: 'k1', value: 'Yes' }]
    }
  }
});

/** 最小语义模拟器，严格按 Lua 脚本语义校验 KEYS 单槽位、ARGV 频道传递、原子状态机与幂等去重。 */
const createSimulatedRedis = () => {
  let state: string | undefined;
  const active = new Map<string, string>();
  const cmds: string[] = [];
  const consumed = new Set<string>();
  const published: Array<{ channel: string; message: string }> = [];
  const evalCalls: Array<{ keys: readonly string[]; args: readonly (string | number)[] }> = [];

  const redis: WorkflowInterruptControlRedisClient = {
    evalScript: vi.fn(async ({ script, keys, args = [] }) => {
      evalCalls.push({ keys, args });

      if (script.includes('SET", KEYS[1], "RUNNING"')) {
        active.clear();
        cmds.length = 0;
        consumed.clear();
        state = 'RUNNING';
        return 'OK';
      }

      if (script.includes('HSET", KEYS[2]')) {
        const id = String(args[0]);
        const json = String(args[1]);
        if (state !== 'RUNNING' || consumed.has(id)) return 0;
        active.set(id, json);
        return 1;
      }

      if (script.includes('hot_accepted')) {
        if (!state) return ['not_running'];
        if (state !== 'RUNNING') return ['closing'];
        const count = Number(args[2]);
        const seen = new Set<string>();
        for (let i = 1; i <= count; i += 1) {
          const id = String(args[2 + i * 2 - 1]);
          if (seen.has(id)) return ['invalid_interrupt', id];
          seen.add(id);
          if (!active.has(id)) {
            if (consumed.has(id)) return ['already_submitted', id];
            return ['invalid_interrupt', id];
          }
        }
        const accepted: string[] = ['hot_accepted'];
        for (let i = 1; i <= count; i += 1) {
          const id = String(args[2 + i * 2 - 1]);
          const cmdJson = String(args[2 + i * 2]);
          active.delete(id);
          consumed.add(id);
          cmds.push(cmdJson);
          accepted.push(id);
        }
        published.push({ channel: String(args[1]), message: 'wake' });
        return accepted;
      }

      if (script.includes('has_pending_cmds')) {
        if (cmds.length > 0) {
          const drained = cmds.splice(0, cmds.length);
          return ['has_pending_cmds', drained];
        }
        if (!state) return ['not_running'];
        state = 'CLOSING';
        return ['closing'];
      }

      if (script.includes('LRANGE", KEYS[1]')) {
        return cmds.splice(0, cmds.length);
      }

      if (script.includes('HVALS", KEYS[2]')) {
        if (state !== 'RUNNING') return [];
        return Array.from(active.values());
      }

      if (script.includes('DEL", KEYS[1], KEYS[2], KEYS[3], KEYS[4]')) {
        state = undefined;
        active.clear();
        cmds.length = 0;
        consumed.clear();
        return 4;
      }

      throw new Error(`Unhandled script in test stub: ${script}`);
    }),
    createDynamicChannelSubscriber: vi.fn()
  };

  return { redis, published, evalCalls };
};

describe('WorkflowInterruptControlStore', () => {
  it('enforces single-slot Cluster hash tags on all 4 keys and escapes braces in runId', () => {
    const keys = getWorkflowInterruptControlKeys('run:{weird}:1');
    const hashTags = Object.values(keys).map((k) => {
      const match = k.match(/\{([^}]+)\}/);
      return match?.[1];
    });
    expect(new Set(hashTags).size).toBe(1);
    expect(hashTags[0]).toBe('run%3A%7Bweird%7D%3A1');
  });

  it('handles RUNNING -> submitHotAnswers (atomic batch + idempotency) -> tryBeginClosing fence -> cleanup', async () => {
    const { redis, published, evalCalls } = createSimulatedRedis();
    const store = new WorkflowInterruptControlStore({ redis });
    const runId = 'run-hot-1';

    await store.initRun({ runId });
    expect(await store.registerActiveInterrupt({ runId, entry: makeInterrupt('int-a') })).toBe(
      true
    );
    expect(await store.registerActiveInterrupt({ runId, entry: makeInterrupt('int-b') })).toBe(
      true
    );

    const live = await store.listActiveInterrupts({ runId });
    expect(live.map((e) => e.interruptId).sort()).toEqual(['int-a', 'int-b']);

    // Atomic batch rejection: if one ID is invalid, neither is consumed
    expect(
      await store.submitHotAnswers({
        runId,
        answers: [
          { interruptId: 'int-a', payload: 'Yes' },
          { interruptId: 'missing', payload: 'No' }
        ]
      })
    ).toEqual({ status: 'invalid_interrupt', interruptId: 'missing' });

    // Valid submit of int-a publishes doorbell to ARGV channel (never in KEYS)
    expect(
      await store.submitHotAnswers({
        runId,
        answers: [{ interruptId: 'int-a', payload: 'Yes' }]
      })
    ).toEqual({ status: 'hot_accepted', acceptedInterruptIds: ['int-a'] });

    expect(published).toEqual([
      { channel: toPhysicalRedisKey(getWorkflowCommandChannel(runId)), message: 'wake' }
    ]);
    const submitEval = evalCalls.at(-1)!;
    expect(submitEval.keys).toHaveLength(4);
    expect(submitEval.keys.every((k) => k.includes('{run-hot-1}'))).toBe(true);

    // Duplicate submit of int-a returns already_submitted
    expect(
      await store.submitHotAnswers({
        runId,
        answers: [{ interruptId: 'int-a', payload: 'Yes' }]
      })
    ).toEqual({ status: 'already_submitted', interruptId: 'int-a' });

    // tryBeginClosing while cmds still has int-a -> returns has_pending_cmds without flipping to CLOSING
    expect(await store.tryBeginClosing({ runId })).toEqual({
      status: 'has_pending_cmds',
      answers: [{ interruptId: 'int-a', payload: 'Yes' }]
    });

    // Next tryBeginClosing with empty cmds -> atomically flips to CLOSING
    expect(await store.tryBeginClosing({ runId })).toEqual({ status: 'closing' });

    // Late submit after CLOSING -> returns closing (API waits for lease release & falls back to cold resume)
    expect(
      await store.submitHotAnswers({
        runId,
        answers: [{ interruptId: 'int-b', payload: 'Yes' }]
      })
    ).toEqual({ status: 'closing' });

    expect(await store.listActiveInterrupts({ runId })).toEqual([]);

    await store.cleanupRun({ runId });
    expect(
      await store.submitHotAnswers({
        runId,
        answers: [{ interruptId: 'int-b', payload: 'Yes' }]
      })
    ).toEqual({ status: 'not_running' });
  });
});
