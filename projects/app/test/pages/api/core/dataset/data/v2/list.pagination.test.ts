import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { GetDatasetDataListResponseSchema } from '@fastgpt/global/openapi/core/dataset/data/api';
import { Types } from '@fastgpt/service/common/mongo';
import { insertDatasetDataDoc, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';

const ids = vi.hoisted(() => ({
  teamId: '68ad85a7463006c963799a01',
  tmbId: '68ad85a7463006c963799a02',
  datasetId: '68ad85a7463006c963799a05',
  collectionId: '68ad85a7463006c963799a06'
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollection: vi.fn(async () => ({
    teamId: ids.teamId,
    collection: { _id: ids.collectionId, datasetId: ids.datasetId }
  }))
}));

import handler from '@/pages/api/core/dataset/data/v2/list';

/** 调用真实路由和 Mongo 查询；只固定已授权身份，不替代分页或数据库行为。 */
const listData = async (
  pagination: {
    pageSize?: number;
    pageNum?: number;
    offset?: number;
    searchText?: string;
  },
  query: Record<string, string> = {}
) => {
  const { req, res } = createNextHttpContext({
    body: { collectionId: ids.collectionId, ...pagination },
    query
  });
  return GetDatasetDataListResponseSchema.parse(await handler(req, res));
};

describe('dataset data list pagination', () => {
  beforeEach(async () => {
    await insertDatasetDataDocs([
      ...Array.from({ length: 65 }, (_, index) => ({
        ...ids,
        q: `record ${index + 1}`,
        a: '',
        chunkIndex: index + 1
      })),
      {
        ...ids,
        collectionId: '68ad85a7463006c963799a07',
        q: 'record 10',
        a: '',
        chunkIndex: 0
      }
    ]);
  });

  it('honors offset with the default page size when pageSize is omitted', async () => {
    const result = await listData({ offset: 10 });
    expect(result.total).toBe(65);
    expect(result.list).toHaveLength(20);
    expect(result.list[0]?.q).toBe('record 11');
    expect(result.list.at(-1)?.q).toBe('record 30');
  });

  it('honors pageNum with the default page size when pageSize is omitted', async () => {
    const result = await listData({ pageNum: 2 });
    expect(result.total).toBe(65);
    expect(result.list).toHaveLength(20);
    expect(result.list[0]?.q).toBe('record 21');
    expect(result.list.at(-1)?.q).toBe('record 40');
  });

  it('uses the first page when all pagination fields are omitted', async () => {
    const result = await listData({});
    expect(result.total).toBe(65);
    expect(result.list).toHaveLength(20);
    expect(result.list[0].q).toBe('record 1');
    expect(result.list.at(-1)?.q).toBe('record 20');
  });

  it('returns an empty page past the last record while preserving the total', async () => {
    const result = await listData({ offset: 65 });
    expect(result.total).toBe(65);
    expect(result.list).toEqual([]);
  });

  it('applies the default-size offset after filtering within the collection', async () => {
    const result = await listData({ offset: 1, searchText: 'record 1' });
    expect(result.total).toBe(11);
    expect(result.list.map((item) => item.q)).toEqual([
      'record 10',
      'record 11',
      'record 12',
      'record 13',
      'record 14',
      'record 15',
      'record 16',
      'record 17',
      'record 18',
      'record 19'
    ]);
  });
  it('caps page size before locating each page and keeps the explicit offset unchanged', async () => {
    const pages = await Promise.all(
      [1, 2, 3].map((pageNum) => listData({ pageNum, pageSize: 50 }))
    );
    expect(pages.map(({ list }) => list.length)).toEqual([30, 30, 5]);
    expect(pages.flatMap(({ list }) => list.map(({ q }) => q))).toEqual(
      Array.from({ length: 65 }, (_, i) => `record ${i + 1}`)
    );
    const explicit = await listData({ pageNum: 2, pageSize: 50, offset: 50 });
    expect(explicit.list[0].q).toBe('record 51');
  });

  it('caps query pagination but never mixes a partial body with query fields', async () => {
    const query = { pageNum: '2', pageSize: '50' };
    const fromQuery = await listData({}, query);
    expect(fromQuery.list[0].q).toBe('record 31');
    const fromBody = await listData({ pageSize: 5 }, query);
    expect(fromBody.list).toHaveLength(5);
    expect(fromBody.list[0].q).toBe('record 1');
  });

  it('keeps the existing page size below the cap', async () => {
    const result = await listData({ pageSize: 15, pageNum: 2 });
    expect(result.total).toBe(65);
    expect(result.list).toHaveLength(15);
    expect(result.list[0].q).toBe('record 16');
    expect(result.list.at(-1)?.q).toBe('record 30');
  });

  it('preserves an explicit offset with an explicit page size', async () => {
    const result = await listData({ pageSize: 30, offset: 30 });
    expect(result.total).toBe(65);
    expect(result.list).toHaveLength(30);
    expect(result.list[0].q).toBe('record 31');
    expect(result.list.at(-1)?.q).toBe('record 60');
  });

  it('falls back to the ObjectId timestamp for data created before createTime existed', async () => {
    const legacyId = new Types.ObjectId();
    await insertDatasetDataDoc({
      _id: legacyId,
      teamId: new Types.ObjectId(ids.teamId),
      tmbId: new Types.ObjectId(ids.tmbId),
      datasetId: new Types.ObjectId(ids.datasetId),
      collectionId: new Types.ObjectId(ids.collectionId),
      q: 'legacy record without createTime',
      a: '',
      chunkIndex: 999,
      createTime: null
    });

    const result = await listData({ searchText: 'legacy record without createTime' });

    expect(result.total).toBe(1);
    expect(result.list[0].createTime.getTime()).toBe(legacyId.getTimestamp().getTime());
  });
});
