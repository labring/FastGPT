import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { hashStr } from '@fastgpt/global/common/string/tools';
import type { CollectionWithDatasetType } from '@fastgpt/global/core/dataset/type';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { API_FILE_UPDATE_TIME_METADATA_KEY } from '@fastgpt/service/core/dataset/apiDataset/utils';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  createCollection: vi.fn(),
  delCollection: vi.fn(),
  enqueueTraining: vi.fn(),
  getApiRequest: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/read')>()),
  readDatasetSourceRawText: mocks.read
}));
vi.mock('@fastgpt/service/core/dataset/collection/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/controller')>()),
  createCollectionAndInsertData: mocks.createCollection,
  delCollection: mocks.delCollection
}));
vi.mock('@fastgpt/service/core/dataset/training/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/training/runtime')>()),
  enqueueDatasetTrainingBatch: mocks.enqueueTraining
}));
vi.mock('@fastgpt/service/core/dataset/apiDataset/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/apiDataset/index')>()),
  getApiDatasetRequest: mocks.getApiRequest
}));
vi.mock('@fastgpt/service/support/permission/collection/collaborator', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/support/permission/collection/collaborator')
  >()),
  getCollectionCollaborators: vi.fn().mockResolvedValue([])
}));
vi.mock('@fastgpt/service/support/permission/collection/controller', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/support/permission/collection/controller')
  >()),
  carryOverCollectionPermission: vi.fn()
}));

const ids = {
  team: new Types.ObjectId('65f000000000000000000201'),
  tmb: new Types.ObjectId('65f000000000000000000202'),
  dataset: new Types.ObjectId('65f000000000000000000203'),
  collection: new Types.ObjectId('65f000000000000000000204')
};
const remoteTime = new Date('2024-11-26T03:05:24.759Z');
const remoteMs = remoteTime.getTime();
const rawText = 'latest raw text';
const apiServer: ApiDatasetServerType = { apiServer: { baseUrl: 'https://api.example.com' } };

const makeCollection = (
  overrides: {
    apiDatasetServer?: ApiDatasetServerType;
    metadata?: Record<string, unknown>;
    hashRawText?: string;
    name?: string;
    type?: DatasetCollectionTypeEnum;
  } = {}
): CollectionWithDatasetType => ({
  // 契约类型是字符串 ID（ObjectId 只用于落库/查询），只补齐 syncCollection 读取的字段
  _id: String(ids.collection),
  teamId: String(ids.team),
  tmbId: String(ids.tmb),
  datasetId: String(ids.dataset),
  parentId: null,
  createTime: new Date(0),
  updateTime: new Date(0),
  type: overrides.type ?? DatasetCollectionTypeEnum.apiFile,
  apiFileId: 'doc',
  name: overrides.name ?? 'Doc',
  // 显式 undefined 必须保留：用例要模拟「从未解析成功、没有 hash」的正文
  hashRawText: 'hashRawText' in overrides ? overrides.hashRawText : hashStr(rawText),
  metadata: overrides.metadata ?? {},
  dataset: {
    _id: String(ids.dataset),
    parentId: null,
    teamId: String(ids.team),
    tmbId: String(ids.tmb),
    createTime: new Date(0),
    updateTime: new Date(0),
    inheritPermission: true,
    avatar: '',
    name: 'Dataset',
    intro: '',
    type: DatasetTypeEnum.dataset,
    apiDatasetServer: overrides.apiDatasetServer ?? apiServer
  }
});

const seedCollection = async (overrides: Record<string, unknown> = {}) =>
  MongoDatasetCollection.collection.insertOne({
    _id: ids.collection,
    teamId: ids.team,
    tmbId: ids.tmb,
    datasetId: ids.dataset,
    type: DatasetCollectionTypeEnum.apiFile,
    apiFileId: 'doc',
    name: 'Doc',
    hashRawText: hashStr(rawText),
    chunkImagePrefixId: 'image-prefix',
    metadata: {},
    ...overrides
  });

const readStored = async () => MongoDatasetCollection.findOne({ _id: ids.collection }).lean();

beforeEach(async () => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.read.mockResolvedValue({ title: 'Doc', rawText });
  mocks.createCollection.mockImplementation(async ({ createCollectionParams }: any) => ({
    collectionId: String(ids.collection),
    results: { insertLen: 1 },
    createCollectionParams
  }));
  await MongoDatasetCollection.deleteMany({});
});

describe('syncCollection updateTime 预筛', () => {
  it('远端时间与已确认时间相等且已有 hash 时完全不拉正文', async () => {
    await seedCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } });

    await expect(
      syncCollection(
        makeCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } }),
        { apiFileUpdateTime: remoteTime }
      )
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('时间变化时强制绕过缓存拉正文，MD5 相同只回填时间', async () => {
    await seedCollection();

    await expect(syncCollection(makeCollection(), { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );

    expect(mocks.read).toHaveBeenCalledWith(
      expect.objectContaining({ allowRawTextCache: false, type: 'apiFile', sourceId: 'doc' })
    );
    const stored = await readStored();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(remoteMs);
  });

  it('没有 hashRawText 时只改名/不推进时间，下一轮仍会重新拉正文', async () => {
    await seedCollection({ hashRawText: undefined });

    await expect(
      syncCollection(makeCollection({ hashRawText: undefined }), { apiFileUpdateTime: remoteTime })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);

    const stored = await readStored();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBeUndefined();
  });

  it('正文变化时重建集合并带上本次远端时间', async () => {
    await seedCollection();
    mocks.read.mockResolvedValue({ title: 'Renamed', rawText: 'changed raw text' });

    await expect(syncCollection(makeCollection(), { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.success
    );

    expect(mocks.createCollection).toHaveBeenCalledWith(
      expect.objectContaining({
        createCollectionParams: expect.objectContaining({
          name: 'Renamed',
          metadata: expect.objectContaining({ [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs })
        })
      })
    );
    expect(mocks.enqueueTraining).toHaveBeenCalledTimes(1);
  });

  it('重建时本轮没有有效远端时间：删除旧时间标记并保留其他 metadata', async () => {
    await seedCollection({
      metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs, other: 'keep' }
    });
    mocks.read.mockResolvedValue({ title: 'Doc', rawText: 'changed raw text' });

    await expect(
      syncCollection(
        makeCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs, other: 'keep' } }),
        { useRemoteDetail: false }
      )
    ).resolves.toBe(DatasetCollectionSyncResultEnum.success);

    const { createCollectionParams } = mocks.createCollection.mock.calls[0][0];
    expect(createCollectionParams.metadata).toEqual({ other: 'keep' });
  });

  it('重建时用本轮远端时间替换旧时间标记', async () => {
    const nextTime = new Date('2024-12-01T00:00:00.000Z');
    await seedCollection({
      metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs, other: 'keep' }
    });
    mocks.read.mockResolvedValue({ title: 'Doc', rawText: 'changed raw text' });

    await expect(
      syncCollection(
        makeCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs, other: 'keep' } }),
        { apiFileUpdateTime: nextTime }
      )
    ).resolves.toBe(DatasetCollectionSyncResultEnum.success);

    const { createCollectionParams } = mocks.createCollection.mock.calls[0][0];
    expect(createCollectionParams.metadata).toEqual({
      other: 'keep',
      [API_FILE_UPDATE_TIME_METADATA_KEY]: nextTime.getTime()
    });
  });

  it('仅名称变化时同时写入名称与时间', async () => {
    await seedCollection();
    mocks.read.mockResolvedValue({ title: 'Renamed', rawText });

    await expect(syncCollection(makeCollection(), { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.success
    );

    const stored = await readStored();
    expect(stored?.name).toBe('Renamed');
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(remoteMs);
  });

  it.each([
    ['非自定义 provider', { apiDatasetServer: { yuqueServer: { userId: 'u' } } as const }],
    ['缺少 hashRawText', { hashRawText: undefined }]
  ])('%s 不做时间预筛', async (_label, overrides) => {
    await seedCollection();
    await syncCollection(makeCollection(overrides), { apiFileUpdateTime: remoteTime });
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });
});

describe('syncCollection 手动同步时间来源', () => {
  it('未传列表时间时 best-effort 查询详情并用其跳过', async () => {
    await seedCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } });
    const getFileDetail = vi
      .fn()
      .mockResolvedValue({ success: true, data: { updateTime: remoteTime } });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await expect(
      syncCollection(
        makeCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } })
      )
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);
    expect(getFileDetail).toHaveBeenCalledWith({ apiFileId: 'doc' });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('详情命中预筛且名称变化时只改名，不拉正文', async () => {
    await seedCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } });
    const getFileDetail = vi.fn().mockResolvedValue({
      success: true,
      data: { updateTime: remoteTime, name: 'Renamed' }
    });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await expect(
      syncCollection(
        makeCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } })
      )
    ).resolves.toBe(DatasetCollectionSyncResultEnum.success);
    expect(mocks.read).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Renamed');
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(remoteMs);
  });

  it('详情命中预筛且名称未变时返回 sameRaw', async () => {
    await seedCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } });
    const getFileDetail = vi.fn().mockResolvedValue({
      success: true,
      data: { updateTime: remoteTime, name: 'Doc' }
    });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await expect(
      syncCollection(
        makeCollection({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } })
      )
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('useRemoteDetail=false 时不发详情请求，退回正文校验', async () => {    await seedCollection();
    const getFileDetail = vi.fn();
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await syncCollection(makeCollection(), { useRemoteDetail: false });

    expect(getFileDetail).not.toHaveBeenCalled();
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it('详情失败时继续正文校验', async () => {
    await seedCollection();
    mocks.getApiRequest.mockResolvedValue({
      getFileDetail: vi.fn().mockRejectedValue(new Error('detail failed'))
    });

    await expect(syncCollection(makeCollection())).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });
});
