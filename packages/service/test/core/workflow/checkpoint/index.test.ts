import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  DagCursor,
  PendingInterruptEntry
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { encodeEdgeStateKey } from '@fastgpt/global/core/workflow/checkpoint/utils';
import type {
  ChatCheckpointDomainDTO,
  ChatCheckpointRepository
} from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import {
  ChatCheckpointService,
  WORKFLOW_INTERRUPT_EXPIRED_ERROR,
  WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR
} from '@fastgpt/service/core/workflow/checkpoint/service';

const makeInterrupt = (overrides: Partial<PendingInterruptEntry> = {}): PendingInterruptEntry => ({
  interruptId: 'int-1',
  scopePath: 'root/select1',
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
  overrides: Partial<ChatCheckpointDomainDTO> = {}
): ChatCheckpointDomainDTO => {
  const now = new Date('2026-06-01T10:00:00.000Z');
  return {
    _id: createEntityId(),
    teamId: createEntityId(),
    sourceType: ChatSourceTypeEnum.app,
    sourceId: createEntityId(),
    chatId: 'chat-1',
    aiChatItemDataId: 'ai-1',
    scopes: {},
    pendingInterrupts: [makeInterrupt()],
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
};

const createFakeRepo = (
  overrides: Partial<ChatCheckpointRepository> = {}
): ChatCheckpointRepository => ({
  findByChat: vi.fn().mockResolvedValue(null),
  findActiveRunByChat: vi.fn().mockResolvedValue(null),
  upsertByChat: vi
    .fn()
    .mockImplementation(async ({ data, now }) =>
      makeCheckpoint({ ...data, createdAt: now ?? new Date(), updatedAt: now ?? new Date() })
    ),
  deleteByChat: vi.fn().mockResolvedValue(1),
  deleteByChats: vi.fn().mockResolvedValue(1),
  deleteBySource: vi.fn().mockResolvedValue(1),
  initActiveRun: vi.fn().mockResolvedValue(undefined),
  registerActiveRunInterrupt: vi.fn().mockResolvedValue(true),
  enqueueActiveRunAnswers: vi.fn().mockResolvedValue({ status: 'not_running' }),
  ackQueuedAnswers: vi.fn().mockResolvedValue(0),
  trySealActiveRun: vi.fn().mockResolvedValue({ status: 'sealed' }),
  clearActiveRun: vi.fn().mockResolvedValue(undefined),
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
      interruptId: 'int-loop-select',
      isStructuredAnswer: false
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

  it('supports multi-interrupt answering map with independent answerPayloads and hot branch scope registration', () => {
    const intA = makeInterrupt({
      interruptId: 'int-a',
      scopePath: 'root/formA',
      rootEntryNodeId: 'formA',
      sourceNodeId: 'formA',
      nodeName: 'Form A',
      prompt: {
        type: 'userInput',
        params: { description: 'Fill A', inputForm: [] }
      }
    });
    const intB = makeInterrupt({
      interruptId: 'int-b',
      scopePath: 'root/selectB',
      rootEntryNodeId: 'selectB',
      sourceNodeId: 'selectB',
      nodeName: 'Select B'
    });

    const ctx = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {
          root: { dag: makeCursor('formA') },
          'root/formA': { nodeState: { step: 1 } },
          'root/selectB': { nodeState: { step: 2 } }
        },
        pendingInterrupts: [intA, intB]
      },
      answeringInterrupts: [
        { entry: intA, payload: { name: 'Alice' } },
        { entry: intB, payload: 'V1' }
      ]
    });

    const formACtx = ctx.forkScope('formA');
    const selectBCtx = ctx.forkScope('selectB');
    expect(formACtx.isOnResumePath()).toBe(true);
    expect(selectBCtx.isOnResumePath()).toBe(true);
    expect(ctx.forkScope('unrelated').isOnResumePath()).toBe(false);

    expect(formACtx.consumeLeafInterrupt('userInput', 'formA')).toEqual({
      interruptId: 'int-a',
      answerPayload: { name: 'Alice' },
      isStructuredAnswer: false
    });
    expect(formACtx.consumeLeafInterrupt('userInput', 'formA')).toBeUndefined();
    expect(selectBCtx.consumeLeafInterrupt('userSelect', 'selectB')).toEqual({
      interruptId: 'int-b',
      answerPayload: 'V1',
      isStructuredAnswer: false
    });

    // Hot branch registration migrates only target subtree from draftScopes -> resumeReadableScopes
    const freshCtx = createWorkflowCheckpointContext();
    const branchCtx = freshCtx.forkScope('branch2');
    branchCtx.writeNodeState({ saved: 42 });
    const nestedCtx = branchCtx.forkScope('inner');
    nestedCtx.writeNodeState({ nested: true });
    freshCtx.forkScope('branch1').writeNodeState({ untouched: true });

    freshCtx.registerHotResumeAnswers([
      {
        entry: makeInterrupt({
          interruptId: 'hot-2',
          scopePath: 'root/branch2/inner',
          rootEntryNodeId: 'branch2',
          sourceNodeId: 'inner'
        }),
        payload: 'HotVal'
      }
    ]);

    expect(freshCtx.forkScope('branch2').isOnResumePath()).toBe(true);
    expect(freshCtx.forkScope('branch1').isOnResumePath()).toBe(false);
    expect(freshCtx.forkScope('branch2').readNodeState(z.object({ saved: z.number() }))).toEqual({
      saved: 42
    });
    expect(
      freshCtx
        .forkScope('branch2')
        .forkScope('inner')
        .readNodeState(z.object({ nested: z.boolean() }))
    ).toEqual({ nested: true });
    expect(
      freshCtx.forkScope('branch2').forkScope('inner').consumeLeafInterrupt('userSelect', 'inner')
    ).toEqual({
      interruptId: 'hot-2',
      answerPayload: 'HotVal',
      isStructuredAnswer: true
    });
    // 已消费条目不再被 isOnResumePath 命中，且次波 registerHotResumeAnswers 会清理前波已消费条目
    expect(freshCtx.forkScope('branch2').isOnResumePath()).toBe(false);
    freshCtx.registerHotResumeAnswers([
      {
        entry: makeInterrupt({
          interruptId: 'hot-3',
          scopePath: 'root/branch1',
          rootEntryNodeId: 'branch1',
          sourceNodeId: 'branch1'
        }),
        payload: 'Wave2'
      }
    ]);
    expect(freshCtx.answeringInterrupts.has('hot-2')).toBe(false);
    expect(freshCtx.answeringInterrupts.has('hot-3')).toBe(true);
    expect(freshCtx.forkScope('branch1').isOnResumePath()).toBe(true);
    expect(freshCtx.forkScope('branch2').isOnResumePath()).toBe(false);
  });
});

describe('ChatCheckpointService', () => {
  const fixedNow = new Date('2026-06-01T10:00:00.000Z');

  it('sorts priority-0 paymentPause first without TTL, resolves resume targets, and enforces stale-ID errors', async () => {
    const biz1 = makeInterrupt({ interruptId: 'biz-1' });
    const biz2 = makeInterrupt({ interruptId: 'biz-2' });
    const pay = makeInterrupt({
      interruptId: 'pay-1',
      priority: 0,
      prompt: { type: 'paymentPause', params: { description: 'Pay' } }
    });
    const active = makeCheckpoint({ pendingInterrupts: [biz1, biz2] });
    const repo = createFakeRepo({ findByChat: vi.fn().mockResolvedValue(active) });
    const service = new ChatCheckpointService({ checkpointRepo: repo, now: () => fixedNow });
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
    expect(repo.upsertByChat).toHaveBeenCalledWith(
      expect.objectContaining({
        now: fixedNow,
        data: expect.objectContaining({
          pendingInterrupts: [pay, biz1, biz2]
        })
      })
    );

    expect(await service.resolveForResume(scope)).toEqual({
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt: biz1,
      answeringInterrupts: [{ entry: biz1 }]
    });
    expect(await service.resolveForResume({ ...scope, interruptId: 'biz-2' })).toEqual({
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt: biz2,
      answeringInterrupts: [{ entry: biz2 }]
    });
    expect(
      await service.resolveForResume({
        ...scope,
        interruptAnswers: [
          { interruptId: 'biz-2', payload: 'V1' },
          { interruptId: 'biz-1', payload: 'V1' }
        ]
      })
    ).toEqual({
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt: biz2,
      answeringInterrupts: [
        { entry: biz2, payload: 'V1', isStructuredAnswer: true },
        { entry: biz1, payload: 'V1', isStructuredAnswer: true }
      ]
    });
    await expect(
      service.resolveForResume({
        ...scope,
        interruptAnswers: [
          { interruptId: 'biz-1', payload: 'V1' },
          { interruptId: 'biz-1', payload: 'V1' }
        ]
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
    await expect(service.resolveForResume({ ...scope, interruptId: 'stale' })).rejects.toThrow(
      new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR)
    );
    expect(repo.deleteByChat).not.toHaveBeenCalled();

    // Version drift guard: rejects explicit interrupt resume, but auto-unlocks plain new messages
    const versioned = makeCheckpoint({ appVersionId: 'ver-1', pendingInterrupts: [biz1] });
    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    await expect(
      service.resolveForResume({ ...scope, interruptId: 'biz-1', appVersionId: 'ver-2' })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));
    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    expect(await service.resolveForResume({ ...scope, appVersionId: 'ver-2' })).toEqual({
      kind: 'none'
    });

    // Reverse timing (#5054845266):
    // 1) Explicit interrupt ID not in active checkpoint must fail with expired BEFORE version check / onVersionMismatch
    const v2Checkpoint = makeCheckpoint({
      appVersionId: 'ver-2',
      pendingInterrupts: [biz2]
    });
    const onVersionMismatch = vi.fn().mockResolvedValue(undefined);
    const resolveAuthoritative = vi.fn().mockResolvedValue('ver-2');
    vi.mocked(repo.findByChat).mockResolvedValueOnce(v2Checkpoint);
    await expect(
      service.resolveForResume({
        ...scope,
        interruptAnswers: [{ interruptId: 'biz-1', payload: 'V1' }],
        appVersionId: 'ver-1',
        resolveAuthoritativeAppVersionId: resolveAuthoritative,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
    expect(resolveAuthoritative).not.toHaveBeenCalled();
    expect(onVersionMismatch).not.toHaveBeenCalled();

    // 2) Caller holds stale snapshot ver-1 while authoritative published version equals checkpoint ver-2:
    //    both explicit hit (biz-2) and plain new message reject without calling onVersionMismatch or returning none
    vi.mocked(repo.findByChat).mockResolvedValueOnce(v2Checkpoint);
    await expect(
      service.resolveForResume({
        ...scope,
        interruptAnswers: [{ interruptId: 'biz-2', payload: 'V1' }],
        appVersionId: 'ver-1',
        resolveAuthoritativeAppVersionId: resolveAuthoritative,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));
    expect(resolveAuthoritative).toHaveBeenCalledTimes(1);
    expect(onVersionMismatch).not.toHaveBeenCalled();

    vi.mocked(repo.findByChat).mockResolvedValueOnce(v2Checkpoint);
    await expect(
      service.resolveForResume({
        ...scope,
        appVersionId: 'ver-1',
        resolveAuthoritativeAppVersionId: resolveAuthoritative,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));
    expect(onVersionMismatch).not.toHaveBeenCalled();

    // 3) Forward drift confirmed by authoritative ver-2 triggers onVersionMismatch for matched biz-1
    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    await expect(
      service.resolveForResume({
        ...scope,
        interruptAnswers: [{ interruptId: 'biz-1', payload: 'V1' }],
        appVersionId: 'ver-2',
        resolveAuthoritativeAppVersionId: resolveAuthoritative,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));
    expect(onVersionMismatch).toHaveBeenCalledExactlyOnceWith(versioned);

    // 4) Fail-Closed when authoritative lookup returns undefined: neither explicit nor plain new message cleans checkpoint
    onVersionMismatch.mockClear();
    const resolveMissing = vi.fn().mockResolvedValue(undefined);
    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    await expect(
      service.resolveForResume({
        ...scope,
        interruptAnswers: [{ interruptId: 'biz-1', payload: 'V1' }],
        appVersionId: 'ver-2',
        resolveAuthoritativeAppVersionId: resolveMissing,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));
    expect(onVersionMismatch).not.toHaveBeenCalled();

    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    await expect(
      service.resolveForResume({
        ...scope,
        appVersionId: 'ver-2',
        resolveAuthoritativeAppVersionId: resolveMissing,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));

    // 5) Three-version drift (caller=ver-1 / active=ver-2 / authoritative=ver-3):
    //    plain new message carrying stale ver-1 must NOT clear checkpoint or proceed with stale snapshot
    const resolveV3 = vi.fn().mockResolvedValue('ver-3');
    vi.mocked(repo.findByChat).mockResolvedValueOnce(v2Checkpoint);
    await expect(
      service.resolveForResume({
        ...scope,
        appVersionId: 'ver-1',
        resolveAuthoritativeAppVersionId: resolveV3,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));
    expect(onVersionMismatch).not.toHaveBeenCalled();

    // 6) Dual-field validation (#5055122209): stale top-level interruptId combined with valid interruptAnswers
    //    must reject with expired (0 DB writes / 0 version cleanup) on both same-version and old-version checkpoints,
    //    while valid dual-field requests resume normally and version-drift still takes precedence over payload validation
    onVersionMismatch.mockClear();
    resolveAuthoritative.mockClear();
    vi.mocked(repo.findByChat).mockResolvedValueOnce(v2Checkpoint);
    await expect(
      service.resolveForResume({
        ...scope,
        interruptId: 'int-old',
        interruptAnswers: [{ interruptId: 'biz-2', payload: 'V1' }],
        appVersionId: 'ver-2',
        resolveAuthoritativeAppVersionId: resolveAuthoritative,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));

    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    await expect(
      service.resolveForResume({
        ...scope,
        interruptId: 'int-old',
        interruptAnswers: [{ interruptId: 'biz-1', payload: 'V1' }],
        appVersionId: 'ver-2',
        resolveAuthoritativeAppVersionId: resolveAuthoritative,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
    expect(resolveAuthoritative).not.toHaveBeenCalled();
    expect(onVersionMismatch).not.toHaveBeenCalled();
    expect(repo.deleteByChat).not.toHaveBeenCalled();

    vi.mocked(repo.findByChat).mockResolvedValueOnce(v2Checkpoint);
    expect(
      await service.resolveForResume({
        ...scope,
        interruptId: 'biz-2',
        interruptAnswers: [{ interruptId: 'biz-2', payload: 'V1' }],
        appVersionId: 'ver-2'
      })
    ).toEqual({
      kind: 'resume',
      checkpoint: v2Checkpoint,
      answeringInterrupt: biz2,
      answeringInterrupts: [{ entry: biz2, payload: 'V1', isStructuredAnswer: true }]
    });

    // Old-version valid ID with invalid payload still reports version changed (payload check stays after version check)
    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    await expect(
      service.resolveForResume({
        ...scope,
        interruptId: 'biz-1',
        interruptAnswers: [{ interruptId: 'biz-1', payload: 'NOT_AN_OPTION' }],
        appVersionId: 'ver-2',
        resolveAuthoritativeAppVersionId: resolveAuthoritative,
        onVersionMismatch
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR));
    expect(onVersionMismatch).toHaveBeenCalledExactlyOnceWith(versioned);

    vi.mocked(repo.findByChat).mockResolvedValueOnce(versioned);
    expect(
      await service.resolveForResume({ ...scope, interruptId: 'biz-1', appVersionId: 'ver-1' })
    ).toEqual({
      kind: 'resume',
      checkpoint: versioned,
      answeringInterrupt: biz1,
      answeringInterrupts: [{ entry: biz1 }]
    });

    vi.mocked(repo.findByChat).mockResolvedValueOnce(null);
    expect(await service.resolveForResume(scope)).toEqual({ kind: 'none' });
    vi.mocked(repo.findByChat).mockResolvedValueOnce(null);
    await expect(service.resolveForResume({ ...scope, interruptId: 'expired' })).rejects.toThrow(
      new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR)
    );

    await service.deleteByChat(scope);
    expect(repo.deleteByChat).toHaveBeenCalledWith(scope);
    await service.deleteByChat({ ...scope, aiChatItemDataId: 'ai-1', interruptId: 'biz-1' });
    expect(repo.deleteByChat).toHaveBeenCalledWith({
      ...scope,
      aiChatItemDataId: 'ai-1',
      interruptId: 'biz-1'
    });
  });
});
