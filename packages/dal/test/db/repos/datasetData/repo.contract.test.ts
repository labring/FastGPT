import { Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  MAX_MONGO_INSERT_CHUNK_SIZE
} from '@fastgpt/dal/db/mongo/query';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { getDbRuntime } from '../../../../db/runtime';
import { runInTransaction } from '../../../../db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  datasetDataMongoCollection,
  type DatasetDataMongoDoc
} from '../../../../db/repos/datasetData/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [datasetDataMongoCollection]
});

describe.each(backends)('DatasetDataRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetDataRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetDataRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('collects usable vector IDs despite unrelated dirty fields and deletes only the scoped batch', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const _id = new Types.ObjectId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id,
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        imageId: 42,
        indexes: [{ dataId: 'vec' }, { dataId: 42 }, null]
      }
    });
    const scope = { teamId, datasetId };
    const ids = [String(_id)];
    expect(await repo.deleteBatch({ ...scope, ids: [] })).toBe(0);
    expect(await repo.deleteBatch({ teamId, datasetId: createEntityId(), ids })).toBe(0);
    expect(await repo.listDeletionBatch({ ...scope, collectionIds: 'all' })).toMatchObject([
      { _id: String(_id), collectionId, vectorIds: ['vec'] }
    ]);
    expect(await repo.deleteBatch({ ...scope, ids })).toBe(1);
  });

  it('creates (including chunked > MAX_MONGO_INSERT_CHUNK_SIZE), reads full/narrow DTOs, and normalizes legacy .lean() dirty rows', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const presetId = createEntityId();

    const [created] = await repo.createMany({
      items: [
        {
          _id: presetId,
          teamId: teamId.toUpperCase(),
          tmbId,
          datasetId,
          collectionId,
          q: 'Primary Question',
          a: 'Primary Answer',
          imageId: `dataset/${datasetId}/img.png`,
          imageDescMap: { 'img.png': 'Diagram' },
          metadata: { page: 1 },
          history: [{ q: 'Old Q', a: 'Old A', updateTime: new Date('2025-01-01T00:00:00Z') }],
          indexes: [
            {
              type: DatasetDataIndexTypeEnum.default,
              dataId: 'vec-1',
              text: 'Primary Question'
            },
            {
              type: DatasetDataIndexTypeEnum.custom,
              dataId: 'vec-custom',
              text: 'Custom cue'
            }
          ],
          chunkIndex: 3,
          synonymVersion: 2
        }
      ]
    });

    expect(created._id).toBe(presetId);
    expect(created.teamId).toBe(teamId);
    expect(created.indexes).toHaveLength(2);

    const found = await repo.findById({ id: presetId });
    expect(found).toMatchObject({
      _id: presetId,
      q: 'Primary Question',
      a: 'Primary Answer',
      chunkIndex: 3,
      synonymVersion: 2
    });

    const quoteDetail = await repo.findQuoteDetailById({ id: presetId });
    expect(quoteDetail).toEqual({
      _id: presetId,
      collectionId,
      q: 'Primary Question',
      a: 'Primary Answer',
      imageId: `dataset/${datasetId}/img.png`
    });

    const rebuildSnapshot = await repo.findRebuildSnapshotById({ id: presetId });
    expect(rebuildSnapshot).toMatchObject({
      _id: presetId,
      teamId,
      datasetId,
      collectionId,
      synonymVersion: 2
    });

    // 验证 chunked createMany 超过单批上限且不丢数据
    const chunkCount = MAX_MONGO_INSERT_CHUNK_SIZE + 5;
    const bulkItems = Array.from({ length: chunkCount }, (_, index) => ({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: `Bulk chunk ${index}`,
      chunkIndex: index + 10
    }));
    const bulkCreated = await repo.createMany({ items: bulkItems });
    expect(bulkCreated).toHaveLength(chunkCount);

    // 非法 ID 只读安全返回 null/[]/false，不抛出 CastError
    expect(await repo.findById({ id: 'not-an-oid' })).toBeNull();
    expect(await repo.findQuoteDetailById({ id: 'not-an-oid' })).toBeNull();
    expect(await repo.existsExactContent({ teamId: 'bad', datasetId, collectionId, q: 'x' })).toBe(
      false
    );
    expect(
      await repo.findRecallItemsByVectorIds({
        teamId: 'bad',
        datasetIds: [datasetId],
        collectionIds: [collectionId],
        vectorIds: ['vec-1']
      })
    ).toEqual([]);

    // 写入历史脏文档：枚举值漂移、null 字段、旧时间戳 string、坏索引/历史/图片映射/元数据要素
    const dirtyId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: dirtyId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        q: null,
        a: null,
        imageId: 'dirty-image-key',
        imageDescMap: { ok: 'kept-caption', bad: 123 },
        metadata: 'corrupt-metadata-string',
        history: [null, { q: 'kept-h', a: null, updateTime: '2025-02-02T00:00:00.000Z' }],
        indexes: [
          { type: 'legacy_unknown_type', text: 'kept', dataId: 'vec-legacy' },
          null,
          { text: 123 }
        ],
        draftIndexes: [null, { type: 'legacy_draft', text: 'kept-draft' }],
        createTime: '',
        updateTime: '2025-02-02T00:00:00.000Z',
        chunkIndex: null,
        indexStatus: 'legacy_status_v1',
        indexError: null
      }
    });

    const dirtyArchiveId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: dirtyArchiveId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        q: 'archive-dirty',
        imageId: 'archive/dirty.png',
        chunkIndex: 'not-a-number',
        updateTime: new Date('2025-02-03T00:00:00.000Z')
      }
    });

    const dirtyFull = await repo.findById({ id: dirtyId.toHexString() });
    expect(dirtyFull).not.toBeNull();
    expect(dirtyFull?.q).toBe('');
    expect(dirtyFull?.a).toBeUndefined();
    expect(dirtyFull?.createTime).toBeUndefined();
    expect(dirtyFull?.updateTime).toEqual(new Date('2025-02-02T00:00:00.000Z'));
    expect(dirtyFull?.imageDescMap).toEqual({ ok: 'kept-caption' });
    expect(dirtyFull?.metadata).toBeUndefined();
    expect(dirtyFull?.history).toEqual([
      { q: 'kept-h', updateTime: new Date('2025-02-02T00:00:00.000Z') }
    ]);
    expect(dirtyFull?.indexes).toHaveLength(1);
    expect(dirtyFull?.indexes[0]?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(dirtyFull?.draftIndexes).toEqual([{ type: UNKNOWN_ENUM_VALUE, text: 'kept-draft' }]);
    expect(dirtyFull?.indexStatus).toBe(UNKNOWN_ENUM_VALUE);

    // 区分历史缺省/null（分别回退 custom 与 undefined）与显式未知高版本枚举（回退 unknown）
    const legacyMissingId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: legacyMissingId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        q: 'legacy-missing',
        indexes: [
          { text: 'missing-type', dataId: 'vec-missing-type' },
          { type: null, text: 'null-type', dataId: 'vec-null-type' }
        ],
        draftIndexes: [{ text: 'missing-draft-type' }],
        indexStatus: null
      }
    });
    const legacyMissingFull = await repo.findById({ id: legacyMissingId.toHexString() });
    expect(legacyMissingFull?.indexes.map((item) => item.type)).toEqual([
      DatasetDataIndexTypeEnum.custom,
      DatasetDataIndexTypeEnum.custom
    ]);
    expect(legacyMissingFull?.draftIndexes).toEqual([
      { type: DatasetDataIndexTypeEnum.custom, text: 'missing-draft-type' }
    ]);
    expect(legacyMissingFull?.indexStatus).toBeUndefined();

    // 窄读批查询（recall/quote/synonym）面对嵌套脏字段不整行崩溃丢弃，archive 游标不因脏 chunkIndex 丢行
    const dirtyRecall = await repo.findRecallItemsByVectorIds({
      teamId,
      datasetIds: [datasetId],
      collectionIds: [collectionId],
      vectorIds: ['vec-legacy']
    });
    expect(dirtyRecall).toHaveLength(1);
    expect(dirtyRecall[0]?._id).toBe(dirtyId.toHexString());
    expect(dirtyRecall[0]?.imageDescMap).toEqual({ ok: 'kept-caption' });
    expect(dirtyRecall[0]?.metadata).toBeUndefined();

    const dirtyQuotes = await repo.findQuoteItemsByIds({
      ids: [dirtyId.toHexString()],
      collectionIds: [collectionId]
    });
    expect(dirtyQuotes).toHaveLength(1);
    expect(dirtyQuotes[0]?.history).toEqual([
      { q: 'kept-h', updateTime: new Date('2025-02-02T00:00:00.000Z') }
    ]);

    const archiveImages: Array<{ _id: string; collectionId: string; imageId: string }> = [];
    for await (const img of repo.iterateArchiveImageFilesByCollectionIds({
      teamId,
      datasetId,
      collectionIds: [collectionId]
    })) {
      archiveImages.push(img);
    }
    expect(archiveImages.map((img) => img.imageId)).toContain('archive/dirty.png');

    // 导出迭代不因脏行静默丢行，单条异常元素隔离
    const collectionRows: Array<{ q: string; a?: string }> = [];
    for await (const row of repo.iterateCollectionExportRows({
      teamId,
      datasetId,
      collectionId
    })) {
      collectionRows.push(row);
    }
    expect(collectionRows.length).toBeGreaterThanOrEqual(chunkCount + 3);

    const backupRows: Array<{ q: string; indexes: unknown[] }> = [];
    for await (const row of repo.iterateBackupExportRows({ teamId, datasetId })) {
      backupRows.push(row);
    }
    expect(backupRows.length).toBeGreaterThanOrEqual(chunkCount + 3);

    // ISO 字符串格式的 updateTime 在精确 Date CAS 下不匹配（与基线 Mongoose updateOne 1:1 一致）
    expect(
      await repo.updateRebuiltIndexes({
        id: dirtyId.toHexString(),
        expectedUpdateTime: new Date('2025-02-02T00:00:00.000Z'),
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-miss', text: 'miss' }]
      })
    ).toBe(0);
    expect(
      await repo.updateContentAndIndexes({
        id: dirtyId.toHexString(),
        q: 'unchanged',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-miss', text: 'miss' }],
        expectedUpdateTime: new Date('2025-02-02T00:00:00.000Z')
      })
    ).toBe(0);
  });

  it('matches baseline updateTime CAS semantics across BSON Date, missing, null, and ISO string', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    // 1. BSON Date：快照返回精确 Date，相同 expectedUpdateTime 命中 1，不同 Date 命中 0
    const bsonDate = new Date('2025-02-02T00:00:00.000Z');
    const [bsonDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'bson date doc',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-old', text: 'old' }],
          updateTime: bsonDate
        }
      ]
    });
    const bsonSnap = await repo.findRebuildSnapshotById({ id: bsonDoc._id });
    expect(bsonSnap?.updateTime).toEqual(bsonDate);
    expect(
      await repo.updateRebuiltIndexes({
        id: bsonDoc._id,
        expectedUpdateTime: new Date('2025-02-02T00:00:01.000Z'),
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-miss', text: 'miss' }]
      })
    ).toBe(0);
    expect(
      await repo.updateRebuiltIndexes({
        id: bsonDoc._id,
        expectedUpdateTime: bsonSnap?.updateTime ?? null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-new', text: 'new' }],
        updateTime: new Date('2025-02-02T01:00:00.000Z')
      })
    ).toBe(1);

    // 2. 缺失 updateTime 字段：快照 updateTime === undefined，传 null 命中 1，并发改写为 BSON Date 后传 null 命中 0
    const missingId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: missingId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        q: 'missing updateTime doc',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-0', text: 'm0' }]
      }
    });
    const missingSnap = await repo.findRebuildSnapshotById({ id: missingId.toHexString() });
    expect(missingSnap).not.toBeNull();
    expect(missingSnap?.updateTime).toBeUndefined();
    expect('updateTime' in missingSnap!).toBe(false);
    expect(
      await repo.updateRebuiltIndexes({
        id: missingId.toHexString(),
        expectedUpdateTime: missingSnap?.updateTime ?? null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-1', text: 'm1' }]
      })
    ).toBe(1);
    expect(
      await repo.updateContentAndIndexes({
        id: missingId.toHexString(),
        q: 'concurrent edit',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-2', text: 'm2' }],
        updateTime: new Date('2025-02-03T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.updateRebuiltIndexes({
        id: missingId.toHexString(),
        expectedUpdateTime: null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-3', text: 'm3' }]
      })
    ).toBe(0);

    // 3. 显式 updateTime: null：快照 updateTime === null（保留键），传 null 命中 1，并发改写为 BSON Date 后传 null 命中 0
    const nullId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: nullId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        q: 'null updateTime doc',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-0', text: 'n0' }],
        updateTime: null
      }
    });
    const nullSnap = await repo.findRebuildSnapshotById({ id: nullId.toHexString() });
    expect(nullSnap).not.toBeNull();
    expect(nullSnap?.updateTime).toBeNull();
    expect('updateTime' in nullSnap!).toBe(true);
    expect(
      await repo.updateRebuiltIndexes({
        id: nullId.toHexString(),
        expectedUpdateTime: nullSnap?.updateTime ?? null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-1', text: 'n1' }]
      })
    ).toBe(1);
    expect(
      await repo.updateContentAndIndexes({
        id: nullId.toHexString(),
        q: 'concurrent edit null',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-2', text: 'n2' }],
        updateTime: new Date('2025-02-03T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.updateRebuiltIndexes({
        id: nullId.toHexString(),
        expectedUpdateTime: null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-3', text: 'n3' }]
      })
    ).toBe(0);

    // 4. ISO 字符串 updateTime：与基线原生 Mongoose updateOne({ _id, updateTime: Date }) 保持 1:1（不把字符串转成匹配，命中 0）
    const isoId = new Types.ObjectId();
    const isoString = '2025-02-02T00:00:00.000Z';
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: isoId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        q: 'iso string updateTime doc',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-i-0', text: 'i0' }],
        updateTime: isoString
      }
    });
    const isoSnap = await repo.findRebuildSnapshotById({ id: isoId.toHexString() });
    expect(isoSnap?.updateTime).toEqual(new Date(isoString));
    expect(
      await repo.updateRebuiltIndexes({
        id: isoId.toHexString(),
        expectedUpdateTime: isoSnap?.updateTime ?? null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-i-1', text: 'i1' }]
      })
    ).toBe(0);
  });

  it('distinguishes explicit null vs missing updateTime on findById while keeping display fallbacks and CAS across all 4 write paths', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const insertDocWithUpdateTimeState = async ({
      suffix,
      indexStatus,
      explicitNull = true
    }: {
      suffix: string;
      indexStatus?: string;
      explicitNull?: boolean;
    }) => {
      const id = new Types.ObjectId();
      await ctx.insertRawRow({
        table: datasetDataMongoCollection.name,
        row: {
          _id: id,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          q: `legacy q ${suffix}`,
          a: `legacy a ${suffix}`,
          indexes: [
            {
              type: DatasetDataIndexTypeEnum.custom,
              dataId: `vec-${suffix}`,
              text: `legacy index ${suffix}`
            }
          ],
          ...(explicitNull ? { updateTime: null } : {}),
          ...(indexStatus ? { indexStatus, indexError: true } : {})
        }
      });
      return id.toHexString();
    };

    const readNullId = await insertDocWithUpdateTimeState({ suffix: 'display-null' });
    const fullSnap = await repo.findById({ id: readNullId });
    expect(fullSnap).not.toBeNull();
    expect(fullSnap?.updateTime).toBeNull();
    expect('updateTime' in fullSnap!).toBe(true);

    const readMissingId = await insertDocWithUpdateTimeState({
      suffix: 'display-missing',
      explicitNull: false
    });
    const missingFullSnap = await repo.findById({ id: readMissingId });
    expect(missingFullSnap).not.toBeNull();
    expect(missingFullSnap?.updateTime).toBeUndefined();
    expect('updateTime' in missingFullSnap!).toBe(false);

    const [recallItem] = await repo.findRecallItemsByVectorIds({
      teamId,
      datasetIds: [datasetId],
      collectionIds: [collectionId],
      vectorIds: ['vec-display-null']
    });
    expect(recallItem?.updateTime).toEqual(new Date(0));

    const [quoteItem] = await repo.findQuoteItemsByIds({
      ids: [readNullId, readMissingId],
      collectionIds: [collectionId]
    });
    expect(quoteItem?.updateTime).toEqual(new Date(0));

    const synonymItems = await repo.findSynonymSnapshotsByIds({
      teamId,
      datasetIds: [datasetId],
      ids: [readNullId, readMissingId]
    });
    expect(synonymItems).toHaveLength(2);
    expect(synonymItems.every((item) => item.updateTime.getTime() === 0)).toBe(true);

    // 1. updateContentAndIndexes: null CAS + history(updateTime: null) 成功，并发写成 BSON Date 后拒绝
    const contentOkId = await insertDocWithUpdateTimeState({
      suffix: 'content-ok',
      indexStatus: DatasetDataIndexStageEnum.index
    });
    const contentOkSnap = await repo.findById({ id: contentOkId });
    expect(contentOkSnap?.updateTime).toBeNull();
    expect(
      await repo.updateContentAndIndexes({
        id: contentOkId,
        q: 'updated content q',
        a: 'updated content a',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-c-ok', text: 'updated' }],
        history: [
          {
            q: contentOkSnap!.q,
            a: contentOkSnap!.a,
            updateTime: contentOkSnap!.updateTime
          }
        ],
        expectedUpdateTime: contentOkSnap!.updateTime,
        expectedIndexStatus: contentOkSnap!.indexStatus,
        expectedIndexErrorMode: 'error',
        synonymVersion: 0,
        clearSynonymRebuildingVersion: true,
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);
    const contentAfter = await repo.findById({ id: contentOkId });
    expect(contentAfter?.history).toEqual([
      { q: 'legacy q content-ok', a: 'legacy a content-ok', updateTime: new Date(0) }
    ]);

    const contentRaceId = await insertDocWithUpdateTimeState({ suffix: 'content-race' });
    const contentRaceSnap = await repo.findById({ id: contentRaceId });
    expect(contentRaceSnap?.updateTime).toBeNull();
    expect(
      await repo.updateContentAndIndexes({
        id: contentRaceId,
        q: 'concurrent writer',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-c-r1', text: 'r1' }],
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.updateContentAndIndexes({
        id: contentRaceId,
        q: 'stale writer',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-c-r2', text: 'r2' }],
        expectedUpdateTime: contentRaceSnap!.updateTime,
        updateTime: new Date('2025-03-01T00:01:00.000Z')
      })
    ).toBe(0);

    // 2. updateSystemIndexesAndContent: null CAS + history(updateTime: null) 成功，并发写成 BSON Date 后拒绝
    const sysOkId = await insertDocWithUpdateTimeState({
      suffix: 'sys-ok',
      indexStatus: DatasetDataIndexStageEnum.index
    });
    const sysOkSnap = await repo.findById({ id: sysOkId });
    expect(sysOkSnap?.updateTime).toBeNull();
    expect(
      await repo.updateSystemIndexesAndContent({
        id: sysOkId,
        q: 'updated sys q',
        a: 'updated sys a',
        history: [{ q: sysOkSnap!.q, a: sysOkSnap!.a, updateTime: sysOkSnap!.updateTime }],
        replaceAllIndexes: true,
        nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-s-ok', text: 'sys' }],
        expectedUpdateTime: sysOkSnap!.updateTime,
        expectedIndexStatus: sysOkSnap!.indexStatus,
        synonymVersion: 0,
        clearSynonymRebuildingVersion: true,
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);

    const sysRaceId = await insertDocWithUpdateTimeState({ suffix: 'sys-race' });
    const sysRaceSnap = await repo.findById({ id: sysRaceId });
    expect(
      await repo.prependCustomIndex({
        id: sysRaceId,
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-s-r0', text: 'r0' },
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: sysRaceId,
        q: 'stale sys q',
        a: 'stale sys a',
        replaceAllIndexes: false,
        nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-s-r1', text: 'r1' }],
        expectedUpdateTime: sysRaceSnap!.updateTime,
        updateTime: new Date('2025-03-01T00:01:00.000Z')
      })
    ).toBe(0);

    // 2b. 历史损坏标量 indexes（非数组）下 updateSystemIndexesAndContent 与 getBackupExportSchema 均不报 Mongo 28651
    const scalarIndexesId = createEntityId();
    const scalarCollectionId = createEntityId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: new Types.ObjectId(scalarIndexesId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(scalarCollectionId),
        q: 'legacy scalar indexes',
        a: '',
        indexes: 'bad_non_array',
        updateTime: new Date('2025-02-01T00:00:00.000Z')
      }
    });
    expect(
      await repo.getBackupExportSchema({
        teamId,
        datasetId,
        collectionIds: [scalarCollectionId]
      })
    ).toEqual({
      maxIndexCount: 0,
      hasMetadata: false
    });
    expect(
      await repo.updateSystemIndexesAndContent({
        id: scalarIndexesId,
        q: 'repaired scalar q',
        a: 'repaired scalar a',
        replaceAllIndexes: false,
        expectedVectorIds: [],
        nextIndexes: [
          { type: DatasetDataIndexTypeEnum.default, dataId: 'vec-scalar-fixed', text: 'fixed' }
        ],
        updateTime: new Date('2025-03-02T00:00:00.000Z')
      })
    ).toBe(1);
    const repairedScalarDoc = await repo.findById({ id: scalarIndexesId });
    expect(repairedScalarDoc?.indexes).toEqual([
      { type: DatasetDataIndexTypeEnum.default, dataId: 'vec-scalar-fixed', text: 'fixed' }
    ]);

    // 2c. 历史损坏单对象 indexes（非数组 BSON object，可能持有手工索引）下 updateSystemIndexesAndContent 必须拒绝覆盖
    const objectIndexesId = createEntityId();
    const objectCollectionId = createEntityId();
    const legacyObjectIndex = {
      type: DatasetDataIndexTypeEnum.custom,
      dataId: 'v1',
      text: 'keep this'
    };
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: new Types.ObjectId(objectIndexesId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(objectCollectionId),
        q: 'legacy single object indexes',
        a: '',
        indexes: legacyObjectIndex,
        updateTime: new Date('2025-02-01T00:00:00.000Z')
      }
    });
    expect(
      await repo.updateSystemIndexesAndContent({
        id: objectIndexesId,
        q: 'updated body only',
        a: 'updated a',
        replaceAllIndexes: false,
        expectedVectorIds: [],
        nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'v2', text: 'sys' }],
        expectedUpdateTime: new Date('2025-02-01T00:00:00.000Z'),
        updateTime: new Date('2025-03-02T00:00:00.000Z')
      })
    ).toBe(0);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: objectIndexesId,
        q: 'updated body without expectedVectorIds',
        a: 'updated a',
        replaceAllIndexes: false,
        nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'v2', text: 'sys' }],
        updateTime: new Date('2025-03-02T00:00:00.000Z')
      })
    ).toBe(0);
    const untouchedObjectDoc = await getDbRuntime('mongo')
      .bindMongoModel<DatasetDataMongoDoc, Model<DatasetDataMongoDoc>>(datasetDataMongoCollection)
      .collection.findOne({ _id: new Types.ObjectId(objectIndexesId) });
    expect(untouchedObjectDoc?.indexes).toEqual(legacyObjectIndex);
    expect(untouchedObjectDoc?.q).toBe('legacy single object indexes');

    // 3. replaceCustomIndex: null CAS 成功，并发写成 BSON Date 后拒绝
    const replaceOkId = await insertDocWithUpdateTimeState({ suffix: 'replace-ok' });
    const replaceOkSnap = await repo.findById({ id: replaceOkId });
    expect(
      await repo.replaceCustomIndex({
        id: replaceOkId,
        oldVectorId: 'vec-replace-ok',
        newIndex: {
          type: DatasetDataIndexTypeEnum.custom,
          dataId: 'vec-replace-new',
          text: 'replaced'
        },
        expectedUpdateTime: replaceOkSnap!.updateTime,
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);

    const replaceRaceId = await insertDocWithUpdateTimeState({ suffix: 'replace-race' });
    const replaceRaceSnap = await repo.findById({ id: replaceRaceId });
    expect(
      await repo.prependCustomIndex({
        id: replaceRaceId,
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-rr-1', text: 'concurrent' },
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.replaceCustomIndex({
        id: replaceRaceId,
        oldVectorId: 'vec-replace-race',
        newIndex: {
          type: DatasetDataIndexTypeEnum.custom,
          dataId: 'vec-rr-2',
          text: 'stale replace'
        },
        expectedUpdateTime: replaceRaceSnap!.updateTime,
        updateTime: new Date('2025-03-01T00:01:00.000Z')
      })
    ).toBe(0);

    // 4. prependCustomIndex: null CAS 成功，并发写成 BSON Date 后拒绝
    const prependOkId = await insertDocWithUpdateTimeState({ suffix: 'prepend-ok' });
    const prependOkSnap = await repo.findById({ id: prependOkId });
    expect(
      await repo.prependCustomIndex({
        id: prependOkId,
        newIndex: {
          type: DatasetDataIndexTypeEnum.custom,
          dataId: 'vec-prepend-new',
          text: 'prepended'
        },
        expectedUpdateTime: prependOkSnap!.updateTime,
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);

    const prependRaceId = await insertDocWithUpdateTimeState({ suffix: 'prepend-race' });
    const prependRaceSnap = await repo.findById({ id: prependRaceId });
    expect(
      await repo.prependCustomIndex({
        id: prependRaceId,
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-pr-1', text: 'concurrent' },
        updateTime: new Date('2025-03-01T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.prependCustomIndex({
        id: prependRaceId,
        newIndex: {
          type: DatasetDataIndexTypeEnum.custom,
          dataId: 'vec-pr-2',
          text: 'stale prepend'
        },
        expectedUpdateTime: prependRaceSnap!.updateTime,
        updateTime: new Date('2025-03-01T00:01:00.000Z')
      })
    ).toBe(0);

    // 5. 字段缺失时非 lean 水合为当前 Date，四条普通写入 CAS 均命中 0
    const hydratedExpectedTime =
      missingFullSnap!.updateTime === undefined ? new Date() : missingFullSnap!.updateTime;
    expect(
      await repo.updateContentAndIndexes({
        id: readMissingId,
        q: 'hydrated miss',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-c', text: 'c' }],
        expectedUpdateTime: hydratedExpectedTime
      })
    ).toBe(0);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: readMissingId,
        q: 'hydrated miss',
        a: '',
        replaceAllIndexes: false,
        nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-s', text: 's' }],
        expectedUpdateTime: hydratedExpectedTime
      })
    ).toBe(0);
    expect(
      await repo.replaceCustomIndex({
        id: readMissingId,
        oldVectorId: 'vec-display-missing',
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-m-r', text: 'r' },
        expectedUpdateTime: hydratedExpectedTime
      })
    ).toBe(0);
    expect(
      await repo.prependCustomIndex({
        id: readMissingId,
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-m-p', text: 'p' },
        expectedUpdateTime: hydratedExpectedTime
      })
    ).toBe(0);
  });

  it('supports chunked > MAX_MONGO_INSERT_CHUNK_SIZE reads across $in query paths', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const total = MAX_MONGO_INSERT_CHUNK_SIZE + 5;
    const collectionIds = Array.from({ length: total }, () => createEntityId());

    const created = await repo.createMany({
      items: collectionIds.map((colId, idx) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId: colId,
        q: `Chunked read ${idx}`,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: `chunk-vec-${idx}`, text: 't' }]
      }))
    });
    const ids = created.map((item) => item._id);
    const vectorIds = created.map((_, idx) => `chunk-vec-${idx}`);

    const recalled = await repo.findRecallItemsByVectorIds({
      teamId,
      datasetIds: [datasetId],
      collectionIds,
      vectorIds
    });
    expect(recalled).toHaveLength(total);

    const quotes = await repo.findQuoteItemsByIds({ ids, collectionIds });
    expect(quotes).toHaveLength(total);

    const synonyms = await repo.findSynonymSnapshotsByIds({
      teamId,
      datasetIds: [datasetId],
      ids
    });
    expect(synonyms).toHaveLength(total);
  }, 60_000);

  it('deduplicates chunks matched across findRecallItemsByVectorIds batches and normalizes listDeletionBatch datasetId to lowercase', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const lowercaseDatasetId = 'abcdef0123456789abcdef01';
    const uppercaseDatasetId = lowercaseDatasetId.toUpperCase();
    const collectionId = createEntityId();

    const [multiVectorDoc, secondDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId: lowercaseDatasetId,
          collectionId,
          q: 'cross-batch chunk',
          indexes: [
            { type: DatasetDataIndexTypeEnum.default, dataId: 'vec-cross-a', text: 'a' },
            { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-cross-b', text: 'b' }
          ]
        },
        {
          teamId,
          tmbId,
          datasetId: lowercaseDatasetId,
          collectionId,
          q: 'second-batch chunk',
          indexes: [
            { type: DatasetDataIndexTypeEnum.default, dataId: 'vec-cross-second', text: 'second' }
          ]
        }
      ]
    });

    const crossBatchVectorIds = Array.from(
      { length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 2 },
      (_, index) => `vec-padding-${index}`
    );
    crossBatchVectorIds[0] = 'vec-cross-a';
    crossBatchVectorIds[DEFAULT_MONGO_INSERT_CHUNK_SIZE] = 'vec-cross-b';
    crossBatchVectorIds[DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1] = 'vec-cross-second';

    const recalled = await repo.findRecallItemsByVectorIds({
      teamId,
      datasetIds: [lowercaseDatasetId],
      collectionIds: [collectionId],
      vectorIds: crossBatchVectorIds
    });
    expect(recalled.map((item) => item._id)).toEqual([multiVectorDoc._id, secondDoc._id]);

    for (const collectionIds of [[collectionId.toUpperCase()], 'all'] as const) {
      const rows = await repo.listDeletionBatch({
        teamId,
        datasetId: uppercaseDatasetId,
        collectionIds
      });
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect('invalidCollectionId' in row).toBe(false);
        if (!('invalidCollectionId' in row)) {
          expect(row.datasetId).toBe(lowercaseDatasetId);
          expect(row.collectionId).toBe(collectionId);
        }
      }
    }
  });

  it('handles empty inputs and invalid IDs consistently across recall, deletion batch, and save methods', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const customIndex = {
      type: DatasetDataIndexTypeEnum.custom,
      dataId: 'vec-invalid-id',
      text: 'custom'
    };

    expect(
      await repo.findRecallItemsByVectorIds({
        teamId,
        datasetIds: [datasetId],
        collectionIds: [collectionId],
        vectorIds: []
      })
    ).toEqual([]);
    expect(
      await repo.findRecallItemsByVectorIds({
        teamId,
        datasetIds: [],
        collectionIds: [collectionId],
        vectorIds: ['vec-any']
      })
    ).toEqual([]);
    expect(
      await repo.findRecallItemsByVectorIds({
        teamId,
        datasetIds: [datasetId],
        collectionIds: [],
        vectorIds: ['vec-any']
      })
    ).toEqual([]);
    expect(
      await repo.findRecallItemsByVectorIds({
        teamId: 'invalid',
        datasetIds: [datasetId],
        collectionIds: [collectionId],
        vectorIds: ['vec-any']
      })
    ).toEqual([]);
    expect(
      await repo.findRecallItemsByVectorIds({
        teamId,
        datasetIds: ['invalid'],
        collectionIds: [collectionId],
        vectorIds: ['vec-any']
      })
    ).toEqual([]);
    expect(
      await repo.findRecallItemsByVectorIds({
        teamId,
        datasetIds: [datasetId],
        collectionIds: ['invalid'],
        vectorIds: ['vec-any']
      })
    ).toEqual([]);

    expect(
      await repo.listDeletionBatch({
        teamId,
        datasetId,
        collectionIds: []
      })
    ).toEqual([]);
    expect(
      await repo.listDeletionBatch({
        teamId,
        datasetId,
        collectionIds: ['invalid']
      })
    ).toEqual([]);
    await expect(
      repo.listDeletionBatch({
        teamId,
        datasetId: 'invalid',
        collectionIds: [collectionId]
      })
    ).rejects.toMatchObject({ name: 'BSONError' });
    await expect(
      repo.listDeletionBatch({
        teamId,
        datasetId: 'invalid',
        collectionIds: 'all'
      })
    ).rejects.toMatchObject({ name: 'BSONError' });
    await expect(
      repo.listDeletionBatch({
        teamId: 'invalid',
        datasetId,
        collectionIds: 'all'
      })
    ).rejects.toMatchObject({ name: 'BSONError' });

    expect(
      await repo.updateContentAndIndexes({
        id: 'invalid',
        q: 'q',
        a: 'a',
        indexes: []
      })
    ).toBe(0);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: 'invalid',
        q: 'q',
        a: 'a',
        replaceAllIndexes: false,
        nextIndexes: []
      })
    ).toBe(0);
    expect(
      await repo.replaceCustomIndex({
        id: 'invalid',
        oldVectorId: 'vec-invalid-id',
        newIndex: customIndex
      })
    ).toBe(0);
  });

  it('returns matched semantics (1 on same-ms idempotent replay, 0 on mismatch) across save methods', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const sameTime = new Date('2026-08-01T00:00:00.123Z');
    const staleTime = new Date('2026-08-01T00:00:00.124Z');
    const missingId = createEntityId();

    const systemIndex = {
      type: DatasetDataIndexTypeEnum.default,
      dataId: 'vec-sys-same-ms',
      text: 'sys'
    };
    const customIndex = {
      type: DatasetDataIndexTypeEnum.custom,
      dataId: 'vec-custom-same-ms',
      text: 'custom'
    };

    // 每条入口使用独立样本连续同值重放 3 次，避免交替写重建或移除子文档 _id 掩盖 modifiedCount 回退。
    const [contentDoc, systemKeepCustomDoc, systemReplaceAllDoc, customDoc] = await repo.createMany(
      {
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'same-ms content q',
            a: 'same-ms content a',
            indexes: [],
            updateTime: sameTime
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'same-ms sys-keep q',
            a: 'same-ms sys-keep a',
            indexes: [customIndex, systemIndex],
            updateTime: sameTime
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'same-ms sys-all q',
            a: 'same-ms sys-all a',
            indexes: [customIndex, systemIndex],
            updateTime: sameTime
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'same-ms custom q',
            a: 'same-ms custom a',
            indexes: [customIndex, systemIndex],
            updateTime: sameTime
          }
        ]
      }
    );

    const contentCounts: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      contentCounts.push(
        await repo.updateContentAndIndexes({
          id: contentDoc._id,
          q: 'same-ms content q',
          a: 'same-ms content a',
          indexes: [],
          expectedVectorIds: [],
          expectedUpdateTime: sameTime,
          updateTime: sameTime
        })
      );
    }
    expect(contentCounts).toEqual([1, 1, 1]);
    expect(await repo.findById({ id: contentDoc._id })).toMatchObject({
      q: 'same-ms content q',
      a: 'same-ms content a',
      indexes: [],
      updateTime: sameTime
    });

    const systemKeepCustomCounts: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      systemKeepCustomCounts.push(
        await repo.updateSystemIndexesAndContent({
          id: systemKeepCustomDoc._id,
          q: 'same-ms sys-keep q',
          a: 'same-ms sys-keep a',
          replaceAllIndexes: false,
          nextIndexes: [systemIndex],
          expectedVectorIds: ['vec-sys-same-ms'],
          expectedUpdateTime: sameTime,
          updateTime: sameTime
        })
      );
    }
    expect(systemKeepCustomCounts).toEqual([1, 1, 1]);
    expect(await repo.findById({ id: systemKeepCustomDoc._id })).toMatchObject({
      q: 'same-ms sys-keep q',
      a: 'same-ms sys-keep a',
      indexes: [customIndex, systemIndex],
      updateTime: sameTime
    });

    const systemReplaceAllCounts: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      systemReplaceAllCounts.push(
        await repo.updateSystemIndexesAndContent({
          id: systemReplaceAllDoc._id,
          q: 'same-ms sys-all q',
          a: 'same-ms sys-all a',
          replaceAllIndexes: true,
          nextIndexes: [customIndex, systemIndex],
          expectedVectorIds: ['vec-custom-same-ms', 'vec-sys-same-ms'],
          expectedUpdateTime: sameTime,
          updateTime: sameTime
        })
      );
    }
    expect(systemReplaceAllCounts).toEqual([1, 1, 1]);
    expect(await repo.findById({ id: systemReplaceAllDoc._id })).toMatchObject({
      q: 'same-ms sys-all q',
      a: 'same-ms sys-all a',
      indexes: [customIndex, systemIndex],
      updateTime: sameTime
    });

    const customCounts: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      customCounts.push(
        await repo.replaceCustomIndex({
          id: customDoc._id,
          oldVectorId: 'vec-custom-same-ms',
          newIndex: customIndex,
          expectedUpdateTime: sameTime,
          updateTime: sameTime
        })
      );
    }
    expect(customCounts).toEqual([1, 1, 1]);
    expect(await repo.findById({ id: customDoc._id })).toMatchObject({
      q: 'same-ms custom q',
      a: 'same-ms custom a',
      indexes: [customIndex, systemIndex],
      updateTime: sameTime
    });

    // 错版本、错向量快照及缺失记录均返回 0。
    expect(
      await repo.updateContentAndIndexes({
        id: contentDoc._id,
        q: 'same-ms content q',
        a: 'same-ms content a',
        indexes: [],
        expectedVectorIds: [],
        expectedUpdateTime: staleTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: systemKeepCustomDoc._id,
        q: 'same-ms sys-keep q',
        a: 'same-ms sys-keep a',
        replaceAllIndexes: false,
        nextIndexes: [systemIndex],
        expectedVectorIds: ['vec-wrong'],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.replaceCustomIndex({
        id: customDoc._id,
        oldVectorId: 'vec-missing',
        newIndex: customIndex,
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.replaceCustomIndex({
        id: missingId,
        oldVectorId: 'vec-custom-same-ms',
        newIndex: customIndex,
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(0);
  });

  it('supports quote window pagination, listPage search, and AbortSignal cursor cancellation', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    const t1 = new Date('2025-01-01T10:00:00Z');
    const t2 = new Date('2025-01-02T10:00:00Z');
    const t3 = new Date('2025-01-03T10:00:00Z');
    const future = new Date('2025-01-05T10:00:00Z');

    const docs = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'Chunk 0 alpha',
          a: 'Answer 0',
          chunkIndex: 0,
          updateTime: t1
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'Chunk 1 beta',
          chunkIndex: 1,
          updateTime: t2
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'Chunk 2 gamma',
          chunkIndex: 2,
          updateTime: t3
        }
      ]
    });

    const center = await repo.findQuoteCenterById({
      teamId,
      datasetId,
      collectionId,
      id: docs[1]._id,
      beforeChatTime: future
    });
    expect(center?._id).toBe(docs[1]._id);

    const prev = await repo.listAdjacentQuotes({
      teamId,
      datasetId,
      collectionId,
      direction: 'prev',
      cursorId: docs[1]._id,
      cursorChunkIndex: 1,
      limit: 5
    });
    expect(prev.map((d) => d._id)).toEqual([docs[0]._id]);

    const next = await repo.listAdjacentQuotes({
      teamId,
      datasetId,
      collectionId,
      direction: 'next',
      cursorId: docs[1]._id,
      cursorChunkIndex: 1,
      limit: 5
    });
    expect(next.map((d) => d._id)).toEqual([docs[2]._id]);

    const page = await repo.listPage({
      teamId,
      datasetId,
      collectionId,
      searchText: 'beta',
      offset: 0,
      limit: 10
    });
    expect(page.total).toBe(1);
    expect(page.list[0]._id).toBe(docs[1]._id);

    // AbortSignal 中止导出迭代
    const ac = new AbortController();
    const collected: string[] = [];
    await expect(async () => {
      for await (const row of repo.iterateCollectionExportRows({
        teamId,
        datasetId,
        collectionId,
        signal: ac.signal,
        batchSize: 1
      })) {
        collected.push(row.q);
        ac.abort(new Error('client closed'));
      }
    }).rejects.toThrow('client closed');
    expect(collected).toHaveLength(1);
  });

  it('aggregates dataset/collection counts with exact missing vs null indexStatus semantics', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const col1 = createEntityId();
    const col2 = createEntityId();

    await repo.createMany({
      items: [
        // col1: 1 legacy missing indexStatus (= trained), 1 explicit null indexStatus (!= trained), 1 active auto, 1 error index
        { teamId, tmbId, datasetId, collectionId: col1, q: 'missing status' },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: col1,
          q: 'active auto',
          indexStatus: DatasetDataIndexStageEnum.auto
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: col1,
          q: 'error index',
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true
        },
        // col2: running rebuild
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: col2,
          q: 'running rebuild',
          indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning
        }
      ]
    });
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(col1),
        q: 'null status historical row',
        indexStatus: null
      }
    });

    const dsCounts = await repo.countByDatasets({ scopes: [{ teamId, datasetId }] });
    expect(dsCounts).toEqual([{ datasetId, total: 5 }]);

    const detail = await repo.getCollectionTrainingDetailCounts({
      teamId,
      datasetId,
      collectionId: col1
    });
    expect(detail).toMatchObject({
      count: 4,
      trainedCount: 1,
      autoActiveCount: 1,
      indexErrorCount: 1
    });

    const col2Detail = await repo.getCollectionTrainingDetailCounts({
      teamId,
      datasetId,
      collectionId: col2
    });
    expect(col2Detail).toMatchObject({
      count: 1,
      trainedCount: 0,
      rebuildIndexActiveCount: 1,
      rebuildIndexRunningCount: 1
    });
  });

  it('按规范化断点续读，只标记本页仍可重建的分块，重复标记不计数', async () => {
    const scope = { teamId: createEntityId(), datasetId: createEntityId() };
    const collectionId = '507f1f77bcf86cd799439021';
    const common = { ...scope, collectionId, tmbId: createEntityId() };
    const [first, second, busy] = await repo.createMany({
      items: [
        { ...common, q: 'first' },
        { ...common, q: 'second' },
        { ...common, q: 'busy', indexStatus: DatasetDataIndexStageEnum.index }
      ]
    });
    const page = { ...scope, collectionIds: [collectionId], limit: 1 };
    const after = { collectionId, dataId: first._id };
    const expected = [{ _id: second._id, collectionId }];
    expect(
      await repo.listRebuildPage({ ...page, collectionIds: [collectionId.toUpperCase()], after })
    ).toEqual(expected);
    expect(
      await repo.listRebuildPage({
        ...page,
        after: { ...after, collectionId: collectionId.toUpperCase() }
      })
    ).toEqual(expected);
    for (const cursor of [
      { ...after, collectionId: 'zz' },
      { ...after, dataId: '' }
    ]) {
      await expect(repo.listRebuildPage({ ...page, after: cursor })).rejects.toMatchObject({
        name: 'ZodError'
      });
    }
    const mark = () =>
      repo.markCollectionsRebuildPending({
        ...scope,
        dataIds: [second._id, busy._id],
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
      });
    expect(await mark()).toBe(1);
    expect(await mark()).toBe(0);
    expect(await repo.listRebuildPage(page)).toEqual([{ _id: first._id, collectionId }]);
    expect((await repo.findById({ id: second._id }))?.indexStatus).toBe(
      DatasetDataIndexStageEnum.rebuildIndexPending
    );
    expect((await repo.findById({ id: busy._id }))?.indexStatus).toBe(
      DatasetDataIndexStageEnum.index
    );
  });

  it('handles training state machine, $literal pipeline safety, $pull guard on null indexes, and CAS conflicts', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    const [item] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: '$literal $concatArrays safety check',
          indexStatus: DatasetDataIndexStageEnum.imageParse
        }
      ]
    });

    const state = await repo.findEnhancementStateById({
      id: item._id,
      teamId,
      datasetId,
      collectionId
    });
    expect(state).toEqual({ _id: item._id, indexStatus: DatasetDataIndexStageEnum.imageParse });

    // commitEnhancementStage 推进 + already_committed 重放语义
    const committed = await runInTransaction(
      (tx) =>
        repo.commitEnhancementStage({
          id: item._id,
          teamId,
          datasetId,
          collectionId,
          expectedStatus: DatasetDataIndexStageEnum.imageParse,
          nextStatus: DatasetDataIndexStageEnum.auto,
          patch: { q: '$q parsed text' },
          tx
        }),
      { repos: [DatasetDataRepoToken] }
    );
    expect(committed).toBe('committed');

    const replay = await runInTransaction(
      (tx) =>
        repo.commitEnhancementStage({
          id: item._id,
          teamId,
          datasetId,
          collectionId,
          expectedStatus: DatasetDataIndexStageEnum.imageParse,
          nextStatus: DatasetDataIndexStageEnum.auto,
          tx
        }),
      { repos: [DatasetDataRepoToken] }
    );
    expect(replay).toBe('already_committed');

    // mark failed then retry via retryFailedTrainingItems
    const failedOk = await repo.markRunnableWorkItemFailed({
      teamId,
      datasetId,
      collectionId,
      id: item._id,
      expectedStatus: DatasetDataIndexStageEnum.auto,
      synonymEnabled: false,
      errorMsg: 'Transient failure'
    });
    expect(failedOk).toBe(true);

    // Update system indexes containing `$` safely via $literal pipeline
    const snapBefore = await repo.findById({ id: item._id });
    const updatedSystem = await repo.updateSystemIndexesAndContent({
      id: item._id,
      q: '$new literal question',
      a: '$new literal answer',
      history: [{ q: snapBefore!.q, a: snapBefore!.a, updateTime: snapBefore!.updateTime ?? null }],
      replaceAllIndexes: false,
      nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-sys', text: '$sys' }],
      expectedUpdateTime: snapBefore!.updateTime ?? null,
      expectedIndexStatus: snapBefore!.indexStatus,
      requireIndexError: true,
      updateTime: new Date()
    });
    expect(updatedSystem).toBe(1);

    // Prepend custom index & remove it, including $type: 'array' guard when indexes is null
    expect(
      await repo.prependCustomIndex({
        id: item._id,
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-ext', text: 'custom' }
      })
    ).toBe(1);
    expect(await repo.removeCustomIndex({ id: item._id, vectorId: 'vec-ext' })).toBe(1);

    const nullIndexesId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: nullIndexesId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(collectionId),
        q: 'null indexes legacy doc',
        indexes: null
      }
    });
    expect(
      await repo.removeCustomIndex({ id: nullIndexesId.toHexString(), vectorId: 'vec-missing' })
    ).toBe(0);
  });

  it('supports bounded listBatchForClearing (including rows without vectors) and scoped deleteByIds', async () => {
    const repo = injectRepo(DatasetDataRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colA = createEntityId();
    const colB = createEntityId();

    const created = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'indexed-1',
          indexes: [
            { type: DatasetDataIndexTypeEnum.default, dataId: 'vec-1', text: 'indexed-1' },
            { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-2', text: 'custom-1' }
          ]
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'pending-without-vectors',
          indexStatus: DatasetDataIndexStageEnum.index
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'indexed-3',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-3', text: 'indexed-3' }]
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colB,
          q: 'other-collection',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-b', text: 'other' }]
        }
      ]
    });
    expect(created).toHaveLength(4);

    const clearedIds: string[] = [];
    const clearedVectors: string[] = [];
    await runInTransaction(
      async (tx) => {
        const batch1 = await repo.listBatchForClearing({
          teamId,
          datasetId,
          collectionId: colA,
          limit: 2,
          tx
        });
        expect(batch1).toHaveLength(2);
        clearedIds.push(...batch1.map((item) => item._id));
        clearedVectors.push(...batch1.flatMap((item) => item.vectorIds));
        expect(
          await repo.deleteByIds({
            teamId,
            datasetId,
            collectionId: colA,
            ids: batch1.map((item) => item._id),
            tx
          })
        ).toBe(2);

        const batch2 = await repo.listBatchForClearing({
          teamId,
          datasetId,
          collectionId: colA,
          limit: 2,
          tx
        });
        expect(batch2).toHaveLength(1);
        clearedIds.push(...batch2.map((item) => item._id));
        clearedVectors.push(...batch2.flatMap((item) => item.vectorIds));
        expect(
          await repo.deleteByIds({
            teamId,
            datasetId,
            collectionId: colA,
            ids: [...batch2.map((item) => item._id), created[3]._id],
            tx
          })
        ).toBe(1);

        expect(
          await repo.listBatchForClearing({ teamId, datasetId, collectionId: colA, limit: 10, tx })
        ).toEqual([]);
      },
      { repos: [DatasetDataRepoToken] }
    );

    expect(clearedIds.sort()).toEqual(
      created
        .slice(0, 3)
        .map((item) => item._id)
        .sort()
    );
    expect(clearedVectors.sort()).toEqual(['vec-1', 'vec-2', 'vec-3']);
    const remainingCounts = await repo.countByCollections({
      teamId,
      datasetId,
      collectionIds: [colA, colB]
    });
    expect(remainingCounts).toEqual([{ collectionId: colB, count: 1 }]);
  });

  it('verifies hot query indexes, readPreference/readConcern, and legacy in-place index upgrades', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    const harness = await createMongoTestHarness({
      collections: [datasetDataMongoCollection]
    });
    try {
      const repoInstance = injectRepo(DatasetDataRepoToken);
      const model = harness.getModel(datasetDataMongoCollection);

      const [createdIndexed] = await repoInstance.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'indexed',
            chunkIndex: 0,
            indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-explain', text: 't' }],
            indexStatus: DatasetDataIndexStageEnum.index,
            updateTime: new Date('2025-03-01T00:00:00.000Z')
          }
        ]
      });

      const explainRecall = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repoInstance.findRecallItemsByVectorIds({
            teamId,
            datasetIds: [datasetId],
            collectionIds: [collectionId],
            vectorIds: ['vec-explain'],
            useReadReplica: true
          })
      });
      expect(explainRecall.explain.hasCollscan).toBe(false);
      expect(
        explainRecall.explain.usesIndex('teamId_1_datasetId_1_collectionId_1_indexes.dataId_1')
      ).toBe(true);

      const explainListPage = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repoInstance.listPage({ teamId, datasetId, collectionId, offset: 0, limit: 10 })
      });
      expect(explainListPage.explain.hasCollscan).toBe(false);
      expect(explainListPage.explain.hasStage('IXSCAN')).toBe(true);

      const explainInitialQuotes = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repoInstance.listInitialQuotes({
            teamId,
            datasetId,
            collectionId,
            beforeChatTime: new Date('2025-04-01T00:00:00.000Z'),
            limit: 10
          })
      });
      expect(explainInitialQuotes.explain.hasCollscan).toBe(false);

      const explainAdjacentQuotes = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repoInstance.listAdjacentQuotes({
            teamId,
            datasetId,
            collectionId,
            direction: 'next',
            cursorId: createdIndexed._id,
            cursorChunkIndex: 0,
            limit: 10
          })
      });
      expect(explainAdjacentQuotes.explain.hasCollscan).toBe(false);

      const explainRunnableWork = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repoInstance.listRunnableIndexWork({
            teamId,
            datasetId,
            collectionId,
            synonymEnabled: false,
            limit: 10
          })
      });
      expect(explainRunnableWork.explain.hasCollscan).toBe(false);
      expect(
        explainRunnableWork.explain.usesIndex('teamId_1_datasetId_1_collectionId_1_indexStatus_1')
      ).toBe(true);

      const explainUpdateScopes = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repoInstance.listUpdateTimeScopes({
            start: new Date('2025-02-28T00:00:00.000Z'),
            end: new Date('2025-03-02T00:00:00.000Z')
          })
      });
      expect(explainUpdateScopes.explain.hasCollscan).toBe(false);
      expect(explainUpdateScopes.explain.usesIndex('updateTime_1')).toBe(true);

      const captureAndExplainAggregate = async (run: () => Promise<unknown>) => {
        const aggSpy = vi.spyOn(model, 'aggregate');
        try {
          await run();
          const pipeline = aggSpy.mock.lastCall?.[0];
          if (!Array.isArray(pipeline)) {
            throw new Error('Expected model.aggregate(pipeline) to be invoked');
          }
          aggSpy.mockRestore();
          const rawExplain = await model.aggregate(pipeline).explain('executionStats');
          return inspectMongoExplainResult(rawExplain);
        } finally {
          aggSpy.mockRestore();
        }
      };

      const aggExplains = [
        await captureAndExplainAggregate(() =>
          repoInstance.countByDatasets({ scopes: [{ teamId, datasetId }] })
        ),
        await captureAndExplainAggregate(() =>
          repoInstance.countByCollections({ teamId, datasetId, collectionIds: [collectionId] })
        ),
        await captureAndExplainAggregate(() =>
          repoInstance.countTrainingStatusByCollections({
            teamId,
            datasetId,
            collectionIds: [collectionId]
          })
        ),
        await captureAndExplainAggregate(() =>
          repoInstance.getCollectionTrainingDetailCounts({ teamId, datasetId, collectionId })
        ),
        await captureAndExplainAggregate(() =>
          repoInstance.getBackupExportSchema({ teamId, datasetId, collectionIds: [collectionId] })
        ),
        await captureAndExplainAggregate(() =>
          repoInstance.findCollectionIdsWithRunnableIndex({
            teamId,
            datasetId,
            collectionIds: [collectionId],
            synonymEnabled: false
          })
        )
      ];
      for (const after of [undefined, { collectionId, dataId: createdIndexed._id }]) {
        const { explain } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () =>
            repoInstance.listRebuildPage({
              teamId,
              datasetId,
              collectionIds: [collectionId],
              limit: 1001,
              after
            })
        });
        expect(explain.usesIndex('fg_dataset_data_rebuild_page')).toBe(true);
        expect(explain.hasStage('SORT')).toBe(false);
      }
      for (const aggExplain of aggExplains) {
        expect(aggExplain.hasCollscan).toBe(false);
      }

      // readPreference / readConcern spy checks
      const findSpy = vi.spyOn(model, 'find');
      const getCallOptions = (spy: { mock: { lastCall?: unknown[] } }) =>
        spy.mock.lastCall?.[2] as { readPreference?: unknown; readConcern?: unknown } | undefined;
      try {
        await repoInstance.findRecallItemsByVectorIds({
          teamId,
          datasetIds: [datasetId],
          collectionIds: [collectionId],
          vectorIds: ['vec-explain'],
          useReadReplica: true
        });
        expect(getCallOptions(findSpy)).toMatchObject({
          readPreference: 'secondaryPreferred',
          readConcern: { level: 'local' }
        });

        await repoInstance.findRecallItemsByVectorIds({
          teamId,
          datasetIds: [datasetId],
          collectionIds: [collectionId],
          vectorIds: ['vec-explain'],
          useReadReplica: false
        });
        expect(getCallOptions(findSpy)?.readPreference).toBe('primary');
        expect(getCallOptions(findSpy)?.readConcern).toBeUndefined();
      } finally {
        findSpy.mockRestore();
      }

      // Legacy in-place index sync with DATASET_SYNONYM_ENABLED=false and true
      const origSynonym = process.env.DATASET_SYNONYM_ENABLED;
      try {
        process.env.DATASET_SYNONYM_ENABLED = 'false';
        await assertLegacyMongoIndexUpgradeInPlace({
          client: harness.client,
          collection: datasetDataMongoCollection,
          legacyIndexes: [
            { key: { teamId: 1, datasetId: 1, collectionId: 1, chunkIndex: 1, updateTime: -1 } },
            { key: { teamId: 1, datasetId: 1, collectionId: 1, 'indexes.dataId': 1 } },
            { key: { indexStatus: 1, teamId: 1, datasetId: 1 } },
            { key: { teamId: 1, datasetId: 1, collectionId: 1, indexStatus: 1 } },
            { key: { updateTime: 1 } }
          ]
        });

        process.env.DATASET_SYNONYM_ENABLED = 'true';
        await assertLegacyMongoIndexUpgradeInPlace({
          client: harness.client,
          collection: datasetDataMongoCollection,
          legacyIndexes: [
            { key: { teamId: 1, datasetId: 1, collectionId: 1, chunkIndex: 1, updateTime: -1 } },
            { key: { teamId: 1, datasetId: 1, collectionId: 1, 'indexes.dataId': 1 } },
            { key: { indexStatus: 1, teamId: 1, datasetId: 1 } },
            { key: { teamId: 1, datasetId: 1, collectionId: 1, indexStatus: 1 } },
            { key: { updateTime: 1 } }
          ],
          expectedCreatedIndexNames: [
            'teamId_1_datasetId_1_synonymVersion_1_synonymRebuildingVersion_1'
          ]
        });
      } finally {
        if (origSynonym === undefined) {
          delete process.env.DATASET_SYNONYM_ENABLED;
        } else {
          process.env.DATASET_SYNONYM_ENABLED = origSynonym;
        }
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  // 放在共享 runtime 用例之后，避免 harness.close() 提前清空后续依赖 ctx 的默认 runtime。
  it('maps Mongo matchedCount=1 with modifiedCount=0 to 1 in replaceCustomIndex', async () => {
    if (backend.name !== 'mongo') return;
    const harness = await createMongoTestHarness({
      collections: [datasetDataMongoCollection]
    });
    try {
      const repoInstance = injectRepo(DatasetDataRepoToken);
      const model = harness.getModel(datasetDataMongoCollection);
      const updateOneSpy = vi.spyOn(model, 'updateOne').mockResolvedValueOnce({
        acknowledged: true,
        matchedCount: 1,
        modifiedCount: 0,
        upsertedCount: 0,
        upsertedId: null
      });
      try {
        expect(
          await repoInstance.replaceCustomIndex({
            id: createEntityId(),
            oldVectorId: 'vec-custom-old',
            newIndex: {
              type: DatasetDataIndexTypeEnum.custom,
              dataId: 'vec-custom-old',
              text: 'custom'
            },
            expectedUpdateTime: new Date('2026-08-01T00:00:00.123Z'),
            updateTime: new Date('2026-08-01T00:00:00.123Z')
          })
        ).toBe(1);
        expect(updateOneSpy).toHaveBeenCalledTimes(1);
      } finally {
        updateOneSpy.mockRestore();
      }
    } finally {
      await harness.close();
    }
  });

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const dataId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(DatasetDataRepoToken).findById({ id: dataId }),
        () => injectRepo(DatasetDataRepoToken).countByDatasets({ scopes: [{ teamId, datasetId }] }),
        () => injectRepo(DatasetDataRepoToken).deleteById({ id: dataId })
      ],
      expectedMessagePattern: /OceanBase DatasetDataRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [datasetDataMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repoInstance = injectRepo(DatasetDataRepoToken);
        const tmbId = createEntityId();
        const [created] = await runInTransaction(
          (tx) =>
            repoInstance.createMany({
              items: [
                {
                  teamId,
                  tmbId,
                  datasetId,
                  collectionId,
                  q: 'Hybrid chunk',
                  indexStatus: DatasetDataIndexStageEnum.index
                }
              ],
              tx
            }),
          { repos: [DatasetDataRepoToken] }
        );
        expect(created.q).toBe('Hybrid chunk');

        await assertRejectsOceanBaseTx((tx) =>
          repoInstance.listDeletionBatch({ teamId: 'invalid', datasetId, collectionIds: 'all', tx })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repoInstance.findRecallItemsByVectorIds({
            teamId: 'invalid',
            datasetIds: [],
            collectionIds: [],
            vectorIds: [],
            tx
          })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repoInstance.updateContentAndIndexes({
            id: 'invalid',
            q: 'q',
            a: 'a',
            indexes: [],
            tx
          })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repoInstance.updateSystemIndexesAndContent({
            id: 'invalid',
            q: 'q',
            a: 'a',
            replaceAllIndexes: false,
            nextIndexes: [],
            tx
          })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repoInstance.replaceCustomIndex({
            id: 'invalid',
            oldVectorId: 'vec-missing',
            newIndex: {
              type: DatasetDataIndexTypeEnum.custom,
              dataId: 'vec-new',
              text: 't'
            },
            tx
          })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repoInstance.deleteBatch({ teamId: 'invalid', datasetId, ids: [], tx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repoInstance.findById({ id: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repoInstance.countByDatasets({ scopes: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repoInstance.listRebuildPage({ teamId, datasetId, collectionIds: [], limit: 1, tx })
        );
        await assertRejectsOceanBaseTx((obTx) => repoInstance.createMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repoInstance.deleteByScope({ scope: { teamId: 'invalid' }, tx: obTx })
        );
        await assertRejectsOceanBaseTx(async (obTx) => {
          for await (const _ of repoInstance.iterateCollectionExportRows({
            teamId: 'invalid',
            datasetId: 'invalid',
            collectionId: 'invalid',
            tx: obTx
          })) {
            // unreachable
          }
        });
      }
    });
  }, 60_000);
});
