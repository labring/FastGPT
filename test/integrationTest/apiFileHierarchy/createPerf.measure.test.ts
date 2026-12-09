/**
 * 在真实内存 Mongo 上测量 API 文件集合和文档训练账单的批量创建耗时。
 *
 * 创建路径测量仅在 MEASURE_CREATE_PERF=1 时执行。
 * 被替换的**非测量对象**只有三类：
 * - provider（getApiDatasetRequest）：真实延迟不可控，遍历段只计 listFiles 调用次数
 * - 知识库模型解析（dataset/model）：纯内存查表，非 I/O
 * - checkDatasetIndexLimit：套餐初始化依赖全局配置无法在测试环境走通；
 *   它内部那次团队订阅查询由 measurePrimitives 单独微测量后补齐
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => {
  const deepProxy: any = new Proxy(function () {}, { get: () => deepProxy });
  const logged: Record<string, any>[] = [];
  const logger: any = {
    info: (message: string, payload: Record<string, any>) => logged.push({ message, ...payload }),
    warn: () => {},
    error: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger
  };
  return {
    listFiles: vi.fn(),
    listFilesCalls: 0,
    logged,
    deepProxy,
    logger
  };
});

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: any) => handler }));

vi.mock('@fastgpt/service/common/logger', () => ({
  LogCategories: mockState.deepProxy,
  getLogger: () => mockState.logger,
  configureLogger: vi.fn(),
  disposeLogger: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // getTeamModelHandle 要读模型目录（依赖全局配置），测量无关，直接给定句柄
  getTeamModelHandle: async () => ({
    getModelData: (_ref: unknown, options?: { type?: string; vision?: boolean }) => {
      if (options?.vision) return undefined;
      if (options?.type === 'embedding') {
        return {
          modelId: 'measure-embedding-model',
          model: 'measure-embedding-model',
          config: { defaultToken: 100, maxToken: 100, weight: 0 }
        };
      }
      return {
        modelId: 'measure-agent-model',
        model: 'measure-agent-model',
        maxToken: 8000,
        config: { maxContext: 8000, maxResponse: 1000 }
      };
    }
  })
}));

vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkDatasetIndexLimit: vi.fn(),
  checkTeamDatasetLimit: vi.fn(),
  checkTeamDatasetSyncPermission: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/apiDataset', () => ({
  getApiDatasetRequest: vi.fn(async () => ({
    listFiles: mockState.listFiles,
    getFileContent: vi.fn(),
    getFileRawId: (apiFileId: string) => apiFileId
  }))
}));

// 覆盖 test/mocks 里的全局替身，恢复真实事务（内存副本集支持事务）
vi.mock('@fastgpt/service/common/mongo/sessionRun', async (importOriginal) => ({
  ...(await importOriginal<object>())
}));

import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { findResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { createApiDatasetCollection } from '@fastgpt/service/core/dataset/apiDataset/service';
import { createRemoteTree, generateRemoteTree } from '@test/fixtures/apiDataset/tree';

/**
 * 已知会被真实路径调用的落库算子，用来实证「每次写入带多少行」。
 * file 与 folder 路径都用 insertMany，并分别统计实际批次数。
 */
const opCounts = { collectionCreate: 0, collectionInsertMany: 0, usageInsertMany: 0 };

const originalCollectionCreate = MongoDatasetCollection.create.bind(MongoDatasetCollection);
const originalCollectionInsertMany = MongoDatasetCollection.insertMany.bind(MongoDatasetCollection);

/** 4 层结构：根目录 -> L1 -> L2 -> L3 -> 文件 */
type Shape = { l1: number; l2: number; l3: number; filesPerLeaf: number };

const serverItem = (id: string, type: 'file' | 'folder') => ({
  id,
  rawId: id,
  name: id,
  type,
  hasChild: type === 'folder'
});

const runCreate = async (shape: Shape) => {
  const tree = createRemoteTree(
    generateRemoteTree({
      folderCounts: [shape.l1, shape.l2, shape.l3],
      filesPerLeaf: shape.filesPerLeaf,
      rootKey: 'ROOT'
    })
  );
  mockState.listFilesCalls = 0;
  mockState.logged.length = 0;
  opCounts.collectionCreate = 0;
  opCounts.collectionInsertMany = 0;
  opCounts.usageInsertMany = 0;
  mockState.listFiles.mockImplementation(async ({ parentId }: any) => {
    mockState.listFilesCalls++;
    return (tree.children.get(parentId ?? 'ROOT') ?? []).map((node) =>
      serverItem(node.key, node.type === 'folder' ? 'folder' : 'file')
    );
  });

  const teamId = String(new Types.ObjectId());
  const tmbId = String(new Types.ObjectId());
  // 创建路径会在事务内锁定权限开关，测量输入必须是真实存在的知识库。
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId,
      tmbId,
      name: 'Creation measurement',
      type: DatasetTypeEnum.apiDataset,
      apiDatasetServer: { apiServer: { baseUrl: 'https://measure.local', basePath: 'ROOT' } },
      collectionPermissionEnabled: process.env.MEASURE_COLLECTION_PERMISSION_ENABLED === '1',
      chunkSettings: {}
    }
  });
  const startedAt = Date.now();
  const result = await createApiDatasetCollection({
    datasetId: String(dataset._id),
    apiFiles: [],
    syncAll: true,
    parentId: undefined,
    customPdfParse: false,
    trainingType: 'chunk',
    teamId,
    tmbId,
    dataset: { ...dataset, permission: { hasManagePer: true } } as any
  } as any);
  const wallMs = Date.now() - startedAt;

  const files = shape.l1 * shape.l2 * shape.l3 * shape.filesPerLeaf;
  const folders = tree.nodes.filter((node) => node.type === 'folder' && node.key !== 'ROOT').length;

  // 耗时之外验证实际提交：正文和目录均落库，每篇正文绑定待解析轮次和独立账单。
  expect(result).toEqual({ successCount: files + folders, failedCount: 0 });
  const collections = await MongoDatasetCollection.find({ datasetId: dataset._id })
    .select('_id type parentId apiFileId training')
    .lean();
  expect(collections).toHaveLength(files + folders);
  expect(new Set(collections.map((item) => item.apiFileId)).size).toBe(collections.length);
  const byId = new Map(collections.map((item) => [String(item._id), item]));
  const bodies = collections.filter((item) => item.type === DatasetCollectionTypeEnum.apiFile);
  expect(bodies).toHaveLength(files);
  for (const item of collections) {
    const remoteParent = tree.byKey.get(item.apiFileId!)?.parent;
    if (item.parentId) {
      const parent = byId.get(String(item.parentId));
      expect(parent?.type).toBe(DatasetCollectionTypeEnum.folder);
      expect(parent?.apiFileId).toBe(remoteParent);
    } else expect(remoteParent).toBe('ROOT');
  }
  const bills =
    (await connectionMongo.connection.db
      ?.collection('usages')
      .find(
        { teamId: new Types.ObjectId(teamId), trainingCollectionId: { $exists: true } },
        { projection: { _id: 1, trainingCollectionId: 1 } }
      )
      .toArray()) ?? [];
  expect(bills).toHaveLength(files);
  const billsByCollection = new Map(
    bills.map((bill) => [String(bill.trainingCollectionId), String(bill._id)])
  );
  for (const { _id, training } of bodies) {
    expect(training).toMatchObject({
      status: 'active',
      usageId: expect.any(String),
      parse: { status: 'active' }
    });
    expect(training?.usageId).toBe(billsByCollection.get(String(_id)));
  }
  const permissions = await findResourcePermissionDocs({
    teamId,
    resourceType: PerResourceTypeEnum.collection
  });
  if (dataset.collectionPermissionEnabled) {
    expect(permissions).toHaveLength(collections.length);
    expect(
      permissions.every((item) => String(item.tmbId) === tmbId && item.permission === OwnerRoleVal)
    ).toBe(true);
    expect(new Set(permissions.map((item) => String(item.resourceId)))).toEqual(
      new Set(byId.keys())
    );
  } else expect(permissions).toEqual([]);

  return {
    files,
    folders,
    wallMs,
    perFileMs: Number((wallMs / files).toFixed(2)),
    result,
    collectionPermissionEnabled: dataset.collectionPermissionEnabled,
    listFilesCalls: mockState.listFilesCalls,
    opCounts: { ...opCounts },
    phase:
      mockState.logged.find((item) => item.message === 'Create api file collection completed') ??
      null
  };
};

/** 微测量：非事务单次 Mongo 往返（用于补齐被 mock 掉的 checkDatasetIndexLimit 内部那次 find） */
const measurePrimitives = async () => {
  const teamId = new Types.ObjectId().toHexString();
  const teamSubRepo = injectRepo(TeamSubscriptionRepoToken);
  const rounds = 200;
  const warmupRounds = 50;

  // 预热：首次访问该 collection 会触发建索引/连接，计入平均值会让单次往返虚高
  for (let i = 0; i < warmupRounds; i++) {
    await teamSubRepo.listByTeam({ teamId });
  }

  const startedAt = Date.now();
  for (let i = 0; i < rounds; i++) {
    await teamSubRepo.listByTeam({ teamId });
  }
  const totalMs = Date.now() - startedAt;

  return { rounds, totalMs, perOpMs: Number((totalMs / rounds).toFixed(3)) };
};

const shapeFromEnv = (): Shape => ({
  l1: Number(process.env.MEASURE_L1 ?? 2),
  l2: Number(process.env.MEASURE_L2 ?? 3),
  l3: Number(process.env.MEASURE_L3 ?? 5),
  filesPerLeaf: Number(process.env.MEASURE_FILES_PER_LEAF ?? 20)
});

describe.runIf(process.env.MEASURE_CREATE_PERF === '1')('创建路径耗时测量', () => {
  beforeAll(() => {
    const originalNativeInsertMany = connectionMongo.mongo.Collection.prototype.insertMany;
    vi.spyOn(MongoDatasetCollection, 'create').mockImplementation(((...args: any[]) => {
      opCounts.collectionCreate++;
      return (originalCollectionCreate as any)(...args);
    }) as any);
    vi.spyOn(MongoDatasetCollection, 'insertMany').mockImplementation(((...args: any[]) => {
      opCounts.collectionInsertMany++;
      return (originalCollectionInsertMany as any)(...args);
    }) as any);
    // 在 Mongo 原生集合 insertMany 上按目标集合统计真实分片写入批次（DAL 每 500 条执行一次物理写入）。
    vi.spyOn(connectionMongo.mongo.Collection.prototype, 'insertMany').mockImplementation(function (
      this: InstanceType<typeof connectionMongo.mongo.Collection>,
      ...args: Parameters<typeof originalNativeInsertMany>
    ) {
      if (this.collectionName === 'usages') {
        opCounts.usageInsertMany++;
      }
      return originalNativeInsertMany.apply(this, args);
    });
  });

  it('输出分段耗时与算子数', async () => {
    const shape = shapeFromEnv();
    const primitives = await measurePrimitives();
    const run = await runCreate(shape);

    expect(run.opCounts.usageInsertMany > 0).toBe(run.files > 0);

    // 每次测量输出一行，便于对比不同规模
    console.log(
      '\n[MEASURE] ' +
        JSON.stringify(
          {
            shape,
            files: run.files,
            folders: run.folders,
            wallMs: run.wallMs,
            perFileMs: run.perFileMs,
            listFilesCalls: run.listFilesCalls,
            result: run.result,
            collectionPermissionEnabled: run.collectionPermissionEnabled,
            opCounts: run.opCounts,
            phase: run.phase,
            primitives
          },
          null,
          2
        )
    );
  }, 900000);
});
