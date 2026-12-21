import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatGenerateStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  extractPersistedUserInputFileKeys,
  normalizeAndValidateInterruptAnswer
} from '@fastgpt/service/core/chat/interactiveCard';

const mocks = vi.hoisted(() => ({
  findByChat: vi.fn(),
  deleteByChat: vi.fn(),
  clearActiveRun: vi.fn(),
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
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: vi.fn(() => ({
    clearActiveRun: mocks.clearActiveRun
  }))
}));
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
  formatInterruptAnswersAsUserContent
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
      mocks.findByChat.mockResolvedValueOnce({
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
      });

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
        chatId: 'chat-cancel'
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
});
