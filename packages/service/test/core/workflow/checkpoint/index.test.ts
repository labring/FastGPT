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
    params: {
      description: 'Pick one',
      userSelectOptions: [{ key: 'k1', value: 'V1' }]
    }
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
      [nodeId]: {
        entryMode: 'mid_node',
        consumedIncomingEdges: { [edgeKey]: 'active' }
      }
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
  upsertActive: vi.fn().mockImplementation(async ({ data, now }) =>
    makeCheckpoint({
      teamId: data.teamId,
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      chatId: data.chatId,
      aiChatItemDataId: data.aiChatItemDataId,
      usageId: data.usageId,
      scopes: data.scopes,
      pendingInterrupts: data.pendingInterrupts,
      createdAt: now ?? new Date(),
      updatedAt: now ?? new Date(),
      expiresAt: data.expiresAt
    })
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
  it('isolates sibling & encoded scopes via cloneDeep so clearScope never mutates input or collides across node1/node10', () => {
    const intTarget = makeInterrupt({
      interruptId: 'int-10',
      scopePath: 'root/node10/sub%2Fleaf',
      rootEntryNodeId: 'node10',
      sourceNodeId: 'sub/leaf'
    });
    const inputCheckpoint = {
      scopes: {
        root: { dag: makeCursor('node10') },
        'root/node1': { nodeState: { id: 1 } },
        'root/node10': { nodeState: { id: 10 } },
        'root/node10/body': { dag: makeCursor('sub/leaf') }
      },
      pendingInterrupts: [intTarget, makeInterrupt({ interruptId: 'int-sibling' })]
    };

    const rootCtx = createWorkflowCheckpointContext({ checkpoint: inputCheckpoint });
    const node1Ctx = rootCtx.forkScope('node1');
    const node10Ctx = rootCtx.forkScope('node10');
    const specialChild = node10Ctx.forkScope('sub/leaf');

    expect(rootCtx.isResuming).toBe(true);
    expect(node1Ctx.isOnResumePath()).toBe(false);
    expect(node10Ctx.isOnResumePath()).toBe(true);
    expect(specialChild.scopePath).toBe('root/node10/sub%2Fleaf');
    expect(specialChild.isOnResumePath()).toBe(true);

    // 清理 node1 不影响前缀相近的 node10 及其子树，也不反向修改入参 checkpoint
    node1Ctx.clearScope();
    const snapshot = rootCtx.snapshotScopes();
    expect(snapshot['root/node1']).toBeUndefined();
    expect(snapshot['root/node10']).toEqual({ nodeState: { id: 10 } });
    expect(snapshot['root/node10/body']).toEqual({ dag: makeCursor('sub/leaf') });
    expect(inputCheckpoint.scopes['root/node1']).toEqual({ nodeState: { id: 1 } });
  });

  it('enforces one-shot popping on readDagCursor, readNodeState (with Zod validation), and consumeLeafInterrupt', () => {
    const LocalStateSchema = z.object({ iteration: z.number() });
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
          'root/badScope': { nodeState: { iteration: 'not-a-number' } },
          'root/loop1/body': { dag: makeCursor('select1') }
        },
        pendingInterrupts: [leafInterrupt]
      }
    });

    const loopCtx = rootCtx.forkScope('loop1');
    const bodyCtx = loopCtx.forkScope('body');
    const leafCtx = bodyCtx.forkScope('select1');

    // 损坏的 nodeState 校验失败安全降级为 undefined
    expect(rootCtx.forkScope('badScope').readNodeState(LocalStateSchema)).toBeUndefined();

    // 首次读取命中，二次循环回连/重入返回 undefined
    expect(loopCtx.readNodeState(LocalStateSchema)).toEqual({ iteration: 3 });
    expect(loopCtx.readNodeState(LocalStateSchema)).toBeUndefined();
    expect(bodyCtx.readDagCursor()).toEqual(makeCursor('select1'));
    expect(bodyCtx.readDagCursor()).toBeUndefined();

    // 类型或 nodeId 不匹配时不消费；命中后严格一次性消费
    expect(leafCtx.consumeLeafInterrupt('userInput', 'select1')).toBeUndefined();
    expect(leafCtx.consumeLeafInterrupt('userSelect', 'otherNode')).toBeUndefined();
    expect(leafCtx.consumeLeafInterrupt('userSelect', 'select1')).toEqual({
      interruptId: 'int-loop-select'
    });
    expect(leafCtx.consumeLeafInterrupt('userSelect', 'select1')).toBeUndefined();
  });

  it('propagates bypass: true to descendants and blocks all resume reads & leaf consumption', () => {
    const rootCtx = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {
          'root/loop1/body': { dag: makeCursor('select1'), nodeState: { k: 'v' } }
        },
        pendingInterrupts: [
          makeInterrupt({
            interruptId: 'int-leaf',
            scopePath: 'root/loop1/body/select1',
            rootEntryNodeId: 'loop1',
            sourceNodeId: 'select1'
          })
        ]
      }
    });

    const bypassedBody = rootCtx.forkScope('loop1').forkScope('body', { bypass: true });
    const bypassedLeaf = bypassedBody.forkScope('select1');

    expect(bypassedBody.isResuming).toBe(false);
    expect(bypassedBody.isOnResumePath()).toBe(false);
    expect(bypassedBody.readDagCursor()).toBeUndefined();
    expect(bypassedBody.readNodeState(z.object({ k: z.string() }))).toBeUndefined();
    expect(bypassedLeaf.isOnResumePath()).toBe(false);
    expect(bypassedLeaf.consumeLeafInterrupt('userSelect', 'select1')).toBeUndefined();
  });
});

describe('WorkflowCheckpointService', () => {
  const fixedNow = new Date('2026-06-01T10:00:00.000Z');

  it('saves suspended checkpoint with 7d active TTL and sorts paymentPause priority 0 first while preserving relative order', async () => {
    const repo = createFakeRepo();
    const service = new WorkflowCheckpointService({ checkpointRepo: repo, now: () => fixedNow });
    const business1 = makeInterrupt({ interruptId: 'biz-1', priority: 1 });
    const business2 = makeInterrupt({ interruptId: 'biz-2', priority: 1 });
    const payment = makeInterrupt({
      interruptId: 'pay-1',
      priority: 0,
      prompt: { type: 'paymentPause', params: { description: 'Pay' } }
    });

    await service.saveSuspendedCheckpoint({
      teamId: createEntityId(),
      sourceType: ChatSourceTypeEnum.app,
      sourceId: createEntityId(),
      chatId: 'chat-1',
      aiChatItemDataId: 'ai-2',
      scopes: { root: {} },
      pendingInterrupts: [business1, business2, payment]
    });

    expect(repo.upsertActive).toHaveBeenCalledWith(
      expect.objectContaining({
        now: fixedNow,
        data: expect.objectContaining({
          aiChatItemDataId: 'ai-2',
          pendingInterrupts: [payment, business1, business2],
          expiresAt: new Date(
            fixedNow.getTime() + DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS * 1000
          )
        })
      })
    );
  });

  it('resolves implicit/explicit interruptId, rejects stale IDs with UserError, and handles idempotent cancel safely', async () => {
    const active = makeCheckpoint({
      pendingInterrupts: [
        makeInterrupt({ interruptId: 'int-head' }),
        makeInterrupt({ interruptId: 'int-second' })
      ]
    });
    const repo = createFakeRepo({ findActiveByChat: vi.fn().mockResolvedValue(active) });
    const service = new WorkflowCheckpointService({ checkpointRepo: repo, now: () => fixedNow });
    const scope = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: active.sourceId,
      chatId: active.chatId
    };

    // 省略 interruptId 自动命中队首；显式指定可命中队列内指定项
    expect(await service.resolveActiveForResume(scope)).toEqual({
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt: active.pendingInterrupts[0]
    });
    expect(await service.resolveActiveForResume({ ...scope, interruptId: 'int-second' })).toEqual({
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt: active.pendingInterrupts[1]
    });

    // 显式不匹配或断点已过期必须抛出 UserError；无断点且省略 interruptId 返回 none
    await expect(
      service.resolveActiveForResume({ ...scope, interruptId: 'stale-int' })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));

    // cancel 不匹配不误删活跃断点；匹配时物理删除
    expect(
      await service.resolveActiveForResume({
        ...scope,
        interruptId: 'old-int',
        interruptAction: 'cancel'
      })
    ).toEqual({ kind: 'cancelled' });
    expect(repo.deleteById).not.toHaveBeenCalled();

    expect(
      await service.resolveActiveForResume({
        ...scope,
        interruptId: 'int-head',
        interruptAction: 'cancel'
      })
    ).toEqual({
      kind: 'cancelled',
      cancelledCheckpoint: active,
      cancelledInterrupt: active.pendingInterrupts[0]
    });
    expect(repo.deleteById).toHaveBeenCalledWith({ id: active._id, tx: undefined });

    vi.mocked(repo.findActiveByChat).mockResolvedValueOnce(null);
    expect(await service.resolveActiveForResume(scope)).toEqual({ kind: 'none' });
    vi.mocked(repo.findActiveByChat).mockResolvedValueOnce(null);
    await expect(
      service.resolveActiveForResume({ ...scope, interruptId: 'expired-int' })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
  });

  it('deletes submit checkpoints immediately and marks query checkpoints consumed with 24h TTL', async () => {
    const repo = createFakeRepo();
    const service = new WorkflowCheckpointService({ checkpointRepo: repo, now: () => fixedNow });

    const submitCkpt = makeCheckpoint({
      pendingInterrupts: [makeInterrupt({ continuationMode: 'submit' })]
    });
    await service.completeCheckpoint({ checkpoint: submitCkpt });
    expect(repo.deleteById).toHaveBeenCalledWith({ id: submitCkpt._id, tx: undefined });
    expect(repo.markConsumed).not.toHaveBeenCalled();

    const queryCkpt = makeCheckpoint({
      pendingInterrupts: [makeInterrupt({ continuationMode: 'query' })]
    });
    await service.completeCheckpoint({
      checkpoint: queryCkpt,
      answeredByDataId: 'human-reply-2'
    });
    expect(repo.markConsumed).toHaveBeenCalledWith({
      id: queryCkpt._id,
      answeredByDataId: 'human-reply-2',
      expiresAt: new Date(
        fixedNow.getTime() + DEFAULT_WORKFLOW_CHECKPOINT_CONSUMED_TTL_SECONDS * 1000
      ),
      now: fixedNow,
      tx: undefined
    });
  });

  it('reopens consumed checkpoint on soft-delete only when canReopen predicate confirms eligibility', async () => {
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

    await service.reopenConsumedOnSoftDelete({
      ...scope,
      deletedDataIds: ['human-2'],
      canReopen: async () => false
    });
    expect(repo.reopenConsumed).not.toHaveBeenCalled();

    await service.reopenConsumedOnSoftDelete({
      ...scope,
      deletedDataIds: ['human-2'],
      canReopen: async () => true
    });
    const expectedExpiresAt = new Date(
      fixedNow.getTime() + DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS * 1000
    );
    expect(repo.reopenConsumed).toHaveBeenCalledWith({
      id: consumed._id,
      expiresAt: expectedExpiresAt,
      now: fixedNow,
      tx: undefined
    });
  });
});
