import { describe, expect, it, vi } from 'vitest';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  createSubAgentStreamStore,
  isTerminalToolWithoutSubAgentRef
} from '@/components/core/chat/ChatContainer/ChatBox/utils/subAgentStreamStore';

describe('createSubAgentStreamStore', () => {
  it('isolates subscriptions per pathKey, cleans up on unsubscribe, and bails out on no-op deltas', () => {
    const store = createSubAgentStreamStore();
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubA = store.subscribe('call_a', listenerA);
    const unsubB = store.subscribe('call_b', listenerB);

    const emptyRef = store.getSnapshot('call_a');
    expect(emptyRef).toEqual([]);
    expect(store.getSnapshot('call_b')).toBe(emptyRef);

    store.applyEvents([
      {
        toolCallPath: ['call_a'],
        message: { event: SseResponseEventEnum.answer, text: 'hello' }
      }
    ]);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).not.toHaveBeenCalled();
    expect(store.getSnapshot('call_a')).toEqual([{ id: undefined, text: { content: 'hello' } }]);

    // Orphan tool delta produces no change -> listener must NOT wake
    store.applyEvents([
      {
        toolCallPath: ['call_a'],
        message: {
          event: SseResponseEventEnum.toolParams,
          tool: { id: 'missing', params: '{}' }
        }
      }
    ]);
    expect(listenerA).toHaveBeenCalledTimes(1);

    unsubA();
    store.applyEvents([
      {
        toolCallPath: ['call_a'],
        message: { event: SseResponseEventEnum.answer, text: ' world' }
      }
    ]);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot('call_a')[0]?.text?.content).toBe('hello world');

    unsubB();
  });

  it('clears live snapshots and notifies subscribed listeners on reset', () => {
    const store = createSubAgentStreamStore();
    const listener = vi.fn();
    const unsub = store.subscribe('call_a', listener);

    store.applyEvents([
      {
        toolCallPath: ['call_a'],
        message: { event: SseResponseEventEnum.answer, text: 'live' }
      }
    ]);
    expect(store.getSnapshot('call_a')).toHaveLength(1);

    store.reset();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot('call_a')).toEqual([]);

    // Repeated reset on an empty store is a no-op
    store.reset();
    expect(listener).toHaveBeenCalledTimes(2);
    unsub();
  });

  it('clearPath removes exact target subtree and nested terminal toolResponse retracts unpersisted runs only', () => {
    const store = createSubAgentStreamStore();
    const ans = (toolCallPath: string[], text: string) => ({
      toolCallPath,
      message: { event: SseResponseEventEnum.answer as const, text }
    });
    const call = (toolCallPath: string[], id: string) => ({
      toolCallPath,
      message: {
        event: SseResponseEventEnum.toolCall as const,
        tool: { id, toolName: id, toolAvatar: '', functionName: id, params: '{}' }
      }
    });
    const listeners = {
      a: vi.fn(),
      aSub: vi.fn(),
      aSibling: vi.fn(),
      blocked: vi.fn(),
      blockedLeaf: vi.fn(),
      ok: vi.fn(),
      paused: vi.fn()
    };
    const unsubs = [
      store.subscribe('call_a', listeners.a),
      store.subscribe('call_a/sub_1', listeners.aSub),
      store.subscribe('call_a_2', listeners.aSibling),
      store.subscribe('root/call_blocked', listeners.blocked),
      store.subscribe('root/call_blocked/leaf', listeners.blockedLeaf),
      store.subscribe('root/call_ok', listeners.ok),
      store.subscribe('root/call_paused', listeners.paused)
    ];

    store.applyEvents([
      ans(['call_a'], 'd1'),
      ans(['call_a', 'sub_1'], 'd2'),
      ans(['call_a_2'], 'sibling'),
      call(['root'], 'call_blocked'),
      call(['root'], 'call_ok'),
      call(['root'], 'call_paused'),
      ans(['root', 'call_blocked'], 'blocked'),
      ans(['root', 'call_blocked', 'leaf'], 'leaf'),
      ans(['root', 'call_ok'], 'persisted'),
      ans(['root', 'call_paused'], 'paused')
    ]);
    Object.values(listeners).forEach((fn) => fn.mockClear());

    store.clearPath([]);
    store.clearPath(['missing']);
    expect(listeners.a).not.toHaveBeenCalled();

    store.clearPath(['call_a']);
    expect([store.getSnapshot('call_a'), store.getSnapshot('call_a/sub_1')]).toEqual([[], []]);
    expect(store.getSnapshot('call_a_2')).toEqual([
      { id: undefined, text: { content: 'sibling' } }
    ]);
    expect([
      listeners.a.mock.calls.length,
      listeners.aSub.mock.calls.length,
      listeners.aSibling.mock.calls.length
    ]).toEqual([1, 1, 0]);

    store.applyEvents([
      {
        toolCallPath: ['root'],
        message: {
          event: SseResponseEventEnum.toolResponse,
          tool: { id: 'call_blocked', response: MODERATION_BLOCKED_REPLACE_TEXT }
        }
      },
      {
        toolCallPath: ['root'],
        message: {
          event: SseResponseEventEnum.toolResponse,
          tool: {
            id: 'call_ok',
            response: 'done',
            subAgentRef: {
              subSessionId: '68ad85a7463006c963799a05',
              runSeq: 1,
              status: 'completed'
            }
          }
        }
      },
      {
        toolCallPath: ['root'],
        message: {
          event: SseResponseEventEnum.toolResponse,
          tool: { id: 'call_paused', response: 'none' }
        }
      }
    ]);

    expect([
      store.getSnapshot('root/call_blocked'),
      store.getSnapshot('root/call_blocked/leaf')
    ]).toEqual([[], []]);
    expect([listeners.blocked.mock.calls.length, listeners.blockedLeaf.mock.calls.length]).toEqual([
      1, 1
    ]);
    expect(store.getSnapshot('root/call_ok')).toEqual([
      { id: undefined, text: { content: 'persisted' } }
    ]);
    expect(store.getSnapshot('root/call_paused')).toEqual([
      { id: undefined, text: { content: 'paused' } }
    ]);
    expect([listeners.ok.mock.calls.length, listeners.paused.mock.calls.length]).toEqual([0, 0]);
    expect(store.getSnapshot('root')[0]?.tools?.[0]?.response).toBe(
      MODERATION_BLOCKED_REPLACE_TEXT
    );
    unsubs.forEach((unsub) => unsub());
  });

  it.each([
    [undefined, false],
    [{ id: 'c1' }, false],
    [{ id: 'c1', response: 'none' }, false],
    [
      {
        id: 'c1',
        response: 'ok',
        subAgentRef: { subSessionId: 's1', runSeq: 1, status: 'completed' as const }
      },
      false
    ],
    [{ id: 'c1', response: MODERATION_BLOCKED_REPLACE_TEXT }, true],
    [{ id: 'c1', response: 'Stopped by user' }, true]
  ])('isTerminalToolWithoutSubAgentRef(%j) === %s', (tool, expected) => {
    expect(isTerminalToolWithoutSubAgentRef(tool)).toBe(expected);
  });
});
