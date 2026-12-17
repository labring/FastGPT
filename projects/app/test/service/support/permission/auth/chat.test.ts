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
  getChatItemResponseRows: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/nodeResponseStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/nodeResponseStorage')>()),
  getChatItemResponseRows: mocks.getChatItemResponseRows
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
  it('should normalize uppercase entity ids before querying repository', async () => {
    areCollectionsCitedMock.mockResolvedValue(true);
    const appId = '507F1F77BCF86CD799439010';
    const collectionIds = ['507F1F77BCF86CD799439011', '507f1f77bcf86cd799439012'];

    await authCollectionInChat({
      collectionIds,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1'
    });

    expect(areCollectionsCitedMock).toHaveBeenCalledExactlyOnceWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId.toLowerCase(),
      chatId: 'chat1',
      collectionIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012']
    });
  });
});

describe('getCitedQuoteKeysInChatItem & assertCitedQuotesInChatItem', () => {
  const findByDataIdMock = vi.fn();
  const findAiInlineResponseByDataIdMock = vi.fn();
  const appId = '507f1f77bcf86cd799439010';
  const colId = '507f1f77bcf86cd799439011';
  const otherColId = '507f1f77bcf86cd799439012';
  const citedChunkId = '507f1f77bcf86cd799439021';
  const nestedCitedChunkId = '507f1f77bcf86cd799439022';
  const uncitedRetrievedChunkId = '507f1f77bcf86cd799439023';
  const uncitedQuoteChunkId = '507f1f77bcf86cd799439024';
  const otherColCitedChunkId = '507f1f77bcf86cd799439025';
  const nonSearchNodeChunkId = '507f1f77bcf86cd799439026';

  beforeEach(() => {
    vi.clearAllMocks();
    chatItemRepoOverrides.findByDataId = findByDataIdMock;
    chatItemRepoOverrides.findAiInlineResponseByDataId = findAiInlineResponseByDataIdMock;
    findAiInlineResponseByDataIdMock.mockResolvedValue(null);
    mocks.getChatItemResponseRows.mockResolvedValue([]);
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
  });

  it('allows only response-text cited chunks from datasetSearchNode quoteList recursively while excluding uncited quoteList items, non-search nodes, and retrievalResults', async () => {
    findByDataIdMock.mockResolvedValue({
      _id: '507f1f77bcf86cd799439099',
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `first [${citedChunkId}](CITE) second [${nestedCitedChunkId}](QUOTE) fake [${nonSearchNodeChunkId}](CITE)`
          }
        }
      ]
    });
    mocks.getChatItemResponseRows.mockResolvedValue([
      {
        data: {
          id: 'root',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            { id: citedChunkId, collectionId: colId },
            { id: uncitedQuoteChunkId, collectionId: colId }
          ],
          retrievalResults: [{ id: uncitedRetrievedChunkId, collectionId: colId }],
          childrenResponses: [
            {
              id: 'child',
              nodeId: 'n2',
              moduleName: 'child',
              moduleType: FlowNodeTypeEnum.tool,
              quoteList: [{ id: nonSearchNodeChunkId, collectionId: colId }],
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
      }
    ]);

    const { allowedKeys, allowedDataIds } = await getCitedQuoteKeysInChatItem({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      chatItemDataId: 'ai-1'
    });

    expect(findByDataIdMock).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      dataId: 'ai-1',
      obj: ChatRoleEnum.AI,
      includeDeleted: true,
      fields: ['obj', 'value']
    });
    expect(mocks.getChatItemResponseRows).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      chatItemDataId: 'ai-1',
      mode: 'quoteAuth'
    });
    expect(findAiInlineResponseByDataIdMock).not.toHaveBeenCalled();
    expect(Array.from(allowedDataIds)).toEqual([citedChunkId, nestedCitedChunkId]);
    expect(allowedKeys.has(`${colId}:${uncitedQuoteChunkId}`)).toBe(false);
    expect(allowedKeys.has(`${colId}:${uncitedRetrievedChunkId}`)).toBe(false);
    expect(allowedKeys.has(`${colId}:${nonSearchNodeChunkId}`)).toBe(false);

    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-1',
        collectionIds: [colId],
        datasetDataIds: [citedChunkId, nestedCitedChunkId]
      })
    ).resolves.toEqual({});

    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-1',
        collectionIds: [colId],
        datasetDataIds: [citedChunkId, uncitedQuoteChunkId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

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

  it('normalizes entity ID case across text citations, stored quotes, and requests while preserving collection binding', async () => {
    findByDataIdMock.mockResolvedValue({
      _id: '507f1f77bcf86cd799439099',
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `answer [${citedChunkId.toUpperCase()}](CITE) [${otherColCitedChunkId}](QUOTE)`
          }
        }
      ]
    });
    mocks.getChatItemResponseRows.mockResolvedValue([
      {
        data: {
          id: 'root',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            { id: citedChunkId.toUpperCase(), collectionId: colId.toUpperCase() },
            { id: otherColCitedChunkId, collectionId: otherColId }
          ]
        }
      }
    ]);

    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId.toUpperCase(),
        chatId: 'chat1',
        chatItemDataId: 'ai-case',
        collectionIds: [colId.toUpperCase()],
        datasetDataIds: [citedChunkId.toUpperCase()]
      })
    ).resolves.toEqual({});

    // Same chunk ID paired with a different cited collection ID must be rejected
    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-case',
        collectionIds: [otherColId],
        datasetDataIds: [citedChunkId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    // Invalid non-entity IDs must be rejected before querying repository
    findByDataIdMock.mockClear();
    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-case',
        collectionIds: [colId],
        datasetDataIds: ['not-an-entity-id']
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(findByDataIdMock).not.toHaveBeenCalled();
  });

  it('lazy-loads malformed mixed historical inline responseData via quoteAuth projection when response table is empty', async () => {
    findByDataIdMock.mockResolvedValue({
      _id: '507f1f77bcf86cd799439099',
      obj: ChatRoleEnum.AI,
      value: [
        null,
        123,
        { text: null },
        { text: { content: 42 } },
        {
          text: {
            content: `legacy [${citedChunkId}](CITE) nested [${nestedCitedChunkId}](QUOTE)`
          }
        }
      ]
    });
    mocks.getChatItemResponseRows.mockResolvedValue([]);
    findAiInlineResponseByDataIdMock.mockResolvedValue({
      _id: '507f1f77bcf86cd799439099',
      dataId: 'ai-legacy-mixed',
      obj: ChatRoleEnum.AI,
      responseData: [
        null,
        undefined,
        'corrupt-node',
        42,
        {
          id: 'broken-node',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: 'not-an-array',
          childrenResponses: 'not-an-array'
        },
        {
          id: 'mixed-legacy',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            null,
            'bad-quote',
            { id: 'invalid-id', collectionId: colId },
            { id: citedChunkId, collectionId: 'invalid-col' },
            { id: citedChunkId.toUpperCase(), collectionId: colId.toUpperCase() },
            { id: uncitedQuoteChunkId, collectionId: colId }
          ],
          retrievalResults: [{ id: uncitedRetrievedChunkId, collectionId: colId }],
          pluginDetail: [
            null,
            {
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              quoteList: [{ id: nestedCitedChunkId, collectionId: colId }]
            }
          ]
        }
      ]
    });

    const { allowedKeys, allowedDataIds } = await getCitedQuoteKeysInChatItem({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      chatItemDataId: 'ai-legacy-mixed'
    });

    expect(findAiInlineResponseByDataIdMock).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      dataId: 'ai-legacy-mixed',
      mode: 'quoteAuth'
    });
    expect(Array.from(allowedDataIds)).toEqual([citedChunkId, nestedCitedChunkId]);
    expect(allowedKeys.has(`${colId}:${citedChunkId}`)).toBe(true);
    expect(allowedKeys.has(`${colId}:${nestedCitedChunkId}`)).toBe(true);
    expect(allowedKeys.has(`${colId}:${uncitedQuoteChunkId}`)).toBe(false);
    expect(allowedKeys.has(`${colId}:${uncitedRetrievedChunkId}`)).toBe(false);
  });

  it('does not fall back to legacy inline responseData when chat_item_responses has rows that compose to empty', async () => {
    findByDataIdMock.mockResolvedValue({
      _id: '507f1f77bcf86cd799439099',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `stale [${citedChunkId}](CITE)` } }]
    });
    // 独立表存在 1 行但缺 data.id（compose 后为空数组），按既有契约不得回退读取旧内联 responseData。
    mocks.getChatItemResponseRows.mockResolvedValue([
      {
        _id: '507f1f77bcf86cd7994390aa',
        chatItemDataId: 'ai-row-without-id',
        data: {
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ id: citedChunkId, collectionId: colId }]
        }
      }
    ]);
    findAiInlineResponseByDataIdMock.mockResolvedValue({
      _id: '507f1f77bcf86cd799439099',
      dataId: 'ai-row-without-id',
      obj: ChatRoleEnum.AI,
      responseData: [
        {
          id: 'legacy-inline',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ id: citedChunkId, collectionId: colId }]
        }
      ]
    });

    const { allowedKeys, allowedDataIds } = await getCitedQuoteKeysInChatItem({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      chatItemDataId: 'ai-row-without-id'
    });

    expect(findAiInlineResponseByDataIdMock).not.toHaveBeenCalled();
    expect(allowedKeys.size).toBe(0);
    expect(allowedDataIds.size).toBe(0);
  });

  it('rejects non-AI messages and AI messages with no citation markers without loading legacy inline fallback', async () => {
    findByDataIdMock.mockResolvedValueOnce({ obj: ChatRoleEnum.Human });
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
    expect(findAiInlineResponseByDataIdMock).not.toHaveBeenCalled();

    findByDataIdMock.mockResolvedValueOnce({
      _id: '507f1f77bcf86cd799439099',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'plain answer without any citation markers' } }]
    });
    mocks.getChatItemResponseRows.mockResolvedValueOnce([]);

    await expect(
      assertCitedQuotesInChatItem({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat1',
        chatItemDataId: 'ai-no-cite',
        collectionIds: [colId],
        datasetDataIds: [citedChunkId]
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(findAiInlineResponseByDataIdMock).not.toHaveBeenCalled();
  });
});
