import { describe, expect, it, vi, beforeEach } from 'vitest';

/**
 * provider 恒为 milvus:init 只创建 modeldata_v2,版本门禁 + 能力探测为硬要求。
 * 不再有 engine=mongo 分支。
 */
const mockCreateCollection = vi.fn();
const mockHasCollection = vi.fn();
const mockGetLoadState = vi.fn();
const mockLoadCollectionSync = vi.fn();
const mockDescribeCollection = vi.fn();
const mockDescribeIndex = vi.fn();
const mockGetVersion = vi.fn();
const mockInsert = vi.fn();
const mockDelete = vi.fn();
const mockSearch = vi.fn();
const mockQuery = vi.fn();

/**
 * 注:计划原样使用 vi.fn(() => ({...})),vitest 4 中 new 一个带箭头函数实现的 mock 会抛
 * "not a constructor";改用可构造 class 提供相同的 client 桩与常量。
 * 各 mock 方法在 beforeEach 重置,实例字段 listDatabases 始终返回 fastgpt db,跳过 createDatabase。
 */
vi.mock('@zilliz/milvus2-sdk-node', () => ({
  DataType: { Int64: 5, FloatVector: 101, VarChar: 21, SparseFloatVector: 104 },
  LoadState: { LoadStateNotExist: 'LoadStateNotExist', LoadStateNotLoad: 'LoadStateNotLoad' },
  FunctionType: { BM25: 'BM25' },
  ErrorCode: { SUCCESS: 'Success' },
  ConsistencyLevelEnum: { Strong: 'Strong' },
  MilvusClient: class {
    connectPromise = Promise.resolve();
    listDatabases = vi.fn(async () => ({ db_names: ['fastgpt'] }));
    useDatabase = vi.fn();
    createDatabase = vi.fn();
    hasCollection = mockHasCollection;
    createCollection = mockCreateCollection;
    getLoadState = mockGetLoadState;
    loadCollectionSync = mockLoadCollectionSync;
    describeCollection = mockDescribeCollection;
    describeIndex = mockDescribeIndex;
    getVersion = mockGetVersion;
    insert = mockInsert;
    delete = mockDelete;
    search = mockSearch;
    query = mockQuery;
  }
}));

// 覆盖 constants:注入 MILVUS_ADDRESS(避免 getClient reject);provider 恒为 milvus
vi.mock('@fastgpt/service/common/vectorDB/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@fastgpt/service/common/vectorDB/constants')>();
  return {
    ...orig,
    MILVUS_ADDRESS: 'http://localhost:19530',
    getVectorType: () => 'milvus' as const,
    getDatasetVectorTableName: () => 'modeldata_v2'
  };
});

// 全局 test/mocks/common/vector.ts 会 mock MilvusCtrl,此处 unmock 拿真实实现(同 index.integration.test.ts)
vi.unmock('@fastgpt/service/common/vectorDB/milvus');

import { MilvusCtrl } from '@fastgpt/service/common/vectorDB/milvus/index';

beforeEach(() => {
  vi.resetModules();
  mockCreateCollection.mockReset();
  mockHasCollection.mockReset().mockResolvedValue({ value: false });
  mockGetLoadState.mockReset().mockResolvedValue({ state: 'LoadStateNotLoad' });
  mockLoadCollectionSync.mockReset();
  mockDescribeCollection.mockReset().mockResolvedValue({
    schema: {
      fields: [
        { name: 'id' },
        { name: 'text', type_params: [{ key: 'analyzer_params', value: '{}' }] },
        { name: 'sparse' }
      ],
      functions: [
        {
          name: 'text_bm25_emb',
          type: 'BM25',
          input_field_names: ['text'],
          output_field_names: ['sparse']
        }
      ]
    }
  });
  mockDescribeIndex.mockReset().mockResolvedValue({
    index_descriptions: [{ field_name: 'sparse', params: [{ key: 'metric_type', value: 'BM25' }] }]
  });
  mockGetVersion.mockReset().mockResolvedValue({ version: 'v2.5.16' });
  mockInsert.mockReset().mockResolvedValue({
    status: { error_code: 'Success' },
    IDs: { str_id: { data: ['1'] } }
  });
  mockDelete.mockReset().mockResolvedValue({ status: { error_code: 'Success' } });
  mockSearch.mockReset().mockResolvedValue({ results: [] });
  mockQuery.mockReset().mockResolvedValue({ data: [] });
});

describe('MilvusCtrl', () => {
  // 被测函数: MilvusCtrl.init  等级: 3-High
  // (正常场景) hasCollection=false + 版本通过, 期望: 只创建 modeldata_v2(1 次), 含 functions/text/sparse
  it('TC-8.1 init creates only modeldata_v2 with BM25 function', async () => {
    const ctrl = new MilvusCtrl();
    await ctrl.init();
    expect(mockCreateCollection).toHaveBeenCalledTimes(1);
    const v2 = mockCreateCollection.mock.calls[0][0];
    expect(v2.collection_name).toBe('modeldata_v2');
    expect(v2.functions).toHaveLength(1);
    expect(v2.fields.map((f: any) => f.name)).toContain('sparse');
    expect(v2.index_params).toContainEqual(
      expect.objectContaining({
        field_name: 'vector',
        index_type: 'HNSW',
        params: { efConstruction: 256, M: 32 }
      })
    );
  });

  // 被测函数: MilvusCtrl.init  等级: 3-High
  // (异常场景) describeCollection 缺 sparse/text 字段, 期望: 能力探测抛 /full-text unsupported/
  it('TC-8.2 init probes capability and throws on missing sparse', async () => {
    mockDescribeCollection.mockResolvedValue({
      schema: { fields: [{ name: 'id' }] }
    });
    const ctrl = new MilvusCtrl();
    await expect(ctrl.init()).rejects.toThrow(/full-text unsupported/);
  });

  // 被测函数: MilvusCtrl.init  等级: 3-High
  // (异常场景) 版本低于 2.5.16, 期望: init 抛版本错误,且未创建任何集合(版本门禁在 ensureCollection 之前)
  it('TC-8.11 init rejects Milvus version below 2.5.16', async () => {
    mockGetVersion.mockResolvedValue({ version: 'v2.4.3' });
    const ctrl = new MilvusCtrl();
    await expect(ctrl.init()).rejects.toThrow(/Milvus version v2\.4\.3 is not supported/);
    expect(mockCreateCollection).not.toHaveBeenCalled();
  });

  // 被测函数: MilvusCtrl.init  等级: 3-High
  // (异常场景) 版本 2.5.0 满足 major/minor 但低于 2.5.16, 期望: 补丁级门禁拒绝(不能只比 major/minor)
  it('TC-8.11b init rejects Milvus v2.5.0 below the 2.5.16 patch gate', async () => {
    mockGetVersion.mockResolvedValue({ version: 'v2.5.0' });
    const ctrl = new MilvusCtrl();
    await expect(ctrl.init()).rejects.toThrow(/Milvus version v2\.5\.0 is not supported/);
    expect(mockCreateCollection).not.toHaveBeenCalled();
  });

  // 被测函数: MilvusCtrl.init  等级: 3-High
  // (异常场景) 版本无法解析, 期望: init 抛错终止启动
  it('TC-8.12 init rejects unparseable Milvus version', async () => {
    mockGetVersion.mockResolvedValue({ version: 'garbage' });
    const ctrl = new MilvusCtrl();
    await expect(ctrl.init()).rejects.toThrow(/Unable to parse Milvus version/);
    expect(mockCreateCollection).not.toHaveBeenCalled();
  });

  // 被测函数: MilvusCtrl.init  等级: 3-High
  // (异常场景) getVersion 请求失败, 期望: init 抛错终止启动
  it('TC-8.13 init rejects when getVersion fails', async () => {
    mockGetVersion.mockRejectedValue(new Error('connection refused'));
    const ctrl = new MilvusCtrl();
    await expect(ctrl.init()).rejects.toThrow(/Failed to get Milvus version/);
  });

  // 被测函数: MilvusCtrl.init  等级: 3-High
  // (异常场景) modeldata_v2 createCollection 抛错, 期望: init 抛错(创建/加载为硬要求,无 best-effort)
  it('TC-8.9 init hard-fails on modeldata_v2 create failure', async () => {
    mockCreateCollection.mockRejectedValueOnce(new Error('v2 create failed'));
    const ctrl = new MilvusCtrl();
    await expect(ctrl.init()).rejects.toThrow('v2 create failed');
  });

  // 被测函数: MilvusCtrl.insert  等级: 3-High
  // (正常场景) 带 texts, 期望: client.insert 收到 modeldata_v2、text 字段、id 为 Number(Int64)
  it('TC-8.3 insert carries text into modeldata_v2', async () => {
    const ctrl = new MilvusCtrl();
    const beforeInsert = vi.fn(async () => {});
    await ctrl.insert(
      {
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        vectors: [[0.1], [0.2]],
        texts: ['hello', 'world']
      },
      beforeInsert
    );
    expect(beforeInsert).toHaveBeenCalledOnce();
    expect(beforeInsert).toHaveBeenCalledBefore(mockInsert);
    const arg = mockInsert.mock.calls[0][0];
    expect(arg.collection_name).toBe('modeldata_v2');
    expect(arg.data[0]).toMatchObject({
      text: 'hello'
    });
    expect(typeof arg.data[0].id).toBe('number');
  });

  // 被测函数: MilvusCtrl.insert  等级: 3-High
  // (异常场景) texts 与 vectors 长度不一致, 期望: 拒绝(避免向量/文本错位)
  it('TC-8.14 insert rejects texts/vectors length mismatch', async () => {
    const ctrl = new MilvusCtrl();
    await expect(
      ctrl.insert({
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        vectors: [[0.1], [0.2]],
        texts: ['hello']
      })
    ).rejects.toThrow(/texts length \(1\) does not match vectors length \(2\)/);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  // 被测函数: MilvusCtrl.insert  等级: 3-High
  // (异常场景) texts 为 undefined, 期望: 拒绝(Milvus 单表方案的 text 是 BM25 输入,不允许缺省)
  it('TC-8.15 insert rejects missing texts', async () => {
    const ctrl = new MilvusCtrl();
    await expect(
      ctrl.insert({
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        vectors: [[0.1]]
      })
    ).rejects.toThrow(/Milvus insert requires texts/);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  // 被测函数: MilvusCtrl.insert  等级: 3-High
  // (异常场景) 服务端以 status.error_code 表达失败(SDK 不 reject), 期望: 抛错而非读 IDs
  it('TC-8.16 insert rejects non-Success status', async () => {
    mockInsert.mockResolvedValue({
      status: { error_code: 'UnexpectedError', reason: 'OOM' },
      IDs: { str_id: { data: ['1'] } }
    });
    const ctrl = new MilvusCtrl();
    await expect(
      ctrl.insert({
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        vectors: [[0.1]],
        texts: ['hello']
      })
    ).rejects.toThrow(/Milvus insert rejected 1\/1 rows: OOM/);
  });

  // 被测函数: MilvusCtrl.insert  等级: 3-High
  // (异常场景) err_index 部分失败, 期望: 抛错而非返回与原输入错位的 IDs 子集(实时写入经 retryFn 包装)
  it('TC-8.17 insert rejects partial err_index', async () => {
    mockInsert.mockResolvedValue({
      status: { error_code: 'Success' },
      err_index: [1],
      IDs: { int_id: { data: [100] } }
    });
    const ctrl = new MilvusCtrl();
    await expect(
      ctrl.insert({
        teamId: 't',
        datasetId: 'd',
        collectionId: 'c',
        vectors: [[0.1], [0.2]],
        texts: ['a', 'b']
      })
    ).rejects.toThrow(/Milvus insert rejected 1\/2 rows/);
  });

  // 被测函数: MilvusCtrl.insert  等级: 3-High
  // (异常场景) 中文长文本(字节数超 VarChar 上限), 期望: text 按 UTF-8 字节截断后写入,
  // 字节数 ≤ 65535(不能用 JS 字符长度,中文 3 字节/字符)
  it('TC-8.10 insert truncates over-long multi-byte text to VarChar byte limit', async () => {
    const ctrl = new MilvusCtrl();
    await ctrl.insert({
      teamId: 't',
      datasetId: 'd',
      collectionId: 'c',
      vectors: [[0.1]],
      texts: ['中'.repeat(30000)] // 90000 字节 > 65535
    });
    const arg = mockInsert.mock.calls[0][0];
    expect(Buffer.byteLength(arg.data[0].text, 'utf8')).toBeLessThanOrEqual(65535);
    expect(arg.data[0].text).toBe('中'.repeat(21845)); // 21845*3 = 65535,完整中文字符
  });

  // 被测函数: MilvusCtrl.delete  等级: 3-High
  // (正常场景) idList, 期望: filter 含 (id in [1,2])(Int64 不加引号)
  it('TC-8.4 delete keeps numeric ids', async () => {
    const ctrl = new MilvusCtrl();
    await ctrl.delete({ teamId: 't', idList: ['1', '2'] });
    const arg = mockDelete.mock.calls[0][0];
    expect(arg.filter).toContain('(id in [1,2])');
  });

  // 被测函数: MilvusCtrl.delete  等级: 3-High
  // (正常场景) 单 id, 期望: filter 含 (id==1)(数字写法不加引号), 目标集合为 modeldata_v2
  it('TC-8.5 delete keeps numeric ids and targets modeldata_v2', async () => {
    const ctrl = new MilvusCtrl();
    await ctrl.delete({ teamId: 't', id: '1' });
    const arg = mockDelete.mock.calls[0][0];
    expect(arg.collection_name).toBe('modeldata_v2');
    expect(arg.filter).toContain('(id==1)');
  });

  // 被测函数: MilvusCtrl.delete  等级: 3-High
  // (异常场景) delete 服务端失败(SDK 不 reject), 期望: 抛错而非静默返回
  it('TC-8.18 delete rejects non-Success status', async () => {
    mockDelete.mockResolvedValue({ status: { error_code: 'UnexpectedError', reason: 'down' } });
    const ctrl = new MilvusCtrl();
    await expect(ctrl.delete({ teamId: 't', id: '1' })).rejects.toThrow(
      /Milvus delete failed: down/
    );
  });

  // 被测函数: MilvusCtrl.embRecall  等级: 3-High
  // (正常场景) 期望: SDK 2.6 的 client.search 使用 data: [vector](非 vector 字段)
  it.each([
    { hnswEfSearch: 200, limit: 10 },
    { hnswEfSearch: 100, limit: 10 },
    { hnswEfSearch: 400, limit: 10 },
    { hnswEfSearch: 100, limit: 300 }
  ])(
    'TC-8.6 embRecall uses SDK 2.6 data and HNSW search parameters: %j',
    async ({ hnswEfSearch, limit }) => {
      const ctrl = new MilvusCtrl();
      await ctrl.embRecall({
        teamId: 't',
        datasetIds: ['d'],
        vector: [0.1, 0.2],
        limit,
        hnswEfSearch,
        forbidCollectionIdList: []
      });
      const arg = mockSearch.mock.calls[0][0];
      expect(arg.data).toEqual([[0.1, 0.2]]);
      expect(arg.params).toEqual({ ef: hnswEfSearch });
      // 单表有 dense vector + sparse 两个 ANN 字段:anns_field 必须显式指 dense,SDK 缺省取 schema 第一个
      expect(arg.anns_field).toBe('vector');
      // 主键不自动回填:output_fields 必须含 id,否则结果行解析不出 id
      expect(arg.output_fields).toEqual(['id', 'collectionId']);
    }
  );

  it('TC-8.6b embRecall does not retry internally inside provider controller', async () => {
    mockSearch.mockRejectedValueOnce(new Error('milvus rpc timeout'));
    await expect(
      new MilvusCtrl().embRecall({
        teamId: 't',
        datasetIds: ['d'],
        vector: [0.1, 0.2],
        limit: 10,
        hnswEfSearch: 200,
        forbidCollectionIdList: []
      })
    ).rejects.toThrow('milvus rpc timeout');
    expect(mockSearch).toHaveBeenCalledOnce();
  });

  it('keeps exact primary keys and checks the complete time-bounded ownership page', async () => {
    const ctrl = new MilvusCtrl();
    const row = { id: '9007199254740993', teamId: 't', datasetId: 'd', collectionId: 'c' };
    const response = { status: { error_code: 'Success' }, data: [row] };
    mockQuery
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ status: response.status, data: [{ 'count(*)': '1' }] });
    expect(await ctrl.listVectorRows({ ids: [row.id] })).toEqual([row]);
    expect(await ctrl.listVectorRows({ before: new Date(100), after: '9', limit: 2 })).toEqual([
      row
    ]);
    expect(mockQuery.mock.calls[2][0].filter).toBe(
      'createTime <= 100 and id > 9 and id <= 9007199254740993'
    );
    mockQuery.mockResolvedValueOnce({
      status: response.status,
      data: [{ ...row, id: Number(row.id) }]
    });
    await expect(ctrl.listVectorRows({ ids: [row.id] })).rejects.toThrow(
      'Unsafe Milvus primary key'
    );
  });

  it('reconciles only a scoped primary key page and rejects ambiguous responses', async () => {
    mockQuery.mockResolvedValueOnce({ status: { error_code: 'Success' }, data: [{ id: '10' }] });
    const ctrl = new MilvusCtrl();
    const scope = { teamId: 't', datasetId: 'd', collectionId: 'c' };
    mockQuery.mockResolvedValueOnce({
      status: { error_code: 'Success' },
      data: [{ 'count(*)': '1' }]
    });
    expect(await ctrl.listVectorIds({ ...scope, after: '9', limit: 10 })).toEqual(['10']);
    mockQuery
      .mockResolvedValueOnce({ status: { error_code: 'Success' }, data: [{ id: '99' }] })
      .mockResolvedValueOnce({ status: { error_code: 'Success' }, data: [{ 'count(*)': '2' }] });
    await expect(ctrl.listVectorIds({ ...scope, limit: 1 })).rejects.toThrow('Incomplete Milvus');
    expect(mockQuery.mock.calls[0][0].filter).toContain('collectionId == "c" and id > 9');
    await expect(ctrl.listVectorIds({ ...scope, limit: 10 })).rejects.toThrow(
      'Milvus vector scan failed'
    );
    await ctrl.delete({ ...scope, idList: ['10'] });
    expect(mockDelete.mock.calls[0][0].filter).toContain(
      'datasetId == "d" and collectionId == "c" and id in [10]'
    );
  });
});
