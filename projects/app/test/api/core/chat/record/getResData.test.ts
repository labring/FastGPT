import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  ChatRoleEnum,
  ChatSourceTypeEnum,
  GetChatTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  findChatItem: vi.fn(),
  getChatItemResponseData: vi.fn()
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

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));

vi.mock('@fastgpt/service/core/chat/nodeResponseStorage', () => ({
  getChatItemResponseData: mocks.getChatItemResponseData
}));

import { handler } from '@/pages/api/core/chat/record/getResData';

const appId = '507f1f77bcf86cd799439011';
const chatId = 'chat-id';
const dataId = 'chat-item-data-id';

const callHandler = () =>
  handler({
    query: {
      appId,
      chatId,
      dataId
    }
  } as ApiRequestProps);

const mockChatItem = (chatItem: Record<string, any> | null) => {
  mocks.findChatItem.mockResolvedValue(chatItem);
};

describe('getResData handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    chatItemRepoOverrides.findAiInlineResponseByDataId = mocks.findChatItem;

    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      showCite: true
    });
    mocks.getChatItemResponseData.mockResolvedValue([{ id: 'persisted-root' }]);
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
  });

  it('uses unified responseData reader with legacy inline responseData as fallback', async () => {
    mockChatItem({
      obj: ChatRoleEnum.AI,
      responseData: [{ id: 'legacy-root' }]
    });

    await expect(callHandler()).resolves.toEqual([{ id: 'persisted-root' }]);
    expect(mocks.authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        authApiKey: true,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      })
    );
    expect(mocks.getChatItemResponseData).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      chatItemDataId: dataId,
      fallbackResponseData: [{ id: 'legacy-root' }]
    });
  });

  it.each([
    ChatSourceTypeEnum.chatAgentHelper,
    ChatSourceTypeEnum.workflowBuilder,
    ChatSourceTypeEnum.skillEdit
  ])('reads auxiliary generation details through the authorized %s target', async (sourceType) => {
    mockChatItem({ obj: ChatRoleEnum.AI });
    const sourceId = '507f1f77bcf86cd799439012';
    mocks.authChatTargetCrud.mockResolvedValue({ sourceType, sourceId, showCite: true });
    const target =
      sourceType === ChatSourceTypeEnum.skillEdit
        ? { skillId: sourceId }
        : { appId: sourceId, sourceType };
    await expect(
      handler({ query: { ...target, chatId, dataId } } as ApiRequestProps)
    ).resolves.toEqual([{ id: 'persisted-root' }]);
    expect(mocks.authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({ sourceType, sourceId, chatId, authToken: true })
    );
    expect(mocks.findChatItem).toHaveBeenCalledWith({
      sourceType,
      sourceId,
      chatId,
      dataId
    });
    expect(mocks.getChatItemResponseData).toHaveBeenCalledWith({
      sourceType,
      sourceId,
      chatId,
      chatItemDataId: dataId,
      fallbackResponseData: undefined
    });
  });

  it('does not read helper details when chat target authorization fails', async () => {
    const error = new Error('Unauthorized');
    mocks.authChatTargetCrud.mockRejectedValueOnce(error);
    await expect(
      handler({
        query: {
          sourceType: ChatSourceTypeEnum.chatAgentHelper,
          appId,
          chatId,
          dataId
        }
      } as ApiRequestProps)
    ).rejects.toBe(error);
    expect(mocks.findChatItem).not.toHaveBeenCalled();
    expect(mocks.getChatItemResponseData).not.toHaveBeenCalled();
  });

  it('passes empty legacy inline responseData as fallback', async () => {
    mockChatItem({
      obj: ChatRoleEnum.AI,
      responseData: []
    });
    mocks.getChatItemResponseData.mockResolvedValue([]);

    await expect(callHandler()).resolves.toEqual([]);
    expect(mocks.getChatItemResponseData).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      chatItemDataId: dataId,
      fallbackResponseData: []
    });
  });

  it('reads persisted response rows when new chat item has no inline responseData', async () => {
    mockChatItem({
      obj: ChatRoleEnum.AI
    });

    await expect(callHandler()).resolves.toEqual([{ id: 'persisted-root' }]);
    expect(mocks.getChatItemResponseData).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      chatItemDataId: dataId,
      fallbackResponseData: undefined
    });
  });

  it('returns empty detail for non-AI chat item', async () => {
    mockChatItem({
      obj: ChatRoleEnum.Human,
      responseData: [{ id: 'legacy-root' }]
    });

    await expect(callHandler()).resolves.toEqual([]);
    expect(mocks.getChatItemResponseData).not.toHaveBeenCalled();
  });

  it('preserves moderationRecords when caller has app write permission (canWrite: true)', async () => {
    mockChatItem({
      obj: ChatRoleEnum.AI
    });
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      showCite: true,
      canWrite: true
    });
    const responseWithModeration = [
      {
        id: 'node-1',
        moduleName: 'AI 对话',
        moduleType: 'chatNode',
        error: '内容包含敏感信息，已拦截',
        moderationRecords: [
          {
            stage: 'output',
            verdict: 'block',
            actionTaken: 'block',
            hits: [{ label: 'contraband', score: 0.87 }],
            keywords: ['博彩'],
            content: '请生成一段 博彩 推广文案'
          }
        ]
      }
    ];
    mocks.getChatItemResponseData.mockResolvedValue(responseWithModeration);

    const res = await callHandler();
    expect(res[0].moderationRecords).toHaveLength(1);
    expect(res[0].moderationRecords?.[0]?.keywords).toEqual(['博彩']);
  });

  it('strips moderationRecords when caller does not have app write permission (canWrite: false)', async () => {
    mockChatItem({
      obj: ChatRoleEnum.AI
    });
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      showCite: true,
      canWrite: false
    });
    mocks.getChatItemResponseData.mockResolvedValue([
      {
        id: 'node-1',
        moduleName: 'AI 对话',
        moduleType: 'chatNode',
        error: '内容包含敏感信息，已拦截',
        moderationRecords: [
          {
            stage: 'output',
            verdict: 'block',
            actionTaken: 'block',
            hits: [{ label: 'contraband', score: 0.87 }],
            keywords: ['博彩'],
            content: '请生成一段 博彩 推广文案'
          }
        ]
      }
    ]);

    const res = await callHandler();
    expect(res[0].error).toBe('内容包含敏感信息，已拦截');
    expect(res[0].moderationRecords).toBeUndefined();
  });

  it('prunes uncited quotes, retrievalResults and arbitrary metadata for public share when showFullText is false', async () => {
    const findByDataId = vi.fn().mockResolvedValue({
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'Answer cites [ext-cited](CITE)' } }]
    });
    chatItemRepoOverrides.findByDataId = findByDataId;

    mockChatItem({ obj: ChatRoleEnum.AI });
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      authType: GetChatTypeEnum.outLink,
      showCite: true,
      showFullText: false,
      canWrite: false
    });
    mocks.getChatItemResponseData.mockResolvedValue([
      {
        id: 'ds-node',
        nodeId: 'ds-node-id',
        moduleName: '知识库搜索',
        moduleType: 'datasetSearchNode',
        runningTime: 0.3,
        quoteList: [
          {
            id: 'ext-cited',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-1',
            sourceName: 'PublicDoc.md',
            q: 'Cited snippet',
            a: '',
            chunkIndex: 0,
            score: [],
            isExternalDataset: true,
            externalDatasetPluginName: 'Dify',
            sourceUrl: 'https://example.com/doc-1',
            remoteDocumentId: 'doc-1',
            canReadExternalSource: true,
            canReadExternalChunk: true,
            externalTargetFingerprint: 'v1:abc',
            metadata: { remoteChunkId: 'rc-1', secretKey: 'secret-value' }
          },
          {
            id: 'ext-uncited',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-2',
            sourceName: 'HiddenDoc.md',
            q: 'Must not leak',
            a: '',
            chunkIndex: 0,
            score: [],
            isExternalDataset: true
          }
        ],
        retrievalResults: [
          {
            id: 'rerank-candidate',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-3',
            sourceName: 'Candidate.md',
            q: 'Candidate must not leak',
            a: '',
            chunkIndex: 0,
            score: [],
            isExternalDataset: true
          }
        ]
      }
    ]);

    const res = await handler({
      query: {
        appId,
        chatId,
        dataId,
        shareId: 'share-1',
        outLinkUid: 'visitor-1'
      }
    } as ApiRequestProps);

    expect(findByDataId).toHaveBeenCalledTimes(1);
    expect(res).toEqual([
      {
        moduleType: 'datasetSearchNode',
        runningTime: 0.3,
        quoteList: [
          {
            id: 'ext-cited',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-1',
            sourceName: 'PublicDoc.md',
            chunkIndex: 0,
            score: [],
            isExternalDataset: true,
            canReadExternalChunk: true,
            externalDatasetPluginName: 'Dify'
          }
        ]
      }
    ]);
  });

  it('omits all quotes and retrievalResults for public share when showCite is false', async () => {
    mockChatItem({ obj: ChatRoleEnum.AI });
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      authType: GetChatTypeEnum.outLink,
      showCite: false,
      showFullText: false,
      canWrite: false
    });
    mocks.getChatItemResponseData.mockResolvedValue([
      {
        id: 'ds-node',
        nodeId: 'ds-node-id',
        moduleName: '知识库搜索',
        moduleType: 'datasetSearchNode',
        runningTime: 0.2,
        quoteList: [
          {
            id: 'ext-cited',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-1',
            sourceName: 'PublicDoc.md',
            q: 'Hidden',
            a: '',
            chunkIndex: 0,
            score: [],
            isExternalDataset: true
          }
        ]
      }
    ]);

    const res = await handler({
      query: {
        appId,
        chatId,
        dataId,
        shareId: 'share-1',
        outLinkUid: 'visitor-1'
      }
    } as ApiRequestProps);

    expect(res).toEqual([
      {
        moduleType: 'datasetSearchNode',
        runningTime: 0.2
      }
    ]);
  });

  it('strips internal externalTargetFingerprint even in authenticated full getResData responses', async () => {
    mockChatItem({ obj: ChatRoleEnum.AI });
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      showCite: true,
      showFullText: true,
      canWrite: true
    });
    mocks.getChatItemResponseData.mockResolvedValue([
      {
        id: 'ds-node-full',
        nodeId: 'ds-node-id',
        moduleName: '知识库搜索',
        moduleType: 'datasetSearchNode',
        runningTime: 0.3,
        quoteList: [
          {
            id: 'ext-1',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-1',
            sourceName: 'PublicDoc.md',
            q: 'External text',
            a: '',
            chunkIndex: 0,
            score: [],
            isExternalDataset: true,
            externalTargetFingerprint: 'v1:internal-secret-fp'
          }
        ],
        retrievalResults: [
          {
            id: 'ext-cand',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-2',
            sourceName: 'Cand.md',
            chunkIndex: 1,
            score: [],
            isExternalDataset: true,
            externalTargetFingerprint: 'v1:internal-secret-fp'
          }
        ]
      }
    ]);

    const res = await callHandler();
    expect(res[0].quoteList?.[0]).toMatchObject({
      id: 'ext-1',
      q: 'External text',
      isExternalDataset: true
    });
    expect(res[0].quoteList?.[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(res[0].retrievalResults?.[0]).not.toHaveProperty('externalTargetFingerprint');
  });
});
