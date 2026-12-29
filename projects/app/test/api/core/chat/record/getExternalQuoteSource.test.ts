import { mocks, teamId, tmbId, appId, baseSecretSchema } from './externalQuote.fixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { buildExternalDatasetTargetFingerprint } from '@fastgpt/service/core/dataset/externalDataset/config';
import { createNextHttpContext } from '@test/utils/httpFixture';

import handler from '@/pages/api/core/chat/record/getExternalQuoteSource';

const datasetId = '68ad85a7463006c963799a05';
const quoteId = 'ext-12345678-abcdef0123456789';

const baseDatasetConfig = {
  pluginId: 'dify-dataset',
  source: 'system',
  remoteDatasetId: 'remote-kb-1',
  remoteDatasetName: 'Handbook',
  secrets: {
    baseUrl: 'https://dify-a.example.com',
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
      page: 1,
      pageSize: 20,
      ...overrides
    }
  });

describe('POST /api/core/chat/record/getExternalQuoteSource (end-to-end auth & proxy whitelist)', () => {
  beforeEach(() => {
    vi.clearAllMocks();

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
      value: [{ text: { content: `Answer with citation [${quoteId}](CITE)` } }]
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
              externalTargetFingerprint: validFingerprint,
              chunkIndex: 2,
              sourceName: 'guide.md',
              externalSource: {
                capabilities: { getDocument: true },
                documentId: 'doc-1',
                chunkId: 'seg-1'
              }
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
      supportedEvents: ['search', 'getDocument'],
      secretSchema: baseSecretSchema,
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
    });
    mocks.getExternalDatasetDocument.mockResolvedValue({
      kind: 'chunks',
      documentId: 'doc-1',
      title: 'guide.md',
      sourceUrl: 'https://docs.example.com/guide',
      chunks: [
        {
          id: 'seg-1',
          content: 'Full paragraph text',
          chunkIndex: 2,
          title: 'Section 1',
          metadata: { internalSecretTag: 'must-be-stripped', dbRowId: 99 }
        }
      ],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false
    });
  });

  it.each([
    { label: 'showCite=false', showCite: false, showFullText: true },
    { label: 'showFullText=false', showCite: true, showFullText: false }
  ])('rejects when $label with zero plugin calls', async ({ showCite, showFullText }) => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite,
      showFullText
    });

    const { req, res } = buildHttpContext();
    await expect(handler(req, res)).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.listChatItemResponseByDataIds).not.toHaveBeenCalled();
    expect(mocks.getExternalDatasetPluginDetail).not.toHaveBeenCalled();
    expect(mocks.getExternalDatasetDocument).not.toHaveBeenCalled();
  });

  it('requires an AI message and independent response rows before loading the external dataset', async () => {
    mocks.findChatItemByDataId.mockResolvedValueOnce({ obj: ChatRoleEnum.Human, value: [] });
    const human = buildHttpContext();
    await expect(handler(human.req, human.res)).rejects.toBe(ChatErrEnum.unAuthChat);

    mocks.listChatItemResponseByDataIds.mockResolvedValueOnce([]);
    const noRows = buildHttpContext();
    await expect(handler(noRows.req, noRows.res)).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.findChatItemByDataId).toHaveBeenCalledTimes(2);
    expect(mocks.findActiveSearchTargetById).not.toHaveBeenCalled();
  });

  it('rejects uncited quotes and pure rerank candidates (retrievalResults) with zero plugin calls', async () => {
    // 1. AI 正文未引用该分块 ID
    mocks.findChatItemByDataId.mockResolvedValueOnce({
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'Answer without citing that chunk' } }]
    });
    const uncitedCtx = buildHttpContext();
    await expect(handler(uncitedCtx.req, uncitedCtx.res)).rejects.toBe(ChatErrEnum.unAuthChat);

    // 2. 分块仅存在于 retrievalResults 重排候选集而不在 quoteList 中
    mocks.listChatItemResponseByDataIds.mockResolvedValueOnce([
      {
        _id: '68ad85a7463006c963799a11',
        chatItemDataId: 'item-1',
        data: {
          id: 'node-search-1',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [],
          retrievalResults: [
            {
              id: quoteId,
              collectionId: `external:${datasetId}:doc-1`,
              datasetId,
              externalTargetFingerprint: validFingerprint,
              chunkIndex: 2,
              sourceName: 'guide.md',
              externalSource: { capabilities: { getDocument: true }, documentId: 'doc-1' }
            }
          ]
        }
      }
    ]);
    const rerankCandidateCtx = buildHttpContext();
    await expect(handler(rerankCandidateCtx.req, rerankCandidateCtx.res)).rejects.toBe(
      ChatErrEnum.unAuthChat
    );

    expect(mocks.getExternalDatasetPluginDetail).not.toHaveBeenCalled();
    expect(mocks.getExternalDatasetDocument).not.toHaveBeenCalled();
  });

  it('rejects cross-team datasets and never invokes getExternalDatasetDocument', async () => {
    mocks.findActiveSearchTargetById.mockResolvedValueOnce(null);

    const { req, res } = buildHttpContext();
    await expect(handler(req, res)).rejects.toThrow(UserConfigError);
    expect(mocks.findActiveSearchTargetById).toHaveBeenCalledWith({
      datasetId,
      teamId
    });
    expect(mocks.getExternalDatasetDocument).not.toHaveBeenCalled();
  });

  it('rejects historical quotes missing target identity fingerprint with zero plugin calls', async () => {
    mocks.listChatItemResponseByDataIds.mockResolvedValueOnce([
      {
        _id: '68ad85a7463006c963799a12',
        chatItemDataId: 'item-1',
        data: {
          id: 'node-search-1',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            {
              id: quoteId,
              collectionId: `external:${datasetId}:doc-1`,
              datasetId,
              chunkIndex: 2,
              sourceName: 'guide.md',
              externalSource: { capabilities: { getDocument: true }, documentId: 'doc-1' }
            }
          ]
        }
      }
    ]);

    const { req, res } = buildHttpContext();
    await expect(handler(req, res)).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.getExternalDatasetPluginDetail).not.toHaveBeenCalled();
    expect(mocks.getExternalDatasetDocument).not.toHaveBeenCalled();
  });

  it('rejects proxying when admin rebound dataset to a different remote target (remoteDatasetId/baseUrl/pluginId) with zero getDocument calls', async () => {
    mocks.findActiveSearchTargetById.mockResolvedValueOnce({
      _id: datasetId,
      teamId,
      name: 'Dify KB Rebound',
      type: DatasetTypeEnum.externalDataset,
      externalDatasetConfig: {
        ...baseDatasetConfig,
        remoteDatasetId: 'remote-kb-NEW',
        secrets: {
          baseUrl: 'https://dify-b.example.com',
          apiKey: { secret: 'enc:sk-key-new' }
        }
      }
    });

    const { req, res } = buildHttpContext();
    await expect(handler(req, res)).rejects.toThrow(UserConfigError);
    expect(mocks.getExternalDatasetDocument).not.toHaveBeenCalled();
  });

  it('rejects when plugin returns a mismatched documentId', async () => {
    mocks.getExternalDatasetDocument.mockResolvedValueOnce({
      kind: 'chunks',
      documentId: 'doc-other-999',
      title: 'wrong.md',
      chunks: [{ id: 'seg-1', content: 'Wrong doc' }]
    });

    const { req, res } = buildHttpContext();
    await expect(handler(req, res)).rejects.toThrow(UserConfigError);
  });

  it('uses quoteAuth projection, allows API key rotation on same target, and strictly whitelists returned fields (stripping chunks[].metadata)', async () => {
    // 同一目标仅轮换 API Key 不应破坏历史合法引用
    mocks.findActiveSearchTargetById.mockResolvedValueOnce({
      _id: datasetId,
      teamId,
      name: 'Dify KB',
      type: DatasetTypeEnum.externalDataset,
      externalDatasetConfig: {
        ...baseDatasetConfig,
        secrets: {
          baseUrl: 'https://dify-a.example.com/',
          apiKey: { secret: 'enc:sk-key-v2-rotated' }
        }
      }
    });

    const { req, res } = buildHttpContext();
    const result = await handler(req, res);

    expect(mocks.listChatItemResponseByDataIds).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'quoteAuth'
      })
    );
    expect(mocks.getExternalDatasetDocument).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      kind: 'chunks',
      documentId: 'doc-1',
      title: 'guide.md',
      sourceUrl: 'https://docs.example.com/guide',
      chunks: [
        {
          id: 'seg-1',
          content: 'Full paragraph text',
          chunkIndex: 2,
          title: 'Section 1'
        }
      ],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false
    });
    expect(
      typeof result === 'object' &&
        result !== null &&
        'kind' in result &&
        result.kind === 'chunks' &&
        'chunks' in result &&
        Array.isArray(result.chunks) &&
        typeof result.chunks[0] === 'object' &&
        result.chunks[0] !== null &&
        'metadata' in result.chunks[0]
    ).toBe(false);
  });

  it('keeps text previews but withholds the original URL without permission', async () => {
    const restricted = {
      teamId,
      tmbId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: true,
      canDownloadSource: false
    };
    mocks.authChatTargetCrud.mockResolvedValueOnce(restricted).mockResolvedValueOnce(restricted);
    const first = buildHttpContext();
    const result = await handler(first.req, first.res);
    expect(result).toMatchObject({ kind: 'chunks', chunks: [{ content: 'Full paragraph text' }] });
    expect(result).not.toHaveProperty('sourceUrl');
    mocks.getExternalDatasetDocument.mockResolvedValueOnce({
      kind: 'url',
      documentId: 'doc-1',
      url: 'https://docs.example.com/signed'
    });
    const second = buildHttpContext();
    await expect(handler(second.req, second.res)).rejects.toBeDefined();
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
      showFullText: true
    });
    mocks.getExternalDatasetDocument.mockRejectedValueOnce(
      new Error('Upstream Dify 502 from http://10.0.0.12:8080/v1/secret-internal-path')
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

    // 鉴权团队成员仍保留诊断错误，便于排查插件连接问题
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId,
      tmbId,
      authType: AuthUserTypeEnum.token,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chat: { chatId: 'chat-1' },
      showCite: true,
      showFullText: true
    });
    mocks.getExternalDatasetDocument.mockRejectedValueOnce(
      new Error('Dify upstream returned 502 Bad Gateway')
    );
    const teamCtx = buildHttpContext();
    await expect(handler(teamCtx.req, teamCtx.res)).rejects.toThrow(
      'Dify upstream returned 502 Bad Gateway'
    );
  });
});
