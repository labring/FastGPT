import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertCitedQuotesInChatItem,
  authCollectionInChat,
  getCitedQuoteKeysInChatItem
} from '@/service/support/permission/auth/chat';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));
const mocks = vi.hoisted(() => ({
  getChatItemResponseData: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/nodeResponseStorage', () => ({
  getChatItemResponseData: mocks.getChatItemResponseData
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
});

describe('authCollectionInChat', () => {
  const areCollectionsCitedMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    areCollectionsCitedMock.mockResolvedValue(false);
    chatItemRepoOverrides.areCollectionsCitedInLatestAiItems = areCollectionsCitedMock;
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
  });

  it('should authorize when repository confirms all collection ids are cited', async () => {
    areCollectionsCitedMock.mockResolvedValue(true);

    const result = await authCollectionInChat({
      collectionIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'],
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439010',
      chatId: 'chat1'
    });

    expect(result).toBeUndefined();
  });

  it('should reject when repository does not confirm all collection ids', async () => {
    areCollectionsCitedMock.mockResolvedValue(false);

    await expect(
      authCollectionInChat({
        collectionIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'],
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439010',
        chatId: 'chat1'
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetFile);
  });

  it('should reject when repository returns false for a single collection', async () => {
    areCollectionsCitedMock.mockResolvedValue(false);

    await expect(
      authCollectionInChat({
        collectionIds: ['507f1f77bcf86cd799439011'],
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439010',
        chatId: 'chat1'
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetFile);
  });

  it('should pass stringified sourceId and collectionIds to the repository', async () => {
    areCollectionsCitedMock.mockResolvedValue(true);
    const appId = '507f1f77bcf86cd799439010';
    const collectionIds = ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'];

    await authCollectionInChat({
      collectionIds,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1'
    });

    expect(areCollectionsCitedMock).toHaveBeenCalledExactlyOnceWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      collectionIds
    });
  });
});

describe('getCitedQuoteKeysInChatItem & assertCitedQuotesInChatItem', () => {
  const findAiInlineMock = vi.fn();
  const appId = '507f1f77bcf86cd799439010';
  const colId = '507f1f77bcf86cd799439011';
  const citedChunkId = '507f1f77bcf86cd799439021';
  const nestedCitedChunkId = '507f1f77bcf86cd799439022';
  const uncitedRetrievedChunkId = '507f1f77bcf86cd799439023';

  beforeEach(() => {
    vi.clearAllMocks();
    chatItemRepoOverrides.findAiInlineResponseByDataId = findAiInlineMock;
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
  });

  it('collects only quoteList entries recursively across childrenResponses and legacy pluginDetail while ignoring retrievalResults', async () => {
    findAiInlineMock.mockResolvedValue({ obj: ChatRoleEnum.AI });
    mocks.getChatItemResponseData.mockResolvedValue([
      {
        id: 'root',
        nodeId: 'n1',
        moduleName: 'search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [{ id: citedChunkId, collectionId: colId }],
        retrievalResults: [{ id: uncitedRetrievedChunkId, collectionId: colId }],
        childrenResponses: [
          {
            id: 'child',
            nodeId: 'n2',
            moduleName: 'child',
            moduleType: FlowNodeTypeEnum.tool,
            pluginDetail: [
              {
                id: 'grandchild',
                nodeId: 'n3',
                moduleName: 'grandchild',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                quoteList: [{ id: nestedCitedChunkId, collectionId: colId }]
              }
            ]
          }
        ]
      }
    ]);

    const { allowedKeys, allowedDataIds } = await getCitedQuoteKeysInChatItem({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      chatItemDataId: 'ai-1'
    });

    expect(Array.from(allowedDataIds)).toEqual([citedChunkId, nestedCitedChunkId]);
    expect(allowedKeys.has(`${colId}:${uncitedRetrievedChunkId}`)).toBe(false);

    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-1',
        collectionIds: [colId],
        datasetDataIds: [citedChunkId, nestedCitedChunkId]
      })
    ).resolves.toBeUndefined();

    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-1',
        collectionIds: [colId],
        datasetDataIds: [citedChunkId, uncitedRetrievedChunkId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('rejects non-AI messages and passes legacy inline responseData fallback', async () => {
    findAiInlineMock.mockResolvedValueOnce({ obj: ChatRoleEnum.Human });
    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'human-1',
        collectionIds: [colId],
        datasetDataIds: [citedChunkId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    findAiInlineMock.mockResolvedValueOnce({
      obj: ChatRoleEnum.AI,
      responseData: [
        {
          id: 'legacy',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ id: citedChunkId, collectionId: colId }]
        }
      ]
    });
    mocks.getChatItemResponseData.mockImplementationOnce(
      async ({ fallbackResponseData }) => fallbackResponseData ?? []
    );

    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-legacy',
        collectionIds: [colId],
        datasetDataIds: [citedChunkId]
      })
    ).resolves.toBeUndefined();
  });
});
