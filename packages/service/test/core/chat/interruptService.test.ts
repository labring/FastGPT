import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatGenerateStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';

const mocks = vi.hoisted(() => ({
  findByChat: vi.fn(),
  deleteByChat: vi.fn(),
  getChatGenerationLeaseState: vi.fn(),
  listActiveInterrupts: vi.fn(),
  setAgentRuntimeStop: vi.fn(),
  updateChatItemInteractiveCardStatus: vi.fn(),
  sealLegacyTailInteractiveInTx: vi.fn(),
  runInTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ mockTx: true }))
}));

vi.mock('@fastgpt/dal/db/transaction', () => ({
  runInTransaction: mocks.runInTransaction
}));
vi.mock('@fastgpt/dal/redis/workflow/interruptControl', () => ({
  workflowInterruptControlStore: {
    listActiveInterrupts: mocks.listActiveInterrupts
  }
}));
vi.mock('@fastgpt/service/core/workflow/checkpoint/service', () => ({
  chatCheckpointService: {
    findByChat: mocks.findByChat,
    deleteByChat: mocks.deleteByChat
  }
}));
vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  getChatGenerationLeaseState: mocks.getChatGenerationLeaseState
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
  getActiveChatInterruptCards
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
    mocks.listActiveInterrupts.mockResolvedValue([]);
  });

  it('formats single and multi-card interrupt answers for moderation', () => {
    expect(
      formatInterruptAnswersAsUserContent([
        { interruptId: 'a', payload: 'Approve' },
        { interruptId: 'b', payload: { city: 'Shanghai' } }
      ])
    ).toEqual({
      obj: 'Human',
      value: [{ text: { content: 'Approve\n{"city":"Shanghai"}' } }]
    });
  });

  it('projects active interrupts with nodeName and respects paymentPause priority-0 dominance', async () => {
    const intA = makeInterrupt({ interruptId: 'int-a', nodeName: 'Branch A' });
    const intB = makeInterrupt({ interruptId: 'int-b', nodeName: 'Branch B' });
    const checkpoint: ChatCheckpointDomainDTO = {
      _id: createEntityId(),
      teamId: createEntityId(),
      sourceType: ChatSourceTypeEnum.app,
      sourceId: createEntityId(),
      chatId: 'chat-1',
      aiChatItemDataId: 'ai-1',
      scopes: {},
      pendingInterrupts: [intA, intB],
      createdAt: new Date(),
      updatedAt: new Date()
    };

    mocks.findByChat.mockResolvedValueOnce(checkpoint);
    const cards = await getActiveChatInterruptCards({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: checkpoint.sourceId,
      chatId: 'chat-1',
      teamId: checkpoint.teamId
    });
    expect(
      cards.map((c) => ({ id: c.interruptId, nodeName: c.nodeName, status: c.status }))
    ).toEqual([
      { id: 'int-a', nodeName: 'Branch A', status: 'pending' },
      { id: 'int-b', nodeName: 'Branch B', status: 'pending' }
    ]);

    const paymentPause = makeInterrupt({
      interruptId: 'pay-1',
      priority: 0,
      nodeName: 'Balance Check',
      prompt: { type: 'paymentPause', params: { description: 'Top up' } }
    });
    mocks.findByChat.mockResolvedValueOnce({
      ...checkpoint,
      pendingInterrupts: [paymentPause, intA]
    });
    const payCards = await getActiveChatInterruptCards({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: checkpoint.sourceId,
      chatId: 'chat-1'
    });
    expect(payCards.map((c) => c.interruptId)).toEqual(['pay-1']);
  });

  it('returns live hot-run active interrupts from Redis when chat is actively generating', async () => {
    const sourceId = createEntityId();
    const liveEntry = makeInterrupt({ interruptId: 'hot-live-1', nodeName: 'Hot Branch' });
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-live-1'
    });
    mocks.listActiveInterrupts.mockResolvedValueOnce([liveEntry]);

    const cards = await getActiveChatInterruptCards({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-live'
    });

    expect(mocks.listActiveInterrupts).toHaveBeenCalledWith({ runId: 'run-live-1' });
    expect(mocks.findByChat).not.toHaveBeenCalled();
    expect(cards.map((c) => ({ id: c.interruptId, nodeName: c.nodeName }))).toEqual([
      { id: 'hot-live-1', nodeName: 'Hot Branch' }
    ]);
  });

  it('cancels active interrupts in a transaction, triggers runtime stop when generating, and expires all pending cards', async () => {
    const sourceId = createEntityId();
    const teamId = createEntityId();
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating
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

    const result = await cancelChatActiveInterrupts({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-cancel',
      teamId
    });

    expect(result).toEqual({ cancelled: true, expiredInterruptIds: ['int-1', 'int-2'] });
    expect(mocks.setAgentRuntimeStop).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: 'chat-cancel'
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
});
