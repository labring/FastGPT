import {
  mocks,
  teamId,
  baseSecretSchema,
  chatAuth,
  outLinkAuth,
  quoteContext,
  searchResponseRows,
  pluginDetail
} from './externalQuote.fixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { buildExternalDatasetTargetFingerprint } from '@fastgpt/service/core/dataset/externalDataset/config';

import type { GetExternalQuoteChunksResponseType } from '@fastgpt/global/openapi/core/chat/record/api';
import handler from '@/pages/api/core/chat/record/getExternalQuoteChunks';

const datasetIdA = '68ad85a7463006c963799a05';
const datasetIdB = '68ad85a7463006c963799a06';
const quoteIdCited = 'ext-12345678-abcdef0123456789';
const quoteIdUncited = 'ext-12345678-0000000000000002';
const quoteIdUnsupported = 'ext-87654321-0000000000000003';
const quoteIdRebound = 'ext-12345678-0000000000000004';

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

const requestChunks = (quoteIds = [quoteIdCited], overrides: Record<string, unknown> = {}) => {
  const { req, res } = quoteContext({ quoteIds, ...overrides });
  return handler(req, res) as Promise<GetExternalQuoteChunksResponseType>;
};

const liveChunk = (content: string) => ({
  chunkId: 'seg-1',
  documentId: 'doc-1',
  status: 'ok',
  content
});

describe('POST /api/core/chat/record/getExternalQuoteChunks (Anti-IDOR & direct passthrough)', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.authChatTargetCrud.mockResolvedValue({ ...chatAuth, showFullText: false });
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
    mocks.listChatItemResponseByDataIds.mockResolvedValue(
      searchResponseRows([
        {
          id: quoteIdCited,
          collectionId: `external:${datasetIdA}:doc-1`,
          datasetId: datasetIdA,
          externalTargetFingerprint: validFingerprintA,
          chunkIndex: 1,
          sourceName: 'handbook.pdf',
          externalSource: {
            documentId: 'doc-1',
            chunkId: 'seg-1',
            capabilities: { getChunks: true }
          }
        },
        {
          id: quoteIdUncited,
          collectionId: `external:${datasetIdA}:doc-2`,
          datasetId: datasetIdA,
          externalTargetFingerprint: validFingerprintA,
          chunkIndex: 4,
          sourceName: 'extra.pdf',
          externalSource: {
            documentId: 'doc-2',
            chunkId: 'seg-2',
            capabilities: { getChunks: true }
          }
        },
        {
          id: quoteIdUnsupported,
          collectionId: `external:${datasetIdB}:doc-3`,
          datasetId: datasetIdB,
          externalTargetFingerprint: validFingerprintB,
          chunkIndex: 0,
          sourceName: 'custom.txt',
          externalSource: { documentId: 'doc-3', chunkId: 'seg-3' }
        },
        {
          id: quoteIdRebound,
          collectionId: `external:${datasetIdA}:doc-9`,
          datasetId: datasetIdA,
          externalTargetFingerprint: 'v1:stale-fingerprint-after-rebind',
          chunkIndex: 0,
          sourceName: 'old.pdf',
          externalSource: {
            documentId: 'doc-9',
            chunkId: 'seg-9',
            capabilities: { getChunks: true }
          }
        }
      ])
    );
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
        return pluginId === 'dify-dataset'
          ? pluginDetail(pluginId, ['search', 'getDocument', 'getChunks'])
          : pluginDetail('custom-http-dataset', ['search', 'validate']);
      }
    );
    mocks.getExternalDatasetChunks.mockResolvedValue({
      items: [liveChunk('Live passthrough chunk text')]
    });
  });

  it('rejects when showCite is false with zero DB/plugin calls', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({ ...chatAuth, showCite: false });

    await expect(requestChunks()).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.listChatItemResponseByDataIds).not.toHaveBeenCalled();
    expect(mocks.getExternalDatasetChunks).not.toHaveBeenCalled();
  });

  it('allows showCite=true & showFullText=false for cited quotes and passes through directly with zero server cache', async () => {
    for (const content of ['Version 1 from third party', 'Version 2 updated in third party']) {
      mocks.getExternalDatasetChunks.mockResolvedValueOnce({ items: [liveChunk(content)] });
      await expect(requestChunks()).resolves.toEqual({
        items: [
          {
            quoteId: quoteIdCited,
            status: 'ok',
            q: content,
            chunkIndex: 1,
            sourceName: 'handbook.pdf'
          }
        ]
      });
    }
    // 每次请求都直接透传第三方，不做服务端缓存；远端 ID 仅从服务端 quoteAuth 还原
    expect(mocks.getExternalDatasetChunks).toHaveBeenCalledTimes(2);
    expect(mocks.getExternalDatasetChunks).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'dify-dataset',
        remoteDatasetId: 'remote-kb-1',
        secrets: { baseUrl: 'https://dify.example.com', apiKey: 'sk-live-a' },
        input: { items: [{ documentId: 'doc-1', chunkId: 'seg-1' }] }
      }),
      expect.any(Object)
    );
  });

  it('rejects uncited quotes when showFullText=false, and allows full quoteList when showFullText=true while rejecting unknown quoteIds', async () => {
    await expect(requestChunks([quoteIdUncited])).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.getExternalDatasetChunks).not.toHaveBeenCalled();

    // showFullText=true 时允许读取 quoteList 中的未引用分块（用于运行详情）
    mocks.authChatTargetCrud.mockResolvedValueOnce(chatAuth);
    mocks.getExternalDatasetChunks.mockResolvedValueOnce({
      items: [
        { chunkId: 'seg-2', documentId: 'doc-2', status: 'ok', content: 'Uncited quoteList chunk' }
      ]
    });

    const fullTextRes = await requestChunks([quoteIdUncited]);
    expect(fullTextRes.items[0]).toMatchObject({
      quoteId: quoteIdUncited,
      status: 'ok',
      q: 'Uncited quoteList chunk'
    });

    // 即使 showFullText=true，也严禁读取不在 quoteList 中的伪造 ID
    mocks.authChatTargetCrud.mockResolvedValueOnce(chatAuth);
    await expect(requestChunks(['ext-forged-id'])).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it('returns per-item status (ok / unsupported / unavailable / not_found / error) without failing the whole batch', async () => {
    const res = await requestChunks([quoteIdCited, quoteIdUnsupported, quoteIdRebound]);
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
    // 不支持的插件与指纹失配条目均不触发 getChunks
    expect(mocks.getExternalDatasetChunks).toHaveBeenCalledTimes(1);

    // 仅明确的分块状态表示已删除，整批调用失败不冒充不存在。
    mocks.getExternalDatasetChunks.mockResolvedValueOnce({
      items: [{ documentId: 'doc-1', chunkId: 'seg-1', status: 'not_found' }]
    });
    const notFoundRes = await requestChunks();
    expect(notFoundRes.items[0]?.status).toBe('not_found');

    mocks.getExternalDatasetChunks.mockRejectedValueOnce(new Error('upstream 404 ModelNotFound'));
    const errorRes = await requestChunks();
    expect(errorRes.items[0]?.status).toBe('error');

    // 插件返回不匹配的 chunkId 或 documentId -> 拒绝误返其他分块，标记为 error
    mocks.getExternalDatasetChunks.mockResolvedValueOnce({
      items: [
        { chunkId: 'seg-other', documentId: 'doc-1', status: 'ok', content: 'Wrong chunk content' }
      ]
    });
    const wrongChunkRes = await requestChunks();
    expect(wrongChunkRes.items[0]?.status).toBe('error');
    expect(wrongChunkRes.items[0]?.q).toBeUndefined();
  });

  it.each([
    [0, false],
    [1, true],
    [100, true],
    [101, false]
  ] as const)('validates the raw batch size %i before deduplication', async (count, allowed) => {
    const result = requestChunks(Array(count).fill(quoteIdCited));
    if (!allowed) {
      await expect(result).rejects.toThrow(ApiRequestInputParseError);
      expect(mocks.authChatTargetCrud).not.toHaveBeenCalled();
      return;
    }
    const { items } = await result;
    expect(items[0]?.status).toBe('ok');
    expect(mocks.getExternalDatasetChunks).toHaveBeenCalledTimes(1);
    expect(mocks.getExternalDatasetChunks.mock.calls[0][0].input.items).toHaveLength(1);
  });

  it('groups by knowledge base, reconciles reordered results and isolates missing or duplicate references', async () => {
    const refs = [
      { documentId: 'doc-1', chunkId: 'seg-1', status: 'ok', content: 'one' },
      { documentId: 'doc-2', chunkId: 'seg-2', status: 'ok', content: 'two' }
    ];
    const request = async (items: object[]) => {
      mocks.authChatTargetCrud.mockResolvedValueOnce(chatAuth);
      mocks.getExternalDatasetChunks.mockResolvedValueOnce({ items });
      return (await requestChunks([quoteIdCited, quoteIdUncited])).items;
    };
    const [a, b] = refs;
    expect((await request([b, a])).map((x) => x.q)).toEqual(['one', 'two']);
    expect(mocks.getExternalDatasetChunks).toHaveBeenCalledTimes(1);
    expect(mocks.getExternalDatasetChunks.mock.calls[0][0].input.items).toEqual([
      { documentId: 'doc-1', chunkId: 'seg-1' },
      { documentId: 'doc-2', chunkId: 'seg-2' }
    ]);
    const padded = { ...a, documentId: ' doc-1 ', chunkId: ' seg-1 ' };
    expect((await request([b, padded])).map((x) => x.q)).toEqual(['one', 'two']);
    expect((await request([b, padded, a]))[0]).toMatchObject({ status: 'error' });
    expect((await request([b])).map((x) => x.status)).toEqual(['error', 'ok']);
    expect((await request([b, { ...a, documentId: 'other' }])).map((x) => x.status)).toEqual([
      'error',
      'ok'
    ]);
    expect((await request([b, a, { ...a, content: 'conflict' }])).map((x) => x.status)).toEqual([
      'error',
      'ok'
    ]);
  });

  it('matches whitespace-only document IDs only when no document was requested', async () => {
    mocks.listChatItemResponseByDataIds.mockResolvedValueOnce(
      searchResponseRows([
        {
          id: quoteIdCited,
          datasetId: datasetIdA,
          externalTargetFingerprint: validFingerprintA,
          externalSource: { chunkId: ' seg-1 ', capabilities: { getChunks: true } }
        }
      ])
    );
    mocks.getExternalDatasetChunks.mockResolvedValueOnce({
      items: [
        { chunkId: 'seg-1', documentId: 'other', status: 'ok', content: 'wrong' },
        { chunkId: 'seg-1', documentId: '  ', status: 'ok', content: 'right' }
      ]
    });
    expect((await requestChunks()).items[0]).toMatchObject({ status: 'ok', q: 'right' });
    expect(mocks.getExternalDatasetChunks.mock.calls[0][0].input.items).toEqual([
      { chunkId: 'seg-1' }
    ]);
  });

  it('sanitizes unexpected downstream errors for outLink visitors and forwards auth-normalized sourceType', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({ ...outLinkAuth, showFullText: false });
    mocks.listChatItemResponseByDataIds.mockRejectedValueOnce(
      new Error('Mongo replica internal topology error 10.0.0.5:27017')
    );

    const outLinkRequest = requestChunks([quoteIdCited], {
      outLinkAuthData: { shareId: 'share-abc', outLinkUid: 'uid-1' }
    });
    await expect(outLinkRequest).rejects.toThrow(PUBLIC_OUTLINK_ERROR_TEXT);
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
      ...chatAuth,
      authType: AuthUserTypeEnum.token,
      showFullText: false
    });
    mocks.listChatItemResponseByDataIds.mockRejectedValueOnce(
      new Error('Mongo read preference unavailable')
    );
    await expect(requestChunks()).rejects.toThrow('Mongo read preference unavailable');
  });
});
