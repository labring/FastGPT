import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import {
  closeDbRuntime,
  configureDbRuntime,
  getConfiguredDbRuntime,
  getDbRuntime
} from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import {
  DatasetCollectionTagV2ReadSchema,
  type DatasetCollectionTagV2Repository,
  type ListDatasetCollectionTagsV2ForCatalogInput,
  type ListDatasetCollectionTagsV2ForCatalogResult
} from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';
import {
  datasetCollectionTagV2MongoCollection,
  type DatasetCollectionTagV2MongoDoc
} from '../../../../db/repos/datasetCollectionTagV2/mongo/schema';
import {
  DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_V2_OPTION_TAG_HASH_KEY,
  DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY,
  DatasetCollectionTagV2OptionTableName,
  DatasetCollectionTagV2TableName,
  type DatasetCollectionTagV2Database
} from '../../../../db/repos/datasetCollectionTagV2/oceanbase/table';

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

describe('DatasetCollectionTagV2Repository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDLs for tag parent and options child tables with fg_ keys', () => {
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `dataset_collection_tags_v2`'
    );
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain('`tag` MEDIUMTEXT NOT NULL');
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain(
      '`tag_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`tag`, 256)) STORED'
    );
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain(
      `UNIQUE KEY \`${DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY}\` (\`team_id\`, \`dataset_id\`, \`tag_hash\`)`
    );
    expect(DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `dataset_collection_tag_v2_options`'
    );
    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).toContain('`value` MEDIUMTEXT NOT NULL');
    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).toContain(
      '`value_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`value`, 256)) STORED'
    );
    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).toContain(
      'KEY `fg_ds_tag_v2_opt_tag_hash` (`tag_id`, `value_hash`)'
    );
    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).not.toContain(
      `UNIQUE KEY \`${DATASET_COLLECTION_TAG_V2_OPTION_TAG_HASH_KEY}\``
    );
    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).toContain(
      'KEY `fg_ds_tag_v2_opt_tag_pos` (`tag_id`, `position`, `_id`)'
    );
    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).toContain(
      'KEY `fg_ds_tag_v2_opt_team_ds` (`team_id`, `dataset_id`, `tag_id`)'
    );
    expect(DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles narrow/full queries, parent-first child reads, hash collision guards, bounded ORxIN, and incremental FOR UPDATE addOptions without Docker', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const validId = createEntityId();
    const corruptedId = createEntityId();
    const dupTag = 'dup-tag';
    const collidingTag = 'colliding-other-tag';
    const literalJsonOptions = ['[]', '{"a":1}', '123', 'true', 'null'];

    const storedOptions: Array<{
      _id: string;
      team_id: string;
      dataset_id: string;
      tag_id: string;
      position: number;
      value: string;
      value_hash: string;
    }> = [];
    let forceOptionCollision = false;

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (
        q.sql.startsWith('insert into `dataset_collection_tags_v2`') &&
        q.parameters.includes(dupTag)
      ) {
        throw Object.assign(
          new Error(
            `Duplicate entry 'x' for key '${DatasetCollectionTagV2TableName}.${DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY}'`
          ),
          { code: 'ER_DUP_ENTRY', errno: 1062 }
        );
      }
      if (q.sql.startsWith('insert into `dataset_collection_tag_v2_options`')) {
        for (let idx = 0; idx < q.parameters.length; idx += 6) {
          storedOptions.push({
            _id: String(q.parameters[idx]),
            team_id: String(q.parameters[idx + 1]),
            dataset_id: String(q.parameters[idx + 2]),
            tag_id: String(q.parameters[idx + 3]),
            position: Number(q.parameters[idx + 4]),
            value: String(q.parameters[idx + 5]),
            value_hash: sha256(String(q.parameters[idx + 5]))
          });
        }
        return { rows: [], numAffectedRows: BigInt(q.parameters.length / 6) };
      }
      if (q.sql.startsWith('update `dataset_collection_tags_v2`')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.startsWith('delete from `dataset_collection_tag_v2_options`')) {
        return { rows: [], numAffectedRows: 0n };
      }
      if (q.sql.includes('from `dataset_collection_tag_v2_options`')) {
        if (q.sql.includes('max(`position`)')) {
          const tagId = String(q.parameters[0]);
          const matching = storedOptions.filter((row) => row.tag_id === tagId);
          const maxPos =
            matching.length === 0 ? null : Math.max(...matching.map((row) => row.position));
          return { rows: [{ max_pos: maxPos }] };
        }
        if (q.sql.includes('`value_hash` in')) {
          const tagId = String(q.parameters[0]);
          const hashes = new Set(q.parameters.slice(1).map(String));
          if (forceOptionCollision) {
            return {
              rows: [
                {
                  value_hash: String(q.parameters[1]),
                  value: 'colliding-option-value'
                }
              ]
            };
          }
          return {
            rows: storedOptions
              .filter((row) => row.tag_id === tagId && hashes.has(row.value_hash))
              .map((row) => ({ value_hash: row.value_hash, value: row.value }))
          };
        }
        const tagIds = new Set(q.parameters.map(String));
        return {
          rows: storedOptions
            .filter((row) => tagIds.has(row.tag_id))
            .sort((a, b) => a.position - b.position)
            .map((row) => ({ tag_id: row.tag_id, value: row.value }))
        };
      }
      if (q.sql.includes('for update')) {
        return { rows: [{ _id: validId }] };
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
            },
            {
              _id: corruptedId,
              dataset_id: datasetId,
              tag: collidingTag,
              tag_type: 'string',
              from_migration: 0
            }
          ]
        };
      }
      if (q.sql.includes('`tag_hash` in')) {
        return {
          rows: [
            {
              _id: validId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'security',
              tag_type: 'string',
              from_migration: 0,
              option_value: null
            },
            {
              _id: corruptedId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: collidingTag,
              tag_type: 'string',
              from_migration: 0,
              option_value: null
            }
          ]
        };
      }
      if (q.sql.includes('where `dataset_collection_tags_v2`.`_id` = ?')) {
        if (q.parameters[0] === corruptedId) {
          return {
            rows: [
              {
                _id: corruptedId,
                team_id: teamId,
                dataset_id: datasetId,
                tag: 'bad-row',
                tag_type: 'string',
                from_migration: 99,
                option_value: null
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
              from_migration: null,
              option_value: null
            }
          ]
        };
      }
      if (q.sql.includes('left join `dataset_collection_tag_v2_options`')) {
        return {
          rows: [
            {
              _id: validId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'security',
              tag_type: 'string',
              from_migration: 1,
              option_value: null
            },
            {
              _id: corruptedId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'bad-row',
              tag_type: 'string',
              from_migration: 99,
              option_value: null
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

    // 窄投影 SQL 列断言且绝不查询选项子表
    const queriesBeforeNarrow = queries.length;
    const types = await repo.findTypesByIds({ teamId, datasetId, ids: [validId] });
    expect(types).toEqual([{ _id: validId, tagType: DatasetCollectionTagTypeEnum.array }]);
    expect(queries.at(-1)?.sql).toContain('select `_id`, `tag_type`');

    const names = await repo.findNamesByDatasetAndIds({ teamId, datasetId, ids: [validId] });
    expect(names).toEqual([{ _id: validId, tag: 'security' }]);
    expect(queries.at(-1)?.sql).toContain('select `_id`, `tag`');

    // findForCollectionFilter 回表过滤原值，剔除同哈希不同名假阳性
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
    expect(
      queries
        .slice(queriesBeforeNarrow)
        .some((entry) => entry.sql.includes(DatasetCollectionTagV2OptionTableName))
    ).toBe(false);

    // findByNames 过滤哈希碰撞假阳性
    const byNames = await repo.findByNames({ teamId, datasetId, tags: ['security'] });
    expect(byNames.map((row) => row.tag)).toEqual(['security']);

    // OR × IN 组合查询必须遵守参数预算（单条 SQL 占位符 <= 500）
    const queriesBeforeBudget = queries.length;
    const manyDatasetIds = Array.from({ length: 300 }, () => createEntityId());
    const manyTags = Array.from({ length: 200 }, (_, i) => `t-${i}`);
    await repo.findForCollectionFilter({
      teamId,
      datasetIds: manyDatasetIds,
      tags: manyTags,
      includeMigrationCarrier: true
    });
    for (const entry of queries.slice(queriesBeforeBudget)) {
      expect(entry.parameters.length).toBeLessThanOrEqual(500);
    }

    // 单行 Fail-Fast vs 列表 Warn & Skip，且使用单条 LEFT JOIN 快照查询（不含 select *）
    await expect(repo.findById({ id: corruptedId, teamId, datasetId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
    const queriesBeforeList = queries.length;
    const listed = await repo.listByDataset({ teamId, datasetId });
    const listQueries = queries.slice(queriesBeforeList);
    expect(listQueries).toHaveLength(1);
    expect(listQueries[0]?.sql).toContain('from `dataset_collection_tags_v2`');
    expect(listQueries[0]?.sql).toContain('left join `dataset_collection_tag_v2_options`');
    expect(listQueries[0]?.sql).not.toContain('select *');
    expect(listed).toEqual([
      {
        _id: validId,
        teamId,
        datasetId,
        tag: 'security',
        tagType: DatasetCollectionTagTypeEnum.string,
        options: [],
        fromMigration: true
      }
    ]);

    // addOptions FOR UPDATE 锁语义（禁止 SKIP LOCKED）、明文写入 JSON 标量字符串、按增量去重追加
    await expect(
      repo.addOptions({
        id: validId,
        teamId,
        datasetId,
        options: [...literalJsonOptions, '[]']
      })
    ).resolves.toBe(true);
    const lockQuery = queries.find((entry) => entry.sql.includes('for update'));
    expect(lockQuery?.sql).toContain('for update');
    expect(lockQuery?.sql).not.toContain('skip locked');
    expect(storedOptions.map((row) => row.value)).toEqual(literalJsonOptions);

    // 幂等重复追加不写入任何 INSERT/UPDATE
    const queriesBeforeNoop = queries.length;
    await expect(
      repo.addOptions({ id: validId, teamId, datasetId, options: ['[]', '{"a":1}'] })
    ).resolves.toBe(true);
    expect(
      queries
        .slice(queriesBeforeNoop)
        .some((entry) => entry.sql.startsWith('insert') || entry.sql.startsWith('update'))
    ).toBe(false);

    // 哈希碰撞守卫：value_hash 命中但原值不同必须 fail-closed 抛错
    forceOptionCollision = true;
    await expect(
      repo.addOptions({ id: validId, teamId, datasetId, options: ['new-distinct'] })
    ).rejects.toThrow('hash collision');
    forceOptionCollision = false;

    // create 省略 options 时与 Mongo/createMany 保持一致默认返回空数组 [] 且不写子表
    const queriesBeforeCreate = queries.length;
    const createdDefault = await repo.create({
      teamId,
      datasetId,
      tag: 'default-empty-options'
    });
    expect(createdDefault.options).toEqual([]);
    expect(
      queries
        .slice(queriesBeforeCreate)
        .some((entry) => entry.sql.includes(DatasetCollectionTagV2OptionTableName))
    ).toBe(false);

    // 整组写入保留重复选项与原序（create / createMany / updateById），仅 addOptions 去重追加
    const dupOptionsInput = ['A', 'A', 'B'];
    const dupInsertStart = storedOptions.length;
    const dupCreated = await repo.create({
      teamId,
      datasetId,
      tag: 'dup-options-create',
      tagType: DatasetCollectionTagTypeEnum.array,
      options: dupOptionsInput
    });
    expect(dupCreated.options).toEqual(dupOptionsInput);
    expect(storedOptions.slice(dupInsertStart).map((row) => row.value)).toEqual(dupOptionsInput);

    const dupManyStart = storedOptions.length;
    await repo.createMany({
      items: [
        {
          teamId,
          datasetId,
          tag: 'dup-options-create-many',
          tagType: DatasetCollectionTagTypeEnum.array,
          options: dupOptionsInput
        }
      ]
    });
    expect(storedOptions.slice(dupManyStart).map((row) => row.value)).toEqual(dupOptionsInput);

    const dupUpdateStart = storedOptions.length;
    await expect(
      repo.updateById({
        id: validId,
        teamId,
        datasetId,
        tag: 'security',
        options: dupOptionsInput
      })
    ).resolves.toBe(true);
    expect(storedOptions.slice(dupUpdateStart).map((row) => row.value)).toEqual(dupOptionsInput);

    // 唯一索引冲突映射保留服务端表名与 constraint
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
    oceanBaseTables: [DatasetCollectionTagV2TableName, DatasetCollectionTagV2OptionTableName],
    oceanBaseDdls: [
      DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL,
      DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL
    ]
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

  // 受限目录读取是可选能力：当前仅 Mongo 实现，OceanBase 侧待适配。
  describe.skipIf(backend.dialect !== 'mongo')('bounded catalog read', () => {
    const readCatalog = async (
      input: ListDatasetCollectionTagsV2ForCatalogInput
    ): Promise<ListDatasetCollectionTagsV2ForCatalogResult> => {
      if (!repo.listForCatalog) throw new Error('listForCatalog is not implemented');
      return repo.listForCatalog(input);
    };

    it('limits the returned rows and the option scale of each tag', async () => {
      const teamId = createEntityId();
      const datasetId = createEntityId();

      await repo.createMany({
        items: [
          {
            teamId,
            datasetId,
            tag: 'tag-0',
            options: Array.from({ length: 6 }, (_, index) => `opt-${index}`)
          },
          {
            teamId,
            datasetId,
            tag: 'tag-1',
            tagType: DatasetCollectionTagTypeEnum.array,
            options: ['a', 'b']
          },
          { teamId, datasetId, tag: 'tag-2' }
        ]
      });

      // 行数上限：最多返回 limit 条；原始行数超过 limit 时给出超限信号。
      const limited = await readCatalog({ teamId, datasetId, limit: 2, maxOptions: 3 });
      expect(limited.rows).toHaveLength(2);
      expect(limited.exceeded).toBe(true);

      // 选项规模上限：单个标签只返回前 maxOptions 个选项。
      const sliced = await readCatalog({ teamId, datasetId, limit: 10, maxOptions: 3 });
      expect(sliced.rows).toHaveLength(3);
      expect(sliced.rows.find((row) => row.tag === 'tag-0')?.options).toEqual([
        'opt-0',
        'opt-1',
        'opt-2'
      ]);
      expect(sliced.exceeded).toBe(false);
    });

    it('returns an empty result for an empty scope and for invalid ids', async () => {
      const teamId = createEntityId();
      const datasetId = createEntityId();

      // 空作用域：没有标签定义。
      expect(await readCatalog({ teamId, datasetId, limit: 10, maxOptions: 3 })).toEqual({
        rows: [],
        exceeded: false
      });

      // 非法 ID：读出口统一返回空结果，不抛 BSONError。
      expect(
        await readCatalog({ teamId: 'bad-id', datasetId: 'bad-id', limit: 10, maxOptions: 3 })
      ).toEqual({ rows: [], exceeded: false });
    });

    it('reports the raw row count as exceeded when dirty rows occupy the read budget', async () => {
      const teamId = createEntityId();
      const datasetId = createEntityId();

      // 脏行：options 里混入数字，读模型解析时整行跳过，但它同样占用读取额度。
      await ctx.insertRawRow({
        table: datasetCollectionTagV2MongoCollection.name,
        row: {
          _id: new Types.ObjectId(createEntityId()),
          teamId: new Types.ObjectId(teamId),
          datasetId: new Types.ObjectId(datasetId),
          tag: 'dirty-tag',
          tagType: DatasetCollectionTagTypeEnum.string,
          options: [123],
          fromMigration: false
        }
      });
      await repo.createMany({
        items: Array.from({ length: 101 }, (_, index) => ({
          teamId,
          datasetId,
          tag: `valid-tag-${index}`
        }))
      });

      // 原始行数超过上限：超限信号必须在解析之前给出，调用方据此直接降级。
      const limited = await readCatalog({ teamId, datasetId, limit: 100, maxOptions: 3 });
      expect(limited.exceeded).toBe(true);
      // 脏行被跳过：解析后的行数少于上限，这正是不能只看解析后长度判超限的原因。
      expect(limited.rows.length).toBeLessThan(100);
    });

    it('reads historical tag shapes with tolerant defaults', async () => {
      const teamId = createEntityId();
      const datasetId = createEntityId();

      // 历史脏形态：缺少 tagType / fromMigration，options 为 null。
      await ctx.insertRawRow({
        table: datasetCollectionTagV2MongoCollection.name,
        row: {
          _id: new Types.ObjectId(createEntityId()),
          teamId: new Types.ObjectId(teamId),
          datasetId: new Types.ObjectId(datasetId),
          tag: 'legacy-tag',
          options: null
        }
      });

      const legacy = await readCatalog({ teamId, datasetId, limit: 10, maxOptions: 3 });
      expect(legacy.exceeded).toBe(false);
      expect(legacy.rows).toHaveLength(1);
      expect(legacy.rows[0]).toMatchObject({
        tag: 'legacy-tag',
        tagType: DatasetCollectionTagTypeEnum.string,
        fromMigration: false
      });
    });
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

    // 窄投影查询不得读取或校验无关字段（即使父行存在脏字段也不影响 findTypesByIds / findNamesByDatasetAndIds）
    const corruptedRowId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: datasetCollectionTagV2MongoCollection.name,
            row: {
              _id: new Types.ObjectId(corruptedRowId),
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
              _id: corruptedRowId,
              team_id: teamId,
              dataset_id: datasetId,
              tag: 'corrupted-options-tag',
              tag_type: DatasetCollectionTagTypeEnum.number,
              from_migration: 99
            }
          }
    );
    await expect(repo.findById({ id: corruptedRowId, teamId, datasetId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
    expect(await repo.findByIds({ teamId, datasetId, ids: [corruptedRowId] })).toEqual([]);
    expect(await repo.findTypesByIds({ teamId, datasetId, ids: [corruptedRowId] })).toEqual([
      { _id: corruptedRowId, tagType: DatasetCollectionTagTypeEnum.number }
    ]);
    expect(
      await repo.findNamesByDatasetAndIds({ teamId, datasetId, ids: [corruptedRowId] })
    ).toEqual([{ _id: corruptedRowId, tag: 'corrupted-options-tag' }]);
    await repo.deleteById({ id: corruptedRowId, teamId, datasetId });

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

    // 验证历史脏数据 options: null 与旧字符串 options（含 JSON 标量形态 '[]'）时读取与追加均不丢失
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
              from_migration: 0
            }
          }
    );
    const dirtyDoc = await repo.findByName({ teamId, datasetId, tag: 'dirty-null-options' });
    expect(dirtyDoc?.options).toEqual(ctx.dialect === 'mongo' ? undefined : []);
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
              options: '[]',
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
              from_migration: 0
            }
          }
    );
    if (ctx.dialect === 'oceanbase') {
      await ctx.insertRawRow({
        table: DatasetCollectionTagV2OptionTableName,
        row: {
          _id: createEntityId(),
          team_id: teamId,
          dataset_id: datasetId,
          tag_id: dirtyStrId,
          position: 0,
          value: '[]'
        }
      });
    }
    const dirtyStrDoc = await repo.findByName({ teamId, datasetId, tag: 'dirty-string-options' });
    expect(dirtyStrDoc?.options).toEqual(['[]']);
    const listedWithDirtyStr = await repo.listByDataset({ teamId, datasetId });
    expect(listedWithDirtyStr.find((doc) => doc.tag === 'dirty-string-options')?.options).toEqual([
      '[]'
    ]);
    if (dirtyStrDoc) {
      expect(
        await repo.addOptions({
          id: dirtyStrDoc._id,
          teamId,
          datasetId,
          options: ['[]', '{"a":1}', '123', 'next']
        })
      ).toBe(true);
      expect((await repo.findById({ id: dirtyStrDoc._id, teamId, datasetId }))?.options).toEqual([
        '[]',
        '{"a":1}',
        '123',
        'next'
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

  it('stores literal JSON scalar option strings, supports >512 char distinct same-prefix tag names, handles concurrent/large addOptions, and verifies option cleanup + SeekDB EXPLAIN', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();

    // 1. JSON 标量形态选项字符串原样往返（禁止二次 JSON 解析）
    const jsonLikeOptions = ['[]', '{"a":1}', '123', 'true', 'null'];
    const jsonTag = await repo.create({
      teamId,
      datasetId,
      tag: 'json-like-options',
      tagType: DatasetCollectionTagTypeEnum.array,
      options: jsonLikeOptions
    });
    expect(jsonTag.options).toEqual(jsonLikeOptions);
    expect((await repo.findById({ id: jsonTag._id, teamId, datasetId }))?.options).toEqual(
      jsonLikeOptions
    );
    await repo.addOptions({
      id: jsonTag._id,
      teamId,
      datasetId,
      options: ['[]', '{"a":1}', 'after-json']
    });
    expect((await repo.findById({ id: jsonTag._id, teamId, datasetId }))?.options).toEqual([
      ...jsonLikeOptions,
      'after-json'
    ]);

    // 2. 512 / 513 字符及前 512 字符相同的不同标签名无截断且精确区分
    const exact512 = 'x'.repeat(512);
    const prefix512A = `${'p'.repeat(512)}A`;
    const prefix512B = `${'p'.repeat(512)}B`;
    const cjkLong = '标'.repeat(520);
    const t512 = await repo.create({ teamId, datasetId, tag: exact512 });
    const tA = await repo.create({ teamId, datasetId, tag: prefix512A });
    const tB = await repo.create({ teamId, datasetId, tag: prefix512B });
    const tCjk = await repo.create({ teamId, datasetId, tag: cjkLong });
    expect((await repo.findByName({ teamId, datasetId, tag: prefix512A }))?._id).toBe(tA._id);
    expect((await repo.findByName({ teamId, datasetId, tag: prefix512B }))?._id).toBe(tB._id);
    expect((await repo.findByName({ teamId, datasetId, tag: exact512 }))?._id).toBe(t512._id);
    expect((await repo.findByName({ teamId, datasetId, tag: cjkLong }))?._id).toBe(tCjk._id);
    expect(
      (await repo.findByNames({ teamId, datasetId, tags: [prefix512A, prefix512B] }))
        .map((row) => row._id)
        .sort()
    ).toEqual([tA._id, tB._id].sort());
    expect(
      (
        await repo.findForCollectionFilter({
          teamId,
          datasetIds: [datasetId],
          tags: [prefix512A, prefix512B]
        })
      )
        .map((row) => row.tag)
        .sort()
    ).toEqual([prefix512A, prefix512B].sort());
    expect(
      await repo.findNamesByDatasetAndIds({ teamId, datasetId, ids: [tA._id, tB._id] })
    ).toEqual(
      expect.arrayContaining([
        { _id: tA._id, tag: prefix512A },
        { _id: tB._id, tag: prefix512B }
      ])
    );
    await expect(repo.create({ teamId, datasetId, tag: prefix512A })).rejects.toBeInstanceOf(
      DbUniqueConflictError
    );

    // 3. 并发追加去重与大批量分片追加保序
    const concurrentTag = await repo.create({
      teamId,
      datasetId,
      tag: 'concurrent-options',
      tagType: DatasetCollectionTagTypeEnum.array
    });
    const concurrentResults = await Promise.all([
      repo.addOptions({
        id: concurrentTag._id,
        teamId,
        datasetId,
        options: ['shared', 'c-1', 'c-2']
      }),
      repo.addOptions({
        id: concurrentTag._id,
        teamId,
        datasetId,
        options: ['shared', 'c-3', 'c-4']
      }),
      repo.addOptions({
        id: concurrentTag._id,
        teamId,
        datasetId,
        options: ['shared', 'c-5', 'c-6']
      })
    ]);
    expect(concurrentResults).toEqual([true, true, true]);
    const concurrentLoaded =
      (await repo.findById({ id: concurrentTag._id, teamId, datasetId }))?.options ?? [];
    expect(new Set(concurrentLoaded).size).toBe(concurrentLoaded.length);
    expect(concurrentLoaded.sort()).toEqual(
      ['shared', 'c-1', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6'].sort()
    );

    const bulkTag = await repo.create({
      teamId,
      datasetId,
      tag: 'bulk-options',
      tagType: DatasetCollectionTagTypeEnum.array
    });
    const batch1 = Array.from({ length: 260 }, (_, i) => `opt-${String(i).padStart(4, '0')}`);
    const batch2 = Array.from({ length: 260 }, (_, i) => `opt-${String(i + 260).padStart(4, '0')}`);
    await repo.addOptions({ id: bulkTag._id, teamId, datasetId, options: batch1 });
    await repo.addOptions({
      id: bulkTag._id,
      teamId,
      datasetId,
      options: [...batch1.slice(0, 10), ...batch2]
    });
    expect((await repo.findById({ id: bulkTag._id, teamId, datasetId }))?.options).toEqual([
      ...batch1,
      ...batch2
    ]);

    // 整组写入（create / createMany / updateById）保留重复选项与原序，再 addOptions 仅对新增值去重
    const duplicateInput = ['A', 'A', 'B'];
    const dupCreated = await repo.create({
      teamId,
      datasetId,
      tag: 'dup-opt-create',
      tagType: DatasetCollectionTagTypeEnum.array,
      options: duplicateInput
    });
    expect(dupCreated.options).toEqual(duplicateInput);
    expect((await repo.findById({ id: dupCreated._id, teamId, datasetId }))?.options).toEqual(
      duplicateInput
    );
    await repo.addOptions({
      id: dupCreated._id,
      teamId,
      datasetId,
      options: ['B', 'C']
    });
    expect((await repo.findById({ id: dupCreated._id, teamId, datasetId }))?.options).toEqual([
      'A',
      'A',
      'B',
      'C'
    ]);
    await repo.addOptions({
      id: dupCreated._id,
      teamId,
      datasetId,
      options: ['A', 'D']
    });
    expect((await repo.findById({ id: dupCreated._id, teamId, datasetId }))?.options).toEqual([
      'A',
      'A',
      'B',
      'C',
      'D'
    ]);

    await repo.createMany({
      items: [
        {
          teamId,
          datasetId,
          tag: 'dup-opt-many',
          tagType: DatasetCollectionTagTypeEnum.array,
          options: duplicateInput
        }
      ]
    });
    const dupMany = await repo.findByName({ teamId, datasetId, tag: 'dup-opt-many' });
    expect(dupMany?.options).toEqual(duplicateInput);
    await repo.addOptions({
      id: dupMany!._id,
      teamId,
      datasetId,
      options: ['B', 'C']
    });
    expect((await repo.findByName({ teamId, datasetId, tag: 'dup-opt-many' }))?.options).toEqual([
      'A',
      'A',
      'B',
      'C'
    ]);

    expect(
      await repo.updateById({
        id: bulkTag._id,
        teamId,
        datasetId,
        tag: 'bulk-options',
        options: duplicateInput
      })
    ).toBe(true);
    expect((await repo.findById({ id: bulkTag._id, teamId, datasetId }))?.options).toEqual(
      duplicateInput
    );
    await repo.addOptions({
      id: bulkTag._id,
      teamId,
      datasetId,
      options: ['B', 'C']
    });
    expect((await repo.findById({ id: bulkTag._id, teamId, datasetId }))?.options).toEqual([
      'A',
      'A',
      'B',
      'C'
    ]);

    // 整组替换并校验删除不残留子表行
    expect(
      await repo.updateById({
        id: bulkTag._id,
        teamId,
        datasetId,
        tag: 'bulk-options',
        options: ['z-last', 'a-first']
      })
    ).toBe(true);
    expect((await repo.findById({ id: bulkTag._id, teamId, datasetId }))?.options).toEqual([
      'z-last',
      'a-first'
    ]);

    // SeekDB 核心 SQL EXPLAIN 检查：灌入多租户噪声并刷新统计信息后，捕获仓储真实编译 SQL 逐条校验计划
    if (ctx.dialect === 'oceanbase') {
      const executor = getOceanBaseExecutor<DatasetCollectionTagV2Database>({
        datasource: 'main',
        useReadReplica: false
      });

      const noiseParents: Array<{
        _id: string;
        team_id: string;
        dataset_id: string;
        tag: string;
        tag_type: DatasetCollectionTagTypeEnum;
        from_migration: number;
      }> = [];
      const noiseOptions: Array<{
        _id: string;
        team_id: string;
        dataset_id: string;
        tag_id: string;
        position: number;
        value: string;
      }> = [];
      for (let t = 0; t < 20; t += 1) {
        const noiseTeamId = createEntityId();
        for (let d = 0; d < 4; d += 1) {
          const noiseDatasetId = createEntityId();
          for (let i = 0; i < 15; i += 1) {
            const noiseTagId = createEntityId();
            noiseParents.push({
              _id: noiseTagId,
              team_id: noiseTeamId,
              dataset_id: noiseDatasetId,
              tag: `noise-t${t}-d${d}-i${i}`,
              tag_type: DatasetCollectionTagTypeEnum.array,
              from_migration: 0
            });
            for (let p = 0; p < 3; p += 1) {
              noiseOptions.push({
                _id: createEntityId(),
                team_id: noiseTeamId,
                dataset_id: noiseDatasetId,
                tag_id: noiseTagId,
                position: p,
                value: `noise-opt-${p}`
              });
            }
          }
        }
      }
      for (let i = 0; i < noiseParents.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await executor
          .insertInto(DatasetCollectionTagV2TableName)
          .values(noiseParents.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      for (let i = 0; i < noiseOptions.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await executor
          .insertInto(DatasetCollectionTagV2OptionTableName)
          .values(noiseOptions.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      await sql.raw(`ANALYZE TABLE \`${DatasetCollectionTagV2TableName}\``).execute(executor);
      await sql.raw(`ANALYZE TABLE \`${DatasetCollectionTagV2OptionTableName}\``).execute(executor);

      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: DatasetCollectionTagV2RepoToken
      });

      const leftJoinReads: Array<{ name: string; run: () => Promise<unknown> }> = [
        { name: 'listByDataset', run: () => repo.listByDataset({ teamId, datasetId }) },
        {
          name: 'findByName',
          run: () => repo.findByName({ teamId, datasetId, tag: prefix512A })
        },
        {
          name: 'findById',
          run: () => repo.findById({ id: bulkTag._id, teamId, datasetId })
        },
        {
          name: 'findMigrationCarrier',
          run: () => repo.findMigrationCarrier({ teamId, datasetId })
        },
        {
          name: 'findByNames',
          run: () => repo.findByNames({ teamId, datasetId, tags: [prefix512A, prefix512B] })
        },
        {
          name: 'findByIds',
          run: () => repo.findByIds({ teamId, datasetId, ids: [bulkTag._id, tA._id] })
        }
      ];
      for (const target of leftJoinReads) {
        const captured = await captureNonTx(target.run);
        expect(captured, target.name).toHaveLength(1);
        const [explain] = await explainQueries(captured);
        expect(explain?.plan, `${target.name}: ${explain?.sql}`).not.toContain('TABLE FULL SCAN');
        expect(explain?.plan, `${target.name}: ${explain?.sql}`).toMatch(
          /dataset_collection_tag_v2_options\(fg_ds_tag_v2_opt_[a-z0-9_]+\)/
        );
        if (target.name === 'listByDataset' || target.name === 'findByName') {
          expect(explain?.plan, target.name).toContain(
            DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY
          );
        }
      }

      const addOptionsCaptured = await captureRolledBackTx((tx) =>
        repo.addOptions({
          id: bulkTag._id,
          teamId,
          datasetId,
          options: ['explain-new-opt'],
          tx
        })
      );
      const addOptionsExplains = await explainQueries(addOptionsCaptured);
      expect(addOptionsExplains.length).toBeGreaterThanOrEqual(3);
      for (const entry of addOptionsExplains) {
        expect(entry.plan, entry.sql).not.toContain('TABLE FULL SCAN');
      }
      const maxPosExplain = addOptionsExplains.find((entry) => /max\(/i.test(entry.sql));
      expect(maxPosExplain?.plan).toContain('fg_ds_tag_v2_opt_tag_pos');

      const deleteByDsCaptured = await captureRolledBackTx((tx) =>
        repo.deleteByDatasets({ teamId, datasetIds: [datasetId], tx })
      );
      const deleteByDsExplains = await explainQueries(deleteByDsCaptured);
      const deleteOptionsExplain = deleteByDsExplains.find(
        (entry) =>
          /delete from `dataset_collection_tag_v2_options`/i.test(entry.sql) &&
          /`tag_id` in \(/i.test(entry.sql)
      );
      expect(deleteOptionsExplain).toBeDefined();
      for (const entry of deleteByDsExplains) {
        expect(entry.plan, entry.sql).not.toContain('TABLE FULL SCAN');
      }
      expect(deleteOptionsExplain?.plan).toMatch(
        /dataset_collection_tag_v2_options\(fg_ds_tag_v2_opt_[a-z0-9_]+\)/
      );

      await repo.deleteById({ id: bulkTag._id, teamId, datasetId });
      const remainingBulkOpts = (
        await sql`SELECT COUNT(*) AS cnt FROM \`dataset_collection_tag_v2_options\` WHERE \`tag_id\` = ${bulkTag._id}`.execute(
          executor
        )
      ).rows[0] as { cnt: string | number };
      expect(Number(remainingBulkOpts.cnt)).toBe(0);

      // 并发 deleteById vs addOptions / updateById：父表 → 子表统一锁序下不得遗留孤儿选项行或未捕获死锁
      const raceTag = await repo.create({
        teamId,
        datasetId,
        tag: 'race-delete-options',
        tagType: DatasetCollectionTagTypeEnum.array,
        options: ['seed-opt']
      });
      await Promise.all([
        repo.deleteById({ id: raceTag._id, teamId, datasetId }),
        repo.addOptions({
          id: raceTag._id,
          teamId,
          datasetId,
          options: ['race-opt-1', 'race-opt-2']
        }),
        repo.updateById({
          id: raceTag._id,
          teamId,
          datasetId,
          tag: 'race-delete-options',
          options: ['replaced-opt']
        })
      ]);
      expect(await repo.findById({ id: raceTag._id, teamId, datasetId })).toBeNull();
      const remainingRaceOpts = (
        await sql`SELECT COUNT(*) AS cnt FROM \`dataset_collection_tag_v2_options\` WHERE \`tag_id\` = ${raceTag._id}`.execute(
          executor
        )
      ).rows[0] as { cnt: string | number };
      expect(Number(remainingRaceOpts.cnt)).toBe(0);

      await repo.deleteByDatasets({ teamId, datasetIds: [datasetId] });
      const remainingDsOpts = (
        await sql`SELECT COUNT(*) AS cnt FROM \`dataset_collection_tag_v2_options\` WHERE \`team_id\` = ${teamId} AND \`dataset_id\` = ${datasetId}`.execute(
          executor
        )
      ).rows[0] as { cnt: string | number };
      expect(Number(remainingDsOpts.cnt)).toBe(0);
    }
  }, 60_000);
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
describe('DatasetCollectionTagV2Repository MongoDB bounded catalog read plan', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('stops early on the scope index and does not scan the whole scope when the row limit applies', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetCollectionTagV2MongoCollection]
    });

    try {
      const repo = injectRepo(DatasetCollectionTagV2RepoToken);
      if (!repo.listForCatalog) throw new Error('listForCatalog is not implemented');

      const teamId = createEntityId();
      const datasetId = createEntityId();
      const noiseTeamId = createEntityId();
      const noiseDatasetId = createEntityId();

      // 其它作用域的数据量远大于目标作用域：按 _id 排序会扫描目标库全部文档再排序。
      await repo.createMany({
        items: Array.from({ length: 1275 }, (_, index) => ({
          teamId: noiseTeamId,
          datasetId: noiseDatasetId,
          tag: `noise-${index}`
        }))
      });
      // 目标作用域 600 条、每条 60 个选项。
      await repo.createMany({
        items: Array.from({ length: 600 }, (_, index) => ({
          teamId,
          datasetId,
          tag: `tag-${String(index).padStart(4, '0')}`,
          options: Array.from({ length: 60 }, (_, optionIndex) => `opt-${optionIndex}`)
        }))
      });

      const model = getDbRuntime().bindMongoModel<
        DatasetCollectionTagV2MongoDoc,
        Model<DatasetCollectionTagV2MongoDoc>
      >(datasetCollectionTagV2MongoCollection);

      const plan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listForCatalog!({ teamId, datasetId, limit: 100, maxOptions: 50 })
      });

      // 按作用域内唯一的 tag 排序，命中 teamId_1_datasetId_1_tag_1：limit 在索引层早停。
      expect(plan.sort).toEqual({ tag: 1 });
      expect(plan.explain.hasCollscan).toBe(false);
      expect(plan.explain.hasSort).toBe(false);
      expect(plan.explain.usesIndex('teamId_1_datasetId_1_tag_1')).toBe(true);
      // 只读 101 个键与 101 份文档（上限 + 1 条用于判定超限），不扫描目标作用域全部 600 条。
      expect(plan.explain.explain.executionStats.totalKeysExamined).toBe(101);
      expect(plan.explain.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(101);
    } finally {
      await harness.close();
    }
  });
});

describe('DatasetCollectionTagV2Repository MongoDB bounded catalog read foreign dialect rejection', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed when the Mongo bounded catalog read receives a foreign OceanBase transaction', async () => {
    await runPhase1AHybridVerification({
      collections: [datasetCollectionTagV2MongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        // 受限目录读取只有 Mongo 实现：混合模式下显式取 Mongo 实例做外方言校验。
        const mongoRuntime = getConfiguredDbRuntime('mongo');
        expect(mongoRuntime).toBeDefined();
        if (mongoRuntime === undefined) return;
        const mongoRepo = resolveRepoInstance(DatasetCollectionTagV2RepoToken, mongoRuntime);
        if (!mongoRepo.listForCatalog) throw new Error('listForCatalog is not implemented');

        // Mongo 实现收到外方言（OceanBase）事务：必须 fail-closed 拒绝，不静默放行。
        await assertRejectsOceanBaseTx((obTx) =>
          mongoRepo.listForCatalog!({
            teamId: createEntityId(),
            datasetId: createEntityId(),
            limit: 10,
            maxOptions: 3,
            tx: obTx
          })
        );
      }
    });
  });
});
