import { Mongoose, Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  isMongoIndexScanStage,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import {
  ImageCollectionName,
  imageMongoCollection,
  type ImageMongoDoc
} from '../../../../db/repos/image/mongo/schema';

describe('ImageRepository Phase 1A dialect & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(ImageRepoToken);
    const id = createEntityId();
    const teamId = createEntityId();

    expect(() => repo.findById({ id })).toThrow(DbConfigurationError);
    expect(() => repo.findById({ id, teamId })).toThrow(/ImageRepository/);
    expect(() =>
      repo.create({
        data: {
          teamId,
          binary: Buffer.from([0x89, 0x50, 0x4e, 0x47])
        }
      })
    ).toThrow(DbConfigurationError);
    expect(() => repo.deleteById({ id })).toThrow(DbConfigurationError);
    expect(() => repo.deleteByRelatedIds({ teamId, relatedIds: ['rel-1'] })).toThrow(
      DbConfigurationError
    );
    expect(() => repo.deleteByTeam({ teamId })).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [imageMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('ImageRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [imageMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ImageRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('normalizes IDs, binary subarrays (no slab leak), BSON Binary reads, optional Dates, and legacy metadata nulls', async () => {
        const id = createEntityId();
        const teamId = createEntityId();
        const createTime = new Date(Date.now() - 10 * 60 * 1000);
        const expiredTime = new Date(Date.now() + 60 * 60 * 1000);
        // 构造带有非零 byteOffset 的 Uint8Array 切片，验证序列化与回读严格保持精确字节边界。
        const outerSlab = new Uint8Array([0x00, 0xff, 0xd8, 0xff, 0xe0, 0x99]);
        const slicedPayload = outerSlab.subarray(1, 5);
        const expectedBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

        const created = await repo.create({
          data: {
            _id: id.toUpperCase(),
            teamId: teamId.toUpperCase(),
            binary: slicedPayload,
            createTime,
            expiredTime,
            metadata: {
              mime: 'image/jpeg',
              relatedId: 'rel-001',
              legacyExtra: 'preserved'
            }
          }
        });

        expect(created._id).toBe(id);
        expect(created.teamId).toBe(teamId);
        expect(Buffer.isBuffer(created.binary)).toBe(true);
        expect(Object.getPrototypeOf(created.binary)).toBe(Buffer.prototype);
        expect(created.binary.equals(expectedBuffer)).toBe(true);
        expect(created.binary.byteLength).toBe(4);
        expect(created.createTime).toEqual(createTime);
        expect(created.expiredTime).toEqual(expiredTime);
        expect(created.metadata).toEqual({
          mime: 'image/jpeg',
          relatedId: 'rel-001',
          legacyExtra: 'preserved'
        });

        // 大小写 EntityId 均可读出；附带 teamId 时隔离异团队访问
        const loaded = await repo.findById({ id: id.toUpperCase(), teamId: teamId.toUpperCase() });
        expect(loaded).not.toBeNull();
        expect(loaded?._id).toBe(id);
        expect(loaded?.teamId).toBe(teamId);
        expect(Buffer.isBuffer(loaded?.binary)).toBe(true);
        expect(Object.getPrototypeOf(loaded?.binary)).toBe(Buffer.prototype);
        expect(loaded?.binary.equals(expectedBuffer)).toBe(true);
        expect(loaded?.metadata).toEqual({
          mime: 'image/jpeg',
          relatedId: 'rel-001',
          legacyExtra: 'preserved'
        });

        expect(await repo.findById({ id, teamId: createEntityId() })).toBeNull();
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id, teamId: 'invalid-team' })).toBeNull();

        // 存量历史文档中缺失或为 null 的可选日期/metadata 字段需归一化为 undefined，且不丢失透传字段
        const legacyNullFieldsId = createEntityId();
        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNullFieldsId),
            teamId: new Types.ObjectId(teamId),
            binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
            createTime: null,
            expiredTime: null,
            metadata: {
              mime: null,
              relatedId: null,
              legacyTag: 'v1'
            }
          }
        });
        const legacyNullRow = await repo.findById({ id: legacyNullFieldsId });
        expect(legacyNullRow).not.toBeNull();
        expect(legacyNullRow?.createTime).toBeUndefined();
        expect(legacyNullRow?.expiredTime).toBeUndefined();
        expect(legacyNullRow?.metadata).toEqual({
          mime: undefined,
          relatedId: null,
          legacyTag: 'v1'
        });

        const legacyNullMetaId = createEntityId();
        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNullMetaId),
            teamId: new Types.ObjectId(teamId),
            binary: Buffer.from([0x47, 0x49, 0x46, 0x38]),
            metadata: null
          }
        });
        const legacyNullMetaRow = await repo.findById({ id: legacyNullMetaId });
        expect(legacyNullMetaRow?.metadata).toBeUndefined();
      });

      it('wraps duplicate _id conflict into DbUniqueConflictError', async () => {
        const duplicatedId = createEntityId();
        const teamId = createEntityId();

        await repo.create({
          data: {
            _id: duplicatedId,
            teamId,
            binary: Buffer.from('first-image')
          }
        });

        let caught: unknown;
        try {
          await repo.create({
            data: {
              _id: duplicatedId,
              teamId,
              binary: Buffer.from('second-image')
            }
          });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(DbUniqueConflictError);
        if (caught instanceof DbUniqueConflictError) {
          expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(caught.table).toBe(ImageCollectionName);
        }
      });

      it('fails fast on corrupted single rows', async () => {
        const teamId = createEntityId();

        const badBinaryId = createEntityId();
        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(badBinaryId),
            teamId: new Types.ObjectId(teamId),
            binary: 'not-a-buffer',
            createTime: new Date()
          }
        });
        await expect(repo.findById({ id: badBinaryId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        const badDateId = createEntityId();
        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(badDateId),
            teamId: new Types.ObjectId(teamId),
            binary: Buffer.from('ok'),
            createTime: '2026-01-01T00:00:00.000Z'
          }
        });
        await expect(repo.findById({ id: badDateId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
      });

      it('deletes by id, relatedIds (tenant-scoped & deduplicated), and teamId', async () => {
        const teamA = createEntityId();
        const teamB = createEntityId();

        const imgA1 = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a1'), metadata: { relatedId: 'rel-1' } }
        });
        const imgA2 = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a2'), metadata: { relatedId: 'rel-1' } }
        });
        const imgA3 = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a3'), metadata: { relatedId: 'rel-2' } }
        });
        const imgAStandalone = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a4'), metadata: { mime: 'image/png' } }
        });
        const imgB1 = await repo.create({
          data: { teamId: teamB, binary: Buffer.from('b1'), metadata: { relatedId: 'rel-1' } }
        });

        expect(await repo.deleteById({ id: 'not-an-id' })).toBe(0);
        expect(await repo.deleteByRelatedIds({ teamId: 'bad-team', relatedIds: ['rel-1'] })).toBe(
          0
        );
        expect(await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: [] })).toBe(0);
        expect(await repo.deleteByTeam({ teamId: 'bad-team' })).toBe(0);

        // 按 relatedIds 删除需严格限定 teamId，并保留同团队无关记录及他团队同 relatedId 记录
        expect(
          await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: ['rel-1', 'rel-1'] })
        ).toBe(2);
        expect(await repo.findById({ id: imgA1._id })).toBeNull();
        expect(await repo.findById({ id: imgA2._id })).toBeNull();
        expect(await repo.findById({ id: imgA3._id })).not.toBeNull();
        expect(await repo.findById({ id: imgAStandalone._id })).not.toBeNull();
        expect(await repo.findById({ id: imgB1._id })).not.toBeNull();

        // 单条 deleteById 幂等返回删除数
        expect(await repo.deleteById({ id: imgA3._id })).toBe(1);
        expect(await repo.deleteById({ id: imgA3._id })).toBe(0);

        // deleteByTeam 仅删除目标团队剩余图片
        expect(await repo.deleteByTeam({ teamId: teamA })).toBe(1);
        expect(await repo.findById({ id: imgAStandalone._id })).toBeNull();
        expect(await repo.findById({ id: imgB1._id })).not.toBeNull();
      });

      it('filters expired images inline via DB server $$NOW while preserving permanent/legacy docs and failing fast on corrupted dates', async () => {
        const teamId = createEntityId();
        const serverNow = await getCurrentMongoServerTime(imageMongoCollection);
        const expiredId = createEntityId();
        const permanentId = createEntityId();
        const activeId = createEntityId();
        const corruptedId = createEntityId();

        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(expiredId),
            teamId: new Types.ObjectId(teamId),
            binary: Buffer.from('expired-img'),
            createTime: new Date(serverNow.getTime() - 10_000),
            expiredTime: new Date(serverNow.getTime() - 1_500)
          }
        });
        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(permanentId),
            teamId: new Types.ObjectId(teamId),
            binary: Buffer.from('permanent-img'),
            createTime: new Date(serverNow.getTime() - 10_000)
          }
        });
        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(activeId),
            teamId: new Types.ObjectId(teamId),
            binary: Buffer.from('active-img'),
            createTime: new Date(serverNow.getTime() - 10_000),
            expiredTime: new Date(serverNow.getTime() + 60 * 60 * 1000)
          }
        });
        await ctx.insertRawRow({
          table: ImageCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedId),
            teamId: new Types.ObjectId(teamId),
            binary: Buffer.from('bad-date-img'),
            createTime: serverNow,
            expiredTime: '2026-01-01T00:00:00.000Z'
          }
        });

        expect(await repo.findById({ id: expiredId, teamId })).toBeNull();
        expect((await repo.findById({ id: permanentId, teamId }))?._id).toBe(permanentId);
        expect((await repo.findById({ id: activeId, teamId }))?._id).toBe(activeId);
        await expect(repo.findById({ id: corruptedId, teamId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
      });

      it('commits with ordered afterCommit hooks and rolls back cleanly on transaction error', async () => {
        const teamId = createEntityId();
        const events: string[] = [];

        const committed = await runInTransaction(async (tx) => {
          const row = await repo.create({
            data: {
              teamId,
              binary: Buffer.from('tx-committed'),
              metadata: { mime: 'image/png', relatedId: 'tx-rel' }
            },
            tx
          });
          tx.afterCommit(() => {
            events.push(`created:${row._id}`);
          });
          return row;
        });

        expect(events).toEqual([`created:${committed._id}`]);
        expect((await repo.findById({ id: committed._id }))?._id).toBe(committed._id);

        const abortedHook = vi.fn();
        const rolledBackRelatedId = `tx-rollback-${createEntityId()}`;
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                teamId,
                binary: Buffer.from('tx-aborted'),
                metadata: { relatedId: rolledBackRelatedId }
              },
              tx
            });
            await repo.deleteById({ id: committed._id, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx failure');
          })
        ).rejects.toThrow('simulated tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect((await repo.findById({ id: committed._id }))?._id).toBe(committed._id);
        expect(await repo.deleteByRelatedIds({ teamId, relatedIds: [rolledBackRelatedId] })).toBe(
          0
        );
      });
    });
  }
});

describe('ImageRepository legacy upgrade, index zero-drift, query explain & hybrid mode', () => {
  it('upgrades legacy MongoDB image collection in-place with zero index drift and bidirectional read/write compatibility', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 模拟迁移前 packages/service/common/file/image/schema.ts 的 2 参数 Model 注册（自动复数化为 images）
      const legacySchema = new Schema(
        {
          teamId: { type: Schema.Types.ObjectId, ref: 'teams', required: true },
          createTime: { type: Date, default: () => new Date() },
          expiredTime: Date,
          binary: Buffer,
          metadata: Object
        },
        { autoIndex: false }
      );
      legacySchema.index({ expiredTime: 1 }, { expireAfterSeconds: 60 * 60 });
      legacySchema.index({ type: 1 });
      legacySchema.index({ teamId: 1, 'metadata.relatedId': 1 });
      legacySchema.index(
        { createTime: 1 },
        { partialFilterExpression: { 'metadata.relatedId': { $exists: true } } }
      );

      // 使用独立 Mongoose 实例验证 2 参数 Model 复数化结果与 ImageCollectionName 一致
      const probeClient = new Mongoose();
      const pluralProbeModel = probeClient.model('image', new Schema({}, { autoIndex: false }));
      expect(pluralProbeModel.collection.name).toBe(ImageCollectionName);

      const legacyModel = harness.client.model('legacy_image_probe', legacySchema, 'images');
      await legacyModel.createCollection();
      await legacyModel.createIndexes();

      const teamId = new Types.ObjectId();
      const legacyCreated = await legacyModel.create({
        teamId,
        binary: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        metadata: { mime: 'image/jpeg', relatedId: 'legacy-rel' }
      });

      const collection = db.collection(ImageCollectionName);
      const indexesBefore = await collection.indexes();

      // 执行新 DAL 集合的只增索引同步与核对，验证零创建、零漂移、零冗余
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [imageMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.ttlUpdated).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [imageMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const indexesAfter = await collection.indexes();
      expect(indexesAfter).toEqual(indexesBefore);

      // 绑定新 DAL 仓储验证双向读写兼容与物理 BSON 类型完全一致
      const repo = injectRepo(ImageRepoToken);
      const oldReadByNew = await repo.findById({
        id: String(legacyCreated._id),
        teamId: teamId.toHexString()
      });
      expect(oldReadByNew?._id).toBe(String(legacyCreated._id));
      expect(oldReadByNew?.binary.equals(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
      expect(oldReadByNew?.metadata).toEqual({ mime: 'image/jpeg', relatedId: 'legacy-rel' });

      const newCreated = await repo.create({
        data: {
          teamId: teamId.toHexString(),
          binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          metadata: { mime: 'image/png', relatedId: undefined }
        }
      });

      const rawDoc = await collection.findOne({ _id: new Types.ObjectId(newCreated._id) });
      expect(rawDoc).not.toBeNull();
      expect(rawDoc?._id).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.createTime).toBeInstanceOf(Date);
      expect(rawDoc?.__v).toBeUndefined();
      // undefined 键在写入 Mixed metadata 时已被剔除，不落库 spurious null
      expect(rawDoc?.metadata).toEqual({ mime: 'image/png' });

      const newReadByOld = await legacyModel.findById(newCreated._id).lean();
      expect(newReadByOld).not.toBeNull();
      expect(String(newReadByOld?.teamId)).toBe(teamId.toHexString());

      // 旧写新读与原样复制回归：历史 Mixed metadata 允许非字符串 relatedId（如数字、ObjectId）
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const legacyNumericRelDoc = await legacyModel.create({
        teamId,
        binary: pngBytes,
        metadata: { mime: 'image/png', relatedId: 12345, extra: 'keep' }
      });
      const legacyOid = new Types.ObjectId();
      const legacyObjectIdRelDoc = await legacyModel.create({
        teamId,
        binary: pngBytes,
        metadata: { mime: 'image/png', relatedId: legacyOid }
      });

      const readNumeric = await repo.findById({
        id: String(legacyNumericRelDoc._id),
        teamId: teamId.toHexString()
      });
      expect(readNumeric?.metadata).toEqual({
        mime: 'image/png',
        relatedId: 12345,
        extra: 'keep'
      });
      const copiedNumeric = await repo.create({
        data: {
          teamId: teamId.toHexString(),
          binary: readNumeric!.binary,
          metadata: readNumeric!.metadata
        }
      });
      expect(copiedNumeric.metadata).toEqual({
        mime: 'image/png',
        relatedId: 12345,
        extra: 'keep'
      });
      const rawCopiedNumeric = await collection.findOne({
        _id: new Types.ObjectId(copiedNumeric._id)
      });
      expect(rawCopiedNumeric?.metadata).toEqual({
        mime: 'image/png',
        relatedId: 12345,
        extra: 'keep'
      });

      const readOid = await repo.findById({
        id: String(legacyObjectIdRelDoc._id),
        teamId: teamId.toHexString()
      });
      expect(readOid?.metadata?.relatedId).toEqual(legacyOid);
      const copiedOid = await repo.create({
        data: {
          teamId: teamId.toHexString(),
          binary: readOid!.binary,
          metadata: readOid!.metadata
        }
      });
      expect(copiedOid.metadata?.relatedId).toEqual(legacyOid);
    } finally {
      await harness.close();
    }
  });

  it('uses explicit projection, replica/primary read preference, and IXSCAN without COLLSCAN on real queries', async () => {
    const harness = await createMongoTestHarness({ collections: [imageMongoCollection] });
    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(ImageCollectionName);
      const targetTeamId = createEntityId();
      const targetRelatedId = 'rel-explain-target';
      await collection.insertMany([
        ...Array.from({ length: 120 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(index % 4 === 0 ? targetTeamId : createEntityId()),
          binary: Buffer.from(`img-${index}`),
          createTime: new Date(),
          metadata: { mime: 'image/png', relatedId: `rel-${index}` }
        })),
        {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(targetTeamId),
          binary: Buffer.from('target-img'),
          createTime: new Date(),
          metadata: { mime: 'image/png', relatedId: targetRelatedId }
        }
      ]);

      const repo = injectRepo(ImageRepoToken);
      const createdTarget = await repo.create({
        data: {
          teamId: targetTeamId,
          binary: Buffer.from('point-lookup'),
          metadata: { mime: 'image/png', relatedId: targetRelatedId }
        }
      });

      const model = harness.getModel<ImageMongoDoc>(imageMongoCollection);

      // 1. findById（只读副本模式）：显式投影 + secondaryPreferred + 无 COLLSCAN
      const findOneSpy = vi.spyOn(model, 'findOne');
      let replicaQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findById({ id: createdTarget._id, useReadReplica: true });
        const result = findOneSpy.mock.results[0];
        if (result?.type === 'return') {
          replicaQuery = result.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(replicaQuery).toBeDefined();
      expect(replicaQuery?.projection()).toEqual({
        _id: 1,
        teamId: 1,
        binary: 1,
        createTime: 1,
        expiredTime: 1,
        metadata: 1,
        __dbNow: '$$NOW'
      });
      expect(replicaQuery?.getOptions().readPreference).toBe('secondaryPreferred');

      const replicaExplain = MongoExplainStatsSchema.parse(
        await replicaQuery!.clone().explain('executionStats')
      );
      const replicaStages = collectMongoWinningPlanStages(replicaExplain);
      expect(replicaStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(replicaStages.some((stage) => stage.stage === 'SORT')).toBe(false);

      // 2. findById（事务内即使传 useReadReplica: true 也必须强制走主库读取己之写）
      const txFindSpy = vi.spyOn(model, 'findOne');
      let txQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await runInTransaction(async (tx) => {
          const hit = await repo.findById({
            id: createdTarget._id,
            teamId: targetTeamId,
            tx,
            useReadReplica: true
          });
          expect(hit?._id).toBe(createdTarget._id);
        });
        const result = txFindSpy.mock.results[0];
        if (result?.type === 'return') {
          txQuery = result.value;
        }
      } finally {
        txFindSpy.mockRestore();
      }
      expect(txQuery?.getOptions().readPreference).toBeUndefined();

      // 3. deleteByRelatedIds / deleteByTeam 捕获真实 Query filter 并验证命中 teamId_1_metadata.relatedId_1 索引
      const deleteSpy = vi.spyOn(model, 'deleteMany');
      let relatedQuery: ReturnType<typeof model.deleteMany> | undefined;
      let teamQuery: ReturnType<typeof model.deleteMany> | undefined;
      try {
        expect(
          await repo.deleteByRelatedIds({ teamId: targetTeamId, relatedIds: [targetRelatedId] })
        ).toBe(2);
        const relatedResult = deleteSpy.mock.results[0];
        if (relatedResult?.type === 'return') {
          relatedQuery = relatedResult.value;
        }

        const teamProbeCount = await repo.deleteByTeam({ teamId: targetTeamId });
        expect(teamProbeCount).toBeGreaterThan(0);
        const teamResult = deleteSpy.mock.results[1];
        if (teamResult?.type === 'return') {
          teamQuery = teamResult.value;
        }
      } finally {
        deleteSpy.mockRestore();
      }

      expect(relatedQuery).toBeDefined();
      expect(teamQuery).toBeDefined();

      const relatedExplain = MongoExplainStatsSchema.parse(
        await relatedQuery!.clone().explain('executionStats')
      );
      const relatedStages = collectMongoWinningPlanStages(relatedExplain);
      expect(relatedStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        relatedStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_metadata.relatedId_1'))
      ).toBe(true);

      const teamExplain = MongoExplainStatsSchema.parse(
        await teamQuery!.clone().explain('executionStats')
      );
      const teamStages = collectMongoWinningPlanStages(teamExplain);
      expect(teamStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        teamStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_metadata.relatedId_1'))
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase or log-datasource transactions', async () => {
    await runPhase1AHybridVerification({
      collections: [imageMongoCollection],
      verify: async ({
        foreignOceanBaseSession,
        getOceanBaseTxCalls,
        assertRejectsOceanBaseTx
      }) => {
        const repo = injectRepo(ImageRepoToken);
        const teamId = createEntityId();

        // 显式 { dialect: 'mongo' } 事务在混合模式下可正常提交与回滚
        const committed = await runInTransaction(
          async (mongoTx) =>
            repo.create({
              data: {
                teamId,
                binary: Buffer.from('hybrid-ok'),
                metadata: { mime: 'image/png', relatedId: 'hybrid-rel' }
              },
              tx: mongoTx
            }),
          { dialect: 'mongo' }
        );
        expect(getOceanBaseTxCalls()).toBe(0);
        expect((await repo.findById({ id: committed._id }))?._id).toBe(committed._id);

        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.deleteById({ id: committed._id, tx: mongoTx });
              throw new Error('rollback hybrid mongo tx');
            },
            { dialect: 'mongo' }
          )
        ).rejects.toThrow('rollback hybrid mongo tx');
        expect((await repo.findById({ id: committed._id }))?._id).toBe(committed._id);

        // 传入 oceanbase 或 log 数据源 DbSession（含非法 ID / 空数组分支）必须 fail-closed 抛 DbConfigurationError
        await assertRejectsOceanBaseTx((obTx) => repo.findById({ id: committed._id, tx: obTx }));
        await expect(repo.findById({ id: 'invalid', tx: foreignOceanBaseSession })).rejects.toThrow(
          /DbSession dialect mismatch/
        );
        await expect(
          repo.create({
            data: { teamId, binary: Buffer.from('bad') },
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(
          repo.deleteById({ id: committed._id, tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(
          repo.deleteById({ id: 'invalid', tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(
          repo.deleteByRelatedIds({
            teamId,
            relatedIds: ['hybrid-rel'],
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(
          repo.deleteByRelatedIds({ teamId, relatedIds: [], tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(repo.deleteByTeam({ teamId, tx: foreignOceanBaseSession })).rejects.toThrow(
          /DbSession dialect mismatch/
        );
        await expect(
          repo.deleteByTeam({ teamId: 'invalid', tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);

        await expect(
          runInTransaction((logSession) => repo.findById({ id: 'invalid', tx: logSession }), {
            dialect: 'mongo',
            datasource: 'log'
          })
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) =>
              repo.create({
                data: { teamId, binary: Buffer.from('bad-log') },
                tx: logSession
              }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction((logSession) => repo.deleteById({ id: 'invalid', tx: logSession }), {
            dialect: 'mongo',
            datasource: 'log'
          })
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) => repo.deleteByRelatedIds({ teamId, relatedIds: [], tx: logSession }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) => repo.deleteByTeam({ teamId: 'invalid', tx: logSession }),
            {
              dialect: 'mongo',
              datasource: 'log'
            }
          )
        ).rejects.toThrow(/datasource mismatch/i);
      }
    });
  });
});
