import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  extractPersistedUserInputFileKeys,
  normalizeAndValidateInterruptAnswer
} from '@fastgpt/service/core/chat/interactiveCard';

const mocks = vi.hoisted(() => ({
  findByChat: vi.fn(),
  deleteByChat: vi.fn(),
  clearActiveRun: vi.fn(),
  findByDataId: vi.fn(),
  findLatestActiveInteractiveTail: vi.fn(),
  getChatGenerationLeaseState: vi.fn(),
  tryStartChatGenerationLease: vi.fn(),
  setAgentRuntimeStop: vi.fn(),
  updateChatItemInteractiveCardStatus: vi.fn(),
  sealLegacyTailInteractiveInTx: vi.fn(),
  runInTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ mockTx: true }))
}));

vi.mock('@fastgpt/dal/db/transaction', () => ({
  runInTransaction: mocks.runInTransaction
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: vi.fn((token: Parameters<typeof actual.injectRepo>[0]) => {
      if (token === ChatCheckpointRepoToken) {
        return { clearActiveRun: mocks.clearActiveRun };
      }
      if (token === ChatItemRepoToken) {
        return {
          findByDataId: mocks.findByDataId,
          findLatestActiveInteractiveTail: mocks.findLatestActiveInteractiveTail
        };
      }
      return actual.injectRepo(token);
    })
  };
});
vi.mock('@fastgpt/service/core/workflow/checkpoint/service', () => ({
  chatCheckpointService: {
    findByChat: mocks.findByChat,
    deleteByChat: mocks.deleteByChat
  }
}));
vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  getChatGenerationLeaseState: mocks.getChatGenerationLeaseState,
  tryStartChatGenerationLease: mocks.tryStartChatGenerationLease
}));
vi.mock('@fastgpt/service/core/chat/stop', () => ({
  setAgentRuntimeStop: mocks.setAgentRuntimeStop
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  updateChatItemInteractiveCardStatus: mocks.updateChatItemInteractiveCardStatus,
  sealLegacyTailInteractiveInTx: mocks.sealLegacyTailInteractiveInTx
}));

import {
  cancelChatActiveInterrupts,
  formatInterruptAnswersAsUserContent,
  reconcileTailPendingInterruptsWithCheckpoint
} from '@fastgpt/service/core/chat/interrupt/service';

const makeInterrupt = (overrides: Partial<PendingInterruptEntry> = {}): PendingInterruptEntry => ({
  interruptId: 'int-1',
  scopePath: 'root/s1',
  priority: 1,
  rootEntryNodeId: 's1',
  sourceNodeId: 's1',
  nodeName: 'Approval Step',
  prompt: {
    type: 'userSelect',
    params: {
      description: 'Approve?',
      userSelectOptions: [{ key: 'k1', value: 'Yes' }]
    }
  },
  ...overrides
});

describe('chat interrupt service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getChatGenerationLeaseState.mockResolvedValue({
      status: ChatGenerateStatusEnum.done
    });
    mocks.tryStartChatGenerationLease.mockResolvedValue({
      releaseIfOwned: vi.fn(async () => true),
      getLeaseValue: () => 'lease-token-1',
      leaseLostSignal: new AbortController().signal
    });
    mocks.clearActiveRun.mockResolvedValue(undefined);
    mocks.findByDataId.mockResolvedValue(null);
    mocks.findLatestActiveInteractiveTail.mockResolvedValue(null);
    mocks.sealLegacyTailInteractiveInTx.mockResolvedValue([]);
  });

  it('formats single and multi-card interrupt answers for moderation and unwraps compat select object payload', () => {
    expect(
      formatInterruptAnswersAsUserContent([
        { interruptId: 'a', payload: 'Approve' },
        { interruptId: 'b', payload: { city: 'Shanghai' } }
      ])
    ).toEqual({
      obj: 'Human',
      value: [{ text: { content: 'Approve\n{"city":"Shanghai"}' } }]
    });

    expect(
      formatInterruptAnswersAsUserContent([{ interruptId: 's', payload: { value: 'Option A' } }])
    ).toEqual({
      obj: 'Human',
      value: [{ text: { content: 'Option A' } }]
    });
  });

  it('cancels active interrupts in a transaction, triggers runtime stop and clears DB activeRun when generating', async () => {
    vi.useFakeTimers();
    try {
      const sourceId = createEntityId();
      const teamId = createEntityId();
      const releaseIfOwned = vi.fn(async () => true);
      mocks.tryStartChatGenerationLease.mockResolvedValueOnce({
        releaseIfOwned,
        getLeaseValue: () => 'lease-token-cancel',
        leaseLostSignal: new AbortController().signal
      });
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-cancel-1'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });
      const activeCheckpoint = {
        _id: createEntityId(),
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-cancel',
        aiChatItemDataId: 'ai-cancel',
        scopes: {},
        pendingInterrupts: [
          makeInterrupt({ interruptId: 'int-1' }),
          makeInterrupt({ interruptId: 'int-2' })
        ],
        createdAt: new Date(),
        updatedAt: new Date()
      };
      mocks.findByChat
        .mockResolvedValueOnce(activeCheckpoint)
        .mockResolvedValueOnce(activeCheckpoint);

      const pending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-cancel',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      const result = await pending;

      expect(result).toEqual({ cancelled: true, expiredInterruptIds: ['int-1', 'int-2'] });
      expect(mocks.setAgentRuntimeStop).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-cancel',
        runId: 'run-cancel-1'
      });
      expect(mocks.clearActiveRun).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-cancel',
        runId: 'run-cancel-1'
      });
      expect(releaseIfOwned).toHaveBeenCalledTimes(1);
      expect(mocks.runInTransaction).toHaveBeenCalledWith(expect.any(Function), {
        repos: [ChatCheckpointRepoToken, ChatItemRepoToken]
      });
      expect(mocks.deleteByChat).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-cancel',
          aiChatItemDataId: 'ai-cancel'
        })
      );
      expect(mocks.updateChatItemInteractiveCardStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          aiChatItemDataId: 'ai-cancel',
          interruptIds: ['int-1', 'int-2'],
          fromStatus: 'pending',
          toStatus: 'expired'
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('seals stale tail cards idempotently when no checkpoint exists during cancel', async () => {
    const sourceId = createEntityId();
    mocks.findByChat.mockResolvedValueOnce(null);

    const result = await cancelChatActiveInterrupts({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-empty'
    });

    expect(result).toEqual({ cancelled: false, expiredInterruptIds: [] });
    expect(mocks.setAgentRuntimeStop).not.toHaveBeenCalled();
    expect(mocks.sealLegacyTailInteractiveInTx).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-empty',
        expirePendingCards: true
      })
    );

    // 残余无断点 pending 卡被 sealLegacyTailInteractiveInTx 收口时返回实际过期 ID 且 cancelled=true
    mocks.findByChat.mockResolvedValueOnce(null);
    mocks.sealLegacyTailInteractiveInTx.mockResolvedValueOnce(['stale-pending-1']);
    const sealedResult = await cancelChatActiveInterrupts({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-stale-pending'
    });
    expect(sealedResult).toEqual({
      cancelled: true,
      expiredInterruptIds: ['stale-pending-1']
    });
  });

  it('captures hot-running expired cards (including late early-push) when worker self-finalizes and deletes checkpoint, and stays idempotent on repeat cancel', async () => {
    vi.useFakeTimers();
    try {
      const sourceId = createEntityId();
      const teamId = createEntityId();
      const aiItemId = createEntityId();

      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-hot-1'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        })
        // 第二次重复取消：空闲态
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });

      // 停止前快照：热态空外壳仅登记了早推卡 hot_fast_id，AI 消息尚为空占位；
      // 等租约期间 Worker 晚到早推 hot_fast_id_2，随后自删断点并把两张卡落库为 expired。
      mocks.findByChat
        .mockResolvedValueOnce({
          _id: createEntityId(),
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-hot-cancel',
          aiChatItemDataId: 'ai-hot-1',
          scopes: {},
          pendingInterrupts: [],
          activeRun: {
            runId: 'run-hot-1',
            activeInterrupts: [makeInterrupt({ interruptId: 'hot_fast_id' })],
            consumedInterruptIds: [],
            queuedAnswers: []
          },
          createdAt: new Date(),
          updatedAt: new Date()
        })
        // 事务内断点已被 Worker 停机收尾物理删除
        .mockResolvedValueOnce(null)
        // 第二次重复取消仍无断点
        .mockResolvedValueOnce(null);

      mocks.findByDataId
        // 停止前 AI 占位为空
        .mockResolvedValueOnce({
          _id: aiItemId,
          dataId: 'ai-hot-1',
          obj: ChatRoleEnum.AI,
          value: []
        })
        // 停机后 Worker 落盘了早推卡、晚到早推卡及一条 displayOnly 展示卡
        .mockResolvedValueOnce({
          _id: aiItemId,
          dataId: 'ai-hot-1',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'hot_fast_id',
                status: 'expired',
                params: { description: 'Fast', userSelectOptions: [] }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'hot_fast_id_2',
                status: 'expired',
                params: { description: 'Late', userSelectOptions: [] }
              }
            },
            {
              displayOnly: true,
              interactive: {
                type: 'userSelect',
                interruptId: 'display_only_card',
                status: 'expired',
                params: { description: 'DisplayOnly', userSelectOptions: [] }
              }
            }
          ]
        });

      const firstPending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-hot-cancel',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      const firstResult = await firstPending;
      expect(firstResult).toEqual({
        cancelled: true,
        expiredInterruptIds: ['hot_fast_id', 'hot_fast_id_2']
      });

      const secondResult = await cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-hot-cancel',
        teamId
      });
      expect(secondResult).toEqual({
        cancelled: false,
        expiredInterruptIds: []
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('excludes already-submitted cards and pre-existing historical expired cards on reused AI items during hot cancel', async () => {
    vi.useFakeTimers();
    try {
      const sourceId = createEntityId();
      const teamId = createEntityId();
      const aiReuseId = createEntityId();

      // 场景 1：多轮冷续跑复用同一 aiChatItemDataId（旧轮已有 cardOld=expired），
      // 本轮热提交成功 cardA=submitted，未提交 cardB=expired，新早推 cardC=expired -> 仅返回 [cardB, cardC]
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-reuse-1'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });
      mocks.findByChat
        .mockResolvedValueOnce({
          _id: createEntityId(),
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-reuse',
          aiChatItemDataId: 'ai-reuse',
          scopes: {},
          pendingInterrupts: [
            makeInterrupt({ interruptId: 'cardA' }),
            makeInterrupt({ interruptId: 'cardB' })
          ],
          activeRun: {
            runId: 'run-reuse-1',
            activeInterrupts: [makeInterrupt({ interruptId: 'cardB' })],
            consumedInterruptIds: ['cardA'],
            queuedAnswers: []
          },
          createdAt: new Date(),
          updatedAt: new Date()
        })
        .mockResolvedValueOnce(null);

      mocks.findByDataId
        // 停止前基线：cardOld 已经处于 expired，cardA / cardB 处于 pending
        .mockResolvedValueOnce({
          _id: aiReuseId,
          dataId: 'ai-reuse',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardOld',
                status: 'expired',
                params: { description: 'Old', userSelectOptions: [] }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardA',
                status: 'pending',
                params: { description: 'A', userSelectOptions: [] }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardB',
                status: 'pending',
                params: { description: 'B', userSelectOptions: [] }
              }
            }
          ]
        })
        // 停机后终态：cardOld 仍为 expired、cardA 变为 submitted、cardB 与新早推 cardC 变为 expired
        .mockResolvedValueOnce({
          _id: aiReuseId,
          dataId: 'ai-reuse',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardOld',
                status: 'expired',
                params: { description: 'Old', userSelectOptions: [] }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardA',
                status: 'submitted',
                params: { description: 'A', userSelectOptions: [], userSelectedVal: 'Yes' }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardB',
                status: 'expired',
                params: { description: 'B', userSelectOptions: [] }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardC',
                status: 'expired',
                params: { description: 'C', userSelectOptions: [] }
              }
            }
          ]
        });

      const reusePending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-reuse',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(await reusePending).toEqual({
        cancelled: true,
        expiredInterruptIds: ['cardB', 'cardC']
      });

      // 场景 2：仅有一张 cardA 且已在停机前提交为 submitted，即使 preStopCheckpoint 尚含 cardA 也绝不误报
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-sub-only'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });
      mocks.findByChat
        .mockResolvedValueOnce({
          _id: createEntityId(),
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-sub-only',
          aiChatItemDataId: 'ai-sub-only',
          scopes: {},
          pendingInterrupts: [],
          activeRun: {
            runId: 'run-sub-only',
            activeInterrupts: [makeInterrupt({ interruptId: 'cardA' })],
            consumedInterruptIds: [],
            queuedAnswers: []
          },
          createdAt: new Date(),
          updatedAt: new Date()
        })
        .mockResolvedValueOnce(null);
      mocks.findByDataId
        .mockResolvedValueOnce({
          _id: createEntityId(),
          dataId: 'ai-sub-only',
          obj: ChatRoleEnum.AI,
          value: []
        })
        .mockResolvedValueOnce({
          _id: createEntityId(),
          dataId: 'ai-sub-only',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'cardA',
                status: 'submitted',
                params: { description: 'A', userSelectOptions: [], userSelectedVal: 'Yes' }
              }
            }
          ]
        });

      const subOnlyPending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-sub-only',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(await subOnlyPending).toEqual({
        cancelled: true,
        expiredInterruptIds: []
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards against historical expired cards when fresh rounds stop early or roll back, and falls back to unconsumed activeRun IDs on unpersisted worker crash', async () => {
    vi.useFakeTimers();
    try {
      const sourceId = createEntityId();
      const teamId = createEntityId();

      // 场景 1：新普通轮尚未插入新 AI 占位即被热取消，尾部仍是上一轮带旧 expired 卡的 AI 消息 -> 差集为 []
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-no-placeholder'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });
      mocks.findByChat.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const prevRoundAi = {
        _id: '000000000000000000000001',
        dataId: 'ai-prev',
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'userSelect',
              interruptId: 'prev_expired',
              status: 'expired',
              params: { description: 'Prev', userSelectOptions: [] }
            }
          }
        ]
      };
      mocks.findLatestActiveInteractiveTail
        .mockResolvedValueOnce(prevRoundAi)
        .mockResolvedValueOnce(prevRoundAi);

      const earlyStopPending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-early-stop',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(await earlyStopPending).toEqual({
        cancelled: true,
        expiredInterruptIds: []
      });

      // 场景 2：新轮预建空 AI 占位（_id 更大）在停机期间被软删回滚，停机后尾部退回旧轮 AI 消息 -> 按 _id 守卫绝不误捞 prev_expired
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-rollback'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });
      mocks.findByChat.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      mocks.findLatestActiveInteractiveTail
        .mockResolvedValueOnce({
          _id: '000000000000000000000002',
          dataId: 'ai-new-placeholder',
          obj: ChatRoleEnum.AI,
          value: []
        })
        .mockResolvedValueOnce(prevRoundAi);

      const rollbackPending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-rollback-guard',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(await rollbackPending).toEqual({
        cancelled: true,
        expiredInterruptIds: []
      });

      // 场景 3：极端未落库故障（AI 占位仍空 value: []），回退 activeRun 未消费中断且剔除 queuedAnswers
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-crash'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });
      mocks.findByChat
        .mockResolvedValueOnce({
          _id: createEntityId(),
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-crash',
          aiChatItemDataId: 'ai-crash',
          scopes: {},
          pendingInterrupts: [],
          activeRun: {
            runId: 'run-crash',
            activeInterrupts: [
              makeInterrupt({ interruptId: 'hot_unpersisted' }),
              makeInterrupt({ interruptId: 'hot_queued_submit' })
            ],
            consumedInterruptIds: [],
            queuedAnswers: [
              {
                interruptId: 'hot_queued_submit',
                payload: 'Yes',
                submittedAt: new Date()
              }
            ]
          },
          createdAt: new Date(),
          updatedAt: new Date()
        })
        .mockResolvedValueOnce(null);
      mocks.findByDataId
        .mockResolvedValueOnce({
          _id: createEntityId(),
          dataId: 'ai-crash',
          obj: ChatRoleEnum.AI,
          value: []
        })
        .mockResolvedValueOnce({
          _id: createEntityId(),
          dataId: 'ai-crash',
          obj: ChatRoleEnum.AI,
          value: []
        });

      const crashPending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-crash',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(await crashPending).toEqual({
        cancelled: true,
        expiredInterruptIds: ['hot_unpersisted']
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to delete checkpoint when concurrent submit grabs the lease or active worker fails to release before timeout', async () => {
    const sourceId = createEntityId();
    const abortedController = new AbortController();
    abortedController.abort('lease_lost');
    for (const invalidHandle of [
      null,
      {
        releaseIfOwned: vi.fn(async () => false),
        getLeaseValue: () => '',
        leaseLostSignal: new AbortController().signal
      },
      {
        releaseIfOwned: vi.fn(async () => false),
        getLeaseValue: () => 'stale-token',
        leaseLostSignal: abortedController.signal
      }
    ]) {
      mocks.tryStartChatGenerationLease.mockResolvedValueOnce(invalidHandle);
      await expect(
        cancelChatActiveInterrupts({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'chat-race'
        })
      ).rejects.toBe(ChatErrEnum.chatIsGenerating);
    }
    expect(mocks.deleteByChat).not.toHaveBeenCalled();
    expect(mocks.updateChatItemInteractiveCardStatus).not.toHaveBeenCalled();

    mocks.getChatGenerationLeaseState.mockRejectedValueOnce(new Error('redis down'));
    await expect(
      cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-redis-down'
      })
    ).rejects.toBe(ChatErrEnum.chatIsGenerating);
    expect(mocks.deleteByChat).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      mocks.getChatGenerationLeaseState.mockResolvedValue({
        status: ChatGenerateStatusEnum.generating,
        runId: 'run-stuck'
      });
      const pending = cancelChatActiveInterrupts({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: 'chat-stuck'
      });
      const assertion = expect(pending).rejects.toBe(ChatErrEnum.chatIsGenerating);
      await vi.advanceTimersByTimeAsync(6_000);
      await assertion;
      expect(mocks.deleteByChat).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates card payloads strictly and extracts only authorized fileSelect S3 keys for persistence', () => {
    const formEntry: PendingInterruptEntry = {
      interruptId: 'int-form',
      scopePath: 'root/form',
      priority: 1,
      rootEntryNodeId: 'form',
      sourceNodeId: 'form',
      prompt: {
        type: 'userInput',
        params: {
          description: 'Upload',
          inputForm: [
            {
              key: 'docs',
              label: 'Docs',
              type: FlowNodeInputTypeEnum.fileSelect,
              required: false
            },
            {
              key: 'choice',
              label: 'Choice',
              type: FlowNodeInputTypeEnum.select,
              required: false
            }
          ]
        }
      }
    };
    expect(() => normalizeAndValidateInterruptAnswer({ entry: formEntry })).toThrow();
    expect(() =>
      normalizeAndValidateInterruptAnswer({ entry: makeInterrupt({ interruptId: 'sel' }) })
    ).toThrow();
    expect(
      normalizeAndValidateInterruptAnswer({
        entry: makeInterrupt({
          interruptId: 'pay',
          priority: 0,
          prompt: { type: 'paymentPause', params: { description: 'pay' } }
        })
      })
    ).toEqual({});

    const sourceId = createEntityId();
    const ownKey = `chat/${sourceId}/uid-1/chat-1/abc123-report.pdf`;
    const otherUserKey = `chat/${sourceId}/uid-2/chat-1/stolen.pdf`;
    const keys = extractPersistedUserInputFileKeys({
      values: [
        {
          interactive: {
            type: 'userInput',
            interruptId: 'int-form',
            status: 'submitted',
            params: {
              description: 'Upload',
              inputForm: [
                {
                  key: 'docs',
                  label: 'Docs',
                  type: FlowNodeInputTypeEnum.fileSelect,
                  required: false,
                  value: [
                    { key: ownKey, name: 'report.pdf', type: 'file' },
                    { key: otherUserKey, name: 'stolen.pdf', type: 'file' }
                  ]
                },
                {
                  key: 'choice',
                  label: 'Choice',
                  type: FlowNodeInputTypeEnum.select,
                  required: false,
                  value: [{ key: 'option_key_1', value: 'A' }]
                }
              ]
            }
          }
        }
      ],
      scope: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        uid: 'uid-1',
        chatId: 'chat-1'
      }
    });
    expect(keys).toEqual([ownKey]);
  });

  it('reconciles tail zombie pending cards against checkpoint union (pendingInterrupts ∪ activeRun.activeInterrupts) with zero DB reads when unnecessary', async () => {
    const sourceId = createEntityId();
    const makePendingCard = (interruptId: string) => ({
      interactive: {
        type: 'userSelect' as const,
        interruptId,
        status: 'pending' as const,
        params: { description: 'Pick', userSelectOptions: [{ key: 'y', value: 'Yes' }] }
      }
    });

    // 1. 非尾页（hasMoreNext=true）或尾条无 pending 卡：零 DB 查询
    await reconcileTailPendingInterruptsWithCheckpoint({
      histories: [{ obj: ChatRoleEnum.AI, value: [makePendingCard('int-page')] }],
      hasMoreNext: true,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-reconcile'
    });
    await reconcileTailPendingInterruptsWithCheckpoint({
      histories: [{ obj: ChatRoleEnum.AI, value: [{ text: { content: 'plain' } }] }],
      hasMoreNext: false,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-reconcile'
    });
    expect(mocks.findByChat).not.toHaveBeenCalled();

    // 2. 尾条 pending 卡但无 checkpoint：自动修正为 expired，避免僵尸待回复卡死面板
    mocks.findByChat.mockResolvedValueOnce(null);
    const zombieHistories: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.AI, value: [makePendingCard('int-zombie')] }
    ];
    const reconciledZombie = await reconcileTailPendingInterruptsWithCheckpoint({
      histories: zombieHistories,
      hasMoreNext: false,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-reconcile'
    });
    const zombieAi = reconciledZombie[0];
    expect(zombieAi.obj === ChatRoleEnum.AI && zombieAi.value[0].interactive?.status).toBe(
      'expired'
    );

    // 3. 运行中早推卡仅位于 activeRun.activeInterrupts（pendingInterrupts 为空）：绝不误杀，但同消息僵尸卡仍被修正
    mocks.findByChat.mockResolvedValueOnce({
      _id: createEntityId(),
      teamId: createEntityId(),
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-reconcile',
      aiChatItemDataId: 'ai-1',
      scopes: {},
      pendingInterrupts: [],
      activeRun: {
        runId: 'run-live',
        activeInterrupts: [makeInterrupt({ interruptId: 'int-live-hot' })],
        consumedInterruptIds: [],
        queuedAnswers: []
      },
      createdAt: new Date(),
      updatedAt: new Date()
    });
    const liveHistories: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [makePendingCard('int-live-hot'), makePendingCard('int-stale-sibling')]
      }
    ];
    const reconciledLive = await reconcileTailPendingInterruptsWithCheckpoint({
      histories: liveHistories,
      hasMoreNext: false,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-reconcile'
    });
    const liveAi = reconciledLive[0];
    expect(liveAi.obj === ChatRoleEnum.AI && liveAi.value[0].interactive?.status).toBe('pending');
    expect(liveAi.obj === ChatRoleEnum.AI && liveAi.value[1].interactive?.status).toBe('expired');
  });
});
