import { sql } from 'kysely';
import type { Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbRecordCorruptedError,
  DbConfigurationError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  createContractBackends,
  withOceanBaseNoBackslashEscapesInTx,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import type { DbSession } from '@fastgpt/dal/db/types';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import {
  datasetParseChunkMongoCollection,
  type DatasetParseChunkMongoDoc
} from '../../../../db/repos/datasetParseChunk/mongo/schema';
import {
  DATASET_PARSE_CHUNK_OCEANBASE_DDL,
  DatasetParseChunkTableName,
  type DatasetParseChunkDatabase
} from '../../../../db/repos/datasetParseChunk/oceanbase/table';
import { datasetQaTrainingMongoCollection } from '../../../../db/repos/datasetQaTraining/mongo/schema';
import {
  DATASET_QA_TRAINING_OCEANBASE_DDL,
  DatasetQaTrainingTableName
} from '../../../../db/repos/datasetQaTraining/oceanbase/table';

it('declares ordered promotion index and non-TTL createdAt index with fg_ naming', () => {
  expect(datasetParseChunkMongoCollection.indexes).toEqual([
    {
      key: { teamId: 1, datasetId: 1, collectionId: 1, parseRunId: 1, seq: 1 },
      options: { name: 'fg_dpc_scope_run_seq', background: true }
    },
    {
      key: { createdAt: 1, _id: 1 },
      options: { name: 'fg_dpc_created_at' }
    }
  ]);
});

const backends = createContractBackends({
  mongoCollections: [datasetParseChunkMongoCollection, datasetQaTrainingMongoCollection],
  oceanBaseTables: [DatasetParseChunkTableName, DatasetQaTrainingTableName],
  oceanBaseDdls: [DATASET_PARSE_CHUNK_OCEANBASE_DDL, DATASET_QA_TRAINING_OCEANBASE_DDL]
});

describe.each(backends)('DatasetParseChunkRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports createMany preserving _id/fields, ordered promotion with exact hasMore boundary, and deleteByIds', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const createdAt = new Date();

    const ids = [createEntityId(), createEntityId(), createEntityId()];
    const count = await repo.createMany({
      items: [
        {
          _id: ids[2],
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-a',
          seq: 2,
          q: 'chunk-2',
          chunkIndex: 2,
          indexStatus: DatasetDataIndexStageEnum.auto,
          createdAt
        },
        {
          _id: ids[0],
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-a',
          seq: 0,
          q: 'chunk-0',
          a: 'answer-0',
          metadata: { source: 'csv', page: 1 },
          draftIndexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'custom-idx' }],
          chunkIndex: 0,
          indexStatus: DatasetDataIndexStageEnum.index,
          synonymVersion: 3,
          trainingIndexSize: 512,
          createdAt
        },
        {
          _id: ids[1],
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-a',
          seq: 1,
          q: 'chunk-1',
          chunkIndex: 1,
          indexStatus: DatasetDataIndexStageEnum.index,
          createdAt
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-other',
          seq: 0,
          q: 'other-run',
          chunkIndex: 0,
          indexStatus: DatasetDataIndexStageEnum.index,
          createdAt
        }
      ]
    });
    expect(count).toBe(4);

    // 同一预生成 _id 重复写入必须经 DAL 统一转换为 DbUniqueConflictError
    await expect(
      repo.createMany({
        items: [
          {
            _id: ids[0],
            teamId,
            tmbId,
            datasetId,
            collectionId,
            parseRunId: 'run-a',
            seq: 99,
            q: 'dup',
            indexStatus: DatasetDataIndexStageEnum.index,
            createdAt
          }
        ]
      })
    ).rejects.toThrow(DbUniqueConflictError);
    expect(
      (
        await repo.listBatchForPromotion({
          teamId,
          datasetId,
          collectionId,
          parseRunId: 'run-a',
          limit: 10
        })
      ).items
    ).toHaveLength(3);

    expect(
      await repo.countByParseRun({
        teamId,
        datasetId,
        collectionId,
        parseRunId: 'run-a'
      })
    ).toBe(3);
    expect(
      await repo.countByParseRun({
        teamId,
        datasetId,
        collectionId,
        parseRunId: 'missing-run'
      })
    ).toBe(0);

    // limit=2 with 3 items -> hasMore=true and strictly sorted by seq: 0, 1
    const page1 = await repo.listBatchForPromotion({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'run-a',
      limit: 2
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.items.map((item) => item._id)).toEqual([ids[0], ids[1]]);
    expect(page1.items[0]).toMatchObject({
      _id: ids[0],
      q: 'chunk-0',
      a: 'answer-0',
      metadata: { source: 'csv', page: 1 },
      draftIndexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'custom-idx' }],
      chunkIndex: 0,
      indexStatus: DatasetDataIndexStageEnum.index,
      synonymVersion: 3,
      trainingIndexSize: 512
    });

    // deleteByIds scoped to parseRunId must not touch run-other
    const deleted1 = await repo.deleteByIds({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'run-a',
      ids: [ids[0], ids[1]]
    });
    expect(deleted1).toBe(2);
    expect(
      await repo.countByParseRun({
        teamId,
        datasetId,
        collectionId,
        parseRunId: 'run-a'
      })
    ).toBe(1);

    // Remaining 1 item with limit=1 -> exact boundary hasMore=false
    const page2 = await repo.listBatchForPromotion({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'run-a',
      limit: 1
    });
    expect(page2.hasMore).toBe(false);
    expect(page2.items.map((item) => item._id)).toEqual([ids[2]]);
    expect(page2.items[0].indexStatus).toBe(DatasetDataIndexStageEnum.auto);

    expect(
      (
        await repo.listBatchForPromotion({
          teamId,
          datasetId,
          collectionId,
          parseRunId: 'run-other',
          limit: 10
        })
      ).items
    ).toHaveLength(1);
  });

  it('round-trips systemPageRange through createMany and listBatchForPromotion', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const createdAt = new Date();

    const count = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-page-range',
          seq: 0,
          q: 'paged chunk',
          chunkIndex: 0,
          indexStatus: DatasetDataIndexStageEnum.auto,
          systemPageRange: { pageStart: 2, pageEnd: 3 },
          createdAt
        }
      ]
    });
    expect(count).toBe(1);

    const page = await repo.listBatchForPromotion({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'run-page-range',
      limit: 10
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.systemPageRange).toEqual({ pageStart: 2, pageEnd: 3 });
  });

  it('supports paginated deleteBatchByParseRun and scoped deleteBatchByScope without wiping on empty scope', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetA = createEntityId();
    const datasetB = createEntityId();
    const colA = createEntityId();
    const colB = createEntityId();
    const createdAt = new Date();

    await repo.createMany({
      items: [
        ...Array.from({ length: 5 }, (_, seq) => ({
          teamId,
          tmbId,
          datasetId: datasetA,
          collectionId: colA,
          parseRunId: 'run-clean',
          seq,
          q: `clean-${seq}`,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt
        })),
        {
          teamId,
          tmbId,
          datasetId: datasetA,
          collectionId: colA,
          parseRunId: 'run-keep',
          seq: 0,
          q: 'keep',
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt
        },
        {
          teamId,
          tmbId,
          datasetId: datasetB,
          collectionId: colB,
          parseRunId: 'run-other-ds',
          seq: 0,
          q: 'other-ds',
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt
        }
      ]
    });

    // Paginated delete by parseRunId respects limit=2
    expect(
      await repo.deleteBatchByParseRun({
        teamId,
        datasetId: datasetA,
        collectionId: colA,
        parseRunId: 'run-clean',
        limit: 2
      })
    ).toBe(2);
    expect(
      (
        await repo.listBatchForPromotion({
          teamId,
          datasetId: datasetA,
          collectionId: colA,
          parseRunId: 'run-clean',
          limit: 10
        })
      ).items
    ).toHaveLength(3);

    // Empty scope must fail closed (delete 0 rows)
    expect(await repo.deleteBatchByScope({ scope: {} })).toBe(0);

    // Delete collection A scope deletes remaining run-clean + run-keep, preserves datasetB
    expect(
      await repo.deleteBatchByScope({
        scope: { teamId, datasetIds: [datasetA], collectionIds: [colA] },
        limit: 10
      })
    ).toBe(4);
    expect(
      (
        await repo.listBatchForPromotion({
          teamId,
          datasetId: datasetA,
          collectionId: colA,
          parseRunId: 'run-keep',
          limit: 10
        })
      ).items
    ).toHaveLength(0);
    expect(
      (
        await repo.listBatchForPromotion({
          teamId,
          datasetId: datasetB,
          collectionId: colB,
          parseRunId: 'run-other-ds',
          limit: 10
        })
      ).items
    ).toHaveLength(1);
  });

  it('fails strictly on corrupted rows during promotion and finds expired batches excluding protected runs', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const oldDate = new Date(Date.now() - 48 * 3600_000);
    const midDate = new Date(Date.now() - 36 * 3600_000);
    const freshDate = new Date();
    const corruptedId = createEntityId();

    await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-old-committed',
          seq: 0,
          q: 'old-committed',
          indexStatus: DatasetDataIndexStageEnum.index,
          createdAt: oldDate
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-old-orphan',
          seq: 0,
          q: 'old-orphan',
          indexStatus: DatasetDataIndexStageEnum.index,
          createdAt: midDate
        },
        {
          _id: corruptedId,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'run-fresh',
          seq: 0,
          q: 'fresh-row',
          indexStatus: DatasetDataIndexStageEnum.index,
          createdAt: freshDate
        }
      ]
    });

    const cutoff = new Date(Date.now() - 24 * 3600_000);
    const firstScope = await repo.findExpiredBatchScope({ before: cutoff });
    expect(firstScope).toEqual({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'run-old-committed',
      cursor: {
        createdAt: oldDate,
        id: expect.any(String)
      }
    });
    const secondScope = await repo.findExpiredBatchScope({
      before: cutoff,
      excludeParseRunIds: ['run-old-committed']
    });
    expect(secondScope).toEqual({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'run-old-orphan',
      cursor: {
        createdAt: midDate,
        id: expect.any(String)
      }
    });
    // 按 (createdAt, _id) 键集游标继续向后扫描，可直接越过前序受保护批次，无需依赖超长 excludeParseRunIds
    expect(
      await repo.findExpiredBatchScope({
        before: cutoff,
        after: firstScope!.cursor
      })
    ).toEqual(secondScope);
    expect(
      await repo.findExpiredBatchScope({
        before: cutoff,
        after: secondScope!.cursor
      })
    ).toBeNull();
    expect(
      await repo.findExpiredBatchScope({
        before: cutoff,
        excludeParseRunIds: ['run-old-committed', 'run-old-orphan']
      })
    ).toBeNull();

    // 破坏暂存行枚举状态后，listBatchForPromotion 必须逐行严格报错，禁止 Warn & Skip 静默丢弃
    if (ctx.dialect === 'oceanbase') {
      await getOceanBaseExecutor<DatasetParseChunkDatabase>({ datasource: 'main' })
        .updateTable(DatasetParseChunkTableName)
        .set({ index_status: 'corrupted_status' })
        .where('_id', '=', corruptedId)
        .execute();
    } else {
      const model = getDbRuntime('mongo').bindMongoModel<
        DatasetParseChunkMongoDoc,
        Model<DatasetParseChunkMongoDoc>
      >(datasetParseChunkMongoCollection);
      await model.collection.updateOne(
        { parseRunId: 'run-fresh' },
        { $set: { indexStatus: 'corrupted_status' } }
      );
    }
    await expect(
      repo.listBatchForPromotion({
        teamId,
        datasetId,
        collectionId,
        parseRunId: 'run-fresh',
        limit: 10
      })
    ).rejects.toThrow(DbRecordCorruptedError);
  });

  it('supports target=qa without indexStatus, enforces indexStatus for target=data, preserves trainingRunId, and honors maxBytes pagination', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const oldDate = new Date(Date.now() - 48 * 3600_000);

    // target=data 缺少 indexStatus 必须在写入边界被 Zod 拒绝
    await expect(
      repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            collectionId,
            parseRunId: 'invalid-data-run',
            target: 'data',
            seq: 0,
            q: 'missing status',
            createdAt: oldDate
          }
        ]
      })
    ).rejects.toThrow(/indexStatus/);

    // target=qa 无需 indexStatus，并保留 trainingRunId 供孤儿巡检识别在途批次
    const oversizedText = 'C'.repeat(80 * 1024);
    const qaInserted = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'qa-run-bytes',
          trainingRunId: 'worker-run-42',
          target: 'qa',
          seq: 0,
          q: 'A'.repeat(2000),
          chunkIndex: 0,
          createdAt: oldDate
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'qa-run-bytes',
          trainingRunId: 'worker-run-42',
          target: 'qa',
          seq: 1,
          q: 'B'.repeat(2000),
          chunkIndex: 1,
          createdAt: oldDate
        },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          parseRunId: 'qa-run-bytes',
          trainingRunId: 'worker-run-42',
          target: 'qa',
          seq: 2,
          q: oversizedText,
          chunkIndex: 2,
          createdAt: oldDate
        }
      ]
    });
    expect(qaInserted).toBe(3);

    const expired = await repo.findExpiredBatchScope({
      before: new Date(Date.now() - 24 * 3600_000)
    });
    expect(expired).toMatchObject({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'qa-run-bytes',
      trainingRunId: 'worker-run-42'
    });

    // maxBytes=3000：第 1 条约 2256B，第 2 条会超预算，因此仅取 1 条且 hasMore=true
    const page1 = await repo.listBatchForPromotion({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'qa-run-bytes',
      limit: 10,
      maxBytes: 3000
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]).toMatchObject({
      target: 'qa',
      trainingRunId: 'worker-run-42',
      seq: 0
    });
    expect(page1.items[0].indexStatus).toBeUndefined();
    expect(page1.hasMore).toBe(true);

    await repo.deleteByIds({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'qa-run-bytes',
      ids: [page1.items[0]._id]
    });

    // maxBytes=5000：第 2 条约 2256B，第 3 条为 80 KiB 会超预算 -> 先出第 2 条 (hasMore=true)，再出超单页预算的第 3 条（至少出 1 条，hasMore=false）
    const page2 = await repo.listBatchForPromotion({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'qa-run-bytes',
      limit: 10,
      maxBytes: 5000
    });
    expect(page2.items.map((item) => item.seq)).toEqual([1]);
    expect(page2.hasMore).toBe(true);

    await repo.deleteByIds({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'qa-run-bytes',
      ids: [page2.items[0]._id]
    });

    const page3 = await repo.listBatchForPromotion({
      teamId,
      datasetId,
      collectionId,
      parseRunId: 'qa-run-bytes',
      limit: 10,
      maxBytes: 5000
    });
    expect(page3.items.map((item) => item.seq)).toEqual([2]);
    expect(page3.items[0].q).toBe(oversizedText);
    expect(page3.hasMore).toBe(false);
  });

  it.runIf(backend.name === 'mongo')('bounds Mongo wire reads under maxBytes', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const parseRunId = 'qa-bounded-wire-read';
    const createdAt = new Date();
    const payload64KiB = 'Q'.repeat(65_536);

    const inserted = await repo.createMany({
      items: Array.from({ length: 501 }, (_, seq) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        parseRunId,
        target: 'qa' as const,
        seq,
        q: payload64KiB,
        chunkIndex: seq,
        createdAt
      }))
    });
    expect(inserted).toBe(501);

    const model = getDbRuntime('mongo').bindMongoModel<
      DatasetParseChunkMongoDoc,
      Model<DatasetParseChunkMongoDoc>
    >(datasetParseChunkMongoCollection);
    const origFind = model.collection.find.bind(model.collection);
    let capturedBatchSize: number | undefined;
    let pulledCount = 0;
    let bufferedAtClose = -1;
    let cursorClosed = false;

    const findSpy = vi.spyOn(model.collection, 'find').mockImplementation(((
      filter: unknown,
      options?: { batchSize?: number }
    ) => {
      capturedBatchSize = options?.batchSize;
      const cursor = origFind(filter as Record<string, unknown>, options);
      const origNext = cursor.next.bind(cursor);
      const origClose = cursor.close.bind(cursor);
      cursor.next = async () => {
        const doc = await origNext();
        if (doc !== null) pulledCount += 1;
        return doc;
      };
      cursor.close = async () => {
        if (!cursorClosed) {
          cursorClosed = true;
          bufferedAtClose = cursor.bufferedCount();
        }
        return origClose();
      };
      return cursor;
    }) as typeof model.collection.find);

    try {
      const page = await repo.listBatchForPromotion({
        teamId,
        datasetId,
        collectionId,
        parseRunId,
        limit: 500,
        maxBytes: 4 * 1024 * 1024
      });

      // 每条 65,536 + 256 = 65,792 字节，4 MiB（4,194,304 字节）预算容纳 63 条 + 1 条溢出探测 = 64 条
      expect(page.items).toHaveLength(63);
      expect(page.items[0].seq).toBe(0);
      expect(page.items[62].seq).toBe(62);
      expect(page.hasMore).toBe(true);
      expect(capturedBatchSize).toBe(32);
      expect(cursorClosed).toBe(true);
      expect(pulledCount).toBe(64);
      // 实际从 MongoDB 拉取总量（已消费 + 关闭时剩余缓冲）严格等于 2 个 32 条批次（64 条），而非整页 501 条
      expect(pulledCount + bufferedAtClose).toBe(64);
    } finally {
      findSpy.mockRestore();
    }
  });
  it('rejects a foreign session before short-circuiting invalid scopes and empty inputs', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const managed = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const invalid = { teamId: '', datasetId: '', collectionId: '', parseRunId: '' };
    const tx = managed.session;
    try {
      for (const run of [
        () => repo.createMany({ items: [], tx }),
        () => repo.listBatchForPromotion({ ...invalid, limit: 1, tx }),
        () => repo.countByParseRun({ ...invalid, tx }),
        () => repo.deleteByIds({ ...invalid, ids: [], tx }),
        () => repo.deleteBatchByParseRun({ ...invalid, tx }),
        () => repo.deleteBatchByScope({ scope: {}, tx }),
        () =>
          repo.findExpiredBatchScope({
            before: new Date(),
            after: { createdAt: new Date(), id: '' },
            tx
          })
      ])
        await expect(run()).rejects.toThrow(DbConfigurationError);
    } finally {
      managed.dispose();
    }
    expect(await repo.createMany({ items: [] })).toBe(0);
    expect(await repo.countByParseRun(invalid)).toBe(0);
    expect(await repo.listBatchForPromotion({ ...invalid, limit: 1 })).toEqual({
      items: [],
      hasMore: false
    });
    expect(await repo.deleteBatchByParseRun(invalid)).toBe(0);
    expect(await repo.deleteByIds({ ...invalid, ids: [] })).toBe(0);
    expect(
      await repo.findExpiredBatchScope({
        before: new Date(),
        after: { createdAt: new Date(), id: 'bad' }
      })
    ).toBeNull();
  });

  it('isolates exact run keys and rolls back promotion with the target repositories', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const scope = {
      teamId: createEntityId(),
      datasetId: createEntityId(),
      collectionId: createEntityId(),
      parseRunId: "批次\\'😀"
    };
    const createdAt = new Date('2026-01-01T00:00:00.123Z');
    const item = {
      ...scope,
      tmbId: createEntityId(),
      target: 'qa' as const,
      seq: 0,
      createdAt,
      q: "问\\答'😀",
      metadata: { path: 'a\\b' },
      draftIndexes: [{ text: 'i\\1' }]
    };
    const id = createEntityId();
    const qa = injectRepo(DatasetQaTrainingRepoToken);
    await repo.createMany({ items: [{ ...item, _id: id }] });
    const run = async (tx: DbSession) => {
      await repo.createMany({
        items: [{ ...item, parseRunId: scope.parseRunId + ' ' }],
        tx
      });
      const page = await repo.listBatchForPromotion({
        ...scope,
        teamId: scope.teamId.toUpperCase(),
        limit: 2,
        maxBytes: 1,
        tx
      });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({
        ...item,
        _id: id,
        draftIndexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'i\\1' }]
      });
      expect(page.hasMore).toBe(false);
      expect(
        await repo.findExpiredBatchScope({
          before: new Date(createdAt.getTime() + 1),
          excludeParseRunIds: [scope.parseRunId],
          tx
        })
      ).toMatchObject({ parseRunId: scope.parseRunId + ' ' });
      await qa.createMany({ items: [page.items[0]], tx });
      expect(await qa.count({ ...scope, tx })).toBe(1);
      expect(await repo.deleteByIds({ ...scope, ids: [id, id.toUpperCase(), 'bad'], tx })).toBe(1);
      expect(await repo.countByParseRun({ ...scope, tx })).toBe(0);
      throw new Error('rollback promotion');
    };
    await expect(
      runInTransaction(
        async (tx) => {
          if (ctx.dialect === 'oceanbase') {
            return withOceanBaseNoBackslashEscapesInTx({ tx, run: () => run(tx) });
          }
          return run(tx);
        },
        {
          repos: [
            DatasetCollectionRepoToken,
            DatasetParseChunkRepoToken,
            DatasetQaTrainingRepoToken
          ]
        }
      )
    ).rejects.toThrow('rollback promotion');
    expect(await qa.count(scope)).toBe(0);
    expect(await repo.countByParseRun(scope)).toBe(1);
    expect(await repo.countByParseRun({ ...scope, parseRunId: scope.parseRunId + ' ' })).toBe(0);
  });

  it('keeps the ordered insert prefix and bounds deletes across scope and ID partitions', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const scope = {
      teamId: createEntityId(),
      datasetId: createEntityId(),
      collectionId: createEntityId(),
      parseRunId: 'prefix'
    };
    const item = {
      ...scope,
      tmbId: createEntityId(),
      seq: 0,
      createdAt: new Date(),
      target: 'qa' as const
    };
    const id = createEntityId();
    await expect(
      repo.createMany({ items: [{ ...item, _id: id }, { ...item, _id: id }, item] })
    ).rejects.toThrow(DbUniqueConflictError);
    expect(await repo.countByParseRun(scope)).toBe(1);
    const noise = Array.from({ length: 750 }, () => createEntityId());
    expect(await repo.deleteBatchByScope({ scope: { ...scope, datasetIds: noise } })).toBe(0);
    expect(await repo.deleteBatchByScope({ scope: { collectionIds: [] } })).toBe(0);
    expect(await repo.deleteByIds({ ...scope, ids: [...noise, id] })).toBe(1);
    await repo.createMany({
      items: [item, { ...item, datasetId: noise[0], collectionId: noise[0] }]
    });
    const multi = {
      teamId: scope.teamId,
      datasetIds: [...noise, scope.datasetId],
      collectionIds: [...noise, scope.collectionId]
    };
    expect(await repo.deleteBatchByScope({ scope: multi, limit: 1 })).toBe(1);
    expect(await repo.deleteBatchByScope({ scope: multi, limit: 1 })).toBe(1);
  });

  it.runIf(backend.name === 'oceanbase')(
    'uses indexed promotion, count, orphan scans and bounded deletes (EXPLAIN)',
    async () => {
      const repo = injectRepo(DatasetParseChunkRepoToken);
      const db = getOceanBaseExecutor<DatasetParseChunkDatabase>({ datasource: 'main' });
      const scope = {
        teamId: createEntityId(),
        datasetId: createEntityId(),
        collectionId: createEntityId(),
        parseRunId: 'target'
      };
      const item = {
        ...scope,
        tmbId: createEntityId(),
        target: 'qa' as const,
        createdAt: new Date('2025-02-01T00:00:00.123Z')
      };
      const target = Array.from({ length: 35 }, (_, seq) => ({
        ...item,
        _id: createEntityId(),
        seq
      }));
      const otherDatasetId = createEntityId();
      await repo.createMany({
        items: [
          ...target,
          {
            ...item,
            datasetId: otherDatasetId,
            collectionId: createEntityId(),
            seq: 0,
            createdAt: new Date(item.createdAt.getTime() + 3000)
          },
          ...Array.from({ length: 800 }, (_, seq) => ({
            ...item,
            seq,
            teamId: seq % 2 ? scope.teamId : createEntityId(),
            datasetId: createEntityId(),
            collectionId: createEntityId(),
            parseRunId: 'noise-' + seq,
            createdAt: new Date(item.createdAt.getTime() + 1000 * (seq + 1))
          }))
        ]
      });
      // 排除键跨过单条 SQL 的绑定预算，且同一排除批次占满首个扫描页。
      expect(
        await repo.findExpiredBatchScope({
          before: new Date(item.createdAt.getTime() + 2000),
          excludeParseRunIds: [
            ...Array.from({ length: 1500 }, (_, i) => String(i)),
            scope.parseRunId
          ]
        })
      ).toMatchObject({ parseRunId: 'noise-0' });
      await sql`ANALYZE TABLE dataset_parse_chunks`.execute(db);
      const { captureNonTx, explainQueries } = createOceanBaseExplainCapture({
        executor: db,
        repoToken: DatasetParseChunkRepoToken
      });
      const captured = await captureNonTx(async () => {
        const page = await repo.listBatchForPromotion({ ...scope, maxBytes: 1_000_000, limit: 34 });
        expect(page.items.map((row) => row.seq)).toEqual(target.slice(0, 34).map((row) => row.seq));
        expect(page.hasMore).toBe(true);
        expect(await repo.countByParseRun(scope)).toBe(35);
        const before = new Date(item.createdAt.getTime() + 1);
        const first = await repo.findExpiredBatchScope({ before });
        expect(first?.parseRunId).toBe(scope.parseRunId);
        const next = await repo.findExpiredBatchScope({
          before,
          after: first?.cursor,
          excludeParseRunIds: ['target ']
        });
        expect(next?.parseRunId).toBe(scope.parseRunId);
        expect(next?.cursor.id).not.toBe(first?.cursor.id);
        expect(await repo.deleteByIds({ ...scope, ids: [target[0]._id] })).toBe(1);
        expect(await repo.deleteBatchByParseRun({ ...scope, limit: 2 })).toBe(2);
        expect(
          await repo.deleteBatchByScope({ scope: { datasetId: scope.datasetId }, limit: 2 })
        ).toBe(2);
        expect(
          await repo.deleteBatchByScope({ scope: { collectionId: scope.collectionId }, limit: 2 })
        ).toBe(2);
        expect(
          await repo.deleteBatchByScope({
            scope: {
              teamId: scope.teamId,
              datasetIds: [scope.datasetId],
              collectionIds: [scope.collectionId, createEntityId()]
            },
            limit: 500
          })
        ).toBe(28);
        expect(
          await repo.deleteBatchByScope({
            scope: { teamId: scope.teamId, datasetIds: [otherDatasetId] },
            limit: 1000
          })
        ).toBe(1);
      });
      const scan = (label: string, index: string) => ({
        sqlPrefix: 'select' as const,
        label,
        scans: [{ table: DatasetParseChunkTableName, index }]
      });
      const remove = (label: string, index: string) => ({
        ...scan(label, index),
        sqlPrefix: 'delete' as const
      });
      await assertOceanBaseExplainEntries({
        captured,
        explainQueries,
        label: 'datasetParseChunk',
        rules: [
          scan('promotion', 'fg_dpc_scope_run_seq'),
          scan('promotion continuation', 'fg_dpc_scope_run_seq'),
          scan('count', 'fg_dpc_scope_run_seq'),
          scan('expired', 'fg_dpc_created_at'),
          scan('expired continuation', 'fg_dpc_created_at'),
          remove('delete selected IDs', 'PRIMARY'),
          remove('cleanup run', 'fg_dpc_scope_run_seq'),
          remove('cleanup dataset', 'fg_dpc_dataset_collection'),
          remove('cleanup collection', 'fg_dpc_collection'),
          remove('cleanup team collections', 'fg_dpc_scope_run_seq'),
          remove('cleanup team dataset', 'fg_dpc_scope_run_seq')
        ]
      });
    }
  );
});
