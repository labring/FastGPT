import { Schema, Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import {
  DatasetCollectionTagV2ReadSchema,
  type DatasetCollectionTagV2Repository
} from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';
import {
  datasetCollectionTagV2MongoCollection,
  type DatasetCollectionTagV2MongoDoc
} from '../../../../db/repos/datasetCollectionTagV2/mongo/schema';
import {
  DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY,
  DatasetCollectionTagV2TableName
} from '../../../../db/repos/datasetCollectionTagV2/oceanbase/table';

describe('DatasetCollectionTagV2Repository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with fg_ unique key naming', () => {
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `dataset_collection_tags_v2`'
    );
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_ds_tag_v2_team_ds_tag` (`team_id`, `dataset_id`, `tag`)'
    );
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles narrow/full queries, short-circuits empty IN, handles FOR UPDATE addOptions, and isolates corrupted rows without Docker', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const validId = createEntityId();
    const corruptedId = createEntityId();
    const legacyStrId = createEntityId();
    const dupTag = 'dup-tag';

    let lockedRowOptions: unknown = null;
    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into') && q.parameters.includes(dupTag)) {
        throw Object.assign(
          new Error(
            `Duplicate entry 'x' for key '${DatasetCollectionTagV2TableName}.${DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY}'`
          ),
          { code: 'ER_DUP_ENTRY', errno: 1062 }
        );
      }
      if (q.sql.includes('for update')) {
        const targetId = q.parameters[0];
        if (targetId === legacyStrId) {
          return { rows: [{ _id: legacyStrId, options: '  legacy-kept  ' }] };
        }
        return { rows: [{ _id: validId, options: lockedRowOptions }] };
      }
      if (q.sql.startsWith('update')) {
        if (typeof q.parameters[0] === 'string') {
          lockedRowOptions = q.parameters[0];
        }
        return { rows: [], numAffectedRows: 1n, numChangedRows: 1n };
      }
      if (q.sql.includes('select `_id`, `tag_type`')) {
        return { rows: [{ _id: validId, tag_type: DatasetCollectionTagTypeEnum.array }] };
      }
      if (q.sql.includes('select `_id`, `tag`')) {
        return { rows: [{ _id: validId, tag: 'security' }] };
      }
      if (q.sql.includes('select `_id`, `dataset_id`, `tag`, `tag_type`, `from_migration`')) {
        return {
          rows: [
            {
              _id: validId,
              dataset_id: datasetId,
              tag: 'security',
              tag_type: null,
              from_migration: 0
            }
          ]
        };
      }
      if (q.sql.includes('where `_id` = ?')) {
        if (q.parameters[0] === corruptedId) {
          return {
            rows: [
              {
                _id: corruptedId,
                team_id: teamId,
                dataset_id: datasetId,
                tag: 'bad-row',
                tag_type: 'string',
                options: 123,
                from_migration: 0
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
              tag: 'security',
              tag_type: null,
              options: null,
              from_migration: null
            }
          ]
        };
      }
      if (q.sql.includes('order by `_id` asc')) {
        return {
          rows: [
            {
              _id: validId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'security',
              tag_type: 'string',
              options: JSON.stringify(['a']),
              from_migration: 1
            },
            {
              _id: corruptedId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'bad-row',
              tag_type: 'string',
              options: 123,
              from_migration: 0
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

    const repo = injectRepo(DatasetCollectionTagV2RepoToken);

    // 空入参 / 空数组必须短路零 SQL 查询
    expect(await repo.findByNames({ teamId, datasetId, tags: ['', ''] })).toEqual([]);
    expect(await repo.findByIds({ teamId, datasetId, ids: ['invalid'] })).toEqual([]);
    expect(await repo.findTypesByIds({ teamId, datasetId, ids: [] })).toEqual([]);
    expect(await repo.findNamesByDatasetAndIds({ datasetId, ids: [] })).toEqual([]);
    expect(
      await repo.findForCollectionFilter({
        teamId,
        datasetIds: [datasetId],
        tags: [],
        includeMigrationCarrier: false
      })
    ).toEqual([]);
    expect(await repo.createMany({ items: [] })).toBe(0);
    expect(await repo.deleteByIds({ teamId, datasetId, ids: [] })).toBe(0);
    expect(await repo.deleteByDatasets({ teamId, datasetIds: [] })).toBe(0);
    expect(queries).toHaveLength(0);

    // 跨方言与跨数据源 tx 即使在空数组/早退路径也必须先被拒绝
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
      repo.findByIds({ teamId, datasetId, ids: [], tx: wrongDialectTx })
    ).rejects.toThrow(DbConfigurationError);
    await expect(repo.createMany({ items: [], tx: wrongDatasourceTx })).rejects.toThrow(
      DbConfigurationError
    );

    // 窄投影 SQL 列断言
    const types = await repo.findTypesByIds({ teamId, datasetId, ids: [validId] });
    expect(types).toEqual([{ _id: validId, tagType: DatasetCollectionTagTypeEnum.array }]);
    expect(queries.at(-1)?.sql).toContain('select `_id`, `tag_type`');

    const names = await repo.findNamesByDatasetAndIds({ teamId, datasetId, ids: [validId] });
    expect(names).toEqual([{ _id: validId, tag: 'security' }]);
    expect(queries.at(-1)?.sql).toContain('select `_id`, `tag`');

    const filterRows = await repo.findForCollectionFilter({
      teamId,
      datasetIds: [datasetId],
      tags: ['security'],
      includeMigrationCarrier: true
    });
    expect(filterRows).toEqual([
      {
        _id: validId,
        datasetId,
        tag: 'security',
        tagType: DatasetCollectionTagTypeEnum.string,
        fromMigration: false
      }
    ]);
    expect(queries.at(-1)?.sql).toContain(
      'select `_id`, `dataset_id`, `tag`, `tag_type`, `from_migration`'
    );

    // 单行 Fail-Fast vs 列表 Warn & Skip
    await expect(repo.findById({ id: corruptedId, teamId, datasetId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
    const listed = await repo.listByDataset({ teamId, datasetId });
    expect(listed).toEqual([
      {
        _id: validId,
        teamId,
        datasetId,
        tag: 'security',
        tagType: DatasetCollectionTagTypeEnum.string,
        options: ['a'],
        fromMigration: true
      }
    ]);

    // addOptions FOR UPDATE 锁语义（禁止 SKIP LOCKED）及历史 null / 单字符串修复
    await expect(
      repo.addOptions({ id: validId, teamId, datasetId, options: ['opt-1', 'opt-1'] })
    ).resolves.toBe(true);
    const lockQuery = queries.find((entry) => entry.sql.includes('for update'));
    expect(lockQuery?.sql).toContain('for update');
    expect(lockQuery?.sql).not.toContain('skip locked');
    expect(lockedRowOptions).toBe(JSON.stringify(['opt-1']));

    // 幂等重复追加时不重复写 UPDATE
    const queriesBeforeNoop = queries.length;
    await expect(
      repo.addOptions({ id: validId, teamId, datasetId, options: ['opt-1'] })
    ).resolves.toBe(true);
    expect(queries.slice(queriesBeforeNoop).some((entry) => entry.sql.startsWith('update'))).toBe(
      false
    );

    // 旧字符串 options 修复保留非空 trimmed 值
    await expect(
      repo.addOptions({ id: legacyStrId, teamId, datasetId, options: ['next-opt'] })
    ).resolves.toBe(true);
    expect(lockedRowOptions).toBe(JSON.stringify(['legacy-kept', 'next-opt']));

    // create 省略 options 时与 Mongo/createMany 保持一致默认写入并回吐空数组 []
    const createdDefault = await repo.create({
      teamId,
      datasetId,
      tag: 'default-empty-options'
    });
    expect(createdDefault.options).toEqual([]);
    expect(queries.at(-1)?.sql).toContain('insert into `dataset_collection_tags_v2`');
    expect(queries.at(-1)?.parameters).toContain('[]');

    // 唯一索引冲突映射保留服务端 constraint
    let uniqueErr: unknown;
    try {
      await repo.create({ teamId, datasetId, tag: dupTag });
    } catch (error) {
      uniqueErr = error;
    }
    expect(uniqueErr).toBeInstanceOf(DbUniqueConflictError);
    if (uniqueErr instanceof DbUniqueConflictError) {
      expect(uniqueErr.table).toBe(DatasetCollectionTagV2TableName);
      expect(uniqueErr.constraint).toBe(DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY);
    }
  });
});

describe.each(
  createContractBackends({
    mongoCollections: [datasetCollectionTagV2MongoCollection],
    oceanBaseTables: [DatasetCollectionTagV2TableName],
    oceanBaseDdls: [DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL]
  })
)('DatasetCollectionTagV2Repository dual-engine contract ($name)', (backend) => {
  let ctx: ContractBackendContext;
  let repo: DatasetCollectionTagV2Repository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetCollectionTagV2RepoToken);
  }, 120_000);

  afterAll(async () => {
    await backend.teardown();
  }, 60_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('creates, normalizes defaults, queries case-sensitively, updates, appends options safely, and deletes', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const datasetId = createEntityId();
    const otherDatasetId = createEntityId();

    const created = await repo.create({
      teamId: teamId.toUpperCase(),
      datasetId: datasetId.toUpperCase(),
      tag: '  security  '
    });
    expect(created).toMatchObject({
      teamId,
      datasetId,
      tag: 'security',
      tagType: DatasetCollectionTagTypeEnum.string,
      options: [],
      fromMigration: false
    });

    const carrier = await repo.create({
      teamId,
      datasetId,
      tag: 'default_tag',
      tagType: DatasetCollectionTagTypeEnum.array,
      options: ['legacy-a'],
      fromMigration: true
    });
    expect(carrier.fromMigration).toBe(true);
    expect(carrier.options).toEqual(['legacy-a']);

    // 验证 utf8mb4_bin / Mongo 区分大小写等值语义：同一 dataset 下允许同时存在 'security' 与 'Security'
    const casedTag = await repo.create({
      teamId,
      datasetId,
      tag: 'Security'
    });
    expect(await repo.findByName({ teamId, datasetId, tag: 'Security' })).toEqual(casedTag);

    // 另一团队/知识库允许同名标签
    const otherTag = await repo.create({
      teamId: otherTeamId,
      datasetId: otherDatasetId,
      tag: 'security'
    });
    expect(otherTag.teamId).toBe(otherTeamId);

    expect(await repo.findById({ id: created._id, teamId, datasetId })).toEqual(created);
    expect(await repo.findById({ id: created._id, teamId: otherTeamId, datasetId })).toBeNull();
    expect(await repo.findById({ id: 'invalid-id', teamId, datasetId })).toBeNull();

    expect(await repo.findByName({ teamId, datasetId, tag: 'security' })).toEqual(created);
    expect(
      await repo.findByName({ teamId, datasetId, tag: 'security', excludeId: 'invalid-exclude' })
    ).toEqual(created);
    expect(
      await repo.findByName({ teamId, datasetId, tag: 'security', excludeId: created._id })
    ).toBeNull();
    expect(await repo.findMigrationCarrier({ teamId, datasetId })).toEqual(carrier);

    const listed = await repo.listByDataset({ teamId, datasetId });
    expect(listed.map((item) => item._id)).toEqual([created._id, carrier._id, casedTag._id]);

    expect(
      (await repo.findByNames({ teamId, datasetId, tags: ['security', 'missing'] })).length
    ).toBe(1);
    expect(
      await repo.findByIds({
        teamId,
        datasetId,
        ids: [created._id, carrier._id, 'not-an-oid'],
        tagType: DatasetCollectionTagTypeEnum.array
      })
    ).toEqual([carrier]);

    const typeRows = await repo.findTypesByIds({
      teamId,
      datasetId,
      ids: [created._id, carrier._id, 'not-an-oid']
    });
    expect(typeRows).toHaveLength(2);
    expect(typeRows).toEqual(
      expect.arrayContaining([
        { _id: created._id, tagType: DatasetCollectionTagTypeEnum.string },
        { _id: carrier._id, tagType: DatasetCollectionTagTypeEnum.array }
      ])
    );

    const nameRows = await repo.findNamesByDatasetAndIds({
      teamId,
      datasetId,
      ids: [created._id, carrier._id, 'legacy-non-oid']
    });
    expect(nameRows).toHaveLength(2);
    expect(nameRows).toEqual(
      expect.arrayContaining([
        { _id: created._id, tag: 'security' },
        { _id: carrier._id, tag: 'default_tag' }
      ])
    );

    // 窄投影查询不得读取或校验无关字段（即使 options 损坏也不影响 findTypesByIds / findNamesByDatasetAndIds）
    const corruptedOptId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: datasetCollectionTagV2MongoCollection.name,
            row: {
              _id: new Types.ObjectId(corruptedOptId),
              teamId: new Types.ObjectId(teamId),
              datasetId: new Types.ObjectId(datasetId),
              tag: 'corrupted-options-tag',
              tagType: DatasetCollectionTagTypeEnum.number,
              options: 123,
              fromMigration: false
            }
          }
        : {
            table: DatasetCollectionTagV2TableName,
            row: {
              _id: corruptedOptId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'corrupted-options-tag',
              tag_type: DatasetCollectionTagTypeEnum.number,
              options: JSON.stringify(123),
              from_migration: 0
            }
          }
    );
    await expect(repo.findById({ id: corruptedOptId, teamId, datasetId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
    expect(await repo.findByIds({ teamId, datasetId, ids: [corruptedOptId] })).toEqual([]);
    expect(await repo.findTypesByIds({ teamId, datasetId, ids: [corruptedOptId] })).toEqual([
      { _id: corruptedOptId, tagType: DatasetCollectionTagTypeEnum.number }
    ]);
    expect(
      await repo.findNamesByDatasetAndIds({ teamId, datasetId, ids: [corruptedOptId] })
    ).toEqual([{ _id: corruptedOptId, tag: 'corrupted-options-tag' }]);
    await repo.deleteById({ id: corruptedOptId, teamId, datasetId });

    expect(
      await repo.findNamesByDatasetAndIds({
        teamId: otherTeamId,
        datasetId,
        ids: [created._id]
      })
    ).toEqual([]);
    expect(
      await repo.findNamesByDatasetAndIds({
        teamId: 'invalid-team',
        datasetId,
        ids: [created._id]
      })
    ).toEqual([]);

    // findForCollectionFilter: 覆盖仅 tag、仅 fromMigration、以及两者组合
    expect(
      await repo.findForCollectionFilter({
        teamId,
        datasetIds: [datasetId],
        tags: ['security'],
        includeMigrationCarrier: false
      })
    ).toEqual([
      {
        _id: created._id,
        datasetId,
        tag: 'security',
        tagType: DatasetCollectionTagTypeEnum.string,
        fromMigration: false
      }
    ]);
    expect(
      await repo.findForCollectionFilter({
        teamId,
        datasetIds: [datasetId],
        tags: [],
        includeMigrationCarrier: true
      })
    ).toEqual([
      {
        _id: carrier._id,
        datasetId,
        tag: 'default_tag',
        tagType: DatasetCollectionTagTypeEnum.array,
        fromMigration: true
      }
    ]);
    expect(
      (
        await repo.findForCollectionFilter({
          teamId,
          datasetIds: [datasetId],
          tags: ['security'],
          includeMigrationCarrier: true
        })
      ).length
    ).toBe(2);

    // updateById 覆盖 tag 与 options（含值不变时匹配行仍返回 true）
    expect(
      await repo.updateById({
        id: carrier._id,
        teamId,
        datasetId,
        tag: 'default_tag',
        options: ['legacy-a', 'legacy-b']
      })
    ).toBe(true);
    expect(
      await repo.updateById({
        id: carrier._id,
        teamId,
        datasetId,
        tag: 'default_tag',
        options: ['legacy-a', 'legacy-b']
      })
    ).toBe(true);
    expect(await repo.updateById({ id: otherTag._id, teamId, datasetId, tag: 'x' })).toBe(false);

    // addOptions 去重合并
    expect(
      await repo.addOptions({
        id: carrier._id,
        teamId,
        datasetId,
        options: [' legacy-b ', 'legacy-c', ' ', 'legacy-c']
      })
    ).toBe(true);
    expect((await repo.findById({ id: carrier._id, teamId, datasetId }))?.options).toEqual([
      'legacy-a',
      'legacy-b',
      'legacy-c'
    ]);

    // 验证历史脏数据 options: null 与旧字符串 options 时执行 addOptions 不抛错并保留有效历史值
    const dirtyNullId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: datasetCollectionTagV2MongoCollection.name,
            row: {
              _id: new Types.ObjectId(dirtyNullId),
              teamId: new Types.ObjectId(teamId),
              datasetId: new Types.ObjectId(datasetId),
              tag: 'dirty-null-options',
              tagType: DatasetCollectionTagTypeEnum.array,
              options: null,
              fromMigration: false
            }
          }
        : {
            table: DatasetCollectionTagV2TableName,
            row: {
              _id: dirtyNullId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'dirty-null-options',
              tag_type: DatasetCollectionTagTypeEnum.array,
              options: null,
              from_migration: 0
            }
          }
    );
    const dirtyDoc = await repo.findByName({ teamId, datasetId, tag: 'dirty-null-options' });
    expect(dirtyDoc?.options).toBeUndefined();
    expect(dirtyDoc).not.toBeNull();
    if (dirtyDoc) {
      expect(
        await repo.addOptions({
          id: dirtyDoc._id,
          teamId,
          datasetId,
          options: ['repaired-opt', 'repaired-opt']
        })
      ).toBe(true);
      expect((await repo.findById({ id: dirtyDoc._id, teamId, datasetId }))?.options).toEqual([
        'repaired-opt'
      ]);
    }

    const dirtyStrId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: datasetCollectionTagV2MongoCollection.name,
            row: {
              _id: new Types.ObjectId(dirtyStrId),
              teamId: new Types.ObjectId(teamId),
              datasetId: new Types.ObjectId(datasetId),
              tag: 'dirty-string-options',
              tagType: DatasetCollectionTagTypeEnum.array,
              options: 'kept-option',
              fromMigration: false
            }
          }
        : {
            table: DatasetCollectionTagV2TableName,
            row: {
              _id: dirtyStrId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'dirty-string-options',
              tag_type: DatasetCollectionTagTypeEnum.array,
              options: JSON.stringify('kept-option'),
              from_migration: 0
            }
          }
    );
    const dirtyStrDoc = await repo.findByName({ teamId, datasetId, tag: 'dirty-string-options' });
    expect(dirtyStrDoc?.options).toEqual(['kept-option']);
    const listedWithDirtyStr = await repo.listByDataset({ teamId, datasetId });
    expect(listedWithDirtyStr.find((doc) => doc.tag === 'dirty-string-options')?.options).toEqual([
      'kept-option'
    ]);
    if (dirtyStrDoc) {
      expect(
        await repo.addOptions({
          id: dirtyStrDoc._id,
          teamId,
          datasetId,
          options: ['kept-option', 'appended-opt']
        })
      ).toBe(true);
      expect((await repo.findById({ id: dirtyStrDoc._id, teamId, datasetId }))?.options).toEqual([
        'kept-option',
        'appended-opt'
      ]);
    }

    // createMany 与默认 options 形态保持一致（空数组 []）
    expect(
      await repo.createMany({
        items: [
          { teamId, datasetId, tag: 'batch-1' },
          { teamId, datasetId, tag: 'batch-2', tagType: DatasetCollectionTagTypeEnum.number }
        ]
      })
    ).toBe(2);

    const batchDocs = await repo.findByNames({
      teamId,
      datasetId,
      tags: ['batch-1', 'batch-2']
    });
    expect(batchDocs).toHaveLength(2);
    expect(batchDocs.every((doc) => Array.isArray(doc.options) && doc.options.length === 0)).toBe(
      true
    );

    expect(
      await repo.deleteByIds({
        teamId,
        datasetId,
        ids: [batchDocs[0]._id]
      })
    ).toBe(1);
    expect(await repo.deleteById({ id: batchDocs[1]._id, teamId, datasetId })).toBe(true);
    expect(await repo.deleteById({ id: batchDocs[1]._id, teamId, datasetId })).toBe(false);

    // deleteByDatasets 不会误删其他团队数据
    expect(await repo.deleteByDatasets({ teamId, datasetIds: [datasetId] })).toBe(5);
    expect(
      await repo.findById({ id: otherTag._id, teamId: otherTeamId, datasetId: otherDatasetId })
    ).toEqual(otherTag);
  });

  it('persists and queries across >500 chunk boundaries cleanly', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const totalCount = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1;
    const tags = Array.from({ length: totalCount }, (_, index) => `chunk-tag-${index}`);

    expect(
      await repo.createMany({
        items: tags.map((tag) => ({ teamId, datasetId, tag }))
      })
    ).toBe(totalCount);

    const foundByNames = await repo.findByNames({ teamId, datasetId, tags });
    expect(foundByNames).toHaveLength(totalCount);

    const allIds = foundByNames.map((row) => row._id);
    expect(await repo.findByIds({ teamId, datasetId, ids: allIds })).toHaveLength(totalCount);
    expect(await repo.findTypesByIds({ teamId, datasetId, ids: allIds })).toHaveLength(totalCount);
    expect(await repo.findNamesByDatasetAndIds({ teamId, datasetId, ids: allIds })).toHaveLength(
      totalCount
    );
    expect(
      await repo.findForCollectionFilter({ teamId, datasetIds: [datasetId], tags })
    ).toHaveLength(totalCount);
    expect(await repo.deleteByIds({ teamId, datasetId, ids: allIds })).toBe(totalCount);
    expect(await repo.listByDataset({ teamId, datasetId })).toEqual([]);
  });

  it('normalizes historical missing/null tagType to string and degrades unknown tagType to unknown', async () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const datasetId = createEntityId();

    expect(
      DatasetCollectionTagV2ReadSchema.parse({
        _id: new Types.ObjectId(id),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'legacy-shape',
        options: null
      })
    ).toEqual({
      _id: id,
      teamId,
      datasetId,
      tag: 'legacy-shape',
      tagType: DatasetCollectionTagTypeEnum.string,
      options: undefined,
      fromMigration: false
    });
    expect(
      DatasetCollectionTagV2ReadSchema.parse({
        _id: new Types.ObjectId(id),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'legacy-string-opt',
        tagType: null,
        options: ' kept-option '
      })
    ).toMatchObject({
      tagType: DatasetCollectionTagTypeEnum.string,
      options: ['kept-option']
    });
    expect(
      DatasetCollectionTagV2ReadSchema.parse({
        _id: new Types.ObjectId(id),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'future-tag',
        tagType: 'boolean'
      }).tagType
    ).toBe(UNKNOWN_ENUM_VALUE);

    const nullId = createEntityId();
    const unknownId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: datasetCollectionTagV2MongoCollection.name,
            row: {
              _id: new Types.ObjectId(nullId),
              teamId: new Types.ObjectId(teamId),
              datasetId: new Types.ObjectId(datasetId),
              tag: 'persisted-null-type',
              tagType: null
            }
          }
        : {
            table: DatasetCollectionTagV2TableName,
            row: {
              _id: nullId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'persisted-null-type',
              tag_type: null,
              options: null,
              from_migration: null
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: datasetCollectionTagV2MongoCollection.name,
            row: {
              _id: new Types.ObjectId(unknownId),
              teamId: new Types.ObjectId(teamId),
              datasetId: new Types.ObjectId(datasetId),
              tag: 'persisted-unknown-type',
              tagType: 'boolean'
            }
          }
        : {
            table: DatasetCollectionTagV2TableName,
            row: {
              _id: unknownId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'persisted-unknown-type',
              tag_type: 'boolean',
              options: null,
              from_migration: 0
            }
          }
    );

    const nullRow = await repo.findById({ id: nullId, teamId, datasetId });
    expect(nullRow?.tagType).toBe(DatasetCollectionTagTypeEnum.string);
    expect(nullRow?.fromMigration).toBe(false);
    expect((await repo.findById({ id: unknownId, teamId, datasetId }))?.tagType).toBe(
      UNKNOWN_ENUM_VALUE
    );

    const typedRows = await repo.findTypesByIds({
      teamId,
      datasetId,
      ids: [nullId, unknownId]
    });
    expect(new Map(typedRows.map((row) => [row._id, row.tagType]))).toEqual(
      new Map<string, string>([
        [nullId, DatasetCollectionTagTypeEnum.string],
        [unknownId, UNKNOWN_ENUM_VALUE]
      ])
    );

    const filterRows = await repo.findForCollectionFilter({
      teamId,
      datasetIds: [datasetId],
      tags: ['persisted-null-type', 'persisted-unknown-type']
    });
    expect(new Map(filterRows.map((row) => [row.tag, row.tagType]))).toEqual(
      new Map<string, string>([
        ['persisted-null-type', DatasetCollectionTagTypeEnum.string],
        ['persisted-unknown-type', UNKNOWN_ENUM_VALUE]
      ])
    );
  });

  it('maps unique index violations to DbUniqueConflictError on create, createMany, and updateById (non-tx & tx rollback)', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const first = await repo.create({ teamId, datasetId, tag: 'priority' });
    const second = await repo.create({ teamId, datasetId, tag: 'owner' });

    await expect(repo.create({ teamId, datasetId, tag: 'priority' })).rejects.toBeInstanceOf(
      DbUniqueConflictError
    );

    await expect(
      repo.createMany({
        items: [{ teamId, datasetId, tag: 'priority' }]
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    await expect(
      repo.updateById({
        id: second._id,
        teamId,
        datasetId,
        tag: 'priority'
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // 事务内发生唯一键冲突时抛出 DbUniqueConflictError 并回滚整个事务
    await expect(
      runInTransaction(async (tx) => {
        await repo.create({ teamId, datasetId, tag: 'tx-temp', tx });
        await repo.create({ teamId, datasetId, tag: 'priority', tx });
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    expect(await repo.findByName({ teamId, datasetId, tag: 'tx-temp' })).toBeNull();
    expect(await repo.findById({ id: first._id, teamId, datasetId })).toEqual(first);
  });

  it('rejects malformed write input and unknown tagType with ZodError', async () => {
    const id = createEntityId();
    await expect(
      repo.create({ teamId: 'bad-id', datasetId: id, tag: 'safety' })
    ).rejects.toBeInstanceOf(ZodError);
    await expect(repo.create({ teamId: id, datasetId: id, tag: '   ' })).rejects.toBeInstanceOf(
      ZodError
    );

    const createErr = await repo
      .create({
        teamId: id,
        datasetId: id,
        tag: 'bad-type',
        // @ts-expect-error verify runtime Zod rejection on invalid tagType
        tagType: 'boolean'
      })
      .catch((error: unknown) => error);
    expect(createErr).toBeInstanceOf(ZodError);
    expect((createErr as ZodError).issues[0]).toMatchObject({
      code: 'invalid_value',
      path: ['tagType']
    });

    const createManyErr = await repo
      .createMany({
        items: [
          {
            teamId: id,
            datasetId: id,
            tag: 'bad-type',
            // @ts-expect-error verify runtime Zod rejection on invalid tagType
            tagType: 'boolean'
          }
        ]
      })
      .catch((error: unknown) => error);
    expect(createManyErr).toBeInstanceOf(ZodError);
    expect((createManyErr as ZodError).issues[0]).toMatchObject({
      code: 'invalid_value',
      path: ['items', 0, 'tagType']
    });
  });

  it('supports runInTransaction commit/afterCommit, rollback, active-tx reads, and rejects mismatched DbSessions', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();

    await expect(
      runInTransaction(async (tx) => {
        const created = await repo.create({
          teamId,
          datasetId,
          tag: 'rollback-tag',
          tagType: DatasetCollectionTagTypeEnum.array,
          tx
        });
        await repo.addOptions({
          id: created._id,
          teamId,
          datasetId,
          options: ['opt1'],
          tx
        });
        throw new Error('force-rollback');
      })
    ).rejects.toThrow('force-rollback');
    expect(await repo.findByName({ teamId, datasetId, tag: 'rollback-tag' })).toBeNull();

    const afterCommitSpy = vi.fn();
    const committed = await runInTransaction(async (tx) => {
      tx.afterCommit(afterCommitSpy);
      const created = await repo.create({
        teamId,
        datasetId,
        tag: 'tx-tag',
        tagType: DatasetCollectionTagTypeEnum.array,
        tx
      });
      await repo.addOptions({
        id: created._id,
        teamId,
        datasetId,
        options: ['alpha'],
        tx
      });
      const inTx = await repo.findById({
        id: created._id,
        teamId,
        datasetId,
        tx,
        useReadReplica: true
      });
      expect(inTx?.options).toEqual(['alpha']);
      return created;
    });

    expect(afterCommitSpy).toHaveBeenCalledTimes(1);
    expect((await repo.findById({ id: committed._id, teamId, datasetId }))?.options).toEqual([
      'alpha'
    ]);

    const wrongDialectTx = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    await expect(
      repo.findById({ id: committed._id, teamId, datasetId, tx: wrongDialectTx })
    ).rejects.toThrow(DbConfigurationError);

    const wrongDatasourceTx = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: {}
    }).session;
    await expect(
      repo.create({ teamId, datasetId, tag: 'wrong-ds', tx: wrongDatasourceTx })
    ).rejects.toThrow(DbConfigurationError);
  });
});

describe('DatasetCollectionTagV2Repository MongoDB legacy upgrade, bidirectional compat & explain', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy index in place with zero drift, supports bidirectional old/new reads, and uses indexes cleanly', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) return;

      const LegacySchema = new Schema({
        teamId: { type: Schema.Types.ObjectId, required: true },
        datasetId: { type: Schema.Types.ObjectId, required: true },
        tag: { type: String, required: true },
        tagType: {
          type: String,
          default: DatasetCollectionTagTypeEnum.string,
          enum: Object.values(DatasetCollectionTagTypeEnum)
        },
        options: { type: [String] },
        fromMigration: { type: Boolean, default: false }
      });
      LegacySchema.index({ teamId: 1, datasetId: 1, tag: 1 }, { unique: true });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('dataset_collection_tags_v2', LegacySchema);
      expect(legacyModel.collection.name).toBe(datasetCollectionTagV2MongoCollection.name);
      await legacyModel.createIndexes();

      const legacyId = createEntityId();
      const teamId = createEntityId();
      const datasetId = createEntityId();
      await legacyModel.create({
        _id: new Types.ObjectId(legacyId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'legacy-tag',
        tagType: DatasetCollectionTagTypeEnum.array,
        options: ['legacy-opt'],
        fromMigration: false
      });

      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: datasetCollectionTagV2MongoCollection,
        legacyIndexes: [{ key: { teamId: 1, datasetId: 1, tag: 1 }, options: { unique: true } }]
      });
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'teamId_1_datasetId_1_tag_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [datasetCollectionTagV2MongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(liveIndexes.find((idx) => idx.name === 'teamId_1_datasetId_1_tag_1')?.unique).toBe(
        true
      );

      const repo = injectRepo(DatasetCollectionTagV2RepoToken);
      const readLegacyByNew = await repo.findById({ id: legacyId, teamId, datasetId });
      expect(readLegacyByNew).toEqual({
        _id: legacyId,
        teamId,
        datasetId,
        tag: 'legacy-tag',
        tagType: DatasetCollectionTagTypeEnum.array,
        options: ['legacy-opt'],
        fromMigration: false
      });

      const createdByNew = await repo.create({
        teamId,
        datasetId,
        tag: 'new-tag',
        tagType: DatasetCollectionTagTypeEnum.number
      });
      const readNewByLegacy = await legacyModel.findById(createdByNew._id).lean();
      expect(readNewByLegacy).toMatchObject({
        tag: 'new-tag',
        tagType: DatasetCollectionTagTypeEnum.number,
        fromMigration: false
      });

      const noiseTeamId = createEntityId();
      const noiseDatasetId = createEntityId();
      await repo.createMany({
        items: Array.from({ length: 20 }, (_, idx) => ({
          teamId: noiseTeamId,
          datasetId: noiseDatasetId,
          tag: `noise-${idx}`
        }))
      });

      const model = getDbRuntime().bindMongoModel<
        DatasetCollectionTagV2MongoDoc,
        Model<DatasetCollectionTagV2MongoDoc>
      >(datasetCollectionTagV2MongoCollection);

      const findSpy = vi.spyOn(model, 'find');
      const findOneSpy = vi.spyOn(model, 'findOne');
      try {
        await repo.findById({ id: createdByNew._id, teamId, datasetId });
        expect(findOneSpy).toHaveBeenCalledWith(
          expect.anything(),
          {
            _id: 1,
            teamId: 1,
            datasetId: 1,
            tag: 1,
            tagType: 1,
            options: 1,
            fromMigration: 1
          },
          expect.anything()
        );
        await repo.findTypesByIds({ teamId, datasetId, ids: [legacyId] });
        expect(findSpy).toHaveBeenNthCalledWith(
          1,
          expect.anything(),
          { _id: 1, tagType: 1 },
          expect.anything()
        );
        await repo.findNamesByDatasetAndIds({ datasetId, ids: [legacyId] });
        expect(findSpy).toHaveBeenNthCalledWith(
          2,
          expect.anything(),
          { _id: 1, tag: 1 },
          expect.anything()
        );
        await repo.findForCollectionFilter({
          teamId,
          datasetIds: [datasetId],
          tags: ['new-tag'],
          includeMigrationCarrier: false
        });
        expect(findSpy).toHaveBeenNthCalledWith(
          3,
          expect.anything(),
          {
            _id: 1,
            datasetId: 1,
            tag: 1,
            tagType: 1,
            fromMigration: 1
          },
          expect.anything()
        );
      } finally {
        findSpy.mockRestore();
        findOneSpy.mockRestore();
      }

      const findByIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findById({ id: createdByNew._id, teamId, datasetId })
      });
      expect(findByIdPlan.explain.hasCollscan).toBe(false);
      expect(findByIdPlan.explain.usesIndex('_id_')).toBe(true);

      const findByNamePlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByName({ teamId, datasetId, tag: 'new-tag' })
      });
      expect(findByNamePlan.explain.hasCollscan).toBe(false);
      expect(findByNamePlan.explain.hasSort).toBe(false);
      expect(findByNamePlan.explain.usesIndex('teamId_1_datasetId_1_tag_1')).toBe(true);

      const listPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByDataset({ teamId, datasetId })
      });
      expect(listPlan.explain.hasCollscan).toBe(false);
      expect(listPlan.explain.usesIndex('teamId_1_datasetId_1_tag_1')).toBe(true);

      const findByNamesPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findByNames({ teamId, datasetId, tags: ['legacy-tag', 'new-tag'] })
      });
      expect(findByNamesPlan.explain.hasCollscan).toBe(false);
      expect(findByNamesPlan.explain.hasSort).toBe(false);
      expect(findByNamesPlan.explain.usesIndex('teamId_1_datasetId_1_tag_1')).toBe(true);

      const findByIdsPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findByIds({ teamId, datasetId, ids: [legacyId, createdByNew._id] })
      });
      expect(findByIdsPlan.explain.hasCollscan).toBe(false);
      expect(
        findByIdsPlan.explain.usesIndex('_id_') ||
          findByIdsPlan.explain.usesIndex('teamId_1_datasetId_1_tag_1')
      ).toBe(true);

      const findNamesPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findNamesByDatasetAndIds({ datasetId, ids: [legacyId, createdByNew._id] })
      });
      expect(findNamesPlan.explain.hasCollscan).toBe(false);
      expect(findNamesPlan.explain.usesIndex('_id_')).toBe(true);

      const filterPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findForCollectionFilter({
            teamId,
            datasetIds: [datasetId],
            tags: ['new-tag'],
            includeMigrationCarrier: false
          })
      });
      expect(filterPlan.explain.hasCollscan).toBe(false);
      expect(filterPlan.explain.hasSort).toBe(false);
      expect(filterPlan.explain.usesIndex('teamId_1_datasetId_1_tag_1')).toBe(true);

      const updatePlan = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.updateById({
            id: createdByNew._id,
            teamId,
            datasetId,
            tag: 'new-tag-renamed'
          })
      });
      expect(updatePlan.explain.hasCollscan).toBe(false);
      expect(updatePlan.explain.usesIndex('_id_')).toBe(true);

      const addOptionsPlan = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.addOptions({
            id: legacyId,
            teamId,
            datasetId,
            options: ['opt-extra']
          })
      });
      expect(addOptionsPlan.explain.hasCollscan).toBe(false);
      expect(addOptionsPlan.explain.usesIndex('_id_')).toBe(true);

      const deleteByIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'deleteOne',
        run: () => repo.deleteById({ id: createdByNew._id, teamId, datasetId })
      });
      expect(deleteByIdPlan.explain.hasCollscan).toBe(false);
      expect(deleteByIdPlan.explain.usesIndex('_id_')).toBe(true);

      const deleteByDatasetsPlan = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByDatasets({ teamId, datasetIds: [datasetId] })
      });
      expect(deleteByDatasetsPlan.explain.hasCollscan).toBe(false);
      expect(deleteByDatasetsPlan.explain.usesIndex('teamId_1_datasetId_1_tag_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
