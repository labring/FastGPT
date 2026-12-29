import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { readXlsxRows } from '@test/utils/xlsx';
import { StreamCall } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';

const mocks = vi.hoisted(() => ({
  addAuditLog: vi.fn(),
  assertMemberRateLimit: vi.fn(),
  authChatTargetCrud: vi.fn(),
  findByDataId: vi.fn(),
  chatItemRepoOverrides: {} as Partial<ChatItemRepository>,
  authCollectionInChat: vi.fn(),
  authDatasetCollection: vi.fn(),
  getCollectionWithDataset: vi.fn(),
  nextAPI: vi.fn((handler) => handler),
  replaceS3KeysToPreviewUrls: vi.fn(
    async ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) => documentQuoteTexts
  ),
  iterateCollectionExportRows: vi.fn(),
  datasetDataRepoOverrides: {} as Partial<DatasetDataRepository>
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: mocks.nextAPI }));
vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@/service/support/permission/auth/chat', () => ({
  authCollectionInChat: mocks.authCollectionInChat
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollection: mocks.authDatasetCollection
}));
vi.mock('@fastgpt/service/core/dataset/controller', () => ({
  getCollectionWithDataset: mocks.getCollectionWithDataset
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual: createDalRepoContainerMock({
      actual,
      tokenName: 'ChatItemRepository',
      overrides: mocks.chatItemRepoOverrides
    }),
    tokenName: 'DatasetDataRepository',
    overrides: mocks.datasetDataRepoOverrides
  });
});
vi.mock('@fastgpt/service/common/rateLimit/interface/member', () => ({
  assertMemberRateLimit: mocks.assertMemberRateLimit,
  MemberRateLimitPolicy: { ExportDataset: 'export-dataset' }
}));
vi.mock('@fastgpt/service/common/s3/utils/preview', () => ({
  replaceS3KeysToPreviewUrls: mocks.replaceS3KeysToPreviewUrls
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({ addAuditLog: mocks.addAuditLog }));

import { withDownloadTicket } from '@test/utils/exportDownload';
import signExport from '@/pages/api/core/dataset/collection/export/getDownloadTicket';
import downloadExport from '@/pages/api/core/dataset/collection/export';
const handler = withDownloadTicket(signExport, downloadExport);

const collection = {
  _id: '507f1f77bcf86cd799439011',
  teamId: 'dataset-team',
  datasetId: '507f1f77bcf86cd799439012',
  name: 'Knowledge collection',
  type: DatasetCollectionTypeEnum.file,
  dataset: { name: 'Knowledge base' }
};

const chatBody = {
  appId: '507f1f77bcf86cd799439013',
  collectionId: collection._id,
  chatId: 'chat-1',
  chatItemDataId: 'chat-record-1',
  outLinkAuthData: { shareId: 'share-1', outLinkUid: 'visitor-1' }
};

describe('Collection export audit scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.iterateCollectionExportRows.mockImplementation(async function* () {
      yield { q: 'question', a: 'answer' };
    });
    mocks.datasetDataRepoOverrides.iterateCollectionExportRows = mocks.iterateCollectionExportRows;
    mocks.authDatasetCollection.mockResolvedValue({
      collection,
      teamId: 'dataset-team',
      tmbId: 'site-member',
      authType: AuthUserTypeEnum.token
    });
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceId: chatBody.appId,
      teamId: 'dataset-team',
      tmbId: 'publisher-member',
      uid: 'external-visitor',
      authType: AuthUserTypeEnum.outLink,
      chat: {},
      canDownloadSource: true
    });
    mocks.chatItemRepoOverrides.findByDataId = mocks.findByDataId;
    mocks.findByDataId.mockResolvedValue({
      time: new Date('2026-01-01T00:00:00Z'),
      citeCollectionIds: [collection._id]
    });
    mocks.authCollectionInChat.mockResolvedValue(undefined);
    mocks.getCollectionWithDataset.mockResolvedValue(collection);
    mocks.assertMemberRateLimit.mockResolvedValue(undefined);
    mocks.addAuditLog.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetDalRepoOverrides(mocks.datasetDataRepoOverrides);
    resetDalRepoOverrides(mocks.chatItemRepoOverrides);
  });

  it('records chunk export from the collection detail page', async () => {
    await StreamCall(handler, { body: { collectionId: collection._id } });

    expect(mocks.addAuditLog).toHaveBeenCalledWith({
      teamId: 'dataset-team',
      tmbId: 'site-member',
      event: DatasetAuditEventEnum.DATASET_COLLECTION_QA_EXPORT,
      resources: [
        {
          type: 'collection',
          id: collection._id,
          name: 'Knowledge collection',
          datasetId: collection.datasetId,
          collectionType: DatasetCollectionTypeEnum.file
        }
      ],
      params: {}
    });
  });

  it('reads the resource team when root opens a collection owned by another team', async () => {
    mocks.authDatasetCollection.mockResolvedValue({
      collection,
      teamId: 'root-team',
      tmbId: 'root-member',
      authType: AuthUserTypeEnum.root
    });
    await StreamCall(handler, { body: { collectionId: collection._id } });
    expect(mocks.iterateCollectionExportRows).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: collection.teamId, collectionId: collection._id })
    );
  });

  it('exports an anonymous quote with a stale site cookie without auditing the publisher', async () => {
    const stored = vi.spyOn(redisCacheAdapter, 'set');
    try {
      const result = await StreamCall(handler, {
        body: chatBody,
        headers: { cookie: 'fastgpt_access_token=expired' }
      });
      expect(readXlsxRows(result.buffer)).toEqual([
        ['q', 'a'],
        ['question', 'answer']
      ]);
      expect(stored).toHaveBeenCalledOnce();
      expect(stored.mock.calls[0][0].value).not.toContain(chatBody.outLinkAuthData.outLinkUid);
      expect(mocks.authChatTargetCrud).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ outLinkAuthData: undefined }),
        { verifiedShare: { shareId: 'share-1', uid: 'external-visitor' } }
      );
      expect(mocks.assertMemberRateLimit).toHaveBeenCalledOnce();
      expect(mocks.addAuditLog).not.toHaveBeenCalled();
    } finally {
      stored.mockRestore();
    }
  });

  it.each([
    [undefined, '2026-01-01T00:00:00Z'],
    ['2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z'],
    ['2025-12-31T10:00:00Z', '2025-12-31T10:00:00Z']
  ])(
    'bounds quote export by the cited message time when chatTime is %s',
    async (chatTime, expected) => {
      await StreamCall(handler, { body: { ...chatBody, chatTime } });
      expect(mocks.findByDataId).toHaveBeenCalledTimes(2);
      expect(mocks.iterateCollectionExportRows).toHaveBeenCalledWith(
        expect.objectContaining({
          beforeUpdateTime: new Date(expected),
          limit: 50000,
          batchSize: 1000
        })
      );
    }
  );

  it('stops when the original AI message no longer cites this collection', async () => {
    mocks.findByDataId
      .mockResolvedValueOnce({ time: new Date(), citeCollectionIds: [collection._id] })
      .mockResolvedValueOnce({ time: new Date(), citeCollectionIds: [] });
    await expect(StreamCall(handler, { body: chatBody })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetFile
    );
    expect(mocks.iterateCollectionExportRows).not.toHaveBeenCalled();
  });

  it('does not spend quota or sign a share with only a publisher identity', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      sourceId: chatBody.appId,
      teamId: collection.teamId,
      tmbId: 'publisher-member',
      authType: AuthUserTypeEnum.outLink,
      chat: {},
      canDownloadSource: true
    });
    await expect(StreamCall(handler, { body: chatBody })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetFile
    );
    expect(mocks.assertMemberRateLimit).not.toHaveBeenCalled();
    expect(mocks.iterateCollectionExportRows).not.toHaveBeenCalled();
  });

  it('refuses a revoked chat source before looking up any rows', async () => {
    mocks.authChatTargetCrud
      .mockResolvedValueOnce({
        sourceId: chatBody.appId,
        teamId: 'dataset-team',
        tmbId: 'publisher-member',
        uid: 'external-visitor',
        authType: AuthUserTypeEnum.outLink,
        chat: {},
        canDownloadSource: true
      })
      .mockResolvedValueOnce({ chat: {}, sourceId: chatBody.appId, canDownloadSource: false });
    await expect(StreamCall(handler, { body: chatBody })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetFile
    );
    expect(mocks.authChatTargetCrud).toHaveBeenCalledTimes(2);
    expect(mocks.iterateCollectionExportRows).not.toHaveBeenCalled();
  });

  it('does not audit collection exports authenticated by an API key', async () => {
    mocks.authDatasetCollection.mockResolvedValue({
      collection,
      teamId: 'dataset-team',
      tmbId: 'api-key-member',
      authType: AuthUserTypeEnum.apikey
    });
    await StreamCall(handler, { body: { collectionId: collection._id } });

    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });

  it('signs raw Markdown and HTML img S3 keys before writing exported XLSX cells', async () => {
    const key = `dataset/${collection.datasetId}/chunk-images/prefix1/file/img.png`;
    mocks.replaceS3KeysToPreviewUrls.mockImplementationOnce(
      async ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) =>
        documentQuoteTexts.map((text) => text.replaceAll(key, 'https://preview.test/signed.png'))
    );

    mocks.iterateCollectionExportRows.mockImplementationOnce(async function* () {
      yield {
        q: `=cmd ![Figure [1]](${key}) <img src="${key}" alt="pic" />`,
        a: 'Answer with "quote"'
      };
    });
    const res = await StreamCall(handler, { body: { collectionId: collection._id } });

    expect(mocks.replaceS3KeysToPreviewUrls).toHaveBeenCalledWith({
      documentQuoteTexts: [
        `=cmd ![Figure [1]](${key}) <img src="${key}" alt="pic" />`,
        `Answer with "quote"`
      ],
      expiry: { ttlMs: expect.any(Number) },
      options: expect.objectContaining({ filter: expect.any(Function) })
    });
    expect(readXlsxRows(res.buffer)).toEqual([
      ['q', 'a'],
      [
        '=cmd ![Figure [1]](https://preview.test/signed.png) <img src="https://preview.test/signed.png" alt="pic" />',
        'Answer with "quote"'
      ]
    ]);
  });
});
