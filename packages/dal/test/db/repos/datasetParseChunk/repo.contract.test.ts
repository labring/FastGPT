import type { Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import {
  datasetParseChunkMongoCollection,
  type DatasetParseChunkMongoDoc
} from '../../../../db/repos/datasetParseChunk/mongo/schema';

describe('DatasetParseChunkRepository Phase 1A OceanBase fail-closed guardrail', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('throws DbConfigurationError when pure OceanBase runtime has no fallbackMongo', async () => {
    const repo = injectRepo(DatasetParseChunkRepoToken);
    const id = createEntityId();
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.createMany({ items: [] }),
        () =>
          repo.listBatchForPromotion({
            teamId: id,
            datasetId: id,
            collectionId: id,
            parseRunId: 'run-1',
            limit: 10
          }),
        () =>
          repo.deleteByIds({
            teamId: id,
            datasetId: id,
            collectionId: id,
            parseRunId: 'run-1',
            ids: [id]
          }),
        () =>
          repo.deleteBatchByParseRun({
            teamId: id,
            datasetId: id,
            collectionId: id,
            parseRunId: 'run-1'
          }),
        () => repo.deleteBatchByScope({ scope: { teamId: id, collectionId: id } }),
        () => repo.findExpiredBatchScope({ before: new Date() })
      ],
      expectedMessagePattern: /DatasetParseChunkRepository/
    });
  });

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

  it('routes to fallbackMongo in hybrid OceanBase mode and rejects OceanBase tx even on empty/invalid inputs', async () => {
    await runPhase1AHybridVerification({
      collections: [datasetParseChunkMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(DatasetParseChunkRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const datasetId = createEntityId();
        const collectionId = createEntityId();
        const createdAt = new Date();

        const inserted = await runInTransaction(
          async (mongoTx) =>
            repo.createMany({
              items: [
                {
                  teamId,
                  tmbId,
                  datasetId,
                  collectionId,
                  parseRunId: 'hybrid-run',
                  seq: 0,
                  q: 'hybrid-chunk',
                  indexStatus: DatasetDataIndexStageEnum.index,
                  createdAt
                }
              ],
              tx: mongoTx
            }),
          { repos: [DatasetParseChunkRepoToken] }
        );
        expect(inserted).toBe(1);
        expect(getOceanBaseTxCalls()).toBe(0);

        await assertRejectsOceanBaseTx((obTx) => repo.createMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByIds({
            teamId: 'invalid',
            datasetId,
            collectionId,
            parseRunId: 'hybrid-run',
            ids: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteBatchByParseRun({
            teamId: 'invalid',
            datasetId,
            collectionId,
            parseRunId: 'hybrid-run',
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.deleteBatchByScope({ scope: {}, tx: obTx }));
      }
    });
  });
});

const backends = createContractBackends({
  mongoCollections: [datasetParseChunkMongoCollection]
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
    const model = getDbRuntime('mongo').bindMongoModel<
      DatasetParseChunkMongoDoc,
      Model<DatasetParseChunkMongoDoc>
    >(datasetParseChunkMongoCollection);
    await model.collection.updateOne(
      { parseRunId: 'run-fresh' },
      { $set: { indexStatus: 'corrupted_status' } }
    );
    await expect(
      repo.listBatchForPromotion({
        teamId,
        datasetId,
        collectionId,
        parseRunId: 'run-fresh',
        limit: 10
      })
    ).rejects.toThrow();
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
          q: 'C'.repeat(6000),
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

    // maxBytes=5000：第 2 条约 2256B，第 3 条约 6256B 会超预算 -> 先出第 2 条 (hasMore=true)，再出超单页预算的第 3 条（至少出 1 条，hasMore=false）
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
    expect(page3.hasMore).toBe(false);
  });

  it('bounds Mongo wire reads with a small-batch cursor when maxBytes cuts off large QA chunks early', async () => {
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
});
