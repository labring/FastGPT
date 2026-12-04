import { Schema, Types, type Model } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/base';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness
} from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { AppTemplateTypeRepoToken } from '@fastgpt/dal/db/repos/appTemplateType/repo';
import {
  AppTemplateTypeCollectionName,
  appTemplateTypeMongoCollection,
  type AppTemplateTypeDoc
} from '../../../../db/repos/appTemplateType/mongo/schema';

describe('AppTemplateTypeRepository Phase 1A dialect, legacy schema & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect across all methods', async () => {
    const repo = injectRepo(AppTemplateTypeRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.list(),
        () => repo.findByTypeId({ typeId: 'agent' }),
        () => repo.upsert({ typeId: 'agent', typeName: 'Agent' }),
        () => repo.updateOrders({ types: [] }),
        () => repo.deleteByTypeId({ typeId: 'agent' })
      ],
      expectedMessagePattern: /AppTemplateTypeRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [appTemplateTypeMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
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

            expect(findOneAndUpdateTxSpy.mock.calls[0]?.[2]?.session).toBe(expectedSession);
            expect(bulkWriteTxSpy.mock.calls[0]?.[1]?.session).toBe(expectedSession);
            expect(findOneTxSpy.mock.calls[0]?.[2]?.session).toBe(expectedSession);
            expect(findTxSpy.mock.calls[0]?.[2]?.session).toBe(expectedSession);
            expect(deleteOneTxSpy.mock.calls[0]?.[1]?.session).toBe(expectedSession);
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

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase/log DbSessions', async () => {
    const obTxRunner = vi.fn<DbTransactionRunner>(async ({ execute }) =>
      execute({ engine: 'oceanbase-mock' })
    );
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [appTemplateTypeMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    try {
      const repo = injectRepo(AppTemplateTypeRepoToken);

      const created = await runInTransaction(
        async (mongoTx) =>
          repo.upsert({ typeId: 'hybrid-type', typeName: 'Hybrid Type', tx: mongoTx }),
        { repos: [AppTemplateTypeRepoToken] }
      );
      expect(created.typeId).toBe('hybrid-type');
      expect(obTxRunner).not.toHaveBeenCalled();

      await expect(
        runInTransaction(
          async (mongoTx) => {
            await repo.deleteByTypeId({ typeId: 'hybrid-type', tx: mongoTx });
            throw new Error('simulated hybrid rollback');
          },
          { repos: [AppTemplateTypeRepoToken] }
        )
      ).rejects.toThrow('simulated hybrid rollback');
      expect(await repo.findByTypeId({ typeId: 'hybrid-type' })).not.toBeNull();
      expect(obTxRunner).not.toHaveBeenCalled();

      const expectRejectsOceanBaseTx = async (
        fn: (obTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ) => {
        await expect(runInTransaction(fn)).rejects.toThrow(/DbSession dialect mismatch/);
      };

      await expectRejectsOceanBaseTx((obTx) => repo.list({ tx: obTx }));
      await expectRejectsOceanBaseTx((obTx) =>
        repo.findByTypeId({ typeId: 'hybrid-type', tx: obTx })
      );
      await expectRejectsOceanBaseTx((obTx) =>
        repo.upsert({ typeId: 'ob-reject', typeName: 'OB Reject', tx: obTx })
      );
      await expectRejectsOceanBaseTx((obTx) => repo.updateOrders({ types: [], tx: obTx }));
      await expectRejectsOceanBaseTx((obTx) =>
        repo.deleteByTypeId({ typeId: 'hybrid-type', tx: obTx })
      );
      expect(obTxRunner).toHaveBeenCalledTimes(5);

      const expectRejectsLogTx = async (
        fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ) => {
        await expect(runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })).rejects.toThrow(
          /datasource mismatch/i
        );
      };

      await expectRejectsLogTx((logTx) => repo.list({ tx: logTx }));
      await expectRejectsLogTx((logTx) => repo.findByTypeId({ typeId: 'hybrid-type', tx: logTx }));
      await expectRejectsLogTx((logTx) =>
        repo.upsert({ typeId: 'log-reject', typeName: 'Log Reject', tx: logTx })
      );
      await expectRejectsLogTx((logTx) => repo.updateOrders({ types: [], tx: logTx }));
      await expectRejectsLogTx((logTx) =>
        repo.deleteByTypeId({ typeId: 'hybrid-type', tx: logTx })
      );
    } finally {
      await harness.close();
    }
  });
});
