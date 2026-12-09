import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  deleteChatResourcesBySource,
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
import { workflowCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';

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

  const saveConsumedQueryCheckpoint = async (params: {
    teamId: string;
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatId: string;
    aiChatItemDataId: string;
    answeredByDataId: string;
    prompt:
      | ReturnType<typeof makeAskPrompt>
      | {
          type: 'workflowBuilderPreview';
          params: { toolCallId: string; arguments: string };
        };
  }) => {
    const saved = await workflowCheckpointService.saveSuspendedCheckpoint({
      teamId: params.teamId,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId: params.chatId,
      aiChatItemDataId: params.aiChatItemDataId,
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: params.prompt.params.toolCallId,
          scopePath: 'root/agent_1',
          continuationMode: 'query',
          priority: 1,
          rootEntryNodeId: 'agent_1',
          sourceNodeId: 'agent_1',
          prompt: params.prompt
        }
      ]
    });
    await workflowCheckpointService.completeCheckpoint({
      checkpoint: saved,
      continuationMode: 'query',
      answeredByDataId: params.answeredByDataId
    });
    return saved;
  };

  it.each(['agentAsk', 'workflowBuilderPreview'] as const)(
    'deletes a reply round and reopens the consumed %s checkpoint without modifying the original AI message',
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
        continuationMode: 'query',
        status: 'pending'
      };
      const previous = await insertChatItemDoc({
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'previous-ai',
        value: [{ interactive }]
      });
      await saveConsumedQueryCheckpoint({
        teamId,
        sourceType,
        sourceId,
        chatId,
        aiChatItemDataId: 'previous-ai',
        answeredByDataId: 'reply-round',
        prompt
      });
      expect(
        await workflowCheckpointService.findActiveByChat({ sourceType, sourceId, chatId })
      ).toBeNull();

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
      expect(remaining.at(-1)?.value).toEqual(previous.value);
      const reopened = await workflowCheckpointService.findActiveByChat({
        sourceType,
        sourceId,
        chatId
      });
      expect(reopened).toMatchObject({
        status: 'active',
        aiChatItemDataId: 'previous-ai'
      });
      expect(reopened?.answeredByDataId).toBeUndefined();
      for (const item of [user, ai])
        expect((await findChatItemDocById(item._id))?.deleteTime).toBeInstanceOf(Date);
    }
  );

  it('executes 3-step soft delete in strict order: deletes C2 hosted on deleted AI before reopening C1 without unique index conflict', async () => {
    const sourceId = '65f000000000000000000013';
    const sourceType = ChatSourceTypeEnum.app;
    const { chatId, teamId, tmbId } = await createChatTree({ sourceType, sourceId });
    const source = { sourceType, appId: sourceId, chatId, teamId, tmbId };

    await insertChatItemDocs([
      { ...source, obj: ChatRoleEnum.AI, dataId: 'ask-1', value: [{ text: { content: 'Ask 1' } }] },
      {
        ...source,
        obj: ChatRoleEnum.Human,
        dataId: 'reply-2',
        value: [{ text: { content: 'A' } }]
      },
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'reply-2',
        value: [{ text: { content: 'Done 2' } }]
      },
      {
        ...source,
        obj: ChatRoleEnum.Human,
        dataId: 'select-3',
        value: [{ text: { content: 'Next' } }]
      },
      {
        ...source,
        obj: ChatRoleEnum.AI,
        dataId: 'select-3',
        value: [{ text: { content: 'Select 3' } }]
      }
    ]);
    const c1 = await saveConsumedQueryCheckpoint({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: 'ask-1',
      answeredByDataId: 'reply-2',
      prompt: makeAskPrompt('ask-int-1')
    });
    await workflowCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: 'select-3',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'select-int-3',
          scopePath: 'root',
          continuationMode: 'submit',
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

    // 同时软删 reply-2 与 select-3：先删 C2，再重开 C1（绝不撞 fg_wf_ckpt_one_active_u 唯一约束）
    await softDeleteChatItems({
      sourceType,
      sourceId,
      chatId,
      contentIds: ['reply-2', 'select-3']
    });
    expect(
      await workflowCheckpointService.findActiveByChat({ sourceType, sourceId, chatId })
    ).toMatchObject({ _id: c1._id, status: 'active', aiChatItemDataId: 'ask-1' });
  });

  it('does not reopen C1 when a newer undeleted AI message still exists after AI_1', async () => {
    const sourceId = '65f000000000000000000014';
    const sourceType = ChatSourceTypeEnum.app;
    const { chatId, teamId, tmbId } = await createChatTree({ sourceType, sourceId });
    const source = { sourceType, appId: sourceId, chatId, teamId, tmbId };

    await insertChatItemDocs([
      { ...source, obj: ChatRoleEnum.AI, dataId: 'ask-1', value: [{ text: { content: 'Ask 1' } }] },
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
    await saveConsumedQueryCheckpoint({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: 'ask-1',
      answeredByDataId: 'reply-2',
      prompt: makeAskPrompt('ask-int-2')
    });

    await softDeleteChatItems({ sourceType, sourceId, chatId, contentIds: ['reply-2'] });
    expect(
      await workflowCheckpointService.findActiveByChat({ sourceType, sourceId, chatId })
    ).toBeNull();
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
    await workflowCheckpointService.saveSuspendedCheckpoint({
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
          continuationMode: 'submit',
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
      await workflowCheckpointService.findActiveByChat({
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

  it('deletes all child tables and only the member file prefixes after checking ownership once', async () => {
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
      expect(listSpy).toHaveBeenCalledTimes(1);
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
});
