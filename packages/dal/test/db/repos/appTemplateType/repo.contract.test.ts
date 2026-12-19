import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureOceanBaseExplainPlans,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppTemplateTypeRepoToken } from '@fastgpt/dal/db/repos/appTemplateType/repo';
import {
  AppTemplateTypeCollectionName,
  appTemplateTypeMongoCollection,
  type AppTemplateTypeDoc
} from '../../../../db/repos/appTemplateType/mongo/schema';
import {
  APP_TEMPLATE_TYPE_OCEANBASE_DDL,
  AppTemplateTypeTableName
} from '../../../../db/repos/appTemplateType/oceanbase/table';

describe('AppTemplateTypeRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL and registers dual backends', () => {
    expect(APP_TEMPLATE_TYPE_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `app_template_types`'
    );
    expect(APP_TEMPLATE_TYPE_OCEANBASE_DDL).toContain('`type_id` MEDIUMTEXT NOT NULL');
    expect(APP_TEMPLATE_TYPE_OCEANBASE_DDL).toContain(
      '`type_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`type_id`, 256)) STORED NOT NULL'
    );
    expect(APP_TEMPLATE_TYPE_OCEANBASE_DDL).toContain('`type_name` MEDIUMTEXT NOT NULL');
    expect(APP_TEMPLATE_TYPE_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_app_tpl_types_type_id_hash` (`type_id_hash`)'
    );
    expect(APP_TEMPLATE_TYPE_OCEANBASE_DDL).toContain(
      'KEY `fg_app_tpl_types_order_id` (`type_order`, `_id`)'
    );
    expect(APP_TEMPLATE_TYPE_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const backends = createContractBackends({
      mongoCollections: [appTemplateTypeMongoCollection],
      oceanBaseTables: [AppTemplateTypeTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles OceanBase Kysely queries and rejects cross-dialect / log DbSessions', async () => {
    const id1 = createEntityId();
    const id2 = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.startsWith('select') && q.sql.includes('where `type_id_hash` = ?')) {
        return {
          rows: [{ _id: id1, type_id: 'agent', type_name: 'Agent', type_order: null }]
        };
      }
      if (q.sql.startsWith('select')) {
        if (q.parameters.includes(id2)) {
          return { rows: [] };
        }
        return {
          rows: [
            { _id: id1, type_id: 'agent', type_name: 'Agent', type_order: null },
            { _id: id2, type_id: 'rag', type_name: 'RAG', type_order: -5 },
            { _id: 'corrupted-id', type_id: 'bad', type_name: 'Bad', type_order: 1 }
          ]
        };
      }
      if (q.sql.startsWith('update') || q.sql.startsWith('delete from')) {
        return { rows: [], numAffectedRows: 1n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(AppTemplateTypeRepoToken);
    const upserted = await repo.upsert({ typeId: 'agent', typeName: 'Agent' });
    expect(upserted).toEqual({ _id: id1, typeId: 'agent', typeName: 'Agent', typeOrder: 0 });
    expect(queries.some((q) => q.sql.includes('on duplicate key update'))).toBe(true);

    const listed = await repo.list({ batchSize: 10 });
    expect(listed.map((row) => row.typeId)).toEqual(['agent', 'rag']);
    expect(listed[0]?.typeOrder).toBe(0);

    await repo.updateOrders({ types: [{ typeId: 'agent', typeOrder: 2 }] });
    expect(await repo.deleteByTypeId({ typeId: 'agent' })).toBe(1);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    const logSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    }).session;

    await expect(repo.list({ tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(repo.findByTypeId({ typeId: 'agent', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(
      repo.upsert({ typeId: 'agent', typeName: 'Agent', tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(repo.updateOrders({ types: [], tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(repo.deleteByTypeId({ typeId: 'agent', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );

    await expect(repo.list({ tx: logSession })).rejects.toThrow(/datasource mismatch/i);
    await expect(repo.findByTypeId({ typeId: 'agent', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(
      repo.upsert({ typeId: 'agent', typeName: 'Agent', tx: logSession })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(repo.updateOrders({ types: [], tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.deleteByTypeId({ typeId: 'agent', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );

    const cachedRepo = AppTemplateTypeRepoToken.resolveFactory('oceanbase')(
      getDbRuntime('oceanbase')
    );
    await closeDbRuntime();
    await expect(cachedRepo.list()).rejects.toThrow(DbConfigurationError);
  });
});

describe('AppTemplateTypeRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [appTemplateTypeMongoCollection],
    oceanBaseTables: [AppTemplateTypeTableName],
    oceanBaseDdls: coreOceanBaseDdls
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppTemplateTypeRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 120_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it('handles upsert defaults, preserves existing typeOrder when omitted, lists in sorted batches, and deletes', async () => {
        const createdDefault = await repo.upsert({
          typeId: 'agent',
          typeName: 'Agent V1'
        });
        expect(createdDefault.typeOrder).toBe(0);

        const createdExplicit = await repo.upsert({
          typeId: 'rag',
          typeName: 'RAG V1',
          typeOrder: -5
        });
        expect(createdExplicit.typeOrder).toBe(-5);

        // 省略 typeOrder 更新时不覆盖既有排序值
        const renamedRag = await repo.upsert({
          typeId: 'rag',
          typeName: 'RAG V2'
        });
        expect(renamedRag._id).toBe(createdExplicit._id);
        expect(renamedRag.typeOrder).toBe(-5);

        await repo.upsert({
          typeId: 'agent',
          typeName: 'Agent V2',
          typeOrder: 10
        });

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AppTemplateTypeCollectionName,
                row: {
                  _id: new Types.ObjectId(createEntityId()),
                  typeId: 'null-order',
                  typeName: 'Null Order',
                  typeOrder: null
                }
              }
            : {
                table: AppTemplateTypeTableName,
                row: {
                  _id: createEntityId(),
                  type_id: 'null-order',
                  type_name: 'Null Order',
                  type_order: null
                }
              }
        );

        const listed = await repo.list({ batchSize: 1, useReadReplica: true });
        expect(listed.map((r) => [r.typeId, r.typeOrder])).toEqual([
          ['null-order', 0],
          ['rag', -5],
          ['agent', 10]
        ]);

        await repo.updateOrders({
          types: [
            { typeId: 'agent', typeOrder: 1 },
            { typeId: 'rag', typeOrder: 2 }
          ]
        });
        await repo.updateOrders({ types: [] });

        expect((await repo.findByTypeId({ typeId: 'agent' }))?.typeOrder).toBe(1);
        expect(await repo.deleteByTypeId({ typeId: 'agent' })).toBe(1);
        expect(await repo.deleteByTypeId({ typeId: 'agent' })).toBe(0);
      });

      it('commits with afterCommit and rolls back cleanly on error', async () => {
        const events: string[] = [];
        await runInTransaction(
          async (tx) => {
            await repo.upsert({ typeId: 'tx-type', typeName: 'In Tx', typeOrder: 3, tx });
            await repo.updateOrders({ types: [{ typeId: 'tx-type', typeOrder: 9 }], tx });
            expect((await repo.findByTypeId({ typeId: 'tx-type', tx }))?.typeOrder).toBe(9);
            tx.afterCommit(() => {
              events.push('committed');
            });
          },
          { repos: [AppTemplateTypeRepoToken] }
        );
        expect(events).toEqual(['committed']);

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.upsert({ typeId: 'rollback-type', typeName: 'Rollback', tx });
              throw new Error('force rollback');
            },
            { repos: [AppTemplateTypeRepoToken] }
          )
        ).rejects.toThrow('force rollback');
        expect(await repo.findByTypeId({ typeId: 'rollback-type' })).toBeNull();
      });

      it('distinguishes trailing-space typeId literals and persists unbounded typeId and typeName', async () => {
        const longName = '类'.repeat(256);
        const hugeName = 'A'.repeat(70_000);
        const longTypeId129 = `type-${'x'.repeat(124)}`;
        const hugeTypeId = `type-${'标'.repeat(25_000)}`;
        const base = await repo.upsert({ typeId: 'cat', typeName: longName, typeOrder: 1 });
        const spaced = await repo.upsert({ typeId: 'cat ', typeName: hugeName, typeOrder: 2 });

        expect(base._id).not.toBe(spaced._id);
        expect((await repo.findByTypeId({ typeId: 'cat' }))?.typeName).toBe(longName);
        expect((await repo.findByTypeId({ typeId: 'cat ' }))?.typeName).toBe(hugeName);

        await repo.updateOrders({ types: [{ typeId: 'cat ', typeOrder: 9 }] });
        expect((await repo.findByTypeId({ typeId: 'cat' }))?.typeOrder).toBe(1);
        expect((await repo.findByTypeId({ typeId: 'cat ' }))?.typeOrder).toBe(9);

        expect(await repo.deleteByTypeId({ typeId: 'cat ' })).toBe(1);
        expect(await repo.findByTypeId({ typeId: 'cat ' })).toBeNull();
        expect((await repo.findByTypeId({ typeId: 'cat' }))?.typeName).toBe(longName);

        // 129 字符与 >64KB UTF-8 typeId 双端无损往返
        await repo.upsert({ typeId: longTypeId129, typeName: 'Len 129', typeOrder: 3 });
        expect(await repo.findByTypeId({ typeId: longTypeId129 })).toMatchObject({
          typeId: longTypeId129,
          typeName: 'Len 129',
          typeOrder: 3
        });
        await repo.upsert({ typeId: hugeTypeId, typeName: 'Huge TypeId', typeOrder: 4 });
        expect(await repo.findByTypeId({ typeId: hugeTypeId })).toMatchObject({
          typeId: hugeTypeId,
          typeName: 'Huge TypeId',
          typeOrder: 4
        });
        expect(await repo.deleteByTypeId({ typeId: longTypeId129 })).toBe(1);
        expect(await repo.deleteByTypeId({ typeId: hugeTypeId })).toBe(1);
        expect(await repo.findByTypeId({ typeId: hugeTypeId })).toBeNull();
      });

      it('uses fg_app_tpl_types_type_id_hash index in live SeekDB EXPLAIN plans', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const noise = Array.from({ length: 220 }, (_, i) => ({
          _id: createEntityId(),
          type_id: `noise-type-${i}`,
          type_name: `Noise Type ${i}`,
          type_order: i
        }));
        await obDb.insertInto(AppTemplateTypeTableName).values(noise).execute();
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTypeTableName}\``).execute(obDb);

        const runtime = getDbRuntime();
        const [findPlan] = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () => repo.findByTypeId({ typeId: 'noise-type-50' })
        });
        expect(findPlan).toContain('app_template_types(fg_app_tpl_types_type_id_hash)');
        expect(findPlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*app_template_types/);

        const [deletePlan] = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () => repo.deleteByTypeId({ typeId: 'noise-type-50' })
        });
        expect(deletePlan).toContain('app_template_types(fg_app_tpl_types_type_id_hash)');
        expect(deletePlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*app_template_types/);
      });
    });
  }
});

describe('AppTemplateTypeRepository MongoDB legacy schema & index guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves collection compatibility, index purity, bidirectional reads, CRUD semantics and nativeTx sessions', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 按旧 templateTypeSchema.ts 精确构造两参数模型并写入存量数据
      const LegacyTemplateTypeSchema = new Schema({
        typeName: {
          type: String,
          required: true
        },
        typeId: {
          type: String,
          required: true
        },
        typeOrder: {
          type: Number,
          default: 0
        }
      });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('app_template_types', LegacyTemplateTypeSchema);
      expect(legacyModel.collection.name).toBe('app_template_types');
      expect(legacyModel.collection.name).toBe(appTemplateTypeMongoCollection.name);

      await legacyModel.create({
        _id: new Types.ObjectId(createEntityId()),
        typeId: 'legacy-type',
        typeName: 'Legacy Type',
        typeOrder: 3
      });

      // 写入一条缺失 typeOrder 的更早期存量记录，验证读路径默认归一化为 0
      await db.collection(AppTemplateTypeCollectionName).insertOne({
        _id: new Types.ObjectId(createEntityId()),
        typeId: 'legacy-null-order',
        typeName: 'Legacy Null Order',
        typeOrder: null
      });

      // 2. 校验无二级索引表的原位同步与索引零漂移
      const { report: syncReport } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: appTemplateTypeMongoCollection,
        legacyIndexes: []
      });
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting).toEqual([]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [appTemplateTypeMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      // 3. 验证旧写新读归一化
      const repo = injectRepo(AppTemplateTypeRepoToken);
      const legacyRead = await repo.findByTypeId({ typeId: 'legacy-type' });
      expect(legacyRead).toMatchObject({
        typeId: 'legacy-type',
        typeName: 'Legacy Type',
        typeOrder: 3
      });
      const legacyNullOrder = await repo.findByTypeId({ typeId: 'legacy-null-order' });
      expect(legacyNullOrder?.typeOrder).toBe(0);

      // 4. 验证 upsert 默认 typeOrder 与不覆盖既有 typeOrder 语义（initAppTemplateTypes）
      const createdByInit = await repo.upsert({
        typeId: 'init-type',
        typeName: 'Initial Name'
      });
      expect(createdByInit.typeOrder).toBe(0);

      await repo.upsert({
        typeId: 'init-type',
        typeName: 'Custom Ordered',
        typeOrder: 5
      });
      // 再次不传 typeOrder 调用 upsert，应仅更新 typeName 而保留 typeOrder: 5
      const updatedNameOnly = await repo.upsert({
        typeId: 'init-type',
        typeName: 'Renamed Init Type'
      });
      expect(updatedNameOnly).toMatchObject({
        typeId: 'init-type',
        typeName: 'Renamed Init Type',
        typeOrder: 5
      });

      // 新写旧读兼容
      const rawNewDoc = await legacyModel.findOne({ typeId: 'init-type' }).lean();
      expect(rawNewDoc).toMatchObject({
        typeId: 'init-type',
        typeName: 'Renamed Init Type',
        typeOrder: 5
      });

      // 5. 验证 list 排序、上限钳制、投影及只读副本路由
      await repo.updateOrders({
        types: [
          { typeId: 'legacy-type', typeOrder: 1 },
          { typeId: 'init-type', typeOrder: 2 }
        ]
      });
      await repo.updateOrders({ types: [] });

      const model = getDbRuntime().bindMongoModel<AppTemplateTypeDoc, Model<AppTemplateTypeDoc>>(
        appTemplateTypeMongoCollection
      );
      const findSpy = vi.spyOn(model, 'find');
      try {
        const listed = await repo.list({ useReadReplica: true });
        expect(listed.map((item) => item.typeId)).toEqual([
          'legacy-null-order',
          'legacy-type',
          'init-type'
        ]);
        const queryResult = findSpy.mock.results[0];
        if (queryResult?.type === 'return') {
          expect(queryResult.value.projection()).toEqual({
            _id: 1,
            typeId: 1,
            typeName: 1,
            typeOrder: 1
          });
          expect(queryResult.value.getOptions().readPreference).toBe('secondaryPreferred');
        }
      } finally {
        findSpy.mockRestore();
      }

      const batchSpy = vi.spyOn(model, 'find');
      try {
        const batched = await repo.list({ batchSize: 2 });
        expect(batched.map((item) => item.typeId)).toEqual([
          'legacy-null-order',
          'legacy-type',
          'init-type'
        ]);
        expect(batchSpy).toHaveBeenCalledTimes(2);
      } finally {
        batchSpy.mockRestore();
      }

      // 6. 验证脏数据在 list 中 Warn&Skip，在单条 findByTypeId 中 fail-fast 抛 DbRecordCorruptedError
      await db.collection(AppTemplateTypeCollectionName).insertOne({
        _id: new Types.ObjectId(createEntityId()),
        typeId: 'corrupted-type',
        typeName: 12345,
        typeOrder: 99
      });
      const afterCorruptedList = await repo.list();
      expect(afterCorruptedList.some((row) => row.typeId === 'corrupted-type')).toBe(false);
      await expect(repo.findByTypeId({ typeId: 'corrupted-type' })).rejects.toThrow(
        DbRecordCorruptedError
      );
      await db.collection(AppTemplateTypeCollectionName).deleteOne({ typeId: 'corrupted-type' });

      // 7. 验证 deleteByTypeId 命中返回 1、未命中返回 0
      expect(await repo.deleteByTypeId({ typeId: 'legacy-null-order' })).toBe(1);
      expect(await repo.deleteByTypeId({ typeId: 'non-existent' })).toBe(0);

      // 7b. 写入 501 条分类（超出默认 500 批大小）验证分批游标全量读取与跨批排序不截断
      const bulkTypes = Array.from({ length: 501 }, (_, idx) => ({
        _id: new Types.ObjectId(),
        typeId: `bulk-type-${idx}`,
        typeName: `Bulk Type ${idx}`,
        typeOrder: idx === 500 ? -5 : 100 + idx
      }));
      await db.collection(AppTemplateTypeCollectionName).insertMany(bulkTypes);
      const bulkSpy = vi.spyOn(model, 'find');
      try {
        const allBulk = await repo.list();
        expect(allBulk.length).toBeGreaterThanOrEqual(501);
        expect(bulkSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(allBulk[0]?.typeId).toBe('bulk-type-500');
        expect(allBulk.some((row) => row.typeId === 'bulk-type-499')).toBe(true);
      } finally {
        bulkSpy.mockRestore();
        await db
          .collection(AppTemplateTypeCollectionName)
          .deleteMany({ typeId: { $regex: '^bulk-type-' } });
      }

      // 8. 验证事务内 nativeTx (.session) 透传与提交/回滚语义
      const findTxSpy = vi.spyOn(model, 'find');
      const findOneTxSpy = vi.spyOn(model, 'findOne');
      const findOneAndUpdateTxSpy = vi.spyOn(model, 'findOneAndUpdate');
      const bulkWriteTxSpy = vi.spyOn(model, 'bulkWrite');
      const deleteOneTxSpy = vi.spyOn(model, 'deleteOne');

      try {
        await runInTransaction(
          async (tx) => {
            const expectedSession = unwrapMongoSession(tx, 'main');
            expect(expectedSession).toBeDefined();

            await repo.upsert({ typeId: 'tx-type', typeName: 'In Tx', typeOrder: 10, tx });
            await repo.updateOrders({ types: [{ typeId: 'tx-type', typeOrder: 11 }], tx });
            await repo.findByTypeId({ typeId: 'tx-type', tx });
            await repo.list({ tx });
            await repo.deleteByTypeId({ typeId: 'tx-type', tx });

            const getCallSession = (
              call: readonly unknown[] | undefined,
              index: number
            ): unknown => {
              const opts = call?.[index];
              return typeof opts === 'object' && opts !== null && 'session' in opts
                ? opts.session
                : undefined;
            };

            expect(findOneAndUpdateTxSpy.mock.calls[0]?.[2]?.session).toBe(expectedSession);
            expect(bulkWriteTxSpy.mock.calls[0]?.[1]?.session).toBe(expectedSession);
            expect(getCallSession(findOneTxSpy.mock.calls[0], 2)).toBe(expectedSession);
            expect(getCallSession(findTxSpy.mock.calls[0], 2)).toBe(expectedSession);
            expect(getCallSession(deleteOneTxSpy.mock.calls[0], 1)).toBe(expectedSession);
          },
          { repos: [AppTemplateTypeRepoToken] }
        );
      } finally {
        findTxSpy.mockRestore();
        findOneTxSpy.mockRestore();
        findOneAndUpdateTxSpy.mockRestore();
        bulkWriteTxSpy.mockRestore();
        deleteOneTxSpy.mockRestore();
      }

      await expect(
        runInTransaction(
          async (tx) => {
            await repo.upsert({ typeId: 'rollback-type', typeName: 'Should Rollback', tx });
            throw new Error('force rollback');
          },
          { repos: [AppTemplateTypeRepoToken] }
        )
      ).rejects.toThrow('force rollback');
      expect(await repo.findByTypeId({ typeId: 'rollback-type' })).toBeNull();
    } finally {
      await harness.close();
    }
  });
});
