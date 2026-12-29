import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GetQuoteDataBodySchema } from '@fastgpt/global/openapi/core/dataset/data/api';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const VALID_ID = '68ad85a7463006c963799a05';
const UNCITED_SIBLING_ID = '68ad85a7463006c963799a25';
const VALID_COLLECTION_ID = '68ad85a7463006c963799a06';
const OTHER_COLLECTION_ID = '68ad85a7463006c963799a26';
const VALID_APP_ID = '68ad85a7463006c963799a10';

/**
 * 回归测试：历史上 GetQuoteDataBodySchema 使用 z.union([简单, 复杂])，
 * 由于 z.object 默认会剥离未知字段 + union 按顺序匹配第一个成功分支，
 * 导致当请求体包含 appId/chatId/shareId 等字段时被静默丢弃，走到错误的鉴权分支。
 * 本套 schema 测试锁死："对话模式字段必须转换为内部 source，并保留外链鉴权上下文"。
 */
describe('GetQuoteDataBodySchema', () => {
  describe('API 模式（仅 id）', () => {
    it('should parse with only id', () => {
      const result = GetQuoteDataBodySchema.parse({ id: VALID_ID });
      expect(result.id).toBe(VALID_ID);
      expect(result.sourceType).toBeUndefined();
      expect(result.sourceId).toBeUndefined();
      expect(result.chatId).toBeUndefined();
      expect(result.chatItemDataId).toBeUndefined();
      expect(result.outLinkAuthData).toBeUndefined();
      expect('appId' in result).toBe(false);
      expect('shareId' in result).toBe(false);
    });

    it('should reject invalid ObjectId', () => {
      expect(() => GetQuoteDataBodySchema.parse({ id: 'not-an-object-id' })).toThrow();
    });

    it('should reject when id is missing', () => {
      expect(() => GetQuoteDataBodySchema.parse({})).toThrow();
    });
  });

  describe('对话模式（id + appId + chatId + chatItemDataId）', () => {
    it('should convert all chat fields', () => {
      const body = {
        id: VALID_ID,
        appId: VALID_APP_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456'
      };
      const result = GetQuoteDataBodySchema.parse(body);
      expect(result.id).toBe(VALID_ID);
      expect(result.sourceType).toBe('app');
      expect(result.sourceId).toBe(VALID_APP_ID);
      expect(result.chatId).toBe('chat_123');
      expect(result.chatItemDataId).toBe('item_456');
    });

    // 这是核心回归用例 —— share 模式没有 appId，sourceId 必须留给鉴权层解析。
    it('should preserve outLinkAuthData in share chat mode', () => {
      const body = {
        id: VALID_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456',
        outLinkAuthData: {
          shareId: 'share_abc',
          outLinkUid: 'uid_xyz'
        }
      };
      const result = GetQuoteDataBodySchema.parse(body);
      expect(result.sourceType).toBe('app');
      expect(result.sourceId).toBeUndefined();
      expect(result.outLinkAuthData?.shareId).toBe('share_abc');
      expect(result.outLinkAuthData?.outLinkUid).toBe('uid_xyz');
    });
  });

  describe('对话模式字段一致性校验（refine）', () => {
    it('should reject when only chatId is provided', () => {
      expect(() => GetQuoteDataBodySchema.parse({ id: VALID_ID, chatId: 'chat_123' })).toThrow();
    });

    it('should reject when only appId is provided', () => {
      expect(() => GetQuoteDataBodySchema.parse({ id: VALID_ID, appId: VALID_APP_ID })).toThrow();
    });

    it('should reject when only chatItemDataId is provided', () => {
      expect(() =>
        GetQuoteDataBodySchema.parse({ id: VALID_ID, chatItemDataId: 'item_456' })
      ).toThrow();
    });

    it('should reject missing chatItemDataId when appId + chatId present', () => {
      expect(() =>
        GetQuoteDataBodySchema.parse({
          id: VALID_ID,
          appId: VALID_APP_ID,
          chatId: 'chat_123'
        })
      ).toThrow();
    });
  });
});

/**
 * Handler 分支测试：mock 所有数据层依赖，确认
 * - 对话模式：走 authChatTargetCrud / authCollectionInChat
 * - API 模式：走 authDatasetData
 * 并且字段会完整传给下游鉴权函数（防止上游 schema 剥字段后神不知鬼不觉）。
 */
const authChatTargetCrudMock = vi.fn();
const authCollectionInChatMock = vi.fn();
const authDatasetDataMock = vi.fn();
const findByIdDatasetDataMock = vi.fn();
const findByIdCollectionMock = vi.fn();
const findChatItemByDataIdMock = vi.fn();
const getChatItemResponseRowsMock = vi.fn();
const formatDatasetDataValueMock = vi.fn();

vi.mock('@fastgpt/service/core/chat/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/auth')>()),
  authChatTargetCrud: (props: any) => authChatTargetCrudMock(props)
}));

vi.mock('@fastgpt/service/core/chat/nodeResponseStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/nodeResponseStorage')>()),
  getChatItemResponseRows: (...args: any[]) => getChatItemResponseRowsMock(...args)
}));

vi.mock('@/service/support/permission/auth/chat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/service/support/permission/auth/chat')>()),
  authCollectionInChat: (props: any) => authCollectionInChatMock(props)
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetData: (props: any) => authDatasetDataMock(props)
}));

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));
const datasetCollectionRepoOverrides = vi.hoisted((): Partial<DatasetCollectionRepository> => ({}));
const datasetDataRepoOverrides = vi.hoisted((): Partial<DatasetDataRepository> => ({}));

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
    overrides: datasetCollectionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withCollectionMock,
    tokenName: 'DatasetDataRepository',
    overrides: datasetDataRepoOverrides
  });
});

vi.mock('@fastgpt/service/core/dataset/data/controller', () => ({
  formatDatasetDataValue: (...args: any[]) => formatDatasetDataValueMock(...args)
}));

import handler from '@/pages/api/core/dataset/data/getQuoteData';
import { Call } from '@test/utils/request';

const makeCollection = (overrides: Record<string, any> = {}) => ({
  _id: '68ad85a7463006c963799a06',
  teamId: '68ad85a7463006c963799a07',
  tmbId: '68ad85a7463006c963799a08',
  datasetId: '68ad85a7463006c963799a09',
  parentId: null,
  name: 'col',
  type: 'file',
  createTime: new Date(),
  updateTime: new Date(),
  ...overrides
});

describe('getQuoteData handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chatItemRepoOverrides.findByDataId = findChatItemByDataIdMock;
    datasetCollectionRepoOverrides.findById = ({ id }) => findByIdCollectionMock(id);
    datasetDataRepoOverrides.findQuoteDetailById = ({ id }) => findByIdDatasetDataMock(id);
    formatDatasetDataValueMock.mockImplementation(({ q, a }: any) => ({ q, a }));
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
    resetDalRepoOverrides(datasetCollectionRepoOverrides);
    resetDalRepoOverrides(datasetDataRepoOverrides);
  });

  it('chat mode: forwards outLinkAuthData to authChatTargetCrud', async () => {
    findByIdDatasetDataMock.mockResolvedValue({
      _id: VALID_ID,
      collectionId: 'col_1',
      q: 'Q',
      a: 'A',
      imageId: undefined
    });
    findByIdCollectionMock.mockResolvedValue(makeCollection());
    authChatTargetCrudMock.mockResolvedValue({
      sourceId: VALID_APP_ID,
      showCite: true,
      showFullText: true
    });
    authCollectionInChatMock.mockResolvedValue(undefined);

    const res = await Call(handler, {
      body: {
        id: VALID_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456',
        outLinkAuthData: {
          shareId: 'share_abc',
          outLinkUid: 'uid_xyz'
        }
      }
    });

    expect(res.code).toBe(200);
    // 核心断言：对话模式字段被完整透传给鉴权层
    expect(authChatTargetCrudMock).toHaveBeenCalledTimes(1);
    const firstCall = authChatTargetCrudMock.mock.calls[0][0];
    expect(firstCall.sourceType).toBe('app');
    expect(firstCall.sourceId).toBeUndefined();
    expect(firstCall.chatId).toBe('chat_123');
    expect(firstCall.outLinkAuthData).toEqual({
      shareId: 'share_abc',
      outLinkUid: 'uid_xyz'
    });
    expect(firstCall.shareId).toBeUndefined();
    expect(firstCall.outLinkUid).toBeUndefined();

    expect(authCollectionInChatMock).toHaveBeenCalledWith({
      sourceType: 'app',
      sourceId: VALID_APP_ID,
      chatId: 'chat_123',
      collectionIds: ['col_1']
    });
    expect(authDatasetDataMock).not.toHaveBeenCalled();

    // 引用格式化必须把签发范围绑定到已鉴权 collection 的 datasetId
    expect(formatDatasetDataValueMock).toHaveBeenCalledWith(expect.any(Object), {
      datasetIds: [makeCollection().datasetId]
    });
  });

  it('chat mode: rejects when showCite is false before querying dataset data', async () => {
    authChatTargetCrudMock.mockResolvedValue({
      sourceId: VALID_APP_ID,
      showCite: false,
      showFullText: false
    });

    const res = await Call(handler, {
      body: {
        id: VALID_ID,
        appId: VALID_APP_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
    expect(findByIdDatasetDataMock).not.toHaveBeenCalled();
  });

  it('chat mode: rejects uncited chunk from the same search node before querying dataset data when showFullText is false', async () => {
    authChatTargetCrudMock.mockResolvedValue({
      sourceId: VALID_APP_ID,
      showCite: true,
      showFullText: false
    });
    findChatItemByDataIdMock.mockResolvedValue({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `answer cites [${VALID_ID}](CITE)` } }]
    });
    getChatItemResponseRowsMock.mockResolvedValue([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            { id: VALID_ID, collectionId: VALID_COLLECTION_ID },
            { id: UNCITED_SIBLING_ID, collectionId: VALID_COLLECTION_ID }
          ]
        }
      }
    ]);

    const res = await Call(handler, {
      body: {
        id: UNCITED_SIBLING_ID,
        appId: VALID_APP_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
    expect(findByIdDatasetDataMock).not.toHaveBeenCalled();
  });

  it('chat mode: allows cited chunk with uppercase request id when showFullText is false', async () => {
    authChatTargetCrudMock.mockResolvedValue({
      sourceId: VALID_APP_ID,
      showCite: true,
      showFullText: false
    });
    findChatItemByDataIdMock.mockResolvedValue({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `answer cites [${VALID_ID}](CITE)` } }]
    });
    getChatItemResponseRowsMock.mockResolvedValue([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            { id: VALID_ID, collectionId: VALID_COLLECTION_ID },
            { id: UNCITED_SIBLING_ID, collectionId: VALID_COLLECTION_ID }
          ]
        }
      }
    ]);
    findByIdDatasetDataMock.mockResolvedValue({
      _id: VALID_ID,
      collectionId: VALID_COLLECTION_ID,
      q: 'Cited Q',
      a: 'Cited A',
      imageId: undefined
    });
    findByIdCollectionMock.mockResolvedValue(makeCollection());
    authCollectionInChatMock.mockResolvedValue(undefined);

    const res = await Call(handler, {
      body: {
        id: VALID_ID.toUpperCase(),
        appId: VALID_APP_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456'
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.q).toBe('Cited Q');
    expect(findByIdDatasetDataMock).toHaveBeenCalledWith(VALID_ID);
  });

  it('chat mode: rejects cited chunk id when persisted datasetData belongs to a different collection', async () => {
    authChatTargetCrudMock.mockResolvedValue({
      sourceId: VALID_APP_ID,
      showCite: true,
      showFullText: false
    });
    findChatItemByDataIdMock.mockResolvedValue({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `answer cites [${VALID_ID}](CITE)` } }]
    });
    getChatItemResponseRowsMock.mockResolvedValue([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ id: VALID_ID, collectionId: VALID_COLLECTION_ID }]
        }
      }
    ]);
    findByIdDatasetDataMock.mockResolvedValue({
      _id: VALID_ID,
      collectionId: OTHER_COLLECTION_ID,
      q: 'Wrong Collection Q',
      a: 'Wrong Collection A',
      imageId: undefined
    });

    const res = await Call(handler, {
      body: {
        id: VALID_ID,
        appId: VALID_APP_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
    expect(findByIdCollectionMock).not.toHaveBeenCalled();
    expect(authCollectionInChatMock).not.toHaveBeenCalled();
  });

  it('share mode with showFullText false: rejects retrievalResults-only chunk and non-AI item before querying dataset data', async () => {
    authChatTargetCrudMock.mockResolvedValue({
      sourceType: 'share',
      sourceId: VALID_APP_ID,
      showCite: true,
      showFullText: false
    });
    findChatItemByDataIdMock.mockResolvedValueOnce({
      _id: '68ad85a7463006c963799a99',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `fake [${UNCITED_SIBLING_ID}](CITE)` } }]
    });
    getChatItemResponseRowsMock.mockResolvedValueOnce([
      {
        data: {
          id: 'search-1',
          nodeId: 'n1',
          moduleName: 'search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [{ id: VALID_ID, collectionId: VALID_COLLECTION_ID }],
          retrievalResults: [{ id: UNCITED_SIBLING_ID, collectionId: VALID_COLLECTION_ID }]
        }
      }
    ]);

    const retrievalRes = await Call(handler, {
      body: {
        id: UNCITED_SIBLING_ID,
        chatId: 'chat_share_1',
        chatItemDataId: 'ai_1',
        outLinkAuthData: { shareId: 'share_abc', outLinkUid: 'uid_xyz' }
      }
    });
    expect(retrievalRes.code).toBe(500);
    expect(retrievalRes.error).toBeDefined();
    expect(findByIdDatasetDataMock).not.toHaveBeenCalled();

    // 若 chatItemDataId 仅对应 Human 消息，findByDataId({ obj: AI }) 返回 null，也必须提前拒绝且不查分片。
    findChatItemByDataIdMock.mockResolvedValueOnce(null);
    const humanRes = await Call(handler, {
      body: {
        id: VALID_ID,
        chatId: 'chat_share_1',
        chatItemDataId: 'human_only_1',
        outLinkAuthData: { shareId: 'share_abc', outLinkUid: 'uid_xyz' }
      }
    });
    expect(humanRes.code).toBe(500);
    expect(humanRes.error).toBeDefined();
    expect(findByIdDatasetDataMock).not.toHaveBeenCalled();
  });

  it('chat mode: rejects with DatasetErrEnum.unExistData when dataset data not found', async () => {
    findByIdDatasetDataMock.mockResolvedValue(null);
    authChatTargetCrudMock.mockResolvedValue({
      sourceId: VALID_APP_ID,
      showCite: true,
      showFullText: true
    });

    const res = await Call(handler, {
      body: {
        id: VALID_ID,
        appId: VALID_APP_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeInstanceOf(UserError);
    expect(res.error.message).toBe(DatasetErrEnum.unExistData);
  });

  it('chat mode: rejects with DatasetErrEnum.unExistCollection when collection not found', async () => {
    findByIdDatasetDataMock.mockResolvedValue({
      _id: VALID_ID,
      collectionId: 'col_1',
      q: 'Q',
      a: 'A'
    });
    findByIdCollectionMock.mockResolvedValue(null);
    authChatTargetCrudMock.mockResolvedValue({
      sourceId: VALID_APP_ID,
      showCite: true,
      showFullText: true
    });
    authCollectionInChatMock.mockResolvedValue(undefined);

    const res = await Call(handler, {
      body: {
        id: VALID_ID,
        appId: VALID_APP_ID,
        chatId: 'chat_123',
        chatItemDataId: 'item_456'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeInstanceOf(UserError);
    expect(res.error.message).toBe(DatasetErrEnum.unExistCollection);
  });

  it('api mode: propagates DatasetErrEnum.unExistData when dataset data not found', async () => {
    authDatasetDataMock.mockRejectedValueOnce(DatasetErrEnum.unExistData);

    const res = await Call(handler, {
      body: { id: VALID_ID }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(DatasetErrEnum.unExistData);
  });

  it('api mode: goes to authDatasetData when only id is provided', async () => {
    authDatasetDataMock.mockResolvedValue({
      datasetData: { q: 'Q', a: 'A', imageId: undefined },
      collection: makeCollection()
    });

    const res = await Call(handler, {
      body: { id: VALID_ID }
    });

    expect(res.code).toBe(200);
    expect(authDatasetDataMock).toHaveBeenCalledWith(expect.objectContaining({ dataId: VALID_ID }));
    expect(authChatTargetCrudMock).not.toHaveBeenCalled();
    expect(authCollectionInChatMock).not.toHaveBeenCalled();

    // API 模式同样要绑定已鉴权 datasetId，防止外库 key 借接口签发短链
    expect(formatDatasetDataValueMock).toHaveBeenCalledWith(expect.any(Object), {
      datasetIds: [makeCollection().datasetId]
    });
  });

  it('returns schema-validated response payload', async () => {
    authDatasetDataMock.mockResolvedValue({
      datasetData: { q: 'Hello', a: 'World', imageId: undefined },
      collection: makeCollection({ name: 'my-col' })
    });

    const res = await Call(handler, { body: { id: VALID_ID } });

    expect(res.code).toBe(200);
    expect(res.data?.q).toBe('Hello');
    expect(res.data?.a).toBe('World');
    expect(res.data?.collection?.name).toBe('my-col');
  });

  it('strips internal collection fields for both member and outLink, and gates source fields by canDownloadSource', async () => {
    const fullCollection = makeCollection({
      name: 'FastGPT Docs',
      type: 'link',
      fileId: 'dataset/file-1.pdf',
      rawLink: 'https://internal.example.com/doc',
      externalFileId: 'ext-file-1',
      externalFileUrl: 'https://internal.example.com/ext',
      apiFileId: 'api-file-1',
      apiFileParentId: 'api-parent-1',
      qaPrompt: 'internal-secret-prompt',
      metadata: { internalToken: 'secret' },
      tags: ['tag-1'],
      forbid: false,
      inheritPermission: true,
      chunkSize: 512
    });
    const internalKeys = [
      'tmbId',
      'teamId',
      'metadata',
      'qaPrompt',
      'chunkSize',
      'apiFileParentId',
      'tags',
      'forbid',
      'inheritPermission',
      'createTime',
      'updateTime'
    ];
    const sourceKeys = ['fileId', 'rawLink', 'externalFileId', 'externalFileUrl', 'apiFileId'];

    // 1. Symmetric chat modes: (outLink/member) x (canDownloadSource false/true)
    const chatCases = [
      {
        body: {
          id: VALID_ID,
          chatId: 'chat_123',
          chatItemDataId: 'item_456',
          outLinkAuthData: { shareId: 'share_abc', outLinkUid: 'uid_xyz' }
        },
        canDownloadSource: false
      },
      {
        body: {
          id: VALID_ID,
          chatId: 'chat_123',
          chatItemDataId: 'item_456',
          outLinkAuthData: { shareId: 'share_abc', outLinkUid: 'uid_xyz' }
        },
        canDownloadSource: true
      },
      {
        body: {
          id: VALID_ID,
          appId: VALID_APP_ID,
          chatId: 'chat_123',
          chatItemDataId: 'item_456'
        },
        canDownloadSource: false
      },
      {
        body: {
          id: VALID_ID,
          appId: VALID_APP_ID,
          chatId: 'chat_123',
          chatItemDataId: 'item_456'
        },
        canDownloadSource: true
      }
    ];
    for (const { body, canDownloadSource } of chatCases) {
      findByIdDatasetDataMock.mockResolvedValueOnce({
        _id: VALID_ID,
        collectionId: VALID_COLLECTION_ID,
        q: 'Q',
        a: 'A'
      });
      findByIdCollectionMock.mockResolvedValueOnce(fullCollection);
      authChatTargetCrudMock.mockResolvedValueOnce({
        sourceId: VALID_APP_ID,
        showCite: true,
        showFullText: true,
        canDownloadSource
      });
      authCollectionInChatMock.mockResolvedValueOnce(undefined);

      const res = await Call(handler, { body });
      expect(res.code).toBe(200);
      expect(res.data?.collection).toEqual({
        _id: fullCollection._id,
        datasetId: fullCollection.datasetId,
        name: 'FastGPT Docs',
        type: 'link',
        ...(canDownloadSource
          ? {
              fileId: 'dataset/file-1.pdf',
              rawLink: 'https://internal.example.com/doc',
              externalFileId: 'ext-file-1',
              externalFileUrl: 'https://internal.example.com/ext',
              apiFileId: 'api-file-1'
            }
          : {})
      });
      for (const key of canDownloadSource ? internalKeys : [...internalKeys, ...sourceKeys]) {
        expect(res.data?.collection).not.toHaveProperty(key);
      }
    }

    // 2. Direct dataset API mode -> keeps source fields, strips internal fields
    authDatasetDataMock.mockResolvedValueOnce({
      datasetData: { q: 'Q', a: 'A' },
      collection: fullCollection
    });
    const directRes = await Call(handler, { body: { id: VALID_ID } });
    expect(directRes.code).toBe(200);
    expect(directRes.data?.collection?.rawLink).toBe('https://internal.example.com/doc');
    for (const key of internalKeys) {
      expect(directRes.data?.collection).not.toHaveProperty(key);
    }
  });
});

describe('GET /api/core/dataset/data/detail HTTP error contract', () => {
  const MISSING_DATA_ID = '690000000000000000000000';
  const mockFindDatasetDataById = vi.fn();

  const authenticatedActor = {
    userId: '68ad85a7463006c963799a01',
    teamId: '68ad85a7463006c963799a02',
    tmbId: '68ad85a7463006c963799a03',
    appId: '',
    authType: AuthUserTypeEnum.token,
    sourceName: undefined,
    apikey: '',
    isRoot: false,
    sessionId: 'session-1'
  };

  // 隔离当前文件的顶层 mock，按用例加载真实 HTTP 入口、响应映射与分块鉴权链路。
  const loadRealDetailHandler = async ({
    authenticatedCert
  }: {
    authenticatedCert?: typeof authenticatedActor;
  } = {}) => {
    vi.resetModules();
    vi.doUnmock('@fastgpt/service/common/http/entry');
    vi.doUnmock('@fastgpt/service/common/response');
    vi.doUnmock('@fastgpt/service/common/logger');
    vi.doUnmock('@fastgpt/service/support/permission/dataset/auth');

    if (authenticatedCert) {
      vi.doMock('@fastgpt/service/support/permission/auth/common', async (importOriginal) => ({
        ...(await importOriginal<
          typeof import('@fastgpt/service/support/permission/auth/common')
        >()),
        parseHeaderCert: vi.fn().mockResolvedValue(authenticatedCert)
      }));
    } else {
      vi.doUnmock('@fastgpt/service/support/permission/auth/common');
    }

    const { default: detailHandler } = await import('@/pages/api/core/dataset/data/detail');
    return detailHandler;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindDatasetDataById.mockResolvedValue(null);
    datasetDataRepoOverrides.findById = mockFindDatasetDataById;
  });

  afterEach(() => {
    resetDalRepoOverrides(datasetDataRepoOverrides);
    vi.resetModules();
  });

  it('returns HTTP 404 with DatasetErrEnum.unExistData when dataset data does not exist', async () => {
    const detailHandler = await loadRealDetailHandler({ authenticatedCert: authenticatedActor });
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: `/api/core/dataset/data/detail?id=${MISSING_DATA_ID}`,
      query: { id: MISSING_DATA_ID }
    });

    await detailHandler(req, res);

    expect(mockFindDatasetDataById).toHaveBeenCalledWith({ id: MISSING_DATA_ID });
    expect(res.statusCode).toBe(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 501034,
        statusText: DatasetErrEnum.unExistData,
        message: 'Data Not Found or Deleted',
        data: null
      })
    );
  });

  it('returns HTTP 401 with SessionErrEnum.accessMissing before querying dataset data when request is unauthenticated', async () => {
    const detailHandler = await loadRealDetailHandler();
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: `/api/core/dataset/data/detail?id=${MISSING_DATA_ID}`,
      query: { id: MISSING_DATA_ID }
    });

    await detailHandler(req, res);

    expect(res.statusCode).toBe(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 401,
        statusText: SessionErrEnum.accessMissing,
        data: null
      })
    );
    expect(mockFindDatasetDataById).not.toHaveBeenCalled();
  });
});
