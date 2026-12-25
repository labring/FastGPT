import { mongo, Mongoose, Schema } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { runTransactionalReadPair } from '@fastgpt/dal/db/base';
import { defineRepoToken, injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { MongoRepositoryBase } from '@fastgpt/dal/db/mongo/base';
import { isMongoUniqueConflictOnFields } from '@fastgpt/dal/db/mongo/errors';
import {
  extractMongoBsonBinary,
  extractMongoBsonNumber,
  extractMongoProjectedNow,
  normalizeMongoNumericFields
} from '@fastgpt/dal/db/mongo/query';
import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';
import { OceanBaseRepositoryBase } from '@fastgpt/dal/db/oceanbase/base';
import {
  closeDbRuntime,
  configureDbRuntime,
  getConfiguredDbRuntime,
  getDbRuntime,
  type DbRuntime
} from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoExplainStages,
  collectMongoWinningPlanStages,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  getMongoServerTime,
  isMongoIndexScanStage
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';

type DemoDb = {
  demo_items: { _id: string; name: string };
};

const DemoReadSchema = z.object({ _id: z.string(), name: z.string() });

class DemoOceanBaseRepo extends OceanBaseRepositoryBase<
  DemoDb,
  'demo_items',
  typeof DemoReadSchema
> {
  constructor(runtime?: DbRuntime) {
    super({ tableName: 'demo_items', readSchema: DemoReadSchema, runtime });
  }

  public async findById(id: string, tx?: DbSession) {
    const row = await this.db(tx)
      .selectFrom('demo_items')
      .selectAll()
      .where('_id', '=', this.normalizeId(id))
      .executeTakeFirst();
    return this.parseNullable(row);
  }

  public async findByIdWithReadReplica({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) {
    const row = await this.readDb({ tx, useReadReplica })
      .selectFrom('demo_items')
      .selectAll()
      .where('_id', '=', this.normalizeId(id))
      .executeTakeFirst();
    return this.parseNullable(row);
  }
}

describe('@fastgpt/dal/db DI container & OceanBaseRepositoryBase', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('lazily resolves DI tokens per dialect/runtime without import-time side effects', async () => {
    class BaseRepo {
      readonly ownFlag = true;
      constructor(private readonly label: string) {}
      kind() {
        return this.label;
      }
    }
    class MongoRepo extends BaseRepo {
      optionalOp() {
        return 'mongo-optional';
      }
    }
    type DemoRepo = BaseRepo & { optionalOp?: () => string; missingMethod?: () => void };

    const mongoFactory = vi.fn((): DemoRepo => new MongoRepo('mongo'));
    const obFactory = vi.fn((): DemoRepo => new BaseRepo('oceanbase'));
    const token = defineRepoToken<DemoRepo>('DemoToken', {
      mongo: mongoFactory,
      oceanbase: obFactory
    });

    const proxy = injectRepo(token);
    expect(mongoFactory).not.toHaveBeenCalled();
    expect(obFactory).not.toHaveBeenCalled();
    expect(Reflect.get(proxy, 'then')).toBeUndefined();
    expect('then' in proxy).toBe(false);
    expect(Symbol.toStringTag in proxy).toBe(true);
    expect(mongoFactory).not.toHaveBeenCalled();
    expect(obFactory).not.toHaveBeenCalled();

    configureDbRuntime({ dialect: 'oceanbase', mainWriteUrl: 'mysql://root@127.0.0.1:2881/app' });
    expect('kind' in proxy).toBe(true);
    expect('ownFlag' in proxy).toBe(true);
    expect('optionalOp' in proxy).toBe(false);
    expect('missingMethod' in proxy).toBe(false);
    expect(proxy.kind()).toBe('oceanbase');
    expect(proxy.kind()).toBe('oceanbase');
    expect(obFactory).toHaveBeenCalledTimes(1);

    await closeDbRuntime();
    configureDbRuntime({ dialect: 'mongo', mainWriteUrl: 'mongodb://localhost:27017/app' });
    expect('kind' in proxy).toBe(true);
    expect('ownFlag' in proxy).toBe(true);
    expect('optionalOp' in proxy).toBe(true);
    expect('missingMethod' in proxy).toBe(false);
    expect(proxy.kind()).toBe('mongo');
    expect(mongoFactory).toHaveBeenCalledTimes(1);
  });

  it('routes OceanBaseRepositoryBase queries through active tx and normalizes hex IDs', async () => {
    const mainMock = createMockOceanBaseKysely(() => ({
      rows: [{ _id: '68ee0bd23d17260b7829b137', name: 'main-row' }]
    }));
    const txMock = createMockOceanBaseKysely(() => ({
      rows: [{ _id: '68ee0bd23d17260b7829b137', name: 'tx-row' }]
    }));

    const runtime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/app',
      oceanBaseExecutorResolver: ({ nativeTx }) => (nativeTx !== undefined ? nativeTx : mainMock.db)
    });

    const repo = new DemoOceanBaseRepo(runtime);
    expect(await repo.findById('68EE0BD23D17260B7829B137')).toEqual({
      _id: '68ee0bd23d17260b7829b137',
      name: 'main-row'
    });
    expect(mainMock.queries[0].parameters).toEqual(['68ee0bd23d17260b7829b137']);

    const { session } = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: txMock.db
    });
    expect(await repo.findById('68ee0bd23d17260b7829b137', session)).toEqual({
      _id: '68ee0bd23d17260b7829b137',
      name: 'tx-row'
    });
    expect(txMock.queries).toHaveLength(1);
  });

  it('routes readDb({ useReadReplica }) to replica only outside transactions and honors logMode topology', async () => {
    const resolverCalls: Array<{
      datasource: string;
      hasNativeTx: boolean;
      useReadReplica?: boolean;
    }> = [];
    const writeMock = createMockOceanBaseKysely(() => ({
      rows: [{ _id: '68ee0bd23d17260b7829b137', name: 'write-row' }]
    }));
    const readMock = createMockOceanBaseKysely(() => ({
      rows: [{ _id: '68ee0bd23d17260b7829b137', name: 'read-row' }]
    }));
    const txMock = createMockOceanBaseKysely(() => ({
      rows: [{ _id: '68ee0bd23d17260b7829b137', name: 'tx-row' }]
    }));

    const sharedRuntime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/app',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/app',
      oceanBaseExecutorResolver: ({ datasource, nativeTx, useReadReplica }) => {
        resolverCalls.push({
          datasource,
          hasNativeTx: nativeTx !== undefined,
          useReadReplica
        });
        if (nativeTx !== undefined) {
          return nativeTx;
        }
        return useReadReplica ? readMock.db : writeMock.db;
      }
    });

    const repo = new DemoOceanBaseRepo(sharedRuntime);
    expect(await repo.findByIdWithReadReplica({ id: '68ee0bd23d17260b7829b137' })).toEqual({
      _id: '68ee0bd23d17260b7829b137',
      name: 'write-row'
    });
    expect(
      await repo.findByIdWithReadReplica({
        id: '68ee0bd23d17260b7829b137',
        useReadReplica: true
      })
    ).toEqual({
      _id: '68ee0bd23d17260b7829b137',
      name: 'read-row'
    });

    const { session } = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: txMock.db
    });
    expect(
      await repo.findByIdWithReadReplica({
        id: '68ee0bd23d17260b7829b137',
        tx: session,
        useReadReplica: true
      })
    ).toEqual({
      _id: '68ee0bd23d17260b7829b137',
      name: 'tx-row'
    });

    expect(resolverCalls).toEqual([
      { datasource: 'main', hasNativeTx: false, useReadReplica: false },
      { datasource: 'main', hasNativeTx: false, useReadReplica: true },
      { datasource: 'main', hasNativeTx: true, useReadReplica: false }
    ]);

    // log 数据源在 shared 模式下解析为 main，在 separate 模式下保持 log
    class LogDemoRepo extends OceanBaseRepositoryBase<DemoDb, 'demo_items', typeof DemoReadSchema> {
      constructor(runtime: DbRuntime) {
        super({
          tableName: 'demo_items',
          readSchema: DemoReadSchema,
          datasource: 'log',
          runtime
        });
      }

      public async read() {
        await this.readDb({ useReadReplica: true }).selectFrom('demo_items').selectAll().execute();
      }
    }

    await new LogDemoRepo(sharedRuntime).read();
    expect(resolverCalls.at(-1)).toEqual({
      datasource: 'main',
      hasNativeTx: false,
      useReadReplica: true
    });

    await closeDbRuntime();
    const separateRuntime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/app',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/app',
      logWriteUrl: 'mysql://root@127.0.0.1:2883/log',
      oceanBaseExecutorResolver: ({ datasource, nativeTx, useReadReplica }) => {
        resolverCalls.push({
          datasource,
          hasNativeTx: nativeTx !== undefined,
          useReadReplica
        });
        return writeMock.db;
      }
    });

    await new LogDemoRepo(separateRuntime).read();
    expect(resolverCalls.at(-1)).toEqual({
      datasource: 'log',
      hasNativeTx: false,
      useReadReplica: true
    });
  });

  it('routes mongo-only repos and transactions to fallbackMongo in OceanBase mixed mode while keeping dual-engine repos on OceanBase and pure OceanBase fail-closed', async () => {
    const mongoOnlyFactory = vi.fn((runtime: DbRuntime) => ({
      dialect: () => runtime.dialect,
      logMode: () => runtime.logMode
    }));
    const dualMongoFactory = vi.fn(() => ({ dialect: () => 'mongo' }));
    const dualObFactory = vi.fn(() => ({ dialect: () => 'oceanbase' }));

    const mongoOnlyToken = defineRepoToken('MongoOnlyDemoRepo', {
      mongo: mongoOnlyFactory
    });
    const dualToken = defineRepoToken<{ dialect: () => string }>('DualDemoRepo', {
      mongo: dualMongoFactory,
      oceanbase: dualObFactory
    });

    const mongoOnlyProxy = injectRepo(mongoOnlyToken);
    const dualProxy = injectRepo(dualToken);

    // 1. 纯 OceanBase（未挂载 fallbackMongo）：Mongo 专用仓储与显式 Mongo 事务均 fail-closed
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/app'
    });
    expect(dualProxy.dialect()).toBe('oceanbase');
    expect(() => mongoOnlyProxy.dialect()).toThrow(DbConfigurationError);
    await expect(runInTransaction(async () => 'x', { dialect: 'mongo' })).rejects.toThrow(
      DbConfigurationError
    );

    await closeDbRuntime();

    // 2. 混合模式（OceanBase 主运行时 + fallbackMongo）：
    //    - 双引擎仓储与默认事务继续走 OceanBase
    //    - Mongo 专用仓储与 { dialect: 'mongo' } 事务走伴生 Mongo（保留独立 logMode）
    const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase' }));
    const mongoTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'mongo' }));
    const obClose = vi.fn(async () => undefined);
    const mongoClose = vi.fn(async () => undefined);

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/app',
      transactionRunner: obTxRunner,
      closeHandler: obClose,
      fallbackMongo: {
        mainWriteUrl: 'mongodb://127.0.0.1:27017/app',
        logWriteUrl: 'mongodb://127.0.0.1:27017/app_log',
        transactionRunner: mongoTxRunner,
        closeHandler: mongoClose
      }
    });

    expect(dualProxy.dialect()).toBe('oceanbase');
    expect(mongoOnlyProxy.dialect()).toBe('mongo');
    expect(mongoOnlyProxy.logMode()).toBe('separate');
    expect(dualMongoFactory).not.toHaveBeenCalled();

    const obDialect = await runInTransaction(async (tx) => tx.dialect);
    const mongoDialect = await runInTransaction(async (tx) => tx.dialect, { dialect: 'mongo' });
    expect(obDialect).toBe('oceanbase');
    expect(mongoDialect).toBe('mongo');
    expect(obTxRunner).toHaveBeenCalledTimes(1);
    expect(mongoTxRunner).toHaveBeenCalledTimes(1);

    await closeDbRuntime();
    expect(obClose).toHaveBeenCalledTimes(1);
    expect(mongoClose).toHaveBeenCalledTimes(1);
    expect(getConfiguredDbRuntime('mongo')).toBeUndefined();
  });

  it('allows Mongo-first tokens without oceanbase provider and fails closed under pure oceanbase dialect without fallbackMongo', async () => {
    const mongoOnlyToken = defineRepoToken('MongoFirstDemoToken', {
      mongo: () => ({ kind: () => 'mongo-only' })
    });
    const proxy = injectRepo(mongoOnlyToken);

    configureDbRuntime({ dialect: 'mongo', mainWriteUrl: 'mongodb://localhost:27017/app' });
    expect(proxy.kind()).toBe('mongo-only');

    await closeDbRuntime();
    configureDbRuntime({ dialect: 'oceanbase', mainWriteUrl: 'mysql://root@127.0.0.1:2881/app' });
    expect(() => proxy.kind()).toThrowError(DbConfigurationError);
    expect(() => proxy.kind()).toThrow(/MongoFirstDemoToken/);
  });

  it('requires both non-empty oceanBaseTables and oceanBaseDdls together when enabling OceanBase contract backend', () => {
    const mongoOnlyBackends = createContractBackends({
      mongoCollections: [],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(mongoOnlyBackends.map((entry) => entry.name)).toEqual(['mongo']);

    // 只传 oceanBaseTables 缺 oceanBaseDdls（无论有无 SeekDB URI）必须在注册后端前立即报错
    expect(() =>
      // @ts-expect-error oceanBaseTables and oceanBaseDdls must be provided together
      createContractBackends({
        mongoCollections: [],
        oceanBaseTables: ['demo_items'],
        env: { FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test' }
      })
    ).toThrow(/oceanBaseDdls/);

    expect(() =>
      createContractBackends({
        mongoCollections: [],
        oceanBaseTables: ['demo_items'],
        oceanBaseDdls: [],
        env: {}
      })
    ).toThrow(/oceanBaseDdls/);

    // 只传 oceanBaseDdls 缺 oceanBaseTables 或传入空数组同样在注册前报错
    expect(() =>
      // @ts-expect-error oceanBaseTables and oceanBaseDdls must be provided together
      createContractBackends({
        mongoCollections: [],
        oceanBaseDdls: ['CREATE TABLE t (_id VARCHAR(24) PRIMARY KEY);'],
        env: {}
      })
    ).toThrow(/oceanBaseTables/);

    expect(() =>
      createContractBackends({
        mongoCollections: [],
        oceanBaseTables: [],
        oceanBaseDdls: ['CREATE TABLE t (_id VARCHAR(24) PRIMARY KEY);'],
        env: {}
      })
    ).toThrow(/oceanBaseTables/);

    expect(() =>
      createContractBackends({
        mongoCollections: [],
        oceanBaseTables: [],
        oceanBaseDdls: [],
        env: {}
      })
    ).toThrow(/oceanBaseTables.*oceanBaseDdls/);

    expect(() =>
      createContractBackends({
        mongoCollections: [],
        oceanBaseTables: ['demo_items'],
        oceanBaseDdls: ['   '],
        env: {}
      })
    ).toThrow(/oceanBaseDdls/);

    // 表名与 DDL 齐全但设置强门禁却缺少 URI 时，抛 FASTGPT_TEST_OCEANBASE_URI 配置错
    expect(() =>
      createContractBackends({
        mongoCollections: [],
        oceanBaseTables: ['demo_items'],
        oceanBaseDdls: ['CREATE TABLE IF NOT EXISTS demo_items (_id VARCHAR(24) PRIMARY KEY);'],
        env: { FASTGPT_TEST_REQUIRED_OCEANBASE: '1' }
      })
    ).toThrow(/FASTGPT_TEST_OCEANBASE_URI/);

    const dualBackends = createContractBackends({
      mongoCollections: [],
      oceanBaseTables: ['demo_items'],
      oceanBaseDdls: ['CREATE TABLE IF NOT EXISTS demo_items (_id VARCHAR(24) PRIMARY KEY);'],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(dualBackends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('extracts stages from classic winningPlan, SBE winningPlan.queryPlan, and Mongo 8 EXPRESS_IXSCAN', () => {
    const classicExplain = MongoExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          stage: 'LIMIT',
          limitAmount: 500,
          inputStage: {
            stage: 'FETCH',
            inputStage: {
              stage: 'IXSCAN',
              indexName: 'createTime_1'
            }
          }
        }
      },
      executionStats: {
        nReturned: 500,
        totalKeysExamined: 500,
        totalDocsExamined: 500,
        executionStages: { stage: 'LIMIT' }
      }
    });
    expect(collectMongoWinningPlanStages(classicExplain)).toEqual([
      { stage: 'LIMIT' },
      { stage: 'FETCH' },
      { stage: 'IXSCAN', indexName: 'createTime_1' }
    ]);
    expect(classicExplain.executionStats).toEqual({
      nReturned: 500,
      totalKeysExamined: 500,
      totalDocsExamined: 500
    });

    const sbeNoSortExplain = MongoExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          queryPlan: {
            stage: 'LIMIT',
            limitAmount: 1,
            inputStage: {
              stage: 'FETCH',
              inputStage: {
                stage: 'IXSCAN',
                indexName: 'fg_buffer_tts_key_create_time'
              }
            }
          },
          slotBasedPlan: {
            stages: '[2] ixseek s4 s5 none s1 none none [id] @"..."'
          }
        }
      },
      executionStats: {
        nReturned: 1,
        totalKeysExamined: 1,
        totalDocsExamined: 1
      }
    });
    expect(collectMongoWinningPlanStages(sbeNoSortExplain)).toEqual([
      { stage: 'LIMIT' },
      { stage: 'FETCH' },
      { stage: 'IXSCAN', indexName: 'fg_buffer_tts_key_create_time' }
    ]);

    const sbeWithSortExplain = MongoExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          queryPlan: {
            stage: 'SORT',
            inputStage: {
              stage: 'IXSCAN',
              indexName: 'bufferId_1'
            }
          },
          slotBasedPlan: { stages: '[1] sort ...' }
        }
      },
      executionStats: {
        nReturned: 1,
        totalKeysExamined: 2000,
        totalDocsExamined: 2000
      }
    });
    expect(collectMongoWinningPlanStages(sbeWithSortExplain)).toEqual([
      { stage: 'SORT' },
      { stage: 'IXSCAN', indexName: 'bufferId_1' }
    ]);

    const expressRootExplain = MongoExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          isCached: false,
          stage: 'EXPRESS_IXSCAN',
          indexName: '_id_'
        }
      },
      executionStats: {
        nReturned: 1,
        totalKeysExamined: 1,
        totalDocsExamined: 1
      }
    });
    expect(collectMongoWinningPlanStages(expressRootExplain)).toEqual([
      { stage: 'EXPRESS_IXSCAN', indexName: '_id_' }
    ]);

    const expressNestedExplain = MongoExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          stage: 'PROJECTION_SIMPLE',
          inputStage: {
            stage: 'EXPRESS_IXSCAN',
            indexName: 'fg_demo_unique_key'
          }
        }
      },
      executionStats: {
        nReturned: 1,
        totalKeysExamined: 1,
        totalDocsExamined: 1
      }
    });
    expect(collectMongoWinningPlanStages(expressNestedExplain)).toEqual([
      { stage: 'PROJECTION_SIMPLE' },
      { stage: 'EXPRESS_IXSCAN', indexName: 'fg_demo_unique_key' }
    ]);

    expect(collectMongoExplainStages(null)).toEqual([]);
    expect(
      collectMongoExplainStages({
        stage: 'SHARD_MERGE',
        shards: [
          {
            shardName: 'rs0',
            winningPlan: {
              queryPlan: { stage: 'EXPRESS_IXSCAN', indexName: 'fg_sharded_idx' }
            }
          }
        ]
      })
    ).toEqual([{ stage: 'SHARD_MERGE' }, { stage: 'EXPRESS_IXSCAN', indexName: 'fg_sharded_idx' }]);

    expect(isMongoIndexScanStage({ stage: 'IXSCAN', indexName: 'timerId_1' }, 'timerId_1')).toBe(
      true
    );
    expect(
      isMongoIndexScanStage({ stage: 'EXPRESS_IXSCAN', indexName: 'timerId_1' }, 'timerId_1')
    ).toBe(true);
    expect(isMongoIndexScanStage({ stage: 'IXSCAN', indexName: '_id_' }, 'timerId_1')).toBe(false);
    expect(isMongoIndexScanStage({ stage: 'COLLSCAN' }, 'timerId_1')).toBe(false);
  });

  it('extracts projected $$NOW timestamps and matches Mongo unique conflict keyPatterns', () => {
    const dbNow = new Date('2026-12-01T00:00:00.000Z');
    expect(extractMongoProjectedNow({ __dbNow: dbNow })).toEqual(dbNow);
    expect(() => extractMongoProjectedNow({ __dbNow: '2026-12-01T00:00:00.000Z' })).toThrow(
      /valid Date/
    );
    expect(() => extractMongoProjectedNow({ __dbNow: new Date(Number.NaN) })).toThrow(/valid Date/);
    expect(() => extractMongoProjectedNow(null)).toThrow(/valid Date/);

    expect(
      isMongoUniqueConflictOnFields({
        error: { code: 11000, keyPattern: { teamId: 1, pluginId: 1 } },
        fields: ['teamId', 'pluginId']
      })
    ).toBe(true);
    expect(
      isMongoUniqueConflictOnFields({
        error: {
          code: 11000,
          cause: { errorResponse: { keyPattern: { timerId: 1 } } }
        },
        fields: ['timerId']
      })
    ).toBe(true);
    expect(
      isMongoUniqueConflictOnFields({
        error: { code: 11000, keyPattern: { _id: 1 } },
        fields: ['teamId', 'pluginId']
      })
    ).toBe(false);
    // 复合唯一索引的子集、附带多余非索引字段或重复声明字段均按集合精确判定
    expect(
      isMongoUniqueConflictOnFields({
        error: { code: 11000, keyPattern: { teamId: 1, pluginId: 1 } },
        fields: ['teamId']
      })
    ).toBe(false);
    expect(
      isMongoUniqueConflictOnFields({
        error: { code: 11000, keyPattern: { teamId: 1, pluginId: 1 } },
        fields: ['teamId', 'pluginId', 'status']
      })
    ).toBe(false);
    expect(
      isMongoUniqueConflictOnFields({
        error: { code: 11000, keyPattern: { teamId: 1 } },
        fields: ['teamId', 'teamId']
      })
    ).toBe(true);
    // 无 keyPattern 元信息时保守返回 true，避免漏判真实业务键冲突
    expect(
      isMongoUniqueConflictOnFields({
        error: { code: 11000 },
        fields: ['timerId']
      })
    ).toBe(true);
    expect(
      isMongoUniqueConflictOnFields({
        error: new Error('network error'),
        fields: ['timerId']
      })
    ).toBe(false);
  });

  it('extracts BSON Binary payloads into exact Buffer views and passes through non-Binary values', () => {
    const slab = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]);
    const backingView = slab.subarray(1, 5); // [0x11, 0x22, 0x33, 0x44]

    const truncated = extractMongoBsonBinary({
      _bsontype: 'Binary',
      buffer: backingView,
      position: 2
    });
    expect(Buffer.isBuffer(truncated)).toBe(true);
    expect(truncated).toEqual(Buffer.from([0x11, 0x22]));

    const full = extractMongoBsonBinary({
      _bsontype: 'Binary',
      buffer: backingView,
      position: 99
    });
    expect(Buffer.isBuffer(full)).toBe(true);
    expect(full).toEqual(Buffer.from([0x11, 0x22, 0x33, 0x44]));

    const floatPosition = extractMongoBsonBinary({
      _bsontype: 'Binary',
      buffer: backingView,
      position: 1.5
    });
    expect(Buffer.isBuffer(floatPosition)).toBe(true);
    expect(floatPosition).toEqual(Buffer.from([0x11, 0x22, 0x33, 0x44]));

    const existingBuffer = Buffer.from([0xaa, 0xbb]);
    expect(extractMongoBsonBinary(existingBuffer)).toBe(existingBuffer);
    expect(extractMongoBsonBinary('not-binary')).toBe('not-binary');
    expect(extractMongoBsonBinary(null)).toBeNull();
  });

  it('extracts BSON numeric wrappers (Decimal128/Long/Int32/Double) into JS numbers and preserves identity on no-op docs', () => {
    const { Decimal128, Long, Int32, Double } = mongo.BSON;

    expect(extractMongoBsonNumber(Decimal128.fromString('3'))).toBe(3);
    expect(extractMongoBsonNumber(Decimal128.fromString('-7.5'))).toBe(-7.5);
    expect(Object.is(extractMongoBsonNumber(Decimal128.fromString('-0')), 0)).toBe(true);
    expect(Number.isNaN(extractMongoBsonNumber(Decimal128.fromString('NaN')))).toBe(true);
    expect(extractMongoBsonNumber(Decimal128.fromString('1E+400'))).toBe(Number.POSITIVE_INFINITY);
    expect(extractMongoBsonNumber(Decimal128.fromString('-1E+400'))).toBe(Number.NEGATIVE_INFINITY);
    expect(extractMongoBsonNumber(Long.fromNumber(-9))).toBe(-9);
    expect(extractMongoBsonNumber(new Int32(4))).toBe(4);
    expect(extractMongoBsonNumber(new Double(2.5))).toBe(2.5);
    expect(extractMongoBsonNumber('3.5')).toBe('3.5');
    expect(extractMongoBsonNumber(null)).toBeNull();

    const plainDoc = { a: 1, b: '2' };
    expect(normalizeMongoNumericFields(plainDoc, ['a', 'b', 'missing'])).toBe(plainDoc);

    const bsonDoc = {
      status: Decimal128.fromString('3'),
      pluginOrder: Decimal128.fromString('-7.5'),
      untouched: Decimal128.fromString('9')
    };
    const normalized = normalizeMongoNumericFields(bsonDoc, ['status', 'pluginOrder']);
    expect(normalized).not.toBe(bsonDoc);
    expect(normalized).toEqual({
      status: 3,
      pluginOrder: -7.5,
      untouched: bsonDoc.untouched
    });
  });

  it('routes fallbackMongo, rejects OceanBase DbSession, runs mongo transactions, and drops isolated database on close in createHybridOceanBaseMongoTestHarness', async () => {
    const HybridMongoReadSchema = z.object({ _id: EntityIdSchema, name: z.string() });
    const hybridCollection = defineMongoCollection<{ name: string }>({
      name: 'demo_hybrid_items',
      datasource: 'main',
      schema: new Schema({ name: { type: String, required: true } }, { versionKey: false })
    });

    class DemoHybridMongoRepo extends MongoRepositoryBase<
      { name: string },
      typeof HybridMongoReadSchema
    > {
      constructor(runtime?: DbRuntime) {
        super({
          collection: hybridCollection,
          readSchema: HybridMongoReadSchema,
          runtime
        });
      }

      async create({ name, tx }: { name: string; tx?: DbSession }) {
        const [doc] = await this.model.create([{ name }], this.txOpts(tx));
        return this.parseRow(doc.toObject());
      }

      async findById({ id, tx }: { id: string; tx?: DbSession }) {
        const doc = await this.model
          .findOne({ _id: this.oid(id) }, { _id: 1, name: 1 }, this.txOpts(tx))
          .lean();
        return this.parseNullable(doc);
      }
    }

    const mongoOnlyToken = defineRepoToken('HybridFallbackMongoDemoRepo', {
      mongo: (runtime) => new DemoHybridMongoRepo(runtime)
    });
    const dualToken = defineRepoToken('HybridDualEngineDemoRepo', {
      mongo: () => ({ engine: () => 'mongo' }),
      oceanbase: () => ({ engine: () => 'oceanbase' })
    });

    const externalUri = process.env.FASTGPT_TEST_MONGODB_URI?.trim() ?? '';
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [hybridCollection]
    });
    const isolatedDbName = harness.client.connection.name;
    let closed = false;

    try {
      // 1. 主运行时切至 oceanbase，伴生 fallbackMongo 就绪且仅承接 Mongo 专用仓储。
      expect(getDbRuntime().dialect).toBe('oceanbase');
      expect(getDbRuntime('mongo').dialect).toBe('mongo');
      expect(injectRepo(dualToken).engine()).toBe('oceanbase');
      expect(harness.getModel(hybridCollection).collection.name).toBe('demo_hybrid_items');

      const repo = injectRepo(mongoOnlyToken);
      const created = await repo.create({ name: 'direct-write' });
      expect(await repo.findById({ id: created._id })).toEqual(created);

      // 2. 向伴生 Mongo 仓储传入 OceanBase DbSession 必须 fail-closed 拒绝。
      const { session: obSession } = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });
      await expect(repo.create({ name: 'wrong-dialect', tx: obSession })).rejects.toThrow(
        /DbSession dialect mismatch/
      );

      // 3. 显式 { dialect: 'mongo' } 事务支持提交与回滚；默认主方言事务保持 fail-closed。
      await expect(runInTransaction(async () => 'noop')).rejects.toThrow(DbConfigurationError);

      const committedHooks: string[] = [];
      const committed = await runInTransaction(
        async (tx) => {
          expect(tx.dialect).toBe('mongo');
          const row = await repo.create({ name: 'tx-committed', tx });
          tx.afterCommit(() => {
            committedHooks.push(row._id);
          });
          return row;
        },
        { dialect: 'mongo' }
      );
      expect(committedHooks).toEqual([committed._id]);
      expect(await repo.findById({ id: committed._id })).toEqual(committed);

      let rolledBackId: string | undefined;
      await expect(
        runInTransaction(
          async (tx) => {
            const row = await repo.create({ name: 'tx-aborted', tx });
            rolledBackId = row._id;
            throw new Error('simulated hybrid mongo rollback');
          },
          { dialect: 'mongo' }
        )
      ).rejects.toThrow('simulated hybrid mongo rollback');
      expect(rolledBackId).toBeDefined();
      if (rolledBackId !== undefined) {
        expect(await repo.findById({ id: rolledBackId })).toBeNull();
      }

      if (externalUri.length > 0) {
        const beforeList = await harness.client.connection.db
          ?.admin()
          .listDatabases({ nameOnly: true });
        expect(beforeList?.databases.some((db) => db.name === isolatedDbName)).toBe(true);
      }

      // 4. close() 清理混合 DbRuntime 并在外置 URI 模式下删除隔离库，不残留僵尸库。
      await harness.close();
      closed = true;

      expect(getConfiguredDbRuntime()).toBeUndefined();
      expect(getConfiguredDbRuntime('mongo')).toBeUndefined();
      expect(harness.client.connection.readyState).toBe(0);

      if (externalUri.length > 0) {
        const inspector = new Mongoose();
        await inspector.connect(externalUri);
        try {
          const afterList = await inspector.connection.db
            ?.admin()
            .listDatabases({ nameOnly: true });
          expect(afterList?.databases.some((db) => db.name === isolatedDbName)).toBe(false);
        } finally {
          await inspector.disconnect();
        }
      }
    } finally {
      if (!closed) {
        await harness.close();
      }
    }
  });

  it('isolates getModel and repeated close calls across sequential hybrid and mongo harnesses', async () => {
    const IsoReadSchema = z.object({ _id: EntityIdSchema, label: z.string() });
    const isoCollection = defineMongoCollection<{ label: string }>({
      name: 'demo_harness_isolation_items',
      datasource: 'main',
      schema: new Schema({ label: { type: String, required: true } }, { versionKey: false })
    });

    class DemoIsoRepo extends MongoRepositoryBase<{ label: string }, typeof IsoReadSchema> {
      constructor(runtime?: DbRuntime) {
        super({ collection: isoCollection, readSchema: IsoReadSchema, runtime });
      }

      async create({ label, tx }: { label: string; tx?: DbSession }) {
        const [doc] = await this.model.create([{ label }], this.txOpts(tx));
        return this.parseRow(doc.toObject());
      }

      async readServerTime() {
        return this.getServerTime();
      }
    }

    const isoToken = defineRepoToken('DemoHarnessIsolationRepo', {
      mongo: (runtime) => new DemoIsoRepo(runtime)
    });

    // 1. 混合沙盒 A 关闭后新建混合沙盒 B：再次调用 A.getModel() 与 A.close() 不得返回 B 的模型或关闭 B 的运行时。
    const hybridA = await createHybridOceanBaseMongoTestHarness({
      collections: [isoCollection]
    });
    await hybridA.close();

    const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase-mock' }));
    const hybridB = await createHybridOceanBaseMongoTestHarness({
      collections: [isoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });
    try {
      const runtimeB = getDbRuntime();
      const mongoRuntimeB = getDbRuntime('mongo');

      expect(() => hybridA.getModel(isoCollection)).toThrow(DbConfigurationError);
      await hybridA.close();

      expect(getConfiguredDbRuntime()).toBe(runtimeB);
      expect(getConfiguredDbRuntime('mongo')).toBe(mongoRuntimeB);
      expect(hybridB.getModel(isoCollection).db).toBe(hybridB.client.connection);

      const repoB = injectRepo(isoToken);
      const createdInB = await repoB.create({ label: 'still-alive-in-b' });
      expect(createdInB.label).toBe('still-alive-in-b');

      // oceanBaseTransactionRunner 注入的伪 OceanBase 事务传入 Mongo-only 仓储必须在会话边界拒绝
      await expect(
        runInTransaction((obTx) => repoB.create({ label: 'wrong-dialect', tx: obTx }))
      ).rejects.toThrow(/DbSession dialect mismatch/);
      expect(obTxRunner).toHaveBeenCalledTimes(1);

      // 服务端时钟辅助在混合模式下同样指向伴生 Mongo
      expect(await getMongoServerTime(hybridB.client)).toBeInstanceOf(Date);
      expect(await getCurrentMongoServerTime(isoCollection)).toBeInstanceOf(Date);
      expect(await repoB.readServerTime()).toBeInstanceOf(Date);
    } finally {
      await hybridB.close();
    }

    // 2. 纯 Mongo 沙盒 A 未显式关闭即创建沙盒 B：事后关闭 A 仅释放 A 自身连接，不影响 B 的运行时与查询。
    const mongoA = await createMongoTestHarness({
      collections: [isoCollection]
    });
    const mongoB = await createMongoTestHarness({
      collections: [isoCollection]
    });
    try {
      const runtimeMongoB = getDbRuntime();

      expect(() => mongoA.getModel(isoCollection)).toThrow(DbConfigurationError);
      await mongoA.close();

      expect(getConfiguredDbRuntime()).toBe(runtimeMongoB);
      expect(mongoB.getModel(isoCollection).db).toBe(mongoB.client.connection);
      const createdInMongoB = await injectRepo(isoToken).create({ label: 'mongo-b-alive' });
      expect(createdInMongoB.label).toBe('mongo-b-alive');
    } finally {
      await mongoA.close();
      await mongoB.close();
    }
  });

  it('runTransactionalReadPair serializes inside tx and prevents unhandledRejection on concurrent sync throw without tx', async () => {
    const { session: activeTx, dispose } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      // 1. 携带 tx 时严格串行执行，且首项失败时不再启动第二项
      const serialTrace: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const serialPromise = runTransactionalReadPair({
        tx: activeTx,
        runFirst: async () => {
          serialTrace.push('start-1');
          await firstGate;
          serialTrace.push('end-1');
          return 1;
        },
        runSecond: async () => {
          serialTrace.push('start-2');
          return 2;
        }
      });
      await Promise.resolve();
      expect(serialTrace).toEqual(['start-1']);
      releaseFirst();
      await expect(serialPromise).resolves.toEqual([1, 2]);
      expect(serialTrace).toEqual(['start-1', 'end-1', 'start-2']);

      const skippedSecond = vi.fn(async () => 'never');
      await expect(
        runTransactionalReadPair({
          tx: activeTx,
          runFirst: async () => {
            throw new Error('tx-first-failed');
          },
          runSecond: skippedSecond
        })
      ).rejects.toThrow('tx-first-failed');
      expect(skippedSecond).not.toHaveBeenCalled();

      // 2. 无 tx 时并发执行；首项异步 reject 且次项同步 throw 时不得遗留 unhandledRejection
      const parallelTrace: string[] = [];
      let releaseParallel!: () => void;
      const parallelGate = new Promise<void>((resolve) => {
        releaseParallel = resolve;
      });
      const parallelPromise = runTransactionalReadPair({
        runFirst: async () => {
          parallelTrace.push('p-start-1');
          await parallelGate;
          return 'a';
        },
        runSecond: async () => {
          parallelTrace.push('p-start-2');
          return 'b';
        }
      });
      await Promise.resolve();
      expect(parallelTrace).toEqual(['p-start-1', 'p-start-2']);
      releaseParallel();
      await expect(parallelPromise).resolves.toEqual(['a', 'b']);

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        await expect(
          runTransactionalReadPair({
            runFirst: () =>
              new Promise<string>((_, reject) => {
                setTimeout(() => reject(new Error('async-first-failed')), 5);
              }),
            runSecond: () => {
              throw new Error('sync-second-failed');
            }
          })
        ).rejects.toThrow('sync-second-failed');
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      dispose('aborted');
    }
  });
});
