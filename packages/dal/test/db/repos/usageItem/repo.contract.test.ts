import { sql, type Kysely } from 'kysely';
import { mongo, Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  withOceanBaseNoBackslashEscapesInTx,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import {
  CreateUsageItemBatchWriteSchema,
  CreateUsageItemWriteSchema,
  IncrementUsageItemWriteSchema,
  UsageItemDomainReadSchema,
  UsageItemTrainingKeyReadSchema
} from '@fastgpt/dal/db/repos/usageItem/repo.type';
import {
  USAGE_ITEM_TTL_SECONDS,
  UsageItemCollectionName,
  usageItemMongoCollection,
  type UsageItemMongoDoc
} from '../../../../db/repos/usageItem/mongo/schema';
import {
  USAGE_ITEM_OCEANBASE_DDL,
  UsageItemTableName,
  type UsageItemDatabase
} from '../../../../db/repos/usageItem/oceanbase/table';

const buildLegacyUsageItemSchema = () =>
  new Schema({
    teamId: { type: Schema.Types.ObjectId, ref: 'teams', required: true },
    usageId: { type: Schema.Types.ObjectId, ref: 'usages', required: true },
    name: { type: String, required: true },
    amount: { type: Number, default: 0 },
    itemType: Number,
    time: { type: Date, default: () => new Date() },
    inputTokens: Number,
    outputTokens: Number,
    totalTokens: Number,
    cacheReadTokens: Number,
    cacheCreationTokens: Number,
    charsLength: Number,
    duration: Number,
    pages: Number,
    count: Number,
    modelId: { type: String },
    model: String
  });

describe('UsageItemRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen collection name, main datasource, schema options, and exact 2 legacy indexes', () => {
    expect(UsageItemCollectionName).toBe('usage_items');
    expect(usageItemMongoCollection.datasource).toBe('main');
    expect(usageItemMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      usageItemMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      { key: { usageId: 'hashed' }, name: undefined, expireAfterSeconds: undefined },
      {
        key: { time: 1 },
        name: undefined,
        expireAfterSeconds: USAGE_ITEM_TTL_SECONDS
      }
    ]);
  });

  it('normalizes historical modelId formats, zero cache tokens, unknown itemType, and nullish fields in ReadSchemas', () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const usageId = createEntityId();
    const modelOid = new Types.ObjectId('507F1F77BCF86CD799439011');
    const time = new Date('2026-11-01T10:00:00.000Z');

    const legacyObjectIdRow = UsageItemDomainReadSchema.parse({
      _id: new Types.ObjectId(id),
      teamId: new Types.ObjectId(teamId),
      usageId: new Types.ObjectId(usageId),
      name: null,
      amount: null,
      itemType: 9999,
      time,
      cacheReadTokens: 0,
      cacheCreationTokens: null,
      inputTokens: 0,
      outputTokens: null,
      modelId: modelOid,
      model: null
    });

    expect(legacyObjectIdRow).toEqual({
      _id: id,
      teamId,
      usageId,
      name: '',
      amount: 0,
      time,
      inputTokens: 0,
      cacheReadTokens: 0,
      modelId: '507f1f77bcf86cd799439011'
    });
    expect(legacyObjectIdRow).toHaveProperty('cacheReadTokens', 0);
    expect(legacyObjectIdRow).not.toHaveProperty('cacheCreationTokens');
    expect(legacyObjectIdRow).not.toHaveProperty('itemType');
    expect(legacyObjectIdRow).not.toHaveProperty('outputTokens');
    expect(legacyObjectIdRow).not.toHaveProperty('model');

    const nonObjectIdModelRow = UsageItemDomainReadSchema.parse({
      _id: id,
      teamId,
      usageId,
      name: 'Legacy Embedding',
      amount: 1.5,
      modelId: 'Text-Embedding-3-Small',
      time: null
    });
    expect(nonObjectIdModelRow).toEqual({
      _id: id,
      teamId,
      usageId,
      name: 'Legacy Embedding',
      amount: 1.5,
      modelId: 'Text-Embedding-3-Small'
    });
    expect(nonObjectIdModelRow).not.toHaveProperty('time');

    expect(() =>
      UsageItemDomainReadSchema.parse({
        _id: id,
        teamId,
        usageId,
        name: 'Bad Time',
        amount: 0,
        time: '2026-11-01T10:00:00.000Z'
      })
    ).toThrow();

    expect(
      UsageItemTrainingKeyReadSchema.parse({
        usageId,
        itemType: UsageItemTypeEnum.training_qa,
        modelId: '507F1F77BCF86CD799439012',
        time: 'corrupted-string-ignored-by-narrow-projection'
      })
    ).toEqual({
      usageId,
      itemType: UsageItemTypeEnum.training_qa,
      modelId: '507f1f77bcf86cd799439012'
    });

    expect(
      CreateUsageItemWriteSchema.safeParse({
        teamId,
        usageId,
        name: 'Unknown Type Write',
        amount: 1,
        itemType: 9999
      }).success
    ).toBe(false);
    expect(
      IncrementUsageItemWriteSchema.safeParse({
        teamId,
        usageId,
        itemType: 9999,
        amountDelta: 1
      }).success
    ).toBe(false);
  });

  it('allows missing models for legacy media rows but not for new chat or agent charges', () => {
    const row = { teamId: createEntityId(), usageId: createEntityId(), name: 'model', amount: 2 };
    for (const itemType of [
      UsageItemTypeEnum.training_audioParse,
      UsageItemTypeEnum.training_videoParse
    ]) {
      expect(CreateUsageItemWriteSchema.parse({ ...row, itemType })).toEqual({ ...row, itemType });
    }
    for (const itemType of [UsageItemTypeEnum.chat, UsageItemTypeEnum.agentCall]) {
      expect(CreateUsageItemWriteSchema.safeParse({ ...row, itemType }).success).toBe(false);
    }
  });

  it('declares native OceanBase utf8mb4_bin DDL and validates line-1 session / L0 SQL execution', async () => {
    expect(USAGE_ITEM_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `usage_items`');
    expect(USAGE_ITEM_OCEANBASE_DDL).toContain('KEY `fg_usage_items_usage_id` (`usage_id`, `_id`)');
    expect(USAGE_ITEM_OCEANBASE_DDL).toContain('KEY `fg_usage_items_time_id` (`time`, `_id`)');
    expect(USAGE_ITEM_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('update `usage_items`')) {
        return { rows: [], numAffectedRows: 0n };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(UsageItemRepoToken);
    const validId = createEntityId();
    const boundCreateMany = repo.createMany.bind(repo);
    const boundListByUsageIds = repo.listByUsageIds.bind(repo);
    const boundListTrainingKeys = repo.listTrainingKeysByUsageIds.bind(repo);
    const boundIncrementOne = repo.incrementOne.bind(repo);
    const boundBulkIncrement = repo.bulkIncrement.bind(repo);

    await boundIncrementOne({
      data: {
        teamId: validId,
        usageId: validId,
        itemType: UsageItemTypeEnum.training_vector,
        upsertName: 'L0 Vector',
        amountDelta: 1
      }
    });
    expect(queries.some((q) => q.sql.includes('update `usage_items`'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('insert into `usage_items`'))).toBe(true);

    const wrongDialectManaged = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    const wrongDatasourceManaged = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: db
    });
    try {
      for (const badTx of [wrongDialectManaged.session, wrongDatasourceManaged.session]) {
        await expect(boundCreateMany({ items: [], tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          boundListByUsageIds({ teamId: 'bad-id', usageIds: [], tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          boundListTrainingKeys({ teamId: 'bad-id', usageIds: [validId], tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          boundIncrementOne({
            data: {
              teamId: validId,
              usageId: validId,
              itemType: UsageItemTypeEnum.training_vector,
              amountDelta: 1
            },
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(boundBulkIncrement({ items: [], tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
      }
    } finally {
      wrongDialectManaged.dispose('aborted');
      wrongDatasourceManaged.dispose('aborted');
    }

    await closeDbRuntime();
    await expect(boundCreateMany({ items: [] })).rejects.toThrow(DbConfigurationError);
    await expect(boundListByUsageIds({ teamId: 'bad-id', usageIds: [] })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(boundListTrainingKeys({ teamId: 'bad-id', usageIds: [validId] })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(boundBulkIncrement({ items: [] })).rejects.toThrow(DbConfigurationError);
  });
});

describe('UsageItemRepository legacy upgrade & index parity', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades a legacy MongoDB usage_items collection in place with zero drift and passes full registry sync', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyTeamId = new Types.ObjectId();
      const legacyUsageId = new Types.ObjectId();
      const legacyModelOid = new Types.ObjectId();

      const legacyProbe = new Mongoose();
      const legacyModel = legacyProbe.model(UsageItemCollectionName, buildLegacyUsageItemSchema());
      expect(legacyModel.collection.name).toBe(UsageItemCollectionName);

      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: usageItemMongoCollection,
        legacyIndexes: [
          { key: { usageId: 'hashed' } },
          { key: { time: 1 }, options: { expireAfterSeconds: USAGE_ITEM_TTL_SECONDS } }
        ]
      });
      expect(syncReport.created).toEqual([]);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'time_1',
        'usageId_hashed'
      ]);

      await harness.insertRawRow({
        collection: UsageItemCollectionName,
        doc: {
          teamId: legacyTeamId,
          usageId: legacyUsageId,
          name: 'Legacy Row',
          amount: null,
          cacheReadTokens: 0,
          modelId: legacyModelOid,
          time: new Date()
        }
      });

      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      expect(
        fullSyncReport.errors.filter((entry) => entry.collection === UsageItemCollectionName)
      ).toEqual([]);
      expect(
        fullSyncReport.created.filter((entry) => entry.collection === UsageItemCollectionName)
      ).toEqual([]);
      expect(
        inspectReport.missingIndexes.filter((entry) => entry.collection === UsageItemCollectionName)
      ).toEqual([]);
      expect(
        inspectReport.optionMismatches.filter(
          (entry) => entry.collection === UsageItemCollectionName
        )
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});

describe('UsageItemRepository contract suite', () => {
  const contractBackends = createContractBackends({
    mongoCollections: [usageItemMongoCollection],
    oceanBaseTables: [UsageItemTableName],
    oceanBaseDdls: [USAGE_ITEM_OCEANBASE_DDL]
  });

  const getOceanBaseDb = () =>
    getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
      datasource: 'main',
      useReadReplica: false
    }) as Kysely<UsageItemDatabase>;

  for (const backend of contractBackends) {
    describe(`${backend.name} backend`, () => {
      let ctx!: ContractBackendContext;

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 60_000);

      afterEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      (backend.dialect === 'mongo' ? it : it.skip)(
        'merges per-sample model identities into one stable evaluation row',
        async () => {
          const repo = injectRepo(UsageItemRepoToken);
          const key = {
            teamId: createEntityId(),
            usageId: createEntityId(),
            itemType: UsageItemTypeEnum.evaluation_generateAnswer
          };
          await repo.createMany({ items: [{ ...key, name: 'generate', amount: 0 }] });
          const read = () => repo.listByUsageIds({ teamId: key.teamId, usageIds: [key.usageId] });
          const delta = { ...key, amountDelta: 1, totalTokensDelta: 5 };
          await repo.incrementOne({ data: { ...delta, summaryModelId: 'model-a' } });
          expect(await read()).toMatchObject([{ modelId: 'model-a', totalTokens: 5 }]);
          await repo.bulkIncrement({
            items: [
              { ...delta, summaryModelId: 'model-b' },
              { ...delta, summaryModelId: 'model-a' }
            ]
          });
          const rows = await read();
          expect(rows).toMatchObject([{ amount: 3, totalTokens: 15, modelId: '__multiple__' }]);
        }
      );

      (backend.dialect === 'mongo' ? it : it.skip)(
        'isolates attempts by summary ID and retains a mixed model after a late callback',
        async () => {
          const repo = injectRepo(UsageItemRepoToken);
          const key = {
            teamId: createEntityId(),
            usageId: createEntityId(),
            itemType: UsageItemTypeEnum.workflowSummary,
            amountDelta: 1,
            totalTokensDelta: 3,
            upsertName: 'loop'
          };
          const id = createEntityId();
          for (const [summaryId, summaryModelId] of [
            [id, 'A'],
            [createEntityId(), 'A'],
            [id, 'B'],
            [id, 'A']
          ] as const) {
            await repo.incrementOne({ data: { ...key, summaryId, summaryModelId } });
          }
          const rows = await repo.listByUsageIds({ teamId: key.teamId, usageIds: [key.usageId] });
          expect(rows).toHaveLength(2);
          expect(rows).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ amount: 3, totalTokens: 9, modelId: '__multiple__' }),
              expect.objectContaining({ amount: 1, totalTokens: 3, modelId: 'A' })
            ])
          );
        }
      );

      (backend.dialect === 'mongo' ? it : it.skip)(
        'round-trips metered targets and excludes platform rows from team lookups',
        async () => {
          const repo = injectRepo(UsageItemRepoToken);
          const teamId = createEntityId(),
            usageId = createEntityId(),
            datasetId = createEntityId(),
            platform = createEntityId();
          const title = {
            _id: platform,
            usageId: platform,
            name: 'title',
            amount: 0,
            itemType: UsageItemTypeEnum.chatTitle as const,
            modelId: 'llm',
            totalTokens: 3
          };
          expect(CreateUsageItemBatchWriteSchema.safeParse({ ...title, teamId }).success).toBe(
            false
          );
          await repo.createMany({
            items: [
              {
                teamId,
                usageId,
                name: 'search',
                amount: 0,
                itemType: UsageItemTypeEnum.embedding,
                modelId: 'vector',
                relatedObjectType: 'dataset',
                relatedObjectId: datasetId,
                inputTokens: 0
              },
              title
            ]
          });
          expect(
            await repo.listByUsageIds({ teamId, usageIds: [usageId, platform] })
          ).toMatchObject([
            { usageId, relatedObjectType: 'dataset', relatedObjectId: datasetId, inputTokens: 0 }
          ]);
          expect(
            await repo.listByUsageIds({ teamId: createEntityId(), usageIds: [usageId, platform] })
          ).toEqual([]);
        }
      );

      it('isolates teams/usages, persists explicit zeros including cache tokens, and handles >500 chunking', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamA = createEntityId();
        const teamB = createEntityId();
        const usageIdsA = Array.from({ length: 501 }, () => createEntityId());
        const usageIdB = createEntityId();

        const insertedCount = await repo.createMany({
          items: [
            ...usageIdsA.map((usageId, index) => ({
              teamId: teamA,
              usageId,
              name: `Item ${index}`,
              amount: index === 0 ? 0 : index,
              itemType: UsageItemTypeEnum.training_vector,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: index === 1 ? 250 : 0,
              duration: 0,
              modelId: index === 0 ? 'Text-Embedding-3-Small' : '507F1F77BCF86CD799439011'
            })),
            {
              teamId: teamB,
              usageId: usageIdB,
              name: 'Foreign Team Item',
              amount: 99
            }
          ]
        });
        expect(insertedCount).toBe(502);

        // Invalid IDs return empty array gracefully
        expect(await repo.listByUsageIds({ teamId: 'bad-id', usageIds: usageIdsA })).toEqual([]);
        expect(await repo.listByUsageIds({ teamId: teamA, usageIds: ['bad-id'] })).toEqual([]);

        const rowsA = await repo.listByUsageIds({
          teamId: teamA,
          usageIds: [...usageIdsA, usageIdB, usageIdsA[0]!]
        });
        expect(rowsA).toHaveLength(501);
        expect(rowsA[0]).toMatchObject({
          teamId: teamA,
          usageId: usageIdsA[0],
          name: 'Item 0',
          amount: 0,
          inputTokens: 0,
          outputTokens: 0,
          duration: 0,
          modelId: 'Text-Embedding-3-Small'
        });
        expect(rowsA[0]).toHaveProperty('cacheReadTokens', 0);
        expect(rowsA[0]).toHaveProperty('cacheCreationTokens', 0);
        expect(rowsA[1]).toMatchObject({
          cacheCreationTokens: 250,
          modelId: '507f1f77bcf86cd799439011'
        });
        expect(rowsA[1]).toHaveProperty('cacheReadTokens', 0);

        // 校验物理持久化保留 0 值缓存字段，且 24-hex modelId 规范落盘为小写、非 ID 模型名原样保留
        if (ctx.dialect === 'mongo') {
          const mongoModel = getDbRuntime().bindMongoModel<
            UsageItemMongoDoc,
            Model<UsageItemMongoDoc>
          >(usageItemMongoCollection);
          const rawZeroDoc = await mongoModel
            .findOne({ usageId: new Types.ObjectId(usageIdsA[0]!) })
            .lean();
          expect(rawZeroDoc).toHaveProperty('cacheReadTokens', 0);
          expect(rawZeroDoc).toHaveProperty('cacheCreationTokens', 0);
          expect(rawZeroDoc).toMatchObject({
            inputTokens: 0,
            outputTokens: 0,
            duration: 0,
            modelId: 'Text-Embedding-3-Small'
          });
          const rawNormalizedModelDoc = await mongoModel
            .findOne({ usageId: new Types.ObjectId(usageIdsA[1]!) })
            .lean();
          expect(rawNormalizedModelDoc?.modelId).toBe('507f1f77bcf86cd799439011');
        } else {
          const obDb = getOceanBaseDb();
          const rawZeroRow = await obDb
            .selectFrom(UsageItemTableName)
            .selectAll()
            .where('usage_id', '=', usageIdsA[0]!)
            .executeTakeFirstOrThrow();
          expect(rawZeroRow.cache_read_tokens).toBe(0);
          expect(rawZeroRow.cache_creation_tokens).toBe(0);
          expect(Number(rawZeroRow.input_tokens)).toBe(0);
          expect(Number(rawZeroRow.output_tokens)).toBe(0);
          expect(rawZeroRow.duration).toBe(0);
          expect(rawZeroRow.model_id).toBe('Text-Embedding-3-Small');

          const rawNormalizedRow = await obDb
            .selectFrom(UsageItemTableName)
            .select('model_id')
            .where('usage_id', '=', usageIdsA[1]!)
            .executeTakeFirstOrThrow();
          expect(rawNormalizedRow.model_id).toBe('507f1f77bcf86cd799439011');
        }

        // Duplicate _id maps to DbUniqueConflictError
        const fixedId = createEntityId();
        await repo.createMany({
          items: [
            { _id: fixedId, teamId: teamA, usageId: usageIdsA[0]!, name: 'Unique Check', amount: 1 }
          ]
        });
        await expect(
          repo.createMany({
            items: [{ _id: fixedId, teamId: teamA, usageId: usageIdsA[0]!, name: 'Dup', amount: 1 }]
          })
        ).rejects.toThrow(DbUniqueConflictError);
      });

      it('listTrainingKeysByUsageIds uses narrow schema resilience against corrupted unrelated fields', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamId = createEntityId();
        const usageId = createEntityId();

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: UsageItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  usageId: new Types.ObjectId(usageId),
                  name: null,
                  amount: 'corrupted-amount',
                  itemType: UsageItemTypeEnum.training_qa,
                  modelId: '507F1F77BCF86CD799439033',
                  time: 'not-a-date'
                }
              }
            : {
                table: UsageItemTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  usage_id: usageId,
                  name: null,
                  amount: null,
                  item_type: UsageItemTypeEnum.training_qa,
                  model_id: '507F1F77BCF86CD799439033',
                  time: null
                }
              }
        );

        const otherId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: UsageItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  usageId: new Types.ObjectId(otherId),
                  name: 'Vector',
                  amount: 0,
                  itemType: UsageItemTypeEnum.training_vector,
                  modelId: 'Legacy-Model',
                  time: null
                }
              }
            : {
                table: UsageItemTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  usage_id: otherId,
                  name: 'Vector',
                  amount: 0,
                  item_type: UsageItemTypeEnum.training_vector,
                  model_id: 'Legacy-Model',
                  time: null
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: UsageItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(createEntityId()),
                  usageId: new Types.ObjectId(otherId),
                  name: 'Other Team',
                  amount: 0,
                  itemType: UsageItemTypeEnum.training_vector,
                  modelId: 'Other-Team',
                  time: null
                }
              }
            : {
                table: UsageItemTableName,
                row: {
                  _id: createEntityId(),
                  team_id: createEntityId(),
                  usage_id: otherId,
                  name: 'Other Team',
                  amount: 0,
                  item_type: UsageItemTypeEnum.training_vector,
                  model_id: 'Other-Team',
                  time: null
                }
              }
        );
        expect(await repo.listTrainingKeysByUsageIds({ teamId, usageIds: [] })).toEqual([]);
        expect(
          await repo.listTrainingKeysByUsageIds({ teamId: 'bad-id', usageIds: [usageId] })
        ).toEqual([]);
        const keys = await repo.listTrainingKeysByUsageIds({
          teamId,
          usageIds: [usageId, otherId, otherId.toUpperCase(), 'invalid']
        });
        expect(keys).toHaveLength(2);
        expect(keys).toEqual(
          expect.arrayContaining([
            {
              usageId,
              itemType: UsageItemTypeEnum.training_qa,
              modelId: '507f1f77bcf86cd799439033'
            },
            {
              usageId: otherId,
              itemType: UsageItemTypeEnum.training_vector,
              modelId: 'Legacy-Model'
            }
          ])
        );
      });

      it('normalizes legacy BSON Decimal128/Long and SQL BIGINT/DOUBLE numeric fields in listByUsageIds and listTrainingKeysByUsageIds', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const { Decimal128, Long } = mongo.BSON;
        const teamId = createEntityId();
        const usageId = createEntityId();
        const docId = new Types.ObjectId();

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: UsageItemCollectionName,
                row: {
                  _id: docId,
                  teamId: new Types.ObjectId(teamId),
                  usageId: new Types.ObjectId(usageId),
                  name: 'Legacy BSON Numeric Row',
                  amount: Decimal128.fromString('12.345'),
                  itemType: Decimal128.fromString(String(UsageItemTypeEnum.training_qa)),
                  time: new Date('2026-12-01T00:00:00.000Z'),
                  inputTokens: Long.fromNumber(1024),
                  outputTokens: Decimal128.fromString('256'),
                  totalTokens: Long.fromNumber(1280),
                  cacheReadTokens: Decimal128.fromString('64'),
                  cacheCreationTokens: Long.fromNumber(32),
                  charsLength: Long.fromNumber(4096),
                  duration: Decimal128.fromString('3.75'),
                  pages: Long.fromNumber(8),
                  count: Decimal128.fromString('2'),
                  modelId: '507F1F77BCF86CD799439066'
                }
              }
            : {
                table: UsageItemTableName,
                row: {
                  _id: docId.toHexString(),
                  team_id: teamId,
                  usage_id: usageId,
                  name: 'Legacy BSON Numeric Row',
                  amount: 12.345,
                  item_type: UsageItemTypeEnum.training_qa,
                  time: new Date('2026-12-01T00:00:00.000Z'),
                  input_tokens: 1024,
                  output_tokens: 256,
                  total_tokens: 1280,
                  cache_read_tokens: 64,
                  cache_creation_tokens: 32,
                  chars_length: 4096,
                  duration: 3.75,
                  pages: 8,
                  count: 2,
                  model_id: '507F1F77BCF86CD799439066'
                }
              }
        );

        const rows = await repo.listByUsageIds({ teamId, usageIds: [usageId] });
        expect(rows).toEqual([
          {
            _id: docId.toHexString(),
            teamId,
            usageId,
            name: 'Legacy BSON Numeric Row',
            amount: 12.345,
            itemType: UsageItemTypeEnum.training_qa,
            time: new Date('2026-12-01T00:00:00.000Z'),
            inputTokens: 1024,
            outputTokens: 256,
            totalTokens: 1280,
            cacheReadTokens: 64,
            cacheCreationTokens: 32,
            charsLength: 4096,
            duration: 3.75,
            pages: 8,
            count: 2,
            modelId: '507f1f77bcf86cd799439066'
          }
        ]);

        const trainingKeys = await repo.listTrainingKeysByUsageIds({ teamId, usageIds: [usageId] });
        expect(trainingKeys).toEqual([
          {
            usageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId: '507f1f77bcf86cd799439066'
          }
        ]);
      });

      it('handles incrementOne & bulkIncrement (>500 chunks), legacy null fields, $literal name, zero cache guard, and transactions', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamId = createEntityId();
        const usageId = createEntityId();
        const modelId = '507f1f77bcf86cd799439044';

        // 1. Non-upsert update on missing item is a no-op
        await repo.incrementOne({
          data: {
            teamId,
            usageId,
            itemType: UsageItemTypeEnum.training_vector,
            amountDelta: 5
          }
        });
        expect(await repo.listByUsageIds({ teamId, usageIds: [usageId] })).toEqual([]);

        // 2. Legacy null fields accumulate cleanly without error
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: UsageItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  usageId: new Types.ObjectId(usageId),
                  name: 'Legacy Null Counters',
                  amount: null,
                  inputTokens: null,
                  cacheReadTokens: null,
                  itemType: UsageItemTypeEnum.training_vector,
                  time: new Date()
                }
              }
            : {
                table: UsageItemTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  usage_id: usageId,
                  name: 'Legacy Null Counters',
                  amount: null,
                  input_tokens: null,
                  cache_read_tokens: null,
                  item_type: UsageItemTypeEnum.training_vector,
                  time: new Date()
                }
              }
        );
        await repo.incrementOne({
          data: {
            teamId,
            usageId,
            itemType: UsageItemTypeEnum.training_vector,
            amountDelta: 4,
            inputTokensDelta: 100,
            cacheReadTokensDelta: 0,
            charsLengthDelta: 0
          }
        });
        const [legacyUpdated] = await repo.listByUsageIds({ teamId, usageIds: [usageId] });
        expect(legacyUpdated).toMatchObject({ amount: 4, inputTokens: 100 });
        expect(legacyUpdated).toHaveProperty('cacheReadTokens', 0);
        if (backend.name === 'mongo') expect(legacyUpdated).toHaveProperty('charsLength', 0);
        else expect(legacyUpdated).not.toHaveProperty('charsLength');

        // 3. Upsert with $literal name guard + server $$NOW time + subsequent increment preserves name
        await repo.incrementOne({
          data: {
            teamId,
            usageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId,
            upsertName: '$teamId',
            amountDelta: 2,
            inputTokensDelta: 50,
            totalTokensDelta: 50,
            cacheReadTokensDelta: 10
          }
        });
        await repo.incrementOne({
          data: {
            teamId,
            usageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId,
            upsertName: 'ShouldNotOverwrite',
            totalTokensDelta: 25,
            amountDelta: 3,
            cacheReadTokensDelta: 0
          }
        });
        const upsertedItems = (await repo.listByUsageIds({ teamId, usageIds: [usageId] })).filter(
          (item) => item.itemType === UsageItemTypeEnum.training_qa
        );
        expect(upsertedItems).toHaveLength(1);
        expect(upsertedItems[0]).toMatchObject({
          name: '$teamId',
          modelId,
          amount: 5,
          ...(backend.name === 'mongo' ? { totalTokens: 75 } : {}),
          inputTokens: 50,
          cacheReadTokens: 10
        });
        expect(upsertedItems[0]!.time).toBeInstanceOf(Date);

        // 4. bulkIncrement across >500 items
        const bulkUsageIds = Array.from({ length: 501 }, () => createEntityId());
        await repo.bulkIncrement({
          items: bulkUsageIds.map((uid, idx) => ({
            teamId,
            usageId: uid,
            itemType: UsageItemTypeEnum.training_autoIndex,
            modelId,
            upsertName: `Auto ${idx}`,
            amountDelta: 1,
            inputTokensDelta: 10
          }))
        });
        const bulkRows = await repo.listByUsageIds({ teamId, usageIds: bulkUsageIds });
        expect(bulkRows).toHaveLength(501);

        // 5. Transaction commit & rollback + ordinary non-transactional ClientSession
        const txUsageId = createEntityId();
        await expect(
          runInTransaction(async (tx) => {
            await repo.createMany({
              items: [{ teamId, usageId: txUsageId, name: 'Rolled Back', amount: 1 }],
              tx
            });
            throw new Error('force rollback');
          })
        ).rejects.toThrow('force rollback');
        expect(await repo.listByUsageIds({ teamId, usageIds: [txUsageId] })).toEqual([]);

        await runInTransaction(async (tx) => {
          await repo.createMany({
            items: [
              {
                teamId,
                usageId: txUsageId,
                name: 'Committed',
                itemType: UsageItemTypeEnum.training_vector,
                modelId,
                amount: 1
              }
            ],
            tx
          });
          await repo.bulkIncrement({
            items: [
              {
                teamId,
                usageId: txUsageId,
                itemType: UsageItemTypeEnum.training_vector,
                modelId,
                upsertName: 'Vector',
                amountDelta: 2
              }
            ],
            tx
          });
        });
        expect(await repo.listByUsageIds({ teamId, usageIds: [txUsageId] })).toMatchObject([
          { name: 'Committed', amount: 3 }
        ]);

        if (ctx.dialect === 'mongo') {
          const mongoModel = getDbRuntime().bindMongoModel<
            UsageItemMongoDoc,
            Model<UsageItemMongoDoc>
          >(usageItemMongoCollection);
          const clientSession = await mongoModel.db.startSession();
          try {
            expect(clientSession.inTransaction()).toBe(false);
            const nonTxManaged = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: clientSession
            });
            const nonTxRows = await repo.listByUsageIds({
              teamId,
              usageIds: [txUsageId],
              tx: nonTxManaged.session
            });
            expect(nonTxRows).toHaveLength(1);
            nonTxManaged.dispose('committed');
          } finally {
            await clientSession.endSession();
          }
        } else {
          // 跨方言事务会话拒绝与读写一致语义
          const foreignManaged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: undefined
          });
          try {
            await expect(
              repo.listByUsageIds({ teamId, usageIds: [txUsageId], tx: foreignManaged.session })
            ).rejects.toThrow(DbConfigurationError);
          } finally {
            foreignManaged.dispose('aborted');
          }
        }
      });

      it.each(['incrementOne', 'bulkIncrement'] as const)(
        '%s matches legacy uppercase/mixed-case/ObjectId 24-hex modelId in place without splitting rows, normalizes upserts, and matches non-ID model names verbatim',
        async (mode) => {
          const repo = injectRepo(UsageItemRepoToken);
          const teamId = createEntityId();
          const canonicalModelId = '507f1f77bcf86cd799439051';
          const siblingModelId = '507f1f77bcf86cd799439059';
          const legacyNonIdModel = 'Text-Embedding-3-Small';
          const runIncrement = (input: {
            usageId: string;
            itemType: UsageItemTypeEnum;
            modelId: string;
            upsertName: string;
            amountDelta: number;
          }) =>
            mode === 'incrementOne'
              ? repo.incrementOne({ data: { teamId, ...input } })
              : repo.bulkIncrement({ items: [{ teamId, ...input }] });

          const cases: Array<{
            label: string;
            storedModelId: string | Types.ObjectId;
            incomingModelId: string;
            expectedModelId: string;
          }> = [
            {
              label: 'legacy uppercase 24-hex string',
              storedModelId: canonicalModelId.toUpperCase(),
              incomingModelId: canonicalModelId,
              expectedModelId: canonicalModelId
            },
            {
              label: 'legacy mixed-case 24-hex string with uppercase incoming',
              storedModelId: '507f1F77BcF86cd799439051',
              incomingModelId: canonicalModelId.toUpperCase(),
              expectedModelId: canonicalModelId
            },
            ...(ctx.dialect === 'mongo'
              ? [
                  {
                    label: 'legacy BSON ObjectId',
                    storedModelId: new Types.ObjectId(canonicalModelId),
                    incomingModelId: canonicalModelId,
                    expectedModelId: canonicalModelId
                  }
                ]
              : []),
            {
              label: 'canonical lowercase 24-hex control',
              storedModelId: canonicalModelId,
              incomingModelId: canonicalModelId.toUpperCase(),
              expectedModelId: canonicalModelId
            },
            {
              label: 'non-ID model name exact match',
              storedModelId: legacyNonIdModel,
              incomingModelId: legacyNonIdModel,
              expectedModelId: legacyNonIdModel
            }
          ];

          for (const testCase of cases) {
            const usageId = createEntityId();
            const originalRowId = new Types.ObjectId();

            await ctx.insertRawRow(
              ctx.dialect === 'mongo'
                ? {
                    table: UsageItemCollectionName,
                    row: {
                      _id: originalRowId,
                      teamId: new Types.ObjectId(teamId),
                      usageId: new Types.ObjectId(usageId),
                      name: `Original (${testCase.label})`,
                      amount: 4,
                      itemType: UsageItemTypeEnum.training_qa,
                      modelId: testCase.storedModelId,
                      time: new Date()
                    }
                  }
                : {
                    table: UsageItemTableName,
                    row: {
                      _id: originalRowId.toHexString(),
                      team_id: teamId,
                      usage_id: usageId,
                      name: `Original (${testCase.label})`,
                      amount: 4,
                      item_type: UsageItemTypeEnum.training_qa,
                      model_id: String(testCase.storedModelId),
                      time: new Date()
                    }
                  }
            );
            // 同账单混入其他模型、尾换行字符串与异常类型 modelId 行，验证匹配谓词精准隔离
            await ctx.insertRawRow(
              ctx.dialect === 'mongo'
                ? {
                    table: UsageItemCollectionName,
                    row: {
                      _id: new Types.ObjectId(),
                      teamId: new Types.ObjectId(teamId),
                      usageId: new Types.ObjectId(usageId),
                      name: 'Sibling Other Model',
                      amount: 10,
                      itemType: UsageItemTypeEnum.training_qa,
                      modelId: siblingModelId,
                      time: new Date()
                    }
                  }
                : {
                    table: UsageItemTableName,
                    row: {
                      _id: createEntityId(),
                      team_id: teamId,
                      usage_id: usageId,
                      name: 'Sibling Other Model',
                      amount: 10,
                      item_type: UsageItemTypeEnum.training_qa,
                      model_id: siblingModelId,
                      time: new Date()
                    }
                  }
            );
            await ctx.insertRawRow(
              ctx.dialect === 'mongo'
                ? {
                    table: UsageItemCollectionName,
                    row: {
                      _id: new Types.ObjectId(),
                      teamId: new Types.ObjectId(teamId),
                      usageId: new Types.ObjectId(usageId),
                      name: 'Sibling Trailing Newline',
                      amount: 2,
                      itemType: UsageItemTypeEnum.training_qa,
                      modelId: `${canonicalModelId}\n`,
                      time: new Date()
                    }
                  }
                : {
                    table: UsageItemTableName,
                    row: {
                      _id: createEntityId(),
                      team_id: teamId,
                      usage_id: usageId,
                      name: 'Sibling Trailing Newline',
                      amount: 2,
                      item_type: UsageItemTypeEnum.training_qa,
                      model_id: `${canonicalModelId}\n`,
                      time: new Date()
                    }
                  }
            );
            if (ctx.dialect === 'mongo') {
              await ctx.insertRawRow({
                table: UsageItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  usageId: new Types.ObjectId(usageId),
                  name: 'Sibling Corrupted ModelId',
                  amount: 1,
                  itemType: UsageItemTypeEnum.training_qa,
                  modelId: 12345,
                  time: new Date()
                }
              });
            }

            await runIncrement({
              usageId,
              itemType: UsageItemTypeEnum.training_qa,
              modelId: testCase.incomingModelId,
              upsertName: 'QA Fallback',
              amountDelta: 3
            });

            const matchedRows = (await repo.listByUsageIds({ teamId, usageIds: [usageId] })).filter(
              (row) =>
                row.itemType === UsageItemTypeEnum.training_qa &&
                row.modelId === testCase.expectedModelId
            );
            expect(matchedRows, testCase.label).toHaveLength(1);
            expect(matchedRows[0], testCase.label).toMatchObject({
              _id: originalRowId.toHexString(),
              amount: 7,
              modelId: testCase.expectedModelId,
              name: `Original (${testCase.label})`
            });

            if (ctx.dialect === 'mongo') {
              const mongoModel = getDbRuntime().bindMongoModel<
                UsageItemMongoDoc,
                Model<UsageItemMongoDoc>
              >(usageItemMongoCollection);
              const rawUpdated = await mongoModel.findById(originalRowId).lean();
              expect(rawUpdated?.modelId, testCase.label).toEqual(testCase.storedModelId);
            } else {
              const rawUpdated = await getOceanBaseDb()
                .selectFrom(UsageItemTableName)
                .select('model_id')
                .where('_id', '=', originalRowId.toHexString())
                .executeTakeFirstOrThrow();
              expect(rawUpdated.model_id, testCase.label).toBe(String(testCase.storedModelId));
            }
          }

          // Upsert 缺失行时，大写 24-hex 必须以规范小写落盘且不得漏写 modelId
          const upsertUsageId = createEntityId();
          await runIncrement({
            usageId: upsertUsageId,
            itemType: UsageItemTypeEnum.training_vector,
            modelId: canonicalModelId.toUpperCase(),
            upsertName: 'Vector Upsert',
            amountDelta: 6
          });
          const upsertedRows = await repo.listByUsageIds({ teamId, usageIds: [upsertUsageId] });
          expect(upsertedRows).toHaveLength(1);
          expect(upsertedRows[0]).toMatchObject({
            name: 'Vector Upsert',
            amount: 6,
            modelId: canonicalModelId
          });
          if (ctx.dialect === 'mongo') {
            const mongoModel = getDbRuntime().bindMongoModel<
              UsageItemMongoDoc,
              Model<UsageItemMongoDoc>
            >(usageItemMongoCollection);
            const rawUpserted = await mongoModel
              .findOne({ usageId: new Types.ObjectId(upsertUsageId) })
              .lean();
            expect(rawUpserted?.modelId).toBe(canonicalModelId);
          } else {
            const rawUpserted = await getOceanBaseDb()
              .selectFrom(UsageItemTableName)
              .select('model_id')
              .where('usage_id', '=', upsertUsageId)
              .executeTakeFirstOrThrow();
            expect(rawUpserted.model_id).toBe(canonicalModelId);
          }

          // 非 ID 模型名保持大小写敏感原文匹配：不同大小写不合并到已有行
          const nonIdUsageId = createEntityId();
          const nonIdRowId = new Types.ObjectId();
          await ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: UsageItemCollectionName,
                  row: {
                    _id: nonIdRowId,
                    teamId: new Types.ObjectId(teamId),
                    usageId: new Types.ObjectId(nonIdUsageId),
                    name: 'Non-ID Exact',
                    amount: 4,
                    itemType: UsageItemTypeEnum.training_vector,
                    modelId: legacyNonIdModel,
                    time: new Date()
                  }
                }
              : {
                  table: UsageItemTableName,
                  row: {
                    _id: nonIdRowId.toHexString(),
                    team_id: teamId,
                    usage_id: nonIdUsageId,
                    name: 'Non-ID Exact',
                    amount: 4,
                    item_type: UsageItemTypeEnum.training_vector,
                    model_id: legacyNonIdModel,
                    time: new Date()
                  }
                }
          );
          await runIncrement({
            usageId: nonIdUsageId,
            itemType: UsageItemTypeEnum.training_vector,
            modelId: legacyNonIdModel.toLowerCase(),
            upsertName: 'Different Case Model',
            amountDelta: 3
          });
          const nonIdRows = await repo.listByUsageIds({ teamId, usageIds: [nonIdUsageId] });
          expect(nonIdRows).toHaveLength(2);
          expect(nonIdRows.find((row) => row._id === nonIdRowId.toHexString())).toMatchObject({
            modelId: legacyNonIdModel,
            amount: 4
          });
          expect(nonIdRows.find((row) => row._id !== nonIdRowId.toHexString())).toMatchObject({
            modelId: legacyNonIdModel.toLowerCase(),
            amount: 3
          });
        }
      );

      it('distinguishes trailing ASCII spaces in modelId across incrementOne and bulkIncrement (2, 20, 21 items) while keeping 24-hex case-insensitive matching', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamId = createEntityId();
        const canonicalModelId = '507f1f77bcf86cd799439077';

        const modes = [
          { label: 'incrementOne', batchSize: 1 },
          { label: 'bulkIncrement-2', batchSize: 2 },
          { label: 'bulkIncrement-20', batchSize: 20 },
          { label: 'bulkIncrement-21', batchSize: 21 }
        ] as const;

        for (const { label, batchSize } of modes) {
          const usageId = createEntityId();
          const hexUsageId = createEntityId();
          const fillerUsageIds = Array.from({ length: Math.max(0, batchSize - 1) }, () =>
            createEntityId()
          );

          await repo.createMany({
            items: [
              {
                teamId,
                usageId,
                name: 'Demo Exact',
                itemType: UsageItemTypeEnum.training_qa,
                modelId: 'demo',
                amount: 10
              },
              {
                teamId,
                usageId: hexUsageId,
                name: 'Hex Exact',
                itemType: UsageItemTypeEnum.training_qa,
                modelId: canonicalModelId,
                amount: 10
              }
            ]
          });

          const targetItem = {
            teamId,
            usageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId: 'demo ',
            upsertName: 'Demo Trailing Space',
            amountDelta: 3
          };
          const hexUpperMergeItem = {
            teamId,
            usageId: hexUsageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId: canonicalModelId.toUpperCase(),
            upsertName: 'Hex Upper Should Merge',
            amountDelta: 2
          };
          const hexTrailingSpaceItem = {
            teamId,
            usageId: hexUsageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId: `${canonicalModelId} `,
            upsertName: 'Hex Trailing Space',
            amountDelta: 5
          };

          if (batchSize === 1) {
            await repo.incrementOne({ data: targetItem });
            await repo.incrementOne({ data: hexUpperMergeItem });
            await repo.incrementOne({ data: hexTrailingSpaceItem });
          } else {
            const fillerItems = fillerUsageIds.map((uid, idx) => ({
              teamId,
              usageId: uid,
              itemType: UsageItemTypeEnum.training_vector,
              modelId: `filler-${idx}`,
              upsertName: `Filler ${idx}`,
              amountDelta: 1
            }));
            // targetItem 与 hexUpperMergeItem 的 usageId 不同，互不重叠；精确维持单批长度为 2/20/21。
            await repo.bulkIncrement({
              items: [targetItem, hexUpperMergeItem, ...fillerItems.slice(0, batchSize - 2)]
            });
            await repo.bulkIncrement({ items: [hexTrailingSpaceItem, ...fillerItems] });
          }

          const demoRows = await repo.listByUsageIds({ teamId, usageIds: [usageId] });
          expect(demoRows, label).toHaveLength(2);
          expect(demoRows.find((row) => row.modelId === 'demo')?.amount, label).toBe(10);
          expect(demoRows.find((row) => row.modelId === 'demo ')?.amount, label).toBe(3);

          const hexRows = await repo.listByUsageIds({ teamId, usageIds: [hexUsageId] });
          expect(hexRows, label).toHaveLength(2);
          expect(hexRows.find((row) => row.modelId === canonicalModelId)?.amount, label).toBe(12);
          expect(hexRows.find((row) => row.modelId === `${canonicalModelId} `)?.amount, label).toBe(
            5
          );
        }
      }, 60_000);

      it('preserves decimal precision, backfills null name/time on upsert without overwriting, enforces 360d TTL, and validates createMany session on line 1', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamId = createEntityId();
        const usageId = createEntityId();
        const modelId = createEntityId();
        const expiredTime = new Date(Date.now() - 361 * 24 * 60 * 60 * 1000);
        const recentTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const backfillTime = new Date('2026-12-10T10:20:30.000Z');

        // 1. 有限小数连续增量无损回读（对齐 Mongo Number 与 OceanBase DOUBLE）
        await repo.createMany({
          items: [
            {
              teamId,
              usageId,
              name: 'Fractional Item',
              itemType: UsageItemTypeEnum.training_vector,
              modelId,
              amount: 0.1,
              inputTokens: 1,
              outputTokens: 0.5,
              cacheReadTokens: 0.25,
              cacheCreationTokens: 0.5,
              charsLength: 1.5,
              pages: 0.5,
              count: 0.25,
              time: recentTime
            }
          ]
        });
        for (let i = 0; i < 2; i += 1) {
          await repo.incrementOne({
            data: {
              teamId,
              usageId,
              itemType: UsageItemTypeEnum.training_vector,
              modelId,
              amountDelta: 0.15,
              inputTokensDelta: 0.5,
              outputTokensDelta: 0.25,
              cacheReadTokensDelta: 0.5,
              cacheCreationTokensDelta: 0.25,
              charsLengthDelta: 0.75,
              pagesDelta: 0.25,
              countDelta: 0.25
            }
          });
        }
        const [fractionalRow] = await repo.listByUsageIds({ teamId, usageIds: [usageId] });
        expect(fractionalRow?.amount).toBeCloseTo(0.4, 6);
        expect(fractionalRow?.inputTokens).toBeCloseTo(2, 6);
        expect(fractionalRow?.outputTokens).toBeCloseTo(1, 6);
        expect(fractionalRow?.cacheReadTokens).toBeCloseTo(1.25, 6);
        expect(fractionalRow?.cacheCreationTokens).toBeCloseTo(1, 6);
        expect(fractionalRow?.charsLength).toBeCloseTo(3, 6);
        expect(fractionalRow?.pages).toBeCloseTo(1, 6);
        expect(fractionalRow?.count).toBeCloseTo(0.75, 6);

        // 2. upsertName 命中 name/time 为 null 的旧行时补齐，且不覆盖已有值
        const nullMetaUsageId = createEntityId();
        const keepMetaUsageId = createEntityId();
        const keepTime = new Date(recentTime.getTime());
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: UsageItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  usageId: new Types.ObjectId(nullMetaUsageId),
                  name: null,
                  time: null,
                  amount: 1,
                  itemType: UsageItemTypeEnum.training_qa,
                  modelId
                }
              }
            : {
                table: UsageItemTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  usage_id: nullMetaUsageId,
                  name: null,
                  time: null,
                  amount: 1,
                  item_type: UsageItemTypeEnum.training_qa,
                  model_id: modelId
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: UsageItemCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  usageId: new Types.ObjectId(keepMetaUsageId),
                  name: 'Keep Name',
                  time: keepTime,
                  amount: 1,
                  itemType: UsageItemTypeEnum.training_qa,
                  modelId
                }
              }
            : {
                table: UsageItemTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  usage_id: keepMetaUsageId,
                  name: 'Keep Name',
                  time: keepTime,
                  amount: 1,
                  item_type: UsageItemTypeEnum.training_qa,
                  model_id: modelId
                }
              }
        );
        await repo.incrementOne({
          data: {
            teamId,
            usageId: nullMetaUsageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId,
            upsertName: 'Filled Name',
            occurredAt: backfillTime,
            amountDelta: 2
          }
        });
        await repo.incrementOne({
          data: {
            teamId,
            usageId: keepMetaUsageId,
            itemType: UsageItemTypeEnum.training_qa,
            modelId,
            upsertName: 'Should Not Overwrite',
            occurredAt: backfillTime,
            amountDelta: 2
          }
        });
        const [filledRow] = await repo.listByUsageIds({ teamId, usageIds: [nullMetaUsageId] });
        expect(filledRow).toMatchObject({ name: 'Filled Name', amount: 3 });
        expect(filledRow?.time).toEqual(backfillTime);
        const [keptRow] = await repo.listByUsageIds({ teamId, usageIds: [keepMetaUsageId] });
        expect(keptRow).toMatchObject({ name: 'Keep Name', amount: 3 });
        expect(keptRow?.time).toEqual(keepTime);

        // 3. OceanBase 内联 360 天 TTL 过滤（保留无时间历史明细，隐藏/不更新过期行）
        if (ctx.dialect === 'oceanbase') {
          const ttlUsageId = createEntityId();
          const expiredRowId = createEntityId();
          const timelessRowId = createEntityId();
          await ctx.insertRawRow({
            table: UsageItemTableName,
            row: {
              _id: expiredRowId,
              team_id: teamId,
              usage_id: ttlUsageId,
              name: 'Expired Item',
              amount: 5,
              item_type: UsageItemTypeEnum.training_vector,
              model_id: modelId,
              time: expiredTime
            }
          });
          await ctx.insertRawRow({
            table: UsageItemTableName,
            row: {
              _id: timelessRowId,
              team_id: teamId,
              usage_id: ttlUsageId,
              name: 'Timeless Item',
              amount: 2,
              item_type: UsageItemTypeEnum.training_qa,
              model_id: modelId,
              time: null
            }
          });

          const visible = await repo.listByUsageIds({ teamId, usageIds: [ttlUsageId] });
          expect(visible.map((r) => r._id)).toEqual([timelessRowId]);
          const visibleKeys = await repo.listTrainingKeysByUsageIds({
            teamId,
            usageIds: [ttlUsageId]
          });
          expect(visibleKeys).toEqual([
            { usageId: ttlUsageId, itemType: UsageItemTypeEnum.training_qa, modelId }
          ]);

          // 无 upsertName 累加不可命中过期行，也不刷新其时间
          await repo.incrementOne({
            data: {
              teamId,
              usageId: ttlUsageId,
              itemType: UsageItemTypeEnum.training_vector,
              modelId,
              amountDelta: 99
            }
          });
          const rawExpired = await getOceanBaseDb()
            .selectFrom(UsageItemTableName)
            .select(['amount', 'time'])
            .where('_id', '=', expiredRowId)
            .executeTakeFirstOrThrow();
          expect(rawExpired.amount).toBe(5);
          expect(rawExpired.time?.getTime()).toBeLessThan(Date.now() - 360 * 24 * 60 * 60 * 1000);

          // 带 upsertName 时应新建活跃明细而非修改已过期行
          await repo.incrementOne({
            data: {
              teamId,
              usageId: ttlUsageId,
              itemType: UsageItemTypeEnum.training_vector,
              modelId,
              upsertName: 'Fresh After TTL',
              amountDelta: 7
            }
          });
          const afterUpsert = await repo.listByUsageIds({ teamId, usageIds: [ttlUsageId] });
          expect(afterUpsert.map((r) => r.name).sort()).toEqual([
            'Fresh After TTL',
            'Timeless Item'
          ]);

          // 4. createMany 外方言会话 + 非法非空载荷首行抛 DbConfigurationError（而非 ZodError）
          const foreignManaged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: {}
          });
          try {
            await expect(
              repo.createMany({
                // @ts-expect-error 故意传入非法非空载荷，验证首行先拒绝外方言会话而非抛 ZodError
                items: [{}],
                tx: foreignManaged.session
              })
            ).rejects.toThrow(DbConfigurationError);
          } finally {
            foreignManaged.dispose('aborted');
          }

          // 5. 81,921 字节 name 及 256 字符 modelId/model 写后回读无截断
          const longName = '明'.repeat(27_307);
          const longModelId = `model-${'a'.repeat(250)}`;
          const longModel = `display-${'b'.repeat(248)}`;
          const longUsageId = createEntityId();
          await repo.createMany({
            items: [
              {
                teamId,
                usageId: longUsageId,
                name: longName,
                amount: 1.25,
                itemType: UsageItemTypeEnum.training_vector,
                modelId: longModelId,
                model: longModel
              }
            ]
          });
          const [longRow] = await repo.listByUsageIds({ teamId, usageIds: [longUsageId] });
          expect(longRow?.name).toBe(longName);
          expect(longRow?.modelId).toBe(longModelId);
          expect(longRow?.model).toBe(longModel);

          // 6. 验证 createMany 空与非空调用均仅解析一次执行器
          const activeRuntime = getDbRuntime('oceanbase');
          const resolveSpy = vi.spyOn(activeRuntime, 'getOceanBaseExecutorResolver');
          try {
            await repo.createMany({ items: [] });
            expect(resolveSpy).toHaveBeenCalledTimes(1);
            resolveSpy.mockClear();
            await repo.createMany({
              items: [
                {
                  teamId,
                  usageId: longUsageId,
                  name: 'Single Resolve',
                  amount: 1
                }
              ]
            });
            expect(resolveSpy).toHaveBeenCalledTimes(1);
          } finally {
            resolveSpy.mockRestore();
          }
        }
      });

      it('uses usageId_hashed index in Mongo explain and fg_usage_items_usage_id B-tree index in OceanBase EXPLAIN', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamId = createEntityId();
        const usageId = createEntityId();

        await repo.createMany({
          items: Array.from({ length: 5 }, (_, idx) => ({
            teamId,
            usageId,
            name: `Explain ${idx}`,
            itemType: UsageItemTypeEnum.training_vector,
            amount: idx
          }))
        });

        if (ctx.dialect === 'mongo') {
          const mongoModel = getDbRuntime().bindMongoModel<
            UsageItemMongoDoc,
            Model<UsageItemMongoDoc>
          >(usageItemMongoCollection);

          const { explain: listExplain } = await captureAndExplainMongoQuery({
            model: mongoModel,
            method: 'find',
            run: () => repo.listByUsageIds({ teamId, usageIds: [usageId] })
          });
          expect(listExplain.hasCollscan).toBe(false);
          expect(listExplain.hasSort).toBe(false);
          expect(listExplain.usesIndex('usageId_hashed')).toBe(true);

          const { explain: keysExplain } = await captureAndExplainMongoQuery({
            model: mongoModel,
            method: 'find',
            run: () => repo.listTrainingKeysByUsageIds({ teamId, usageIds: [usageId] })
          });
          expect(keysExplain.hasCollscan).toBe(false);
          expect(keysExplain.hasSort).toBe(false);
          expect(keysExplain.usesIndex('usageId_hashed')).toBe(true);

          const { explain: batchKeysExplain } = await captureAndExplainMongoQuery({
            model: mongoModel,
            method: 'find',
            run: () =>
              repo.listTrainingKeysByUsageIds({ teamId, usageIds: [usageId, createEntityId()] })
          });
          expect(batchKeysExplain.hasCollscan).toBe(false);
          expect(batchKeysExplain.hasSort).toBe(false);
          expect(batchKeysExplain.usesIndex('usageId_hashed')).toBe(true);
        } else {
          const obDb = getOceanBaseDb();
          const usageId2 = createEntityId();
          await repo.createMany({
            items: [
              ...Array.from({ length: 3 }, (_, idx) => ({
                teamId,
                usageId: usageId2,
                name: `Explain B ${idx}`,
                itemType: UsageItemTypeEnum.training_vector,
                amount: idx + 1
              })),
              ...Array.from({ length: 40 }, (_, idx) => ({
                teamId: createEntityId(),
                usageId: createEntityId(),
                name: `Noise ${idx}`,
                itemType: UsageItemTypeEnum.training_vector,
                amount: 1
              }))
            ]
          });
          await sql.raw(`ANALYZE TABLE \`${UsageItemTableName}\``).execute(obDb);

          const { captureNonTx, captureRolledBackTx, explainQueries } =
            createOceanBaseExplainCapture<UsageItemDatabase>({
              executor: obDb,
              repoToken: UsageItemRepoToken
            });

          const explainUsageItem = (
            captured: Awaited<ReturnType<typeof captureNonTx>>,
            rules: Array<{
              sqlPrefix: 'select' | 'update' | 'delete';
              label: string;
              scans: Array<{ table: string; index: string | readonly string[] }>;
            }>,
            label: string
          ) =>
            assertOceanBaseExplainEntries({
              captured,
              explainQueries,
              rules,
              label
            });
          const usageItemUsageIndexRule = (sqlPrefix: 'select' | 'update', label: string) => ({
            sqlPrefix,
            label,
            scans: [{ table: UsageItemTableName, index: 'fg_usage_items_usage_id' }]
          });

          await explainUsageItem(
            await captureNonTx(() => repo.listByUsageIds({ teamId, usageIds: [usageId] })),
            [usageItemUsageIndexRule('select', 'usageItem.listByUsageIds')],
            'usageItem.listByUsageIds'
          );

          // 批量预取（多 usageId IN 分支）
          await explainUsageItem(
            await captureNonTx(() =>
              repo.listByUsageIds({ teamId, usageIds: [usageId, usageId2] })
            ),
            [usageItemUsageIndexRule('select', 'usageItem.listByUsageIds batch')],
            'usageItem.listByUsageIds batch'
          );

          await explainUsageItem(
            await captureNonTx(() =>
              repo.listTrainingKeysByUsageIds({ teamId, usageIds: [usageId] })
            ),
            [usageItemUsageIndexRule('select', 'usageItem.listTrainingKeysByUsageIds')],
            'usageItem.listTrainingKeysByUsageIds'
          );

          await explainUsageItem(
            await captureRolledBackTx((tx) =>
              repo.incrementOne({
                data: {
                  teamId,
                  usageId,
                  itemType: UsageItemTypeEnum.training_vector,
                  amountDelta: 0.5
                },
                tx
              })
            ),
            [usageItemUsageIndexRule('update', 'usageItem.incrementOne')],
            'usageItem.incrementOne'
          );

          // 21 个互不重叠作用域命中大批量分支：捕获预取 SELECT + 21 条 UPDATE，且均命中 fg_usage_items_usage_id
          const hexModelId = '507f1f77bcf86cd799439088';
          const bulkScopes = Array.from({ length: 21 }, (_, index) => ({
            teamId,
            usageId: createEntityId(),
            itemType: UsageItemTypeEnum.training_vector,
            modelId: index === 0 ? 'model\\a' : index === 1 ? hexModelId : `model-plain-${index}`,
            amount: index + 1
          }));
          await repo.createMany({
            items: bulkScopes.map((item) => ({
              ...item,
              name: `Bulk Scope ${item.usageId}`
            }))
          });
          const bulkItems = bulkScopes.map(({ teamId: t, usageId: u, itemType, modelId }) => ({
            teamId: t,
            usageId: u,
            itemType,
            modelId,
            amountDelta: 0.5
          }));
          const bulkIncCaptured = await captureRolledBackTx((tx) =>
            repo.bulkIncrement({ items: bulkItems, tx })
          );
          expect(bulkIncCaptured).toHaveLength(22);
          expect(bulkIncCaptured[0]?.sql).toMatch(/^select\s/i);
          expect(bulkIncCaptured[0]?.sql).toContain('`usage_id` in');
          expect(bulkIncCaptured[1]?.sql).toContain('CAST(`model_id` AS BINARY) = ?');
          expect(bulkIncCaptured[1]?.parameters).toContainEqual(Buffer.from('model\\a', 'utf8'));
          expect(bulkIncCaptured[2]?.sql).toContain(
            'CAST(LOWER(`model_id`) AS BINARY) = CAST(? AS BINARY)'
          );
          expect(bulkIncCaptured[2]?.parameters).toContainEqual(Buffer.from(hexModelId, 'utf8'));
          await explainUsageItem(
            bulkIncCaptured,
            [
              usageItemUsageIndexRule('select', 'usageItem.bulkIncrement prefetch'),
              ...bulkItems.map((_, index) =>
                usageItemUsageIndexRule('update', `usageItem.bulkIncrement update ${index}`)
              )
            ],
            'usageItem.bulkIncrement 21 scopes'
          );
          // 断言真实更新数与落库结果
          expect(await repo.bulkIncrement({ items: bulkItems })).toBe(21);
          const updatedBulkRows = await getOceanBaseDb()
            .selectFrom(UsageItemTableName)
            .select(['usage_id', 'amount'])
            .where(
              'usage_id',
              'in',
              bulkScopes.map((item) => item.usageId)
            )
            .execute();
          expect(updatedBulkRows).toHaveLength(21);
          for (const row of updatedBulkRows) {
            const expected = bulkScopes.find((item) => item.usageId === row.usage_id);
            expect(expected).toBeDefined();
            expect(Number(row.amount)).toBeCloseTo((expected?.amount ?? 0) + 0.5, 5);
          }
        }
      });

      it('writes and accumulates backslash modelId/name/model losslessly under OceanBase NO_BACKSLASH_ESCAPES from an empty table', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const repo = injectRepo(UsageItemRepoToken);
        const obDb = getOceanBaseDb();
        const teamId = createEntityId();
        const canonicalHex = '507f1f77bcf86cd799439088';

        const singleUsageId = createEntityId();
        const bulkSmallUsageId = createEntityId();
        const bulkLargeUsageId = createEntityId();
        const createdUsageId = createEntityId();
        const nullModelUsageId = createEntityId();
        const hexUsageId = createEntityId();
        const backfillUsageId = createEntityId();

        await ctx.insertRawRow({
          table: UsageItemTableName,
          row: {
            _id: createEntityId(),
            team_id: teamId,
            usage_id: backfillUsageId,
            name: null,
            amount: 1,
            item_type: UsageItemTypeEnum.training_qa,
            model_id: 'legacy\\m',
            time: new Date()
          }
        });

        await runInTransaction(
          async (tx) => {
            await withOceanBaseNoBackslashEscapesInTx({
              tx,
              run: async () => {
                // 1. incrementOne 连续两次累加单反斜杠 modelId（空表起写）-> 只保留 1 行且 amount === 6
                for (let i = 0; i < 2; i += 1) {
                  await repo.incrementOne({
                    data: {
                      teamId,
                      usageId: singleUsageId,
                      itemType: UsageItemTypeEnum.training_qa,
                      modelId: 'a\\b',
                      upsertName: 'Backslash\\One',
                      amountDelta: 3
                    },
                    tx
                  });
                }

                // 2. bulkIncrement (<= 20) 连续两次累加单反斜杠 modelId -> 只保留 1 行且 amount === 6
                const smallBatch = [
                  {
                    teamId,
                    usageId: bulkSmallUsageId,
                    itemType: UsageItemTypeEnum.training_qa,
                    modelId: 'b\\c',
                    upsertName: 'Backslash\\Small',
                    amountDelta: 3
                  },
                  {
                    teamId,
                    usageId: createEntityId(),
                    itemType: UsageItemTypeEnum.training_vector,
                    modelId: 'small-filler\\0',
                    upsertName: 'Small Filler',
                    amountDelta: 1
                  }
                ];
                await repo.bulkIncrement({ items: smallBatch, tx });
                await repo.bulkIncrement({ items: smallBatch, tx });

                // 3. bulkIncrement (> 20) 连续两次累加单反斜杠 modelId -> 只保留 1 行且 amount === 6
                const largeFillers = Array.from({ length: 20 }, (_, idx) => ({
                  teamId,
                  usageId: createEntityId(),
                  itemType: UsageItemTypeEnum.training_vector,
                  modelId: `large-filler\\${idx}`,
                  upsertName: `Large Filler ${idx}`,
                  amountDelta: 1
                }));
                const largeBatch = [
                  {
                    teamId,
                    usageId: bulkLargeUsageId,
                    itemType: UsageItemTypeEnum.training_qa,
                    modelId: 'c\\d',
                    upsertName: 'Backslash\\Large',
                    amountDelta: 3
                  },
                  ...largeFillers
                ];
                await repo.bulkIncrement({ items: largeBatch, tx });
                await repo.bulkIncrement({ items: largeBatch, tx });

                // 4. createMany 写入含反斜杠 name/modelId/model，随后 incrementOne 精确累加
                await repo.createMany({
                  items: [
                    {
                      teamId,
                      usageId: createdUsageId,
                      name: 'Created\\Name',
                      itemType: UsageItemTypeEnum.training_qa,
                      modelId: 'd\\e',
                      model: 'Model\\Display',
                      amount: 2
                    },
                    {
                      teamId,
                      usageId: nullModelUsageId,
                      name: 'NullModel\\Row',
                      itemType: UsageItemTypeEnum.training_vector,
                      amount: 5
                    }
                  ],
                  tx
                });
                await repo.incrementOne({
                  data: {
                    teamId,
                    usageId: createdUsageId,
                    itemType: UsageItemTypeEnum.training_qa,
                    modelId: 'd\\e',
                    upsertName: 'ShouldNotOverwrite',
                    totalTokensDelta: 25,
                    amountDelta: 4
                  },
                  tx
                });

                // 5. 大写 24-hex modelId 归一化合并 & COALESCE 回填含反斜杠旧行 name
                await repo.incrementOne({
                  data: {
                    teamId,
                    usageId: hexUsageId,
                    itemType: UsageItemTypeEnum.training_qa,
                    modelId: canonicalHex.toUpperCase(),
                    upsertName: 'Hex Row',
                    amountDelta: 2
                  },
                  tx
                });
                await repo.incrementOne({
                  data: {
                    teamId,
                    usageId: hexUsageId,
                    itemType: UsageItemTypeEnum.training_qa,
                    modelId: canonicalHex,
                    upsertName: 'Hex Row Ignore',
                    amountDelta: 4
                  },
                  tx
                });
                await repo.incrementOne({
                  data: {
                    teamId,
                    usageId: backfillUsageId,
                    itemType: UsageItemTypeEnum.training_qa,
                    modelId: 'legacy\\m',
                    upsertName: 'Filled\\Name',
                    amountDelta: 2
                  },
                  tx
                });
              }
            });
          },
          { repos: [UsageItemRepoToken] }
        );

        const singleRows = await repo.listByUsageIds({ teamId, usageIds: [singleUsageId] });
        expect(singleRows).toHaveLength(1);
        expect(singleRows[0]).toMatchObject({
          modelId: 'a\\b',
          name: 'Backslash\\One',
          amount: 6
        });

        const smallRows = await repo.listByUsageIds({ teamId, usageIds: [bulkSmallUsageId] });
        expect(smallRows).toHaveLength(1);
        expect(smallRows[0]).toMatchObject({
          modelId: 'b\\c',
          name: 'Backslash\\Small',
          amount: 6
        });

        const largeRows = await repo.listByUsageIds({ teamId, usageIds: [bulkLargeUsageId] });
        expect(largeRows).toHaveLength(1);
        expect(largeRows[0]).toMatchObject({
          modelId: 'c\\d',
          name: 'Backslash\\Large',
          amount: 6
        });

        const createdRows = await repo.listByUsageIds({ teamId, usageIds: [createdUsageId] });
        expect(createdRows).toHaveLength(1);
        expect(createdRows[0]).toMatchObject({
          modelId: 'd\\e',
          name: 'Created\\Name',
          model: 'Model\\Display',
          amount: 6
        });

        const rawNullRow = await obDb
          .selectFrom(UsageItemTableName)
          .select(['model_id', 'model', 'name'])
          .where('usage_id', '=', nullModelUsageId)
          .executeTakeFirstOrThrow();
        expect(rawNullRow).toEqual({
          model_id: null,
          model: null,
          name: 'NullModel\\Row'
        });

        const hexRows = await repo.listByUsageIds({ teamId, usageIds: [hexUsageId] });
        expect(hexRows).toHaveLength(1);
        expect(hexRows[0]).toMatchObject({
          modelId: canonicalHex,
          amount: 6
        });

        const backfillRows = await repo.listByUsageIds({ teamId, usageIds: [backfillUsageId] });
        expect(backfillRows).toHaveLength(1);
        expect(backfillRows[0]).toMatchObject({
          modelId: 'legacy\\m',
          name: 'Filled\\Name',
          amount: 3
        });
      });
    });
  }
});
