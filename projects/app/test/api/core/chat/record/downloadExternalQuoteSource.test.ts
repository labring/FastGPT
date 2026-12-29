import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { ChatItemResponseRepository } from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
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
  downloadExternalDatasetDocument: vi.fn(),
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
  downloadExternalDatasetDocument: mocks.downloadExternalDatasetDocument
}));

vi.mock('@fastgpt/service/common/secret/aes256gcm', () => ({
  decryptSecret: mocks.decryptSecret
}));

import handler from '@/pages/api/core/chat/record/downloadExternalQuoteSource';

const teamId = '68ad85a7463006c963799a00';
const tmbId = '68ad85a7463006c963799a02';
const appId = '68ad85a7463006c963799a01';
const datasetId = '68ad85a7463006c963799a05';
const quoteId = 'ext-12345678-abcdef0123456789';

const baseSecretSchema = {
  type: 'object',
  required: ['baseUrl', 'apiKey'],
  properties: {
    baseUrl: { type: 'string' },
    apiKey: { type: 'string', isSecret: true }
  }
};

const baseDatasetConfig = {
  pluginId: 'dify-dataset',
  source: 'system',
  remoteDatasetId: 'remote-kb-1',
  secrets: {
    baseUrl: 'https://dify.example.com',
    apiKey: { secret: 'enc:sk-key-v1' }
  }
};

const validFingerprint = buildExternalDatasetTargetFingerprint({
  config: baseDatasetConfig,
  secretSchema: baseSecretSchema
});

const buildHttpContext = (overrides: Record<string, unknown> = {}) =>
  createNextHttpContext({
    method: 'POST',
    body: {
      appId,
      chatId: 'chat-1',
      chatItemDataId: 'item-1',
      datasetId,
      documentId: 'doc-1',
      quoteId,
      ...overrides
    }
  });

describe('POST /api/core/chat/record/downloadExternalQuoteSource', () => {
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
      showFullText: true,
      canDownloadSource: true
    });
    mocks.findChatItemByDataId.mockResolvedValue({
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `Answer citing [${quoteId}](CITE)` } }]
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
              id: quoteId,
              collectionId: `external:${datasetId}:doc-1`,
              datasetId,
              isExternalDataset: true,
              remoteDocumentId: 'doc-1',
              canDownloadExternalSource: true,
              externalTargetFingerprint: validFingerprint,
              chunkIndex: 0,
              sourceName: '差旅制度.pdf',
              metadata: { remoteChunkId: 'seg-1' }
            }
          ]
        }
      }
    ]);
    mocks.findActiveSearchTargetById.mockResolvedValue({
      _id: datasetId,
      teamId,
      name: 'Dify KB',
      type: DatasetTypeEnum.externalDataset,
      externalDatasetConfig: baseDatasetConfig
    });
    mocks.getExternalDatasetPluginDetail.mockResolvedValue({
      pluginId: 'dify-dataset',
      type: 'externalDataset',
      version: '1.0.0',
      supportedEvents: ['search', 'getDocument', 'getChunk', 'downloadDocument'],
      secretSchema: baseSecretSchema,
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
    });
    mocks.downloadExternalDatasetDocument.mockResolvedValue({
      documentId: 'doc-1',
      filename: '差旅制度.pdf',
      mimeType: 'application/pdf',
      contentBase64: Buffer.from('%PDF-1.7 sample').toString('base64')
    });
  });

  afterEach(() => {
    delete repoOverrides.chatItem.findByDataId;
    delete repoOverrides.chatItemResponse.listByChatItemDataIds;
    delete repoOverrides.dataset.findActiveSearchTargetById;
  });

  it.each([
    { label: 'showCite=false', showCite: false, showFullText: true, canDownloadSource: true },
    { label: 'showFullText=false', showCite: true, showFullText: false, canDownloadSource: true },
    {
      label: 'canDownloadSource=false',
      showCite: true,
      showFullText: true,
      canDownloadSource: false
    }
  ])(
    'rejects when $label with zero plugin calls',
    async ({ showCite, showFullText, canDownloadSource }) => {
      mocks.authChatTargetCrud.mockResolvedValueOnce({
        teamId,
        tmbId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chat: { chatId: 'chat-1' },
        showCite,
        showFullText,
        canDownloadSource
      });

      const { req, res } = buildHttpContext();
      await expect(handler(req, res)).rejects.toBe(ChatErrEnum.unAuthChat);
      expect(mocks.downloadExternalDatasetDocument).not.toHaveBeenCalled();
    }
  );

  it('rejects when plugin does not declare downloadDocument or target fingerprint changed', async () => {
    mocks.getExternalDatasetPluginDetail.mockResolvedValueOnce({
      pluginId: 'maxkb-dataset',
      type: 'externalDataset',
      version: '1.0.0',
      supportedEvents: ['search', 'getDocument', 'getChunk'],
      secretSchema: baseSecretSchema,
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
    });
    const unsupportedCtx = buildHttpContext();
    await expect(handler(unsupportedCtx.req, unsupportedCtx.res)).rejects.toThrow(UserConfigError);
    expect(mocks.downloadExternalDatasetDocument).not.toHaveBeenCalled();

    mocks.findActiveSearchTargetById.mockResolvedValueOnce({
      _id: datasetId,
      teamId,
      name: 'Rebound KB',
      type: DatasetTypeEnum.externalDataset,
      externalDatasetConfig: {
        ...baseDatasetConfig,
        remoteDatasetId: 'remote-kb-NEW'
      }
    });
    const reboundCtx = buildHttpContext();
    await expect(handler(reboundCtx.req, reboundCtx.res)).rejects.toThrow(UserConfigError);
    expect(mocks.downloadExternalDatasetDocument).not.toHaveBeenCalled();
  });

  it('streams downloaded file binary with attachment disposition, nosniff, and safe headers', async () => {
    const { req, res } = buildHttpContext();
    const endSpy = vi.spyOn(res, 'end');

    await handler(req, res);

    expect(mocks.downloadExternalDatasetDocument).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.getHeader('content-type')).toBe('application/pdf');
    expect(res.getHeader('x-content-type-options')).toBe('nosniff');
    expect(res.getHeader('cache-control')).toBe('private, no-store');
    expect(String(res.getHeader('content-disposition'))).toContain('attachment;');
    expect(String(res.getHeader('content-disposition'))).toContain(
      `filename*=UTF-8''${encodeURIComponent('差旅制度.pdf')}`
    );
    expect(endSpy).toHaveBeenCalledWith(Buffer.from('%PDF-1.7 sample'));

    // 插件未返回 filename 时应回退到引用快照中的 sourceName，而非提前拼接 doc-1.bin
    mocks.downloadExternalDatasetDocument.mockResolvedValueOnce({
      documentId: 'doc-1',
      mimeType: 'application/pdf',
      contentBase64: Buffer.from('%PDF-1.7 no-name').toString('base64')
    });
    const fallbackCtx = buildHttpContext();
    await handler(fallbackCtx.req, fallbackCtx.res);
    expect(String(fallbackCtx.res.getHeader('content-disposition'))).toContain(
      `filename*=UTF-8''${encodeURIComponent('差旅制度.pdf')}`
    );
    expect(String(fallbackCtx.res.getHeader('content-disposition'))).not.toContain('doc-1.bin');
  });

  it('sanitizes unexpected upstream errors for outLink visitors and forwards auth-normalized sourceType', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      authType: AuthUserTypeEnum.outLink,
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: true,
      canDownloadSource: true
    });
    mocks.downloadExternalDatasetDocument.mockRejectedValueOnce(
      new Error('RAGFlow 500 internal trace http://10.0.0.9:9380/download')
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
      showFullText: true,
      canDownloadSource: true
    });
    mocks.downloadExternalDatasetDocument.mockRejectedValueOnce(
      new Error('RAGFlow upstream download timed out')
    );
    const teamCtx = buildHttpContext();
    await expect(handler(teamCtx.req, teamCtx.res)).rejects.toThrow(
      'RAGFlow upstream download timed out'
    );
  });
});
