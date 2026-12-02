import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';

const mocks = vi.hoisted(() => ({
  addAuditLog: vi.fn(),
  assertMemberRateLimit: vi.fn(),
  authChatTargetCrud: vi.fn(),
  authCollectionInChat: vi.fn(),
  authDatasetCollection: vi.fn(),
  getCollectionWithDataset: vi.fn(),
  loggerError: vi.fn(),
  nextAPI: vi.fn((handler) => handler),
  replaceS3KeysToPreviewUrls: vi.fn(
    async ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) => documentQuoteTexts
  ),
  responseWriteController: vi.fn(),
  query: {
    sort: vi.fn(),
    limit: vi.fn(),
    cursor: vi.fn()
  }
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
vi.mock('@fastgpt/service/core/dataset/data/schema', () => ({
  MongoDatasetData: {
    find: vi.fn(() => mocks.query)
  }
}));
vi.mock('@fastgpt/service/common/rateLimit/interface/member', () => ({
  assertMemberRateLimit: mocks.assertMemberRateLimit,
  MemberRateLimitPolicy: { ExportDataset: 'export-dataset' }
}));
vi.mock('@fastgpt/service/common/response', () => ({
  responseWriteController: mocks.responseWriteController
}));
vi.mock('@fastgpt/service/common/s3/utils/preview', () => ({
  replaceS3KeysToPreviewUrls: mocks.replaceS3KeysToPreviewUrls
}));
vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: vi.fn(() => ({ error: mocks.loggerError })),
  LogCategories: { MODULE: { DATASET: { COLLECTION: 'collection' } } }
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({ addAuditLog: mocks.addAuditLog }));

class TestCursor extends EventEmitter {
  close = vi.fn();
  destroy = vi.fn();
  pause = vi.fn();
  resume = vi.fn();
}

const cursor = new TestCursor();
const query = mocks.query;

import handler from '@/pages/api/core/dataset/collection/export';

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

const createResponse = () => ({
  end: vi.fn(),
  setHeader: vi.fn(),
  status: vi.fn()
});

describe('POST /core/dataset/collection/export audit scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cursor.removeAllListeners();
    query.sort.mockReturnValue(query);
    query.limit.mockReturnValue(query);
    query.cursor.mockReturnValue(cursor);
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
      canDownloadSource: true
    });
    mocks.authCollectionInChat.mockResolvedValue(undefined);
    mocks.getCollectionWithDataset.mockResolvedValue(collection);
    mocks.assertMemberRateLimit.mockResolvedValue(undefined);
    mocks.addAuditLog.mockResolvedValue(undefined);
    mocks.responseWriteController.mockReturnValue(vi.fn());
  });

  it('records chunk export from the collection detail page', async () => {
    const res = createResponse();
    await handler({ body: { collectionId: collection._id } } as any, res as any);
    cursor.emit('end');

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

  it('does not audit exports initiated from a chat quote, including external links', async () => {
    const res = createResponse();
    await handler({ body: chatBody } as any, res as any);
    cursor.emit('end');

    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });

  it('does not audit collection exports authenticated by an API key', async () => {
    mocks.authDatasetCollection.mockResolvedValueOnce({
      collection,
      teamId: 'dataset-team',
      tmbId: 'api-key-member',
      authType: AuthUserTypeEnum.apikey
    });
    const res = createResponse();
    await handler({ body: { collectionId: collection._id } } as any, res as any);
    cursor.emit('end');

    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });

  it('signs raw Markdown and HTML img S3 keys before CSV-escaping exported cells', async () => {
    const writes: string[] = [];
    mocks.responseWriteController.mockReturnValueOnce((chunk: string) => writes.push(chunk));
    const key = `dataset/${collection.datasetId}/chunk-images/prefix1/file/img.png`;
    mocks.replaceS3KeysToPreviewUrls.mockImplementationOnce(
      async ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) =>
        documentQuoteTexts.map((text) => text.replaceAll(key, 'https://preview.test/signed.png'))
    );

    const res = createResponse();
    await handler({ body: { collectionId: collection._id } } as any, res as any);
    cursor.emit('data', {
      q: `=cmd ![Figure [1]](${key}) <img src="${key}" alt="pic" />`,
      a: `Answer with "quote"`
    });
    await new Promise((resolve) => setImmediate(resolve));
    cursor.emit('end');

    expect(mocks.replaceS3KeysToPreviewUrls).toHaveBeenCalledWith({
      documentQuoteTexts: [
        `=cmd ![Figure [1]](${key}) <img src="${key}" alt="pic" />`,
        `Answer with "quote"`
      ],
      expiry: { ttlMs: expect.any(Number) },
      options: expect.objectContaining({ filter: expect.any(Function) })
    });
    expect(writes[1]).toBe(
      `\n"'=cmd ![Figure [1]](https://preview.test/signed.png) <img src=""https://preview.test/signed.png"" alt=""pic"" />","Answer with ""quote"""`
    );
  });
});
