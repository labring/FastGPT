import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { tryStartChatGenerationLease } from '@fastgpt/service/core/chat/generationLease';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  deleteChatBatchBySource,
  deleteChatResourcesBySource,
  recoverChatCleanups,
  rebindChatId,
  softDeleteChatItems
} from '@fastgpt/service/core/chat/delete';
import {
  clearChatCollection,
  countChatDocs,
  insertChatDoc,
  insertChatDocs,
  updateChatDocs,
  updateOneChatDoc
} from '@test/utils/chatFixture';
import {
  countChatItemDocs,
  findChatItemDocById,
  findChatItemDocs,
  findOneChatItemDoc,
  insertChatItemDoc,
  insertChatItemDocs,
  updateChatItemDocs
} from '@test/utils/chatItemFixture';
import {
  countChatItemResponseDocs,
  insertChatItemResponseDocs,
  updateChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { updateChatPublishSource } from '@fastgpt/service/core/chat/publishSource/service';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';

const chatRepoOverrides = vi.hoisted<Partial<ChatRepository>>(() => ({}));
const chatItemRepoOverrides = vi.hoisted<Partial<ChatItemRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withChat = createDalRepoContainerMock({
    actual,
    tokenName: 'ChatRepository',
    overrides: chatRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withChat,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
});

describe('softDeleteChatItems', () => {
  afterEach(() => {
    resetDalRepoOverrides(chatRepoOverrides);
    resetDalRepoOverrides(chatItemRepoOverrides);
  });
  const makeAskPrompt = (toolCallId: string) => ({
    type: 'agentAsk' as const,
    params: {
      toolCallId,
      arguments: JSON.stringify({
        reason: '',
        blockerType: 'user_choice',
        questions: [
          {
            question: 'Choose?',
            options: [
              { summary: 'A', value: 'A' },
              { summary: 'B', value: 'B' }
            ]
          }
        ]
      })
    }
  });

  it.each(['agentAsk', 'workflowBuilderPreview'] as const)(
    'deletes a reply round, removes chat checkpoint, and expires tail %s interactive card so next message does not swallow input',
    async (type) => {
      const sourceId = '65f000000000000000000003';
      const sourceType = ChatSourceTypeEnum.workflowBuilder;
      const { chatId, teamId, tmbId } = await createChatTree({ sourceType, sourceId });
      const source = { sourceType, appId: sourceId, chatId, teamId, tmbId };
      const prompt =
        type === 'agentAsk'
          ? makeAskPrompt('ask-1')
          : {
              type,
              params: {
                toolCallId: 'preview-1',
                arguments: JSON.stringify({
                  title: 'Confirm?',
                  mermaid: 'flowchart LR; A --> B',
                  sections: [{ title: 'Goal', content: 'Build' }]
                })
              }
            };
      const interactive: ClientInteractiveCard = {
        ...prompt,
        interruptId: prompt.params.toolCallId,
        status: 'submitted'
      };
      await insertChatItemDoc({
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'previous-ai',
        value: [{ interactive }]
      });

      const user = await insertChatItemDoc({
        ...source,
        obj: ChatRoleEnum.Human,
        dataId: 'reply-round',
        value: [
          {
            select:
              type === 'agentAsk'
                ? { type, questions: [{ question: 'Choose?', value: 'A' }] }
                : { type, action: 'confirm' }
          }
        ]
      });
      const ai = await insertChatItemDoc({
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'reply-round',
        value: [{ text: { content: 'Continued' } }]
      });
      await chatCheckpointService.saveSuspendedCheckpoint({
        teamId,
        sourceType,
        sourceId,
        chatId,
        aiChatItemDataId: 'reply-round',
        scopes: {},
        pendingInterrupts: [
          {
            interruptId: 'int-reply-2',
            scopePath: 'root',
            priority: 1,
            rootEntryNodeId: 'agent_1',
            sourceNodeId: 'agent_1',
            prompt
          }
        ]
      });

      await softDeleteChatItems({ sourceType, sourceId, chatId, contentIds: ['reply-round'] });
      const remaining = await findChatItemDocs(
        {
          sourceType,
          appId: sourceId,
          chatId,
          deleteTime: null
        },
        { sort: { _id: 1 } }
      );
      expect(remaining.at(-1)?.value).toEqual([
        { interactive: { ...interactive, status: 'expired' } }
      ]);
      expect(await chatCheckpointService.findByChat({ sourceType, sourceId, chatId })).toBeNull();
      for (const item of [user, ai])
        expect((await findChatItemDocById(item._id))?.deleteTime).toBeInstanceOf(Date);
    }
  );

  it('expires tail pending submit-mode card and clears checkpoint when rolling back later messages', async () => {
    const sourceId = '65f000000000000000000013';
    const sourceType = ChatSourceTypeEnum.app;
    const { chatId, teamId, tmbId } = await createChatTree({ sourceType, sourceId });
    const source = { sourceType, appId: sourceId, chatId, teamId, tmbId };

    await insertChatItemDocs([
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'select-1',
        value: [
          {
            interactive: {
              type: 'userSelect',
              interruptId: 'select-int-1',
              status: 'pending',
              params: { description: 'Choose', userSelectOptions: [{ key: 'x', value: 'X' }] }
            }
          }
        ]
      },
      {
        ...source,
        obj: ChatRoleEnum.Human,
        dataId: 'reply-2',
        value: [{ text: { content: 'Next' } }]
      },
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'reply-2',
        value: [{ text: { content: 'Done 2' } }]
      }
    ]);
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: 'select-1',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'select-int-1',
          scopePath: 'root',
          priority: 1,
          rootEntryNodeId: 'select_node',
          sourceNodeId: 'select_node',
          prompt: {
            type: 'userSelect',
            params: { description: 'Choose', userSelectOptions: [{ key: 'x', value: 'X' }] }
          }
        }
      ]
    });

    await softDeleteChatItems({
      sourceType,
      sourceId,
      chatId,
      contentIds: ['reply-2']
    });
    expect(await chatCheckpointService.findByChat({ sourceType, sourceId, chatId })).toBeNull();
    const tailAi = await findOneChatItemDoc({
      sourceType,
      appId: sourceId,
      chatId,
      dataId: 'select-1',
      deleteTime: null
    });
    expect(tailAi?.value).toEqual([
      {
        interactive: {
          type: 'userSelect',
          interruptId: 'select-int-1',
          status: 'expired',
          params: { description: 'Choose', userSelectOptions: [{ key: 'x', value: 'X' }] }
        }
      }
    ]);
  });

  it('does not touch earlier submitted query card when a newer undeleted AI message still exists at tail', async () => {
    const sourceId = '65f000000000000000000014';
    const sourceType = ChatSourceTypeEnum.app;
    const { chatId, teamId, tmbId } = await createChatTree({ sourceType, sourceId });
    const source = { sourceType, appId: sourceId, chatId, teamId, tmbId };

    await insertChatItemDocs([
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'ask-1',
        value: [
          {
            interactive: {
              ...makeAskPrompt('ask-int-2'),
              interruptId: 'ask-int-2',
              status: 'submitted'
            }
          }
        ]
      },
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'reply-2',
        value: [{ text: { content: 'Reply 2' } }]
      },
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'later-3',
        value: [{ text: { content: 'Later 3' } }]
      }
    ]);

    await softDeleteChatItems({ sourceType, sourceId, chatId, contentIds: ['reply-2'] });
    const ask1 = await findOneChatItemDoc({
      sourceType,
      appId: sourceId,
      chatId,
      dataId: 'ask-1'
    });
    expect(ask1?.obj === ChatRoleEnum.AI ? ask1.value[0]?.interactive : undefined).toMatchObject({
      status: 'submitted'
    });
  });

  it('keeps active checkpoint and tail pending card intact on no-op deletion of missing or already-deleted dataIds', async () => {
    const sourceId = '65f000000000000000000015';
    const sourceType = ChatSourceTypeEnum.app;
    const { chatId, teamId, tmbId } = await createChatTree({ sourceType, sourceId });
    const source = { sourceType, appId: sourceId, chatId, teamId, tmbId };
    const deletedAt = new Date('2026-01-01T00:00:00.000Z');
    const selectPrompt = {
      type: 'userSelect' as const,
      params: { description: 'Keep me', userSelectOptions: [{ key: 'a', value: 'A' }] }
    };

    await insertChatItemDocs([
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'already-deleted',
        deleteTime: deletedAt,
        value: [{ text: { content: 'Old deleted' } }]
      },
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'active-ai',
        value: [{ interactive: { ...selectPrompt, interruptId: 'int-keep-1', status: 'pending' } }]
      }
    ]);
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: 'active-ai',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-keep-1',
          scopePath: 'root/select_1',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: selectPrompt
        }
      ]
    });

    await softDeleteChatItems({
      sourceType,
      sourceId,
      chatId,
      contentIds: ['missing-id', 'already-deleted']
    });

    expect(await chatCheckpointService.findByChat({ sourceType, sourceId, chatId })).toMatchObject({
      aiChatItemDataId: 'active-ai'
    });
    const activeAi = await findOneChatItemDoc({ ...source, dataId: 'active-ai' });
    expect(activeAi?.obj === ChatRoleEnum.AI && activeAi.value[0]?.interactive?.status).toBe(
      'pending'
    );
    const oldDeleted = await findOneChatItemDoc({ ...source, dataId: 'already-deleted' });
    expect(oldDeleted?.deleteTime).toEqual(deletedAt);
  });

  it('does nothing for an empty deletion list', async () => {
    const softDeleteSpy = vi.fn();
    chatItemRepoOverrides.softDeleteByDataIds = softDeleteSpy;
    await softDeleteChatItems({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '65f000000000000000000003',
      chatId: 'chat',
      contentIds: []
    });
    expect(softDeleteSpy).not.toHaveBeenCalled();
  });
});

const mocks = vi.hoisted(() => ({
  scheduleChatFilesDeletionByPrefix: vi.fn(),
  scheduleChatFilesDeletionByPrefixes: vi.fn()
}));
vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    scheduleChatFilesDeletionByPrefix: mocks.scheduleChatFilesDeletionByPrefix,
    scheduleChatFilesDeletionByPrefixes: mocks.scheduleChatFilesDeletionByPrefixes
  })
}));

const createChatTree = async ({
  sourceType,
  sourceId,
  chatId = getNanoid(),
  legacy = false,
  source = ChatSourceEnum.online
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId?: string;
  legacy?: boolean;
  source?: ChatSourceEnum;
}) => {
  const teamId = '65f000000000000000000001';
  const tmbId = '65f000000000000000000002';
  const chatSource = { sourceType };

  await insertChatDoc({
    ...chatSource,
    teamId,
    tmbId,
    appId: sourceId,
    chatId,
    source,
    title: `chat-${chatId}`
  });
  await insertChatItemDoc({
    ...chatSource,
    teamId,
    tmbId,
    appId: sourceId,
    chatId,
    dataId: getNanoid(),
    obj: ChatRoleEnum.AI,
    value: [{ text: { content: 'answer' } }]
  });
  await insertChatItemResponseDocs([
    {
      ...chatSource,
      teamId,
      appId: sourceId,
      chatId,
      chatItemDataId: getNanoid(),
      data: { nodeId: 'node-1' }
    }
  ]);

  if (legacy) {
    await Promise.all([
      updateChatDocs({ appId: sourceId, chatId }, { $unset: { sourceType: '' } }),
      updateChatItemDocs({ appId: sourceId, chatId }, { $unset: { sourceType: '' } }),
      updateChatItemResponseDocs({ appId: sourceId, chatId }, { $unset: { sourceType: '' } })
    ]);
  }

  return { chatId, teamId, tmbId };
};

describe('deleteChatResourcesBySource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(chatRepoOverrides);
    resetDalRepoOverrides(chatItemRepoOverrides);
    mocks.scheduleChatFilesDeletionByPrefix.mockResolvedValue(undefined);
    mocks.scheduleChatFilesDeletionByPrefixes.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetDalRepoOverrides(chatRepoOverrides);
    resetDalRepoOverrides(chatItemRepoOverrides);
  });

  it('deletes app legacy and source-aware chat resources by source including checkpoints', async () => {
    const sourceId = '65f000000000000000000003';
    const first = await createChatTree({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      legacy: true
    });
    await createChatTree({
      sourceType: ChatSourceTypeEnum.app,
      sourceId
    });
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId: first.teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId: first.chatId,
      aiChatItemDataId: 'ai-ckpt-1',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-src-1',
          scopePath: 'root',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: {
            type: 'userSelect',
            params: { description: '', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        }
      ]
    });

    const realChatRepo = injectRepo(ChatRepoToken);
    const listSpy = vi.fn(realChatRepo.listAccessRecordsBySource.bind(realChatRepo));
    chatRepoOverrides.listAccessRecordsBySource = listSpy;
    try {
      await deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.app,
        sourceId
      });
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
    }

    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(0);
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: first.chatId
      })
    ).toBeNull();
    expect(mocks.scheduleChatFilesDeletionByPrefix).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      tx: expect.anything()
    });
  });

  it('does nothing when chatIds is explicitly empty', async () => {
    const sourceId = '65f000000000000000000006';
    await createChatTree({
      sourceType: ChatSourceTypeEnum.app,
      sourceId
    });

    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatIds: []
    });

    expect(await countChatDocs({ appId: sourceId })).toBe(1);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(1);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(1);
    expect(mocks.scheduleChatFilesDeletionByPrefix).not.toHaveBeenCalled();
  });

  it('deletes skill edit chat resources without deleting app chat sandboxes', async () => {
    const sourceId = '65f000000000000000000004';
    const { chatId, tmbId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId
    });

    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId,
      chatIds: [chatId]
    });

    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(0);
    expect(mocks.scheduleChatFilesDeletionByPrefixes).toHaveBeenCalledWith({
      items: [
        {
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId,
          chatId,
          uId: tmbId
        }
      ],
      tx: expect.anything()
    });
  });

  it('deletes all child tables and only the member file prefixes after rechecking ownership in the first transaction', async () => {
    const sourceId = '65f000000000000000000007';
    const { chatId, teamId, tmbId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId
    });
    const realChatRepo = injectRepo(ChatRepoToken);
    const listSpy = vi.fn(realChatRepo.listAccessRecordsBySource.bind(realChatRepo));
    chatRepoOverrides.listAccessRecordsBySource = listSpy;
    try {
      await deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        sourceId,
        chatIds: [chatId, chatId, 'missing'],
        scope: { teamId, tmbId }
      });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(listSpy.mock.calls[1][0]).toMatchObject({ chatIds: [chatId], tx: expect.anything() });
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
    }
    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(0);
    // response 记录没有 tmbId 字段，不能把成员过滤条件直接复制给子表。
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(0);
    expect(mocks.scheduleChatFilesDeletionByPrefixes).toHaveBeenCalledExactlyOnceWith({
      items: [
        {
          sourceType: ChatSourceTypeEnum.workflowBuilder,
          sourceId,
          chatId,
          uId: tmbId
        }
      ],
      tx: expect.anything()
    });
  });

  it('skips unsafe file prefixes for legacy empty chat IDs without skipping valid chats', async () => {
    const sourceId = '65f000000000000000000015';
    const uId = '65f000000000000000000002';
    await deleteChatBatchBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chats: [
        { chatId: '', uId },
        { chatId: 'valid', uId }
      ]
    });
    expect(mocks.scheduleChatFilesDeletionByPrefixes).toHaveBeenCalledExactlyOnceWith({
      items: [{ sourceType: ChatSourceTypeEnum.app, sourceId, chatId: 'valid', uId }],
      tx: expect.anything()
    });
  });

  it('splits large batch chat deletions (>100 chats) into bounded transactions with batch prefix scheduling', async () => {
    const sourceId = '65f000000000000000000015';
    const teamId = '65f000000000000000000001';
    const tmbId = '65f000000000000000000002';
    const chatIds = Array.from({ length: 105 }, (_, i) => `batch-chat-${i}`);
    await insertChatDocs(
      chatIds.map((chatId) => ({
        sourceType: ChatSourceTypeEnum.app,
        teamId,
        tmbId,
        appId: sourceId,
        chatId,
        source: ChatSourceEnum.online,
        title: `chat-${chatId}`
      }))
    );

    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatIds,
      scope: { teamId, tmbId }
    });

    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(mocks.scheduleChatFilesDeletionByPrefixes).toHaveBeenCalledTimes(2);
    expect(mocks.scheduleChatFilesDeletionByPrefixes.mock.calls[0]?.[0]?.items).toHaveLength(100);
    expect(mocks.scheduleChatFilesDeletionByPrefixes.mock.calls[1]?.[0]?.items).toHaveLength(5);
  });

  it('keeps the last source page until outbox commit and retries from the remaining rows', async () => {
    const source = { sourceType: ChatSourceTypeEnum.skillEdit, sourceId: createEntityId() };
    const appId = source.sourceId;
    const { teamId, tmbId } = await createChatTree(source);
    await insertChatDocs(
      Array.from({ length: 2000 }, (_, i) => ({
        teamId,
        tmbId,
        appId,
        sourceType: source.sourceType,
        chatId: `skill-${i}`
      }))
    );
    await createChatTree({ ...source, sourceType: ChatSourceTypeEnum.app });
    mocks.scheduleChatFilesDeletionByPrefix.mockRejectedValueOnce(new Error('outbox unavailable'));
    await expect(deleteChatResourcesBySource(source)).rejects.toThrow('outbox unavailable');
    expect(await countChatDocs({ appId, sourceType: source.sourceType })).toBe(1);
    await deleteChatResourcesBySource(source);
    expect(await countChatDocs({ appId, sourceType: source.sourceType })).toBe(0);
    expect(await countChatDocs({ appId, sourceType: ChatSourceTypeEnum.app })).toBe(1);
    expect(await countChatItemDocs({ appId, sourceType: ChatSourceTypeEnum.app })).toBe(1);
  });

  it.each(['selected', 'retention'])(
    'keeps the original cleanup during generation on a repeated %s delete',
    async (mode) => {
      const source = { sourceType: ChatSourceTypeEnum.app, sourceId: createEntityId() };
      const { chatId, teamId, tmbId } = await createChatTree(source);
      const scope = { appId: source.sourceId, chatId };
      await insertChatItemDocs(
        Array.from({ length: 2000 }, () => ({
          ...scope,
          teamId,
          tmbId,
          sourceType: source.sourceType,
          obj: ChatRoleEnum.AI
        }))
      );
      const repo = injectRepo(ChatRepoToken);
      const before = new Date('2025-01-01');
      await updateOneChatDoc(scope, { $set: { updateTime: new Date('2024-01-01') } });
      const chats = (await repo.listExpiredForCleanup({ teamId, before })).filter(
        (row) => row.chatId === chatId
      );
      expect(chats).toHaveLength(1);
      const lease = await tryStartChatGenerationLease({ ...source, chatId });
      expect(lease).toBeDefined();
      try {
        await deleteChatResourcesBySource({ ...source, chatIds: [chatId], scope: { teamId } });
        const [original] = await Array.fromAsync(repo.iteratePendingCleanups(0));
        expect(original).toMatchObject(source);
        // 在生成仍未结束时重放指定请求或过期扫描的旧候选，不得接管原清理批次。
        if (mode === 'selected') {
          const other = await createChatTree(source);
          await deleteChatResourcesBySource({
            ...source,
            chatIds: [chatId, other.chatId],
            scope: { teamId }
          });
          expect(await countChatDocs({ appId: source.sourceId, chatId: other.chatId })).toBe(0);
          // 另一请求在标记前已完成鉴权，此时只能依靠首批事务内的复核。
          await deleteChatBatchBySource({
            ...source,
            chats: [{ chatId, uId: tmbId }],
            scope: { teamId }
          });
        } else {
          expect(await repo.listExpiredForCleanup({ teamId, before })).not.toContainEqual(chats[0]);
          await deleteChatBatchBySource({ ...source, chats, retention: { teamId, before } });
        }
        expect(await Array.fromAsync(repo.iteratePendingCleanups(0))).toEqual([original]);
        await insertChatItemResponseDocs([
          { ...scope, teamId, sourceType: source.sourceType, chatItemDataId: 'in-flight' }
        ]);
        await updateOneChatDoc(scope, { $set: { deleteTime: new Date('2020-01-01') } });
        await recoverChatCleanups(vi.fn());
        expect(await countChatItemResponseDocs(scope)).toBe(1);
      } finally {
        await lease?.release();
      }
      await recoverChatCleanups(vi.fn());
      expect(await countChatDocs(scope)).toBe(0);
      expect(await countChatItemResponseDocs(scope)).toBe(0);
      expect(await countChatItemDocs(scope)).toBe(0);
    }
  );

  it('rechecks earlier tables before releasing a chat ID even when the generation already ended', async () => {
    const source = { sourceType: ChatSourceTypeEnum.app, sourceId: createEntityId() };
    const { chatId, teamId, tmbId } = await createChatTree(source);
    const scope = { appId: source.sourceId, chatId };
    await insertChatItemDocs(
      Array.from({ length: 2000 }, () => ({
        ...scope,
        teamId,
        tmbId,
        sourceType: source.sourceType,
        obj: ChatRoleEnum.AI
      }))
    );
    const repo = injectRepo(ChatRepoToken);
    const list = repo.listCleanupBatch.bind(repo);
    let wrote = false;
    chatRepoOverrides.listCleanupBatch = async (args) => {
      if (!wrote) {
        wrote = true;
        await insertChatItemResponseDocs([
          { ...scope, teamId, sourceType: source.sourceType, chatItemDataId: 'late' }
        ]);
      }
      return list(args);
    };
    await deleteChatResourcesBySource({ ...source, chatIds: [chatId], scope: { teamId } });
    expect(wrote).toBe(true);
    expect(await countChatItemResponseDocs(scope)).toBe(0);
    expect(await countChatDocs(scope)).toBe(0);
  });

  it('propagates unknown commit results without continuing to another cleanup batch', async () => {
    const error = new DbTransactionOutcomeUnknownError(new Error('commit lost'));
    const batch = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: createEntityId(),
      cleanupId: createEntityId()
    };
    chatRepoOverrides.iteratePendingCleanups = async function* () {
      yield batch;
      yield batch;
    };
    const lookup = vi.fn(async () => {
      throw error;
    });
    chatRepoOverrides.listCleanupBatch = lookup;
    await expect(recoverChatCleanups(vi.fn())).rejects.toBe(error);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('resumes an interrupted long chat and fences both new messages and stale cleanup replays', async () => {
    const source = { sourceType: ChatSourceTypeEnum.app, sourceId: createEntityId() };
    const { chatId, teamId, tmbId } = await createChatTree(source);
    const scope = { appId: source.sourceId, chatId };
    await insertChatItemDocs(
      Array.from({ length: 2001 }, () => ({
        ...scope,
        teamId,
        tmbId,
        sourceType: source.sourceType,
        obj: ChatRoleEnum.AI
      }))
    );
    const old = new Date('2020-01-01');
    await updateOneChatDoc(scope, { $set: { updateTime: old } });
    const before = new Date('2021-01-01');
    const repo = injectRepo(ChatRepoToken);
    const chats = await repo.listExpiredForCleanup({ teamId, before });
    mocks.scheduleChatFilesDeletionByPrefixes.mockRejectedValueOnce(new Error('last page failed'));
    await expect(
      deleteChatBatchBySource({ ...source, chats, retention: { teamId, before } })
    ).rejects.toThrow('last page failed');
    // 第一页已提交 1 条响应和 1999 条消息，最后一页回滚，父行仍占用旧 chatId。
    expect(await countChatItemDocs(scope)).toBe(3);
    expect(await countChatDocs({ ...scope, cleanupId: { $exists: true } })).toBe(1);
    await expect(
      updateChatPublishSource({ ...source, chatId, teamId, tmbId, source: ChatSourceEnum.online })
    ).rejects.toBe(ChatErrEnum.chatIsGenerating);
    await expect(rebindChatId({ ...source, oldChatId: chatId, newChatId: 'reset' })).rejects.toBe(
      ChatErrEnum.chatIsGenerating
    );

    await recoverChatCleanups(vi.fn());
    expect(await countChatItemDocs(scope)).toBe(3);
    await updateOneChatDoc(scope, { $set: { deleteTime: old } });
    const [stale] = await Array.fromAsync(repo.iteratePendingCleanups(0));
    expect(stale).toMatchObject(source);
    await recoverChatCleanups(vi.fn());
    expect(await countChatDocs(scope)).toBe(0);
    expect(await countChatItemDocs(scope)).toBe(0);
    await createChatTree({ ...source, chatId });
    chatRepoOverrides.iteratePendingCleanups = async function* () {
      yield stale;
    };
    await recoverChatCleanups(vi.fn());
    expect(await countChatDocs(scope)).toBe(1);
    expect(await countChatItemDocs(scope)).toBe(1);
    expect(mocks.scheduleChatFilesDeletionByPrefixes).toHaveBeenCalledTimes(2);
  });

  it.each([0, 2000])(
    'keeps an active chat on retention conflict with %i extra messages',
    async (extra) => {
      const sourceType = ChatSourceTypeEnum.app,
        sourceId = createEntityId();
      const { teamId, tmbId, chatId } = await createChatTree({ sourceType, sourceId });
      const before = new Date('2025-01-01T00:00:00.000Z');
      const scope = { appId: sourceId, chatId };
      if (extra) {
        await insertChatItemDocs(
          Array.from({ length: extra }, () => ({
            ...scope,
            teamId,
            tmbId,
            sourceType,
            obj: ChatRoleEnum.AI
          }))
        );
      }
      await updateOneChatDoc(scope, { $set: { updateTime: new Date('2024-01-01T00:00:00.000Z') } });
      const actual = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
        '@fastgpt/dal/db/container'
      );
      const real = actual.injectRepo(ChatRepoToken);
      const chats = (await real.listExpiredForCleanup({ teamId, before })).filter(
        (row) => row.chatId === chatId
      );
      expect(chats.length).toEqual(1);
      let attempts = 0;
      chatRepoOverrides.confirmExpiredForCleanup = async (args) => {
        const rows = await real.confirmExpiredForCleanup(args);
        // 独立会话在复核后更新主记录，让真实事务与清理写入发生冲突。
        if (++attempts === 1) {
          expect(rows).toHaveLength(1);
          await updateOneChatDoc(scope, { $set: { updateTime: new Date() } });
        }
        return rows;
      };
      await deleteChatBatchBySource({ sourceType, sourceId, chats, retention: { teamId, before } });
      expect(attempts).toBeGreaterThan(1);
      expect(await countChatDocs(scope)).toBe(1);
      expect(await countChatItemDocs(scope)).toBe(1 + extra);
      expect(await countChatItemResponseDocs(scope)).toBe(1);
      expect(mocks.scheduleChatFilesDeletionByPrefixes).not.toHaveBeenCalled();
    }
  );

  it('rolls back all chat DB deletions when scheduling S3 prefix outbox fails inside transaction', async () => {
    const sourceId = '65f000000000000000000012';
    const { chatId, teamId, tmbId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId
    });
    mocks.scheduleChatFilesDeletionByPrefixes.mockRejectedValueOnce(
      new Error('outbox write failed')
    );

    await expect(
      deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        sourceId,
        chatIds: [chatId],
        scope: { teamId, tmbId }
      })
    ).rejects.toThrow('outbox write failed');

    expect(await countChatDocs({ appId: sourceId })).toBe(1);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(1);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(1);
  });

  it('rejects a mixed-owner batch before deleting any records or files', async () => {
    const sourceId = '65f000000000000000000008';
    const first = await createChatTree({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId
    });
    const second = await createChatTree({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId
    });
    await updateOneChatDoc(
      { appId: sourceId, chatId: second.chatId },
      { $set: { tmbId: '65f000000000000000000009' } }
    );
    await expect(
      deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        sourceId,
        chatIds: [first.chatId, second.chatId],
        scope: { teamId: first.teamId, tmbId: first.tmbId }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(await countChatDocs({ appId: sourceId })).toBe(2);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(2);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(2);
    expect(mocks.scheduleChatFilesDeletionByPrefix).not.toHaveBeenCalled();
    expect(mocks.scheduleChatFilesDeletionByPrefixes).not.toHaveBeenCalled();
  });

  it('does not delete orphaned child records for an unverified chat ID', async () => {
    const sourceId = '65f000000000000000000010';
    const { chatId, teamId, tmbId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId
    });
    await clearChatCollection({ appId: sourceId, chatId });
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId,
      chatIds: [chatId],
      scope: { teamId, tmbId }
    });
    expect(await countChatItemDocs({ appId: sourceId })).toBe(1);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(1);
    expect(mocks.scheduleChatFilesDeletionByPrefix).not.toHaveBeenCalled();
    expect(mocks.scheduleChatFilesDeletionByPrefixes).not.toHaveBeenCalled();
  });

  it('excludes a rebuilt chat while still deleting its orphaned sibling', async () => {
    const source = { sourceType: ChatSourceTypeEnum.app, sourceId: createEntityId() };
    const appId = source.sourceId;
    const { teamId, tmbId } = await createChatTree({ ...source, chatId: 'aa' });
    await createChatTree({ ...source, chatId: 'bb' });
    await clearChatCollection({ appId });
    const repo = injectRepo(ChatRepoToken);
    const list = repo.listAccessRecordsBySource.bind(repo);
    chatRepoOverrides.listAccessRecordsBySource = async (args) => {
      const rows = await list(args);
      if (!args.tx)
        await insertChatDoc({ appId, teamId, tmbId, sourceType: source.sourceType, chatId: 'aa' });
      return rows;
    };
    await deleteChatResourcesBySource({ ...source, chatIds: ['aa', 'bb'], scope: { teamId } });
    expect(await countChatItemDocs({ appId, chatId: 'aa' })).toBe(1);
    expect(await countChatItemDocs({ appId, chatId: 'bb' })).toBe(0);
    expect(await countChatItemResponseDocs({ appId, chatId: 'bb' })).toBe(0);
  });

  it('preserves resource-level cleanup of explicitly selected orphaned App records', async () => {
    const sourceId = '65f000000000000000000011';
    const { chatId, teamId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.app,
      sourceId
    });
    await clearChatCollection({ appId: sourceId, chatId });
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatIds: [chatId],
      scope: { teamId }
    });
    expect(await countChatItemDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(0);
    expect(mocks.scheduleChatFilesDeletionByPrefix).not.toHaveBeenCalled();
  });

  it('handles legacy chats without tmbId by resource scope and fails closed when member scope or corrupted rows appear', async () => {
    const sourceId = '65f000000000000000000016';
    const teamId = '65f000000000000000000001';
    const chatId = getNanoid();
    await insertChatDoc({
      sourceType: ChatSourceTypeEnum.app,
      teamId,
      appId: sourceId,
      chatId,
      source: ChatSourceEnum.online,
      title: 'legacy-no-tmb'
    });
    await insertChatItemDoc({
      sourceType: ChatSourceTypeEnum.app,
      teamId,
      tmbId: '65f000000000000000000002',
      appId: sourceId,
      chatId,
      dataId: getNanoid(),
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'legacy answer' } }]
    });

    await expect(
      deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatIds: [chatId],
        scope: { teamId, tmbId: '65f000000000000000000002' }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(await countChatDocs({ appId: sourceId })).toBe(1);

    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatIds: [chatId],
      scope: { teamId }
    });
    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(0);

    await insertChatDoc({
      sourceType: ChatSourceTypeEnum.app,
      teamId,
      appId: sourceId,
      chatId: 'corrupted-access-row',
      source: ChatSourceEnum.online
    });
    await updateChatDocs(
      { appId: sourceId, chatId: 'corrupted-access-row' },
      { $unset: { teamId: '' } }
    );
    await expect(
      deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        scope: { teamId }
      })
    ).rejects.toThrow();
    expect(await countChatDocs({ appId: sourceId })).toBe(1);
  });

  it('starts spill pagination after the generation ends, including late keys before the first page', async () => {
    const { S3TtlRepoToken } = await import('@fastgpt/dal/db/repos/s3Ttl/repo');
    const { buildToolOutputSpillS3Key, getS3ToolOutputSpillSource } =
      await import('@fastgpt/service/common/s3/sources/toolOutputSpill');
    const source = { sourceType: ChatSourceTypeEnum.app, sourceId: createEntityId() };
    const { chatId, teamId } = await createChatTree(source);
    const spills = getS3ToolOutputSpillSource();
    const ttl = injectRepo(S3TtlRepoToken);
    const keys = Array.from({ length: 502 }, (_, i) =>
      buildToolOutputSpillS3Key({
        ...source,
        chatId,
        spillId: 'sp_' + i.toString(16).padStart(24, '0')
      })
    );
    const expiredTime = new Date(Date.now() + 86400000);
    const write = (minioKey: string) =>
      ttl.extendExpirationUpsert({ bucketName: spills.bucketName, minioKey, expiredTime });
    await Promise.all(keys.slice(1).map(write));
    const repo = injectRepo(ChatRepoToken);
    const list = repo.listCleanupBatch.bind(repo);
    const lease = await tryStartChatGenerationLease({ ...source, chatId });
    expect(lease).toBeDefined();
    const schedule = vi.spyOn(spills, 'scheduleDeletionByKeys').mockResolvedValue(undefined);
    chatRepoOverrides.listCleanupBatch = async (args) => {
      if (!args.tx) {
        // 首批已提交，生成结束前写入一个排在原首页之前的键。
        await write(keys[0]);
        await lease?.release();
      }
      return list(args);
    };
    try {
      await deleteChatResourcesBySource({ ...source, chatIds: [chatId], scope: { teamId } });
      expect(schedule.mock.calls.map(([page]) => page.keys.length)).toEqual([500, 2]);
      expect(schedule.mock.calls.flatMap(([page]) => page.keys)).toEqual(keys);
      expect(await countChatDocs({ appId: source.sourceId, chatId })).toBe(0);
    } finally {
      schedule.mockRestore();
      await lease?.release();
    }
  });

  it('deletes single-chat tool output spills via bounded s3_ttls exact-key lookup without scanning chatitems.value', async () => {
    const { S3TtlRepoToken } = await import('@fastgpt/dal/db/repos/s3Ttl/repo');
    const { buildToolOutputSpillS3Key, getS3ToolOutputSpillSource } =
      await import('@fastgpt/service/common/s3/sources/toolOutputSpill');
    const spillSource = getS3ToolOutputSpillSource();
    const byKeysSpy = vi.spyOn(spillSource, 'scheduleDeletionByKeys').mockResolvedValue(undefined);
    const byPrefixSpy = vi
      .spyOn(spillSource, 'scheduleDeletionByPrefix')
      .mockResolvedValue(undefined);
    const chatItemListSpy = vi.fn();
    chatItemRepoOverrides.listByChat = chatItemListSpy;

    try {
      const sourceId = '65f000000000000000000019';
      const fixedWechatChatId = 'wechat_fixed_user_chat';
      const siblingChatId = 'wechat_fixed_user_chat_2';
      const { teamId, tmbId } = await createChatTree({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: fixedWechatChatId
      });
      await createChatTree({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: siblingChatId
      });

      const oldSpillKey = buildToolOutputSpillS3Key({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: fixedWechatChatId,
        spillId: 'sp_111122223333444455556666'
      });
      const abortedUnpersistedSpillKey = buildToolOutputSpillS3Key({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: fixedWechatChatId,
        spillId: 'sp_aaaaaaaaaaaaaaaaaaaaaaaa'
      });
      const siblingSpillKey = buildToolOutputSpillS3Key({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId: siblingChatId,
        spillId: 'sp_999988887777666655554444'
      });

      const ttlRepo = injectRepo(S3TtlRepoToken);
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await ttlRepo.extendExpirationUpsert({
        bucketName: spillSource.bucketName,
        minioKey: oldSpillKey,
        expiredTime: future
      });
      await ttlRepo.extendExpirationUpsert({
        bucketName: spillSource.bucketName,
        minioKey: abortedUnpersistedSpillKey,
        expiredTime: future
      });
      await ttlRepo.extendExpirationUpsert({
        bucketName: spillSource.bucketName,
        minioKey: siblingSpillKey,
        expiredTime: future
      });

      await deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatIds: [fixedWechatChatId],
        scope: { teamId, tmbId }
      });

      // 绝不回扫 chatitems.value，也绝不使用可复用 chatId 前缀删除。
      expect(chatItemListSpy).not.toHaveBeenCalled();
      expect(byPrefixSpy).not.toHaveBeenCalled();
      expect(byKeysSpy).toHaveBeenCalledWith({
        keys: [oldSpillKey, abortedUnpersistedSpillKey],
        tx: expect.anything()
      });
    } finally {
      resetDalRepoOverrides(chatItemRepoOverrides);
      byKeysSpy.mockRestore();
      byPrefixSpy.mockRestore();
    }
  });

  it('keeps chat_subagent_items untouched on soft delete (Option A) and rebinds/deletes all 5 tables', async () => {
    const sourceId = '65f000000000000000000012';
    const [subSessionId, targetAppId] = [createEntityId(), createEntityId()];
    const { chatId, teamId, tmbId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.app,
      sourceId
    });
    const subagentRepo = injectRepo(ChatSubagentItemRepoToken);
    await insertChatItemDoc({
      sourceType: ChatSourceTypeEnum.app,
      teamId,
      tmbId,
      appId: sourceId,
      chatId,
      dataId: 'round-2',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'round 2 answer' } }]
    });
    const makeSubRun = (runSeq: number, rootChatItemDataId: string, rootChatId = chatId) => ({
      teamId,
      subSessionId,
      targetAppId,
      rootSourceType: ChatSourceTypeEnum.app,
      rootSourceId: sourceId,
      rootChatId,
      rootChatItemDataId,
      runSeq,
      status: 'completed' as const,
      input: [{ text: { content: `step ${runSeq}` } }],
      steps: [{ text: { content: `answer ${runSeq}` } }]
    });

    await subagentRepo.insertRun({ run: makeSubRun(1, 'round-1') });
    await subagentRepo.insertRun({ run: makeSubRun(2, 'round-2') });
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      aiChatItemDataId: 'round-2',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-sub-1',
          scopePath: 'root',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: {
            type: 'userSelect',
            params: { description: '', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        }
      ]
    });

    // 1. Option A：softDeleteChatItems 清理断点但不改动 chat_subagent_items（由 chatitems.deleteTime 作为唯一事实源）
    await softDeleteChatItems({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      contentIds: ['round-2']
    });
    const readRuns = (rootChatId: string) =>
      subagentRepo.findRunsBySubSession({
        teamId,
        rootSourceType: ChatSourceTypeEnum.app,
        rootSourceId: sourceId,
        rootChatId,
        subSessionId
      });
    expect((await readRuns(chatId)).map((r) => r.runSeq)).toEqual([1, 2]);
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId
      })
    ).toBeNull();

    // 2. rebindChatId 单事务原子改绑全部 4 张表
    const newChatId = getNanoid(26);
    await rebindChatId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      oldChatId: chatId,
      newChatId
    });
    expect(await countChatDocs({ appId: sourceId, chatId: newChatId })).toBe(1);
    expect(await countChatItemDocs({ appId: sourceId, chatId: newChatId })).toBe(2);
    expect(await countChatItemResponseDocs({ appId: sourceId, chatId: newChatId })).toBe(1);
    expect(await readRuns(newChatId)).toHaveLength(2);

    // 3. deleteChatResourcesBySource（事务内 5 表）与 deleteChatBatchBySource（同事务清理并登记附件）均完整清理
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatIds: [newChatId]
    });
    expect(await readRuns(newChatId)).toEqual([]);

    const batchTree = await createChatTree({ sourceType: ChatSourceTypeEnum.app, sourceId });
    await subagentRepo.insertRun({ run: makeSubRun(1, 'batch-r1', batchTree.chatId) });
    await deleteChatBatchBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chats: [{ chatId: batchTree.chatId, uId: tmbId }]
    });
    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(0);
    expect(await readRuns(batchTree.chatId)).toEqual([]);
    expect(mocks.scheduleChatFilesDeletionByPrefixes).toHaveBeenCalledWith({
      items: [
        { sourceType: ChatSourceTypeEnum.app, sourceId, chatId: batchTree.chatId, uId: tmbId }
      ],
      tx: expect.anything()
    });
  });

  it('skips chat access query on whole-source delete and still cleans resource-scoped orphaned children', async () => {
    const sourceId = '65f000000000000000000015';
    const [subSessionId, targetAppId] = [createEntityId(), createEntityId()];
    const { chatId, teamId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.app,
      sourceId
    });
    const subagentRepo = injectRepo(ChatSubagentItemRepoToken);
    await subagentRepo.insertRun({
      run: {
        teamId,
        subSessionId,
        targetAppId,
        rootSourceType: ChatSourceTypeEnum.app,
        rootSourceId: sourceId,
        rootChatId: chatId,
        rootChatItemDataId: 'whole-source-r1',
        runSeq: 1,
        status: 'completed',
        input: [{ text: { content: 'step' } }],
        steps: [{ text: { content: 'answer' } }]
      }
    });

    const realChatRepo = injectRepo(ChatRepoToken);
    const listSpy = vi.fn(realChatRepo.listAccessRecordsBySource.bind(realChatRepo));
    chatRepoOverrides.listAccessRecordsBySource = listSpy;
    try {
      await deleteChatResourcesBySource({ sourceType: ChatSourceTypeEnum.app, sourceId });
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
    }
    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(await countChatItemDocs({ appId: sourceId })).toBe(0);
    expect(
      await subagentRepo.findRunsBySubSession({
        teamId,
        rootSourceType: ChatSourceTypeEnum.app,
        rootSourceId: sourceId,
        rootChatId: chatId,
        subSessionId
      })
    ).toEqual([]);

    // Resource-level scope without chatIds cleans orphaned child docs even when 0 chats rows exist
    const orphanTree = await createChatTree({ sourceType: ChatSourceTypeEnum.app, sourceId });
    await clearChatCollection({ appId: sourceId });
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      scope: { teamId }
    });
    expect(await countChatItemDocs({ appId: sourceId, chatId: orphanTree.chatId })).toBe(0);
    expect(await countChatItemResponseDocs({ appId: sourceId })).toBe(0);
  });

  it('paginates >2000 chat_step_memos inside deleteChildPage budget across batch, whole-source, and orphan cleanups', async () => {
    const sourceId = createEntityId();
    const siblingSourceId = createEntityId();
    const { chatId, teamId, tmbId } = await createChatTree({
      sourceType: ChatSourceTypeEnum.app,
      sourceId
    });
    await createChatTree({ sourceType: ChatSourceTypeEnum.app, sourceId: siblingSourceId });
    const memoRepo = injectRepo(ChatStepMemoRepoToken);
    const { connectionMongo, Types } = await import('@fastgpt/service/common/mongo');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 86_400_000);
    const memoCol = connectionMongo.connection.collection('chat_step_memos');

    // 插入 2001 条 chat_step_memos（超过单页 2000 预算）+ 1 条兄弟应用备忘
    await memoCol.insertMany([
      ...Array.from({ length: 2001 }, (_, idx) => ({
        teamId: new Types.ObjectId(teamId),
        sourceType: ChatSourceTypeEnum.app,
        sourceId: new Types.ObjectId(sourceId),
        chatId,
        runId: 'run-big-memo',
        epoch: 1,
        memoKey: `root::n-${idx}::0`,
        outputPayload: { idx },
        createdAt: now,
        expiresAt
      })),
      {
        teamId: new Types.ObjectId(teamId),
        sourceType: ChatSourceTypeEnum.app,
        sourceId: new Types.ObjectId(siblingSourceId),
        chatId: 'sibling-chat',
        runId: 'run-sibling-keep',
        epoch: 1,
        memoKey: 'root::keep::0',
        outputPayload: { ok: true },
        createdAt: now,
        expiresAt
      }
    ]);

    // 1. 首批消耗 2000 预算（1 响应 + 1 消息 + 1998 备忘），尾页注错回滚时父会话与剩余 3 条备忘保留，重试后彻底清空；
    //    同步断言 MongoDB 下首次删除、续删与孤儿清理事务声明的 options.repos 均包含 ChatStepMemoRepoToken（DAL I3）。
    const dalTxMod = await import('@fastgpt/dal/db/transaction');
    const txSpy = vi.spyOn(dalTxMod, 'runInTransaction');
    try {
      mocks.scheduleChatFilesDeletionByPrefixes.mockRejectedValueOnce(new Error('tail page fail'));
      await expect(
        deleteChatResourcesBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatIds: [chatId],
          scope: { teamId, tmbId }
        })
      ).rejects.toThrow('tail page fail');
      expect(txSpy).toHaveBeenCalled();
      for (const [, opts] of txSpy.mock.calls) {
        expect(opts?.repos).toContain(ChatStepMemoRepoToken);
      }
      txSpy.mockClear();

      expect(await memoCol.countDocuments({ sourceId: new Types.ObjectId(sourceId) })).toBe(3);
      expect(await countChatDocs({ appId: sourceId, chatId, cleanupId: { $exists: true } })).toBe(
        1
      );

      await updateOneChatDoc(
        { appId: sourceId, chatId },
        { $set: { deleteTime: new Date('2020-01-01') } }
      );
      await recoverChatCleanups(vi.fn());
      expect(txSpy).toHaveBeenCalled();
      for (const [, opts] of txSpy.mock.calls) {
        expect(opts?.repos).toContain(ChatStepMemoRepoToken);
      }
      txSpy.mockClear();

      expect(await memoRepo.findByRunId({ runId: 'run-big-memo' })).toEqual([]);
      expect(await countChatDocs({ appId: sourceId, chatId })).toBe(0);
      expect(await memoRepo.findByRunId({ runId: 'run-sibling-keep' })).toHaveLength(1);

      // 2. 孤儿清理（无 chats 父记录）与整源清理均能彻底清空 chat_step_memos
      await memoRepo.upsertByRunAndKey({
        data: {
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId: 'orphan-chat',
          runId: 'run-orphan-memo',
          epoch: 1,
          memoKey: 'root::orphan::0',
          outputPayload: { ok: true }
        },
        now
      });
      await deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        scope: { teamId }
      });
      expect(txSpy).toHaveBeenCalled();
      for (const [, opts] of txSpy.mock.calls) {
        expect(opts?.repos).toContain(ChatStepMemoRepoToken);
      }
      expect(await memoRepo.findByRunId({ runId: 'run-orphan-memo' })).toEqual([]);

      await deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: siblingSourceId
      });
      expect(await memoRepo.findByRunId({ runId: 'run-sibling-keep' })).toEqual([]);
    } finally {
      txSpy.mockRestore();
    }
  });
});
