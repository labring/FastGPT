import { sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import type { CreateDatasetSynonymMappingWriteInput } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetSynonymMappingCollectionName,
  datasetSynonymMappingMongoCollection
} from '../../../../db/repos/datasetSynonymMapping/mongo/schema';
import {
  DATASET_SYNONYM_MAPPING_OCEANBASE_DDL,
  DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_LMID_KEY,
  DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_TERM_KEY,
  DatasetSynonymMappingTableName,
  type DatasetSynonymMappingDatabase
} from '../../../../db/repos/datasetSynonymMapping/oceanbase/table';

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

describe('DatasetSynonymMappingRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with both fg_ unique keys and MEDIUMTEXT all_terms', () => {
    expect(DATASET_SYNONYM_MAPPING_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `dataset_synonym_mappings`'
    );
    expect(DATASET_SYNONYM_MAPPING_OCEANBASE_DDL).toContain('`all_terms` MEDIUMTEXT NOT NULL');
    expect(DATASET_SYNONYM_MAPPING_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_ds_syn_map_team_ds_ver_term` (`team_id`, `dataset_id`, `file_version`, `normalized_standardized_term`)'
    );
    expect(DATASET_SYNONYM_MAPPING_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_ds_syn_map_team_ds_ver_lmid` (`team_id`, `dataset_id`, `file_version`, `logical_mapping_id`)'
    );
    expect(DATASET_SYNONYM_MAPPING_OCEANBASE_DDL).toContain(
      'KEY `fg_ds_syn_map_team_file` (`team_id`, `synonym_file_id`)'
    );
    expect(DATASET_SYNONYM_MAPPING_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles ESCAPE LIKE searchPage, chunked inserts, distinct unique conflicts, and Warn & Skip without Docker', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const synonymFileId = createEntityId();
    const id1 = createEntityId();
    const lmid1 = createEntityId();
    const corruptId = createEntityId();
    const now = new Date('2026-05-01T00:00:00.000Z');

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into') && q.parameters.includes('dup-term')) {
        throw Object.assign(
          new Error(
            `Duplicate entry 'x' for key '${DatasetSynonymMappingTableName}.${DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_TERM_KEY}'`
          ),
          { code: 'ER_DUP_ENTRY', errno: 1062 }
        );
      }
      if (q.sql.startsWith('insert into') && q.parameters.includes('dup-lmid')) {
        throw Object.assign(
          new Error(
            `Duplicate entry 'x' for key '${DatasetSynonymMappingTableName}.${DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_LMID_KEY}'`
          ),
          { code: 'ER_DUP_ENTRY', errno: 1062 }
        );
      }
      if (q.sql.startsWith('insert into')) {
        const rowCount = q.parameters.length / 14;
        return { rows: [], numAffectedRows: BigInt(rowCount) };
      }
      if (q.sql.includes('count(*) as `total`')) {
        return { rows: [{ total: '2' }] };
      }
      if (q.sql.includes('order by `normalized_standardized_term` asc')) {
        return {
          rows: [
            {
              _id: id1,
              logical_mapping_id: lmid1,
              team_id: teamId,
              dataset_id: datasetId,
              synonym_file_id: synonymFileId,
              file_version: 1,
              standardized_term: 'A!%b_c',
              normalized_standardized_term: 'a!%b_c',
              synonym_terms: null,
              normalized_synonym_terms: null,
              all_terms: 'A!%b_c',
              fingerprint: 'fp-1',
              create_time: now,
              update_time: now
            },
            {
              _id: corruptId,
              logical_mapping_id: 'bad-lmid',
              team_id: teamId,
              dataset_id: datasetId,
              synonym_file_id: synonymFileId,
              file_version: 1,
              standardized_term: 'Bad',
              normalized_standardized_term: 'bad',
              synonym_terms: 'not-array',
              normalized_synonym_terms: '[]',
              all_terms: 'Bad',
              fingerprint: 'fp-bad',
              create_time: now,
              update_time: now
            }
          ]
        };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(DatasetSynonymMappingRepoToken);

    // 空批写入短路零 SQL
    expect(await repo.createMany({ items: [] })).toBe(0);
    expect(queries).toHaveLength(0);

    // CHUNK_SIZE + 1 (501) 分两片写入（500 + 1）
    const chunkItems = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1 }, (_, index) =>
      makeMappingItem({
        teamId,
        datasetId,
        synonymFileId,
        fileVersion: 1,
        index
      })
    );
    expect(await repo.createMany({ items: chunkItems })).toBe(
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1
    );
    expect(queries.filter((entry) => entry.sql.startsWith('insert into'))).toHaveLength(2);

    // searchPage 通配符转义 + Buffer/CONVERT utf8mb4_bin ESCAPE '!' + Warn & Skip
    const page = await repo.searchPage({
      teamId,
      datasetId,
      fileVersion: 1,
      search: 'A!%b_C'
    });
    const listQuery = queries.find((entry) => entry.sql.includes("ESCAPE '!'"));
    expect(listQuery?.sql).toContain(
      "LOWER(`all_terms`) LIKE CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'"
    );
    expect(listQuery?.parameters).toContainEqual(Buffer.from('%a!!!%b!_c%', 'utf8'));
    expect(page.total).toBe(2);
    expect(page.list).toHaveLength(1);
    expect(page.list[0]).toMatchObject({
      _id: id1,
      synonymTerms: [],
      normalizedSynonymTerms: []
    });

    // 区分两条唯一键的 constraint 证据
    const dupTermErr = await repo
      .createMany({
        items: [
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 9001,
            standardizedTerm: 'dup-term'
          })
        ]
      })
      .catch((error: unknown) => error);
    expect(dupTermErr).toBeInstanceOf(DbUniqueConflictError);
    if (dupTermErr instanceof DbUniqueConflictError) {
      expect(dupTermErr.table).toBe(DatasetSynonymMappingTableName);
      expect(dupTermErr.constraint).toBe(DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_TERM_KEY);
    }

    const dupLmidErr = await repo
      .createMany({
        items: [
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 9002,
            standardizedTerm: 'dup-lmid'
          })
        ]
      })
      .catch((error: unknown) => error);
    expect(dupLmidErr).toBeInstanceOf(DbUniqueConflictError);
    if (dupLmidErr instanceof DbUniqueConflictError) {
      expect(dupLmidErr.table).toBe(DatasetSynonymMappingTableName);
      expect(dupLmidErr.constraint).toBe(DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_LMID_KEY);
    }
  });
});

const contractBackends = createContractBackends({
  mongoCollections: [datasetSynonymMappingMongoCollection],
  oceanBaseTables: [DatasetSynonymMappingTableName],
  oceanBaseDdls: [DATASET_SYNONYM_MAPPING_OCEANBASE_DDL]
});

describe.each(contractBackends)(
  'DatasetSynonymMappingRepository dual-engine contract ($name)',
  (backend) => {
    let ctx: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    }, 120_000);

    afterAll(async () => {
      await backend.teardown();
    }, 60_000);

    beforeEach(async () => {
      await ctx.clearAll();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('creates, lists sorted by normalizedStandardizedTerm, searches case-insensitively with escaping & limit clamping, and deletes by version/dataset scope', async () => {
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
            standardizedTerm: 'C++(Special).[1]%_!x',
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
      expect(inserted).toBe(4);

      // 空列表写入安全返回 0
      await expect(repo.createMany({ items: [] })).resolves.toBe(0);

      // listByVersion 按 normalizedStandardizedTerm 升序返回
      const listV2 = await repo.listByVersion({
        teamId,
        datasetId: datasetA,
        fileVersion: 2
      });
      expect(listV2.map((item) => item.normalizedStandardizedTerm)).toEqual([
        'c++(special).[1]%_!x',
        'zebra'
      ]);
      expect(listV2[0].logicalMappingId).toMatch(/^[a-f0-9]{24}$/);
      expect(listV2[1].logicalMappingId).toBe(logicalA.toLowerCase());

      // 正则/SQL LIKE 特殊字符安全转义且忽略大小写
      const escapedSearch = await repo.searchPage({
        teamId,
        datasetId: datasetA,
        fileVersion: 2,
        search: 'c++(SPECIAL)'
      });
      expect(escapedSearch.total).toBe(1);
      expect(escapedSearch.list[0].standardizedTerm).toBe('C++(Special).[1]%_!x');

      // `%` 与 `_` 不得作为 SQL LIKE 通配符误匹配 Zebra
      const percentSearch = await repo.searchPage({
        teamId,
        datasetId: datasetA,
        fileVersion: 2,
        search: '%_!'
      });
      expect(percentSearch.total).toBe(1);
      expect(percentSearch.list[0].standardizedTerm).toBe('C++(Special).[1]%_!x');

      const nonMatchingWildcard = await repo.searchPage({
        teamId,
        datasetId: datasetA,
        fileVersion: 2,
        search: '%'
      });
      expect(nonMatchingWildcard.total).toBe(1);

      const nonMatchingSingleChar = await repo.searchPage({
        teamId,
        datasetId: datasetA,
        fileVersion: 2,
        search: '_'
      });
      expect(nonMatchingSingleChar.total).toBe(1);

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
      await expect(repo.count({ teamId, datasetId: datasetA, fileVersion: 0 })).resolves.toBe(0);

      // 非法参数安全返回空 / 0
      await expect(
        repo.listByVersion({ teamId: 'bad', datasetId: datasetA, fileVersion: 2 })
      ).resolves.toEqual([]);
      await expect(
        repo.searchPage({ teamId, datasetId: datasetA, fileVersion: 0 })
      ).resolves.toEqual({ total: 0, list: [] });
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

    it('persists >CHUNK_SIZE mappings across multiple chunks both outside and inside transactions', async () => {
      const repo = injectRepo(DatasetSynonymMappingRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const synonymFileId = createEntityId();
      // 1001 同步覆盖 OceanBase (500+500+1) 与 MongoDB (1000+1) 跨多片批量写入
      const multiChunkTotal =
        Math.max(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE, MAX_MONGO_INSERT_CHUNK_SIZE) + 1;

      const nonTxItems = Array.from({ length: multiChunkTotal }, (_, idx) =>
        makeMappingItem({
          teamId,
          datasetId,
          synonymFileId,
          fileVersion: 1,
          index: idx
        })
      );
      const insertedNonTx = await repo.createMany({ items: nonTxItems });
      expect(insertedNonTx).toBe(multiChunkTotal);
      await expect(repo.count({ teamId, datasetId, fileVersion: 1 })).resolves.toBe(
        multiChunkTotal
      );

      const txTotal = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 50;
      const txItems = Array.from({ length: txTotal }, (_, idx) =>
        makeMappingItem({
          teamId,
          datasetId,
          synonymFileId,
          fileVersion: 2,
          index: idx
        })
      );
      const insertedInTx = await runInTransaction(async (tx) => {
        const count = await repo.createMany({ items: txItems, tx });
        const page = await repo.searchPage({
          teamId,
          datasetId,
          fileVersion: 2,
          offset: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
          limit: 50,
          tx
        });
        expect(page.total).toBe(txTotal);
        expect(page.list).toHaveLength(50);
        return count;
      });

      expect(insertedInTx).toBe(txTotal);
      await expect(repo.count({ teamId, datasetId, fileVersion: 2 })).resolves.toBe(txTotal);
    });

    it('maps duplicate normalizedStandardizedTerm and logicalMappingId conflicts to DbUniqueConflictError and rolls back chunked tx writes', async () => {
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
      const termConflictErr = await repo
        .createMany({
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
        .catch((error: unknown) => error);
      expect(termConflictErr).toBeInstanceOf(DbUniqueConflictError);
      if (ctx.dialect === 'oceanbase' && termConflictErr instanceof DbUniqueConflictError) {
        expect(termConflictErr.table).toBe(DatasetSynonymMappingTableName);
        expect(termConflictErr.constraint).toBe(DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_TERM_KEY);
      }

      // 同版本 logicalMappingId 唯一冲突（跨分片事务内触发时整事务回滚）
      const lmidConflictItems = [
        ...Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE }, (_, idx) =>
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: idx + 100
          })
        ),
        makeMappingItem({
          teamId,
          datasetId,
          synonymFileId,
          fileVersion: 1,
          index: 9999,
          logicalMappingId: logicalId,
          standardizedTerm: 'OtherTerm'
        })
      ];
      const lmidConflictErr = await runInTransaction(async (tx) => {
        await repo.createMany({ items: lmidConflictItems, tx });
      }).catch((error: unknown) => error);
      expect(lmidConflictErr).toBeInstanceOf(DbUniqueConflictError);
      if (ctx.dialect === 'oceanbase' && lmidConflictErr instanceof DbUniqueConflictError) {
        expect(lmidConflictErr.table).toBe(DatasetSynonymMappingTableName);
        expect(lmidConflictErr.constraint).toBe(DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_LMID_KEY);
      }
      // 事务回滚后 v1 仍仅有初始 1 条记录
      await expect(repo.count({ teamId, datasetId, fileVersion: 1 })).resolves.toBe(1);

      // 跨 fileVersion 复用同一 standardizedTerm 与 logicalMappingId 允许写入
      const v2Count = await repo.createMany({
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
      expect(v2Count).toBe(1);
    });

    it('matches literal backslash, %, _, and ! in searchPage including under OceanBase NO_BACKSLASH_ESCAPES', async () => {
      const repo = injectRepo(DatasetSynonymMappingRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const synonymFileId = createEntityId();
      const specialTerms = ['a\\b', '100%sure', 'foo_bar', 'bang!val'];

      await repo.createMany({
        items: [
          ...specialTerms.map((term, idx) =>
            makeMappingItem({
              teamId,
              datasetId,
              synonymFileId,
              fileVersion: 1,
              index: idx + 1,
              standardizedTerm: term,
              synonymTerms: [`alias-${idx}`]
            })
          ),
          makeMappingItem({
            teamId,
            datasetId,
            synonymFileId,
            fileVersion: 1,
            index: 99,
            standardizedTerm: 'axxb',
            synonymTerms: ['100ZZsure', 'fooXbar', 'bangXval']
          })
        ]
      });

      const assertMatches = async () => {
        for (const term of specialTerms) {
          const result = await repo.searchPage({
            teamId,
            datasetId,
            fileVersion: 1,
            search: term.toUpperCase()
          });
          expect(result.total).toBe(1);
          expect(result.list.map((item) => item.standardizedTerm)).toEqual([term]);
        }
      };

      await assertMatches();

      if (ctx.dialect === 'oceanbase') {
        const executor = getOceanBaseExecutor({ datasource: 'main', useReadReplica: false });
        await executor.transaction().execute(async (trx) => {
          const modeRes = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
            trx
          );
          const originalMode = modeRes.rows[0]?.mode ?? '';
          await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
            trx
          );
          const session = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: trx
          });
          try {
            for (const term of specialTerms) {
              const result = await repo.searchPage({
                teamId,
                datasetId,
                fileVersion: 1,
                search: term.toUpperCase(),
                tx: session.session
              });
              expect(result.total).toBe(1);
              expect(result.list.map((item) => item.standardizedTerm)).toEqual([term]);
            }
          } finally {
            await sql`SET SESSION sql_mode = ${originalMode}`.execute(trx);
            session.dispose('committed');
          }
        });
      }
    });

    it('warns and skips corrupted list rows while normalizing legacy nullable array fields', async () => {
      const repo = injectRepo(DatasetSynonymMappingRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const synonymFileId = createEntityId();
      const validId = createEntityId();
      const validLmid = createEntityId();
      const corruptId = createEntityId();
      const t1 = new Date('2026-01-01T00:00:00.000Z');

      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DatasetSynonymMappingCollectionName,
              row: {
                _id: new Types.ObjectId(validId),
                logicalMappingId: new Types.ObjectId(validLmid),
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
                createTime: t1,
                updateTime: t1
              }
            }
          : {
              table: DatasetSynonymMappingTableName,
              row: {
                _id: validId,
                logical_mapping_id: validLmid,
                team_id: teamId,
                dataset_id: datasetId,
                synonym_file_id: synonymFileId,
                file_version: 1,
                standardized_term: 'Alpha',
                normalized_standardized_term: 'alpha',
                synonym_terms: null,
                normalized_synonym_terms: null,
                all_terms: 'Alpha',
                fingerprint: 'fp-alpha',
                create_time: t1,
                update_time: t1
              }
            }
      );

      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DatasetSynonymMappingCollectionName,
              row: {
                _id: new Types.ObjectId(corruptId),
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
            }
          : {
              table: DatasetSynonymMappingTableName,
              row: {
                _id: corruptId,
                logical_mapping_id: 'not-an-object-id',
                team_id: teamId,
                dataset_id: datasetId,
                synonym_file_id: synonymFileId,
                file_version: 1,
                standardized_term: 'Beta',
                normalized_standardized_term: 'beta',
                synonym_terms: JSON.stringify(['B']),
                normalized_synonym_terms: JSON.stringify(['b']),
                all_terms: 'Beta B',
                fingerprint: 'fp-beta',
                create_time: new Date(),
                update_time: new Date()
              }
            }
      );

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

    it('supports transaction commit/rollback, active-tx searchPage, and rejects mismatched DbSession dialect or datasource', async () => {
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

        const inTxPage = await repo.searchPage({
          teamId,
          datasetId,
          fileVersion: 1,
          tx,
          useReadReplica: true
        });
        expect(inTxPage.total).toBe(1);
        expect(inTxPage.list).toHaveLength(1);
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
        dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
        datasource: 'main',
        nativeTx: {}
      }).session;
      await expect(
        repo.listByVersion({ teamId, datasetId, fileVersion: 1, tx: wrongDialectTx })
      ).rejects.toThrow(DbConfigurationError);
      if (ctx.dialect === 'mongo') {
        await expect(
          repo.findExportPage!({ teamId: '', datasetId, fileVersion: 1, tx: wrongDialectTx })
        ).rejects.toThrow(DbConfigurationError);
      }

      const wrongDatasourceTx = createManagedDbSession({
        dialect: ctx.dialect,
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

    it.runIf(backend.dialect === 'oceanbase')(
      'verifies SeekDB EXPLAIN plans for all dataset_synonym_mappings queries after ANALYZE TABLE',
      async () => {
        const repo = injectRepo(DatasetSynonymMappingRepoToken);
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
              standardizedTerm: 'OldTerm'
            }),
            makeMappingItem({
              teamId,
              datasetId,
              synonymFileId,
              fileVersion: 2,
              index: 2,
              standardizedTerm: 'TargetTerm',
              synonymTerms: ['TargetAlias']
            })
          ]
        });

        const executor = getOceanBaseExecutor<DatasetSynonymMappingDatabase>({
          datasource: 'main',
          useReadReplica: false
        });
        const now = new Date('2026-05-01T00:00:00.000Z');
        const noiseRows = [];
        for (let t = 0; t < 20; t += 1) {
          const noiseTeamId = createEntityId();
          for (let d = 0; d < 4; d += 1) {
            const noiseDatasetId = createEntityId();
            const noiseFileId = createEntityId();
            for (let i = 0; i < 10; i += 1) {
              const std = `Noise_t${t}_d${d}_i${i}`;
              noiseRows.push({
                _id: createEntityId(),
                logical_mapping_id: createEntityId(),
                team_id: noiseTeamId,
                dataset_id: noiseDatasetId,
                synonym_file_id: noiseFileId,
                file_version: 2,
                standardized_term: std,
                normalized_standardized_term: std.toLowerCase(),
                synonym_terms: JSON.stringify([`alias-${i}`]),
                normalized_synonym_terms: JSON.stringify([`alias-${i}`]),
                all_terms: `${std} alias-${i}`,
                fingerprint: `fp-${t}-${d}-${i}`,
                create_time: now,
                update_time: now
              });
            }
          }
        }
        for (let i = 0; i < noiseRows.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
          await executor
            .insertInto(DatasetSynonymMappingTableName)
            .values(noiseRows.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
            .execute();
        }
        await sql.raw(`ANALYZE TABLE \`${DatasetSynonymMappingTableName}\``).execute(executor);

        const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture(
          {
            executor,
            repoToken: DatasetSynonymMappingRepoToken
          }
        );

        const listExplain = await explainQueries(
          await captureNonTx(() => repo.listByVersion({ teamId, datasetId, fileVersion: 2 }))
        );
        expect(listExplain).toHaveLength(1);
        expect(listExplain[0]?.plan, listExplain[0]?.sql).not.toContain('TABLE FULL SCAN');
        expect(listExplain[0]?.plan, listExplain[0]?.sql).toContain(
          DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_TERM_KEY
        );

        const searchNoTermExplain = await explainQueries(
          await captureNonTx(() => repo.searchPage({ teamId, datasetId, fileVersion: 2 }))
        );
        expect(searchNoTermExplain).toHaveLength(2);
        for (const entry of searchNoTermExplain) {
          expect(entry.plan, entry.sql).not.toContain('TABLE FULL SCAN');
          expect(entry.plan, entry.sql).toMatch(/fg_ds_syn_map_team_ds_ver_(term|lmid)/);
        }

        const searchWithTermExplain = await explainQueries(
          await captureNonTx(() =>
            repo.searchPage({ teamId, datasetId, fileVersion: 2, search: 'target' })
          )
        );
        expect(searchWithTermExplain).toHaveLength(2);
        for (const entry of searchWithTermExplain) {
          expect(entry.plan, entry.sql).not.toContain('TABLE FULL SCAN');
          expect(entry.plan, entry.sql).toMatch(/fg_ds_syn_map_team_ds_ver_(term|lmid)/);
        }

        const countWithVersionExplain = await explainQueries(
          await captureNonTx(() => repo.count({ teamId, datasetId, fileVersion: 2 }))
        );
        expect(countWithVersionExplain).toHaveLength(1);
        expect(countWithVersionExplain[0]?.plan, countWithVersionExplain[0]?.sql).not.toContain(
          'TABLE FULL SCAN'
        );
        expect(countWithVersionExplain[0]?.plan, countWithVersionExplain[0]?.sql).toMatch(
          /fg_ds_syn_map_team_ds_ver_(term|lmid)/
        );

        const countAllVersionsExplain = await explainQueries(
          await captureNonTx(() => repo.count({ teamId, datasetId }))
        );
        expect(countAllVersionsExplain).toHaveLength(1);
        expect(countAllVersionsExplain[0]?.plan, countAllVersionsExplain[0]?.sql).not.toContain(
          'TABLE FULL SCAN'
        );
        expect(countAllVersionsExplain[0]?.plan, countAllVersionsExplain[0]?.sql).toMatch(
          /fg_ds_syn_map_team_ds_ver_(term|lmid)/
        );

        const deleteBelowExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.deleteBelowVersion({ teamId, datasetId, beforeVersion: 2, tx })
          )
        );
        expect(deleteBelowExplain).toHaveLength(1);
        expect(deleteBelowExplain[0]?.plan, deleteBelowExplain[0]?.sql).not.toContain(
          'TABLE FULL SCAN'
        );
        expect(deleteBelowExplain[0]?.plan, deleteBelowExplain[0]?.sql).toMatch(
          /fg_ds_syn_map_team_ds_ver_(term|lmid)/
        );

        const deleteByDsExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx })
          )
        );
        expect(deleteByDsExplain).toHaveLength(1);
        expect(deleteByDsExplain[0]?.plan, deleteByDsExplain[0]?.sql).not.toContain(
          'TABLE FULL SCAN'
        );
        expect(deleteByDsExplain[0]?.plan, deleteByDsExplain[0]?.sql).toMatch(
          /fg_ds_syn_map_team_ds_ver_(term|lmid)/
        );
      },
      60_000
    );
  }
);

describe('DatasetSynonymMappingRepository MongoDB legacy index & explain guards', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('pages export terms within one version using the normalized term index', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetSynonymMappingMongoCollection]
    });
    try {
      const repo = injectRepo(DatasetSynonymMappingRepoToken);
      const model = harness.getModel(datasetSynonymMappingMongoCollection);
      const scope = { teamId: createEntityId(), datasetId: createEntityId(), fileVersion: 1 };
      const synonymFileId = createEntityId();
      const page = repo.findExportPage!;
      await expect(page({ ...scope, teamId: '' })).rejects.toThrow('Invalid dataset');
      await expect(page({ ...scope, datasetId: '' })).rejects.toThrow('Invalid dataset');
      expect(await page(scope)).toEqual({ items: [] });
      await repo.createMany({
        items: [
          ...Array.from({ length: 251 }, (_, index) =>
            makeMappingItem({ ...scope, synonymFileId, index: 250 - index })
          ),
          makeMappingItem({ ...scope, synonymFileId, fileVersion: 2, index: 0 })
        ]
      });
      await model.collection.updateOne(
        { standardizedTerm: 'Term_0250' },
        { $set: { synonymTerms: null } }
      );
      const first = await page(scope);
      expect(first.items).toHaveLength(250);
      expect(first.nextCursor).toBe('term_0249');
      expect(await page({ ...scope, cursor: first.nextCursor })).toEqual({
        items: [{ standardizedTerm: 'Term_0250', synonymTerms: [] }]
      });
      for (const cursor of [undefined, first.nextCursor]) {
        const { explain } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => page({ ...scope, cursor })
        });
        expect(
          explain.usesIndex('teamId_1_datasetId_1_fileVersion_1_normalizedStandardizedTerm_1')
        ).toBe(true);
        expect(explain.hasSort).toBe(false);
      }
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
