import { CompiledQuery, sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import {
  DatasetSynonymCollectionName,
  datasetSynonymMongoCollection
} from '../../../../db/repos/datasetSynonym/mongo/schema';
import {
  DATASET_SYNONYM_OCEANBASE_DDL,
  DATASET_SYNONYM_TEAM_DATASET_KEY,
  DatasetSynonymTableName,
  type DatasetSynonymDatabase
} from '../../../../db/repos/datasetSynonym/oceanbase/table';

const READ_PROJECTION_KEYS = [
  '_id',
  'teamId',
  'datasetId',
  'fileName',
  'size',
  'uploadTime',
  'uploaderId',
  'version',
  'enabled',
  'emptyVersions',
  'schemaVersion',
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

describe('DatasetSynonymRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with fg_ unique index naming', () => {
    expect(DATASET_SYNONYM_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `dataset_synonyms`'
    );
    expect(DATASET_SYNONYM_OCEANBASE_DDL).toContain('`file_name` MEDIUMTEXT NULL');
    expect(DATASET_SYNONYM_OCEANBASE_DDL).toContain('`size` BIGINT NULL');
    expect(DATASET_SYNONYM_OCEANBASE_DDL).toContain('`upload_time` DATETIME(3) NULL');
    expect(DATASET_SYNONYM_OCEANBASE_DDL).toContain('`update_time` DATETIME(3) NOT NULL');
    expect(DATASET_SYNONYM_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_ds_synonym_team_ds` (`team_id`, `dataset_id`)'
    );
    expect(DATASET_SYNONYM_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('normalizes BIGINT size strings, TINYINT booleans, CAS version predicates, FOR UPDATE pulls, and rejects mismatched tx without Docker', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const validId = createEntityId();
    const legacyNullId = createEntityId();
    const corruptId = createEntityId();
    const dupDatasetId = createEntityId();
    const updateTime = new Date('2026-05-01T00:00:00.000Z');

    let lockedEmptyVersions: unknown = JSON.stringify([1, 2]);
    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into') && q.parameters.includes(dupDatasetId)) {
        throw Object.assign(
          new Error(
            `Duplicate entry 'x' for key '${DatasetSynonymTableName}.${DATASET_SYNONYM_TEAM_DATASET_KEY}'`
          ),
          { code: 'ER_DUP_ENTRY', errno: 1062 }
        );
      }
      if (q.sql.includes('for update')) {
        return {
          rows: [
            {
              _id: validId,
              empty_versions: q.parameters[0] === legacyNullId ? null : lockedEmptyVersions
            }
          ]
        };
      }
      if (q.sql.startsWith('update')) {
        if (q.parameters.includes(validId) && q.sql.includes('set `empty_versions` = ?')) {
          lockedEmptyVersions = q.parameters[0];
        }
        return {
          rows: [],
          numAffectedRows: 1n,
          numChangedRows: q.parameters.includes(99) ? 0n : 1n
        };
      }
      if (q.sql.includes('where `_id` = ?')) {
        const targetId = q.parameters[0];
        if (targetId === corruptId) {
          return {
            rows: [
              {
                _id: corruptId,
                team_id: teamId,
                dataset_id: datasetId,
                file_name: null,
                size: null,
                upload_time: null,
                uploader_id: null,
                version: 'bad-version',
                enabled: 1,
                empty_versions: [],
                schema_version: 2,
                update_time: updateTime
              }
            ]
          };
        }
        if (targetId === legacyNullId) {
          return {
            rows: [
              {
                _id: legacyNullId,
                team_id: teamId,
                dataset_id: datasetId,
                file_name: null,
                size: null,
                upload_time: null,
                uploader_id: null,
                version: 1,
                enabled: null,
                empty_versions: null,
                schema_version: null,
                update_time: updateTime
              }
            ]
          };
        }
        return {
          rows: [
            {
              _id: validId,
              team_id: teamId,
              dataset_id: datasetId,
              file_name: 'syn.csv',
              size: '1024',
              upload_time: updateTime,
              uploader_id: teamId,
              version: 2,
              enabled: 1,
              empty_versions: JSON.stringify([1, 2]),
              schema_version: 2,
              update_time: updateTime
            }
          ]
        };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(DatasetSynonymRepoToken);

    const row = await repo.findById({ id: validId });
    expect(row).toMatchObject({
      _id: validId,
      size: 1024,
      enabled: true,
      emptyVersions: [1, 2],
      schemaVersion: DatasetSynonymSchemaVersion
    });

    // NULL 字段归约对齐 Mongo 缺失/null 字段语义
    const legacyRow = await repo.findById({ id: legacyNullId });
    expect(legacyRow).toEqual({
      _id: legacyNullId,
      teamId,
      datasetId,
      fileName: undefined,
      size: undefined,
      uploadTime: undefined,
      uploaderId: undefined,
      version: 1,
      enabled: false,
      emptyVersions: [],
      schemaVersion: DatasetSynonymSchemaVersion,
      updateTime
    });

    // 损坏单行 Fail-Fast
    await expect(repo.findById({ id: corruptId })).rejects.toBeInstanceOf(DbRecordCorruptedError);

    // activateVersion / disableVersion CAS SQL 验证
    await expect(
      repo.activateVersion({
        data: {
          id: validId,
          teamId,
          datasetId,
          expectedVersion: 99,
          version: 3,
          fileName: 'v3.csv'
        }
      })
    ).resolves.toBe(false);
    expect(queries.at(-1)?.sql).toContain('and `version` = ?');

    await expect(
      repo.disableVersion({
        data: {
          id: validId,
          teamId,
          datasetId,
          expectedVersion: 2,
          version: 3
        }
      })
    ).resolves.toBe(true);
    expect(queries.at(-1)?.sql).toContain('`file_name` = ?');
    expect(queries.at(-1)?.parameters.slice(0, 4)).toEqual([null, null, null, null]);

    // pullEmptyVersions FOR UPDATE 语义 + non-array 保护
    await expect(
      repo.pullEmptyVersions({
        id: legacyNullId,
        teamId,
        datasetId,
        expectedVersion: 1,
        versions: [1]
      })
    ).resolves.toBe(false);
    const lockQuery = queries.find((entry) => entry.sql.includes('for update'));
    expect(lockQuery?.sql).toContain('for update');
    expect(lockQuery?.sql).not.toContain('skip locked');

    await expect(
      repo.pullEmptyVersions({
        id: validId,
        teamId,
        datasetId,
        expectedVersion: 2,
        versions: [1]
      })
    ).resolves.toBe(true);
    expect(lockedEmptyVersions).toBe(JSON.stringify([2]));

    // 唯一约束冲突映射保留 constraint
    let uniqueErr: unknown;
    try {
      await repo.create({ data: { teamId, datasetId: dupDatasetId, fileName: 'dup.csv' } });
    } catch (error) {
      uniqueErr = error;
    }
    expect(uniqueErr).toBeInstanceOf(DbUniqueConflictError);
    if (uniqueErr instanceof DbUniqueConflictError) {
      expect(uniqueErr.table).toBe(DatasetSynonymTableName);
      expect(uniqueErr.constraint).toBe(DATASET_SYNONYM_TEAM_DATASET_KEY);
    }

    // 跨方言与跨数据源 tx 拒绝
    const wrongDialectTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    const wrongDatasourceTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    }).session;
    await expect(
      repo.deleteByDatasets({ teamId, datasetIds: [], tx: wrongDialectTx })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      repo.pullEmptyVersions({
        id: validId,
        teamId,
        datasetId,
        expectedVersion: 1,
        versions: [],
        tx: wrongDatasourceTx
      })
    ).rejects.toThrow(DbConfigurationError);
  });
});

const contractBackends = createContractBackends({
  mongoCollections: [datasetSynonymMongoCollection],
  oceanBaseTables: [DatasetSynonymTableName],
  oceanBaseDdls: [DATASET_SYNONYM_OCEANBASE_DDL]
});

describe.each(contractBackends)(
  'DatasetSynonymRepository dual-engine contract ($name)',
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

    it('creates, normalizes uppercase EntityIds & defaults, and reads back identically', async () => {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const id = createEntityId().toUpperCase();
      const teamId = createEntityId().toUpperCase();
      const datasetId = createEntityId().toUpperCase();
      const uploaderId = createEntityId().toUpperCase();
      const uploadTime = new Date('2026-03-01T10:00:00.000Z');

      const created = await repo.create({
        data: {
          _id: id,
          teamId,
          datasetId,
          fileName: 'Syn.csv',
          size: 512,
          uploadTime,
          uploaderId,
          emptyVersions: [1, 2]
        }
      });

      expect(created).toEqual({
        _id: id.toLowerCase(),
        teamId: teamId.toLowerCase(),
        datasetId: datasetId.toLowerCase(),
        fileName: 'Syn.csv',
        size: 512,
        uploadTime,
        uploaderId: uploaderId.toLowerCase(),
        version: 1,
        enabled: true,
        emptyVersions: [1, 2],
        schemaVersion: DatasetSynonymSchemaVersion,
        updateTime: expect.any(Date)
      });

      const byId = await repo.findById({ id: created._id.toUpperCase() });
      expect(byId).toEqual(created);

      const byTeamDataset = await repo.findByTeamAndDataset({ teamId, datasetId });
      expect(byTeamDataset).toEqual(created);

      // 非法 EntityId 只读查询安全返回 null，不触发 CastError
      await expect(repo.findById({ id: 'invalid-id' })).resolves.toBeNull();
      await expect(repo.findByTeamAndDataset({ teamId: 'bad', datasetId })).resolves.toBeNull();
    });

    it('performs CAS activateVersion, disableVersion, pullEmptyVersions, and deleteByDatasets scope filtering', async () => {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const teamId = createEntityId();
      const datasetA = createEntityId();
      const datasetB = createEntityId();
      const datasetC = createEntityId();
      const uploader1 = createEntityId();
      const uploader2 = createEntityId();

      const configA = await repo.create({
        data: {
          teamId,
          datasetId: datasetA,
          fileName: 'v1.csv',
          size: 100,
          uploaderId: uploader1,
          version: 1,
          enabled: true,
          emptyVersions: []
        }
      });

      // CAS expectedVersion 不匹配时拒绝更新
      await expect(
        repo.activateVersion({
          data: {
            id: configA._id,
            teamId,
            datasetId: datasetA,
            expectedVersion: 99,
            version: 2,
            fileName: 'v2.csv'
          }
        })
      ).resolves.toBe(false);

      // CAS 匹配时激活新版本并写入 emptyVersions
      const t2 = new Date('2026-04-01T00:00:00.000Z');
      await expect(
        repo.activateVersion({
          data: {
            id: configA._id,
            teamId,
            datasetId: datasetA,
            expectedVersion: 1,
            version: 2,
            fileName: 'v2.csv',
            size: 256,
            uploadTime: t2,
            uploaderId: uploader2,
            emptyVersions: [1, 2],
            updateTime: t2
          }
        })
      ).resolves.toBe(true);

      // 相同版本载荷幂等重复调用返回 false（modifiedCount === 0）
      await expect(
        repo.activateVersion({
          data: {
            id: configA._id,
            teamId,
            datasetId: datasetA,
            expectedVersion: 2,
            version: 2,
            fileName: 'v2.csv',
            size: 256,
            uploadTime: t2,
            uploaderId: uploader2,
            emptyVersions: [1, 2],
            updateTime: t2
          }
        })
      ).resolves.toBe(false);

      const afterActivate = await repo.findById({ id: configA._id });
      expect(afterActivate).toMatchObject({
        version: 2,
        enabled: true,
        fileName: 'v2.csv',
        size: 256,
        uploadTime: t2,
        uploaderId: uploader2,
        emptyVersions: [1, 2]
      });

      // 合法 multipart 长文件名（>512 字符）经 create 与 activateVersion 无损往返
      const longFileDatasetId = createEntityId();
      const longFileNameCreate = `${'x'.repeat(509)}.csv`;
      const longFileNameActivate = `${'y'.repeat(509)}.csv`;
      const longFileConfig = await repo.create({
        data: {
          teamId,
          datasetId: longFileDatasetId,
          fileName: longFileNameCreate,
          size: 12,
          uploaderId: uploader1,
          version: 1,
          enabled: true,
          emptyVersions: []
        }
      });
      expect(longFileConfig.fileName).toBe(longFileNameCreate);
      expect((await repo.findById({ id: longFileConfig._id }))?.fileName).toBe(longFileNameCreate);
      await expect(
        repo.activateVersion({
          data: {
            id: longFileConfig._id,
            teamId,
            datasetId: longFileDatasetId,
            expectedVersion: 1,
            version: 2,
            fileName: longFileNameActivate
          }
        })
      ).resolves.toBe(true);
      expect((await repo.findById({ id: longFileConfig._id }))?.fileName).toBe(
        longFileNameActivate
      );

      // pullEmptyVersions 幂等移除指定空版本
      await expect(
        repo.pullEmptyVersions({
          id: configA._id,
          teamId,
          datasetId: datasetA,
          expectedVersion: 2,
          versions: [1, 1]
        })
      ).resolves.toBe(true);
      expect((await repo.findById({ id: configA._id }))?.emptyVersions).toEqual([2]);

      await expect(
        repo.pullEmptyVersions({
          id: configA._id,
          teamId,
          datasetId: datasetA,
          expectedVersion: 2,
          versions: [1]
        })
      ).resolves.toBe(false);

      await expect(
        repo.pullEmptyVersions({
          id: configA._id,
          teamId,
          datasetId: datasetA,
          expectedVersion: 2,
          versions: []
        })
      ).resolves.toBe(false);

      // 历史 emptyVersions: null 记录执行 pullEmptyVersions 安全返回 false
      const legacyNullId = createEntityId();
      const legacyNullDatasetId = createEntityId();
      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DatasetSynonymCollectionName,
              row: {
                _id: new Types.ObjectId(legacyNullId),
                teamId: new Types.ObjectId(teamId),
                datasetId: new Types.ObjectId(legacyNullDatasetId),
                version: 2,
                enabled: true,
                emptyVersions: null,
                schemaVersion: 2,
                updateTime: t2
              }
            }
          : {
              table: DatasetSynonymTableName,
              row: {
                _id: legacyNullId,
                team_id: teamId,
                dataset_id: legacyNullDatasetId,
                version: 2,
                enabled: 1,
                empty_versions: null,
                schema_version: 2,
                update_time: t2
              }
            }
      );
      await expect(
        repo.pullEmptyVersions({
          id: legacyNullId,
          teamId,
          datasetId: legacyNullDatasetId,
          expectedVersion: 2,
          versions: [1]
        })
      ).resolves.toBe(false);
      await repo.deleteByDatasets({ teamId, datasetId: legacyNullDatasetId });

      // disableVersion 原子清空文件字段并将 enabled 置为 false
      await expect(
        repo.disableVersion({
          data: {
            id: configA._id,
            teamId,
            datasetId: datasetA,
            expectedVersion: 1,
            version: 3
          }
        })
      ).resolves.toBe(false);

      await expect(
        repo.disableVersion({
          data: {
            id: configA._id,
            teamId,
            datasetId: datasetA,
            expectedVersion: 2,
            version: 3,
            emptyVersions: [2, 3]
          }
        })
      ).resolves.toBe(true);

      const afterDisable = await repo.findById({ id: configA._id });
      expect(afterDisable).toMatchObject({
        version: 3,
        enabled: false,
        emptyVersions: [2, 3]
      });
      expect(afterDisable?.fileName).toBeUndefined();
      expect(afterDisable?.size).toBeUndefined();
      expect(afterDisable?.uploadTime).toBeUndefined();
      expect(afterDisable?.uploaderId).toBeUndefined();

      // deleteByDatasets 单数/复数交集与隔离边界
      await repo.create({ data: { teamId, datasetId: datasetB, fileName: 'b.csv' } });
      await repo.create({ data: { teamId, datasetId: datasetC, fileName: 'c.csv' } });

      // datasetId 不在 datasetIds 中，交集为空 -> 删除 0 条
      await expect(
        repo.deleteByDatasets({
          teamId,
          datasetId: datasetA,
          datasetIds: [datasetB, datasetC]
        })
      ).resolves.toBe(0);

      // 交集命中 datasetA -> 仅删除 datasetA
      await expect(
        repo.deleteByDatasets({
          teamId,
          datasetId: datasetA,
          datasetIds: [datasetA, datasetB]
        })
      ).resolves.toBe(1);
      expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetA })).toBeNull();
      expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetB })).not.toBeNull();

      // 批量删除 datasetB & datasetC
      await expect(
        repo.deleteByDatasets({
          teamId,
          datasetIds: [datasetB, datasetC, 'invalid-id']
        })
      ).resolves.toBe(2);
      expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetB })).toBeNull();
      expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetC })).toBeNull();

      // 超过 DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE (500) 个 datasetIds 的分片删除校验
      const chunkBoundaryIds = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1 }, () =>
        createEntityId()
      );
      await repo.create({ data: { teamId, datasetId: chunkBoundaryIds[0], fileName: 'c0.csv' } });
      await repo.create({
        data: {
          teamId,
          datasetId: chunkBoundaryIds[DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE],
          fileName: 'c500.csv'
        }
      });
      await expect(repo.deleteByDatasets({ teamId, datasetIds: chunkBoundaryIds })).resolves.toBe(
        2
      );
      expect(
        await repo.findByTeamAndDataset({
          teamId,
          datasetId: chunkBoundaryIds[DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE]
        })
      ).toBeNull();
    });

    it('maps duplicate (teamId, datasetId) violations to DbUniqueConflictError inside and outside transactions', async () => {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();

      await repo.create({
        data: { teamId, datasetId, fileName: 'first.csv' }
      });

      await expect(
        repo.create({
          data: { teamId, datasetId, fileName: 'dup.csv' }
        })
      ).rejects.toThrow(DbUniqueConflictError);

      await expect(
        runInTransaction(async (tx) => {
          await repo.create({
            data: { teamId, datasetId, fileName: 'dup-in-tx.csv' },
            tx
          });
        })
      ).rejects.toThrow(DbUniqueConflictError);
    });

    it('normalizes legacy nullable fields and fails fast on corrupted single-row records', async () => {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const teamId = createEntityId();
      const legacyDatasetId = createEntityId();
      const corruptDatasetId = createEntityId();
      const legacyId = createEntityId();
      const corruptId = createEntityId();
      const legacyTime = new Date('2026-01-01T00:00:00.000Z');
      const missingEnabledTime = new Date('2026-01-02T00:00:00.000Z');

      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DatasetSynonymCollectionName,
              row: {
                _id: new Types.ObjectId(legacyId),
                teamId: new Types.ObjectId(teamId),
                datasetId: new Types.ObjectId(legacyDatasetId),
                fileName: null,
                size: null,
                uploadTime: null,
                uploaderId: null,
                version: 1,
                enabled: null,
                emptyVersions: null,
                schemaVersion: null,
                updateTime: legacyTime
              }
            }
          : {
              table: DatasetSynonymTableName,
              row: {
                _id: legacyId,
                team_id: teamId,
                dataset_id: legacyDatasetId,
                file_name: null,
                size: null,
                upload_time: null,
                uploader_id: null,
                version: 1,
                enabled: null,
                empty_versions: null,
                schema_version: null,
                update_time: legacyTime
              }
            }
      );

      const legacyDoc = await repo.findById({ id: legacyId });
      expect(legacyDoc).toEqual({
        _id: legacyId,
        teamId,
        datasetId: legacyDatasetId,
        fileName: undefined,
        size: undefined,
        uploadTime: undefined,
        uploaderId: undefined,
        version: 1,
        enabled: false,
        emptyVersions: [],
        schemaVersion: DatasetSynonymSchemaVersion,
        updateTime: legacyTime
      });

      const missingEnabledId = createEntityId();
      const missingEnabledDatasetId = createEntityId();
      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DatasetSynonymCollectionName,
              row: {
                _id: new Types.ObjectId(missingEnabledId),
                teamId: new Types.ObjectId(teamId),
                datasetId: new Types.ObjectId(missingEnabledDatasetId),
                version: 1,
                updateTime: missingEnabledTime
              }
            }
          : {
              table: DatasetSynonymTableName,
              row: {
                _id: missingEnabledId,
                team_id: teamId,
                dataset_id: missingEnabledDatasetId,
                version: 1,
                update_time: missingEnabledTime
              }
            }
      );
      const missingEnabledExpected = {
        _id: missingEnabledId,
        teamId,
        datasetId: missingEnabledDatasetId,
        fileName: undefined,
        size: undefined,
        uploadTime: undefined,
        uploaderId: undefined,
        version: 1,
        enabled: false,
        emptyVersions: [],
        schemaVersion: DatasetSynonymSchemaVersion,
        updateTime: missingEnabledTime
      };
      expect(await repo.findById({ id: missingEnabledId })).toEqual(missingEnabledExpected);
      expect(
        await repo.findByTeamAndDataset({ teamId, datasetId: missingEnabledDatasetId })
      ).toEqual(missingEnabledExpected);

      // 测试单行损坏数据 Fail-Fast（Mongo 使用非整数 version，OceanBase 使用非正数 version=0）
      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DatasetSynonymCollectionName,
              row: {
                _id: new Types.ObjectId(corruptId),
                teamId: new Types.ObjectId(teamId),
                datasetId: new Types.ObjectId(corruptDatasetId),
                version: 'corrupted-version',
                updateTime: new Date()
              }
            }
          : {
              table: DatasetSynonymTableName,
              row: {
                _id: corruptId,
                team_id: teamId,
                dataset_id: corruptDatasetId,
                version: 0,
                update_time: new Date()
              }
            }
      );

      await expect(repo.findById({ id: corruptId })).rejects.toThrow(DbRecordCorruptedError);
      await expect(
        repo.findByTeamAndDataset({ teamId, datasetId: corruptDatasetId })
      ).rejects.toThrow(DbRecordCorruptedError);
    });

    it('supports real transaction commit/afterCommit, CAS & pull inside tx, rollback, active-tx reads, and rejects mismatched DbSession', async () => {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const teamId = createEntityId();
      const datasetCommitted = createEntityId();
      const datasetRolledBack = createEntityId();
      const afterCommitSpy = vi.fn();

      const committed = await runInTransaction(async (tx) => {
        tx.afterCommit(afterCommitSpy);
        const created = await repo.create({
          data: {
            teamId,
            datasetId: datasetCommitted,
            fileName: 'tx-commit.csv',
            emptyVersions: [1]
          },
          tx
        });
        // 即使传入 useReadReplica: true，活跃事务内仍优先读本事务未提交写入
        const visibleInTx = await repo.findById({
          id: created._id,
          tx,
          useReadReplica: true
        });
        expect(visibleInTx?._id).toBe(created._id);

        await expect(
          repo.activateVersion({
            data: {
              id: created._id,
              teamId,
              datasetId: datasetCommitted,
              expectedVersion: 1,
              version: 2,
              fileName: 'tx-commit-v2.csv',
              emptyVersions: [1, 2]
            },
            tx
          })
        ).resolves.toBe(true);

        await expect(
          repo.pullEmptyVersions({
            id: created._id,
            teamId,
            datasetId: datasetCommitted,
            expectedVersion: 2,
            versions: [1],
            tx
          })
        ).resolves.toBe(true);
        return created;
      });

      expect(afterCommitSpy).toHaveBeenCalledTimes(1);
      expect(await repo.findById({ id: committed._id })).toMatchObject({
        version: 2,
        fileName: 'tx-commit-v2.csv',
        emptyVersions: [2]
      });

      const abortedCallback = vi.fn();
      await expect(
        runInTransaction(async (tx) => {
          tx.afterCommit(abortedCallback);
          await repo.create({
            data: { teamId, datasetId: datasetRolledBack, fileName: 'tx-rollback.csv' },
            tx
          });
          throw new Error('force rollback');
        })
      ).rejects.toThrow('force rollback');

      expect(abortedCallback).not.toHaveBeenCalled();
      expect(await repo.findByTeamAndDataset({ teamId, datasetId: datasetRolledBack })).toBeNull();

      const wrongDialectTx = createManagedDbSession({
        dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
        datasource: 'main',
        nativeTx: {}
      }).session;
      await expect(repo.findById({ id: committed._id, tx: wrongDialectTx })).rejects.toThrow(
        DbConfigurationError
      );

      const wrongDatasourceTx = createManagedDbSession({
        dialect: ctx.dialect,
        datasource: 'log',
        nativeTx: {}
      }).session;
      await expect(repo.findById({ id: committed._id, tx: wrongDatasourceTx })).rejects.toThrow(
        DbConfigurationError
      );
    });

    it('verifies SeekDB EXPLAIN plans for all dataset_synonyms queries after ANALYZE TABLE', async () => {
      if (ctx.dialect !== 'oceanbase') {
        return;
      }

      const repo = injectRepo(DatasetSynonymRepoToken);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const target = await repo.create({
        data: {
          teamId,
          datasetId,
          fileName: 'explain.csv',
          size: 128,
          emptyVersions: [1, 2]
        }
      });

      const executor = getOceanBaseExecutor<DatasetSynonymDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      const now = new Date('2026-05-01T00:00:00.000Z');
      const noiseRows = Array.from({ length: 300 }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        dataset_id: createEntityId(),
        file_name: `noise-${idx}.csv`,
        size: idx,
        upload_time: now,
        uploader_id: null,
        version: 1,
        enabled: 1,
        empty_versions: '[]',
        schema_version: DatasetSynonymSchemaVersion,
        update_time: now
      }));
      await executor.insertInto(DatasetSynonymTableName).values(noiseRows).execute();
      await sql.raw(`ANALYZE TABLE \`${DatasetSynonymTableName}\``).execute(executor);

      const explainQueries = async (
        captured: readonly CompiledQuery[]
      ): Promise<Array<{ sql: string; plan: string }>> => {
        const results: Array<{ sql: string; plan: string }> = [];
        for (const query of captured) {
          if (/^\s*insert\b/i.test(query.sql)) {
            continue;
          }
          const explainRes = await executor.executeQuery<Record<string, unknown>>(
            CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
          );
          const plan = explainRes.rows.map((row) => String(row['Query Plan'] ?? '')).join('\n');
          results.push({ sql: query.sql, plan });
        }
        return results;
      };

      const captureNonTx = async (run: () => Promise<unknown>): Promise<CompiledQuery[]> => {
        const executeSpy = vi.spyOn(executor.getExecutor(), 'executeQuery');
        const captured: CompiledQuery[] = [];
        try {
          await run();
          for (const call of executeSpy.mock.calls) {
            if (call[0] !== undefined) {
              captured.push(call[0]);
            }
          }
        } finally {
          executeSpy.mockRestore();
        }
        return captured;
      };

      class RollbackCaptureSentinel extends Error {}
      const captureRolledBackTx = async (
        run: (tx: DbSession) => Promise<unknown>
      ): Promise<CompiledQuery[]> => {
        const captured: CompiledQuery[] = [];
        try {
          await runInTransaction(
            async (tx) => {
              const txDb = getOceanBaseExecutor<DatasetSynonymDatabase>({
                datasource: 'main',
                tx
              });
              const executeSpy = vi.spyOn(txDb.getExecutor(), 'executeQuery');
              try {
                await run(tx);
                for (const call of executeSpy.mock.calls) {
                  if (call[0] !== undefined) {
                    captured.push(call[0]);
                  }
                }
              } finally {
                executeSpy.mockRestore();
              }
              throw new RollbackCaptureSentinel('rollback explain capture');
            },
            { repos: [DatasetSynonymRepoToken] }
          );
        } catch (error) {
          if (!(error instanceof RollbackCaptureSentinel)) {
            throw error;
          }
        }
        return captured;
      };

      const findByIdExplain = await explainQueries(
        await captureNonTx(() => repo.findById({ id: target._id }))
      );
      expect(findByIdExplain).toHaveLength(1);
      expect(findByIdExplain[0]?.plan, findByIdExplain[0]?.sql).not.toContain('TABLE FULL SCAN');

      const findByTeamDsExplain = await explainQueries(
        await captureNonTx(() => repo.findByTeamAndDataset({ teamId, datasetId }))
      );
      expect(findByTeamDsExplain).toHaveLength(1);
      expect(findByTeamDsExplain[0]?.plan, findByTeamDsExplain[0]?.sql).not.toContain(
        'TABLE FULL SCAN'
      );
      expect(findByTeamDsExplain[0]?.plan, findByTeamDsExplain[0]?.sql).toContain(
        DATASET_SYNONYM_TEAM_DATASET_KEY
      );

      const activateExplain = await explainQueries(
        await captureRolledBackTx((tx) =>
          repo.activateVersion({
            data: {
              id: target._id,
              teamId,
              datasetId,
              expectedVersion: 1,
              version: 2,
              fileName: 'explain-v2.csv'
            },
            tx
          })
        )
      );
      expect(activateExplain).toHaveLength(1);
      expect(activateExplain[0]?.plan, activateExplain[0]?.sql).not.toContain('TABLE FULL SCAN');

      const disableExplain = await explainQueries(
        await captureRolledBackTx((tx) =>
          repo.disableVersion({
            data: {
              id: target._id,
              teamId,
              datasetId,
              expectedVersion: 1,
              version: 2
            },
            tx
          })
        )
      );
      expect(disableExplain).toHaveLength(1);
      expect(disableExplain[0]?.plan, disableExplain[0]?.sql).not.toContain('TABLE FULL SCAN');

      const pullExplain = await explainQueries(
        await captureRolledBackTx((tx) =>
          repo.pullEmptyVersions({
            id: target._id,
            teamId,
            datasetId,
            expectedVersion: 1,
            versions: [1],
            tx
          })
        )
      );
      expect(pullExplain).toHaveLength(2);
      for (const entry of pullExplain) {
        expect(entry.plan, entry.sql).not.toContain('TABLE FULL SCAN');
      }

      const deleteByDsExplain = await explainQueries(
        await captureRolledBackTx((tx) =>
          repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx })
        )
      );
      expect(deleteByDsExplain).toHaveLength(1);
      expect(deleteByDsExplain[0]?.plan, deleteByDsExplain[0]?.sql).not.toContain(
        'TABLE FULL SCAN'
      );
      expect(deleteByDsExplain[0]?.plan, deleteByDsExplain[0]?.sql).toContain(
        DATASET_SYNONYM_TEAM_DATASET_KEY
      );
    }, 60_000);
  }
);

describe('DatasetSynonymRepository MongoDB legacy index & explain guards', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('upgrades legacy unnamed MongoDB indexes with zero missingIndexes and zero optionDriftWarnings', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({
      collections: [datasetSynonymMongoCollection]
    });

    try {
      const collection = harness.client.connection.db!.collection(DatasetSynonymCollectionName);
      await collection.dropIndexes().catch(() => undefined);
      await collection.createIndex({ teamId: 1, datasetId: 1 }, { unique: true });

      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [datasetSynonymMongoCollection]
      });
      expect(syncReport.created).toEqual([]);
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.skippedExisting).toEqual([
        {
          collection: DatasetSynonymCollectionName,
          indexName: 'teamId_1_datasetId_1',
          matchedLiveName: 'teamId_1_datasetId_1'
        }
      ]);

      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: [datasetSynonymMongoCollection]
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('enforces explicit projections, primary/replica read preferences, and IXSCAN explain plans without COLLSCAN', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetSynonymMongoCollection]
    });

    try {
      const repo = injectRepo(DatasetSynonymRepoToken);
      const model = harness.getModel(datasetSynonymMongoCollection);
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const uploaderId = createEntityId();

      const created = await repo.create({
        data: {
          teamId,
          datasetId,
          uploaderId,
          fileName: 'explain.csv',
          size: 120
        }
      });

      const capturedQueries: Array<{
        projection: unknown;
        readPreference: unknown;
        hasSession: boolean;
        queryClone: ReturnType<typeof model.findOne>;
      }> = [];

      const origFindOne = model.findOne.bind(model);
      vi.spyOn(model, 'findOne').mockImplementation((...args: Parameters<typeof model.findOne>) => {
        const query = origFindOne(...args);
        const origLean = query.lean.bind(query);
        vi.spyOn(query, 'lean').mockImplementation((...leanArgs: Parameters<typeof query.lean>) => {
          const opts = query.getOptions();
          capturedQueries.push({
            projection: opts.projection ?? query.projection(),
            readPreference: opts.readPreference,
            hasSession: opts.session !== undefined,
            queryClone: query.clone()
          });
          return origLean(...leanArgs);
        });
        return query;
      });

      await repo.findById({ id: created._id });
      await repo.findByTeamAndDataset({ teamId, datasetId });
      await repo.findByTeamAndDataset({ teamId, datasetId, useReadReplica: true });
      await runInTransaction(async (tx) => {
        await repo.findByTeamAndDataset({ teamId, datasetId, tx, useReadReplica: true });
      });

      expect(capturedQueries).toHaveLength(4);

      for (const entry of capturedQueries) {
        const keys =
          entry.projection !== null && typeof entry.projection === 'object'
            ? Object.keys(entry.projection).sort()
            : [];
        expect(keys).toEqual(READ_PROJECTION_KEYS);
      }

      const rawDoc = await harness.client.connection
        .db!.collection(DatasetSynonymCollectionName)
        .findOne({ _id: new Types.ObjectId(created._id) });
      expect(rawDoc).not.toBeNull();
      expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.datasetId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.uploaderId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc && '__v' in rawDoc).toBe(false);

      expect(getReadPreferenceMode(capturedQueries[0].readPreference)).toBe('primary');
      expect(getReadPreferenceMode(capturedQueries[1].readPreference)).toBe('primary');
      expect(getReadPreferenceMode(capturedQueries[2].readPreference)).toBe('secondaryPreferred');
      expect(capturedQueries[3].hasSession).toBe(true);
      expect(getReadPreferenceMode(capturedQueries[3].readPreference)).not.toBe(
        'secondaryPreferred'
      );

      const explainById = inspectMongoExplainResult(
        await capturedQueries[0].queryClone.explain('executionStats')
      );
      expect(explainById.hasCollscan).toBe(false);
      expect(explainById.usesIndex('_id_')).toBe(true);

      const explainByTeamAndDataset = inspectMongoExplainResult(
        await capturedQueries[1].queryClone.explain('executionStats')
      );
      expect(explainByTeamAndDataset.hasCollscan).toBe(false);
      expect(explainByTeamAndDataset.usesIndex('teamId_1_datasetId_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
