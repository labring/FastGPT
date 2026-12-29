import { sql, type Kysely } from 'kysely';
import { Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import {
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  MAX_MONGO_INSERT_CHUNK_SIZE
} from '@fastgpt/dal/db/mongo/query';
import {
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import {
  type DatasetDataDeleteScope,
  type DatasetDataRepository
} from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { getDbRuntime } from '../../../../db/runtime';
import { createManagedDbSession, runInTransaction } from '../../../../db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createOceanBaseExplainCapture,
  createMongoTestHarness,
  inspectMongoExplainResult,
  withOceanBaseNoBackslashEscapesInTx,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  datasetDataMongoCollection,
  type DatasetDataMongoDoc
} from '../../../../db/repos/datasetData/mongo/schema';
import {
  DATASET_DATA_INDEX_OCEANBASE_DDL,
  DATASET_DATA_OCEANBASE_DDL,
  DatasetDataIndexTableName,
  DatasetDataTableName,
  type DatasetDataDatabase
} from '../../../../db/repos/datasetData/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [datasetDataMongoCollection],
  oceanBaseTables: [DatasetDataTableName, DatasetDataIndexTableName],
  oceanBaseDdls: [DATASET_DATA_OCEANBASE_DDL, DATASET_DATA_INDEX_OCEANBASE_DDL]
});

const getObDb = (): Kysely<DatasetDataDatabase> =>
  getOceanBaseExecutor<DatasetDataDatabase>({ datasource: 'main' });

const expectInvalidEntityIdRejected = async (
  fn: () => Promise<unknown>,
  dialect: ContractBackendContext['dialect']
) => {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'Expected invalid EntityId rejection').toBeDefined();
  if (dialect === 'oceanbase') {
    expect(caught).toBeInstanceOf(ZodError);
  } else {
    expect((caught as Error).name).toBe('BSONError');
  }
};

const computeOldestHistoryTime = (history: unknown): Date | null => {
  if (!Array.isArray(history)) {
    return null;
  }
  let oldest: Date | null = null;
  for (const item of history) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const raw = (item as Record<string, unknown>).updateTime;
    const parsed =
      raw instanceof Date ? raw : typeof raw === 'string' && raw.length > 0 ? new Date(raw) : null;
    if (parsed !== null && !Number.isNaN(parsed.getTime())) {
      if (oldest === null || parsed.getTime() < oldest.getTime()) {
        oldest = parsed;
      }
    }
  }
  return oldest;
};

describe.each(backends)('DatasetDataRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetDataRepository;

  const seedRawDoc = async (doc: Record<string, unknown>): Promise<string> => {
    const rawId = doc._id;
    const idHex =
      rawId instanceof Types.ObjectId
        ? rawId.toHexString()
        : typeof rawId === 'string'
          ? rawId.toLowerCase()
          : createEntityId();

    if (ctx.dialect === 'mongo') {
      const toOid = (val: unknown) =>
        val instanceof Types.ObjectId
          ? val
          : typeof val === 'string' && Types.ObjectId.isValid(val)
            ? new Types.ObjectId(val)
            : val;
      const mongoRow: Record<string, unknown> = { ...doc, _id: new Types.ObjectId(idHex) };
      for (const field of ['teamId', 'tmbId', 'datasetId', 'collectionId'] as const) {
        if (Object.prototype.hasOwnProperty.call(mongoRow, field)) {
          mongoRow[field] = toOid(mongoRow[field]);
        }
      }
      await ctx.insertRawRow({
        table: datasetDataMongoCollection.name,
        row: mongoRow
      });
      return idHex;
    }

    const toHex = (val: unknown): string =>
      val instanceof Types.ObjectId
        ? val.toHexString()
        : typeof val === 'string'
          ? val.toLowerCase()
          : createEntityId();

    const teamId = toHex(doc.teamId);
    const tmbId = doc.tmbId === undefined ? createEntityId() : toHex(doc.tmbId);
    const datasetId = toHex(doc.datasetId);
    const collectionId = toHex(doc.collectionId);
    const rawUpdateTime = doc.updateTime;
    const parsedUpdateTime =
      rawUpdateTime instanceof Date
        ? rawUpdateTime
        : typeof rawUpdateTime === 'string' && rawUpdateTime.length > 0
          ? new Date(rawUpdateTime)
          : null;
    const rawIndexStatus = doc.indexStatus;
    const rawCreateTime = doc.createTime;
    const parsedCreateTime =
      rawCreateTime instanceof Date
        ? rawCreateTime
        : typeof rawCreateTime === 'string' && rawCreateTime.length > 0
          ? new Date(rawCreateTime)
          : null;
    const obDb = getObDb();

    await obDb
      .insertInto(DatasetDataTableName)
      .values({
        _id: idHex,
        team_id: teamId,
        tmb_id: tmbId,
        dataset_id: datasetId,
        collection_id: collectionId,
        q: doc.q === undefined ? '' : typeof doc.q === 'string' ? doc.q : null,
        a: typeof doc.a === 'string' ? doc.a : null,
        image_id: typeof doc.imageId === 'string' ? doc.imageId : null,
        image_desc_map: doc.imageDescMap === undefined ? null : JSON.stringify(doc.imageDescMap),
        metadata: doc.metadata === undefined ? null : JSON.stringify(doc.metadata),
        history: doc.history === undefined ? null : JSON.stringify(doc.history),
        oldest_history_time: computeOldestHistoryTime(doc.history),
        draft_indexes: doc.draftIndexes === undefined ? null : JSON.stringify(doc.draftIndexes),
        create_time:
          parsedCreateTime !== null && !Number.isNaN(parsedCreateTime.getTime())
            ? parsedCreateTime
            : null,
        update_time:
          parsedUpdateTime !== null && !Number.isNaN(parsedUpdateTime.getTime())
            ? parsedUpdateTime
            : null,
        chunk_index:
          typeof doc.chunkIndex === 'number' && Number.isFinite(doc.chunkIndex)
            ? doc.chunkIndex
            : 0,
        index_status: typeof rawIndexStatus === 'string' ? rawIndexStatus : null,
        index_error:
          typeof doc.indexError === 'boolean'
            ? doc.indexError
              ? 1
              : 0
            : typeof doc.indexError === 'number'
              ? doc.indexError
              : null,
        index_error_msg: typeof doc.indexErrorMsg === 'string' ? doc.indexErrorMsg : null,
        training_index_size:
          typeof doc.trainingIndexSize === 'number' ? doc.trainingIndexSize : null,
        synonym_version: typeof doc.synonymVersion === 'number' ? doc.synonymVersion : null,
        synonym_rebuilding_version:
          typeof doc.synonymRebuildingVersion === 'number' ? doc.synonymRebuildingVersion : null
      })
      .execute();

    if (Array.isArray(doc.indexes)) {
      const childRows: Array<{
        dataset_data_id: string;
        seq: number;
        team_id: string;
        dataset_id: string;
        collection_id: string;
        index_type: string;
        vector_id: Buffer;
        index_text: string;
      }> = [];
      let seq = 0;
      for (const entry of doc.indexes) {
        if (entry === null || typeof entry !== 'object') {
          continue;
        }
        const rec = entry as Record<string, unknown>;
        if (typeof rec.dataId !== 'string' || typeof rec.text !== 'string') {
          continue;
        }
        childRows.push({
          dataset_data_id: idHex,
          seq: seq++,
          team_id: teamId,
          dataset_id: datasetId,
          collection_id: collectionId,
          index_type: typeof rec.type === 'string' ? rec.type : DatasetDataIndexTypeEnum.custom,
          vector_id: Buffer.from(rec.dataId, 'utf8'),
          index_text: rec.text
        });
      }
      if (childRows.length > 0) {
        await obDb.insertInto(DatasetDataIndexTableName).values(childRows).execute();
      }
    }

    return idHex;
  };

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
    const _id = createEntityId();
    if (ctx.dialect === 'mongo') {
      await seedRawDoc({
        _id,
        teamId,
        datasetId,
        collectionId,
        imageId: 42,
        indexes: [{ dataId: 'vec' }, { dataId: 42 }, null]
      });
    } else {
      await seedRawDoc({
        _id,
        teamId,
        datasetId,
        collectionId,
        indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec', text: 'kept' }]
      });
    }
    const scope = { teamId, datasetId };
    const ids = [_id];
    expect(await repo.deleteBatch({ ...scope, ids: [] })).toBe(0);
    expect(await repo.deleteBatch({ teamId, datasetId: createEntityId(), ids })).toBe(0);
    expect(await repo.listDeletionBatch({ ...scope, collectionIds: 'all' })).toMatchObject([
      { _id, collectionId, vectorIds: ['vec'] }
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
    const dirtyId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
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
    });

    const dirtyArchiveId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'archive-dirty',
      imageId: 'archive/dirty.png',
      chunkIndex: 'not-a-number',
      updateTime: new Date('2025-02-03T00:00:00.000Z')
    });
    expect(dirtyArchiveId).toBeTruthy();

    const dirtyFull = await repo.findById({ id: dirtyId });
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
    const legacyMissingId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'legacy-missing',
      indexes: [
        { text: 'missing-type', dataId: 'vec-missing-type' },
        { type: null, text: 'null-type', dataId: 'vec-null-type' }
      ],
      draftIndexes: [{ text: 'missing-draft-type' }],
      indexStatus: null
    });
    const legacyMissingFull = await repo.findById({ id: legacyMissingId });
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
    expect(dirtyRecall[0]?._id).toBe(dirtyId);
    expect(dirtyRecall[0]?.imageDescMap).toEqual({ ok: 'kept-caption' });
    expect(dirtyRecall[0]?.metadata).toBeUndefined();

    const dirtyQuotes = await repo.findQuoteItemsByIds({
      ids: [dirtyId],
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

    // 全库备份两阶段有界读取：游标扫描仅取 { _id, collectionId } 与不透明 rowKey，再按允许的行键有序取正文且不因脏行静默丢行
    if (repo.listBackupExportCursorBatch && repo.findBackupExportRowsByIds) {
      const scannedIds: string[] = [];
      const scannedRowKeyById = new Map<string, string>();
      let backupCursor: string | undefined;
      do {
        const page = await repo.listBackupExportCursorBatch({
          teamId,
          datasetId,
          afterId: backupCursor,
          batchSize: 200
        });
        for (const item of page.items) {
          scannedIds.push(item._id);
          scannedRowKeyById.set(item._id, item.rowKey);
        }
        backupCursor = page.nextCursor;
      } while (backupCursor !== undefined);
      expect(scannedIds.length).toBeGreaterThanOrEqual(chunkCount + 3);
      expect(scannedIds).toContain(dirtyId);

      const orderedSampleIds = [dirtyId, presetId];
      const sampleRows = await repo.findBackupExportRowsByIds({
        teamId,
        datasetId,
        ids: orderedSampleIds.map((id) => scannedRowKeyById.get(id)!)
      });
      expect(sampleRows.map((row) => row._id)).toEqual(orderedSampleIds);
      expect(sampleRows[0]).toMatchObject({ _id: dirtyId, q: '' });
      expect(sampleRows[0]?.metadata).toBeUndefined();
      expect(sampleRows[1]).toMatchObject({
        _id: presetId,
        q: 'Primary Question',
        a: 'Primary Answer',
        metadata: { page: 1 }
      });
      expect(
        await repo.listBackupExportCursorBatch({ teamId, datasetId, afterId: 'invalid-cursor' })
      ).toEqual({ items: [] });
      expect(
        await repo.findBackupExportRowsByIds({ teamId, datasetId, ids: ['invalid-id'] })
      ).toEqual([]);
    }

    if (ctx.dialect === 'mongo') {
      // ISO 字符串格式的 updateTime 在精确 Date CAS 下不匹配（与基线 Mongoose updateOne 1:1 一致）
      expect(
        await repo.updateRebuiltIndexes({
          id: dirtyId,
          expectedUpdateTime: new Date('2025-02-02T00:00:00.000Z'),
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-miss', text: 'miss' }]
        })
      ).toBe(0);
      expect(
        await repo.updateContentAndIndexes({
          id: dirtyId,
          q: 'unchanged',
          a: '',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-miss', text: 'miss' }],
          expectedUpdateTime: new Date('2025-02-02T00:00:00.000Z')
        })
      ).toBe(0);
    }
  });

  it('handles mixed string/ObjectId _id pagination, lookup, and uppercase collectionId normalization', async () => {
    if (
      ctx.dialect !== 'mongo' ||
      !repo.listBackupExportCursorBatch ||
      !repo.findBackupExportRowsByIds
    ) {
      return;
    }
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const colId = createEntityId();
    const prefix = '6600000000000000000000';
    const oidFirstId = `${prefix}10`;
    const strLowerId = `${prefix}99`;
    const strUpperId = `${prefix}AA`;
    const oidSecondId = `${prefix}20`;

    // 使用原生驱动绕过 Mongoose 自动转型，写入混合字符串主键（含与 ObjectId 相同 hex 及大小写）、ObjectId 主键以及大写字符串/缺省 collectionId。
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: oidFirstId,
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: colId.toUpperCase(),
        q: 'string-same-hex-10'
      }
    });
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: strLowerId,
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: colId.toUpperCase(),
        q: 'string-lower-99'
      }
    });
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: strUpperId,
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        q: 'string-upper-AA'
      }
    });
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: new Types.ObjectId(oidFirstId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: colId.toUpperCase(),
        q: 'oid-10'
      }
    });
    await ctx.insertRawRow({
      table: datasetDataMongoCollection.name,
      row: {
        _id: new Types.ObjectId(oidSecondId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colId),
        q: 'oid-20'
      }
    });

    // BSON 升序：string 按字节序在 ObjectId 之前（'1' < '9' < 'A'），同 hex 的 string(10) 与 oid(10) 必须各自保留不合并。
    const expectedIds = [oidFirstId, strLowerId, strUpperId.toLowerCase(), oidFirstId, oidSecondId];
    const expectedQs = [
      'string-same-hex-10',
      'string-lower-99',
      'string-upper-AA',
      'oid-10',
      'oid-20'
    ];

    // 1. 单页全扫（batchSize = 500）
    const singlePage = await repo.listBackupExportCursorBatch({
      teamId,
      datasetId,
      batchSize: 500
    });
    expect(singlePage.nextCursor).toBeUndefined();
    expect(singlePage.items.map((item) => item._id)).toEqual(expectedIds);
    expect(singlePage.items.map((item) => item.collectionId)).toEqual([
      colId,
      colId,
      '',
      colId,
      colId
    ]);

    const singlePageRows = await repo.findBackupExportRowsByIds({
      teamId,
      datasetId,
      ids: singlePage.items.map((item) => item.rowKey)
    });
    expect(singlePageRows.map((row) => row.q)).toEqual(expectedQs);

    // 2. 跨页边界（batchSize = 1），覆盖 string -> string 与 string -> ObjectId 续页
    const pagedIds: string[] = [];
    const pagedQs: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    do {
      const page = await repo.listBackupExportCursorBatch({
        teamId,
        datasetId,
        afterId: cursor,
        batchSize: 1
      });
      pageCount += 1;
      expect(pageCount).toBeLessThanOrEqual(6);
      pagedIds.push(...page.items.map((item) => item._id));
      const pageRows = await repo.findBackupExportRowsByIds({
        teamId,
        datasetId,
        ids: page.items.map((item) => item.rowKey)
      });
      pagedQs.push(...pageRows.map((row) => row.q));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(pagedIds).toEqual(expectedIds);
    expect(pagedQs).toEqual(expectedQs);

    // 仅接受扫描返回的不透明键：空串、裸 24-hex ID、畸形键均被安全忽略，重复行键按首次出现顺序去重。
    expect(await repo.listBackupExportCursorBatch({ teamId, datasetId, afterId: '' })).toEqual({
      items: []
    });
    expect(
      await repo.listBackupExportCursorBatch({ teamId, datasetId, afterId: oidFirstId })
    ).toEqual({ items: [] });
    expect(
      await repo.listBackupExportCursorBatch({ teamId, datasetId, afterId: 'oid:bad' })
    ).toEqual({ items: [] });
    expect(await repo.listBackupExportCursorBatch({ teamId, datasetId, afterId: 'str:' })).toEqual({
      items: []
    });
    expect(await repo.findBackupExportRowsByIds({ teamId, datasetId, ids: [] })).toEqual([]);
    expect(
      await repo.findBackupExportRowsByIds({
        teamId,
        datasetId,
        ids: [oidFirstId, strLowerId]
      })
    ).toEqual([]);

    const strSameHexKey = singlePage.items[0]!.rowKey;
    const strLowerKey = singlePage.items[1]!.rowKey;
    const oidFirstKey = singlePage.items[3]!.rowKey;
    const oidSecondKey = singlePage.items[4]!.rowKey;
    const dedupedRows = await repo.findBackupExportRowsByIds({
      teamId,
      datasetId,
      ids: [
        oidSecondKey,
        oidSecondId,
        'invalid-id',
        'oid:bad',
        'str:',
        strSameHexKey,
        oidFirstKey,
        strLowerKey,
        oidSecondKey,
        strSameHexKey
      ]
    });
    expect(dedupedRows.map((row) => row.q)).toEqual([
      'oid-20',
      'string-same-hex-10',
      'oid-10',
      'string-lower-99'
    ]);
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
    const missingId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'missing updateTime doc',
      indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-0', text: 'm0' }]
    });
    const missingSnap = await repo.findRebuildSnapshotById({ id: missingId });
    expect(missingSnap).not.toBeNull();
    expect(missingSnap?.updateTime).toBeUndefined();
    expect('updateTime' in missingSnap!).toBe(false);
    expect(
      await repo.updateRebuiltIndexes({
        id: missingId,
        expectedUpdateTime: missingSnap?.updateTime ?? null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-1', text: 'm1' }]
      })
    ).toBe(1);
    expect(
      await repo.updateContentAndIndexes({
        id: missingId,
        q: 'concurrent edit',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-2', text: 'm2' }],
        updateTime: new Date('2025-02-03T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.updateRebuiltIndexes({
        id: missingId,
        expectedUpdateTime: null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-m-3', text: 'm3' }]
      })
    ).toBe(0);

    // 3. 显式 updateTime: null：Mongo 保留 null 键，OB 方案 A 归并为 undefined；双端传 null 均命中 1，并发改写为 BSON Date 后传 null 均命中 0
    const nullId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'null updateTime doc',
      indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-0', text: 'n0' }],
      updateTime: null
    });
    const nullSnap = await repo.findRebuildSnapshotById({ id: nullId });
    expect(nullSnap).not.toBeNull();
    if (ctx.dialect === 'mongo') {
      expect(nullSnap?.updateTime).toBeNull();
      expect('updateTime' in nullSnap!).toBe(true);
    } else {
      expect(nullSnap?.updateTime).toBeUndefined();
      expect('updateTime' in nullSnap!).toBe(false);
    }
    expect(
      await repo.updateRebuiltIndexes({
        id: nullId,
        expectedUpdateTime: nullSnap?.updateTime ?? null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-1', text: 'n1' }]
      })
    ).toBe(1);
    expect(
      await repo.updateContentAndIndexes({
        id: nullId,
        q: 'concurrent edit null',
        a: '',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-2', text: 'n2' }],
        updateTime: new Date('2025-02-03T00:00:00.000Z')
      })
    ).toBe(1);
    expect(
      await repo.updateRebuiltIndexes({
        id: nullId,
        expectedUpdateTime: null,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-n-3', text: 'n3' }]
      })
    ).toBe(0);

    if (ctx.dialect === 'mongo') {
      // 4. ISO 字符串 updateTime：与基线原生 Mongoose updateOne({ _id, updateTime: Date }) 保持 1:1（不把字符串转成匹配，命中 0）
      const isoString = '2025-02-02T00:00:00.000Z';
      const isoId = await seedRawDoc({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'iso string updateTime doc',
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-i-0', text: 'i0' }],
        updateTime: isoString
      });
      const isoSnap = await repo.findRebuildSnapshotById({ id: isoId });
      expect(isoSnap?.updateTime).toEqual(new Date(isoString));
      expect(
        await repo.updateRebuiltIndexes({
          id: isoId,
          expectedUpdateTime: isoSnap?.updateTime ?? null,
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-i-1', text: 'i1' }]
        })
      ).toBe(0);
    }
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
    }) =>
      seedRawDoc({
        teamId,
        tmbId,
        datasetId,
        collectionId,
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
      });

    const readNullId = await insertDocWithUpdateTimeState({ suffix: 'display-null' });
    const fullSnap = await repo.findById({ id: readNullId });
    expect(fullSnap).not.toBeNull();
    if (ctx.dialect === 'mongo') {
      expect(fullSnap?.updateTime).toBeNull();
      expect('updateTime' in fullSnap!).toBe(true);
    } else {
      expect(fullSnap?.updateTime).toBeUndefined();
      expect('updateTime' in fullSnap!).toBe(false);
    }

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
    if (ctx.dialect === 'mongo') {
      expect(contentOkSnap?.updateTime).toBeNull();
    } else {
      expect(contentOkSnap?.updateTime).toBeUndefined();
    }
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
        expectedUpdateTime: contentOkSnap!.updateTime ?? null,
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
    if (ctx.dialect === 'mongo') {
      expect(contentRaceSnap?.updateTime).toBeNull();
    } else {
      expect(contentRaceSnap?.updateTime).toBeUndefined();
    }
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
        expectedUpdateTime: contentRaceSnap!.updateTime ?? null,
        updateTime: new Date('2025-03-01T00:01:00.000Z')
      })
    ).toBe(0);

    // 2. updateSystemIndexesAndContent: null CAS + history(updateTime: null) 成功，并发写成 BSON Date 后拒绝
    const sysOkId = await insertDocWithUpdateTimeState({
      suffix: 'sys-ok',
      indexStatus: DatasetDataIndexStageEnum.index
    });
    const sysOkSnap = await repo.findById({ id: sysOkId });
    if (ctx.dialect === 'mongo') {
      expect(sysOkSnap?.updateTime).toBeNull();
    } else {
      expect(sysOkSnap?.updateTime).toBeUndefined();
    }
    expect(
      await repo.updateSystemIndexesAndContent({
        id: sysOkId,
        q: 'updated sys q',
        a: 'updated sys a',
        history: [{ q: sysOkSnap!.q, a: sysOkSnap!.a, updateTime: sysOkSnap!.updateTime }],
        replaceAllIndexes: true,
        nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-s-ok', text: 'sys' }],
        expectedUpdateTime: sysOkSnap!.updateTime ?? null,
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
        expectedUpdateTime: sysRaceSnap!.updateTime ?? null,
        updateTime: new Date('2025-03-01T00:01:00.000Z')
      })
    ).toBe(0);

    if (ctx.dialect === 'mongo') {
      // 2b. 历史损坏标量 indexes（非数组）下 updateSystemIndexesAndContent 与备份行读取均安全降级不报错
      const scalarIndexesId = createEntityId();
      const scalarCollectionId = createEntityId();
      await seedRawDoc({
        _id: scalarIndexesId,
        teamId,
        tmbId,
        datasetId,
        collectionId: scalarCollectionId,
        q: 'legacy scalar indexes',
        a: '',
        indexes: 'bad_non_array',
        updateTime: new Date('2025-02-01T00:00:00.000Z')
      });
      if (repo.getBackupExportSchema) {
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
      }
      if (repo.listBackupExportCursorBatch && repo.findBackupExportRowsByIds) {
        const scalarCursorPage = await repo.listBackupExportCursorBatch({ teamId, datasetId });
        const scalarRowKey = scalarCursorPage.items.find(
          (item) => item._id === scalarIndexesId
        )?.rowKey;
        expect(scalarRowKey).toBeDefined();
        expect(
          await repo.findBackupExportRowsByIds({
            teamId,
            datasetId,
            ids: [scalarRowKey!]
          })
        ).toEqual([
          {
            _id: scalarIndexesId,
            q: 'legacy scalar indexes',
            a: '',
            indexes: []
          }
        ]);
      }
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
      await seedRawDoc({
        _id: objectIndexesId,
        teamId,
        tmbId,
        datasetId,
        collectionId: objectCollectionId,
        q: 'legacy single object indexes',
        a: '',
        indexes: legacyObjectIndex,
        updateTime: new Date('2025-02-01T00:00:00.000Z')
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
    }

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
        expectedUpdateTime: replaceOkSnap!.updateTime ?? null,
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
        expectedUpdateTime: replaceRaceSnap!.updateTime ?? null,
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
        expectedUpdateTime: prependOkSnap!.updateTime ?? null,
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
        expectedUpdateTime: prependRaceSnap!.updateTime ?? null,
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

    // 跨 MAX_MONGO_INSERT_CHUNK_SIZE（1,000）分片回查全库备份正文：通过游标扫描获取全部 1,005 个行键并单次逆序回查，断言完整保序无漏片。
    if (repo.listBackupExportCursorBatch && repo.findBackupExportRowsByIds) {
      const scannedBackupItems: Array<{ _id: string; rowKey: string }> = [];
      let backupChunkCursor: string | undefined;
      do {
        const page = await repo.listBackupExportCursorBatch({
          teamId,
          datasetId,
          afterId: backupChunkCursor,
          batchSize: 500
        });
        scannedBackupItems.push(
          ...page.items.map((item) => ({ _id: item._id, rowKey: item.rowKey }))
        );
        backupChunkCursor = page.nextCursor;
      } while (backupChunkCursor !== undefined);
      expect(scannedBackupItems).toHaveLength(total);

      const reversedItems = [...scannedBackupItems].reverse();
      const backupRowsByRowKeys = await repo.findBackupExportRowsByIds({
        teamId,
        datasetId,
        ids: reversedItems.map((item) => item.rowKey)
      });
      expect(backupRowsByRowKeys.map((row) => row._id)).toEqual(
        reversedItems.map((item) => item._id)
      );
    }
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
    await expectInvalidEntityIdRejected(
      () =>
        repo.listDeletionBatch({
          teamId,
          datasetId: 'invalid',
          collectionIds: [collectionId]
        }),
      ctx.dialect
    );
    await expectInvalidEntityIdRejected(
      () =>
        repo.listDeletionBatch({
          teamId,
          datasetId: 'invalid',
          collectionIds: 'all'
        }),
      ctx.dialect
    );
    await expectInvalidEntityIdRejected(
      () =>
        repo.listDeletionBatch({
          teamId: 'invalid',
          datasetId,
          collectionIds: 'all'
        }),
      ctx.dialect
    );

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

  it('returns matchedCount semantics across empty and non-empty indexes', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const sameTime = new Date('2025-04-01T12:34:56.789Z');
    const nextTime = new Date(sameTime.getTime() + 1);
    const staleTime = new Date(sameTime.getTime() + 2);
    expect(staleTime).not.toEqual(sameTime);
    const systemIndex = {
      type: DatasetDataIndexTypeEnum.default,
      dataId: 'vec-sys-same-ms',
      text: 'system same-ms text'
    };
    const customIndex = {
      type: DatasetDataIndexTypeEnum.custom,
      dataId: 'vec-custom-same-ms',
      text: 'custom same-ms text'
    };
    const missingId = createEntityId();

    const [emptyDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'same-ms empty q',
          a: 'same-ms empty a',
          chunkIndex: 0,
          updateTime: sameTime,
          indexes: []
        }
      ]
    });
    const [indexedDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'same-ms indexed q',
          a: 'same-ms indexed a',
          chunkIndex: 1,
          updateTime: sameTime,
          indexes: [systemIndex, customIndex]
        }
      ]
    });

    // 1. 空索引连续三次同毫秒等值保存：双库统一返回 matchedCount 1。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(
        await repo.updateContentAndIndexes({
          id: emptyDoc._id,
          q: 'same-ms empty q',
          a: 'same-ms empty a',
          indexes: [],
          expectedVectorIds: [],
          expectedUpdateTime: sameTime,
          updateTime: sameTime
        })
      ).toBe(1);
      expect(
        await repo.updateSystemIndexesAndContent({
          id: emptyDoc._id,
          q: 'same-ms empty q',
          a: 'same-ms empty a',
          replaceAllIndexes: true,
          nextIndexes: [],
          expectedVectorIds: [],
          expectedUpdateTime: sameTime,
          updateTime: sameTime
        })
      ).toBe(1);
      expect(
        await repo.updateSystemIndexesAndContent({
          id: emptyDoc._id,
          q: 'same-ms empty q',
          a: 'same-ms empty a',
          replaceAllIndexes: false,
          nextIndexes: [],
          expectedVectorIds: [],
          expectedUpdateTime: sameTime,
          updateTime: sameTime
        })
      ).toBe(1);
    }
    // 旧版本、错误向量快照及记录不存在均返回 0。
    expect(
      await repo.updateContentAndIndexes({
        id: emptyDoc._id,
        q: 'same-ms empty q',
        a: 'same-ms empty a',
        indexes: [],
        expectedVectorIds: [],
        expectedUpdateTime: staleTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateContentAndIndexes({
        id: emptyDoc._id,
        q: 'same-ms empty q',
        a: 'same-ms empty a',
        indexes: [],
        expectedVectorIds: ['vec-wrong'],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: emptyDoc._id,
        q: 'same-ms empty q',
        a: 'same-ms empty a',
        replaceAllIndexes: true,
        nextIndexes: [],
        expectedVectorIds: [],
        expectedUpdateTime: staleTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: emptyDoc._id,
        q: 'same-ms empty q',
        a: 'same-ms empty a',
        replaceAllIndexes: false,
        nextIndexes: [],
        expectedVectorIds: ['vec-wrong'],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateContentAndIndexes({
        id: missingId,
        q: 'same-ms empty q',
        a: 'same-ms empty a',
        indexes: [],
        expectedVectorIds: [],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: missingId,
        q: 'same-ms empty q',
        a: 'same-ms empty a',
        replaceAllIndexes: true,
        nextIndexes: [],
        expectedVectorIds: [],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(0);

    // 2. 非空索引真实内容/顺序变更返回 1。
    expect(
      await repo.updateContentAndIndexes({
        id: indexedDoc._id,
        q: 'same-ms indexed q v2',
        a: 'same-ms indexed a',
        indexes: [systemIndex, customIndex],
        expectedVectorIds: ['vec-sys-same-ms', 'vec-custom-same-ms'],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(1);
    expect(
      await repo.updateSystemIndexesAndContent({
        id: indexedDoc._id,
        q: 'same-ms indexed q v3',
        a: 'same-ms indexed a',
        replaceAllIndexes: true,
        nextIndexes: [systemIndex, customIndex],
        expectedVectorIds: ['vec-sys-same-ms', 'vec-custom-same-ms'],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(1);
    // 只换系统索引（保留自定义索引）改变数组顺序，返回 1。
    expect(
      await repo.updateSystemIndexesAndContent({
        id: indexedDoc._id,
        q: 'same-ms indexed q v3',
        a: 'same-ms indexed a',
        replaceAllIndexes: false,
        nextIndexes: [systemIndex],
        expectedVectorIds: ['vec-sys-same-ms'],
        expectedUpdateTime: sameTime,
        updateTime: sameTime
      })
    ).toBe(1);

    // 3. updateRebuiltIndexes 在基线 Mongo 即返回 matchedCount：同毫秒等值命中持续返回 1；错版本/错向量/缺失返回 0。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(
        await repo.updateRebuiltIndexes({
          id: indexedDoc._id,
          expectedVectorIds: ['vec-custom-same-ms', 'vec-sys-same-ms'],
          expectedUpdateTime: sameTime,
          indexes: [customIndex, systemIndex],
          updateTime: sameTime
        })
      ).toBe(1);
    }
    expect(
      await repo.updateRebuiltIndexes({
        id: indexedDoc._id,
        expectedVectorIds: ['vec-custom-same-ms', 'vec-sys-same-ms'],
        expectedUpdateTime: staleTime,
        indexes: [customIndex, systemIndex],
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateRebuiltIndexes({
        id: indexedDoc._id,
        expectedVectorIds: ['vec-wrong'],
        expectedUpdateTime: sameTime,
        indexes: [customIndex, systemIndex],
        updateTime: sameTime
      })
    ).toBe(0);
    expect(
      await repo.updateRebuiltIndexes({
        id: missingId,
        expectedVectorIds: ['vec-custom-same-ms', 'vec-sys-same-ms'],
        expectedUpdateTime: sameTime,
        indexes: [customIndex, systemIndex],
        updateTime: sameTime
      })
    ).toBe(0);

    // 4. 实际索引文档变更与 replaceCustomIndex 命中/未命中语义。
    const updatedCustomIndex = { ...customIndex, text: 'custom updated text' };
    const updatedSystemIndex = { ...systemIndex, text: 'system updated text' };
    expect(
      await repo.updateRebuiltIndexes({
        id: indexedDoc._id,
        expectedVectorIds: ['vec-custom-same-ms', 'vec-sys-same-ms'],
        expectedUpdateTime: sameTime,
        indexes: [updatedCustomIndex, updatedSystemIndex],
        updateTime: nextTime
      })
    ).toBe(1);
    expect(
      await repo.replaceCustomIndex({
        id: indexedDoc._id,
        oldVectorId: 'vec-custom-same-ms',
        newIndex: { ...customIndex, text: 'custom replaced text' },
        expectedUpdateTime: nextTime,
        updateTime: nextTime
      })
    ).toBe(1);
    expect(
      await repo.replaceCustomIndex({
        id: indexedDoc._id,
        oldVectorId: 'vec-custom-same-ms',
        newIndex: customIndex,
        expectedUpdateTime: sameTime,
        updateTime: nextTime
      })
    ).toBe(0);
    expect(
      await repo.replaceCustomIndex({
        id: indexedDoc._id,
        oldVectorId: 'vec-wrong',
        newIndex: customIndex,
        expectedUpdateTime: nextTime,
        updateTime: nextTime
      })
    ).toBe(0);
    expect(
      await repo.replaceCustomIndex({
        id: missingId,
        oldVectorId: 'vec-custom-same-ms',
        newIndex: customIndex,
        expectedUpdateTime: nextTime,
        updateTime: nextTime
      })
    ).toBe(0);

    const reloadedEmpty = await repo.findById({ id: emptyDoc._id });
    expect(reloadedEmpty?.q).toBe('same-ms empty q');
    expect(reloadedEmpty?.a).toBe('same-ms empty a');
    expect(reloadedEmpty?.updateTime).toEqual(sameTime);
    expect(reloadedEmpty?.indexes).toEqual([]);

    const reloadedIndexed = await repo.findById({ id: indexedDoc._id });
    expect(reloadedIndexed?.q).toBe('same-ms indexed q v3');
    expect(reloadedIndexed?.a).toBe('same-ms indexed a');
    expect(reloadedIndexed?.updateTime).toEqual(nextTime);
    // 只换系统索引时保留自定义索引在前、新系统索引在后，双库顺序一致。
    expect(reloadedIndexed?.indexes).toEqual([
      { ...customIndex, text: 'custom replaced text' },
      updatedSystemIndex
    ]);
  });

  it('chunks listRebuildPage across 2,500 collectionIds with bounded SeekDB bind params and global order', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionIds = Array.from({ length: 2_500 }, (_, idx) =>
      (idx + 1).toString(16).padStart(24, '0')
    );
    const bucketIndexes = [0, 600, 1_200, 1_800, 2_499];
    const items: Array<Parameters<DatasetDataRepository['createMany']>[0]['items'][number]> = [];
    const expected: Array<{ _id: string; collectionId: string }> = [];
    for (const bucketIdx of bucketIndexes) {
      const collectionId = collectionIds[bucketIdx]!;
      const rowIds =
        bucketIdx === 600
          ? ['0000000000000000000000b2', '0000000000000000000000b1']
          : [createEntityId()];
      for (const rowId of rowIds) {
        items.push({
          _id: rowId,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: `rebuild-chunk-${bucketIdx}-${rowId}`,
          a: '',
          chunkIndex: 0
        });
        expected.push({ _id: rowId, collectionId });
      }
    }
    expected.sort((left, right) =>
      left.collectionId !== right.collectionId
        ? compareOceanBaseUtf8(left.collectionId, right.collectionId)
        : compareOceanBaseUtf8(left._id, right._id)
    );
    await repo.createMany({ items });

    // 乱序并注入重复集合 ID，验证去重、UTF-8 字节序升序与跨片全局排序。
    const inputCollectionIds = [...collectionIds].reverse();
    inputCollectionIds.push(collectionIds[0]!, collectionIds[1_200]!, collectionIds[2_499]!);

    const obDb = ctx.dialect === 'oceanbase' ? getObDb() : undefined;
    const paramSpy = obDb !== undefined ? vi.spyOn(obDb.getExecutor(), 'executeQuery') : undefined;
    let page: Array<{ _id: string; collectionId: string }>;
    let secondPage: Array<{ _id: string; collectionId: string }>;
    try {
      page = await repo.listRebuildPage({
        teamId,
        datasetId,
        collectionIds: inputCollectionIds,
        limit: 10
      });
      secondPage = await repo.listRebuildPage({
        teamId,
        datasetId,
        collectionIds: inputCollectionIds,
        after: { collectionId: expected[1]!.collectionId, dataId: expected[1]!._id },
        limit: 10
      });
      if (paramSpy !== undefined) {
        const paramCounts = paramSpy.mock.calls.map((call) => call[0]?.parameters.length ?? 0);
        expect(paramSpy.mock.calls.length).toBeGreaterThanOrEqual(5);
        expect(Math.max(...paramCounts)).toBeLessThanOrEqual(520);
      }
    } finally {
      paramSpy?.mockRestore();
    }
    expect(page).toEqual(expected);
    expect(secondPage).toEqual(expected.slice(2));
  });

  it.runIf(backend.dialect === 'mongo')(
    'exports the cited version of edited chunks in stable order without changing ordinary exports',
    async () => {
      const scope = {
        teamId: createEntityId(),
        datasetId: createEntityId(),
        collectionId: createEntityId()
      };
      const tmbId = createEntityId();
      const past = new Date('2026-01-01T00:00:00Z');
      const chatTime = new Date('2026-01-02T00:00:00Z');
      const future = new Date('2026-01-03T00:00:00Z');
      const first = new Types.ObjectId();
      const second = new Types.ObjectId();
      await seedRawDoc({
        ...scope,
        tmbId,
        _id: second,
        chunkIndex: 1,
        q: 'unchanged',
        updateTime: past
      });
      await seedRawDoc({
        ...scope,
        tmbId,
        _id: first,
        chunkIndex: 1,
        q: 'edited',
        a: 'later answer',
        updateTime: future,
        history: [
          { q: 'later revision', updateTime: future },
          { q: 'cited', a: 'original', updateTime: past },
          { q: 'older', updateTime: new Date(0) }
        ]
      });
      await seedRawDoc({ ...scope, tmbId, chunkIndex: 2, q: 'new', updateTime: future });
      const read = async (beforeUpdateTime?: Date) => {
        const rows = [];
        for await (const row of repo.iterateCollectionExportRows({
          ...scope,
          beforeUpdateTime,
          batchSize: 1
        }))
          rows.push(row);
        return rows;
      };
      expect(await read(chatTime)).toEqual([{ q: 'cited', a: 'original' }, { q: 'unchanged' }]);
      expect(await read()).toEqual([
        { q: 'edited', a: 'later answer' },
        { q: 'unchanged' },
        { q: 'new' }
      ]);
    }
  );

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

    // Unicode 14.0.0 Simple Case Folding 与空白关键词短路（对拍 list 与 total）。
    const unicodeColId = createEntityId();
    const [docSigma, docLongS, docIstanbul] = await repo.createMany({
      items: [
        { teamId, tmbId, datasetId, collectionId: unicodeColId, q: 'αβς', a: '', chunkIndex: 0 },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: unicodeColId,
          q: 'plain',
          a: 'teſt',
          chunkIndex: 1
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: unicodeColId,
          q: 'İstanbul',
          a: '',
          chunkIndex: 2
        }
      ]
    });
    const sigmaPage = await repo.listPage({
      teamId,
      datasetId,
      collectionId: unicodeColId,
      searchText: 'σ',
      offset: 0,
      limit: 10
    });
    expect(sigmaPage.total).toBe(1);
    expect(sigmaPage.list.map((d) => d._id)).toEqual([docSigma._id]);

    const longSPage = await repo.listPage({
      teamId,
      datasetId,
      collectionId: unicodeColId,
      searchText: 'TEST',
      offset: 0,
      limit: 10
    });
    expect(longSPage.total).toBe(1);
    expect(longSPage.list.map((d) => d._id)).toEqual([docLongS._id]);

    const istanbulPage = await repo.listPage({
      teamId,
      datasetId,
      collectionId: unicodeColId,
      searchText: 'ist',
      offset: 0,
      limit: 10
    });
    expect(istanbulPage.total).toBe(0);
    expect(istanbulPage.list).toEqual([]);

    const whitespacePage = await repo.listPage({
      teamId,
      datasetId,
      collectionId: unicodeColId,
      searchText: '   \t ',
      offset: 0,
      limit: 10
    });
    expect(whitespacePage.total).toBe(3);
    expect(whitespacePage.list.map((d) => d._id)).toEqual([
      docSigma._id,
      docLongS._id,
      docIstanbul._id
    ]);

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

  it('aggregates dataset/collection counts and rebuild screening with dialect indexStatus semantics', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const col1 = createEntityId();
    const col2 = createEntityId();

    const [missingStatusDoc] = await repo.createMany({
      items: [
        // col1: 1 missing indexStatus (= trained), 1 explicit null indexStatus (Mongo != trained; OB 方案 A SQL NULL = trained/待重建), 1 active auto, 1 error index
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
    const nullStatusId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId: col1,
      q: 'null status historical row',
      indexStatus: null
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
      trainedCount: ctx.dialect === 'mongo' ? 1 : 2,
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

    // 重建筛选：Mongo 区分显式 null 与缺省；OB 方案 A 将 index_status IS NULL 统一视为待重建。
    const rebuildPage = await repo.listRebuildPage({
      teamId,
      datasetId,
      collectionIds: [col1],
      limit: 10
    });
    const expectedRebuildIds =
      ctx.dialect === 'mongo'
        ? [missingStatusDoc._id]
        : [missingStatusDoc._id, nullStatusId].sort();
    expect(rebuildPage.map((row) => row._id)).toEqual(expectedRebuildIds);
    expect(
      await repo.markCollectionsRebuildPending({
        teamId,
        datasetId,
        dataIds: [missingStatusDoc._id, nullStatusId],
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
      })
    ).toBe(expectedRebuildIds.length);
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
    // 空范围与 after 排除全部集合时返回空，与 Mongo 基线一致（不额外校验未被查询的 teamId/datasetId 或 limit）。
    expect(await repo.listRebuildPage({ ...scope, collectionIds: [], limit: 10 })).toEqual([]);
    const afterAll = { collectionId: 'ffffffffffffffffffffffff', dataId: first._id };
    expect(await repo.listRebuildPage({ ...page, after: afterAll })).toEqual([]);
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

    // 跨批标记（> DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE）：断言两批合计 501、重放 0。
    const batchCollectionId = createEntityId();
    const batchSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1;
    const batchDocs = await repo.createMany({
      items: Array.from({ length: batchSize }, (_, idx) => ({
        ...scope,
        collectionId: batchCollectionId,
        tmbId: common.tmbId,
        q: `rebuild-batch-${idx}`
      }))
    });
    const batchIds = batchDocs.map((doc) => doc._id);
    const markBatch = (
      tx?: Parameters<DatasetDataRepository['markCollectionsRebuildPending']>[0]['tx']
    ) =>
      repo.markCollectionsRebuildPending({
        ...scope,
        dataIds: batchIds,
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
        ...(tx !== undefined ? { tx } : {})
      });
    if (ctx.dialect === 'oceanbase') {
      const batchCapture = createOceanBaseExplainCapture({
        executor: getObDb(),
        repoToken: DatasetDataRepoToken
      });
      const captured = await batchCapture.captureRolledBackTx(async (tx) => {
        expect(await markBatch(tx)).toBe(batchSize);
      });
      const updateQueries = captured.filter((query) => /^\s*update\b/i.test(query.sql));
      expect(updateQueries).toHaveLength(2);
      expect(updateQueries[0]!.parameters.length - updateQueries[1]!.parameters.length).toBe(
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE - 1
      );
    }
    expect(await markBatch()).toBe(batchSize);
    expect(await markBatch()).toBe(0);
    expect(
      await repo.listRebuildPage({ ...scope, collectionIds: [batchCollectionId], limit: 10 })
    ).toEqual([]);
    expect(
      await repo.getCollectionTrainingDetailCounts({ ...scope, collectionId: batchCollectionId })
    ).toMatchObject({
      count: batchSize,
      trainedCount: 0,
      rebuildIndexActiveCount: batchSize
    });
  });

  it('匹配 Mongo listRebuildPage 零值与负值 limit 边界（含/不含断点及正数跨集合）', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colA = '000000000000000000000010';
    const colB = '000000000000000000000020';
    const seeded = [
      { _id: '0000000000000000000000a0', collectionId: colA, q: 'rebuild-limit-a0' },
      { _id: '0000000000000000000000a1', collectionId: colA, q: 'rebuild-limit-a1' },
      { _id: '0000000000000000000000a2', collectionId: colA, q: 'rebuild-limit-a2' },
      { _id: '0000000000000000000000a3', collectionId: colA, q: 'rebuild-limit-a3' },
      { _id: '0000000000000000000000b0', collectionId: colB, q: 'rebuild-limit-b0' },
      { _id: '0000000000000000000000b1', collectionId: colB, q: 'rebuild-limit-b1' }
    ];
    await repo.createMany({
      items: seeded.map(({ _id, collectionId, q }) => ({
        _id,
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q
      }))
    });
    const expected = seeded.map(({ _id, collectionId }) => ({ _id, collectionId }));
    const colARemaining = expected.slice(1, 4);
    const base = { teamId, datasetId, collectionIds: [colA, colB] };
    const afterA0 = { collectionId: colA, dataId: expected[0]!._id };
    const afterA3 = { collectionId: colA, dataId: expected[3]!._id };
    const afterBeforeAll = {
      collectionId: '000000000000000000000005',
      dataId: '000000000000000000000001'
    };

    // 续读同一集合剩 3 行：limit = 0 保留当前集合不限条语义（不续读后续集合）。
    expect(await repo.listRebuildPage({ ...base, after: afterA0, limit: 0 })).toEqual(
      colARemaining
    );
    // 续读当前集合已无剩余行时，limit = 0 不再续读后续集合。
    expect(await repo.listRebuildPage({ ...base, after: afterA3, limit: 0 })).toEqual([]);
    // 无断点或断点不命中请求集合时，limit <= 0 不触达查询直接返回空（与 Mongo 基线一致）。
    expect(await repo.listRebuildPage({ ...base, limit: 0 })).toEqual([]);
    expect(await repo.listRebuildPage({ ...base, after: afterBeforeAll, limit: 0 })).toEqual([]);
    expect(await repo.listRebuildPage({ ...base, teamId: 'not-an-entity-id', limit: 0 })).toEqual(
      []
    );

    // 负值在构造 SQL 前按绝对值归一：续读当前集合取前 2 行且不续读后续集合。
    expect(await repo.listRebuildPage({ ...base, after: afterA0, limit: -2 })).toEqual(
      colARemaining.slice(0, 2)
    );
    expect(await repo.listRebuildPage({ ...base, after: afterA3, limit: -2 })).toEqual([]);
    expect(await repo.listRebuildPage({ ...base, limit: -2 })).toEqual([]);
    expect(await repo.listRebuildPage({ ...base, after: afterBeforeAll, limit: -2 })).toEqual([]);

    // 正数跨集合：续读当前集合优先，未满再从后续集合按 (collectionId ASC, _id ASC) 补齐。
    expect(await repo.listRebuildPage({ ...base, after: afterA0, limit: 5 })).toEqual([
      ...colARemaining,
      ...expected.slice(4)
    ]);
    expect(await repo.listRebuildPage({ ...base, after: afterA0, limit: 2 })).toEqual(
      colARemaining.slice(0, 2)
    );
    expect(await repo.listRebuildPage({ ...base, after: afterA3, limit: 3 })).toEqual(
      expected.slice(4)
    );
    expect(await repo.listRebuildPage({ ...base, limit: 5 })).toEqual(expected.slice(0, 5));
    expect(await repo.listRebuildPage({ ...base, after: afterBeforeAll, limit: 4 })).toEqual(
      expected.slice(0, 4)
    );
  });

  it('strictly rejects corrupted listRebuildPage rows on full and single-row pages', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionFull = createEntityId();
    const collectionSingle = createEntityId();
    const validId = '00000000000000000000001a';
    const corruptId = '00000000000000000000001g';
    const corruptSingleId = '00000000000000000000001h';
    const validId2 = '000000000000000000000020';
    const seedRow = async (id: string, collectionId: string, q: string) => {
      const updateTime = new Date('2025-06-01T00:00:00.000Z');
      if (ctx.dialect === 'mongo') {
        await ctx.insertRawRow({
          table: datasetDataMongoCollection.name,
          row: {
            _id: id,
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            datasetId: new Types.ObjectId(datasetId),
            collectionId: new Types.ObjectId(collectionId),
            q,
            indexStatus: DatasetDataIndexStatusEnum.indexed,
            indexes: [],
            updateTime
          }
        });
      } else {
        await seedRawDoc({
          _id: id,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q,
          indexStatus: DatasetDataIndexStatusEnum.indexed,
          indexes: [],
          updateTime
        });
      }
    };
    // 满页中夹带坏行（主键非 24-hex）必须严格抛 DbRecordCorruptedError，不得被 parseList 静默跳过。
    await seedRow(validId, collectionFull, 'good-1a');
    await seedRow(corruptId, collectionFull, 'bad-1g');
    await seedRow(validId2, collectionFull, 'good-20');
    await expect(
      repo.listRebuildPage({ teamId, datasetId, collectionIds: [collectionFull], limit: 2 })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    // 仅有坏行时同样严格抛错。
    await seedRow(corruptSingleId, collectionSingle, 'bad-single');
    await expect(
      repo.listRebuildPage({ teamId, datasetId, collectionIds: [collectionSingle], limit: 10 })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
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

    // Prepend custom index & remove it, including Mongo $type: 'array' guard when indexes is null
    expect(
      await repo.prependCustomIndex({
        id: item._id,
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-ext', text: 'custom' }
      })
    ).toBe(1);
    expect(await repo.removeCustomIndex({ id: item._id, vectorId: 'vec-ext' })).toBe(1);

    if (ctx.dialect === 'mongo') {
      const nullIndexesId = await seedRawDoc({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'null indexes legacy doc',
        indexes: null
      });
      expect(await repo.removeCustomIndex({ id: nullIndexesId, vectorId: 'vec-missing' })).toBe(0);
    }
  });

  it('strictly rejects malformed and trailing-space IDs across oid-validated entrypoints with zero writes or deletes', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const [doc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'strict-id-target',
          indexes: [
            { type: DatasetDataIndexTypeEnum.default, dataId: 'vec-strict', text: 'strict' }
          ]
        }
      ]
    });

    const assertInvalidIdRejected = (fn: () => Promise<unknown>) =>
      expectInvalidEntityIdRejected(fn, ctx.dialect);

    for (const [badTeamId, badDatasetId, badCollectionId] of [
      [`${teamId} `, datasetId, collectionId],
      ['invalid-id', datasetId, collectionId],
      [teamId, `${datasetId} `, collectionId],
      [teamId, 'invalid-id', collectionId],
      [teamId, datasetId, `${collectionId} `],
      [teamId, datasetId, 'invalid-id']
    ] as const) {
      await assertInvalidIdRejected(() =>
        repo.listReferencedVectorIds({
          teamId: badTeamId,
          datasetId: badDatasetId,
          collectionId: badCollectionId,
          vectorIds: ['vec-strict']
        })
      );
      await assertInvalidIdRejected(() =>
        runInTransaction(
          (tx) =>
            repo.listVectorTargets({
              teamId: badTeamId,
              datasetIds: [badDatasetId],
              collectionIds: [badCollectionId],
              afterId: doc._id,
              tx
            }),
          { repos: [DatasetDataRepoToken] }
        )
      );
    }

    for (const badAfterId of [`${doc._id} `, 'invalid-id'] as const) {
      await assertInvalidIdRejected(() =>
        runInTransaction(
          (tx) =>
            repo.listVectorTargets({
              teamId,
              datasetIds: [datasetId],
              collectionIds: [collectionId],
              afterId: badAfterId,
              tx
            }),
          { repos: [DatasetDataRepoToken] }
        )
      );
    }

    for (const [badTeamId, badDatasetId] of [
      [`${teamId} `, datasetId],
      ['invalid-id', datasetId],
      [teamId, `${datasetId} `],
      [teamId, 'invalid-id']
    ] as const) {
      await assertInvalidIdRejected(() =>
        repo.deleteBatch({ teamId: badTeamId, datasetId: badDatasetId, ids: [doc._id] })
      );
      await assertInvalidIdRejected(() =>
        repo.deleteBatch({ teamId: badTeamId, datasetId: badDatasetId, ids: [] })
      );
      await assertInvalidIdRejected(() =>
        repo.listDeletionBatch({ teamId: badTeamId, datasetId: badDatasetId, collectionIds: 'all' })
      );
    }

    // 空 datasetIds 仍需先校验 collectionIds 元素与 afterId 游标。
    await assertInvalidIdRejected(() =>
      runInTransaction(
        (tx) =>
          repo.listVectorTargets({
            teamId,
            datasetIds: [],
            collectionIds: [`${collectionId} `],
            tx
          }),
        { repos: [DatasetDataRepoToken] }
      )
    );
    await assertInvalidIdRejected(() =>
      runInTransaction(
        (tx) => repo.listVectorTargets({ teamId, datasetIds: [], afterId: 'invalid-id', tx }),
        { repos: [DatasetDataRepoToken] }
      )
    );

    const stillIntact = await repo.findById({ id: doc._id });
    expect(stillIntact?.q).toBe('strict-id-target');
    expect(stillIntact?.indexes.map((idx) => idx.dataId)).toEqual(['vec-strict']);
  });

  it('aligns removeCustomIndex and prependCustomIndex across missing, null, and array indexes states', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const initialTime = new Date('2025-03-01T00:00:00.000Z');
    const changedTime = new Date('2025-03-02T00:00:00.000Z');

    const [doc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'remove-custom-index-check',
          updateTime: initialTime,
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-space', text: 't' }]
        }
      ]
    });

    // 1. 有效数组 + 未命中（含尾空格）+ updateTime 变化 => 返回 1、更新时间、保留原索引。
    expect(
      await repo.removeCustomIndex({
        id: doc._id,
        vectorId: 'vec-space ',
        updateTime: changedTime
      })
    ).toBe(1);
    const afterChangedTime = await repo.findById({ id: doc._id });
    expect(afterChangedTime?.updateTime?.getTime()).toBe(changedTime.getTime());
    expect(afterChangedTime?.indexes.map((idx) => idx.dataId)).toEqual(['vec-space']);

    // 2. 有效数组 + 未命中 + updateTime 相同 => 返回 0、原值不变。
    expect(
      await repo.removeCustomIndex({
        id: doc._id,
        vectorId: 'absent-vec',
        updateTime: changedTime
      })
    ).toBe(0);
    const afterSameTime = await repo.findById({ id: doc._id });
    expect(afterSameTime?.updateTime?.getTime()).toBe(changedTime.getTime());
    expect(afterSameTime?.indexes.map((idx) => idx.dataId)).toEqual(['vec-space']);

    // 3. 三态之一：真实空数组 [] 执行删除 => 返回 1 并更新 updateTime。
    const emptyArrayId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'legacy-empty-array-indexes',
      updateTime: initialTime,
      indexes: []
    });
    expect(
      await repo.removeCustomIndex({
        id: emptyArrayId,
        vectorId: 'absent-vec',
        updateTime: changedTime
      })
    ).toBe(1);
    expect((await repo.findById({ id: emptyArrayId }))?.updateTime?.getTime()).toBe(
      changedTime.getTime()
    );

    // 4 & 5. Mongo 单侧保留历史缺失与显式 null indexes 三态差异断言；OB 方案 A 子表 0 行统一返回 indexes: []。
    if (ctx.dialect === 'mongo') {
      // 4. 三态之二：历史缺失 indexes 字段 => 删除返回 0 且不改时间；追加允许晋升为数组，随后删除生效。
      const missingIndexesId = await seedRawDoc({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'legacy-missing-indexes',
        updateTime: initialTime
      });
      expect(
        await repo.removeCustomIndex({
          id: missingIndexesId,
          vectorId: 'absent-vec',
          updateTime: changedTime
        })
      ).toBe(0);
      expect((await repo.findById({ id: missingIndexesId }))?.updateTime?.getTime()).toBe(
        initialTime.getTime()
      );
      expect(
        await repo.prependCustomIndex({
          id: missingIndexesId,
          newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-promoted', text: 'p' },
          updateTime: changedTime
        })
      ).toBe(1);
      const promoted = await repo.findById({ id: missingIndexesId });
      expect(promoted?.indexes.map((idx) => idx.dataId)).toEqual(['vec-promoted']);
      expect(promoted?.updateTime?.getTime()).toBe(changedTime.getTime());
      expect(
        await repo.removeCustomIndex({
          id: missingIndexesId,
          vectorId: 'vec-promoted',
          updateTime: changedTime
        })
      ).toBe(1);
      expect((await repo.findById({ id: missingIndexesId }))?.indexes).toEqual([]);

      // 5. 三态之三：历史 indexes: null 脏行 => 删除返回 0 且不改时间；追加拒绝报错且零写入。
      const nullIndexesId = await seedRawDoc({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'legacy-null-indexes',
        updateTime: initialTime,
        indexes: null
      });
      expect(
        await repo.removeCustomIndex({
          id: nullIndexesId,
          vectorId: 'absent-vec',
          updateTime: changedTime
        })
      ).toBe(0);
      await expect(
        repo.prependCustomIndex({
          id: nullIndexesId,
          newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-denied', text: 'd' },
          updateTime: changedTime
        })
      ).rejects.toThrow(/must be an array/i);
      const nullIndexesRow = await repo.findById({ id: nullIndexesId });
      expect(nullIndexesRow?.updateTime?.getTime()).toBe(initialTime.getTime());
      expect(nullIndexesRow?.indexes).toEqual([]);
    } else {
      // OB 方案 A：dataset_data_indexes 0 行统一视为空数组 indexes: []（不区分缺失/null/空数组）。
      const zeroChildId = await seedRawDoc({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'ob-zero-child-indexes',
        updateTime: initialTime
      });
      expect((await repo.findById({ id: zeroChildId }))?.indexes).toEqual([]);
      expect(
        await repo.removeCustomIndex({
          id: zeroChildId,
          vectorId: 'absent-vec',
          updateTime: changedTime
        })
      ).toBe(1);
      expect((await repo.findById({ id: zeroChildId }))?.updateTime?.getTime()).toBe(
        changedTime.getTime()
      );
      expect(
        await repo.prependCustomIndex({
          id: zeroChildId,
          newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-ob-added', text: 'p' },
          updateTime: changedTime
        })
      ).toBe(1);
      expect((await repo.findById({ id: zeroChildId }))?.indexes.map((idx) => idx.dataId)).toEqual([
        'vec-ob-added'
      ]);
      expect(
        await repo.removeCustomIndex({
          id: zeroChildId,
          vectorId: 'vec-ob-added',
          updateTime: changedTime
        })
      ).toBe(1);
      expect((await repo.findById({ id: zeroChildId }))?.indexes).toEqual([]);
    }
  });

  it('keeps systemPageRange on unchanged retry, clears it on content change, and degrades corrupted stored ranges on read', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const base = {
      teamId,
      tmbId,
      datasetId,
      collectionId,
      a: '',
      chunkIndex: 1,
      indexStatus: DatasetDataIndexStageEnum.index,
      indexError: true,
      indexErrorMsg: 'failed',
      systemPageRange: { pageStart: 2, pageEnd: 2 },
      metadata: { pageStart: 42 }
    };

    const [sameDoc, changedDoc] = await repo.createMany({
      items: [
        { ...base, q: '同文确认' },
        { ...base, q: '待改文' }
      ]
    });
    expect(sameDoc.systemPageRange).toEqual({ pageStart: 2, pageEnd: 2 });

    // 原样确认（同文、clearPageRange=false）：保留系统页码与用户 metadata
    await repo.retryEditableDocumentTrainingItems({
      teamId,
      datasetId,
      collectionId,
      taskId: sameDoc._id,
      onlyWithError: true,
      edit: { q: '同文确认' },
      clearPageRange: false
    });
    let detail = await repo.findById({ id: sameDoc._id });
    expect(detail?.systemPageRange).toEqual({ pageStart: 2, pageEnd: 2 });
    expect(detail?.metadata).toEqual({ pageStart: 42 });

    // 改文（clearPageRange=true）：清系统页码，用户同名 metadata 保留
    await repo.retryEditableDocumentTrainingItems({
      teamId,
      datasetId,
      collectionId,
      taskId: changedDoc._id,
      onlyWithError: true,
      edit: { q: '改过的正文' },
      clearPageRange: true
    });
    detail = await repo.findById({ id: changedDoc._id });
    expect(detail?.q).toBe('改过的正文');
    expect(detail?.systemPageRange).toBeUndefined();
    expect(detail?.metadata).toEqual({ pageStart: 42 });

    // 坏定位（pageStart=0）不连坐整行：正文可读，systemPageRange 降级为 undefined
    const badId = await seedRawDoc({
      _id: createEntityId(),
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: '坏定位正文',
      chunkIndex: 2,
      indexStatus: DatasetDataIndexStageEnum.index,
      systemPageRange: { pageStart: 0, pageEnd: 0 },
      createTime: new Date(),
      updateTime: new Date()
    });
    const bad = await repo.findById({ id: badId });
    expect(bad?.q).toBe('坏定位正文');
    expect(bad?.systemPageRange).toBeUndefined();
  });

  it('covers advanceImageParseWithEdit, retryEditableDocumentTrainingItems, markCancelledInitialTrainingError, readbacks, and tx rollback', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const t0 = new Date('2025-04-01T00:00:00.000Z');

    const [
      imgErrDoc,
      imgControlDoc,
      docTrainErr,
      docTrainActive,
      cancelTargetDoc,
      cancelNonTrainDoc,
      crossTeamDoc
    ] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'img-err-q',
          a: 'img-err-a',
          chunkIndex: 1,
          updateTime: t0,
          indexStatus: DatasetDataIndexStageEnum.imageParse,
          indexError: true,
          indexErrorMsg: 'img failed'
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'img-ctrl-q',
          a: 'img-ctrl-a',
          chunkIndex: 2,
          updateTime: t0,
          indexStatus: DatasetDataIndexStageEnum.imageParse
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'train-err-q',
          a: 'train-err-a',
          chunkIndex: 3,
          updateTime: t0,
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'index failed'
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'train-active-q',
          a: 'train-active-a',
          chunkIndex: 4,
          updateTime: t0,
          indexStatus: DatasetDataIndexStageEnum.auto
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'cancel-target-q',
          updateTime: t0,
          indexStatus: DatasetDataIndexStageEnum.auto
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'cancel-indexed-q',
          updateTime: t0,
          indexStatus: DatasetDataIndexStatusEnum.indexed
        },
        {
          teamId: otherTeamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'other-team-q',
          updateTime: t0,
          indexStatus: DatasetDataIndexStageEnum.imageParse,
          indexError: true,
          indexErrorMsg: 'other'
        }
      ]
    });

    // 读取快照与编辑/训练态校验
    expect((await repo.findEditSnapshotById({ id: docTrainErr._id }))?.updateTime?.getTime()).toBe(
      t0.getTime()
    );
    expect(
      (
        await repo.findEditableTrainingItem({
          teamId,
          datasetId,
          collectionId,
          taskId: imgErrDoc._id,
          onlyWithError: true
        })
      )?.q
    ).toBe('img-err-q');
    expect(
      await repo.findEditableTrainingItem({
        teamId,
        datasetId,
        collectionId,
        taskId: imgControlDoc._id,
        onlyWithError: true
      })
    ).toBeNull();
    expect(
      await repo.findTrainingTaskById({
        id: imgErrDoc._id,
        scope: { teamId: otherTeamId, datasetId, collectionId }
      })
    ).toBeNull();
    expect(
      await repo.existsRunnableWorkItem({
        teamId,
        datasetId,
        collectionId,
        id: imgErrDoc._id,
        synonymEnabled: false
      })
    ).toBe(false);
    expect(
      await repo.existsRunnableWorkItem({
        teamId,
        datasetId,
        collectionId,
        id: imgControlDoc._id,
        synonymEnabled: false
      })
    ).toBe(true);
    expect(
      await repo.findRunnableIndexWorkById({
        teamId,
        datasetId,
        collectionId,
        id: docTrainErr._id,
        synonymEnabled: false
      })
    ).toBeNull();

    // 事务回滚：3 个写方法全部回滚零落库
    await expect(
      runInTransaction(
        async (tx) => {
          expect(
            await repo.advanceImageParseWithEdit({
              teamId,
              datasetId,
              collectionId,
              taskId: imgErrDoc._id,
              onlyWithError: true,
              edit: { q: 'rolled-back-img' },
              nextStatus: DatasetDataIndexStageEnum.auto,
              tx
            })
          ).toBe(1);
          expect(
            await repo.retryEditableDocumentTrainingItems({
              teamId,
              datasetId,
              collectionId,
              taskId: docTrainErr._id,
              onlyWithError: true,
              edit: { q: 'rolled-back-retry' },
              tx
            })
          ).toBe(1);
          expect(
            await repo.markCancelledInitialTrainingError({
              teamId,
              datasetId,
              collectionId,
              id: cancelTargetDoc._id,
              errorMsg: 'rolled-back-cancel',
              tx
            })
          ).toBe(1);
          throw new Error('force rollback edit/retry/cancel');
        },
        { repos: [DatasetDataRepoToken] }
      )
    ).rejects.toThrow('force rollback edit/retry/cancel');

    expect((await repo.findTrainingTaskById({ id: imgErrDoc._id }))?.indexError).toBe(true);
    expect((await repo.findTrainingTaskById({ id: docTrainErr._id }))?.q).toBe('train-err-q');
    expect((await repo.findTrainingTaskById({ id: cancelTargetDoc._id }))?.indexStatus).toBe(
      DatasetDataIndexStageEnum.auto
    );

    // 1. advanceImageParseWithEdit: 作用域隔离 + onlyWithError + 编辑并推进为 auto
    expect(
      await repo.advanceImageParseWithEdit({
        teamId,
        datasetId,
        collectionId,
        taskId: imgControlDoc._id,
        onlyWithError: true,
        edit: { q: 'should-not-hit' },
        nextStatus: DatasetDataIndexStageEnum.auto
      })
    ).toBe(0);
    expect(
      await repo.advanceImageParseWithEdit({
        teamId,
        datasetId,
        collectionId,
        taskId: crossTeamDoc._id,
        onlyWithError: true,
        edit: { q: 'should-not-hit' },
        nextStatus: DatasetDataIndexStageEnum.auto
      })
    ).toBe(0);
    expect(
      await repo.advanceImageParseWithEdit({
        teamId,
        datasetId,
        collectionId,
        taskId: imgErrDoc._id,
        onlyWithError: true,
        edit: { q: 'img-fixed-q', a: 'img-fixed-a', chunkIndex: 11 },
        nextStatus: DatasetDataIndexStageEnum.auto
      })
    ).toBe(1);
    const advanced = await repo.findTrainingTaskById({
      id: imgErrDoc._id,
      scope: { teamId, datasetId, collectionId }
    });
    expect(advanced?.q).toBe('img-fixed-q');
    expect(advanced?.a).toBe('img-fixed-a');
    expect(advanced?.chunkIndex).toBe(11);
    expect(advanced?.indexStatus).toBe(DatasetDataIndexStageEnum.auto);
    expect(advanced?.indexError).toBeUndefined();
    expect(advanced?.indexErrorMsg).toBeUndefined();
    expect(
      (
        await repo.findRunnableIndexWorkById({
          teamId,
          datasetId,
          collectionId,
          id: imgErrDoc._id,
          synonymEnabled: false
        })
      )?.q
    ).toBe('img-fixed-q');
    expect(
      await repo.existsRunnableWorkItem({
        teamId,
        datasetId,
        collectionId,
        id: imgErrDoc._id,
        synonymEnabled: false
      })
    ).toBe(true);
    // 对照行未被改动
    expect((await repo.findTrainingTaskById({ id: imgControlDoc._id }))?.q).toBe('img-ctrl-q');
    expect((await repo.findTrainingTaskById({ id: crossTeamDoc._id }))?.q).toBe('other-team-q');

    // 2. retryEditableDocumentTrainingItems: onlyWithError=true 仅修失败项，忽略活跃项
    expect(
      await repo.retryEditableDocumentTrainingItems({
        teamId,
        datasetId,
        collectionId,
        onlyWithError: true,
        edit: { q: 'retried-q', a: 'retried-a', chunkIndex: 13 }
      })
    ).toBe(1);
    const retriedErr = await repo.findTrainingTaskById({ id: docTrainErr._id });
    expect(retriedErr?.q).toBe('retried-q');
    expect(retriedErr?.a).toBe('retried-a');
    expect(retriedErr?.chunkIndex).toBe(13);
    expect(retriedErr?.indexError).toBeUndefined();
    expect(retriedErr?.indexErrorMsg).toBeUndefined();
    expect(
      (
        await repo.findRunnableIndexWorkById({
          teamId,
          datasetId,
          collectionId,
          id: docTrainErr._id,
          synonymEnabled: false
        })
      )?.q
    ).toBe('retried-q');
    expect((await repo.findTrainingTaskById({ id: docTrainActive._id }))?.q).toBe('train-active-q');

    // 3. markCancelledInitialTrainingError: 非训练态/跨团队返回 0；命中项切换为 error 并写 errorMsg
    expect(
      await repo.markCancelledInitialTrainingError({
        teamId,
        datasetId,
        collectionId,
        id: cancelNonTrainDoc._id,
        errorMsg: 'nope'
      })
    ).toBe(0);
    expect(
      await repo.markCancelledInitialTrainingError({
        teamId: otherTeamId,
        datasetId,
        collectionId,
        id: cancelTargetDoc._id,
        errorMsg: 'wrong-team'
      })
    ).toBe(0);
    expect(
      await repo.markCancelledInitialTrainingError({
        teamId,
        datasetId,
        collectionId,
        id: cancelTargetDoc._id,
        errorMsg: 'cancelled by user'
      })
    ).toBe(1);
    // 取消后移出 TRAINING_TASK_STATUSES，由 findTrainingTaskById 返回 null，findById 回读错误终态。
    expect(await repo.findTrainingTaskById({ id: cancelTargetDoc._id })).toBeNull();
    const cancelled = await repo.findById({ id: cancelTargetDoc._id });
    expect(cancelled?.indexStatus).toBe(DatasetDataIndexStatusEnum.error);
    expect(cancelled?.indexError).toBeUndefined();
    expect(cancelled?.indexErrorMsg).toBe('cancelled by user');
    expect(
      await repo.existsRunnableWorkItem({
        teamId,
        datasetId,
        collectionId,
        id: cancelTargetDoc._id,
        synonymEnabled: false
      })
    ).toBe(false);
    expect((await repo.findById({ id: cancelNonTrainDoc._id }))?.indexStatus).toBe(
      DatasetDataIndexStatusEnum.indexed
    );
  });

  it('defaults history to [] on createMany while preserving undefined for legacy missing history', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    const [created] = await repo.createMany({
      items: [{ teamId, tmbId, datasetId, collectionId, q: 'default-history-check' }]
    });
    expect(created.history).toEqual([]);
    const reloaded = await repo.findById({ id: created._id });
    expect(reloaded?.history).toEqual([]);

    const legacyId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'legacy-missing-history'
    });
    const legacy = await repo.findById({ id: legacyId });
    expect(legacy?.history).toBeUndefined();
  });

  it('decodes only 0/1 for indexError and rejects corrupted values on findById while skipping them on listPage', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    const falseId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'idx-false',
      chunkIndex: 0,
      indexError: false
    });
    const trueId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'idx-true',
      chunkIndex: 1,
      indexError: true
    });
    const nullId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'idx-null',
      chunkIndex: 2,
      indexError: null
    });
    const corruptId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'idx-corrupt',
      chunkIndex: 3,
      indexError: 2
    });

    expect((await repo.findById({ id: falseId }))?.indexError).toBe(false);
    expect((await repo.findById({ id: trueId }))?.indexError).toBe(true);
    expect((await repo.findById({ id: nullId }))?.indexError).toBeUndefined();
    await expect(repo.findById({ id: corruptId })).rejects.toBeInstanceOf(DbRecordCorruptedError);

    const page = await repo.listPage({ teamId, datasetId, collectionId, offset: 0, limit: 10 });
    expect(page.total).toBe(4);
    expect(page.list.map((d) => d._id)).toEqual([falseId, trueId, nullId]);
    expect(page.list.map((d) => d.indexError)).toEqual([false, true, undefined]);
  });

  it('covers claimRebuildBatchRunning, advanceRunnableWorkItemStage, retryFailedTrainingItems, explicit stage overrides, and tx rollback', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    const [synClaimDoc, synAdvanceDoc, autoDoc, rebuildFailDoc, synRunnableDoc] =
      await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'syn-claim-disabled',
            indexStatus: DatasetDataIndexStageEnum.rebuildSynonymPending
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'syn-advance-disabled',
            indexStatus: DatasetDataIndexStageEnum.rebuildSynonymPending
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'auto-stage-item',
            indexStatus: DatasetDataIndexStageEnum.auto
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'rebuild-failed-item',
            indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed,
            indexErrorMsg: 'old rebuild error'
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: 'syn-claim-enabled',
            indexStatus: DatasetDataIndexStageEnum.rebuildSynonymPending
          }
        ]
      });

    // 显式指定 rebuildSynonymPending/Running 且 synonymEnabled=false：claim 返回 [] 但落库已推进为 running。
    const disabledClaimed = await runInTransaction(
      (tx) =>
        repo.claimRebuildBatchRunning({
          teamId,
          datasetId,
          collectionId,
          synonymEnabled: false,
          claims: [
            {
              pending: DatasetDataIndexStageEnum.rebuildSynonymPending,
              running: DatasetDataIndexStageEnum.rebuildSynonymRunning,
              ids: [synClaimDoc._id]
            }
          ],
          tx
        }),
      { repos: [DatasetDataRepoToken] }
    );
    expect(disabledClaimed).toEqual([]);
    expect((await repo.findById({ id: synClaimDoc._id }))?.indexStatus).toBe(
      DatasetDataIndexStageEnum.rebuildSynonymRunning
    );

    // synonymEnabled=true 时正常返回已领取 DTO。
    const enabledClaimed = await runInTransaction(
      (tx) =>
        repo.claimRebuildBatchRunning({
          teamId,
          datasetId,
          collectionId,
          synonymEnabled: true,
          claims: [
            {
              pending: DatasetDataIndexStageEnum.rebuildSynonymPending,
              running: DatasetDataIndexStageEnum.rebuildSynonymRunning,
              ids: [synRunnableDoc._id]
            }
          ],
          tx
        }),
      { repos: [DatasetDataRepoToken] }
    );
    expect(enabledClaimed.map((item) => item._id)).toEqual([synRunnableDoc._id]);
    expect(enabledClaimed[0]?.indexStatus).toBe(DatasetDataIndexStageEnum.rebuildSynonymRunning);

    // 显式阶段推进覆盖 synonymEnabled=false，返回 true 且状态更新。
    expect(
      await repo.advanceRunnableWorkItemStage({
        teamId,
        datasetId,
        collectionId,
        id: synAdvanceDoc._id,
        expectedStatus: DatasetDataIndexStageEnum.rebuildSynonymPending,
        nextStatus: DatasetDataIndexStageEnum.rebuildSynonymRunning,
        synonymEnabled: false
      })
    ).toBe(true);
    expect((await repo.findById({ id: synAdvanceDoc._id }))?.indexStatus).toBe(
      DatasetDataIndexStageEnum.rebuildSynonymRunning
    );

    // 常规推进 auto -> index，且旧 expectedStatus 拒绝推进。
    expect(
      await repo.advanceRunnableWorkItemStage({
        teamId,
        datasetId,
        collectionId,
        id: autoDoc._id,
        expectedStatus: DatasetDataIndexStageEnum.auto,
        nextStatus: DatasetDataIndexStageEnum.index,
        synonymEnabled: false
      })
    ).toBe(true);
    expect(
      await repo.advanceRunnableWorkItemStage({
        teamId,
        datasetId,
        collectionId,
        id: autoDoc._id,
        expectedStatus: DatasetDataIndexStageEnum.auto,
        nextStatus: DatasetDataIndexStageEnum.index,
        synonymEnabled: false
      })
    ).toBe(false);

    // 标记失败后再用 retryFailedTrainingItems 重试，校验清除 indexError/indexErrorMsg 及重建失败复位。
    expect(
      await repo.markRunnableWorkItemFailed({
        teamId,
        datasetId,
        collectionId,
        id: autoDoc._id,
        expectedStatus: DatasetDataIndexStageEnum.index,
        synonymEnabled: false,
        errorMsg: 'boom'
      })
    ).toBe(true);
    const failedAuto = await repo.findById({ id: autoDoc._id });
    expect(failedAuto?.indexError).toBe(true);
    expect(failedAuto?.indexErrorMsg).toBe('boom');

    // 事务异常回滚：回滚 claim / advance / retry。
    const [rollbackDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'rollback-check',
          indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
        }
      ]
    });
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.claimRebuildBatchRunning({
            teamId,
            datasetId,
            collectionId,
            synonymEnabled: false,
            claims: [
              {
                pending: DatasetDataIndexStageEnum.rebuildIndexPending,
                running: DatasetDataIndexStageEnum.rebuildIndexRunning,
                ids: [rollbackDoc._id]
              }
            ],
            tx
          });
          await repo.advanceRunnableWorkItemStage({
            teamId,
            datasetId,
            collectionId,
            id: rollbackDoc._id,
            expectedStatus: DatasetDataIndexStageEnum.rebuildIndexRunning,
            nextStatus: DatasetDataIndexStageEnum.index,
            synonymEnabled: false,
            tx
          });
          await repo.retryFailedTrainingItems({
            teamId,
            datasetId,
            collectionId,
            taskId: autoDoc._id,
            tx
          });
          throw new Error('rollback training state');
        },
        { repos: [DatasetDataRepoToken] }
      )
    ).rejects.toThrow('rollback training state');
    expect((await repo.findById({ id: rollbackDoc._id }))?.indexStatus).toBe(
      DatasetDataIndexStageEnum.rebuildIndexPending
    );
    expect((await repo.findById({ id: autoDoc._id }))?.indexError).toBe(true);

    // 正式重试单条失败文档任务与重建失败任务。
    expect(
      await repo.retryFailedTrainingItems({
        teamId,
        datasetId,
        collectionId,
        taskId: autoDoc._id
      })
    ).toBe(1);
    const retriedAuto = await repo.findById({ id: autoDoc._id });
    expect(retriedAuto?.indexStatus).toBe(DatasetDataIndexStageEnum.index);
    expect(retriedAuto?.indexError).toBeUndefined();
    expect(retriedAuto?.indexErrorMsg).toBeUndefined();

    expect(
      await repo.retryFailedTrainingItems({
        teamId,
        datasetId,
        collectionId,
        taskId: rebuildFailDoc._id
      })
    ).toBe(1);
    const retriedRebuild = await repo.findById({ id: rebuildFailDoc._id });
    expect(retriedRebuild?.indexStatus).toBe(DatasetDataIndexStageEnum.rebuildIndexPending);
    expect(retriedRebuild?.indexError).toBeUndefined();
    expect(retriedRebuild?.indexErrorMsg).toBeUndefined();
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

  it('rejects foreign-dialect and log-datasource transactions before early exits on both backends', async () => {
    const repoInstance = injectRepo(DatasetDataRepoToken);
    const foreignDialect = ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo';
    const foreignManaged = createManagedDbSession({
      dialect: foreignDialect,
      datasource: 'main',
      nativeTx: {}
    });
    const logManaged = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: {}
    });
    const datasetId = createEntityId();
    const teamId = createEntityId();

    try {
      for (const badTx of [foreignManaged.session, logManaged.session]) {
        await expect(
          repoInstance.listDeletionBatch({
            teamId: 'invalid',
            datasetId,
            collectionIds: 'all',
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repoInstance.deleteBatch({ teamId: 'invalid', datasetId, ids: [], tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repoInstance.findById({ id: 'invalid', tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repoInstance.countByDatasets({ scopes: [], tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repoInstance.listRebuildPage({
            teamId,
            datasetId,
            collectionIds: [],
            limit: 1,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repoInstance.createMany({ items: [], tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repoInstance.deleteByScope({ scope: { teamId: 'invalid' }, tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repoInstance.findRecallItemsByVectorIds({
            teamId: 'invalid',
            datasetIds: [],
            collectionIds: [],
            vectorIds: [],
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repoInstance.updateContentAndIndexes({
            id: 'invalid',
            q: 'q',
            a: 'a',
            indexes: [],
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repoInstance.updateSystemIndexesAndContent({
            id: 'invalid',
            q: 'q',
            a: 'a',
            replaceAllIndexes: false,
            nextIndexes: [],
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repoInstance.replaceCustomIndex({
            id: 'invalid',
            oldVectorId: 'vec-missing',
            newIndex: {
              type: DatasetDataIndexTypeEnum.custom,
              dataId: 'vec-new',
              text: 't'
            },
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        if (repoInstance.listBackupExportCursorBatch) {
          await expect(
            repoInstance.listBackupExportCursorBatch({
              teamId: 'invalid',
              datasetId: 'invalid',
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
        }
        if (repoInstance.findBackupExportRowsByIds) {
          await expect(
            repoInstance.findBackupExportRowsByIds({
              teamId: 'invalid',
              datasetId: 'invalid',
              ids: [],
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
        }
        if (repoInstance.listCollectionMediaTimeline) {
          await expect(
            repoInstance.listCollectionMediaTimeline({
              teamId: 'invalid',
              datasetId: 'invalid',
              collectionId: 'invalid',
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
        }
        await expect(async () => {
          for await (const _ of repoInstance.iterateCollectionExportRows({
            teamId: 'invalid',
            datasetId: 'invalid',
            collectionId: 'invalid',
            tx: badTx
          })) {
            // unreachable
          }
        }).rejects.toThrow(DbConfigurationError);
      }
    } finally {
      foreignManaged.dispose();
      logManaged.dispose();
    }
  });

  it('supports listUpdateTimeScopes window scan and listDeletionBatch', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const t1 = new Date('2026-07-01T01:00:00.123Z');
    const t2 = new Date('2026-07-01T02:00:00.456Z');
    const t3 = new Date('2026-07-01T03:00:00.789Z');

    const [doc1, doc2, doc3] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'scope-ref-1',
          updateTime: t1,
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 's-vec-1', text: 't1' }]
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'scope-ref-2',
          updateTime: t2,
          indexes: []
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'scope-ref-3',
          updateTime: t3,
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 's-vec-3', text: 't3' }]
        }
      ]
    });

    const scopeRefs = await repo.listUpdateTimeScopes({
      start: new Date('2026-07-01T00:00:00.000Z'),
      end: new Date('2026-07-01T04:00:00.000Z')
    });
    expect(Array.isArray(scopeRefs)).toBe(true);
    const matched = scopeRefs
      .filter((row) => row.collectionId === collectionId)
      .sort((a, b) => a._id.localeCompare(b._id));
    expect(matched).toEqual(
      [
        { _id: doc1._id, teamId, datasetId, collectionId },
        { _id: doc2._id, teamId, datasetId, collectionId },
        { _id: doc3._id, teamId, datasetId, collectionId }
      ].sort((a, b) => a._id.localeCompare(b._id))
    );
    expect(
      await repo.listUpdateTimeScopes({
        start: new Date('2026-07-01T02:00:00.456Z'),
        end: new Date('2026-07-01T01:00:00.123Z')
      })
    ).toEqual([]);

    const allRows = await repo.listDeletionBatch({
      teamId,
      datasetId,
      collectionIds: [collectionId]
    });
    expect(allRows).toHaveLength(3);
  });

  it('normalizes listDeletionBatch datasetId to lowercase across both engines', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const uppercaseDatasetId = 'ABCDEF0123456789ABCDEF01';
    const lowercaseDatasetId = uppercaseDatasetId.toLowerCase();
    const collectionId = createEntityId();
    const emptyCollectionId = createEntityId();

    await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId: lowercaseDatasetId,
          collectionId,
          q: 'upper-case-check-1',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'uc-vec-1', text: 't1' }]
        },
        {
          teamId,
          tmbId,
          datasetId: lowercaseDatasetId,
          collectionId,
          q: 'upper-case-check-2',
          indexes: []
        }
      ]
    });

    const rows = await repo.listDeletionBatch({
      teamId,
      datasetId: uppercaseDatasetId,
      collectionIds: [collectionId.toUpperCase()]
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect('invalidCollectionId' in row).toBe(false);
      if (!('invalidCollectionId' in row)) {
        expect(row.datasetId).toBe(lowercaseDatasetId);
        expect(row.collectionId).toBe(collectionId);
      }
    }

    expect(
      await repo.listDeletionBatch({
        teamId,
        datasetId: uppercaseDatasetId,
        collectionIds: [emptyCollectionId]
      })
    ).toEqual([]);

    await expectInvalidEntityIdRejected(
      () =>
        repo.listDeletionBatch({
          teamId,
          datasetId: 'invalid-dataset-id',
          collectionIds: [collectionId]
        }),
      ctx.dialect
    );
  });

  it('deletes rows and child indexes by scope and handles invalid or empty scopes', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const targetCollectionId = createEntityId();
    const otherCollectionId = createEntityId();
    const otherDatasetId = createEntityId();

    const [target] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: targetCollectionId,
          q: 'scope-target-1',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'scope-vec-1', text: 'v1' }]
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: targetCollectionId,
          q: 'scope-target-2',
          indexes: []
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: otherCollectionId,
          q: 'scope-other-col',
          indexes: []
        },
        {
          teamId,
          tmbId,
          datasetId: otherDatasetId,
          collectionId: targetCollectionId,
          q: 'scope-other-dataset',
          indexes: []
        }
      ]
    });
    expect(target).toBeDefined();

    // Invalid and empty scopes return 0 without deleting rows.
    expect(await repo.deleteByScope({ scope: { teamId: 'invalid' } })).toBe(0);
    expect(await repo.deleteByScope({ scope: { teamId, datasetId: 'invalid' } })).toBe(0);
    expect(await repo.deleteByScope({ scope: { teamId, datasetIds: [] } })).toBe(0);

    const deleted = await repo.deleteByScope({
      scope: {
        teamId,
        datasetId,
        collectionId: targetCollectionId.toUpperCase()
      }
    });
    expect(deleted).toBe(2);
    expect(
      await repo.listDeletionBatch({ teamId, datasetId, collectionIds: [targetCollectionId] })
    ).toEqual([]);
    expect(
      await repo.listDeletionBatch({ teamId, datasetId, collectionIds: [otherCollectionId] })
    ).toHaveLength(1);
    expect(
      await repo.listDeletionBatch({
        teamId,
        datasetId: otherDatasetId,
        collectionIds: [targetCollectionId]
      })
    ).toHaveLength(1);

    // Multi-collection scope deletes across collections while leaving other datasets untouched.
    const multiDeleted = await repo.deleteByScope({
      scope: {
        teamId,
        datasetId,
        collectionIds: [otherCollectionId]
      }
    });
    expect(multiDeleted).toBe(1);
    expect(
      await repo.listDeletionBatch({
        teamId,
        datasetId: otherDatasetId,
        collectionIds: [targetCollectionId]
      })
    ).toHaveLength(1);
  });

  it('stores JSON columns as native JSON and keeps backup export header/data consistent across engines', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const otherDatasetId = createEntityId();
    const metadata = { source: 'manual', nested: { a: 1 } };
    const history = [{ q: 'old-q', a: 'old-a', updateTime: new Date('2025-02-01T00:00:00.000Z') }];
    const imageDescMap = { img1: 'desc-1' };
    const draftIndexes = [{ type: DatasetDataIndexTypeEnum.custom, text: 'draft-1' }];
    const indexes = [
      { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-json-1', text: 'json-index' }
    ];

    const [doc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'json-q',
          a: 'json-a',
          metadata,
          history,
          imageDescMap,
          draftIndexes,
          indexes
        }
      ]
    });
    const [plainDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId: otherDatasetId,
          collectionId,
          q: 'plain-q',
          indexes: []
        }
      ]
    });

    if (ctx.dialect === 'oceanbase') {
      const physical = await sql<{
        metadata_type: string | null;
        history_type: string | null;
        image_desc_type: string | null;
        draft_type: string | null;
      }>`SELECT
        JSON_TYPE(metadata) AS metadata_type,
        JSON_TYPE(history) AS history_type,
        JSON_TYPE(image_desc_map) AS image_desc_type,
        JSON_TYPE(draft_indexes) AS draft_type
        FROM ${sql.table(DatasetDataTableName)}
        WHERE _id = ${doc._id}`.execute(getObDb());
      expect(physical.rows[0]).toEqual({
        metadata_type: 'OBJECT',
        history_type: 'ARRAY',
        image_desc_type: 'OBJECT',
        draft_type: 'ARRAY'
      });
      const plainPhysical = await sql<{
        metadata_type: string | null;
        history_type: string | null;
      }>`SELECT
        JSON_TYPE(metadata) AS metadata_type,
        JSON_TYPE(history) AS history_type
        FROM ${sql.table(DatasetDataTableName)}
        WHERE _id = ${plainDoc._id}`.execute(getObDb());
      expect(plainPhysical.rows[0]).toEqual({
        metadata_type: null,
        history_type: 'ARRAY'
      });
    }

    const excludedCollectionIds = Array.from({ length: 501 }, () => createEntityId());
    if (repo.getBackupExportSchema && repo.iterateBackupExportRows) {
      for (const [label, filter] of [
        ['included', { collectionIds: [collectionId] }],
        ['largeExclude', { excludedCollectionIds }]
      ] as const) {
        const schema = await repo.getBackupExportSchema({
          teamId,
          datasetId,
          ...filter
        });
        expect(schema, `${label} schema`).toEqual({ maxIndexCount: 1, hasMetadata: true });
        const rows: unknown[] = [];
        for await (const row of repo.iterateBackupExportRows({
          teamId,
          datasetId,
          ...filter
        })) {
          rows.push(row);
        }
        expect(rows, `${label} rows`).toEqual([{ q: 'json-q', a: 'json-a', metadata, indexes }]);
      }
    }

    expect(
      await repo.updateContentAndIndexes({
        id: doc._id,
        q: 'json-q2',
        a: 'json-a2',
        metadata: { source: 'updated' },
        imageDescMap: { img2: 'desc-2' },
        history: [{ q: 'new-q', a: 'new-a', updateTime: new Date('2025-02-02T00:00:00.000Z') }],
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-json-2', text: 'json-index-2' }
        ]
      })
    ).toBe(1);
    if (ctx.dialect === 'oceanbase') {
      const physicalUpdated = await sql<{
        metadata_type: string | null;
        history_type: string | null;
        image_desc_type: string | null;
      }>`SELECT
        JSON_TYPE(metadata) AS metadata_type,
        JSON_TYPE(history) AS history_type,
        JSON_TYPE(image_desc_map) AS image_desc_type
        FROM ${sql.table(DatasetDataTableName)}
        WHERE _id = ${doc._id}`.execute(getObDb());
      expect(physicalUpdated.rows[0]).toEqual({
        metadata_type: 'OBJECT',
        history_type: 'ARRAY',
        image_desc_type: 'OBJECT'
      });
    }
    if (repo.getBackupExportSchema) {
      const updatedSchema = await repo.getBackupExportSchema({
        teamId,
        datasetId,
        collectionIds: [collectionId]
      });
      expect(updatedSchema.hasMetadata).toBe(true);
    }
  });

  it('minimizes empty createMany objects like Mongoose while preserving explicit empty objects on updates', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();

    const readRawRecord = async (id: string) => {
      if (ctx.dialect === 'mongo') {
        const raw = await getDbRuntime('mongo')
          .bindMongoModel<DatasetDataMongoDoc, Model<DatasetDataMongoDoc>>(
            datasetDataMongoCollection
          )
          .collection.findOne({ _id: new Types.ObjectId(id) });
        if (!raw) throw new Error('Expected raw Mongo row');
        return {
          metadata: raw.metadata,
          hasMetadataKey: Object.hasOwn(raw, 'metadata'),
          imageDescMap: raw.imageDescMap,
          hasImageDescMapKey: Object.hasOwn(raw, 'imageDescMap')
        };
      }
      const res = await sql<{
        metadata: unknown;
        metadata_type: string | null;
        image_desc_map: unknown;
        image_desc_type: string | null;
      }>`SELECT
        metadata,
        JSON_TYPE(metadata) AS metadata_type,
        image_desc_map,
        JSON_TYPE(image_desc_map) AS image_desc_type
        FROM ${sql.table(DatasetDataTableName)}
        WHERE _id = ${id}`.execute(getObDb());
      const row = res.rows[0];
      if (!row) throw new Error('Expected raw OceanBase row');
      const decode = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);
      return {
        metadata: row.metadata_type === null ? undefined : decode(row.metadata),
        hasMetadataKey: row.metadata_type !== null,
        imageDescMap: row.image_desc_type === null ? undefined : decode(row.image_desc_map),
        hasImageDescMapKey: row.image_desc_type !== null
      };
    };

    const sparseHoleArray: unknown[] = [];
    sparseHoleArray[1] = null;

    const cases: Array<{
      label: string;
      input: { metadata?: Record<string, unknown>; imageDescMap?: Record<string, string> };
      expectCreateMetadata?: Record<string, unknown> | undefined;
      expectMetadata: Record<string, unknown> | undefined;
      expectImageDescMap: Record<string, string> | undefined;
      expectHasMetadata: boolean;
    }> = [
      {
        label: 'empty-object-metadata',
        input: { metadata: {} },
        expectMetadata: undefined,
        expectImageDescMap: undefined,
        expectHasMetadata: false
      },
      {
        label: 'nested-empty-metadata',
        input: { metadata: { nested: {} } },
        expectMetadata: undefined,
        expectImageDescMap: undefined,
        expectHasMetadata: false
      },
      {
        label: 'pruned-nested-metadata',
        input: { metadata: { keep: 'v', nested: {} } },
        expectMetadata: { keep: 'v' },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'empty-image-desc-map',
        input: { imageDescMap: {} },
        expectMetadata: undefined,
        expectImageDescMap: undefined,
        expectHasMetadata: false
      },
      {
        label: 'array-empty-nested-metadata',
        input: { metadata: { arr: [{ nested: {} }] } },
        expectMetadata: { arr: [{}] },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'array-pruned-nested-metadata',
        input: { metadata: { arr: [{ a: 1, empty: {} }] } },
        expectMetadata: { arr: [{ a: 1 }] },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'array-preserve-empty-array-and-null-metadata',
        input: {
          metadata: {
            arr: [],
            empty: [],
            nil: null,
            nested: [{ empty: {}, list: [], keep: 'v', nil: null, deep: [[{ inner: {} }]] }]
          }
        },
        expectMetadata: {
          arr: [],
          empty: [],
          nil: null,
          nested: [{ list: [], keep: 'v', nil: null, deep: [[{}]] }]
        },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'array-undefined-to-null-metadata',
        input: { metadata: { arr: [undefined, null, 'v'] } },
        expectCreateMetadata: { arr: [undefined, null, 'v'] },
        expectMetadata: { arr: [null, null, 'v'] },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'nested-array-undefined-to-null-metadata',
        input: {
          metadata: { arr: [[undefined, null], [{}], [{ keep: 'v', empty: {} }], []] }
        },
        expectCreateMetadata: { arr: [[undefined, null], [{}], [{ keep: 'v' }], []] },
        expectMetadata: { arr: [[null, null], [{}], [{ keep: 'v' }], []] },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'empty-objects-in-array-metadata',
        input: {
          metadata: {
            empty: {},
            obj: { nested: {} },
            arr: [{}, { nested: {} }, { keep: 'v', empty: {} }]
          }
        },
        expectMetadata: { arr: [{}, {}, { keep: 'v' }] },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'null-only-array-metadata',
        input: { metadata: { arr: [null, null] } },
        expectMetadata: { arr: [null, null] },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      },
      {
        label: 'sparse-hole-array-metadata',
        input: { metadata: { arr: sparseHoleArray } },
        expectCreateMetadata: { arr: [undefined, null] },
        expectMetadata: { arr: [null, null] },
        expectImageDescMap: undefined,
        expectHasMetadata: true
      }
    ];

    for (const testCase of cases) {
      const datasetId = createEntityId();
      const collectionId = createEntityId();
      const [created] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            q: testCase.label,
            ...testCase.input,
            indexes: []
          }
        ]
      });
      const expectCreateMetadata = Object.hasOwn(testCase, 'expectCreateMetadata')
        ? testCase.expectCreateMetadata
        : testCase.expectMetadata;

      expect(Object.hasOwn(created!, 'metadata'), `${testCase.label} create metadata own`).toBe(
        testCase.expectHasMetadata
      );
      expect(created!.metadata, `${testCase.label} create metadata`).toStrictEqual(
        expectCreateMetadata
      );
      expect(
        Object.hasOwn(created!, 'imageDescMap'),
        `${testCase.label} create imageDescMap own`
      ).toBe(testCase.expectImageDescMap !== undefined);
      expect(created!.imageDescMap, `${testCase.label} create imageDescMap`).toEqual(
        testCase.expectImageDescMap
      );

      const detail = await repo.findById({ id: created!._id });
      expect(detail, `${testCase.label} detail`).not.toBeNull();
      expect(Object.hasOwn(detail!, 'metadata'), `${testCase.label} detail metadata own`).toBe(
        testCase.expectHasMetadata
      );
      expect(detail!.metadata, `${testCase.label} detail metadata`).toStrictEqual(
        testCase.expectMetadata
      );
      expect(
        Object.hasOwn(detail!, 'imageDescMap'),
        `${testCase.label} detail imageDescMap own`
      ).toBe(testCase.expectImageDescMap !== undefined);

      const raw = await readRawRecord(created!._id);
      expect(raw.hasMetadataKey, `${testCase.label} raw metadata key`).toBe(
        testCase.expectHasMetadata
      );
      expect(raw.metadata, `${testCase.label} raw metadata`).toEqual(testCase.expectMetadata);
      expect(raw.hasImageDescMapKey, `${testCase.label} raw imageDescMap key`).toBe(
        testCase.expectImageDescMap !== undefined
      );

      if (repo.getBackupExportSchema && repo.iterateBackupExportRows) {
        const exportSchema = await repo.getBackupExportSchema({
          teamId,
          datasetId,
          collectionIds: [collectionId]
        });
        expect(exportSchema, `${testCase.label} export schema`).toEqual({
          maxIndexCount: 0,
          hasMetadata: testCase.expectHasMetadata
        });
        const exportRows: unknown[] = [];
        for await (const row of repo.iterateBackupExportRows({
          teamId,
          datasetId,
          collectionIds: [collectionId]
        })) {
          exportRows.push(row);
        }
        expect(exportRows, `${testCase.label} export rows`).toEqual([
          {
            q: testCase.label,
            indexes: [],
            ...(testCase.expectMetadata !== undefined ? { metadata: testCase.expectMetadata } : {})
          }
        ]);
      }
    }

    // updateContentAndIndexes 把非空对象改为空对象时两库均保留原值，不做 createMany 裁剪
    const updateDatasetId = createEntityId();
    const updateCollectionId = createEntityId();
    const [target] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId: updateDatasetId,
          collectionId: updateCollectionId,
          q: 'update-target',
          metadata: { init: true },
          imageDescMap: { img: 'init' },
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-u1', text: 'u1' }]
        }
      ]
    });
    for (const [label, metadata, imageDescMap] of [
      ['empty', {}, {}],
      ['nested-empty', { nested: {} }, {}],
      ['keep-and-nested-empty', { keep: 'v', nested: {} }, {}],
      ['array-nested-empty', { arr: [{ nested: {} }] }, {}],
      ['empty-array-and-null', { arr: [], nil: null }, {}]
    ] as const) {
      expect(
        await repo.updateContentAndIndexes({
          id: target!._id,
          q: `update-${label}`,
          a: '',
          metadata: { ...metadata },
          imageDescMap: { ...imageDescMap },
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-u1', text: 'u1' }]
        }),
        `${label} update result`
      ).toBe(1);
      const updated = await repo.findById({ id: target!._id });
      expect(Object.hasOwn(updated!, 'metadata'), `${label} updated metadata own`).toBe(true);
      expect(updated!.metadata, `${label} updated metadata`).toEqual(metadata);
      expect(Object.hasOwn(updated!, 'imageDescMap'), `${label} updated imageDescMap own`).toBe(
        true
      );
      expect(updated!.imageDescMap, `${label} updated imageDescMap`).toEqual(imageDescMap);
      const rawUpdated = await readRawRecord(target!._id);
      expect(rawUpdated.metadata, `${label} raw updated metadata`).toEqual(metadata);
    }
  });

  it('对齐更新路径嵌套 undefined 元数据为 Mongo null 且保留空对象', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const [created] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'metadata-nested-undefined',
          metadata: { nested: { a: 1, b: 2 }, emptyKeep: { keep: 'v', drop: {} } },
          indexes: []
        }
      ]
    });
    // 创建路径仍对齐 Mongoose minimize：裁掉空对象与 undefined 键。
    expect(created!.metadata).toEqual({ nested: { a: 1, b: 2 }, emptyKeep: { keep: 'v' } });

    const readMetadata = async () => {
      const detail = await repo.findById({ id: created!._id });
      expect(detail).not.toBeNull();
      return detail!.metadata as Record<string, unknown>;
    };

    // 省略键：读回不含 d。
    expect(
      await repo.updateContentAndIndexes({
        id: created!._id,
        q: 'metadata-omitted',
        a: '',
        metadata: { nested: { a: 1, b: 2 } },
        indexes: []
      })
    ).toBe(1);
    const omitted = await readMetadata();
    expect(omitted).toEqual({ nested: { a: 1, b: 2 } });
    expect(Object.hasOwn(omitted.nested as Record<string, unknown>, 'd')).toBe(false);

    // 显式 null：原样保留 null。
    expect(
      await repo.updateContentAndIndexes({
        id: created!._id,
        q: 'metadata-null',
        a: '',
        metadata: { nested: { a: 1, b: 2, d: null } },
        indexes: []
      })
    ).toBe(1);
    expect(await readMetadata()).toEqual({ nested: { a: 1, b: 2, d: null } });

    // 显式 undefined：与 Mongo/BSON 一致落为 null；嵌套数组对象同规则，更新保留显式空对象。
    expect(
      await repo.updateContentAndIndexes({
        id: created!._id,
        q: 'metadata-undefined',
        a: '',
        metadata: {
          nested: { a: 1, b: 2, d: undefined },
          list: [{ x: undefined, y: null }],
          empty: {},
          nil: null
        },
        indexes: []
      })
    ).toBe(1);
    const updated = await readMetadata();
    expect(updated).toEqual({
      nested: { a: 1, b: 2, d: null },
      list: [{ x: null, y: null }],
      empty: {},
      nil: null
    });
    expect(Object.hasOwn(updated.nested as Record<string, unknown>, 'd')).toBe(true);
  });

  it('rejects empty required index fields on createMany without partial writes while updates still accept empty strings', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const base = { teamId, tmbId, datasetId, collectionId, q: 'index-validation' };

    const invalidCreateItems: Array<{
      items: Parameters<DatasetDataRepository['createMany']>[0]['items'];
      expectedPath: string;
    }> = [
      {
        items: [{ ...base, indexes: [{ dataId: 'v', text: '' }] }],
        expectedPath: 'indexes.0.text'
      },
      {
        items: [{ ...base, indexes: [{ dataId: '', text: 'ok' }] }],
        expectedPath: 'indexes.0.dataId'
      },
      {
        items: [{ ...base, draftIndexes: [{ text: '' }] }],
        expectedPath: 'draftIndexes.0.text'
      },
      {
        items: [
          { ...base, indexes: [{ dataId: 'v-ok', text: 'ok' }] },
          { ...base, indexes: [{ dataId: 'v2', text: '' }] }
        ],
        expectedPath: 'indexes.0.text'
      }
    ];
    for (const { items, expectedPath } of invalidCreateItems) {
      let caught: unknown;
      try {
        await repo.createMany({ items });
      } catch (error) {
        caught = error;
      }
      expect(caught, `${expectedPath} must throw ZodError`).toBeInstanceOf(ZodError);
      const issues = (caught as ZodError).issues;
      expect(
        issues.some((issue) => issue.code === 'too_small' && issue.path.join('.') === expectedPath),
        `${expectedPath} must report too_small, got ${JSON.stringify(issues)}`
      ).toBe(true);
    }

    const emptyPage = await repo.listPage({ teamId, datasetId, collectionId });
    expect(emptyPage.total).toBe(0);
    expect(emptyPage.list).toEqual([]);
    if (ctx.dialect === 'oceanbase') {
      const childCount = await getObDb()
        .selectFrom(DatasetDataIndexTableName)
        .select((eb) => eb.fn.countAll<string>().as('total'))
        .where('team_id', '=', teamId)
        .where('dataset_id', '=', datasetId)
        .where('collection_id', '=', collectionId)
        .executeTakeFirstOrThrow();
      expect(Number(childCount.total)).toBe(0);
    }

    const [created] = await repo.createMany({
      items: [
        {
          ...base,
          q: 'valid-default-type',
          indexes: [{ dataId: 'v-valid', text: 'valid-text' }],
          draftIndexes: [{ text: 'valid-draft' }]
        }
      ]
    });
    expect(created!.indexes).toEqual([
      { type: DatasetDataIndexTypeEnum.custom, dataId: 'v-valid', text: 'valid-text' }
    ]);
    expect(created!.draftIndexes).toEqual([
      { type: DatasetDataIndexTypeEnum.custom, text: 'valid-draft' }
    ]);

    // 更新路径保留既有语义：两库均接受正式索引空串
    expect(
      await repo.updateContentAndIndexes({
        id: created!._id,
        q: created!.q,
        a: '',
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, dataId: 'v', text: '' },
          { type: DatasetDataIndexTypeEnum.custom, dataId: '', text: 'ok' }
        ]
      })
    ).toBe(1);
    const updated = await repo.findById({ id: created!._id });
    expect(updated!.indexes).toEqual([
      { type: DatasetDataIndexTypeEnum.custom, dataId: 'v', text: '' },
      { type: DatasetDataIndexTypeEnum.custom, dataId: '', text: 'ok' }
    ]);
  });

  it('lists lightweight media timeline projections with ordering, truncation, and beforeChatTime filtering', async () => {
    if (!repo.listCollectionMediaTimeline) {
      return;
    }
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const otherCollectionId = createEntityId();
    const t1 = new Date('2026-01-01T00:00:00.000Z');
    const t2 = new Date('2026-01-02T00:00:00.000Z');
    const t3 = new Date('2026-01-03T00:00:00.000Z');

    const created = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'very long transcript body 2 '.repeat(50),
          a: 'answer 2',
          chunkIndex: 2,
          updateTime: t2,
          metadata: { startSeconds: 60, endSeconds: 120, title: '第二段' },
          indexes: [
            {
              type: DatasetDataIndexTypeEnum.default,
              dataId: 'vec-tl-2',
              text: '[01:00 - 02:00] 第二段'
            }
          ]
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'very long transcript body 0 '.repeat(50),
          chunkIndex: 0,
          updateTime: t1,
          metadata: { startSeconds: 0, endSeconds: 30, title: '开场' }
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'very long transcript body 1 '.repeat(50),
          chunkIndex: 1,
          updateTime: t1,
          metadata: { startSeconds: 30, endSeconds: 60, title: '第一段' }
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'newer chunk after chatTime',
          chunkIndex: 3,
          updateTime: t3,
          metadata: { startSeconds: 120, endSeconds: 180, title: '新增段落' }
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: otherCollectionId,
          q: 'other collection chunk',
          chunkIndex: 0,
          updateTime: t1,
          metadata: { startSeconds: 0, endSeconds: 10, title: '其他集合' }
        }
      ]
    });

    // Full non-truncated timeline ordered by chunkIndex ASC, omitting heavy q/a/indexes fields
    const fullResult = await repo.listCollectionMediaTimeline({
      teamId,
      datasetId,
      collectionId,
      limit: 10
    });
    expect(fullResult.truncated).toBe(false);
    expect(fullResult.total).toBe(4);
    expect(fullResult.list.map((item) => item.chunkIndex)).toEqual([0, 1, 2, 3]);
    expect(fullResult.list.map((item) => item._id)).toEqual([
      created[1]._id,
      created[2]._id,
      created[0]._id,
      created[3]._id
    ]);
    expect(fullResult.list[0]).toEqual({
      _id: created[1]._id,
      chunkIndex: 0,
      metadata: { startSeconds: 0, endSeconds: 30, title: '开场' }
    });
    expect(fullResult.list[2]).not.toHaveProperty('q');
    expect(fullResult.list[2]).not.toHaveProperty('a');
    expect(fullResult.list[2]).not.toHaveProperty('indexes');

    // Truncated timeline returns exact limit items, truncated=true, and exact total count
    const truncatedResult = await repo.listCollectionMediaTimeline({
      teamId,
      datasetId,
      collectionId,
      limit: 2
    });
    expect(truncatedResult.truncated).toBe(true);
    expect(truncatedResult.total).toBe(4);
    expect(truncatedResult.list).toHaveLength(2);
    expect(truncatedResult.list.map((item) => item.chunkIndex)).toEqual([0, 1]);

    // beforeChatTime follows buildChatTimeWindowFilter ($lt beforeChatTime)
    const chatSnapshotAtT2 = await repo.listCollectionMediaTimeline({
      teamId,
      datasetId,
      collectionId,
      beforeChatTime: t2,
      limit: 10
    });
    expect(chatSnapshotAtT2.truncated).toBe(false);
    expect(chatSnapshotAtT2.total).toBe(2);
    expect(chatSnapshotAtT2.list.map((item) => item.chunkIndex)).toEqual([0, 1]);

    const chatSnapshotAtT3 = await repo.listCollectionMediaTimeline({
      teamId,
      datasetId,
      collectionId,
      beforeChatTime: t3,
      limit: 10
    });
    expect(chatSnapshotAtT3.truncated).toBe(false);
    expect(chatSnapshotAtT3.total).toBe(3);
    expect(chatSnapshotAtT3.list.map((item) => item.chunkIndex)).toEqual([0, 1, 2]);

    // Invalid IDs fail closed
    expect(
      await repo.listCollectionMediaTimeline({
        teamId: 'invalid',
        datasetId,
        collectionId
      })
    ).toEqual({ list: [], total: 0, truncated: false });
  });

  it('verifies hot query indexes, readPreference/readConcern, and legacy in-place index upgrades', async () => {
    if (ctx.dialect !== 'mongo') {
      return;
    }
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

      // 逆序写入 650 段长文件 + 跨集合/跨团队干扰记录，验证知识库详情与对话时间窗口两种时间轴查询均命中排序索引、无 COLLSCAN、无阻塞 SORT
      const timelineTeamId = createEntityId();
      const timelineDatasetId = createEntityId();
      const timelineColId = createEntityId();
      const timelineNoiseColId = createEntityId();
      const timelineNoiseTeamId = createEntityId();
      const timelineNoiseDatasetId = createEntityId();
      const timelineBaseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
      const timelineRows = [
        ...Array.from({ length: 650 }, (_, idx) => {
          const chunkIndex = 649 - idx;
          return {
            teamId: timelineTeamId,
            tmbId,
            datasetId: timelineDatasetId,
            collectionId: timelineColId,
            q: `timeline-chunk-${chunkIndex}`,
            chunkIndex,
            updateTime: new Date(timelineBaseMs + chunkIndex * 1000),
            metadata: {
              startSeconds: chunkIndex * 5,
              endSeconds: (chunkIndex + 1) * 5,
              title: `段落 ${chunkIndex}`
            }
          };
        }),
        ...Array.from({ length: 25 }, (_, idx) => ({
          teamId: timelineTeamId,
          tmbId,
          datasetId: timelineDatasetId,
          collectionId: timelineNoiseColId,
          q: `noise-col-${idx}`,
          chunkIndex: idx,
          updateTime: new Date(timelineBaseMs + idx * 1000)
        })),
        ...Array.from({ length: 25 }, (_, idx) => ({
          teamId: timelineNoiseTeamId,
          tmbId,
          datasetId: timelineNoiseDatasetId,
          collectionId: timelineNoiseColId,
          q: `noise-team-${idx}`,
          chunkIndex: idx,
          updateTime: new Date(timelineBaseMs + idx * 1000)
        }))
      ];
      await repoInstance.createMany({ items: timelineRows });

      const explainMongooseFindWithLimit = async <T>(run: () => Promise<T>) => {
        const findSpy = vi.spyOn(model, 'find');
        let result: T;
        let capturedArgs: readonly unknown[] | undefined;
        try {
          result = await run();
          capturedArgs = findSpy.mock.calls[0];
        } finally {
          findSpy.mockRestore();
        }
        if (capturedArgs === undefined) {
          throw new Error('Expected model.find to be invoked');
        }
        const [rawFilter, rawProjection, rawOptions] = capturedArgs;
        const filter =
          rawFilter && typeof rawFilter === 'object' ? (rawFilter as Record<string, unknown>) : {};
        const projection =
          rawProjection && typeof rawProjection === 'object'
            ? (rawProjection as Record<string, 0 | 1>)
            : undefined;
        const optRecord =
          rawOptions && typeof rawOptions === 'object'
            ? (rawOptions as { sort?: Record<string, 1 | -1>; limit?: number })
            : undefined;
        const rawExplain = await model.collection
          .find(filter, {
            ...(projection ? { projection } : {}),
            ...(optRecord?.sort ? { sort: optRecord.sort } : {}),
            ...(typeof optRecord?.limit === 'number' ? { limit: optRecord.limit } : {})
          })
          .explain('executionStats');
        return { result, explain: inspectMongoExplainResult(rawExplain) };
      };

      const listCollectionMediaTimeline =
        repoInstance.listCollectionMediaTimeline?.bind(repoInstance);
      const listBackupExportCursorBatch =
        repoInstance.listBackupExportCursorBatch?.bind(repoInstance);
      const findBackupExportRowsByIds = repoInstance.findBackupExportRowsByIds?.bind(repoInstance);
      if (
        !listCollectionMediaTimeline ||
        !listBackupExportCursorBatch ||
        !findBackupExportRowsByIds
      ) {
        throw new Error('Expected Mongo backup export and media timeline methods to be defined');
      }

      const explainDatasetMediaTimeline = await explainMongooseFindWithLimit(() =>
        listCollectionMediaTimeline({
          teamId: timelineTeamId,
          datasetId: timelineDatasetId,
          collectionId: timelineColId,
          limit: 600
        })
      );
      expect(explainDatasetMediaTimeline.result.truncated).toBe(true);
      expect(explainDatasetMediaTimeline.result.total).toBe(650);
      expect(explainDatasetMediaTimeline.result.list).toHaveLength(600);
      expect(explainDatasetMediaTimeline.result.list[0]?.chunkIndex).toBe(0);
      expect(explainDatasetMediaTimeline.result.list[599]?.chunkIndex).toBe(599);
      expect(explainDatasetMediaTimeline.explain.hasCollscan).toBe(false);
      expect(explainDatasetMediaTimeline.explain.hasSort).toBe(false);
      expect(explainDatasetMediaTimeline.explain.hasStage('SORT')).toBe(false);
      expect(explainDatasetMediaTimeline.explain.usesIndex('fg_dataset_data_media_timeline')).toBe(
        true
      );
      expect(
        explainDatasetMediaTimeline.explain.explain.executionStats?.totalDocsExamined
      ).toBeLessThanOrEqual(601);

      const explainChatMediaTimeline = await explainMongooseFindWithLimit(() =>
        listCollectionMediaTimeline({
          teamId: timelineTeamId,
          datasetId: timelineDatasetId,
          collectionId: timelineColId,
          beforeChatTime: new Date(timelineBaseMs + 500 * 1000),
          limit: 600
        })
      );
      expect(explainChatMediaTimeline.result.truncated).toBe(false);
      expect(explainChatMediaTimeline.result.total).toBe(500);
      expect(explainChatMediaTimeline.result.list).toHaveLength(500);
      expect(explainChatMediaTimeline.result.list[0]?.chunkIndex).toBe(0);
      expect(explainChatMediaTimeline.result.list[499]?.chunkIndex).toBe(499);
      expect(explainChatMediaTimeline.explain.hasCollscan).toBe(false);
      expect(explainChatMediaTimeline.explain.hasSort).toBe(false);
      expect(explainChatMediaTimeline.explain.hasStage('SORT')).toBe(false);
      expect(explainChatMediaTimeline.explain.usesIndex('fg_dataset_data_media_timeline')).toBe(
        true
      );

      for (const beforeUpdateTime of [undefined, new Date(timelineBaseMs + 500 * 1000)]) {
        const { result, explain } = await explainMongooseFindWithLimit(async () => {
          let total = 0;
          for await (const _ of repoInstance.iterateCollectionExportRows({
            teamId: timelineTeamId,
            datasetId: timelineDatasetId,
            collectionId: timelineColId,
            beforeUpdateTime
          }))
            total++;
          return total;
        });
        expect(result).toBe(beforeUpdateTime ? 500 : 650);
        expect(explain.usesIndex('fg_dataset_data_media_timeline')).toBe(true);
        expect(explain.hasSort).toBe(false);
      }

      // 多团队交错数据 + 尾部数据场景下验证全库备份游标索引首页与续页：无 COLLSCAN、无阻塞 SORT、零回表且只扫单批索引键
      const multiTeamTargetId = createEntityId();
      const multiDatasetTargetId = createEntityId();
      const multiColTargetId = createEntityId();
      const noiseTeams = Array.from({ length: 3 }, () => ({
        teamId: createEntityId(),
        datasetId: createEntityId(),
        collectionId: createEntityId()
      }));
      const interleavedRows = [];
      for (let round = 0; round < 30; round++) {
        for (const noise of noiseTeams) {
          interleavedRows.push({
            teamId: noise.teamId,
            tmbId,
            datasetId: noise.datasetId,
            collectionId: noise.collectionId,
            q: `noise-${round}`
          });
        }
        interleavedRows.push({
          teamId: multiTeamTargetId,
          tmbId,
          datasetId: multiDatasetTargetId,
          collectionId: multiColTargetId,
          q: `target-${round}`
        });
      }
      await repoInstance.createMany({ items: interleavedRows });
      // 在交错目标数据集头部额外插入 1 条字符串主键，验证 string -> ObjectId 跨类型边界续页同样全走覆盖索引。
      const mixedStringHeadId = '660000000000000000000099';
      await model.db
        .collection<
          { _id: Types.ObjectId | string } & Record<string, unknown>
        >(datasetDataMongoCollection.name)
        .insertOne({
          _id: mixedStringHeadId,
          teamId: new Types.ObjectId(multiTeamTargetId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(multiDatasetTargetId),
          collectionId: new Types.ObjectId(multiColTargetId),
          q: 'target-string-head'
        });

      const explainBackupNativeFinds = async <T>(run: () => Promise<T>) => {
        const findSpy = vi.spyOn(model.collection, 'find');
        let result: T;
        let capturedCalls: Array<Parameters<typeof model.collection.find>> = [];
        try {
          result = await run();
          capturedCalls = [...findSpy.mock.calls];
        } finally {
          findSpy.mockRestore();
        }
        if (capturedCalls.length === 0) {
          throw new Error('Expected model.collection.find to be invoked');
        }
        const explains = [];
        for (const args of capturedCalls) {
          const rawExplain = await model.collection.find(...args).explain('executionStats');
          explains.push(inspectMongoExplainResult(rawExplain));
        }
        return { result, explains };
      };

      // 1) batchSize=1 命中首位字符串主键，续页跨越 string -> ObjectId 边界，每次查询均走覆盖索引且零回表
      const explainStringHeadPage = await explainBackupNativeFinds(() =>
        listBackupExportCursorBatch({
          teamId: multiTeamTargetId,
          datasetId: multiDatasetTargetId,
          batchSize: 1
        })
      );
      expect(explainStringHeadPage.result.items.map((item) => item._id)).toEqual([
        mixedStringHeadId
      ]);
      expect(explainStringHeadPage.result.nextCursor).toBeDefined();
      for (const exp of explainStringHeadPage.explains) {
        expect(exp.hasCollscan).toBe(false);
        expect(exp.hasSort).toBe(false);
        expect(exp.usesIndex('fg_dataset_data_backup_cursor')).toBe(true);
        expect(exp.explain.executionStats?.totalDocsExamined).toBe(0);
        expect(exp.explain.executionStats?.totalKeysExamined).toBeLessThanOrEqual(2);
      }

      const explainBoundaryPage = await explainBackupNativeFinds(() =>
        listBackupExportCursorBatch({
          teamId: multiTeamTargetId,
          datasetId: multiDatasetTargetId,
          afterId: explainStringHeadPage.result.nextCursor,
          batchSize: 10
        })
      );
      expect(explainBoundaryPage.result.items).toHaveLength(10);
      expect(explainBoundaryPage.result.nextCursor).toBeDefined();
      for (const exp of explainBoundaryPage.explains) {
        expect(exp.hasCollscan).toBe(false);
        expect(exp.hasSort).toBe(false);
        expect(exp.usesIndex('fg_dataset_data_backup_cursor')).toBe(true);
        expect(exp.explain.executionStats?.totalDocsExamined).toBe(0);
        expect(exp.explain.executionStats?.totalKeysExamined).toBeLessThanOrEqual(11);
      }

      // 2) 标准 ObjectId 续页同样单次命中覆盖索引且零回表
      const explainNextBackupPage = await explainBackupNativeFinds(() =>
        listBackupExportCursorBatch({
          teamId: multiTeamTargetId,
          datasetId: multiDatasetTargetId,
          afterId: explainBoundaryPage.result.nextCursor,
          batchSize: 10
        })
      );
      expect(explainNextBackupPage.explains).toHaveLength(1);
      expect(explainNextBackupPage.explains[0]?.hasCollscan).toBe(false);
      expect(explainNextBackupPage.explains[0]?.hasSort).toBe(false);
      expect(explainNextBackupPage.explains[0]?.usesIndex('fg_dataset_data_backup_cursor')).toBe(
        true
      );
      expect(
        explainNextBackupPage.explains[0]?.explain.executionStats?.totalKeysExamined
      ).toBeLessThanOrEqual(11);
      expect(explainNextBackupPage.explains[0]?.explain.executionStats?.totalDocsExamined).toBe(0);

      // 3) 混合 rowKey（string + ObjectId）回查正文走索引且只回表当前批次文档
      const mixedLookupKeys = [
        explainStringHeadPage.result.items[0]!.rowKey,
        ...explainBoundaryPage.result.items.slice(0, 9).map((item) => item.rowKey)
      ];
      const explainBackupRowsByIds = await explainBackupNativeFinds(() =>
        findBackupExportRowsByIds({
          teamId: multiTeamTargetId,
          datasetId: multiDatasetTargetId,
          ids: mixedLookupKeys
        })
      );
      expect(explainBackupRowsByIds.result).toHaveLength(10);
      expect(explainBackupRowsByIds.explains[0]?.hasCollscan).toBe(false);
      expect(explainBackupRowsByIds.explains[0]?.hasSort).toBe(false);
      expect(
        explainBackupRowsByIds.explains[0]?.explain.executionStats?.totalDocsExamined
      ).toBeLessThanOrEqual(10);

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
          ],
          expectedCreatedIndexNames: [
            'fg_dataset_data_backup_cursor',
            'fg_dataset_data_media_timeline'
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
            'fg_dataset_data_backup_cursor',
            'fg_dataset_data_media_timeline',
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

  it('handles SeekDB-specific edge cases: NO_BACKSLASH_ESCAPES, param budgets, 80KB UTF-8, PAD SPACE, unique conflicts, and EXPLAIN plans', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const obDb = getObDb();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colA = createEntityId();
    const colB = createEntityId();

    // Case A1: NO_BACKSLASH_ESCAPES under listPage searchText
    await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'pct 100% match',
          a: 'a1',
          chunkIndex: 0
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'pct 1000 match',
          a: 'a2',
          chunkIndex: 1
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'under_score key',
          a: 'a3',
          chunkIndex: 2
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'bang!mark value',
          a: 'a4',
          chunkIndex: 3
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'path\\dir\\file',
          a: 'a5',
          chunkIndex: 4
        }
      ]
    });
    await obDb.transaction().execute(async (trx) => {
      const managed = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: trx
      });
      try {
        await withOceanBaseNoBackslashEscapesInTx({
          tx: managed.session,
          run: async () => {
            for (const [needle, expectedQ] of [
              ['100%', 'pct 100% match'],
              ['UNDER_SCORE', 'under_score key'],
              ['bang!mark', 'bang!mark value'],
              ['path\\dir', 'path\\dir\\file']
            ] as const) {
              const page = await repo.listPage({
                teamId,
                datasetId,
                collectionId: colA,
                searchText: needle,
                offset: 0,
                limit: 10,
                tx: managed.session
              });
              expect(page.total).toBe(1);
              expect(page.list[0]?.q).toBe(expectedQ);
            }

            // 同 NO_BACKSLASH_ESCAPES 会话内完整写入 JSON + 含反斜杠字符串 → 回读 → existsByText → 更新 → 删除闭环。
            const bsQ = 'write\\dir\\quote"q';
            const bsA = 'write\\ans"a';
            const bsMeta = { key: 'val\\with"quote' };
            const bsImageDesc = { img1: 'desc\\with"quote' };
            const bsHistory = [
              { q: 'old\\q"1', a: 'old\\a', updateTime: new Date('2025-01-01T00:00:00.000Z') }
            ];
            const bsDraft = [{ type: DatasetDataIndexTypeEnum.custom, text: 'draft\\idx"1' }];
            const bsVecId = 'vec\\bs"1';
            const [bsCreated] = await repo.createMany({
              items: [
                {
                  teamId,
                  tmbId,
                  datasetId,
                  collectionId: colA,
                  q: bsQ,
                  a: bsA,
                  imageDescMap: bsImageDesc,
                  metadata: bsMeta,
                  history: bsHistory,
                  draftIndexes: bsDraft,
                  indexErrorMsg: 'err\\msg"1',
                  indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: bsVecId, text: bsQ }]
                }
              ],
              tx: managed.session
            });
            const bsReloaded = await repo.findById({ id: bsCreated!._id, tx: managed.session });
            expect(bsReloaded?.q).toBe(bsQ);
            expect(bsReloaded?.a).toBe(bsA);
            expect(bsReloaded?.imageDescMap).toEqual(bsImageDesc);
            expect(bsReloaded?.metadata).toEqual(bsMeta);
            expect(bsReloaded?.history).toEqual(bsHistory);
            expect(bsReloaded?.draftIndexes).toEqual(bsDraft);
            expect(bsReloaded?.indexErrorMsg).toBe('err\\msg"1');
            expect(bsReloaded?.indexes[0]?.dataId).toBe(bsVecId);
            expect(bsReloaded?.indexes[0]?.text).toBe(bsQ);
            expect(
              await repo.existsExactContent({
                teamId,
                datasetId,
                collectionId: colA,
                q: bsQ,
                a: bsA,
                tx: managed.session
              })
            ).toBe(true);
            expect(
              await repo.existsExactContent({
                teamId,
                datasetId,
                collectionId: colA,
                q: 'write\\\\dir\\quote"q',
                a: bsA,
                tx: managed.session
              })
            ).toBe(false);
            expect(
              await repo.updateContentAndIndexes({
                id: bsCreated!._id,
                q: `${bsQ}\\u`,
                a: `${bsA}\\u`,
                metadata: { updated: 'x\\y"z' },
                indexes: [
                  { type: DatasetDataIndexTypeEnum.custom, dataId: `${bsVecId}\\u`, text: 't\\u"1' }
                ],
                tx: managed.session
              })
            ).toBe(1);
            expect(await repo.deleteById({ id: bsCreated!._id, tx: managed.session })).toBe(1);
          }
        });
      } finally {
        managed.dispose();
      }
    });

    // Case C3: 80KB UTF-8 text + fractional chunkIndex
    const bigText = `汉${'a'.repeat(80_000)}`;
    const [bigCreated] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colB,
          q: bigText,
          a: bigText,
          indexErrorMsg: bigText,
          chunkIndex: 1.75,
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-big', text: bigText }]
        }
      ]
    });
    const bigLoaded = await repo.findById({ id: bigCreated._id });
    expect(bigLoaded?.q).toBe(bigText);
    expect(bigLoaded?.a).toBe(bigText);
    expect(bigLoaded?.indexErrorMsg).toBe(bigText);
    expect(bigLoaded?.chunkIndex).toBe(1.75);
    expect(bigLoaded?.indexes[0]?.text).toBe(bigText);

    // PAD SPACE trailing-space guards across exact content, vector IDs, and imageId
    const [spaceDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colB,
          q: 'exact',
          a: 'ans',
          imageId: ' ',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-space', text: 't' }]
        }
      ]
    });
    const [trailingSpaceVecDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colB,
          q: 'exact-trailing',
          a: 'ans',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-space ', text: 't' }]
        }
      ]
    });
    expect(
      await repo.existsExactContent({
        teamId,
        datasetId,
        collectionId: colB,
        q: 'exact ',
        a: 'ans'
      })
    ).toBe(false);
    expect(
      await repo.existsExactContent({
        teamId,
        datasetId,
        collectionId: colB,
        q: 'exact',
        a: 'ans '
      })
    ).toBe(false);
    expect(
      await repo.existsExactContent({ teamId, datasetId, collectionId: colB, q: 'exact', a: 'ans' })
    ).toBe(true);
    // VARBINARY(1024) 精确字节存储：'vec-space' 与 'vec-space ' 共存且互不误命中。
    expect(
      (
        await repo.findRecallItemsByVectorIds({
          teamId,
          datasetIds: [datasetId],
          collectionIds: [colB],
          vectorIds: ['vec-space']
        })
      ).map((d) => d._id)
    ).toEqual([spaceDoc._id]);
    expect(
      (
        await repo.findRecallItemsByVectorIds({
          teamId,
          datasetIds: [datasetId],
          collectionIds: [colB],
          vectorIds: ['vec-space ']
        })
      ).map((d) => d._id)
    ).toEqual([trailingSpaceVecDoc._id]);
    expect(
      await repo.listReferencedVectorIds({
        teamId,
        datasetId,
        collectionId: colB,
        vectorIds: ['vec-space']
      })
    ).toEqual(['vec-space']);
    expect(
      await repo.listReferencedVectorIds({
        teamId,
        datasetId,
        collectionId: colB,
        vectorIds: ['vec-space ']
      })
    ).toEqual([]);
    expect(
      await repo.replaceCustomIndex({
        id: spaceDoc._id,
        oldVectorId: 'vec-space ',
        newIndex: { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-new', text: 'new' }
      })
    ).toBe(0);
    expect(await repo.deleteById({ id: trailingSpaceVecDoc._id })).toBe(1);
    const spaceImages: string[] = [];
    for await (const img of repo.iterateArchiveImageFilesByCollectionIds({
      teamId,
      datasetId,
      collectionIds: [colB]
    })) {
      spaceImages.push(img.imageId);
    }
    expect(spaceImages).toContain(' ');

    // Case D2: DbUniqueConflictError mapping for parent PK and child PK
    try {
      await repo.createMany({
        items: [{ _id: spaceDoc._id, teamId, tmbId, datasetId, collectionId: colB, q: 'dup' }]
      });
      expect.unreachable('Expected DbUniqueConflictError for duplicate parent _id');
    } catch (err) {
      expect(err).toBeInstanceOf(DbUniqueConflictError);
      expect((err as DbUniqueConflictError).table).toBe(DatasetDataTableName);
    }
    // 预置父行尚不存在的孤儿索引行，经仓储 createMany 验证子表冲突归因与父行完整回滚。
    const orphanParentId = createEntityId();
    await obDb
      .insertInto(DatasetDataIndexTableName)
      .values({
        dataset_data_id: orphanParentId,
        seq: 0,
        team_id: teamId,
        dataset_id: datasetId,
        collection_id: colB,
        index_type: DatasetDataIndexTypeEnum.custom,
        vector_id: Buffer.from('dup-child-orphan', 'utf8'),
        index_text: 'dup'
      })
      .execute();
    try {
      await repo.createMany({
        items: [
          {
            _id: orphanParentId,
            teamId,
            tmbId,
            datasetId,
            collectionId: colB,
            q: 'orphan-conflict',
            indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-orphan', text: 't' }]
          }
        ]
      });
      expect.unreachable('Expected DbUniqueConflictError for child PRIMARY conflict');
    } catch (err) {
      expect(err).toBeInstanceOf(DbUniqueConflictError);
      const conflict = err as DbUniqueConflictError;
      expect(conflict.table).toBe(DatasetDataIndexTableName);
      expect(conflict.constraint).toBe('PRIMARY');
    } finally {
      expect(await repo.findById({ id: orphanParentId })).toBeNull();
      await obDb
        .deleteFrom(DatasetDataIndexTableName)
        .where('dataset_data_id', '=', orphanParentId)
        .execute();
    }

    // Case D2: concurrent single-snapshot read interleaved with updateContentAndIndexes
    const [raceDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colB,
          q: 'v1',
          a: 'a1',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-v1', text: 'v1' }]
        }
      ]
    });
    const writer = repo.updateContentAndIndexes({
      id: raceDoc._id,
      q: 'v2',
      a: 'a2',
      indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-v2', text: 'v2' }],
      updateTime: new Date('2025-05-01T00:00:00.000Z')
    });
    const reader = repo.findById({ id: raceDoc._id });
    const [, snap] = await Promise.all([writer, reader]);
    expect(snap).not.toBeNull();
    if (snap!.q === 'v1') {
      expect(snap!.indexes.map((i) => i.dataId)).toEqual(['vec-v1']);
    } else {
      expect(snap!.q).toBe('v2');
      expect(snap!.indexes.map((i) => i.dataId)).toEqual(['vec-v2']);
    }

    // Case B1: param budget <= 2,000 for countByDatasets (> 1,600 scopes) and findRecallItemsByVectorIds
    const manyScopes = Array.from({ length: 1_650 }, () => ({
      teamId: createEntityId(),
      datasetId: createEntityId()
    }));
    manyScopes[1_649] = { teamId, datasetId };
    const executor = obDb.getExecutor();
    const paramSpy = vi.spyOn(executor, 'executeQuery');
    let scopeCounts: Array<{ datasetId: string; total: number }> = [];
    try {
      scopeCounts = await repo.countByDatasets({ scopes: manyScopes });
      for (const call of paramSpy.mock.calls) {
        expect(call[0]?.parameters.length ?? 0).toBeLessThanOrEqual(2_000);
      }
    } finally {
      paramSpy.mockRestore();
    }
    expect(scopeCounts).toEqual([{ datasetId, total: 8 }]);

    // Case B2: chunked > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE deleteByIds
    const extraCount = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 5;
    const extraDocs = await repo.createMany({
      items: Array.from({ length: extraCount }, (_, idx) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId: colB,
        q: `extra-${idx}`,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: `vec-extra-${idx}`, text: 't' }]
      }))
    });
    const extraIds = extraDocs.map((d) => d._id);
    const paramSpyRecall = vi.spyOn(executor, 'executeQuery');
    try {
      const recalled = await repo.findRecallItemsByVectorIds({
        teamId,
        datasetIds: [datasetId],
        collectionIds: [colB],
        vectorIds: extraDocs.map((_, idx) => `vec-extra-${idx}`)
      });
      expect(recalled).toHaveLength(extraCount);
      for (const call of paramSpyRecall.mock.calls) {
        expect(call[0]?.parameters.length ?? 0).toBeLessThanOrEqual(2_000);
      }
    } finally {
      paramSpyRecall.mockRestore();
    }
    expect(await repo.deleteByIds({ teamId, datasetId, collectionId: colB, ids: extraIds })).toBe(
      extraCount
    );

    // Case E/F: SeekDB EXPLAIN index verification with multi-tenant noise rows
    const noiseParents = Array.from({ length: 1_500 }, (_, i) => ({
      _id: createEntityId(),
      team_id: createEntityId(),
      tmb_id: createEntityId(),
      dataset_id: createEntityId(),
      collection_id: createEntityId(),
      q: `noise ${i}`,
      a: `noise-a ${i}`,
      image_id: null,
      image_desc_map: null,
      metadata: null,
      history: null,
      oldest_history_time: null,
      draft_indexes: null,
      create_time: new Date('2025-01-01T00:00:00.000Z'),
      update_time: new Date('2025-01-01T00:00:00.000Z'),
      chunk_index: i,
      index_status: null,
      index_error: null,
      index_error_msg: null,
      training_index_size: null,
      synonym_version: 0,
      synonym_rebuilding_version: null
    }));
    for (let offset = 0; offset < noiseParents.length; offset += 500) {
      const parentChunk = noiseParents.slice(offset, offset + 500);
      await obDb.insertInto(DatasetDataTableName).values(parentChunk).execute();
      await obDb
        .insertInto(DatasetDataIndexTableName)
        .values(
          parentChunk.map((p, i) => ({
            dataset_data_id: p._id,
            seq: 0,
            team_id: p.team_id,
            dataset_id: p.dataset_id,
            collection_id: p.collection_id,
            index_type: DatasetDataIndexTypeEnum.default,
            vector_id: Buffer.from(`vec-noise-${offset + i}`, 'utf8'),
            index_text: `noise ${offset + i}`
          }))
        )
        .execute();
    }
    await sql.raw(`ANALYZE TABLE \`${DatasetDataTableName}\``).execute(obDb);
    await sql.raw(`ANALYZE TABLE \`${DatasetDataIndexTableName}\``).execute(obDb);

    const explainCapture = createOceanBaseExplainCapture({
      executor: obDb,
      repoToken: DatasetDataRepoToken
    });
    const assertExplainCaptured = async (
      name: string,
      captured: Awaited<ReturnType<typeof explainCapture.captureNonTx>>,
      options?: {
        forbidChildWideColumns?: boolean;
        minQueries?: number;
        expectedAccess?: RegExp[];
      }
    ) => {
      const explainEntries = await explainCapture.explainQueries(captured);
      expect(explainEntries.length, `${name} should emit explainable SQL`).toBeGreaterThanOrEqual(
        options?.minQueries ?? 1
      );
      if (options?.forbidChildWideColumns) {
        for (const query of captured) {
          expect(query.sql, `${name} should not select index_text`).not.toContain('index_text');
          expect(query.sql, `${name} should not select index_type`).not.toContain('index_type');
        }
      }
      for (const entry of explainEntries) {
        expect(
          entry.plan.trim().length,
          `${name} empty plan for sql: ${entry.sql}`
        ).toBeGreaterThan(0);
        expect(entry.plan, `${name} plan: ${entry.plan}\nsql: ${entry.sql}`).not.toMatch(
          /TABLE FULL SCAN/i
        );
        if (options?.expectedAccess) {
          expect(
            options.expectedAccess.some((re) => re.test(entry.plan)),
            `${name} unexpected access path:\n${entry.plan}\nsql: ${entry.sql}`
          ).toBe(true);
        }
      }
      return explainEntries;
    };
    const explainQueries = async (
      name: string,
      run: () => Promise<unknown>,
      options?: {
        forbidChildWideColumns?: boolean;
        minQueries?: number;
        expectedAccess?: RegExp[];
      }
    ) => assertExplainCaptured(name, await explainCapture.captureNonTx(run), options);

    const PK_OR_GET =
      /(?:TABLE GET\b|range_key\(\[(?:dataset_datas|d|ddi|dataset_data_indexes)\.(?:_id|dataset_data_id)\])/i;
    const DD_SCOPE_CHUNK = /fg_dd_scope_chunk_id/i;
    const DD_DS_COL = /fg_dd_ds_col_id/i;
    const DD_TEAM_DS_ID = /fg_dd_team_ds_id/i;
    const DD_SCOPE_STATUS = /fg_dd_scope_status_err_id/i;
    const DD_TEAM_DS_STATUS = /fg_dd_team_ds_status_col/i;
    const DD_TEAM_DS_SYN = /fg_dd_team_ds_syn/i;
    const DD_UPDATE_TIME = /fg_dd_update_time/i;
    const DDI_SCOPE_VEC = /fg_ddi_scope_vec/i;
    const DDI_SCOPE_DOC_VEC = /fg_ddi_scope_doc_vec/i;

    const [indexedDoc, archiveDoc2, archiveDoc3, rebuildPendingDoc, imageErrDoc, rebuildFailedDoc] =
      await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colA,
            q: 'explain-target',
            a: 'explain-answer',
            imageId: 'img-explain-1',
            chunkIndex: 10,
            indexStatus: DatasetDataIndexStageEnum.index,
            synonymVersion: 1,
            updateTime: new Date('2025-06-01T00:00:00.000Z'),
            indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-explain', text: 't' }]
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colA,
            q: 'explain-page-2',
            a: 'explain-answer-2',
            imageId: 'img-explain-2',
            chunkIndex: 10,
            indexStatus: DatasetDataIndexStageEnum.index,
            synonymVersion: 1,
            updateTime: new Date('2025-06-01T00:00:00.000Z'),
            indexes: [
              { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-explain-2', text: 't2' }
            ]
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colA,
            q: 'explain-page-3',
            a: 'explain-answer-3',
            imageId: 'img-explain-3',
            chunkIndex: 10,
            indexStatus: DatasetDataIndexStageEnum.index,
            synonymVersion: 1,
            updateTime: new Date('2025-06-01T00:00:00.000Z'),
            indexes: [
              { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-explain-3', text: 't3' }
            ]
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colA,
            q: 'explain-rebuild-pending',
            chunkIndex: 11,
            indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
            synonymVersion: 1,
            updateTime: new Date('2025-06-01T00:00:00.000Z'),
            indexes: [
              { type: DatasetDataIndexTypeEnum.default, dataId: 'vec-rebuild-1', text: 'r' }
            ]
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colA,
            q: 'explain-image-err',
            imageId: 'img-err-1',
            chunkIndex: 12,
            indexStatus: DatasetDataIndexStageEnum.imageParse,
            indexError: true,
            indexErrorMsg: 'err',
            updateTime: new Date('2025-06-01T00:00:00.000Z'),
            indexes: []
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colA,
            q: 'explain-rebuild-failed',
            chunkIndex: 13,
            indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed,
            indexError: true,
            indexErrorMsg: 'failed',
            updateTime: new Date('2025-06-01T00:00:00.000Z'),
            indexes: []
          }
        ]
      });

    await explainQueries('findById', () => repo.findById({ id: indexedDoc._id }), {
      expectedAccess: [PK_OR_GET]
    });
    await explainQueries(
      'findEditSnapshotById',
      () => repo.findEditSnapshotById({ id: indexedDoc._id }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findQuoteDetailById',
      () => repo.findQuoteDetailById({ id: indexedDoc._id }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findRebuildSnapshotById',
      () => repo.findRebuildSnapshotById({ id: indexedDoc._id }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findRecallItemsByVectorIds',
      () =>
        repo.findRecallItemsByVectorIds({
          teamId,
          datasetIds: [datasetId],
          collectionIds: [colA],
          vectorIds: ['vec-explain']
        }),
      { expectedAccess: [DDI_SCOPE_VEC] }
    );
    await explainQueries(
      'findQuoteItemsByIds',
      () =>
        repo.findQuoteItemsByIds({
          collectionIds: [colA],
          ids: [indexedDoc._id, archiveDoc2._id]
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findQuoteCenterById',
      () =>
        repo.findQuoteCenterById({
          teamId,
          datasetId,
          collectionId: colA,
          id: indexedDoc._id,
          beforeChatTime: new Date('2025-07-01T00:00:00.000Z')
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'listReferencedVectorIds',
      () =>
        repo.listReferencedVectorIds({
          teamId,
          datasetId,
          collectionId: colA,
          vectorIds: ['vec-explain']
        }),
      { expectedAccess: [DDI_SCOPE_VEC] }
    );
    await explainQueries(
      'listInitialQuotes',
      () =>
        repo.listInitialQuotes({
          teamId,
          datasetId,
          collectionId: colA,
          beforeChatTime: new Date('2025-07-01T00:00:00.000Z'),
          limit: 10
        }),
      { expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL] }
    );
    await explainQueries(
      'listAdjacentQuotes',
      () =>
        repo.listAdjacentQuotes({
          teamId,
          datasetId,
          collectionId: colA,
          direction: 'next',
          cursorId: indexedDoc._id,
          cursorChunkIndex: 10,
          limit: 10
        }),
      { expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL] }
    );
    await explainQueries(
      'listPage',
      () =>
        repo.listPage({
          teamId,
          datasetId,
          collectionId: colA,
          searchText: 'explain',
          offset: 0,
          limit: 10
        }),
      { minQueries: 2, expectedAccess: [DD_SCOPE_CHUNK] }
    );
    await explainQueries(
      'findSynonymSnapshotsByIds',
      () =>
        repo.findSynonymSnapshotsByIds({
          teamId,
          datasetIds: [datasetId],
          ids: [indexedDoc._id, archiveDoc2._id]
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    const archivePlans = await explainQueries(
      'iterateArchiveImageFilesByCollectionIds',
      async () => {
        for await (const _ of repo.iterateArchiveImageFilesByCollectionIds({
          teamId,
          datasetId,
          collectionIds: [colA],
          batchSize: 1
        })) {
          // consume
        }
      },
      { minQueries: 3, expectedAccess: [DD_SCOPE_CHUNK] }
    );
    expect(
      archivePlans.some((entry) => /`chunk_index`\s*>\s*\?/i.test(entry.sql)),
      'archive pagination must trigger page 2+ cursor OR SQL'
    ).toBe(true);
    await explainQueries(
      'listUpdateTimeScopes',
      () =>
        repo.listUpdateTimeScopes({
          start: new Date('2025-05-31T00:00:00.000Z'),
          end: new Date('2025-06-02T00:00:00.000Z')
        }),
      { expectedAccess: [DD_UPDATE_TIME] }
    );
    const exportPlans = await explainQueries(
      'iterateCollectionExportRows',
      async () => {
        for await (const _ of repo.iterateCollectionExportRows({
          teamId,
          datasetId,
          collectionId: colA,
          batchSize: 1
        })) {
          // consume
        }
      },
      { minQueries: 3, expectedAccess: [DD_SCOPE_CHUNK] }
    );
    expect(
      exportPlans.some((entry) => /`chunk_index`\s*>\s*\?/i.test(entry.sql)),
      'collection export pagination must trigger page 2+ cursor OR SQL'
    ).toBe(true);
    const getBackupExportSchema = repo.getBackupExportSchema?.bind(repo);
    const iterateBackupExportRows = repo.iterateBackupExportRows?.bind(repo);
    if (!getBackupExportSchema || !iterateBackupExportRows) {
      throw new Error('Expected OceanBase backup export methods to be defined');
    }
    await explainQueries(
      'getBackupExportSchema',
      () => getBackupExportSchema({ teamId, datasetId, collectionIds: [colA] }),
      { expectedAccess: [DD_SCOPE_CHUNK, DD_TEAM_DS_ID, PK_OR_GET] }
    );
    await explainQueries(
      'iterateBackupExportRows',
      async () => {
        for await (const _ of iterateBackupExportRows({ teamId, datasetId })) {
          // consume
        }
      },
      {
        expectedAccess: [
          DD_TEAM_DS_STATUS,
          DD_TEAM_DS_SYN,
          DD_SCOPE_CHUNK,
          DD_DS_COL,
          DD_TEAM_DS_ID,
          DDI_SCOPE_VEC,
          PK_OR_GET
        ]
      }
    );
    await explainQueries(
      'existsExactContent',
      async () => {
        const exists = await repo.existsExactContent({
          teamId,
          datasetId,
          collectionId: colA,
          q: 'explain-target',
          a: 'explain-answer'
        });
        expect(exists).toBe(true);
      },
      { expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL] }
    );
    await explainQueries(
      'listDeletionBatch',
      () => repo.listDeletionBatch({ teamId, datasetId, collectionIds: [colA] }),
      {
        forbidChildWideColumns: true,
        expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL, DDI_SCOPE_VEC, DDI_SCOPE_DOC_VEC, PK_OR_GET]
      }
    );
    await assertExplainCaptured(
      'listVectorTargets',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.listVectorTargets({ teamId, datasetIds: [datasetId], collectionIds: [colA], tx })
      ),
      {
        forbidChildWideColumns: true,
        expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL, DDI_SCOPE_VEC, PK_OR_GET]
      }
    );
    const vectorTargetAfterId = [
      indexedDoc._id,
      archiveDoc2._id,
      archiveDoc3._id,
      rebuildPendingDoc._id
    ].sort()[0]!;
    const vectorTargetAfterCaptured = await explainCapture.captureRolledBackTx(async (tx) => {
      const rows = await repo.listVectorTargets({
        teamId,
        datasetIds: [datasetId],
        collectionIds: [colA],
        afterId: vectorTargetAfterId,
        tx
      });
      expect(rows.length).toBeGreaterThan(0);
    });
    const vectorTargetAfterEntries = await assertExplainCaptured(
      'listVectorTargets:afterId',
      vectorTargetAfterCaptured,
      {
        forbidChildWideColumns: true,
        expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL, DDI_SCOPE_VEC, PK_OR_GET]
      }
    );
    expect(vectorTargetAfterEntries.some((entry) => /`_id`\s*>\s*\?/i.test(entry.sql))).toBe(true);
    await assertExplainCaptured(
      'listBatchForClearing',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.listBatchForClearing({ teamId, datasetId, collectionId: colA, limit: 10, tx })
      ),
      {
        forbidChildWideColumns: true,
        expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL, DDI_SCOPE_VEC, DDI_SCOPE_DOC_VEC, PK_OR_GET]
      }
    );
    await explainQueries(
      'existsBySynonymVersionNotEqual',
      () => repo.existsBySynonymVersionNotEqual({ teamId, datasetId, version: 99 }),
      { expectedAccess: [DD_TEAM_DS_SYN] }
    );
    await explainQueries(
      'countByDatasets',
      () => repo.countByDatasets({ scopes: [{ teamId, datasetId }] }),
      {
        expectedAccess: [
          DD_TEAM_DS_ID,
          DD_TEAM_DS_STATUS,
          DD_TEAM_DS_SYN,
          DD_SCOPE_CHUNK,
          DD_SCOPE_STATUS,
          DD_DS_COL
        ]
      }
    );
    await explainQueries(
      'countByCollections',
      () => repo.countByCollections({ teamId, datasetId, collectionIds: [colA] }),
      { expectedAccess: [DD_SCOPE_CHUNK, DD_DS_COL, DD_SCOPE_STATUS] }
    );
    await explainQueries(
      'countTrainingStatusByCollections',
      () => repo.countTrainingStatusByCollections({ teamId, datasetId, collectionIds: [colA] }),
      { expectedAccess: [DD_SCOPE_STATUS, DD_SCOPE_CHUNK, DD_TEAM_DS_STATUS] }
    );
    await explainQueries(
      'getCollectionTrainingDetailCounts',
      () => repo.getCollectionTrainingDetailCounts({ teamId, datasetId, collectionId: colA }),
      { expectedAccess: [DD_SCOPE_STATUS, DD_SCOPE_CHUNK, DD_TEAM_DS_STATUS] }
    );
    await explainQueries(
      'existsTrainingWork',
      async () => {
        const hasWork = await repo.existsTrainingWork({
          teamId,
          datasetId,
          collectionId: colA,
          mode: 'runnable',
          synonymEnabled: false
        });
        expect(hasWork).toBe(true);
      },
      { expectedAccess: [DD_SCOPE_STATUS, DD_TEAM_DS_STATUS, DD_SCOPE_CHUNK] }
    );

    // 大排除集（> 500 个集合）分页 EXPLAIN 回归：501 个待删集合（1,000 行）+ 第 502 个保留集合（第 1,001 行）
    const largeExcludeDatasetId = createEntityId();
    const largeExcludeCols = Array.from({ length: 502 }, () => createEntityId()).sort();
    const largeExcludedColIds = largeExcludeCols.slice(0, 501);
    const largeKeptColId = largeExcludeCols[501]!;
    const largeExcludeRowIds = Array.from({ length: 1_001 }, () => createEntityId()).sort();
    const largeExcludeRows = largeExcludeRowIds.map((rowId, idx) => {
      const isKept = idx === 1_000;
      return {
        _id: rowId,
        team_id: teamId,
        tmb_id: tmbId,
        dataset_id: largeExcludeDatasetId,
        collection_id: isKept ? largeKeptColId : largeExcludedColIds[idx % 501]!,
        q: isKept ? 'kept-export-q' : `excl-q-${idx}`,
        a: isKept ? 'kept-export-a' : `excl-a-${idx}`,
        image_id: null,
        image_desc_map: null,
        metadata: isKept ? JSON.stringify({ kept: true }) : null,
        history: null,
        oldest_history_time: null,
        draft_indexes: null,
        create_time: new Date('2025-01-01T00:00:00.000Z'),
        update_time: new Date('2025-01-01T00:00:00.000Z'),
        chunk_index: idx,
        index_status: DatasetDataIndexStageEnum.index,
        index_error: null,
        index_error_msg: null,
        training_index_size: null,
        synonym_version: 1,
        synonym_rebuilding_version: null
      };
    });
    for (let offset = 0; offset < largeExcludeRows.length; offset += 500) {
      await obDb
        .insertInto(DatasetDataTableName)
        .values(largeExcludeRows.slice(offset, offset + 500))
        .execute();
    }
    await obDb
      .insertInto(DatasetDataIndexTableName)
      .values([
        // 待删行挂 2 条自定义索引：若排除失配，getBackupExportSchema.maxIndexCount 会变为 2 而非 1。
        {
          dataset_data_id: largeExcludeRowIds[0]!,
          seq: 0,
          team_id: teamId,
          dataset_id: largeExcludeDatasetId,
          collection_id: largeExcludedColIds[0]!,
          index_type: DatasetDataIndexTypeEnum.custom,
          vector_id: Buffer.from('vec-excl-1', 'utf8'),
          index_text: 'excl-1'
        },
        {
          dataset_data_id: largeExcludeRowIds[0]!,
          seq: 1,
          team_id: teamId,
          dataset_id: largeExcludeDatasetId,
          collection_id: largeExcludedColIds[0]!,
          index_type: DatasetDataIndexTypeEnum.custom,
          vector_id: Buffer.from('vec-excl-2', 'utf8'),
          index_text: 'excl-2'
        },
        {
          dataset_data_id: largeExcludeRowIds[1_000]!,
          seq: 0,
          team_id: teamId,
          dataset_id: largeExcludeDatasetId,
          collection_id: largeKeptColId,
          index_type: DatasetDataIndexTypeEnum.custom,
          vector_id: Buffer.from('vec-kept-1001', 'utf8'),
          index_text: 'kept-idx'
        }
      ])
      .execute();
    await sql.raw(`ANALYZE TABLE \`${DatasetDataTableName}\``).execute(obDb);
    await sql.raw(`ANALYZE TABLE \`${DatasetDataIndexTableName}\``).execute(obDb);

    const largeExcludeTrainingPlans = await explainQueries(
      'existsTrainingWork:largeExclude',
      async () => {
        const hasWork = await repo.existsTrainingWork({
          teamId,
          datasetId: largeExcludeDatasetId,
          excludedCollectionIds: largeExcludedColIds,
          mode: 'runnable',
          synonymEnabled: false
        });
        expect(hasWork).toBe(true);
      },
      { minQueries: 6, expectedAccess: [DD_SCOPE_STATUS, DD_TEAM_DS_STATUS, DD_SCOPE_CHUNK] }
    );
    expect(
      largeExcludeTrainingPlans.some((entry) => /`collection_id`\s*>\s*\?/i.test(entry.sql)),
      'existsTrainingWork >500 excludedCollectionIds must paginate with collection_id > ?'
    ).toBe(true);

    const largeExcludeSchemaPlans = await explainQueries(
      'getBackupExportSchema:largeExclude',
      async () => {
        const schema = await getBackupExportSchema({
          teamId,
          datasetId: largeExcludeDatasetId,
          excludedCollectionIds: largeExcludedColIds
        });
        expect(schema).toEqual({ maxIndexCount: 1, hasMetadata: true });
      },
      {
        minQueries: 3,
        expectedAccess: [
          DD_SCOPE_STATUS,
          DD_SCOPE_CHUNK,
          DD_DS_COL,
          DD_TEAM_DS_ID,
          DD_TEAM_DS_STATUS,
          DD_TEAM_DS_SYN,
          PK_OR_GET
        ]
      }
    );
    expect(
      largeExcludeSchemaPlans.some((entry) => /`_id`\s*>\s*\?/i.test(entry.sql)),
      'getBackupExportSchema >500 excludedCollectionIds must paginate with _id > ?'
    ).toBe(true);

    const largeExcludeExportRows: Array<Record<string, unknown>> = [];
    const largeExcludeExportPlans = await explainQueries(
      'iterateBackupExportRows:largeExclude',
      async () => {
        for await (const row of iterateBackupExportRows({
          teamId,
          datasetId: largeExcludeDatasetId,
          excludedCollectionIds: largeExcludedColIds
        })) {
          largeExcludeExportRows.push(row);
        }
      },
      {
        minQueries: 3,
        expectedAccess: [
          DD_SCOPE_STATUS,
          DD_TEAM_DS_STATUS,
          DD_TEAM_DS_SYN,
          DD_SCOPE_CHUNK,
          DD_DS_COL,
          DD_TEAM_DS_ID,
          DDI_SCOPE_VEC,
          PK_OR_GET
        ]
      }
    );
    expect(largeExcludeExportRows).toEqual([
      {
        q: 'kept-export-q',
        a: 'kept-export-a',
        metadata: { kept: true },
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            dataId: 'vec-kept-1001',
            text: 'kept-idx'
          }
        ]
      }
    ]);
    expect(
      largeExcludeExportPlans.some((entry) => /`_id`\s*>\s*\?/i.test(entry.sql)),
      'iterateBackupExportRows >500 excludedCollectionIds must paginate with _id > ?'
    ).toBe(true);
    await explainQueries(
      'existsRunnableWorkItem',
      () =>
        repo.existsRunnableWorkItem({
          teamId,
          datasetId,
          collectionId: colA,
          id: rebuildPendingDoc._id,
          synonymEnabled: false
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findCollectionIdsWithRunnableIndex',
      () =>
        repo.findCollectionIdsWithRunnableIndex({
          teamId,
          datasetId,
          collectionIds: [colA],
          synonymEnabled: false
        }),
      { expectedAccess: [DD_SCOPE_STATUS, DD_TEAM_DS_STATUS, DD_SCOPE_CHUNK] }
    );
    const [rebuildIndexedDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colA,
          q: 'explain-rebuild-indexed',
          chunkIndex: 14,
          indexStatus: DatasetDataIndexStatusEnum.indexed,
          synonymVersion: 1,
          updateTime: new Date('2025-06-01T00:00:00.000Z'),
          indexes: []
        }
      ]
    });
    expect(rebuildIndexedDoc._id).toBeDefined();
    await explainQueries(
      'listRebuildPage',
      () => repo.listRebuildPage({ teamId, datasetId, collectionIds: [colA], limit: 10 }),
      { expectedAccess: [DD_SCOPE_STATUS, DD_DS_COL, DD_SCOPE_CHUNK] }
    );
    const firstRebuildPage = await repo.listRebuildPage({
      teamId,
      datasetId,
      collectionIds: [colA],
      limit: 1
    });
    expect(firstRebuildPage).toHaveLength(1);
    const listRebuildPageAfterEntries = await explainQueries(
      'listRebuildPage:after',
      async () => {
        const page = await repo.listRebuildPage({
          teamId,
          datasetId,
          collectionIds: [colA],
          after: {
            collectionId: firstRebuildPage[0]!.collectionId,
            dataId: firstRebuildPage[0]!._id
          },
          limit: 10
        });
        expect(page.length).toBeGreaterThan(0);
      },
      { expectedAccess: [DD_SCOPE_STATUS, DD_DS_COL, DD_SCOPE_CHUNK] }
    );
    expect(listRebuildPageAfterEntries.some((entry) => /`_id`\s*>\s*\?/i.test(entry.sql))).toBe(
      true
    );
    await explainQueries(
      'listRunnableIndexWork',
      () =>
        repo.listRunnableIndexWork({
          teamId,
          datasetId,
          collectionId: colA,
          synonymEnabled: false,
          limit: 10
        }),
      { expectedAccess: [DD_SCOPE_STATUS, DD_SCOPE_CHUNK] }
    );
    await explainQueries(
      'findRunnableIndexWorkById',
      () =>
        repo.findRunnableIndexWorkById({
          teamId,
          datasetId,
          collectionId: colA,
          id: indexedDoc._id,
          synonymEnabled: false
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'claimRebuildBatchRunning',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.claimRebuildBatchRunning({
          teamId,
          datasetId,
          collectionId: colA,
          synonymEnabled: false,
          claims: [
            {
              pending: DatasetDataIndexStageEnum.rebuildIndexPending,
              running: DatasetDataIndexStageEnum.rebuildIndexRunning,
              ids: [rebuildPendingDoc._id]
            }
          ],
          tx
        })
      ),
      { minQueries: 2, expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findTrainingTaskById',
      () =>
        repo.findTrainingTaskById({
          id: rebuildPendingDoc._id,
          scope: { teamId, datasetId, collectionId: colA }
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findEditableTrainingItem',
      () =>
        repo.findEditableTrainingItem({
          teamId,
          datasetId,
          collectionId: colA,
          taskId: imageErrDoc._id,
          onlyWithError: true
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    await explainQueries(
      'findEnhancementStateById',
      () =>
        repo.findEnhancementStateById({
          id: indexedDoc._id,
          teamId,
          datasetId,
          collectionId: colA
        }),
      { expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'commitEnhancementStage',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.commitEnhancementStage({
          id: indexedDoc._id,
          teamId,
          datasetId,
          collectionId: colA,
          expectedStatus: DatasetDataIndexStageEnum.index,
          nextStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
          tx
        })
      ),
      { minQueries: 2, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'markRunnableWorkItemFailed',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.markRunnableWorkItemFailed({
          teamId,
          datasetId,
          collectionId: colA,
          id: indexedDoc._id,
          expectedStatus: DatasetDataIndexStageEnum.index,
          synonymEnabled: false,
          errorMsg: 'err',
          tx
        })
      ),
      { expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'advanceRunnableWorkItemStage',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.advanceRunnableWorkItemStage({
          teamId,
          datasetId,
          collectionId: colA,
          id: rebuildPendingDoc._id,
          expectedStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
          nextStatus: DatasetDataIndexStageEnum.rebuildIndexRunning,
          synonymEnabled: false,
          tx
        })
      ),
      { expectedAccess: [PK_OR_GET] }
    );
    const rebuildNullStatusId = await seedRawDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId: colA,
      q: 'explain-rebuild-null-status',
      indexStatus: null,
      updateTime: new Date('2025-06-01T00:00:00.000Z')
    });
    try {
      const markRebuildCaptured = await explainCapture.captureRolledBackTx(async (tx) => {
        expect(
          await repo.markCollectionsRebuildPending({
            teamId,
            datasetId,
            dataIds: [rebuildNullStatusId],
            indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
            tx
          })
        ).toBe(1);
      });
      await assertExplainCaptured('markCollectionsRebuildPending', markRebuildCaptured, {
        expectedAccess: [DD_TEAM_DS_STATUS, DD_SCOPE_CHUNK, DD_DS_COL, DD_SCOPE_STATUS, PK_OR_GET]
      });
    } finally {
      await repo.deleteById({ id: rebuildNullStatusId });
    }
    await assertExplainCaptured(
      'advanceImageParseWithEdit',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.advanceImageParseWithEdit({
          teamId,
          datasetId,
          collectionId: colA,
          taskId: imageErrDoc._id,
          onlyWithError: true,
          edit: { q: 'edited' },
          nextStatus: DatasetDataIndexStageEnum.index,
          tx
        })
      ),
      { expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'retryEditableDocumentTrainingItems',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.retryEditableDocumentTrainingItems({
          teamId,
          datasetId,
          collectionId: colA,
          taskId: imageErrDoc._id,
          onlyWithError: true,
          edit: { q: 'retried' },
          tx
        })
      ),
      { expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'retryFailedTrainingItems',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.retryFailedTrainingItems({
          teamId,
          datasetId,
          collectionId: colA,
          tx
        })
      ),
      { expectedAccess: [DD_SCOPE_STATUS, DD_SCOPE_CHUNK, DD_TEAM_DS_STATUS] }
    );
    await assertExplainCaptured(
      'markCancelledInitialTrainingError',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.markCancelledInitialTrainingError({
          teamId,
          datasetId,
          collectionId: colA,
          id: rebuildPendingDoc._id,
          errorMsg: 'cancelled',
          tx
        })
      ),
      { expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'updateContentAndIndexes',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.updateContentAndIndexes({
          id: indexedDoc._id,
          q: 'updated-q',
          a: 'updated-a',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-u1', text: 'ut1' }],
          tx
        })
      ),
      { minQueries: 3, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'updateRebuiltIndexes',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.updateRebuiltIndexes({
          id: indexedDoc._id,
          expectedUpdateTime: new Date('2025-06-01T00:00:00.000Z'),
          expectedVectorIds: ['vec-explain'],
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-u2', text: 'ut2' }],
          tx
        })
      ),
      { minQueries: 3, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'updateSystemIndexesAndContent',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.updateSystemIndexesAndContent({
          id: indexedDoc._id,
          q: 'sys-q',
          a: 'sys-a',
          replaceAllIndexes: false,
          nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-u3', text: 'ut3' }],
          tx
        })
      ),
      { minQueries: 3, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'replaceCustomIndex',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.replaceCustomIndex({
          id: archiveDoc2._id,
          oldVectorId: 'vec-explain-2',
          newIndex: {
            type: DatasetDataIndexTypeEnum.custom,
            dataId: 'vec-explain-2b',
            text: 't2b'
          },
          tx
        })
      ),
      { minQueries: 3, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'prependCustomIndex',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.prependCustomIndex({
          id: archiveDoc2._id,
          newIndex: {
            type: DatasetDataIndexTypeEnum.custom,
            dataId: 'vec-explain-pre',
            text: 'pre'
          },
          tx
        })
      ),
      { minQueries: 3, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'removeCustomIndex',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.removeCustomIndex({
          id: archiveDoc2._id,
          vectorId: 'vec-explain-2',
          tx
        })
      ),
      { minQueries: 3, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'deleteBatch',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.deleteBatch({ teamId, datasetId, ids: [indexedDoc._id, archiveDoc3._id], tx })
      ),
      { minQueries: 2, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'deleteById',
      await explainCapture.captureRolledBackTx((tx) => repo.deleteById({ id: indexedDoc._id, tx })),
      { minQueries: 2, expectedAccess: [PK_OR_GET] }
    );
    await assertExplainCaptured(
      'deleteByIds',
      await explainCapture.captureRolledBackTx((tx) =>
        repo.deleteByIds({
          teamId,
          datasetId,
          collectionId: colA,
          ids: [indexedDoc._id, rebuildFailedDoc._id],
          tx
        })
      ),
      { minQueries: 2, expectedAccess: [PK_OR_GET, DDI_SCOPE_DOC_VEC] }
    );
    const deleteScopeCaptured = await explainCapture.captureRolledBackTx(async (tx) => {
      const deleted = await repo.deleteByScope({
        scope: { teamId, datasetId, collectionId: colA },
        tx
      });
      expect(deleted).toBeGreaterThan(0);
    });
    const deleteScopeEntries = await explainCapture.explainQueries(deleteScopeCaptured);
    const parentDelete = deleteScopeEntries.find((entry) =>
      /DELETE FROM `dataset_datas`/i.test(entry.sql)
    );
    const childDelete = deleteScopeEntries.find((entry) =>
      /DELETE FROM `dataset_data_indexes`/i.test(entry.sql)
    );
    expect(parentDelete, 'deleteByScope must emit parent range DELETE').toBeDefined();
    expect(childDelete, 'deleteByScope must emit child range DELETE').toBeDefined();
    expect(parentDelete!.plan, `parent delete plan:\n${parentDelete!.plan}`).not.toMatch(
      /TABLE FULL SCAN/i
    );
    expect(childDelete!.plan, `child delete plan:\n${childDelete!.plan}`).not.toMatch(
      /TABLE FULL SCAN/i
    );
    expect(parentDelete!.plan).toMatch(/fg_dd_scope_chunk_id|fg_dd_ds_col_id/i);
    expect(childDelete!.plan).toMatch(/fg_ddi_scope_vec|fg_ddi_scope_doc_vec/i);
  }, 120_000);

  it('deletes parent dataset_datas before child dataset_data_indexes and avoids orphan rows under concurrent write/delete', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const obDb = getObDb();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    const makeIds = async (count: number) => {
      const ids = Array.from({ length: count }, () => createEntityId());
      await repo.createMany({
        items: ids.map((_id, idx) => ({
          _id,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: `delete-order-${idx}`,
          a: '',
          chunkIndex: idx,
          indexes: [
            { type: DatasetDataIndexTypeEnum.default, dataId: `vec-${_id}`, text: `t-${idx}` }
          ]
        }))
      });
      return ids;
    };

    const assertParentDeletedBeforeChild = async (
      run: (tx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
    ) => {
      await runInTransaction(
        async (tx) => {
          const txExecutor = getOceanBaseExecutor<DatasetDataDatabase>({ tx }).getExecutor();
          const spy = vi.spyOn(txExecutor, 'executeQuery');
          const statements: string[] = [];
          try {
            await run(tx);
            for (const call of spy.mock.calls) {
              if (call[0] !== undefined) {
                statements.push(call[0].sql.toLowerCase());
              }
            }
          } finally {
            spy.mockRestore();
          }
          const parentIdx = statements.findIndex((s) =>
            s.includes(`delete from \`${DatasetDataTableName}\``)
          );
          const childIdx = statements.findIndex((s) =>
            s.includes(`delete from \`${DatasetDataIndexTableName}\``)
          );
          expect(parentIdx).toBeGreaterThanOrEqual(0);
          expect(childIdx).toBeGreaterThan(parentIdx);
        },
        { repos: [DatasetDataRepoToken] }
      );
    };

    const [idSingle, idBatch, idIds] = await makeIds(3);
    await assertParentDeletedBeforeChild((tx) => repo.deleteById({ id: idSingle!, tx }));
    await assertParentDeletedBeforeChild((tx) =>
      repo.deleteBatch({ teamId, datasetId, ids: [idBatch!], tx })
    );
    await assertParentDeletedBeforeChild((tx) =>
      repo.deleteByIds({ teamId, datasetId, collectionId, ids: [idIds!], tx })
    );

    // 真实并发竞态回归：父行初始 0 子行时，T1 锁父行后写入子行，T2 并发 deleteById 必须等待父锁并在提交后同步清零子表，零孤儿行。
    const raceId = createEntityId();
    await repo.createMany({
      items: [
        {
          _id: raceId,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'race-parent-no-indexes',
          a: '',
          chunkIndex: 0,
          indexes: []
        }
      ]
    });

    let resolveT1Locked!: () => void;
    const t1Locked = new Promise<void>((resolve) => {
      resolveT1Locked = resolve;
    });
    let resolveT2Started!: () => void;
    const t2Started = new Promise<void>((resolve) => {
      resolveT2Started = resolve;
    });

    const t1 = runInTransaction(
      async (tx) => {
        const txDb = getOceanBaseExecutor<DatasetDataDatabase>({ tx });
        await txDb
          .selectFrom(DatasetDataTableName)
          .select('_id')
          .where('_id', '=', raceId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        resolveT1Locked();
        await t2Started;
        await new Promise((resolve) => setTimeout(resolve, 150));
        await txDb
          .insertInto(DatasetDataIndexTableName)
          .values({
            dataset_data_id: raceId,
            seq: 0,
            team_id: teamId,
            dataset_id: datasetId,
            collection_id: collectionId,
            index_type: DatasetDataIndexTypeEnum.custom,
            vector_id: Buffer.from(`race-vec-${raceId}`, 'utf8'),
            index_text: 'concurrent child'
          })
          .execute();
      },
      { repos: [DatasetDataRepoToken] }
    );

    const t2 = (async () => {
      await t1Locked;
      resolveT2Started();
      return repo.deleteById({ id: raceId });
    })();

    const [, deletedCount] = await Promise.all([t1, t2]);
    expect(deletedCount).toBe(1);
    const remainingParents = await obDb
      .selectFrom(DatasetDataTableName)
      .select('_id')
      .where('_id', '=', raceId)
      .execute();
    const orphanChildren = await obDb
      .selectFrom(DatasetDataIndexTableName)
      .select('dataset_data_id')
      .where('dataset_data_id', '=', raceId)
      .execute();
    expect(remainingParents).toHaveLength(0);
    expect(orphanChildren).toHaveLength(0);
  }, 60_000);

  it('uses scope indexes with zero TABLE FULL SCAN for full-batch listDeletionBatch at 1,501 and 10,001 noise rows in SeekDB', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const obDb = getObDb();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colId = createEntityId();
    const makeId = (prefix: string, idx: number) =>
      (prefix + idx.toString(16).padStart(16, '0')).slice(0, 24);
    const buildParentRows = (
      ids: string[],
      scope: { teamId: string; datasetId: string; collectionId: string }
    ) =>
      ids.map((_id, idx) => ({
        _id,
        team_id: scope.teamId,
        tmb_id: tmbId,
        dataset_id: scope.datasetId,
        collection_id: scope.collectionId,
        q: `full-batch-q-${idx}`,
        a: `full-batch-a-${idx}`,
        image_id: null,
        image_desc_map: null,
        metadata: null,
        history: null,
        oldest_history_time: null,
        draft_indexes: null,
        create_time: new Date('2025-07-01T00:00:00.000Z'),
        update_time: new Date('2025-07-01T00:00:00.000Z'),
        chunk_index: idx,
        index_status: DatasetDataIndexStageEnum.index,
        index_error: null,
        index_error_msg: null,
        training_index_size: null,
        synonym_version: 0,
        synonym_rebuilding_version: null
      }));
    const insertRows = async (
      ids: string[],
      scope: { teamId: string; datasetId: string; collectionId: string }
    ) => {
      for (let offset = 0; offset < ids.length; offset += 500) {
        const chunkIds = ids.slice(offset, offset + 500);
        await obDb
          .insertInto(DatasetDataTableName)
          .values(buildParentRows(chunkIds, scope))
          .execute();
        await obDb
          .insertInto(DatasetDataIndexTableName)
          .values(
            chunkIds.map((id) => ({
              dataset_data_id: id,
              seq: 0,
              team_id: scope.teamId,
              dataset_id: scope.datasetId,
              collection_id: scope.collectionId,
              index_type: DatasetDataIndexTypeEnum.default,
              vector_id: Buffer.from(`vec-fb-${id}`, 'utf8'),
              index_text: `fb ${id}`
            }))
          )
          .execute();
      }
    };
    const deleteTargetIds = async (ids: string[]) => {
      await obDb
        .deleteFrom(DatasetDataTableName)
        .where('team_id', '=', teamId)
        .where('dataset_id', '=', datasetId)
        .where('_id', 'in', ids)
        .execute();
      await obDb
        .deleteFrom(DatasetDataIndexTableName)
        .where('team_id', '=', teamId)
        .where('dataset_id', '=', datasetId)
        .where('dataset_data_id', 'in', ids)
        .execute();
    };
    const analyzeBoth = async () => {
      await sql.raw(`ANALYZE TABLE \`${DatasetDataTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${DatasetDataIndexTableName}\``).execute(obDb);
    };

    const targetIds = Array.from({ length: 1_001 }, (_, i) => makeId('f0aa0000', i));
    const noiseScopeA = {
      teamId: createEntityId(),
      datasetId: createEntityId(),
      collectionId: createEntityId()
    };
    const noiseScopeB = {
      teamId: createEntityId(),
      datasetId: createEntityId(),
      collectionId: createEntityId()
    };
    await insertRows(targetIds, { teamId, datasetId, collectionId: colId });
    await insertRows(
      Array.from({ length: 1_501 }, (_, i) => makeId('f0bb0000', i)),
      noiseScopeA
    );
    await analyzeBoth();

    const explainCapture = createOceanBaseExplainCapture({
      executor: obDb,
      repoToken: DatasetDataRepoToken
    });
    const assertBatchPlan = async (label: string) => {
      let returnedRows: Awaited<ReturnType<DatasetDataRepository['listDeletionBatch']>> = [];
      const captured = await explainCapture.captureRolledBackTx(async (tx) => {
        returnedRows = await repo.listDeletionBatch({
          teamId,
          datasetId,
          collectionIds: [colId],
          tx
        });
      });
      expect(returnedRows, `${label} should return full batch of 500`).toHaveLength(500);
      const entries = await explainCapture.explainQueries(captured);
      expect(entries.length, `${label} should emit explainable SQL`).toBeGreaterThanOrEqual(1);
      for (const entry of entries) {
        expect(entry.plan, `${label} plan:\n${entry.plan}`).not.toMatch(/TABLE FULL SCAN/i);
        expect(entry.plan, `${label} parent should hit fg_dd_ds_col_id:\n${entry.plan}`).toMatch(
          /fg_dd_ds_col_id/i
        );
        expect(
          entry.plan,
          `${label} child should hit fg_ddi_scope_doc_vec:\n${entry.plan}`
        ).toMatch(/fg_ddi_scope_doc_vec/i);
      }
    };

    const verifyScale = async (noiseLabel: string) => {
      await assertBatchPlan(`${noiseLabel} batch 1`);
      await deleteTargetIds(targetIds.slice(0, 500));
      await analyzeBoth();
      await assertBatchPlan(`${noiseLabel} batch 2 post-delete`);
    };

    await verifyScale('1501 noise');

    await insertRows(targetIds.slice(0, 500), { teamId, datasetId, collectionId: colId });
    await insertRows(
      Array.from({ length: 8_500 }, (_, i) => makeId('f0cc0000', i)),
      noiseScopeB
    );
    await analyzeBoth();

    await verifyScale('10001 noise');
  }, 120_000);

  it('uses existing scope indexes with zero TABLE FULL SCAN for deleteByScope at small and large collection scales in SeekDB', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const obDb = getObDb();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const now = new Date('2025-07-01T00:00:00.000Z');
    const buildParentRow = (
      _id: string,
      scope: { teamId: string; datasetId: string; collectionId: string },
      idx: number
    ) => ({
      _id,
      team_id: scope.teamId,
      tmb_id: tmbId,
      dataset_id: scope.datasetId,
      collection_id: scope.collectionId,
      q: `scope-q-${idx}`,
      a: 'scope-a',
      image_id: null,
      image_desc_map: null,
      metadata: null,
      history: null,
      oldest_history_time: null,
      draft_indexes: null,
      create_time: now,
      update_time: now,
      chunk_index: idx,
      index_status: DatasetDataIndexStageEnum.index,
      index_error: null,
      index_error_msg: null,
      training_index_size: null,
      synonym_version: 0,
      synonym_rebuilding_version: null
    });
    const buildChildRow = (
      datasetDataId: string,
      scope: { teamId: string; datasetId: string; collectionId: string },
      seq: number
    ) => ({
      dataset_data_id: datasetDataId,
      seq,
      team_id: scope.teamId,
      dataset_id: scope.datasetId,
      collection_id: scope.collectionId,
      index_type: DatasetDataIndexTypeEnum.custom,
      vector_id: Buffer.from(`vec-${datasetDataId}-${seq}`, 'utf8'),
      index_text: `scope-index-${seq}`
    });
    const insertParentsAndChildren = async (
      parentRows: ReturnType<typeof buildParentRow>[],
      childrenPerParent: number
    ) => {
      const childRows = parentRows.flatMap((row) =>
        Array.from({ length: childrenPerParent }, (_, seq) =>
          buildChildRow(
            row._id,
            {
              teamId: row.team_id,
              datasetId: row.dataset_id,
              collectionId: row.collection_id
            },
            seq
          )
        )
      );
      for (let offset = 0; offset < parentRows.length; offset += 500) {
        await obDb
          .insertInto(DatasetDataTableName)
          .values(parentRows.slice(offset, offset + 500))
          .execute();
      }
      for (let offset = 0; offset < childRows.length; offset += 500) {
        await obDb
          .insertInto(DatasetDataIndexTableName)
          .values(childRows.slice(offset, offset + 500))
          .execute();
      }
    };
    const analyzeBoth = async () => {
      await sql.raw(`ANALYZE TABLE \`${DatasetDataTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${DatasetDataIndexTableName}\``).execute(obDb);
    };
    const countRows = async (
      table: typeof DatasetDataTableName | typeof DatasetDataIndexTableName
    ) => {
      const row = await obDb
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<string>().as('total'))
        .executeTakeFirstOrThrow();
      return Number(row.total);
    };

    const noiseParents = Array.from({ length: 1_200 }, (_, idx) =>
      buildParentRow(
        createEntityId(),
        {
          teamId: createEntityId(),
          datasetId: idx < 400 ? datasetId : createEntityId(),
          collectionId: createEntityId()
        },
        idx
      )
    );
    await insertParentsAndChildren(noiseParents, 2);
    await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'scope-target-1',
          a: 'a',
          indexes: [
            { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-scope-1', text: 't1' },
            { type: DatasetDataIndexTypeEnum.custom, dataId: 'vec-scope-2', text: 't2' }
          ]
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'scope-target-2',
          a: 'a',
          indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: 'vec-scope-3', text: 't3' }]
        }
      ]
    });
    await analyzeBoth();

    const explainCapture = createOceanBaseExplainCapture({
      executor: obDb,
      repoToken: DatasetDataRepoToken
    });
    const assertDeleteScope = async ({
      label,
      scope,
      expectedDeleted,
      expectedParentIndex,
      expectedChildIndex,
      expectedParentTotal,
      expectedChildTotal
    }: {
      label: string;
      scope: DatasetDataDeleteScope;
      expectedDeleted: number;
      expectedParentIndex: RegExp;
      expectedChildIndex: RegExp;
      expectedParentTotal: number;
      expectedChildTotal: number;
    }) => {
      const captured = await explainCapture.captureRolledBackTx(async (tx) => {
        const deleted = await repo.deleteByScope({ scope, tx });
        expect(deleted, `${label} should delete target rows`).toBe(expectedDeleted);
      });
      const entries = await explainCapture.explainQueries(captured);
      const parentDeleteIdx = entries.findIndex((entry) =>
        /DELETE FROM `dataset_datas`/i.test(entry.sql)
      );
      const childDeleteIdx = entries.findIndex((entry) =>
        /DELETE FROM `dataset_data_indexes`/i.test(entry.sql)
      );
      expect(parentDeleteIdx, `${label} must emit parent DELETE`).toBeGreaterThanOrEqual(0);
      expect(childDeleteIdx, `${label} must emit child DELETE`).toBeGreaterThan(parentDeleteIdx);
      const parentDelete = entries[parentDeleteIdx]!;
      const childDelete = entries[childDeleteIdx]!;
      expect(parentDelete.plan, `${label} parent plan:\n${parentDelete.plan}`).not.toMatch(
        /TABLE FULL SCAN/i
      );
      expect(childDelete.plan, `${label} child plan:\n${childDelete.plan}`).not.toMatch(
        /TABLE FULL SCAN/i
      );
      expect(
        parentDelete.plan,
        `${label} parent should hit ${expectedParentIndex}:\n${parentDelete.plan}`
      ).toMatch(expectedParentIndex);
      expect(
        childDelete.plan,
        `${label} child should hit ${expectedChildIndex}:\n${childDelete.plan}`
      ).toMatch(expectedChildIndex);
      expect(await countRows(DatasetDataTableName), `${label} parent rollback rows`).toBe(
        expectedParentTotal
      );
      expect(await countRows(DatasetDataIndexTableName), `${label} child rollback rows`).toBe(
        expectedChildTotal
      );
    };

    await assertDeleteScope({
      label: 'collectionId',
      scope: { collectionId },
      expectedDeleted: 2,
      expectedParentIndex: /fg_dd_col_id/i,
      expectedChildIndex: /fg_ddi_col_id/i,
      expectedParentTotal: 1_202,
      expectedChildTotal: 2_403
    });
    await assertDeleteScope({
      label: 'datasetId',
      scope: { datasetId },
      expectedDeleted: 402,
      expectedParentIndex: /fg_dd_dataset_col/i,
      expectedChildIndex: /fg_ddi_dataset_col/i,
      expectedParentTotal: 1_202,
      expectedChildTotal: 2_403
    });
    await assertDeleteScope({
      label: 'full scope',
      scope: { teamId, datasetId, collectionId },
      expectedDeleted: 2,
      expectedParentIndex: /fg_dd_ds_col_id/i,
      expectedChildIndex: /fg_ddi_scope_doc_vec/i,
      expectedParentTotal: 1_202,
      expectedChildTotal: 2_403
    });

    // 大集合范围删除（3,003 / 11,003 行，目标集合 1,001 行，每父行 1 子行）固定既有前缀索引且零 TABLE FULL SCAN。
    await sql.raw(`DELETE FROM \`${DatasetDataIndexTableName}\``).execute(obDb);
    await sql.raw(`DELETE FROM \`${DatasetDataTableName}\``).execute(obDb);
    const makeId = (prefix: string, idx: number) =>
      (prefix + idx.toString(16).padStart(16, '0')).slice(0, 24);
    const targetScope = { teamId, datasetId, collectionId };
    const targetIds = Array.from({ length: 1_001 }, (_, idx) => makeId('d0aa0000', idx));
    await insertParentsAndChildren(
      targetIds.map((id, idx) => buildParentRow(id, targetScope, idx)),
      1
    );
    let noiseSeq = 0;
    const insertNoise = async (count: number) => {
      const rows = Array.from({ length: count }, () => {
        const idx = noiseSeq++;
        // 混入同团队+知识库但不同集合的噪声及完全独立租户噪声，验证完整条件与单集合条件均不走全表扫。
        const scope =
          idx % 4 === 0
            ? { teamId, datasetId, collectionId: createEntityId() }
            : {
                teamId: createEntityId(),
                datasetId: createEntityId(),
                collectionId: createEntityId()
              };
        return buildParentRow(makeId('d0bb0000', idx), scope, idx);
      });
      await insertParentsAndChildren(rows, 1);
    };
    await insertNoise(2_002);
    await analyzeBoth();

    await assertDeleteScope({
      label: 'large 3003 collectionId',
      scope: { collectionId },
      expectedDeleted: 1_001,
      expectedParentIndex: /fg_dd_col_id/i,
      expectedChildIndex: /fg_ddi_col_id/i,
      expectedParentTotal: 3_003,
      expectedChildTotal: 3_003
    });
    await assertDeleteScope({
      label: 'large 3003 full scope',
      scope: { teamId, datasetId, collectionId },
      expectedDeleted: 1_001,
      expectedParentIndex: /fg_dd_ds_col_id/i,
      expectedChildIndex: /fg_ddi_scope_doc_vec/i,
      expectedParentTotal: 3_003,
      expectedChildTotal: 3_003
    });

    await insertNoise(8_000);
    await analyzeBoth();

    await assertDeleteScope({
      label: 'large 11003 collectionId',
      scope: { collectionId },
      expectedDeleted: 1_001,
      expectedParentIndex: /fg_dd_col_id/i,
      expectedChildIndex: /fg_ddi_col_id/i,
      expectedParentTotal: 11_003,
      expectedChildTotal: 11_003
    });
    await assertDeleteScope({
      label: 'large 11003 full scope',
      scope: { teamId, datasetId, collectionId },
      expectedDeleted: 1_001,
      expectedParentIndex: /fg_dd_ds_col_id/i,
      expectedChildIndex: /fg_ddi_scope_doc_vec/i,
      expectedParentTotal: 11_003,
      expectedChildTotal: 11_003
    });
  }, 240_000);

  // 放在共享 runtime 用例之后，避免 harness.close() 提前清空后续依赖 ctx 的默认 runtime。
  it('maps Mongo matchedCount=1 with modifiedCount=0 to 1 in replaceCustomIndex', async () => {
    if (ctx.dialect !== 'mongo') return;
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
});
