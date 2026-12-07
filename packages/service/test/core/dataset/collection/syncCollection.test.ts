import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { LOGO_ICON } from '@fastgpt/global/common/system/constants';
import type { CollectionWithDatasetType } from '@fastgpt/global/core/dataset/type';
import { Types } from '@fastgpt/service/common/mongo';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  updateOne: vi.fn(),
  createAndInsert: vi.fn(),
  delCollection: vi.fn(),
  sessionRun: vi.fn(),
  readPrefixId: vi.fn(),
  collaborators: vi.fn(),
  carryOver: vi.fn(),
  getRequest: vi.fn(),
  enqueueTraining: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/read', () => ({
  readDatasetSourceRawText: mocks.read
}));
vi.mock('@fastgpt/service/core/dataset/collection/schema', () => ({
  MongoDatasetCollection: { updateOne: mocks.updateOne }
}));
vi.mock('@fastgpt/service/core/dataset/collection/controller', () => ({
  createCollectionAndInsertData: mocks.createAndInsert,
  delCollection: mocks.delCollection
}));
vi.mock('@fastgpt/service/common/mongo/sessionRun', () => ({
  mongoSessionRun: mocks.sessionRun,
  bridgeClientSessionToDbSession: vi.fn(),
  bridgeDbSessionToClientSession: vi.fn()
}));
// 保留真实持久化 helper，以便断言单次 updateOne 同时写入名称与时间
vi.mock('@fastgpt/service/core/dataset/collection/entity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/entity')>()),
  readChunkImagePrefixIdForRebuild: mocks.readPrefixId
}));
vi.mock('@fastgpt/service/support/permission/collection/collaborator', () => ({
  getCollectionCollaborators: mocks.collaborators
}));
vi.mock('@fastgpt/service/support/permission/collection/controller', () => ({
  carryOverCollectionPermission: mocks.carryOver
}));
vi.mock('@fastgpt/service/core/dataset/apiDataset', () => ({
  getApiDatasetRequest: mocks.getRequest
}));
vi.mock('@fastgpt/service/core/dataset/training/runtime', () => ({
  enqueueDatasetTrainingBatch: mocks.enqueueTraining
}));

const remoteTime = new Date('2024-11-26T03:05:24.759Z');
const remoteMs = remoteTime.getTime();
const sameText = 'same text';
const sameHash = hashStr(sameText);
/** syncCollection 的持久化 helper 要求 ObjectId，测试数据使用合法 24 位 hex。 */
const ids = {
  collection: '65f000000000000000000001',
  team: '65f000000000000000000002',
  member: '65f000000000000000000003',
  dataset: '65f000000000000000000004'
};
/** 持久化 helper 固定按 `_id + teamId + datasetId` 定位，并统一转成 ObjectId。 */
const collectionFilter = {
  _id: new Types.ObjectId(ids.collection),
  teamId: new Types.ObjectId(ids.team),
  datasetId: new Types.ObjectId(ids.dataset)
};

const baseDataset: CollectionWithDatasetType['dataset'] = {
  _id: ids.dataset,
  parentId: null,
  avatar: LOGO_ICON,
  teamId: ids.team,
  tmbId: ids.member,
  createTime: new Date(0),
  updateTime: new Date(0),
  inheritPermission: true,
  name: 'Dataset',
  intro: '',
  type: DatasetTypeEnum.dataset,
  apiDatasetServer: { apiServer: { baseUrl: 'https://api.example.com' } }
};
const baseCollection: CollectionWithDatasetType = {
  _id: ids.collection,
  teamId: ids.team,
  tmbId: ids.member,
  datasetId: ids.dataset,
  parentId: null,
  name: 'Doc',
  type: DatasetCollectionTypeEnum.apiFile,
  createTime: new Date(0),
  updateTime: new Date(0),
  apiFileId: 'file-1',
  hashRawText: sameHash,
  metadata: {},
  dataset: baseDataset
};

const collectionOf = (
  overrides: Partial<CollectionWithDatasetType> = {}
): CollectionWithDatasetType => ({ ...baseCollection, ...overrides });

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.read.mockResolvedValue({ title: 'Doc', rawText: sameText });
  mocks.sessionRun.mockImplementation(async (fn: any) => fn({}));
  mocks.getRequest.mockRejectedValue(new Error('detail request unavailable'));
});

describe('syncCollection updateTime 预筛', () => {
  it('远端时间未变且正文已索引时跳过正文拉取', async () => {
    const collection = collectionOf({ metadata: { apiFileUpdateTime: remoteMs } });

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.getRequest).not.toHaveBeenCalled();
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('未记录远端时间时不跳过，校验后回填', async () => {
    const collection = collectionOf();

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.updateOne).toHaveBeenCalledWith(
      collectionFilter,
      {
        $set: { 'metadata.apiFileUpdateTime': remoteMs }
      },
      undefined
    );
  });

  it('远端时间与已存值不同时重新校验并回填新时间', async () => {
    const collection = collectionOf({ metadata: { apiFileUpdateTime: remoteMs - 1000 } });

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.updateOne).toHaveBeenCalledWith(
      collectionFilter,
      {
        $set: { 'metadata.apiFileUpdateTime': remoteMs }
      },
      undefined
    );
  });

  it('hashRawText 缺失时即使远端时间一致也不跳过', async () => {
    const collection = collectionOf({
      hashRawText: undefined,
      metadata: { apiFileUpdateTime: remoteMs }
    });

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).toHaveBeenCalledTimes(1);
    // 已存时间与远端一致，无需重复落库
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('hashRawText 缺失时正文校验成功也不推进已确认时间', async () => {
    const collection = collectionOf({ hashRawText: undefined });

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).toHaveBeenCalledTimes(1);
    // 解析尚未入库，推进时间会让之后的新版本被永久跳过
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('非自定义 provider 不启用预筛，也不写 metadata', async () => {
    const collection = collectionOf({
      metadata: { apiFileUpdateTime: remoteMs },
      dataset: {
        ...baseDataset,
        apiDatasetServer: {
          feishuServer: { appId: 'app', folderToken: 'token' }
        }
      }
    });

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('手动同步缺省时间时 best-effort 查详情，命中则跳过', async () => {
    const collection = collectionOf({ metadata: { apiFileUpdateTime: remoteMs } });
    mocks.getRequest.mockResolvedValue({
      getFileDetail: vi.fn().mockResolvedValue({ success: true, data: { updateTime: remoteTime } })
    });

    await expect(syncCollection(collection)).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);
    expect(mocks.getRequest).toHaveBeenCalledTimes(1);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('详情失败时退回正文校验', async () => {
    const collection = collectionOf({ metadata: { apiFileUpdateTime: remoteMs } });

    await expect(syncCollection(collection)).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it('定时同步不查详情（useRemoteDetail=false），缺时间直接走正文校验', async () => {
    const collection = collectionOf({ metadata: { apiFileUpdateTime: remoteMs } });

    await expect(syncCollection(collection, { useRemoteDetail: false })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.getRequest).not.toHaveBeenCalled();
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it('同步拉正文不走缓存，强制刷新预览链接正文', async () => {
    await syncCollection(collectionOf(), { apiFileUpdateTime: remoteTime });

    expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ allowRawTextCache: false }));
  });

  it('正文为空返回 failed 且不回填远端时间', async () => {
    mocks.read.mockResolvedValue({ rawText: '' });

    await expect(syncCollection(collectionOf(), { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.failed
    );
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('正文变化重建时把远端时间写进新 collection', async () => {
    mocks.createAndInsert.mockResolvedValue({
      collectionId: 'new-collection',
      results: { insertLen: 1 }
    });
    mocks.collaborators.mockResolvedValue([]);
    mocks.read.mockResolvedValue({ title: 'Doc', rawText: 'changed text' });

    await expect(syncCollection(collectionOf(), { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.success
    );

    const [{ createCollectionParams }] = mocks.createAndInsert.mock.calls[0];
    expect(createCollectionParams.metadata).toEqual({ apiFileUpdateTime: remoteMs });
    expect(mocks.enqueueTraining).toHaveBeenCalledWith({
      teamId: ids.team,
      collectionIds: ['new-collection']
    });
  });

  it('仅名称变化时同一次更新写入名称与已确认时间', async () => {
    const collection = collectionOf({
      name: 'Old title',
      metadata: { apiFileUpdateTime: remoteMs - 1000 }
    });
    mocks.read.mockResolvedValue({ title: 'New title', rawText: sameText });

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.success
    );
    expect(mocks.createAndInsert).not.toHaveBeenCalled();
    expect(mocks.updateOne).toHaveBeenCalledTimes(1);
    expect(mocks.updateOne).toHaveBeenCalledWith(
      collectionFilter,
      {
        $set: { name: 'New title', 'metadata.apiFileUpdateTime': remoteMs }
      },
      undefined
    );
  });

  it('无本地 hash 时仅名称变化只写名称，不推进时间', async () => {
    const collection = collectionOf({
      name: 'Old title',
      hashRawText: undefined,
      metadata: { apiFileUpdateTime: remoteMs - 1000 }
    });
    mocks.read.mockResolvedValue({ title: 'New title', rawText: sameText });

    await expect(syncCollection(collection, { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.success
    );
    expect(mocks.updateOne).toHaveBeenCalledTimes(1);
    expect(mocks.updateOne).toHaveBeenCalledWith(
      collectionFilter,
      {
        $set: { name: 'New title' }
      },
      undefined
    );
  });
});
