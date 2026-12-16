import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { GetQuoteResponseSchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));
const datasetDataRepoOverrides = vi.hoisted((): Partial<DatasetDataRepository> => ({}));

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  authCollectionInChat: vi.fn(),
  assertCitedQuotesInChatItem: vi.fn(),
  findChatItem: vi.fn(),
  findQuoteItemsByIds: vi.fn()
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
  return createDalRepoContainerMock({
    actual: withChatItemMock,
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

vi.mock('@/service/support/permission/auth/chat', () => ({
  authCollectionInChat: mocks.authCollectionInChat,
  assertCitedQuotesInChatItem: mocks.assertCitedQuotesInChatItem
}));

import handler from '@/pages/api/core/chat/record/getQuote';

const appId = '68ad85a7463006c963799a05';
const chatId = 'chat_quote_error_contract';
const chatItemDataId = 'quote_ai_response';
const collectionId = '68ad85a7463006c963799a06';
const deletedCollectionId = '68ad85a7463006c963799a16';
const validDataId = '68ad85a7463006c963799a09';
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
      chat: { _id: chatId },
      showCite: true,
      showFullText: true
    });
    mocks.authCollectionInChat.mockResolvedValue(undefined);
    mocks.assertCitedQuotesInChatItem.mockResolvedValue(undefined);
    mocks.findChatItem.mockResolvedValue({ time: chatTime });
    chatItemRepoOverrides.findTimeByDataId = mocks.findChatItem;
    mocks.findQuoteItemsByIds.mockResolvedValue([]);
    datasetDataRepoOverrides.findQuoteItemsByIds = mocks.findQuoteItemsByIds;
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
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

  it('queries repo and returns empty array for valid 24-hex deleted ids', async () => {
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
    expect(mocks.findQuoteItemsByIds).toHaveBeenCalledWith({
      ids: [deletedDataId],
      collectionIds: [deletedCollectionId]
    });
  });

  it('returns formatted quote items when valid ids match existing rows', async () => {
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
        collectionIdList: [collectionId],
        datasetDataIdList: [validDataId]
      })
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      _id: validDataId,
      q: 'matched quote',
      a: 'matched answer',
      index: 1
    });
    expect(mocks.assertCitedQuotesInChatItem).not.toHaveBeenCalled();
  });

  it('rejects uncited chunks when showFullText is false without querying DatasetData repo', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'app',
      sourceId: appId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: false
    });
    mocks.assertCitedQuotesInChatItem.mockRejectedValue(ChatErrEnum.unAuthChat);

    await expect(
      invokeGetQuote({
        appId,
        chatId,
        chatItemDataId,
        collectionIdList: [collectionId],
        datasetDataIdList: [validDataId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    expect(mocks.assertCitedQuotesInChatItem).toHaveBeenCalledWith({
      sourceType: 'app',
      sourceId: appId,
      chatId,
      chatItemDataId,
      collectionIds: [collectionId],
      datasetDataIds: [validDataId]
    });
    expect(mocks.findQuoteItemsByIds).not.toHaveBeenCalled();
  });

  it('returns cited chunks when showFullText is false and assertCitedQuotesInChatItem succeeds', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'app',
      sourceId: appId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: false
    });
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
        collectionIdList: [collectionId],
        datasetDataIdList: [validDataId]
      })
    );

    expect(mocks.assertCitedQuotesInChatItem).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(1);
    expect(result[0]._id).toBe(validDataId);
  });
});
