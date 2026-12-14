import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  encodeEdgeStateKey,
  type DagCursor,
  type PendingInterruptEntry
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type {
  WorkflowCheckpointDomainDTO,
  WorkflowCheckpointRepository
} from '@fastgpt/dal/db/repos/workflowCheckpoint/repo.type';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import {
  DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS,
  DEFAULT_WORKFLOW_CHECKPOINT_CONSUMED_TTL_SECONDS,
  WORKFLOW_INTERRUPT_EXPIRED_ERROR,
  WorkflowCheckpointService
} from '@fastgpt/service/core/workflow/checkpoint/service';

const makeInterrupt = (overrides: Partial<PendingInterruptEntry> = {}): PendingInterruptEntry => ({
  interruptId: 'int-1',
  scopePath: 'root/select1',
  continuationMode: 'submit',
  priority: 1,
  rootEntryNodeId: 'select1',
  sourceNodeId: 'select1',
  prompt: {
    type: 'userSelect',
    params: { description: 'Pick', userSelectOptions: [{ key: 'k1', value: 'V1' }] }
  },
  ...overrides
});

const makeCursor = (nodeId: string): DagCursor => {
  const edgeKey = encodeEdgeStateKey({
    source: 'start',
    sourceHandle: 'start-right',
    target: nodeId,
    targetHandle: `${nodeId}-left`
  });
  return {
    pausedNodes: {
      [nodeId]: { entryMode: 'mid_node', consumedIncomingEdges: { [edgeKey]: 'active' } }
    },
    edgeStates: { [edgeKey]: 'active' },
    nodeOutputs: [{ nodeId: 'start', key: 'userChatInput', value: 'hi' }],
    skipNodeQueue: []
  };
};

const makeCheckpoint = (
  overrides: Partial<WorkflowCheckpointDomainDTO> = {}
): WorkflowCheckpointDomainDTO => {
  const now = new Date('2026-06-01T10:00:00.000Z');
  return {
    _id: createEntityId(),
    teamId: createEntityId(),
    sourceType: ChatSourceTypeEnum.app,
    sourceId: createEntityId(),
    chatId: 'chat-1',
    aiChatItemDataId: 'ai-1',
    status: 'active',
    scopes: {},
    pendingInterrupts: [makeInterrupt()],
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS * 1000),
    ...overrides
  };
};

const createFakeRepo = (
  overrides: Partial<WorkflowCheckpointRepository> = {}
): WorkflowCheckpointRepository => ({
  findActiveByChat: vi.fn().mockResolvedValue(null),
  findActiveHeadInterruptIdByChat: vi.fn().mockResolvedValue(null),
  upsertActive: vi
    .fn()
    .mockImplementation(async ({ data, now }) =>
      makeCheckpoint({ ...data, createdAt: now ?? new Date(), updatedAt: now ?? new Date() })
    ),
  markConsumed: vi.fn().mockResolvedValue(true),
  findLatestConsumedByAnsweredDataIds: vi.fn().mockResolvedValue(null),
  reopenConsumed: vi.fn().mockResolvedValue(true),
  deleteById: vi.fn().mockResolvedValue(1),
  deleteByChat: vi.fn().mockResolvedValue(1),
  deleteByAiChatItemDataIds: vi.fn().mockResolvedValue(1),
  deleteByChats: vi.fn().mockResolvedValue(1),
  deleteBySource: vi.fn().mockResolvedValue(1),
  ...overrides
});

describe('createWorkflowCheckpointContext', () => {
  it('isolates sibling & encoded scopes via cloneDeep without mutating input or colliding across prefixes', () => {
    const intTarget = makeInterrupt({
      interruptId: 'int-10',
      scopePath: 'root/node10/sub%2Fleaf',
      rootEntryNodeId: 'node10',
      sourceNodeId: 'sub/leaf'
    });
    const input = {
      scopes: {
        root: { dag: makeCursor('node10') },
        'root/node1': { nodeState: { id: 1 } },
        'root/node10': { nodeState: { id: 10 } },
        'root/node10/body': { dag: makeCursor('sub/leaf') }
      },
      pendingInterrupts: [intTarget, makeInterrupt({ interruptId: 'int-sibling' })]
    };

    const rootCtx = createWorkflowCheckpointContext({ checkpoint: input });
    const node1Ctx = rootCtx.forkScope('node1');
    const specialChild = rootCtx.forkScope('node10').forkScope('sub/leaf');

    expect(node1Ctx.isOnResumePath()).toBe(false);
    expect(specialChild.scopePath).toBe('root/node10/sub%2Fleaf');
    expect(specialChild.isOnResumePath()).toBe(true);

    node1Ctx.clearScope();
    const snapshot = rootCtx.snapshotScopes();
    expect(snapshot['root/node1']).toBeUndefined();
    expect(snapshot['root/node10']).toEqual({ nodeState: { id: 10 } });
    expect(snapshot['root/node10/body']).toEqual({ dag: makeCursor('sub/leaf') });
    expect(input.scopes['root/node1']).toEqual({ nodeState: { id: 1 } });
  });

  it('enforces one-shot popping, Zod validation, and bypass propagation on all resume reads', () => {
    const LocalSchema = z.object({ iteration: z.number() });
    const leafInterrupt = makeInterrupt({
      interruptId: 'int-loop-select',
      scopePath: 'root/loop1/body/select1',
      rootEntryNodeId: 'loop1',
      sourceNodeId: 'select1'
    });
    const rootCtx = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {
          'root/loop1': { nodeState: { iteration: 3 } },
          'root/badScope': { nodeState: { iteration: 'bad' } },
          'root/loop1/body': { dag: makeCursor('select1') }
        },
        pendingInterrupts: [leafInterrupt]
      }
    });

    const loopCtx = rootCtx.forkScope('loop1');
    const bodyCtx = loopCtx.forkScope('body');
    const leafCtx = bodyCtx.forkScope('select1');

    expect(rootCtx.forkScope('badScope').readNodeState(LocalSchema)).toBeUndefined();
    expect(loopCtx.readNodeState(LocalSchema)).toEqual({ iteration: 3 });
    expect(loopCtx.readNodeState(LocalSchema)).toBeUndefined();
    expect(bodyCtx.readDagCursor()).toEqual(makeCursor('select1'));
    expect(bodyCtx.readDagCursor()).toBeUndefined();
    expect(leafCtx.consumeLeafInterrupt('userInput', 'select1')).toBeUndefined();
    expect(leafCtx.consumeLeafInterrupt('userSelect', 'other')).toBeUndefined();
    expect(leafCtx.consumeLeafInterrupt('userSelect', 'select1')).toEqual({
      interruptId: 'int-loop-select'
    });
    expect(leafCtx.consumeLeafInterrupt('userSelect', 'select1')).toBeUndefined();

    const bypassedLeaf = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: { 'root/loop1/body': { dag: makeCursor('select1'), nodeState: { iteration: 1 } } },
        pendingInterrupts: [leafInterrupt]
      }
    })
      .forkScope('loop1')
      .forkScope('body', { bypass: true })
      .forkScope('select1');
    expect(bypassedLeaf.isResuming).toBe(false);
    expect(bypassedLeaf.isOnResumePath()).toBe(false);
    expect(bypassedLeaf.consumeLeafInterrupt('userSelect', 'select1')).toBeUndefined();
  });
});

describe('WorkflowCheckpointService', () => {
  const fixedNow = new Date('2026-06-01T10:00:00.000Z');

  it('sorts priority-0 paymentPause first with 7d TTL, resolves/cancels safely, and enforces stale-ID errors', async () => {
    const biz1 = makeInterrupt({ interruptId: 'biz-1' });
    const biz2 = makeInterrupt({ interruptId: 'biz-2' });
    const pay = makeInterrupt({
      interruptId: 'pay-1',
      priority: 0,
      prompt: { type: 'paymentPause', params: { description: 'Pay' } }
    });
    const active = makeCheckpoint({ pendingInterrupts: [biz1, biz2] });
    const repo = createFakeRepo({ findActiveByChat: vi.fn().mockResolvedValue(active) });
    const service = new WorkflowCheckpointService({ checkpointRepo: repo, now: () => fixedNow });
    const scope = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: active.sourceId,
      chatId: active.chatId
    };

    await service.saveSuspendedCheckpoint({
      ...scope,
      teamId: active.teamId,
      aiChatItemDataId: 'ai-2',
      scopes: { root: {} },
      pendingInterrupts: [biz1, biz2, pay]
    });
    expect(repo.upsertActive).toHaveBeenCalledWith(
      expect.objectContaining({
        now: fixedNow,
        data: expect.objectContaining({
          pendingInterrupts: [pay, biz1, biz2],
          expiresAt: new Date(
            fixedNow.getTime() + DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS * 1000
          )
        })
      })
    );

    expect(await service.resolveActiveForResume(scope)).toEqual({
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt: biz1
    });
    expect(await service.resolveActiveForResume({ ...scope, interruptId: 'biz-2' })).toEqual({
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt: biz2
    });
    await expect(
      service.resolveActiveForResume({ ...scope, interruptId: 'stale' })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
    await expect(
      service.resolveActiveForResume({ ...scope, interruptId: 'stale', interruptAction: 'cancel' })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
    expect(repo.deleteById).not.toHaveBeenCalled();

    expect(
      await service.resolveActiveForResume({
        ...scope,
        interruptId: 'biz-1',
        interruptAction: 'cancel'
      })
    ).toEqual({ kind: 'cancelled', cancelledCheckpoint: active });
    expect(repo.deleteById).toHaveBeenCalledWith({ id: active._id, tx: undefined });

    vi.mocked(repo.findActiveByChat).mockResolvedValueOnce(null);
    expect(await service.resolveActiveForResume(scope)).toEqual({ kind: 'none' });
    vi.mocked(repo.findActiveByChat).mockResolvedValueOnce(null);
    expect(
      await service.resolveActiveForResume({
        ...scope,
        interruptId: 'expired',
        interruptAction: 'cancel'
      })
    ).toEqual({ kind: 'cancelled' });
    vi.mocked(repo.findActiveByChat).mockResolvedValueOnce(null);
    await expect(
      service.resolveActiveForResume({ ...scope, interruptId: 'expired' })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));

    vi.mocked(repo.findActiveHeadInterruptIdByChat).mockResolvedValueOnce('biz-1');
    expect(await service.findActiveHeadInterruptIdByChat(scope)).toBe('biz-1');
  });

  it('completes submit by delete, query by 24h consumed, and reopens consumed only when canReopen allows', async () => {
    const consumed = makeCheckpoint({ status: 'consumed', answeredByDataId: 'human-2' });
    const repo = createFakeRepo({
      findLatestConsumedByAnsweredDataIds: vi.fn().mockResolvedValue(consumed)
    });
    const service = new WorkflowCheckpointService({ checkpointRepo: repo, now: () => fixedNow });
    const scope = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: consumed.sourceId,
      chatId: consumed.chatId
    };

    const submitCkpt = makeCheckpoint({
      pendingInterrupts: [makeInterrupt({ continuationMode: 'submit' })]
    });
    await service.completeCheckpoint({ checkpoint: submitCkpt });
    expect(repo.deleteById).toHaveBeenCalledWith({ id: submitCkpt._id, tx: undefined });

    const queryCkpt = makeCheckpoint({
      pendingInterrupts: [makeInterrupt({ continuationMode: 'query' })]
    });
    await service.completeCheckpoint({ checkpoint: queryCkpt, answeredByDataId: 'reply-2' });
    expect(repo.markConsumed).toHaveBeenCalledWith({
      id: queryCkpt._id,
      answeredByDataId: 'reply-2',
      expiresAt: new Date(
        fixedNow.getTime() + DEFAULT_WORKFLOW_CHECKPOINT_CONSUMED_TTL_SECONDS * 1000
      ),
      now: fixedNow,
      tx: undefined
    });

    expect(
      await service.reopenConsumedOnSoftDelete({
        ...scope,
        deletedDataIds: ['human-2'],
        canReopen: () => false
      })
    ).toBeNull();
    expect(repo.reopenConsumed).not.toHaveBeenCalled();

    expect(
      await service.reopenConsumedOnSoftDelete({
        ...scope,
        deletedDataIds: ['human-2'],
        canReopen: () => true
      })
    ).toEqual(consumed);
    expect(repo.reopenConsumed).toHaveBeenCalledWith({
      id: consumed._id,
      expiresAt: new Date(
        fixedNow.getTime() + DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS * 1000
      ),
      now: fixedNow,
      tx: undefined
    });
  });
});
