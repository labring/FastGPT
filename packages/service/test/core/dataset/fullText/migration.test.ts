import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  DataType,
  ErrorCode,
  FunctionType,
  LoadState,
  type BoolResponse,
  type DescribeCollectionResponse,
  type DescribeIndexResponse,
  type FieldSchema,
  type MutationResult,
  type QueryResults,
  type ResStatus
} from '@zilliz/milvus2-sdk-node';

// 被测对象: runFullTextMigration(migration.ts)  等级: 3-High
// provider 由 MIGRATION_VECTOR_TYPE 控制(getVectorType mock 读取),默认 milvus。
// 迁移为旧表 modeldata 纯拷贝:modeldata 存在且有数据 → 拷贝到 modeldata_v2;
// modeldata 缺失/为空(Milvus 数据已不在)→ 报错引导走 rebuildEmbedding。
// 通过 FullTextMigrationService 注入 fake 仓储覆盖全部控制流,并附带真实 MongoDB 并发冲突回归。

const mockClient = {
  query: vi.fn<FullTextMigrationClient['query']>(),
  queryIterator: vi.fn<FullTextMigrationClient['queryIterator']>(),
  upsert: vi.fn<FullTextMigrationClient['upsert']>(),
  dropCollection: vi.fn<FullTextMigrationClient['dropCollection']>(),
  releaseCollection: vi.fn<FullTextMigrationClient['releaseCollection']>(),
  loadCollectionSync: vi.fn<FullTextMigrationClient['loadCollectionSync']>(),
  describeCollection: vi.fn<FullTextMigrationClient['describeCollection']>(),
  describeIndex: vi.fn<FullTextMigrationClient['describeIndex']>(),
  hasCollection: vi.fn<FullTextMigrationClient['hasCollection']>(),
  getLoadState: vi.fn<FullTextMigrationClient['getLoadState']>(),
  flush: vi.fn<FullTextMigrationClient['flush']>(),
  getVersion: vi.fn<FullTextMigrationClient['getVersion']>()
} satisfies FullTextMigrationClient;

const mockFind = vi.hoisted(() => vi.fn());
const mockDataTextDeleteMany = vi.hoisted(() => vi.fn());
const mockLogFindByMigrationId = vi.hoisted(() => vi.fn());
const mockLogFindRunningByEngine = vi.hoisted(() => vi.fn());
const mockLogCreate = vi.hoisted(() => vi.fn());
const mockLogUpdateByMigrationId = vi.hoisted(() => vi.fn());
const mockFailedListByMigrationId = vi.hoisted(() => vi.fn());
const mockFailedUpsertMany = vi.hoisted(() => vi.fn());
const mockFailedDeleteByDataIds = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/core/dataset/data/schema', () => ({
  MongoDatasetData: { find: mockFind }
}));
vi.mock('@fastgpt/service/core/dataset/data/dataTextSchema', () => ({
  MongoDatasetDataText: { deleteMany: mockDataTextDeleteMany }
}));
// 覆盖 test/mocks/common/vector.ts 的全局 constants mock,用真实模块 + MILVUS_ADDRESS stub;
// getVectorType 由 MIGRATION_VECTOR_TYPE 控制(运行时切换 milvus/pg)。
// importOriginal 展开的 orig 里 getDatasetVectorTableName 仍引用原版 getVectorType(与 mock 覆盖解耦),
// 需一并按 provider 覆盖,否则能力探测会指向旧表 modeldata。
vi.mock('@fastgpt/service/common/vectorDB/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@fastgpt/service/common/vectorDB/constants')>();
  return {
    ...orig,
    MILVUS_ADDRESS: 'http://localhost:19530',
    getVectorType: () => (process.env.MIGRATION_VECTOR_TYPE === 'milvus' ? 'milvus' : 'pg'),
    getDatasetVectorTableName: () =>
      process.env.MIGRATION_VECTOR_TYPE === 'milvus' ? 'modeldata_v2' : 'modeldata'
  };
});
// retryFn 重试 3 次(每次 delay 500ms)会使失败路径慢且脆弱;此处 mock 成直通,只保留调用(不重试)。
vi.mock('@fastgpt/global/common/system/utils', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@fastgpt/global/common/system/utils')>();
  return {
    ...orig,
    retryFn: <T>(fn: () => Promise<T>): Promise<T> => fn()
  };
});

import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import type { FullTextMigrationFailedRepository } from '@fastgpt/dal/db/repos/fullTextMigrationFailed/repo.type';
import type { FullTextMigrationLogRepository } from '@fastgpt/dal/db/repos/fullTextMigrationLog/repo.type';
import {
  runFullTextMigration,
  type FullTextMigrationClient
} from '@fastgpt/service/core/dataset/fullText/migration';
import {
  FullTextMigrationService,
  fullTextMigrationService
} from '@fastgpt/service/core/dataset/fullText/service';

const mockLogRepo: FullTextMigrationLogRepository = {
  findByMigrationId: mockLogFindByMigrationId,
  findRunningByEngine: mockLogFindRunningByEngine,
  create: mockLogCreate,
  updateByMigrationId: mockLogUpdateByMigrationId
};
const mockFailedRepo: FullTextMigrationFailedRepository = {
  listByMigrationId: mockFailedListByMigrationId,
  upsertMany: mockFailedUpsertMany,
  deleteByDataIds: mockFailedDeleteByDataIds
};
const migrationService = new FullTextMigrationService({
  logRepo: mockLogRepo,
  failedRepo: mockFailedRepo
});

const originalVectorType = process.env.MIGRATION_VECTOR_TYPE;
const setVectorType = (t: 'milvus' | 'pg') => {
  process.env.MIGRATION_VECTOR_TYPE = t;
};

const makeResStatus = (overrides: Partial<ResStatus> = {}): ResStatus => ({
  extra_info: {},
  error_code: ErrorCode.SUCCESS,
  reason: '',
  retriable: false,
  detail: '',
  ...overrides
});

const makeBoolResponse = (value: boolean): BoolResponse => ({
  status: makeResStatus(),
  value
});

const makeQueryResults = (data: Record<string, unknown>[]): QueryResults => ({
  status: makeResStatus(),
  data
});

const makeMutationResult = (overrides: Partial<MutationResult> = {}): MutationResult => ({
  status: makeResStatus(),
  succ_index: [],
  err_index: [],
  acknowledged: true,
  insert_cnt: '0',
  delete_cnt: '0',
  upsert_cnt: '0',
  timestamp: '0',
  IDs: { int_id: { data: [] } },
  ...overrides
});

const makeFieldSchema = (
  overrides: Partial<FieldSchema> & Pick<FieldSchema, 'name' | 'data_type' | 'dataType'>
): FieldSchema => ({
  type_params: [],
  index_params: [],
  fieldID: '0',
  is_primary_key: false,
  description: '',
  autoID: false,
  state: 'FieldCreated',
  is_function_output: false,
  ...overrides
});

const makeDescribeCollectionResponse = (): DescribeCollectionResponse => ({
  status: makeResStatus(),
  schema: {
    name: 'modeldata_v2',
    description: '',
    enable_dynamic_field: false,
    autoID: false,
    fields: [
      makeFieldSchema({
        name: 'id',
        data_type: 'Int64',
        dataType: DataType.Int64,
        is_primary_key: true
      }),
      makeFieldSchema({
        name: 'text',
        data_type: 'VarChar',
        dataType: DataType.VarChar,
        type_params: [{ key: 'analyzer_params', value: '{}' }]
      }),
      makeFieldSchema({
        name: 'sparse',
        data_type: 'SparseFloatVector',
        dataType: DataType.SparseFloatVector,
        is_function_output: true
      })
    ],
    functions: [
      {
        name: 'text_bm25_emb',
        type: FunctionType.BM25,
        input_field_names: ['text'],
        output_field_names: ['sparse'],
        params: {}
      }
    ],
    struct_array_fields: []
  },
  collectionID: '1',
  collection_name: 'modeldata_v2',
  consistency_level: 'Bounded',
  aliases: [],
  virtual_channel_names: [],
  physical_channel_names: [],
  start_positions: [],
  properties: [],
  created_timestamp: '0',
  created_utc_timestamp: '0',
  shards_num: 1,
  db_name: 'default',
  functions: [],
  update_timestamp_str: '0',
  update_timestamp: 0,
  anns_fields: {},
  scalar_fields: {},
  function_fields: {}
});

const makeDescribeIndexResponse = (): DescribeIndexResponse => ({
  status: makeResStatus(),
  index_descriptions: [
    {
      index_name: 'sparse_BM25',
      indexID: 1,
      field_name: 'sparse',
      params: [{ key: 'metric_type', value: 'BM25' }],
      indexed_rows: '0',
      total_rows: '0',
      state: 'Finished',
      index_state_fail_reason: '',
      pending_index_rows: '0'
    }
  ]
});

// 源读:query 负责 count(*) 与自愈 id in [...] 回读,queryIterator 负责全量遍历
const mockSourceQuery = (rows: Record<string, unknown>[], count?: number) => {
  mockClient.query.mockImplementation(({ output_fields }) => {
    if (output_fields?.includes('count(*)')) {
      return Promise.resolve(makeQueryResults([{ 'count(*)': count ?? rows.length }]));
    }
    return Promise.resolve(makeQueryResults(rows));
  });
};

// queryIterator 返回 SDK 异步迭代器(按主键递增分页);mockIter 构造按批 yield 的 async iterable
const mockIter = (...batches: Record<string, unknown>[][]) => ({
  [Symbol.asyncIterator]: async function* () {
    for (const b of batches) yield b;
  }
});

const mockSourceIterator = (...batches: Record<string, unknown>[][]) => {
  mockClient.queryIterator.mockResolvedValue(mockIter(...batches));
};

beforeEach(() => {
  setVectorType('milvus');
  mockClient.query.mockReset();
  mockClient.queryIterator.mockReset();
  mockClient.upsert.mockReset().mockResolvedValue(makeMutationResult());
  mockClient.dropCollection.mockReset().mockResolvedValue(makeResStatus());
  mockClient.releaseCollection.mockReset().mockResolvedValue(makeResStatus());
  mockClient.loadCollectionSync.mockReset().mockResolvedValue(makeResStatus());
  mockClient.describeCollection.mockReset().mockResolvedValue(makeDescribeCollectionResponse());
  mockClient.describeIndex.mockReset().mockResolvedValue(makeDescribeIndexResponse());
  mockClient.hasCollection.mockReset().mockResolvedValue(makeBoolResponse(true));
  mockClient.getLoadState.mockReset().mockResolvedValue({
    status: makeResStatus(),
    state: LoadState.LoadStateLoaded
  });
  mockClient.flush.mockReset().mockResolvedValue({
    status: makeResStatus(),
    coll_segIDs: {}
  });
  mockClient.getVersion.mockReset().mockResolvedValue({ version: 'v2.5.16' });
  mockFind.mockReset().mockResolvedValue([]);
  mockDataTextDeleteMany.mockReset().mockResolvedValue({ deletedCount: 0 });
  mockLogFindByMigrationId.mockReset().mockResolvedValue(null);
  mockLogFindRunningByEngine.mockReset().mockResolvedValue(null);
  mockLogCreate.mockReset().mockImplementation(async ({ data }) => ({
    _id: createEntityId(),
    ...data
  }));
  mockLogUpdateByMigrationId.mockReset().mockResolvedValue(true);
  mockFailedListByMigrationId.mockReset().mockResolvedValue([]);
  mockFailedUpsertMany.mockReset().mockResolvedValue(undefined);
  mockFailedDeleteByDataIds.mockReset().mockResolvedValue(0);
});

afterEach(() => {
  process.env.MIGRATION_VECTOR_TYPE = originalVectorType;
});

describe('runFullTextMigration', () => {
  // 源行归属字段在 dataset_data 中是 ObjectId,fetchDataDocs 经 ObjectId.isValid 过滤后才会
  // 作为 $in 条件;测试夹具必须用合法 24 位 hex,否则行会被当作非法归属跳过。
  const TEAM_ID = '64b6d2f8a6b3c1d4e5f6a7b1';
  const DATASET_ID = '64b6d2f8a6b3c1d4e5f6a7b2';
  const COLLECTION_ID = '64b6d2f8a6b3c1d4e5f6a7b3';
  const DATA_ID = '68ad85a7463006c963799a05';
  const makeSourceRow = (id: string) => ({
    id,
    vector: [0.1],
    teamId: TEAM_ID,
    datasetId: DATASET_ID,
    collectionId: COLLECTION_ID,
    createTime: 1
  });
  const makeDataDoc = (indexes: any[]) => ({
    _id: DATA_ID,
    teamId: TEAM_ID,
    datasetId: DATASET_ID,
    collectionId: COLLECTION_ID,
    indexes
  });

  // ==================== 引擎守卫 ====================
  it('TC-15.1 rejects non-milvus vector store', async () => {
    setVectorType('pg');
    await expect(
      runFullTextMigration({ batchSize: 500, client: mockClient, migrationService })
    ).rejects.toThrow(/milvus/i);
  });

  // ==================== 旧表缺失/为空 → 引导 rebuildEmbedding ====================
  it('TC-15.20 rejects when old modeldata is missing (Milvus data gone) and hints rebuildEmbedding', async () => {
    mockClient.hasCollection.mockResolvedValue(makeBoolResponse(false));
    await expect(
      runFullTextMigration({ batchSize: 500, client: mockClient, migrationService })
    ).rejects.toThrow(/rebuildEmbedding/);
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
    expect(mockLogCreate).not.toHaveBeenCalled();
  });

  it('TC-15.21 rejects when old modeldata is empty and hints rebuildEmbedding', async () => {
    mockClient.hasCollection.mockResolvedValue(makeBoolResponse(true));
    mockSourceQuery([], 0);
    await expect(
      runFullTextMigration({ batchSize: 500, client: mockClient, migrationService })
    ).rejects.toThrow(/rebuildEmbedding/);
  });

  // ==================== 正常迁移(纯拷贝) ====================
  it('TC-15.2 resumes from log cursor without creating new log and reaches done', async () => {
    // 断点续跑:findByMigrationId 返回 cancelled 日志,从 log.cursor='5' 续跑,不新建日志;
    // 续跑必须续起日志计数,否则最终 processed+skipped 与 sourceCount 对不上
    mockLogFindByMigrationId.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'm1',
      newEngine: 'milvus',
      status: 'cancelled',
      cursor: '5',
      totalCount: 8,
      processedCount: 5,
      skippedCount: 0,
      failedCount: 0
    });
    const remaining = [makeSourceRow('6'), makeSourceRow('7'), makeSourceRow('8')];
    mockSourceQuery(remaining, 8);
    mockSourceIterator(remaining);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '6' }, { dataId: '7' }, { dataId: '8' }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      resumeMigrationId: 'm1',
      client: mockClient,
      migrationService
    });
    expect(mockLogCreate).not.toHaveBeenCalled();
    expect(mockClient.queryIterator).toHaveBeenCalledWith(
      expect.objectContaining({ filter: expect.stringContaining('(id > 5)') })
    );
    expect(res.status).toBe('done');
    expect(res.sourceCount).toBe(8);
    expect(res.processedCount).toBe(8);
  });

  it('TC-15.3 upserts target rows idempotently by PK', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(mockFind).toHaveBeenCalledWith(
      {
        teamId: { $in: [TEAM_ID] },
        datasetId: { $in: [DATASET_ID] },
        collectionId: { $in: [COLLECTION_ID] },
        'indexes.dataId': { $in: ['1'] }
      },
      { _id: 1, teamId: 1, datasetId: 1, collectionId: 1, indexes: 1 }
    );
    expect(mockClient.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        collection_name: 'modeldata_v2',
        data: expect.arrayContaining([expect.objectContaining({ id: 1, text: 'hello' })])
      })
    );
    expect(res.processedCount).toBe(1);
    expect(res.status).toBe('done');
  });

  it('TC-15.4 skips orphan rows without matching dataset_data', async () => {
    mockSourceQuery([makeSourceRow('orphan-1')]);
    mockSourceIterator([makeSourceRow('orphan-1')]);
    mockFind.mockResolvedValue([]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(mockClient.upsert).not.toHaveBeenCalled();
    expect(res.skippedCount).toBe(1);
    expect(res.status).toBe('done');
  });

  it('TC-15.16 imageEmbedding keeps vector but writes empty BM25 text', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([
      makeDataDoc([{ dataId: '1', text: 'https://img.example.com/a.png', type: 'imageEmbedding' }])
    ]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    const upsertData = mockClient.upsert.mock.calls[0]?.[0]?.data?.[0];
    expect(upsertData?.id).toBe(1);
    expect(upsertData?.text).toBe('');
    expect(res.processedCount).toBe(1);
    expect(res.status).toBe('done');
  });

  it('TC-15.8 truncates multi-byte text to VarChar byte limit on upsert', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: '中'.repeat(30000) }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    const upsertData = mockClient.upsert.mock.calls[0]?.[0]?.data?.[0];
    expect(typeof upsertData?.text).toBe('string');
    if (typeof upsertData?.text === 'string') {
      expect(Buffer.byteLength(upsertData.text, 'utf8')).toBeLessThanOrEqual(65535);
      expect(upsertData.text).toBe('中'.repeat(21845)); // 21845*3 = 65535,完整中文字符
    }
    expect(res.processedCount).toBe(1);
  });

  it('TC-15.9 skips source rows with invalid ownership instead of aborting', async () => {
    const validRow = makeSourceRow('1');
    const emptyOwnerRow = {
      id: '2',
      vector: [0.1],
      teamId: '',
      datasetId: '',
      collectionId: '',
      createTime: 1
    };
    mockSourceQuery([validRow, emptyOwnerRow], 2);
    mockSourceIterator([validRow, emptyOwnerRow]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hi' }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(mockFind).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: { $in: [TEAM_ID] } }),
      expect.any(Object)
    );
    expect(res.processedCount).toBe(1);
    expect(res.skippedCount).toBe(1);
    expect(res.status).toBe('done');
  });

  it('TC-15.5 drops modeldata and clears dataset_data_texts when removeOld', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      removeOld: true,
      client: mockClient,
      migrationService
    });
    expect(mockClient.releaseCollection).toHaveBeenCalledWith({ collection_name: 'modeldata' });
    expect(mockClient.dropCollection).toHaveBeenCalledWith({ collection_name: 'modeldata' });
    expect(mockDataTextDeleteMany).toHaveBeenCalledWith({});
    expect(res.status).toBe('done');
  });

  it('TC-15.6 releases modeldata after success without removeOld', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(mockClient.releaseCollection).toHaveBeenCalledWith({ collection_name: 'modeldata' });
    expect(mockClient.dropCollection).not.toHaveBeenCalled();
    expect(mockDataTextDeleteMany).not.toHaveBeenCalled();
    expect(res.status).toBe('done');
  });

  it('TC-15.6a never releases modeldata_v2', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    await runFullTextMigration({ batchSize: 500, client: mockClient, migrationService });
    expect(mockClient.releaseCollection).toHaveBeenCalledWith({ collection_name: 'modeldata' });
    expect(mockClient.releaseCollection).not.toHaveBeenCalledWith({
      collection_name: 'modeldata_v2'
    });
    // 集合已加载:ensureCollectionLoaded 不触发 loadCollectionSync
    expect(mockClient.loadCollectionSync).not.toHaveBeenCalled();
  });

  it('TC-15.17 fails when actual target count is below processed', async () => {
    // 完成条件实际校验目标表数量:modeldata 源 1 行但 modeldata_v2 实际 0 行 → failed(不能只信 processed)
    let countCalls = 0;
    mockClient.query.mockImplementation(({ output_fields }) => {
      if (output_fields?.includes('count(*)')) {
        countCalls++;
        return Promise.resolve(makeQueryResults([{ 'count(*)': countCalls === 1 ? 1 : 0 }]));
      }
      return Promise.resolve(makeQueryResults([]));
    });
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(res.status).toBe('failed');
    expect(res.targetCount).toBe(0);
    expect(res.error).toMatch(/target\(0\) < processed\(1\)/);
  });

  it('TC-15.7 dryRun returns stats without writing', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    const res = await runFullTextMigration({
      batchSize: 500,
      dryRun: true,
      client: mockClient,
      migrationService
    });
    expect(res.status).toBe('dry-run');
    expect(mockClient.upsert).not.toHaveBeenCalled();
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
    expect(mockLogCreate).not.toHaveBeenCalled();
    expect(res.sourceCount).toBe(1);
  });

  it('TC-15.10 self-heals failed rows from failed table at the end', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    // 主循环 upsert 失败一次(落失败表),自愈重试成功
    mockClient.upsert
      .mockRejectedValueOnce(new Error('temporary milvus failure'))
      .mockResolvedValue(makeMutationResult());
    mockFailedListByMigrationId.mockResolvedValue([
      {
        _id: createEntityId(),
        migrationId: 'm1',
        dataId: '1',
        error: 'temporary milvus failure'
      }
    ]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(mockFailedUpsertMany).toHaveBeenCalledWith({
      items: [
        expect.objectContaining({
          dataId: '1',
          error: 'temporary milvus failure'
        })
      ]
    });
    expect(mockFailedDeleteByDataIds).toHaveBeenCalledWith({
      migrationId: expect.any(String),
      dataIds: ['1']
    });
    expect(res.status).toBe('done');
    expect(res.processedCount).toBe(1);
    expect(res.failedCount).toBe(0);
  });

  it('TC-15.11 cancels at batch boundary when the client disconnect signal is set', async () => {
    mockSourceQuery([makeSourceRow('1')], 2);
    mockSourceIterator([makeSourceRow('1')], [makeSourceRow('2')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    mockLogFindRunningByEngine.mockResolvedValueOnce(null);
    let check = 0;
    const signal = {
      get cancelled() {
        return ++check >= 2;
      }
    };
    const res = await runFullTextMigration({
      batchSize: 500,
      signal,
      client: mockClient,
      migrationService
    });
    expect(res.status).toBe('cancelled');
    expect(res.processedCount).toBe(1);
    expect(mockClient.upsert).toHaveBeenCalledTimes(1);
    expect(mockClient.releaseCollection).not.toHaveBeenCalled();
    expect(mockFailedListByMigrationId).not.toHaveBeenCalled();
    expect(mockLogUpdateByMigrationId).toHaveBeenCalledWith({
      migrationId: expect.any(String),
      data: expect.objectContaining({ status: 'cancelled' })
    });
  });

  it('TC-15.12 rejects a new run while another migration is running', async () => {
    mockSourceQuery([], 10);
    mockLogFindRunningByEngine.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'running-1',
      newEngine: 'milvus',
      status: 'running',
      cursor: '',
      totalCount: 10,
      processedCount: 0,
      skippedCount: 0,
      failedCount: 0
    });
    await expect(
      runFullTextMigration({ batchSize: 500, client: mockClient, migrationService })
    ).rejects.toThrow(/already running/);
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
    expect(mockClient.upsert).not.toHaveBeenCalled();
  });

  it('TC-15.13 rejects resuming a log that is still running', async () => {
    mockSourceQuery([], 1);
    mockLogFindByMigrationId.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'm1',
      newEngine: 'milvus',
      status: 'running',
      cursor: '5',
      totalCount: 10,
      processedCount: 5,
      skippedCount: 0,
      failedCount: 0,
      updatedAt: new Date()
    });
    await expect(
      runFullTextMigration({
        batchSize: 500,
        resumeMigrationId: 'm1',
        client: mockClient,
        migrationService
      })
    ).rejects.toThrow(/still running/);
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
  });

  it('TC-15.15 takes over a stale running log left by a server restart', async () => {
    mockLogFindByMigrationId.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'm1',
      newEngine: 'milvus',
      status: 'running',
      cursor: '5',
      totalCount: 8,
      processedCount: 5,
      skippedCount: 0,
      failedCount: 0,
      updatedAt: new Date(Date.now() - 10 * 60 * 1000)
    });
    const remaining = [makeSourceRow('6'), makeSourceRow('7'), makeSourceRow('8')];
    mockSourceQuery(remaining, 8);
    mockSourceIterator(remaining);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '6' }, { dataId: '7' }, { dataId: '8' }])]);
    const res = await runFullTextMigration({
      batchSize: 500,
      resumeMigrationId: 'm1',
      client: mockClient,
      migrationService
    });
    expect(res.status).toBe('done');
    expect(res.processedCount).toBe(8);
    expect(mockClient.queryIterator).toHaveBeenCalledWith(
      expect.objectContaining({ filter: expect.stringContaining('(id > 5)') })
    );
  });

  it('TC-15.15a takes over a legacy running log with missing updatedAt and clears previous error', async () => {
    mockLogFindByMigrationId.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'm-legacy-null-ts',
      newEngine: 'milvus',
      status: 'running',
      cursor: '5',
      totalCount: 6,
      processedCount: 5,
      skippedCount: 0,
      failedCount: 0,
      error: 'old crash',
      updatedAt: undefined
    });
    const remaining = [makeSourceRow('6')];
    mockSourceQuery(remaining, 6);
    mockSourceIterator(remaining);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '6', text: 'ok' }])]);

    const res = await runFullTextMigration({
      batchSize: 500,
      resumeMigrationId: 'm-legacy-null-ts',
      client: mockClient,
      migrationService
    });
    expect(res.status).toBe('done');
    expect(res.processedCount).toBe(6);
    expect(mockLogUpdateByMigrationId).toHaveBeenNthCalledWith(1, {
      migrationId: 'm-legacy-null-ts',
      data: expect.objectContaining({ status: 'running', error: null }),
      expected: { status: 'running', updatedAt: null }
    });
    expect(mockLogUpdateByMigrationId).toHaveBeenLastCalledWith({
      migrationId: 'm-legacy-null-ts',
      data: expect.objectContaining({ status: 'done', error: null })
    });
  });

  it('TC-15.7a dryRun with resumeMigrationId validates without mutating the failed/cancelled log', async () => {
    mockLogFindByMigrationId.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'm-dry-resume',
      newEngine: 'milvus',
      status: 'failed',
      cursor: '5',
      totalCount: 8,
      processedCount: 5,
      skippedCount: 0,
      failedCount: 1,
      error: 'previous error'
    });
    mockSourceQuery([makeSourceRow('6')], 8);

    const res = await runFullTextMigration({
      batchSize: 500,
      dryRun: true,
      resumeMigrationId: 'm-dry-resume',
      client: mockClient,
      migrationService
    });
    expect(res.status).toBe('dry-run');
    expect(mockLogUpdateByMigrationId).not.toHaveBeenCalled();
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
  });

  // ==================== upsert 状态拆分(Fix 2) ====================
  it('TC-15.18 treats non-SUCCESS upsert status as a failed batch', async () => {
    mockSourceQuery([makeSourceRow('1')]);
    mockSourceIterator([makeSourceRow('1')]);
    mockFind.mockResolvedValue([makeDataDoc([{ dataId: '1', text: 'hello' }])]);
    // 服务端错误不 reject:upsert resolve 但 status.error_code != Success → 整批失败落失败表
    mockClient.upsert.mockResolvedValue(
      makeMutationResult({
        status: makeResStatus({ error_code: ErrorCode.UnexpectedError, reason: 'OOM' })
      })
    );
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(res.processedCount).toBe(0);
    expect(res.failedCount).toBe(1);
    expect(res.status).toBe('failed');
    expect(mockFailedUpsertMany).toHaveBeenCalled();
  });

  it('TC-15.19 splits partial upsert failures by err_index', async () => {
    mockSourceQuery([makeSourceRow('1'), makeSourceRow('2')]);
    mockSourceIterator([makeSourceRow('1'), makeSourceRow('2')]);
    mockFind.mockResolvedValue([
      makeDataDoc([
        { dataId: '1', text: 'hello' },
        { dataId: '2', text: 'world' }
      ])
    ]);
    // 主循环:行 2 部分失败(err_index=[1])→ 计 failed 并落失败表;自愈重试成功
    mockClient.upsert
      .mockResolvedValueOnce(makeMutationResult({ succ_index: [0], err_index: [1] }))
      .mockResolvedValue(makeMutationResult());
    mockFailedListByMigrationId.mockResolvedValue([
      { _id: createEntityId(), migrationId: 'm1', dataId: '2', error: 'batch fail' }
    ]);
    const res = await runFullTextMigration({
      batchSize: 500,
      client: mockClient,
      migrationService
    });
    expect(res.processedCount).toBe(2);
    expect(res.failedCount).toBe(0);
    expect(res.status).toBe('done');
    expect(mockFailedUpsertMany).toHaveBeenCalled();
    expect(mockFailedDeleteByDataIds).toHaveBeenCalledWith({
      migrationId: expect.any(String),
      dataIds: ['2']
    });
  });

  // ==================== 并发防护索引兜底(Fix 3) ====================
  it('TC-15.22 rejects duplicate running log on create via DbUniqueConflictError (TOCTOU backstop)', async () => {
    mockSourceQuery([], 10);
    mockLogFindRunningByEngine.mockResolvedValueOnce(null).mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'running-1',
      newEngine: 'milvus',
      status: 'running',
      cursor: '',
      totalCount: 10,
      processedCount: 0,
      skippedCount: 0,
      failedCount: 0
    });
    mockLogCreate.mockRejectedValue(
      new DbUniqueConflictError({ table: 'full_text_migration_logs' })
    );
    await expect(
      runFullTextMigration({ batchSize: 500, client: mockClient, migrationService })
    ).rejects.toThrow(/Migration already running \(running-1\)/);
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
    expect(mockClient.upsert).not.toHaveBeenCalled();
  });

  it('TC-15.23 rejects concurrent resume to running via DbUniqueConflictError', async () => {
    mockSourceQuery([], 10);
    mockLogFindByMigrationId.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'm-resume',
      newEngine: 'milvus',
      status: 'cancelled',
      cursor: '5',
      totalCount: 10,
      processedCount: 5,
      skippedCount: 0,
      failedCount: 0
    });
    mockLogUpdateByMigrationId.mockRejectedValueOnce(
      new DbUniqueConflictError({ table: 'full_text_migration_logs' })
    );
    mockLogFindRunningByEngine.mockResolvedValue({
      _id: createEntityId(),
      migrationId: 'running-other',
      newEngine: 'milvus',
      status: 'running',
      cursor: '',
      totalCount: 10,
      processedCount: 0,
      skippedCount: 0,
      failedCount: 0
    });

    await expect(
      runFullTextMigration({
        batchSize: 500,
        resumeMigrationId: 'm-resume',
        client: mockClient,
        migrationService
      })
    ).rejects.toThrow(/Migration already running \(running-other\)/);
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
  });

  it('TC-15.24 catches real MongoDB partial unique index E11000 conflict through default fullTextMigrationService', async () => {
    mockSourceQuery([], 10);
    await fullTextMigrationService.createLog({
      data: {
        migrationId: 'real-running-1',
        newEngine: 'milvus',
        status: 'running',
        totalCount: 10
      }
    });

    // 模拟 findRunningLog 预检与 createLog 之间的并发 TOCTOU 窗口：首次返回 null，
    // 随后真实写入 MongoDB 命中部分唯一索引 `newEngine_1_status_running` -> DbUniqueConflictError -> 明确并发拒绝。
    const findRunningSpy = vi
      .spyOn(fullTextMigrationService, 'findRunningLog')
      .mockResolvedValueOnce(null);
    try {
      await expect(runFullTextMigration({ batchSize: 500, client: mockClient })).rejects.toThrow(
        /Migration already running \(real-running-1\)/
      );
    } finally {
      findRunningSpy.mockRestore();
    }
    expect(mockClient.queryIterator).not.toHaveBeenCalled();
    expect(mockClient.upsert).not.toHaveBeenCalled();
  });

  it('TC-15.25 allows only one concurrent resumeRun to claim a legacy running log with missing updatedAt on real MongoDB', async () => {
    const { connectionMongo, Types } = await import('@fastgpt/service/common/mongo');
    const db = connectionMongo.connection.db!;
    await db.collection('full_text_migration_logs').insertOne({
      _id: new Types.ObjectId(),
      migrationId: 'real-legacy-missing-updated-at',
      newEngine: 'milvus',
      status: 'running',
      cursor: '12',
      totalCount: 100,
      processedCount: 12,
      skippedCount: 0,
      failedCount: 0
    });

    const results = await Promise.allSettled([
      fullTextMigrationService.resumeRun({
        migrationId: 'real-legacy-missing-updated-at',
        newEngine: 'milvus',
        staleMs: 5 * 60 * 1000
      }),
      fullTextMigrationService.resumeRun({
        migrationId: 'real-legacy-missing-updated-at',
        newEngine: 'milvus',
        staleMs: 5 * 60 * 1000
      })
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toMatch(/already claimed|still running/);
  });
});
