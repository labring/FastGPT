import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { ChatItemResponseRepository } from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { buildExternalDatasetTargetFingerprint } from '@fastgpt/service/core/dataset/externalDataset/config';
import { createNextHttpContext } from '@test/utils/httpFixture';

const repoOverrides = vi.hoisted(() => ({
  chatItem: {} as Partial<ChatItemRepository>,
  chatItemResponse: {} as Partial<ChatItemResponseRepository>,
  dataset: {} as Partial<DatasetRepository>
}));

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  findChatItemByDataId: vi.fn(),
  listChatItemResponseByDataIds: vi.fn(),
  findActiveSearchTargetById: vi.fn(),
  getExternalDatasetPluginDetail: vi.fn(),
  getExternalDatasetChunk: vi.fn(),
  decryptSecret: vi.fn((cipher: string) => cipher.replace(/^enc:/, ''))
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: <TRepo extends object>(
      token: import('@fastgpt/dal/db/container').RepoToken<TRepo>
    ): TRepo => {
      const realRepo = actual.injectRepo(token);
      const overrideBag =
        token.name === 'ChatItemRepository'
          ? repoOverrides.chatItem
          : token.name === 'ChatItemResponseRepository'
            ? repoOverrides.chatItemResponse
            : token.name === 'DatasetRepository'
              ? repoOverrides.dataset
              : undefined;
      if (!overrideBag) return realRepo;
      return new Proxy(realRepo, {
        get(target, prop, receiver) {
          for (const [key, value] of Object.entries(overrideBag)) {
            if (key === prop && value !== undefined) {
              return value;
            }
          }
          return Reflect.get(target, prop, receiver);
        }
      });
    }
  };
});

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  getExternalDatasetPluginDetail: mocks.getExternalDatasetPluginDetail,
  getExternalDatasetChunk: mocks.getExternalDatasetChunk
}));

vi.mock('@fastgpt/service/common/secret/aes256gcm', () => ({
  decryptSecret: mocks.decryptSecret
}));

import type { GetExternalQuoteChunksResponseType } from '@fastgpt/global/openapi/core/chat/record/api';
import handler from '@/pages/api/core/chat/record/getExternalQuoteChunks';

const callHandler = (
  ...args: Parameters<typeof handler>
): Promise<GetExternalQuoteChunksResponseType> =>
  handler(...args) as Promise<GetExternalQuoteChunksResponseType>;

const teamId = '68ad85a7463006c963799a00';
const tmbId = '68ad85a7463006c963799a02';
const appId = '68ad85a7463006c963799a01';
const datasetIdA = '68ad85a7463006c963799a05';
const datasetIdB = '68ad85a7463006c963799a06';
const quoteIdCited = 'ext-12345678-abcdef0123456789';
const quoteIdUncited = 'ext-12345678-0000000000000002';
const quoteIdUnsupported = 'ext-87654321-0000000000000003';
const quoteIdRebound = 'ext-12345678-0000000000000004';

const baseSecretSchema = {
  type: 'object',
  required: ['baseUrl', 'apiKey'],
  properties: {
    baseUrl: { type: 'string' },
    apiKey: { type: 'string', isSecret: true }
  }
};

const datasetConfigA = {
  pluginId: 'dify-dataset',
  source: 'system',
  remoteDatasetId: 'remote-kb-1',
  secrets: {
    baseUrl: 'https://dify.example.com',
    apiKey: { secret: 'enc:sk-live-a' }
  }
};

const datasetConfigB = {
  pluginId: 'custom-http-dataset',
  source: 'system',
  secrets: {
    baseUrl: 'https://custom.example.com',
    apiKey: { secret: 'enc:sk-live-b' }
  }
};

const validFingerprintA = buildExternalDatasetTargetFingerprint({
  config: datasetConfigA,
  secretSchema: baseSecretSchema
});
const validFingerprintB = buildExternalDatasetTargetFingerprint({
  config: datasetConfigB,
  secretSchema: baseSecretSchema
});

const buildHttpContext = (overrides: Record<string, unknown> = {}) =>
  createNextHttpContext({
    method: 'POST',
    body: {
      appId,
      chatId: 'chat-1',
      chatItemDataId: 'item-1',
      quoteIds: [quoteIdCited],
      ...overrides
    }
  });

describe('POST /api/core/chat/record/getExternalQuoteChunks (Anti-IDOR & direct passthrough)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repoOverrides.chatItem.findByDataId = mocks.findChatItemByDataId;
    repoOverrides.chatItemResponse.listByChatItemDataIds = mocks.listChatItemResponseByDataIds;
    repoOverrides.dataset.findActiveSearchTargetById = mocks.findActiveSearchTargetById;

    mocks.authChatTargetCrud.mockResolvedValue({
      teamId,
      tmbId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: false
    });
    mocks.findChatItemByDataId.mockResolvedValue({
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `Cited [${quoteIdCited}](CITE) [${quoteIdUnsupported}](CITE) [${quoteIdRebound}](CITE)`
          }
        }
      ]
    });
    mocks.listChatItemResponseByDataIds.mockResolvedValue([
      {
        _id: '68ad85a7463006c963799a10',
        chatItemDataId: 'item-1',
        data: {
          id: 'node-search-1',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            {
              id: quoteIdCited,
              collectionId: `external:${datasetIdA}:doc-1`,
              datasetId: datasetIdA,
              isExternalDataset: true,
              remoteDocumentId: 'doc-1',
              canReadExternalChunk: true,
              externalTargetFingerprint: validFingerprintA,
              chunkIndex: 1,
              sourceName: 'handbook.pdf',
              metadata: { remoteChunkId: 'seg-1' }
            },
            {
              id: quoteIdUncited,
              collectionId: `external:${datasetIdA}:doc-2`,
              datasetId: datasetIdA,
              isExternalDataset: true,
              remoteDocumentId: 'doc-2',
              canReadExternalChunk: true,
              externalTargetFingerprint: validFingerprintA,
              chunkIndex: 4,
              sourceName: 'extra.pdf',
              metadata: { remoteChunkId: 'seg-2' }
            },
            {
              id: quoteIdUnsupported,
              collectionId: `external:${datasetIdB}:doc-3`,
              datasetId: datasetIdB,
              isExternalDataset: true,
              remoteDocumentId: 'doc-3',
              externalTargetFingerprint: validFingerprintB,
              chunkIndex: 0,
              sourceName: 'custom.txt',
              metadata: { remoteChunkId: 'seg-3' }
            },
            {
              id: quoteIdRebound,
              collectionId: `external:${datasetIdA}:doc-9`,
              datasetId: datasetIdA,
              isExternalDataset: true,
              remoteDocumentId: 'doc-9',
              canReadExternalChunk: true,
              externalTargetFingerprint: 'v1:stale-fingerprint-after-rebind',
              chunkIndex: 0,
              sourceName: 'old.pdf',
              metadata: { remoteChunkId: 'seg-9' }
            }
          ]
        }
      }
    ]);
    mocks.findActiveSearchTargetById.mockImplementation(
      async ({ datasetId }: { datasetId: string }) => {
        if (datasetId === datasetIdA) {
          return {
            _id: datasetIdA,
            teamId,
            name: 'Dify KB',
            type: DatasetTypeEnum.externalDataset,
            externalDatasetConfig: datasetConfigA
          };
        }
        if (datasetId === datasetIdB) {
          return {
            _id: datasetIdB,
            teamId,
            name: 'Custom KB',
            type: DatasetTypeEnum.externalDataset,
            externalDatasetConfig: datasetConfigB
          };
        }
        return null;
      }
    );
    mocks.getExternalDatasetPluginDetail.mockImplementation(
      async ({ pluginId }: { pluginId: string }) => {
        if (pluginId === 'dify-dataset') {
          return {
            pluginId: 'dify-dataset',
            type: 'externalDataset',
            version: '1.0.0',
            supportedEvents: ['search', 'getDocument', 'getChunk', 'downloadDocument'],
            secretSchema: baseSecretSchema,
            inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
          };
        }
        return {
          pluginId: 'custom-http-dataset',
          type: 'externalDataset',
          version: '1.0.0',
          supportedEvents: ['search', 'validate'],
          secretSchema: baseSecretSchema,
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
        };
      }
    );
    mocks.getExternalDatasetChunk.mockResolvedValue({
      chunkId: 'seg-1',
      documentId: 'doc-1',
      content: 'Live passthrough chunk text',
      chunkIndex: 1,
      sourceName: 'handbook.pdf'
    });
  });

  afterEach(() => {
    delete repoOverrides.chatItem.findByDataId;
    delete repoOverrides.chatItemResponse.listByChatItemDataIds;
    delete repoOverrides.dataset.findActiveSearchTargetById;
  });

  it('rejects when showCite is false with zero DB/plugin calls', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: false,
      showFullText: true
    });

    const { req, res } = buildHttpContext();
    await expect(handler(req, res)).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.listChatItemResponseByDataIds).not.toHaveBeenCalled();
    expect(mocks.getExternalDatasetChunk).not.toHaveBeenCalled();
  });

  it('allows showCite=true & showFullText=false for cited quotes and passes through directly with zero server cache', async () => {
    mocks.getExternalDatasetChunk
      .mockResolvedValueOnce({
        chunkId: 'seg-1',
        documentId: 'doc-1',
        content: 'Version 1 from third party',
        chunkIndex: 1
      })
      .mockResolvedValueOnce({
        chunkId: 'seg-1',
        documentId: 'doc-1',
        content: 'Version 2 updated in third party',
        chunkIndex: 1
      });

    const firstCtx = buildHttpContext();
    const firstRes = await handler(firstCtx.req, firstCtx.res);
    const secondCtx = buildHttpContext();
    const secondRes = await handler(secondCtx.req, secondCtx.res);

    expect(firstRes).toEqual({
      items: [
        {
          quoteId: quoteIdCited,
          status: 'ok',
          q: 'Version 1 from third party',
          chunkIndex: 1,
          sourceName: 'handbook.pdf'
        }
      ]
    });
    expect(secondRes).toEqual({
      items: [
        {
          quoteId: quoteIdCited,
          status: 'ok',
          q: 'Version 2 updated in third party',
          chunkIndex: 1,
          sourceName: 'handbook.pdf'
        }
      ]
    });
    // 每次请求都直接透传第三方，不做服务端缓存；远端 ID 仅从服务端 quoteAuth 还原
    expect(mocks.getExternalDatasetChunk).toHaveBeenCalledTimes(2);
    expect(mocks.getExternalDatasetChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'dify-dataset',
        remoteDatasetId: 'remote-kb-1',
        secrets: { baseUrl: 'https://dify.example.com', apiKey: 'sk-live-a' },
        input: { documentId: 'doc-1', chunkId: 'seg-1' }
      }),
      expect.any(Object)
    );
  });

  it('rejects uncited quotes when showFullText=false, and allows full quoteList when showFullText=true while rejecting unknown quoteIds', async () => {
    const uncitedRestrictedCtx = buildHttpContext({ quoteIds: [quoteIdUncited] });
    await expect(handler(uncitedRestrictedCtx.req, uncitedRestrictedCtx.res)).rejects.toBe(
      ChatErrEnum.unAuthChat
    );
    expect(mocks.getExternalDatasetChunk).not.toHaveBeenCalled();

    // showFullText=true 时允许读取 quoteList 中的未引用分块（用于运行详情）
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: true
    });
    mocks.getExternalDatasetChunk.mockResolvedValueOnce({
      chunkId: 'seg-2',
      documentId: 'doc-2',
      content: 'Uncited quoteList chunk'
    });

    const fullTextCtx = buildHttpContext({ quoteIds: [quoteIdUncited] });
    const fullTextRes = await callHandler(fullTextCtx.req, fullTextCtx.res);
    expect(fullTextRes.items[0]).toMatchObject({
      quoteId: quoteIdUncited,
      status: 'ok',
      q: 'Uncited quoteList chunk'
    });

    // 即使 showFullText=true，也严禁读取不在 quoteList 中的伪造 ID
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: true
    });
    const forgedCtx = buildHttpContext({ quoteIds: ['ext-forged-id'] });
    await expect(handler(forgedCtx.req, forgedCtx.res)).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('returns per-item status (ok / unsupported / unavailable / not_found / error) without failing the whole batch', async () => {
    const ctx = buildHttpContext({
      quoteIds: [quoteIdCited, quoteIdUnsupported, quoteIdRebound]
    });
    const res = await handler(ctx.req, ctx.res);

    expect(res).toEqual({
      items: [
        {
          quoteId: quoteIdCited,
          status: 'ok',
          q: 'Live passthrough chunk text',
          chunkIndex: 1,
          sourceName: 'handbook.pdf'
        },
        {
          quoteId: quoteIdUnsupported,
          status: 'unsupported',
          chunkIndex: 0,
          sourceName: 'custom.txt'
        },
        {
          quoteId: quoteIdRebound,
          status: 'unavailable',
          chunkIndex: 0,
          sourceName: 'old.pdf'
        }
      ]
    });
    // 不支持的插件与指纹失配条目均不触发 getChunk
    expect(mocks.getExternalDatasetChunk).toHaveBeenCalledTimes(1);

    // 远端删除分块（404）-> not_found；上游抛错 -> error
    mocks.getExternalDatasetChunk.mockRejectedValueOnce(new Error('Dify API 404 Not Found'));
    const notFoundRes = await callHandler(buildHttpContext().req, buildHttpContext().res);
    expect(notFoundRes.items[0]?.status).toBe('not_found');

    mocks.getExternalDatasetChunk.mockRejectedValueOnce(new Error('upstream 502'));
    const errorRes = await callHandler(buildHttpContext().req, buildHttpContext().res);
    expect(errorRes.items[0]?.status).toBe('error');

    // 插件返回不匹配的 chunkId 或 documentId -> 拒绝误返其他分块，标记为 error
    mocks.getExternalDatasetChunk.mockResolvedValueOnce({
      chunkId: 'seg-other',
      documentId: 'doc-1',
      content: 'Wrong chunk content'
    });
    const wrongChunkRes = await callHandler(buildHttpContext().req, buildHttpContext().res);
    expect(wrongChunkRes.items[0]?.status).toBe('error');
    expect(wrongChunkRes.items[0]?.q).toBeUndefined();
  });

  it('sanitizes unexpected downstream errors for outLink visitors and forwards auth-normalized sourceType', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      authType: AuthUserTypeEnum.outLink,
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: false
    });
    mocks.listChatItemResponseByDataIds.mockRejectedValueOnce(
      new Error('Mongo replica internal topology error 10.0.0.5:27017')
    );

    const outLinkCtx = buildHttpContext({
      outLinkAuthData: { shareId: 'share-abc', outLinkUid: 'uid-1' }
    });
    await expect(handler(outLinkCtx.req, outLinkCtx.res)).rejects.toThrow(
      PUBLIC_OUTLINK_ERROR_TEXT
    );
    expect(mocks.findChatItemByDataId).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.workflowBuilder
      })
    );
    expect(mocks.listChatItemResponseByDataIds).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.workflowBuilder
      })
    );

    // 鉴权团队成员仍保留诊断错误
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      authType: AuthUserTypeEnum.token,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: false
    });
    mocks.listChatItemResponseByDataIds.mockRejectedValueOnce(
      new Error('Mongo read preference unavailable')
    );
    const teamCtx = buildHttpContext();
    await expect(handler(teamCtx.req, teamCtx.res)).rejects.toThrow(
      'Mongo read preference unavailable'
    );
  });
});
