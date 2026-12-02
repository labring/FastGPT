import fs from 'node:fs';
import path from 'node:path';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import type { CreateDatasetSynonymMappingWriteInput } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetSynonymMappingCollectionName,
  datasetSynonymMappingMongoCollection
} from '../../../../db/repos/datasetSynonymMapping/mongo/schema';

const READ_PROJECTION_KEYS = [
  '_id',
  'logicalMappingId',
  'teamId',
  'datasetId',
  'synonymFileId',
  'fileVersion',
  'standardizedTerm',
  'normalizedStandardizedTerm',
  'synonymTerms',
  'normalizedSynonymTerms',
  'allTerms',
  'fingerprint',
  'createTime',
  'updateTime'
].sort();

const getReadPreferenceMode = (readPreference: unknown): unknown => {
  if (typeof readPreference === 'string') {
    return readPreference;
  }
  if (readPreference !== null && typeof readPreference === 'object' && 'mode' in readPreference) {
    return readPreference.mode;
  }
  return undefined;
};

const makeMappingItem = ({
  teamId,
  datasetId,
  synonymFileId,
  fileVersion,
  index,
  logicalMappingId,
  standardizedTerm,
  synonymTerms
}: {
  teamId: string;
  datasetId: string;
  synonymFileId: string;
  fileVersion: number;
  index: number;
  logicalMappingId?: string;
  standardizedTerm?: string;
  synonymTerms?: string[];
}): CreateDatasetSynonymMappingWriteInput => {
  const std = standardizedTerm ?? `Term_${String(index).padStart(4, '0')}`;
  const syns = synonymTerms ?? [`Alias_${index}`];
  return {
    ...(logicalMappingId !== undefined ? { logicalMappingId } : {}),
    teamId,
    datasetId,
    synonymFileId,
    fileVersion,
    standardizedTerm: std,
    normalizedStandardizedTerm: std.toLowerCase(),
    synonymTerms: syns,
    normalizedSynonymTerms: syns.map((item) => item.toLowerCase()),
    allTerms: [std, ...syns].join(' '),
    fingerprint: `fp-${fileVersion}-${index}`
  };
};

describe('DatasetSynonymMappingRepository Phase 1A dialect, schema purity & index guards', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/datasetSynonymMapping/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(/from\s+['"](mongoose|mongodb|kysely|mysql2)/);
    expect(source).not.toContain('Schema.Types.ObjectId');
  });

  it('fails closed in pure OceanBase dialect without fallbackMongo', async () => {
    await assertPhase1APureOceanBaseFailClosed({
      expectedMessagePattern: /DatasetSynonymMappingRepo|Phase 1A|not yet implemented/i,
      invocations: [
        () => DatasetSynonymMappingRepoToken.resolveFactory('oceanbase'),
        () =>
          injectRepo(DatasetSynonymMappingRepoToken).listByVersion({
            teamId: createEntityId(),
            datasetId: createEntityId(),
            fileVersion: 1
          }),
        () =>
          injectRepo(DatasetSynonymMappingRepoToken).createMany({
            items: [
              makeMappingItem({
                teamId: createEntityId(),
                datasetId: createEntityId(),
                synonymFileId: createEntityId(),
                fileVersion: 1,
                index: 1
              })
            ]
          })
      ]
    });
  });

  it('supports hybrid OceanBase + fallbackMongo reads/writes and rejects cross-dialect sessions', async () => {
    const obTxRunner = vi.fn(
      async ({ execute }: { execute: (nativeTx: unknown) => Promise<unknown> }) =>
        execute({ obTx: 'mock' })
    );
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [datasetSynonymMappingMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    try {
      const repo = injectRepo(DatasetSynonymMappingRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const synonymFileId = createEntityId();

      const inserted = await repo.createMany({
        items: [
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 1
          })
        ]
      });
      expect(inserted).toHaveLength(1);

      const pageInMongoTx = await runInTransaction(
        async (mongoTx) =>
          repo.searchPage({
            teamId,
            datasetId,
            fileVersion: 1,
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      );
      expect(pageInMongoTx.total).toBe(1);

      await expect(
        runInTransaction(
          async (obTx) => repo.listByVersion({ teamId, datasetId, fileVersion: 1, tx: obTx }),
          { dialect: 'oceanbase' }
        )
      ).rejects.toThrow(DbConfigurationError);
      expect(obTxRunner).toHaveBeenCalledTimes(1);
    } finally {
      await harness.close();
    }
  });

  it('upgrades all 4 legacy unnamed MongoDB indexes with zero missingIndexes and zero optionDriftWarnings', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({
      collections: [datasetSynonymMappingMongoCollection]
    });

    try {
      const collection = harness.client.connection.db!.collection(
        DatasetSynonymMappingCollectionName
      );
      await collection.dropIndexes().catch(() => undefined);
      await collection.createIndex(
        { teamId: 1, datasetId: 1, fileVersion: 1, normalizedStandardizedTerm: 1 },
        { unique: true }
      );
      await collection.createIndex(
        { teamId: 1, datasetId: 1, fileVersion: 1, logicalMappingId: 1 },
        { unique: true }
      );
      await collection.createIndex({ teamId: 1, datasetId: 1, fileVersion: 1 });
      await collection.createIndex({ teamId: 1, synonymFileId: 1 });

      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [datasetSynonymMappingMongoCollection]
      });
      expect(syncReport.created).toEqual([]);
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.skippedExisting).toHaveLength(4);

      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: [datasetSynonymMappingMongoCollection]
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('enforces explicit projections, primary/replica read preferences, and IXSCAN explain plans without COLLSCAN or SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetSynonymMappingMongoCollection]
    });

    try {
      const repo = injectRepo(DatasetSynonymMappingRepoToken);
      const model = harness.getModel(datasetSynonymMappingMongoCollection);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const synonymFileId = createEntityId();

      await repo.createMany({
        items: [
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 1,
            standardizedTerm: 'Alpha',
            synonymTerms: ['A1']
          }),
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 2,
            standardizedTerm: 'Beta',
            synonymTerms: ['B1']
          }),
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 2,
            index: 3,
            standardizedTerm: 'Gamma',
            synonymTerms: ['G1']
          })
        ]
      });

      const capturedFinds: Array<{
        projection: unknown;
        readPreference: unknown;
        hasSession: boolean;
        queryClone: ReturnType<typeof model.find>;
      }> = [];
      const capturedCounts: Array<ReturnType<typeof model.countDocuments>> = [];

      const origFind = model.find.bind(model);
      vi.spyOn(model, 'find').mockImplementation((...args: Parameters<typeof model.find>) => {
        const query = origFind(...args);
        const origLean = query.lean.bind(query);
        vi.spyOn(query, 'lean').mockImplementation((...leanArgs: Parameters<typeof query.lean>) => {
          const opts = query.getOptions();
          capturedFinds.push({
            projection: opts.projection ?? query.projection(),
            readPreference: opts.readPreference,
            hasSession: opts.session !== undefined,
            queryClone: query.clone()
          });
          return origLean(...leanArgs);
        });
        return query;
      });

      const origCount = model.countDocuments.bind(model);
      vi.spyOn(model, 'countDocuments').mockImplementation(
        (...args: Parameters<typeof model.countDocuments>) => {
          const query = origCount(...args);
          // 延迟到查询配置完成（包括后续调用 .read('primary')）后再读取 options
          capturedCounts.push(query);
          return query;
        }
      );

      await repo.listByVersion({ teamId, datasetId, fileVersion: 2 });
      await repo.searchPage({ teamId, datasetId, fileVersion: 2 });
      await repo.searchPage({
        teamId,
        datasetId,
        fileVersion: 2,
        search: 'Gamma',
        useReadReplica: true
      });
      await repo.count({ teamId, datasetId, fileVersion: 2 });
      await runInTransaction(async (tx) => {
        await repo.searchPage({
          teamId,
          datasetId,
          fileVersion: 2,
          tx,
          useReadReplica: true
        });
      });

      expect(capturedFinds).toHaveLength(4);
      expect(capturedCounts).toHaveLength(4);

      for (const entry of capturedFinds) {
        const keys =
          entry.projection !== null && typeof entry.projection === 'object'
            ? Object.keys(entry.projection).sort()
            : [];
        expect(keys).toEqual(READ_PROJECTION_KEYS);
      }

      const rawDoc = await harness.client.connection
        .db!.collection(DatasetSynonymMappingCollectionName)
        .findOne({ teamId: new Types.ObjectId(teamId), datasetId: new Types.ObjectId(datasetId) });
      expect(rawDoc).not.toBeNull();
      expect(rawDoc?.logicalMappingId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.datasetId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.synonymFileId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc && '__v' in rawDoc).toBe(false);

      expect(getReadPreferenceMode(capturedFinds[0].readPreference)).toBe('primary');
      expect(getReadPreferenceMode(capturedFinds[1].readPreference)).toBe('primary');
      expect(getReadPreferenceMode(capturedFinds[2].readPreference)).toBe('secondaryPreferred');
      expect(capturedFinds[3].hasSession).toBe(true);
      expect(getReadPreferenceMode(capturedFinds[3].readPreference)).not.toBe('secondaryPreferred');

      expect(getReadPreferenceMode(capturedCounts[0].getOptions().readPreference)).toBe('primary');
      expect(getReadPreferenceMode(capturedCounts[1].getOptions().readPreference)).toBe(
        'secondaryPreferred'
      );
      expect(getReadPreferenceMode(capturedCounts[2].getOptions().readPreference)).toBe('primary');
      expect(capturedCounts[3].getOptions().session).toBeDefined();
      expect(getReadPreferenceMode(capturedCounts[3].getOptions().readPreference)).not.toBe(
        'secondaryPreferred'
      );

      const explainList = inspectMongoExplainResult(
        await capturedFinds[0].queryClone.explain('executionStats')
      );
      expect(explainList.hasCollscan).toBe(false);
      expect(explainList.hasSort).toBe(false);
      expect(
        explainList.usesIndex('teamId_1_datasetId_1_fileVersion_1_normalizedStandardizedTerm_1')
      ).toBe(true);

      const explainSearchNoTerm = inspectMongoExplainResult(
        await capturedFinds[1].queryClone.explain('executionStats')
      );
      expect(explainSearchNoTerm.hasCollscan).toBe(false);
      expect(explainSearchNoTerm.hasSort).toBe(false);
      expect(
        explainSearchNoTerm.usesIndex(
          'teamId_1_datasetId_1_fileVersion_1_normalizedStandardizedTerm_1'
        )
      ).toBe(true);

      const explainSearchWithTerm = inspectMongoExplainResult(
        await capturedFinds[2].queryClone.explain('executionStats')
      );
      expect(explainSearchWithTerm.hasCollscan).toBe(false);
      expect(explainSearchWithTerm.hasSort).toBe(false);
      expect(
        explainSearchWithTerm.usesIndex(
          'teamId_1_datasetId_1_fileVersion_1_normalizedStandardizedTerm_1'
        )
      ).toBe(true);

      // 验证 deleteBelowVersion 过滤条件走前导索引范围扫描，不触发 COLLSCAN
      const deleteScopeExplain = inspectMongoExplainResult(
        await model
          .find({
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            fileVersion: { $lt: 2 }
          })
          .explain('executionStats')
      );
      expect(deleteScopeExplain.hasCollscan).toBe(false);
      expect(
        deleteScopeExplain.usesIndex('teamId_1_datasetId_1_fileVersion_1') ||
          deleteScopeExplain.usesIndex(
            'teamId_1_datasetId_1_fileVersion_1_normalizedStandardizedTerm_1'
          ) ||
          deleteScopeExplain.usesIndex('teamId_1_datasetId_1_fileVersion_1_logicalMappingId_1')
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });
});

const contractBackends = createContractBackends({
  mongoCollections: [datasetSynonymMappingMongoCollection]
});

describe.each(contractBackends)('DatasetSynonymMappingRepository contract ($name)', (backend) => {
  let ctx: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  });

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates, lists sorted by normalizedStandardizedTerm, searches with regex escaping & limit clamping, and deletes by version/dataset scope', async () => {
    const repo = injectRepo(DatasetSynonymMappingRepoToken);
    const teamId = createEntityId().toUpperCase();
    const datasetA = createEntityId().toUpperCase();
    const datasetB = createEntityId().toUpperCase();
    const synonymFileId = createEntityId().toUpperCase();
    const logicalA = createEntityId().toUpperCase();

    const inserted = await repo.createMany({
      items: [
        makeMappingItem({
          teamId,
          datasetId: datasetA,
          synonymFileId,
          fileVersion: 1,
          index: 1,
          standardizedTerm: 'LegacyOld',
          synonymTerms: ['OldAlias']
        }),
        makeMappingItem({
          teamId,
          datasetId: datasetA,
          synonymFileId,
          fileVersion: 2,
          index: 2,
          logicalMappingId: logicalA,
          standardizedTerm: 'Zebra',
          synonymTerms: ['Z1']
        }),
        makeMappingItem({
          teamId,
          datasetId: datasetA,
          synonymFileId,
          fileVersion: 2,
          index: 3,
          standardizedTerm: 'C++(Special).[1]',
          synonymTerms: ['cpp-special']
        }),
        makeMappingItem({
          teamId,
          datasetId: datasetB,
          synonymFileId,
          fileVersion: 2,
          index: 4,
          standardizedTerm: 'OtherDataset',
          synonymTerms: ['OD']
        })
      ]
    });
    expect(inserted).toHaveLength(4);
    expect(inserted[1].logicalMappingId).toBe(logicalA.toLowerCase());
    expect(inserted[2].logicalMappingId).toMatch(/^[a-f0-9]{24}$/);

    // 空列表写入安全返回 []
    await expect(repo.createMany({ items: [] })).resolves.toEqual([]);

    // listByVersion 按 normalizedStandardizedTerm 升序返回
    const listV2 = await repo.listByVersion({
      teamId,
      datasetId: datasetA,
      fileVersion: 2
    });
    expect(listV2.map((item) => item.normalizedStandardizedTerm)).toEqual([
      'c++(special).[1]',
      'zebra'
    ]);

    // 正则特殊字符安全转义且忽略大小写
    const escapedSearch = await repo.searchPage({
      teamId,
      datasetId: datasetA,
      fileVersion: 2,
      search: 'C++(Special)'
    });
    expect(escapedSearch.total).toBe(1);
    expect(escapedSearch.list[0].standardizedTerm).toBe('C++(Special).[1]');

    // 分页 & limit 上限裁剪
    const paged = await repo.searchPage({
      teamId,
      datasetId: datasetA,
      fileVersion: 2,
      offset: -5,
      limit: 999
    });
    expect(paged.total).toBe(2);
    expect(paged.list).toHaveLength(2);

    // count 统计（带 fileVersion 与不带 fileVersion）
    await expect(repo.count({ teamId, datasetId: datasetA })).resolves.toBe(3);
    await expect(repo.count({ teamId, datasetId: datasetA, fileVersion: 2 })).resolves.toBe(2);

    // 非法参数安全返回空 / 0
    await expect(
      repo.listByVersion({ teamId: 'bad', datasetId: datasetA, fileVersion: 2 })
    ).resolves.toEqual([]);
    await expect(repo.searchPage({ teamId, datasetId: datasetA, fileVersion: 0 })).resolves.toEqual(
      { total: 0, list: [] }
    );
    await expect(
      repo.deleteBelowVersion({ teamId, datasetId: datasetA, beforeVersion: 0 })
    ).resolves.toBe(0);

    // deleteBelowVersion 清理 v1，保留 v2
    await expect(
      repo.deleteBelowVersion({ teamId, datasetId: datasetA, beforeVersion: 2 })
    ).resolves.toBe(1);
    await expect(repo.count({ teamId, datasetId: datasetA })).resolves.toBe(2);

    // deleteByDatasets 交集校验
    await expect(
      repo.deleteByDatasets({
        teamId,
        datasetId: datasetA,
        datasetIds: [datasetB]
      })
    ).resolves.toBe(0);

    await expect(
      repo.deleteByDatasets({
        teamId,
        datasetId: datasetA,
        datasetIds: [datasetA, datasetB]
      })
    ).resolves.toBe(2);
    await expect(repo.count({ teamId, datasetId: datasetA })).resolves.toBe(0);
    await expect(repo.count({ teamId, datasetId: datasetB })).resolves.toBe(1);

    await expect(repo.deleteByDatasets({ teamId, datasetIds: [datasetB] })).resolves.toBe(1);
    await expect(repo.count({ teamId, datasetId: datasetB })).resolves.toBe(0);
  });

  it('persists >500 mappings via insertChunked both outside and inside transactions', async () => {
    const repo = injectRepo(DatasetSynonymMappingRepoToken);
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const synonymFileId = createEntityId();

    const nonTxItems = Array.from({ length: 620 }, (_, idx) =>
      makeMappingItem({
        teamId,
        datasetId,
        synonymFileId,
        fileVersion: 1,
        index: idx
      })
    );
    const insertedNonTx = await repo.createMany({ items: nonTxItems });
    expect(insertedNonTx).toHaveLength(620);
    await expect(repo.count({ teamId, datasetId, fileVersion: 1 })).resolves.toBe(620);

    const txItems = Array.from({ length: 550 }, (_, idx) =>
      makeMappingItem({
        teamId,
        datasetId,
        synonymFileId,
        fileVersion: 2,
        index: idx
      })
    );
    const insertedInTx = await runInTransaction(async (tx) => {
      const rows = await repo.createMany({ items: txItems, tx });
      const page = await repo.searchPage({
        teamId,
        datasetId,
        fileVersion: 2,
        offset: 500,
        limit: 50,
        tx
      });
      expect(page.total).toBe(550);
      expect(page.list).toHaveLength(50);
      return rows;
    });

    expect(insertedInTx).toHaveLength(550);
    await expect(repo.count({ teamId, datasetId, fileVersion: 2 })).resolves.toBe(550);
  });

  it('maps duplicate normalizedStandardizedTerm and logicalMappingId conflicts to DbUniqueConflictError', async () => {
    const repo = injectRepo(DatasetSynonymMappingRepoToken);
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const synonymFileId = createEntityId();
    const logicalId = createEntityId();

    await repo.createMany({
      items: [
        makeMappingItem({
          teamId,
          datasetId,
          synonymFileId,
          fileVersion: 1,
          index: 1,
          logicalMappingId: logicalId,
          standardizedTerm: 'FastGPT'
        })
      ]
    });

    // 同版本 normalizedStandardizedTerm 唯一冲突
    await expect(
      repo.createMany({
        items: [
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 2,
            standardizedTerm: 'fastgpt'
          })
        ]
      })
    ).rejects.toThrow(DbUniqueConflictError);

    // 同版本 logicalMappingId 唯一冲突（事务内独立验证）
    await expect(
      runInTransaction(async (tx) => {
        await repo.createMany({
          items: [
            makeMappingItem({
              teamId,
              datasetId,
              synonymFileId,
              fileVersion: 1,
              index: 3,
              logicalMappingId: logicalId,
              standardizedTerm: 'OtherTerm'
            })
          ],
          tx
        });
      })
    ).rejects.toThrow(DbUniqueConflictError);

    // 跨 fileVersion 复用同一 standardizedTerm 与 logicalMappingId 允许写入
    const v2Rows = await repo.createMany({
      items: [
        makeMappingItem({
          teamId,
          datasetId,
          synonymFileId,
          fileVersion: 2,
          index: 4,
          logicalMappingId: logicalId,
          standardizedTerm: 'FastGPT'
        })
      ]
    });
    expect(v2Rows).toHaveLength(1);
  });

  it('warns and skips corrupted list rows while normalizing legacy nullable array fields', async () => {
    const repo = injectRepo(DatasetSynonymMappingRepoToken);
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const synonymFileId = createEntityId();

    await ctx.insertRawRow({
      table: DatasetSynonymMappingCollectionName,
      row: {
        _id: new Types.ObjectId(),
        logicalMappingId: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        synonymFileId: new Types.ObjectId(synonymFileId),
        fileVersion: 1,
        standardizedTerm: 'Alpha',
        normalizedStandardizedTerm: 'alpha',
        synonymTerms: null,
        normalizedSynonymTerms: null,
        allTerms: 'Alpha',
        fingerprint: 'fp-alpha',
        createTime: new Date('2026-01-01T00:00:00.000Z'),
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      }
    });

    await ctx.insertRawRow({
      table: DatasetSynonymMappingCollectionName,
      row: {
        _id: new Types.ObjectId(),
        logicalMappingId: 'not-an-object-id',
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        synonymFileId: new Types.ObjectId(synonymFileId),
        fileVersion: 1,
        standardizedTerm: 'Beta',
        normalizedStandardizedTerm: 'beta',
        synonymTerms: ['B'],
        normalizedSynonymTerms: ['b'],
        allTerms: 'Beta B',
        fingerprint: 'fp-beta',
        createTime: new Date(),
        updateTime: new Date()
      }
    });

    const list = await repo.listByVersion({ teamId, datasetId, fileVersion: 1 });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      standardizedTerm: 'Alpha',
      synonymTerms: [],
      normalizedSynonymTerms: []
    });

    const page = await repo.searchPage({
      teamId,
      datasetId,
      fileVersion: 1
    });
    expect(page.total).toBe(2);
    expect(page.list).toHaveLength(1);
    expect(page.list[0].standardizedTerm).toBe('Alpha');
  });

  it('supports transaction commit/rollback and rejects mismatched DbSession dialect or datasource', async () => {
    const repo = injectRepo(DatasetSynonymMappingRepoToken);
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const synonymFileId = createEntityId();
    const afterCommitSpy = vi.fn();

    await runInTransaction(async (tx) => {
      tx.afterCommit(afterCommitSpy);
      await repo.createMany({
        items: [
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 1
          })
        ],
        tx
      });
      const inTxList = await repo.listByVersion({
        teamId,
        datasetId,
        fileVersion: 1,
        tx,
        useReadReplica: true
      });
      expect(inTxList).toHaveLength(1);
    });

    expect(afterCommitSpy).toHaveBeenCalledTimes(1);
    await expect(repo.count({ teamId, datasetId, fileVersion: 1 })).resolves.toBe(1);

    await expect(
      runInTransaction(async (tx) => {
        await repo.createMany({
          items: [
            makeMappingItem({
              teamId,
              datasetId,
              synonymFileId,
              fileVersion: 2,
              index: 2
            })
          ],
          tx
        });
        throw new Error('rollback mappings');
      })
    ).rejects.toThrow('rollback mappings');

    await expect(repo.count({ teamId, datasetId, fileVersion: 2 })).resolves.toBe(0);

    const wrongDialectTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    }).session;
    await expect(
      repo.listByVersion({ teamId, datasetId, fileVersion: 1, tx: wrongDialectTx })
    ).rejects.toThrow(DbConfigurationError);

    const wrongDatasourceTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: {}
    }).session;
    await expect(
      repo.deleteBelowVersion({
        teamId,
        datasetId,
        beforeVersion: 2,
        tx: wrongDatasourceTx
      })
    ).rejects.toThrow(DbConfigurationError);
  });
});
