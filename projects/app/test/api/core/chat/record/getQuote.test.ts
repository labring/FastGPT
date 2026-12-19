import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { GetQuoteResponseSchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));
const collectionRepoOverrides = vi.hoisted((): Partial<DatasetCollectionRepository> => ({}));
const datasetDataRepoOverrides = vi.hoisted((): Partial<DatasetDataRepository> => ({}));

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  authCollectionInChat: vi.fn(),
  findChatItem: vi.fn(),
  findChatItemByDataId: vi.fn(),
  findQuoteItemsByIds: vi.fn(),
  getChatItemResponseRows: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withChatItemMock = createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
  const withCollectionMock = createDalRepoContainerMock({
    actual: withChatItemMock,
    tokenName: 'DatasetCollectionRepository',
    overrides: collectionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withCollectionMock,
    tokenName: 'DatasetDataRepository',
    overrides: datasetDataRepoOverrides
  });
});

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));

vi.mock('@fastgpt/service/core/chat/nodeResponseStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/nodeResponseStorage')>()),
  getChatItemResponseRows: mocks.getChatItemResponseRows
}));

vi.mock('@/service/support/permission/auth/chat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/service/support/permission/auth/chat')>()),
  authCollectionInChat: mocks.authCollectionInChat
}));

import handler from '@/pages/api/core/chat/record/getQuote';

const appId = '68ad85a7463006c963799a05';
const chatId = 'chat_quote_error_contract';
const chatItemDataId = 'quote_ai_response';
const collectionId = '68ad85a7463006c963799a06';
const otherCollectionId = '68ad85a7463006c963799a26';
const deletedCollectionId = '68ad85a7463006c963799a16';
const validDataId = '68ad85a7463006c963799a09';
const uncitedSiblingDataId = '68ad85a7463006c963799a29';
const deletedDataId = '68ad85a7463006c963799a19';
const teamId = '68ad85a7463006c963799a07';
const datasetId = '68ad85a7463006c963799a08';
const chatTime = new Date('2026-06-06T10:14:40.000Z');

const invokeGetQuote = (body: Record<string, unknown>) => {
  const { req, res } = createNextHttpContext({
    method: 'POST',
    url: '/api/core/chat/record/getQuote',
    body
  });
  return handler(req, res);
};

describe('getQuote handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'app',
      sourceId: appId,
      teamId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: true
    });
    mocks.authCollectionInChat.mockResolvedValue(undefined);
    mocks.findChatItem.mockResolvedValue({ time: chatTime });
    chatItemRepoOverrides.findTimeByDataId = mocks.findChatItem;
    chatItemRepoOverrides.findByDataId = mocks.findChatItemByDataId;
    collectionRepoOverrides.findExistingIds = vi.fn(async ({ ids }: { ids: readonly string[] }) =>
      ids.filter((id) => id !== deletedCollectionId)
    );
    mocks.findQuoteItemsByIds.mockResolvedValue([]);
    datasetDataRepoOverrides.findQuoteItemsByIds = mocks.findQuoteItemsByIds;
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
    resetDalRepoOverrides(collectionRepoOverrides);
    resetDalRepoOverrides(datasetDataRepoOverrides);
  });

  it('rejects when datasetDataIdList contains any invalid id (including mixed lists) without querying repo', async () => {
    await expect(
      invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId],
        datasetDataIdList: [validDataId, 'not-an-object-id']
      })
    ).rejects.toThrow('Invalid datasetDataId or collectionId');

    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();
  });

  it('rejects when collectionIdList contains any invalid id without querying repo', async () => {
    await expect(
      invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId, 'invalid-collection-id'],
        datasetDataIdList: [validDataId]
      })
    ).rejects.toThrow('Invalid datasetDataId or collectionId');

    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();
  });

  it('returns an empty array without reading chunks when all cited collections were deleted', async () => {
    const result = GetQuoteResponseSchema.parse(
      await invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [deletedCollectionId],
        datasetDataIdList: [deletedDataId]
      })
    );

    expect(result).toEqual([]);
    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();
  });

  it('authorizes all cited collections but reads only live ones before physical cleanup', async () => {
    mocks.findQuoteItemsByIds.mockResolvedValue([
      {
        _id: validDataId,
        teamId,
        datasetId,
        q: 'matched quote',
        a: 'matched answer',
        updateTime: new Date('2026-06-06T10:00:00.000Z'),
        chunkIndex: 1
      }
    ]);

    const result = GetQuoteResponseSchema.parse(
      await invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId, deletedCollectionId],
        datasetDataIdList: [validDataId, deletedDataId]
      })
    );

    expect(mocks.authCollectionInChat).toHaveBeenCalledWith(
      expect.objectContaining({ collectionIds: [collectionId, deletedCollectionId] })
    );
    expect(collectionRepoOverrides.findExistingIds).toHaveBeenCalledWith(
      expect.objectContaining({ teamId, ids: [collectionId, deletedCollectionId] })
    );
    expect(mocks.findQuoteItemsByIds).toHaveBeenCalledWith({
      ids: [validDataId, deletedDataId],
      collectionIds: [collectionId]
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      _id: validDataId,
      q: 'matched quote',
      a: 'matched answer',
      index: 1
    });
    expect(mocks.findChatItemByDataId).not.toHaveBeenCalled();
  });

  it('rejects uncited chunk from the same search node before querying DatasetData repo when showFullText is false', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'app',
      sourceId: appId,
      teamId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: false
    });
    mocks.findChatItemByDataId.mockResolvedValue({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `only cites [${validDataId}](CITE)` } }]
    });
    mocks.getChatItemResponseRows.mockResolvedValue([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            { id: validDataId, collectionId },
            { id: uncitedSiblingDataId, collectionId }
          ]
        }
      }
    ]);

    await expect(
      invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId],
        datasetDataIdList: [uncitedSiblingDataId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();

    // Same cited chunk ID paired with a different collection ID must also be rejected before querying DB
    await expect(
      invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [otherCollectionId],
        datasetDataIdList: [validDataId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();
  });

  it('normalizes uppercase request IDs and returns cited chunks when showFullText is false', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'app',
      sourceId: appId,
      teamId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: false
    });
    mocks.findChatItemByDataId.mockResolvedValue({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      time: chatTime,
      value: [{ text: { content: `cites [${validDataId}](CITE)` } }]
    });
    mocks.getChatItemResponseRows.mockResolvedValue([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            { id: validDataId, collectionId },
            { id: uncitedSiblingDataId, collectionId }
          ]
        }
      }
    ]);
    mocks.findQuoteItemsByIds.mockResolvedValue([
      {
        _id: validDataId,
        teamId,
        datasetId,
        q: 'cited quote',
        a: 'cited answer',
        updateTime: new Date('2026-06-06T10:00:00.000Z'),
        chunkIndex: 0
      }
    ]);

    const result = GetQuoteResponseSchema.parse(
      await invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId.toUpperCase()],
        datasetDataIdList: [validDataId.toUpperCase()]
      })
    );

    expect(mocks.findChatItem).not.toHaveBeenCalled();
    expect(mocks.findChatItemByDataId).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: ['obj', 'time', 'value']
      })
    );
    expect(mocks.getChatItemResponseRows).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'quoteAuth'
      })
    );
    expect(mocks.authCollectionInChat).toHaveBeenCalledWith({
      sourceType: 'app',
      sourceId: appId,
      chatId,
      collectionIds: [collectionId]
    });
    expect(mocks.findQuoteItemsByIds).toHaveBeenCalledWith({
      ids: [validDataId],
      collectionIds: [collectionId]
    });
    expect(result).toHaveLength(1);
    expect(result[0]._id).toBe(validDataId);
  });

  it('rejects when showCite is false before querying chat item or dataset data', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'share',
      sourceId: appId,
      teamId,
      chat: { _id: chatId },
      showCite: false,
      showFullText: false
    });

    await expect(
      invokeGetQuote({
        outLinkAuthData: { shareId: 'share_1', outLinkUid: 'uid_1' },
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId],
        datasetDataIdList: [validDataId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    expect(mocks.findChatItemByDataId).not.toHaveBeenCalled();
    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();
  });

  it('share mode with showFullText false: rejects mixed valid+uncited batch and retrievalResults-only chunks before DB query', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'share',
      sourceId: appId,
      teamId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: false
    });
    mocks.findChatItemByDataId.mockResolvedValue({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: { content: `cites [${validDataId}](CITE) and fake [${uncitedSiblingDataId}](CITE)` }
        }
      ]
    });
    mocks.getChatItemResponseRows.mockResolvedValue([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ id: validDataId, collectionId }],
          retrievalResults: [{ id: uncitedSiblingDataId, collectionId }]
        }
      }
    ]);

    // 即使混入一个合法引用，或被诱导在正文中引用了 retrievalResults 分片，整批查询仍须在查库前阻断。
    await expect(
      invokeGetQuote({
        outLinkAuthData: { shareId: 'share_1', outLinkUid: 'uid_1' },
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId],
        datasetDataIdList: [validDataId, uncitedSiblingDataId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    await expect(
      invokeGetQuote({
        outLinkAuthData: { shareId: 'share_1', outLinkUid: 'uid_1' },
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId],
        datasetDataIdList: [uncitedSiblingDataId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();
  });

  it('strips custom metadata on plain chunks and extra keys on media chunks for share users', async () => {
    const mediaDataId = '68ad85a7463006c963799a14';
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'share',
      sourceId: appId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: false
    });
    mocks.findChatItemByDataId.mockResolvedValue({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      time: chatTime,
      value: [
        {
          text: {
            content: `text [${validDataId}](CITE)\n\`\`\`media-cite\n${mediaDataId}\n\`\`\``
          }
        }
      ]
    });
    mocks.getChatItemResponseRows.mockResolvedValue([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            { id: validDataId, collectionId },
            { id: mediaDataId, collectionId }
          ]
        }
      }
    ]);
    mocks.findQuoteItemsByIds.mockResolvedValue([
      {
        _id: validDataId,
        teamId,
        datasetId,
        q: 'plain text quote',
        a: '',
        metadata: { internalTag: 'secret-plain', ownerNote: 'hidden' },
        updateTime: new Date('2026-06-06T10:00:00.000Z'),
        chunkIndex: 0
      },
      {
        _id: mediaDataId,
        teamId,
        datasetId,
        q: '[00:10 - 00:30] 章节标题\n转写内容',
        a: '',
        metadata: {
          startSeconds: 10,
          endSeconds: 30,
          startTime: '00:10',
          endTime: '00:30',
          title: '章节标题',
          internalTag: 'secret-media'
        },
        updateTime: new Date('2026-06-06T10:00:00.000Z'),
        chunkIndex: 1
      }
    ]);

    const result = GetQuoteResponseSchema.parse(
      await invokeGetQuote({
        outLinkAuthData: { shareId: 'share_1', outLinkUid: 'uid_1' },
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId],
        datasetDataIdList: [validDataId, mediaDataId]
      })
    );

    expect(result).toHaveLength(2);
    expect(result[0]._id).toBe(validDataId);
    expect(result[0].metadata).toBeUndefined();
    expect(result[1]._id).toBe(mediaDataId);
    expect(result[1].metadata).toEqual({
      startSeconds: 10,
      endSeconds: 30,
      startTime: '00:10',
      endTime: '00:30',
      title: '章节标题'
    });
    expect(result[1].metadata).not.toHaveProperty('internalTag');
  });
});
