import { Schema, Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import {
  DatasetCollectionTagV2ReadSchema,
  type DatasetCollectionTagV2Repository
} from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';
import {
  datasetCollectionTagV2MongoCollection,
  type DatasetCollectionTagV2MongoDoc
} from '../../../../db/repos/datasetCollectionTagV2/mongo/schema';

describe('DatasetCollectionTagV2Repository Phase 1A dialect, schema purity & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(DatasetCollectionTagV2RepoToken);
    const id = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findById({ id, teamId: id, datasetId: id }),
        () => repo.findById({ id: 'invalid-id', teamId: id, datasetId: id }),
        () => repo.findByName({ teamId: id, datasetId: id, tag: 'safety' }),
        () => repo.findByName({ teamId: 'invalid-id', datasetId: id, tag: '' }),
        () => repo.findMigrationCarrier({ teamId: id, datasetId: id }),
        () => repo.listByDataset({ teamId: id, datasetId: id }),
        () => repo.findByNames({ teamId: id, datasetId: id, tags: ['safety'] }),
        () => repo.findByNames({ teamId: id, datasetId: id, tags: [] }),
        () => repo.findByIds({ teamId: id, datasetId: id, ids: [id] }),
        () => repo.findByIds({ teamId: id, datasetId: id, ids: [] }),
        () => repo.findTypesByIds({ teamId: id, datasetId: id, ids: [id] }),
        () => repo.findTypesByIds({ teamId: id, datasetId: id, ids: [] }),
        () => repo.findNamesByDatasetAndIds({ teamId: id, datasetId: id, ids: [id] }),
        () => repo.findNamesByDatasetAndIds({ datasetId: 'bad', ids: [] }),
        () =>
          repo.findForCollectionFilter({
            teamId: id,
            datasetIds: [id],
            tags: ['safety'],
            includeMigrationCarrier: true
          }),
        () => repo.findForCollectionFilter({ teamId: id, datasetIds: [], tags: [] }),
        () => repo.create({ teamId: id, datasetId: id, tag: 'safety' }),
        () => repo.createMany({ items: [{ teamId: id, datasetId: id, tag: 'safety' }] }),
        () => repo.createMany({ items: [] }),
        () => repo.updateById({ id, teamId: id, datasetId: id, tag: 'updated' }),
        () => repo.addOptions({ id, teamId: id, datasetId: id, options: ['opt1'] }),
        () => repo.addOptions({ id, teamId: id, datasetId: id, options: [] }),
        () => repo.deleteById({ id, teamId: id, datasetId: id }),
        () => repo.deleteById({ id: 'invalid', teamId: id, datasetId: id }),
        () => repo.deleteByIds({ teamId: id, datasetId: id, ids: [id] }),
        () => repo.deleteByIds({ teamId: id, datasetId: id, ids: [] }),
        () => repo.deleteByDatasets({ teamId: id, datasetIds: [id] }),
        () => repo.deleteByDatasets({ teamId: id, datasetIds: [] })
      ],
      expectedMessagePattern: /DatasetCollectionTagV2Repository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [datasetCollectionTagV2MongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((backend) => backend.dialect)).toEqual(['mongo']);
  });
});

describe.each(
  createContractBackends({
    mongoCollections: [datasetCollectionTagV2MongoCollection]
  })
)('DatasetCollectionTagV2Repository contract ($dialect)', (backend) => {
  let ctx: ContractBackendContext;
  let repo: DatasetCollectionTagV2Repository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetCollectionTagV2RepoToken);
  });

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('creates, normalizes defaults, queries, updates, appends options safely (including null guard), and deletes', async () => {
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
      await repo.findByName({ teamId, datasetId, tag: 'security', excludeId: created._id })
    ).toBeNull();
    expect(await repo.findMigrationCarrier({ teamId, datasetId })).toEqual(carrier);

    const listed = await repo.listByDataset({ teamId, datasetId });
    expect(listed.map((item) => item._id)).toEqual([created._id, carrier._id]);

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
    const repoModel = getDbRuntime().bindMongoModel<
      DatasetCollectionTagV2MongoDoc,
      Model<DatasetCollectionTagV2MongoDoc>
    >(datasetCollectionTagV2MongoCollection);
    const findSpy = vi.spyOn(repoModel, 'find');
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
    expect(findSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      { _id: 1, tagType: 1 },
      expect.anything()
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
    expect(findSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      { _id: 1, tag: 1 },
      expect.anything()
    );
    findSpy.mockRestore();

    // 窄投影查询不得读取或校验无关字段（即使 options 损坏也不影响 findTypesByIds / findNamesByDatasetAndIds）
    const corruptedOptId = createEntityId();
    await ctx.insertRawRow({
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
    });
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

    // updateById 覆盖 tag 与 options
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
    await ctx.insertRawRow({
      table: datasetCollectionTagV2MongoCollection.name,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'dirty-null-options',
        tagType: DatasetCollectionTagTypeEnum.array,
        options: null,
        fromMigration: false
      }
    });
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

    await ctx.insertRawRow({
      table: datasetCollectionTagV2MongoCollection.name,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'dirty-string-options',
        tagType: DatasetCollectionTagTypeEnum.array,
        options: 'kept-option',
        fromMigration: false
      }
    });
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
      const rawRepaired = await repoModel.collection.findOne({
        _id: new Types.ObjectId(dirtyStrDoc._id)
      });
      expect(rawRepaired?.options).toEqual(['kept-option', 'appended-opt']);
    }

    // createMany 与 create 默认 options 形态保持一致（空数组 []）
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
    expect(await repo.deleteByDatasets({ teamId, datasetIds: [datasetId] })).toBe(4);
    expect(
      await repo.findById({ id: otherTag._id, teamId: otherTeamId, datasetId: otherDatasetId })
    ).toEqual(otherTag);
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

    // 真实落库历史缺失/null/未知 tagType 文档，覆盖全字段、类型窄视图与过滤窄视图读路径
    const model = getDbRuntime().bindMongoModel<
      DatasetCollectionTagV2MongoDoc,
      Model<DatasetCollectionTagV2MongoDoc>
    >(datasetCollectionTagV2MongoCollection);
    const missingId = createEntityId();
    const nullId = createEntityId();
    const unknownId = createEntityId();
    await model.collection.insertMany([
      {
        _id: new Types.ObjectId(missingId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'persisted-missing-type'
      },
      {
        _id: new Types.ObjectId(nullId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'persisted-null-type',
        tagType: null
      },
      {
        _id: new Types.ObjectId(unknownId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'persisted-unknown-type',
        tagType: 'boolean'
      }
    ]);

    expect((await repo.findById({ id: missingId, teamId, datasetId }))?.tagType).toBe(
      DatasetCollectionTagTypeEnum.string
    );
    expect((await repo.findById({ id: nullId, teamId, datasetId }))?.tagType).toBe(
      DatasetCollectionTagTypeEnum.string
    );
    expect((await repo.findById({ id: unknownId, teamId, datasetId }))?.tagType).toBe(
      UNKNOWN_ENUM_VALUE
    );

    const typedRows = await repo.findTypesByIds({
      teamId,
      datasetId,
      ids: [missingId, nullId, unknownId]
    });
    expect(new Map(typedRows.map((row) => [row._id, row.tagType]))).toEqual(
      new Map<string, string>([
        [missingId, DatasetCollectionTagTypeEnum.string],
        [nullId, DatasetCollectionTagTypeEnum.string],
        [unknownId, UNKNOWN_ENUM_VALUE]
      ])
    );

    const filterRows = await repo.findForCollectionFilter({
      teamId,
      datasetIds: [datasetId],
      tags: ['persisted-missing-type', 'persisted-null-type', 'persisted-unknown-type']
    });
    expect(new Map(filterRows.map((row) => [row.tag, row.tagType]))).toEqual(
      new Map<string, string>([
        ['persisted-missing-type', DatasetCollectionTagTypeEnum.string],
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

    // 事务内发生 E11000 时抛出 DbUniqueConflictError 并回滚整个事务，绝不继续复用已中止事务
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

  it('supports runInTransaction commit/rollback and propagates native Mongo session across queries & writes', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();

    const model = getDbRuntime().bindMongoModel<
      DatasetCollectionTagV2MongoDoc,
      Model<DatasetCollectionTagV2MongoDoc>
    >(datasetCollectionTagV2MongoCollection);
    const findOneSpy = vi.spyOn(model, 'findOne');
    const createSpy = vi.spyOn(model, 'create');
    const updateOneSpy = vi.spyOn(model, 'updateOne');
    const deleteOneSpy = vi.spyOn(model, 'deleteOne');

    // 事务回滚测试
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

    // 事务提交与 session 透传验证
    findOneSpy.mockClear();
    createSpy.mockClear();
    updateOneSpy.mockClear();
    deleteOneSpy.mockClear();

    const committed = await runInTransaction(async (tx) => {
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
      await repo.findById({ id: created._id, teamId, datasetId, tx });
      await repo.deleteById({ id: created._id, teamId, datasetId, tx });
      return created;
    });

    expect(createSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ session: expect.anything() })
    );
    expect(updateOneSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ session: expect.anything() })
    );
    expect(findOneSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ session: expect.anything() })
    );
    expect(deleteOneSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ session: expect.anything() })
    );
    expect(await repo.findById({ id: committed._id, teamId, datasetId })).toBeNull();
  });
});

describe('DatasetCollectionTagV2Repository MongoDB legacy upgrade, bidirectional compat, explain & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy index in place with zero drift, supports bidirectional old/new reads, and uses indexes cleanly', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) return;

      // 1. 按旧 schemaV2.ts 精确构造两参 Mongoose 模型、唯一索引并写入存量文档（含 __v: 0）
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

      // 2. 原位只增索引升级：保留原始索引名 teamId_1_datasetId_1_tag_1，零错零新建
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

      // 3. 双向兼容验证：旧写新读 + 新写旧读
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

      // 4. Explain 索引命中验证：写入干扰数据集确保查询优化器真实选择目标索引，点查与范围查均走 IXSCAN，无 COLLSCAN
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

      // 显式字段投影验证（禁止传 undefined 拉整行）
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
        await repo.findNamesByDatasetAndIds({ datasetId, ids: [legacyId] });
        expect(findSpy).toHaveBeenNthCalledWith(
          1,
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
          2,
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

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos, and rejects OceanBase/log DbSessions', async () => {
    await runPhase1AHybridVerification({
      collections: [datasetCollectionTagV2MongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(DatasetCollectionTagV2RepoToken);
        const teamId = createEntityId();
        const datasetId = createEntityId();
        const sampleId = createEntityId();

        // 1. 混合模式下由 repos 自动派生 Mongo 事务
        const committed = await runInTransaction(
          async (tx) =>
            repo.create({
              teamId,
              datasetId,
              tag: 'hybrid-tx-tag',
              tx
            }),
          { repos: [DatasetCollectionTagV2RepoToken] }
        );
        expect(committed.tag).toBe('hybrid-tx-tag');
        expect(getOceanBaseTxCalls()).toBe(0);

        // 2. OceanBase 事务会话必须被所有仓储方法（含空入参早退路径）fail-closed 拒绝
        const obChecks: Array<
          (obTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
        > = [
          (obTx) => repo.findById({ id: committed._id, teamId, datasetId, tx: obTx }),
          (obTx) => repo.findById({ id: 'bad', teamId, datasetId, tx: obTx }),
          (obTx) => repo.findByName({ teamId, datasetId, tag: 'hybrid-tx-tag', tx: obTx }),
          (obTx) => repo.findMigrationCarrier({ teamId, datasetId, tx: obTx }),
          (obTx) => repo.listByDataset({ teamId, datasetId, tx: obTx }),
          (obTx) => repo.findByNames({ teamId, datasetId, tags: [], tx: obTx }),
          (obTx) => repo.findByIds({ teamId, datasetId, ids: [], tx: obTx }),
          (obTx) => repo.findTypesByIds({ teamId, datasetId, ids: [], tx: obTx }),
          (obTx) => repo.findNamesByDatasetAndIds({ teamId, datasetId, ids: [], tx: obTx }),
          (obTx) => repo.findForCollectionFilter({ teamId, datasetIds: [], tags: [], tx: obTx }),
          (obTx) => repo.create({ teamId, datasetId, tag: 'x', tx: obTx }),
          (obTx) => repo.createMany({ items: [], tx: obTx }),
          (obTx) => repo.updateById({ id: sampleId, teamId, datasetId, tag: 'x', tx: obTx }),
          (obTx) => repo.addOptions({ id: sampleId, teamId, datasetId, options: [], tx: obTx }),
          (obTx) => repo.deleteById({ id: 'bad', teamId, datasetId, tx: obTx }),
          (obTx) => repo.deleteByIds({ teamId, datasetId, ids: [], tx: obTx }),
          (obTx) => repo.deleteByDatasets({ teamId, datasetIds: [], tx: obTx })
        ];
        for (const check of obChecks) {
          await assertRejectsOceanBaseTx(check);
        }

        // 3. 错误 Mongo 数据源 (log) 会话必须被 fail-closed 拒绝
        await expect(
          runInTransaction(
            (logTx) => repo.findById({ id: committed._id, teamId, datasetId, tx: logTx }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logTx) => repo.create({ teamId, datasetId, tag: 'wrong-ds', tx: logTx }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
      }
    });
  });
});
