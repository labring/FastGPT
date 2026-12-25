import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { hashStr } from '@fastgpt/global/common/string/tools';
import type { CollectionWithDatasetEntityType } from '@fastgpt/global/core/dataset/type';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionTrainingDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  API_FILE_UPDATE_TIME_METADATA_KEY,
  API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY
} from '@fastgpt/service/core/dataset/apiDataset/utils';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  enqueueTraining: vi.fn(),
  ensureTraining: vi.fn(),
  getApiRequest: vi.fn(),
  upload: vi.fn(),
  getModelData: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/read')>()),
  readDatasetSourceRawText: mocks.read
}));
vi.mock('@fastgpt/service/core/dataset/training/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/training/runtime')>()),
  enqueueDatasetTrainingBatch: mocks.enqueueTraining
}));
vi.mock('@fastgpt/service/core/dataset/training/orchestration', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/dataset/training/orchestration')
  >()),
  ensureDatasetCollectionTraining: mocks.ensureTraining
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  getTeamModelHandle: vi.fn().mockResolvedValue({
    getModelData: mocks.getModelData
  })
}));
vi.mock('@fastgpt/service/common/s3/sources/dataset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/s3/sources/dataset')>()),
  getS3DatasetSource: () => ({
    upload: mocks.upload
  })
}));
vi.mock('@fastgpt/service/core/dataset/apiDataset/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/apiDataset/index')>()),
  getApiDatasetRequest: mocks.getApiRequest
}));

const ids = {
  team: '65f000000000000000000201',
  tmb: '65f000000000000000000202',
  dataset: '65f000000000000000000203',
  collection: '65f000000000000000000204'
};
const remoteTime = '2024-11-26T03:05:24.759Z';
const rawText = 'latest raw text';
const apiServer: ApiDatasetServerType = { apiServer: { baseUrl: 'https://api.example.com' } };
const sourceKey = 'https://api.example.com|';
/** 时间与来源必须成对落库，只写时间的旧标记不再被预筛认可 */
const pairedMetadata = (updateTime = remoteTime, source = sourceKey) => ({
  [API_FILE_UPDATE_TIME_METADATA_KEY]: updateTime,
  [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: source
});

const makeCollection = (
  overrides: {
    apiDatasetServer?: ApiDatasetServerType;
    metadata?: Record<string, unknown>;
    hashRawText?: string;
    parseIncomplete?: boolean;
    name?: string;
    type?: DatasetCollectionTypeEnum;
  } = {}
): CollectionWithDatasetEntityType => ({
  // 契约类型是字符串 ID（ObjectId 只用于落库/查询），只补齐 syncCollection 读取的字段
  _id: ids.collection,
  teamId: ids.team,
  tmbId: ids.tmb,
  datasetId: ids.dataset,
  parentId: null,
  createTime: new Date(0),
  updateTime: new Date(0),
  type: overrides.type ?? DatasetCollectionTypeEnum.apiFile,
  apiFileId: 'doc',
  name: overrides.name ?? 'Doc',
  // 显式 undefined 必须保留：用例要模拟「从未解析成功、没有 hash」的正文
  hashRawText: 'hashRawText' in overrides ? overrides.hashRawText : hashStr(rawText),
  ...(overrides.parseIncomplete !== undefined
    ? { parseIncomplete: overrides.parseIncomplete }
    : {}),
  metadata: overrides.metadata ?? {},
  dataset: {
    _id: ids.dataset,
    parentId: null,
    teamId: ids.team,
    tmbId: ids.tmb,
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

const seedCollection = async (
  overrides: {
    metadata?: Record<string, unknown>;
    hashRawText?: string;
    parseIncomplete?: boolean;
    training?: DatasetCollectionTrainingDTO;
  } = {}
) => {
  await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        _id: ids.collection,
        teamId: ids.team,
        tmbId: ids.tmb,
        datasetId: ids.dataset,
        type: DatasetCollectionTypeEnum.apiFile,
        apiFileId: 'doc',
        name: 'Doc',
        nameSortKey: buildDatasetCollectionNameSortKey('Doc'),
        chunkImagePrefixId: 'image-prefix',
        metadata: {},
        hashRawText: hashStr(rawText),
        ...overrides
      }
    ]
  });
};

const readStored = () =>
  injectRepo(DatasetCollectionRepoToken).findById({
    id: ids.collection,
    datasetId: ids.dataset
  });

beforeEach(async () => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.read.mockResolvedValue({ title: 'Doc', rawText });
  mocks.upload.mockResolvedValue('dataset/test/parse-source.txt');
  mocks.ensureTraining.mockResolvedValue(undefined);
  mocks.enqueueTraining.mockResolvedValue(undefined);
  mocks.getModelData.mockReturnValue({ modelId: 'model-id' });
  await injectRepo(DatasetCollectionRepoToken).deleteByIds({
    teamId: ids.team,
    collectionIds: [ids.collection]
  });
});

describe('syncCollection updateTime 预筛', () => {
  it('远端时间与已确认时间相等且已有 hash 时完全不拉正文', async () => {
    await seedCollection({ metadata: pairedMetadata() });

    await expect(
      syncCollection(makeCollection({ metadata: pairedMetadata() }), {
        apiFileUpdateTime: remoteTime
      })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('时间变化时强制绕过缓存拉正文，正文哈希相同只回填时间', async () => {
    await seedCollection();

    await expect(syncCollection(makeCollection(), { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );

    expect(mocks.read).toHaveBeenCalledWith(
      expect.objectContaining({ allowRawTextCache: false, type: 'apiFile', sourceId: 'doc' })
    );
    const stored = await readStored();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(remoteTime);
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]).toBe(sourceKey);
  });

  it('parseIncomplete 为 true 时即使时间与 hash 已确认也不命中预筛', async () => {
    const metadata = pairedMetadata();
    await seedCollection({ metadata, parseIncomplete: true });

    await expect(
      syncCollection(makeCollection({ metadata, parseIncomplete: true }), {
        apiFileUpdateTime: remoteTime
      })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.success);

    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.ensureTraining).toHaveBeenCalledTimes(1);
    const stored = await readStored();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBeUndefined();
  });

  it('没有 hashRawText 时重新提交解析且不推进时间，下一轮仍会重新拉正文', async () => {
    await seedCollection({ hashRawText: undefined });

    await expect(
      syncCollection(makeCollection({ hashRawText: undefined }), { apiFileUpdateTime: remoteTime })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.success);

    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.ensureTraining).toHaveBeenCalledTimes(1);
    const stored = await readStored();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBeUndefined();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]).toBeUndefined();
  });

  it('正文变化时提交重解析并移除旧时间标记，保留其他 metadata', async () => {
    await seedCollection({ metadata: { ...pairedMetadata(), other: 'keep' } });
    mocks.read.mockResolvedValue({ title: 'Renamed', rawText: 'changed raw text' });

    await expect(syncCollection(makeCollection(), { apiFileUpdateTime: remoteTime })).resolves.toBe(
      DatasetCollectionSyncResultEnum.success
    );

    expect(mocks.ensureTraining).toHaveBeenCalledWith(
      expect.objectContaining({
        collectionId: ids.collection,
        parsePayload: expect.objectContaining({
          clearBeforePromote: true,
          pendingName: 'Renamed'
        })
      }),
      expect.anything()
    );
    expect(mocks.enqueueTraining).toHaveBeenCalledTimes(1);
    const stored = await readStored();
    expect(stored?.metadata).toEqual({ other: 'keep' });
  });

  it('正文变化且本轮没有有效远端时间：同样移除旧时间标记', async () => {
    await seedCollection({
      metadata: { ...pairedMetadata(), other: 'keep' }
    });
    mocks.read.mockResolvedValue({ title: 'Doc', rawText: 'changed raw text' });

    await expect(
      syncCollection(makeCollection({ metadata: { ...pairedMetadata(), other: 'keep' } }), {
        useRemoteDetail: false
      })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.success);

    const stored = await readStored();
    expect(stored?.metadata).toEqual({ other: 'keep' });
  });

  it('正文变化后重解析落地，下一轮同正文用本轮远端时间回填标记', async () => {
    const nextTime = '2024-12-01T00:00:00.000Z';
    const changed = 'changed raw text';
    await seedCollection({
      metadata: { ...pairedMetadata(), other: 'keep' }
    });
    mocks.read.mockResolvedValue({ title: 'Doc', rawText: changed });

    await expect(
      syncCollection(makeCollection({ metadata: { ...pairedMetadata(), other: 'keep' } }), {
        apiFileUpdateTime: nextTime
      })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.success);

    // 模拟 Worker 完成重解析并落地新正文 hash
    await connectionMongo.connection
      .collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(ids.collection) },
        { $set: { hashRawText: hashStr(changed) } }
      );
    const landed = await readStored();

    await expect(
      syncCollection(makeCollection({ metadata: landed?.metadata }), {
        apiFileUpdateTime: nextTime
      })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);

    const stored = await readStored();
    expect(stored?.metadata).toEqual({
      other: 'keep',
      ...pairedMetadata(nextTime)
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
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(remoteTime);
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]).toBe(sourceKey);
  });

  it.each<[string, { apiDatasetServer?: ApiDatasetServerType; hashRawText?: string }]>([
    ['非自定义 provider', { apiDatasetServer: { yuqueServer: { userId: 'u' } } }],
    ['缺少 hashRawText', { hashRawText: undefined }]
  ])('%s 不做时间预筛', async (_label, overrides) => {
    // 显式覆盖时才去掉种子 hash，否则保持默认已落地 hash
    await seedCollection('hashRawText' in overrides ? { hashRawText: overrides.hashRawText } : {});
    await syncCollection(makeCollection(overrides), { apiFileUpdateTime: remoteTime });
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it('落库标记来自另一来源时即使 ID/时间相同也强制读正文，并按本条快照回填', async () => {
    // 旧来源 A 的任务在配置切到 B 之后回填：标记是 A 的，不能被 B 的预筛复用
    const sourceB: ApiDatasetServerType = { apiServer: { baseUrl: 'https://b.example.com' } };
    await seedCollection({ metadata: pairedMetadata() });

    await expect(
      syncCollection(makeCollection({ apiDatasetServer: sourceB }), {
        apiFileUpdateTime: remoteTime
      })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);

    expect(mocks.read).toHaveBeenCalledTimes(1);
    const stored = await readStored();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(remoteTime);
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]).toBe(
      'https://b.example.com|'
    );
  });

  it('回填来源只取本条 dataset 快照，不重新读取最新配置', async () => {
    // 数据库里已是另一来源的标记，但本条同步用的是来源 A 的快照：写回必须是 A
    const sourceA: ApiDatasetServerType = { apiServer: { baseUrl: 'https://a.example.com' } };
    await seedCollection({ metadata: pairedMetadata(remoteTime, 'https://b.example.com|') });

    await expect(
      syncCollection(makeCollection({ apiDatasetServer: sourceA }), {
        apiFileUpdateTime: remoteTime
      })
    ).resolves.toBe(DatasetCollectionSyncResultEnum.sameRaw);

    expect(mocks.read).toHaveBeenCalledTimes(1);
    const stored = await readStored();
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]).toBe(
      'https://a.example.com|'
    );
  });
});

describe('syncCollection 手动同步时间来源', () => {
  it('未传列表时间时 best-effort 查询详情并用其跳过', async () => {
    await seedCollection({ metadata: pairedMetadata() });
    const getFileDetail = vi
      .fn()
      .mockResolvedValue({ success: true, data: { updateTime: remoteTime } });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await expect(syncCollection(makeCollection({ metadata: pairedMetadata() }))).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(getFileDetail).toHaveBeenCalledWith({ apiFileId: 'doc' });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('详情命中预筛且名称变化时只改名，不拉正文', async () => {
    await seedCollection({ metadata: pairedMetadata() });
    const getFileDetail = vi.fn().mockResolvedValue({
      success: true,
      data: { updateTime: remoteTime, name: 'Renamed' }
    });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await expect(syncCollection(makeCollection({ metadata: pairedMetadata() }))).resolves.toBe(
      DatasetCollectionSyncResultEnum.success
    );
    expect(mocks.read).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Renamed');
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe(remoteTime);
    expect(stored?.metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]).toBe(sourceKey);
  });

  it('详情命中预筛且名称未变时返回 sameRaw', async () => {
    await seedCollection({ metadata: pairedMetadata() });
    const getFileDetail = vi.fn().mockResolvedValue({
      success: true,
      data: { updateTime: remoteTime, name: 'Doc' }
    });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await expect(syncCollection(makeCollection({ metadata: pairedMetadata() }))).resolves.toBe(
      DatasetCollectionSyncResultEnum.sameRaw
    );
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('useRemoteDetail=false 时不发详情请求，退回正文校验', async () => {
    await seedCollection();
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

describe('syncCollection 预筛命中前校验重训状态', () => {
  const pendingTraining: DatasetCollectionTrainingDTO = {
    status: 'active',
    usageId: ids.tmb,
    revision: 1,
    parse: { status: 'active', retrainSettings: { chunkSize: 500 } }
  };

  it('同名命中时间预筛但存在待执行重训策略时返回 409 且不写入', async () => {
    const metadata = pairedMetadata();
    await seedCollection({ metadata, training: pendingTraining });

    await expect(
      syncCollection(makeCollection({ metadata }), { apiFileUpdateTime: remoteTime })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mocks.read).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Doc');
    expect(stored?.metadata).toEqual(metadata);
    expect(stored?.training?.parse?.retrainSettings).toEqual({ chunkSize: 500 });
  });

  it('改名命中时间预筛但存在待执行重训策略时返回 409 且不写入', async () => {
    const metadata = pairedMetadata();
    await seedCollection({ metadata, training: pendingTraining });
    const getFileDetail = vi.fn().mockResolvedValue({
      success: true,
      data: { updateTime: remoteTime, name: 'Renamed' }
    });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });

    await expect(syncCollection(makeCollection({ metadata }))).rejects.toMatchObject({
      statusCode: 409
    });

    expect(mocks.read).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Doc');
    expect(stored?.metadata).toEqual(metadata);
    expect(stored?.training?.parse?.retrainSettings).toEqual({ chunkSize: 500 });
  });

  it('下载正文期间提交重训时返回 409 且不写入', async () => {
    await seedCollection();
    mocks.read.mockImplementation(async () => {
      await connectionMongo.connection
        .collection('dataset_collections')
        .updateOne(
          { _id: new Types.ObjectId(ids.collection) },
          { $set: { training: pendingTraining } }
        );
      return { title: 'RenamedDuringRace', rawText };
    });

    await expect(
      syncCollection(makeCollection(), { apiFileUpdateTime: remoteTime })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.ensureTraining).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Doc');
    expect(stored?.metadata ?? {}).toEqual({});
    expect(stored?.training?.parse?.retrainSettings).toEqual({ chunkSize: 500 });
  });

  it('下载后快照与同正文写入之间提交重训时返回 409 且不写入', async () => {
    await seedCollection();
    mocks.read.mockResolvedValue({ title: 'Renamed', rawText });
    const repoInstance = resolveRepoInstance(DatasetCollectionRepoToken);
    const originalFindById = repoInstance.findById.bind(repoInstance);
    let findByIdCalls = 0;
    const findByIdSpy = vi.spyOn(repoInstance, 'findById').mockImplementation(async (params) => {
      findByIdCalls += 1;
      const snapshot = await originalFindById(params);
      if (findByIdCalls === 1) {
        await connectionMongo.connection
          .collection('dataset_collections')
          .updateOne(
            { _id: new Types.ObjectId(ids.collection) },
            { $set: { training: pendingTraining } }
          );
      }
      return snapshot;
    });

    try {
      await expect(
        syncCollection(makeCollection(), { apiFileUpdateTime: remoteTime })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(findByIdSpy).toHaveBeenCalledTimes(2);
    } finally {
      findByIdSpy.mockRestore();
    }

    expect(mocks.ensureTraining).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Doc');
    expect(stored?.metadata ?? {}).toEqual({});
    expect(stored?.training?.parse?.retrainSettings).toEqual({ chunkSize: 500 });
  });

  it('重训状态只读取一次最新快照，409 时不拉正文也不写入', async () => {
    const metadata = pairedMetadata();
    await seedCollection({ metadata, training: pendingTraining });
    const findByIdSpy = vi.spyOn(resolveRepoInstance(DatasetCollectionRepoToken), 'findById');

    try {
      await expect(
        syncCollection(makeCollection({ metadata }), { apiFileUpdateTime: remoteTime })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(findByIdSpy).toHaveBeenCalledTimes(1);
    } finally {
      findByIdSpy.mockRestore();
    }

    expect(mocks.read).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Doc');
    expect(stored?.metadata).toEqual(metadata);
    expect(stored?.training?.parse?.retrainSettings).toEqual({ chunkSize: 500 });
  });

  it('预筛命中后在事务复查中发现重训，返回 409 且不改名', async () => {
    const metadata = pairedMetadata();
    await seedCollection({ metadata });
    const staleSnapshot = await readStored();
    if (!staleSnapshot) throw new Error('seed missing');
    await connectionMongo.connection
      .collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(ids.collection) },
        { $set: { training: pendingTraining } }
      );
    const getFileDetail = vi.fn().mockResolvedValue({
      success: true,
      data: { updateTime: remoteTime, name: 'Renamed' }
    });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });
    const repoInstance = resolveRepoInstance(DatasetCollectionRepoToken);
    const originalFindById = repoInstance.findById.bind(repoInstance);
    let findByIdCalls = 0;
    const findByIdSpy = vi.spyOn(repoInstance, 'findById').mockImplementation(async (params) => {
      findByIdCalls += 1;
      if (findByIdCalls === 1) return staleSnapshot;
      return originalFindById(params);
    });

    try {
      await expect(syncCollection(makeCollection({ metadata }))).rejects.toMatchObject({
        statusCode: 409
      });
      expect(findByIdSpy).toHaveBeenCalledTimes(2);
    } finally {
      findByIdSpy.mockRestore();
    }

    expect(mocks.read).not.toHaveBeenCalled();
    const stored = await readStored();
    expect(stored?.name).toBe('Doc');
    expect(stored?.metadata).toEqual(metadata);
    expect(stored?.training?.parse?.retrainSettings).toEqual({ chunkSize: 500 });
  });

  it('预筛命中后在事务复查中不再满足条件，回退正文校验并跳过改名', async () => {
    const metadata = pairedMetadata();
    await seedCollection({ metadata });
    const staleSnapshot = await readStored();
    if (!staleSnapshot) throw new Error('seed missing');
    await connectionMongo.connection
      .collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(ids.collection) },
        { $set: { parseIncomplete: true } }
      );
    const getFileDetail = vi.fn().mockResolvedValue({
      success: true,
      data: { updateTime: remoteTime, name: 'Renamed' }
    });
    mocks.getApiRequest.mockResolvedValue({ getFileDetail });
    const repoInstance = resolveRepoInstance(DatasetCollectionRepoToken);
    const originalFindById = repoInstance.findById.bind(repoInstance);
    let findByIdCalls = 0;
    const findByIdSpy = vi.spyOn(repoInstance, 'findById').mockImplementation(async (params) => {
      findByIdCalls += 1;
      if (findByIdCalls === 1) return staleSnapshot;
      return originalFindById(params);
    });

    try {
      await expect(syncCollection(makeCollection({ metadata }))).resolves.toBe(
        DatasetCollectionSyncResultEnum.success
      );
      expect(findByIdSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      findByIdSpy.mockRestore();
    }

    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.ensureTraining).toHaveBeenCalledTimes(1);
    const stored = await readStored();
    expect(stored?.name).toBe('Doc');
    expect(stored?.metadata).toEqual({});
  });
});
