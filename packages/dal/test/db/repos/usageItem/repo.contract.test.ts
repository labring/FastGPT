import { mongo, Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import {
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

  it('preserves frozen collection name, main datasource, schema options, 2 legacy indexes, and fg_usage_item_dedupe_u partial unique index', () => {
    expect(UsageItemCollectionName).toBe('usage_items');
    expect(usageItemMongoCollection.datasource).toBe('main');
    expect(usageItemMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      usageItemMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        unique: options?.unique,
        partialFilterExpression: options?.partialFilterExpression,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      {
        key: { usageId: 'hashed' },
        name: undefined,
        unique: undefined,
        partialFilterExpression: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { time: 1 },
        name: undefined,
        unique: undefined,
        partialFilterExpression: undefined,
        expireAfterSeconds: USAGE_ITEM_TTL_SECONDS
      },
      {
        key: { dedupeKey: 1 },
        name: 'fg_usage_item_dedupe_u',
        unique: true,
        partialFilterExpression: { dedupeKey: { $type: 'string' } },
        expireAfterSeconds: undefined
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
      modelId: '507f1f77bcf86cd799439011'
    });
    expect(legacyObjectIdRow).not.toHaveProperty('cacheReadTokens');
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
        itemType: UsageItemTypeEnum.training_qa,
        modelId: '507F1F77BCF86CD799439012',
        time: 'corrupted-string-ignored-by-narrow-projection'
      })
    ).toEqual({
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

  it('fails closed in pure OceanBase mode across all repository methods and enforces first-line runtime check', async () => {
    const repo = injectRepo(UsageItemRepoToken);
    const validId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.createMany({ items: [] }),
        () => repo.listByUsageIds({ teamId: 'invalid-id', usageIds: [] }),
        () => repo.listTrainingKeysByUsageId({ teamId: 'invalid-id', usageId: validId }),
        () =>
          repo.incrementOne({
            data: {
              teamId: validId,
              usageId: validId,
              itemType: UsageItemTypeEnum.training_vector,
              amountDelta: 1
            }
          }),
        () => repo.bulkIncrement({ items: [] })
      ],
      expectedMessagePattern: /UsageItemRepository/
    });
  });

  it('routes Mongo-only transactions cleanly in Phase 1A hybrid mode and rejects OceanBase transactions', async () => {
    const teamId = createEntityId();
    const usageId = createEntityId();

    await runPhase1AHybridVerification({
      collections: [usageItemMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(UsageItemRepoToken);
        await runInTransaction(
          async (tx) => {
            await repo.createMany({
              items: [
                {
                  teamId,
                  usageId,
                  name: 'Hybrid Vector',
                  itemType: UsageItemTypeEnum.training_vector,
                  amount: 0,
                  inputTokens: 0,
                  modelId: '507f1f77bcf86cd799439022'
                }
              ],
              tx
            });
            await repo.incrementOne({
              data: {
                teamId,
                usageId,
                itemType: UsageItemTypeEnum.training_vector,
                modelId: '507f1f77bcf86cd799439022',
                upsertName: 'Vector',
                amountDelta: 3,
                inputTokensDelta: 100
              },
              tx
            });
          },
          { repos: [UsageItemRepoToken] }
        );
        expect(getOceanBaseTxCalls()).toBe(0);

        const rows = await repo.listByUsageIds({ teamId, usageIds: [usageId] });
        expect(rows).toMatchObject([{ amount: 3, inputTokens: 100 }]);

        await assertRejectsOceanBaseTx((obTx) =>
          repo.createMany({
            items: [{ teamId, usageId, name: 'Should fail', amount: 1 }],
            tx: obTx
          })
        );
      }
    });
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
      expect(syncReport.created).toHaveLength(1);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'fg_usage_item_dedupe_u',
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
    mongoCollections: [usageItemMongoCollection]
  });

  for (const backend of contractBackends) {
    describe(`${backend.name} backend`, () => {
      let ctx!: ContractBackendContext;

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      afterEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('isolates teams/usages, omits zero cache tokens in physical BSON, preserves explicit zeros, and handles >500 chunking', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamA = createEntityId();
        const teamB = createEntityId();
        const usageIdsA = Array.from({ length: 501 }, () => createEntityId());
        const usageIdB = createEntityId();

        const inserted = await repo.createMany({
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
        expect(inserted).toHaveLength(502);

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
        expect(rowsA[0]).not.toHaveProperty('cacheReadTokens');
        expect(rowsA[0]).not.toHaveProperty('cacheCreationTokens');
        expect(rowsA[1]).toMatchObject({
          cacheCreationTokens: 250,
          modelId: '507f1f77bcf86cd799439011'
        });
        expect(rowsA[1]).not.toHaveProperty('cacheReadTokens');

        // 校验物理 BSON 确无 0 值缓存字段落盘，且 24-hex modelId 规范落盘为小写、非 ID 模型名原样保留
        const mongoModel = getDbRuntime().bindMongoModel<
          UsageItemMongoDoc,
          Model<UsageItemMongoDoc>
        >(usageItemMongoCollection);
        const rawZeroDoc = await mongoModel
          .findOne({ usageId: new Types.ObjectId(usageIdsA[0]!) })
          .lean();
        expect(rawZeroDoc).not.toHaveProperty('cacheReadTokens');
        expect(rawZeroDoc).not.toHaveProperty('cacheCreationTokens');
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

      it('listTrainingKeysByUsageId uses narrow schema resilience against corrupted unrelated fields', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamId = createEntityId();
        const usageId = createEntityId();

        await ctx.insertRawRow({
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
        });

        const keys = await repo.listTrainingKeysByUsageId({ teamId, usageId });
        expect(keys).toEqual([
          {
            itemType: UsageItemTypeEnum.training_qa,
            modelId: '507f1f77bcf86cd799439033'
          }
        ]);
      });

      it('normalizes legacy BSON Decimal128 and Long numeric fields in listByUsageIds and listTrainingKeysByUsageId', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const { Decimal128, Long } = mongo.BSON;
        const teamId = createEntityId();
        const usageId = createEntityId();
        const docId = new Types.ObjectId();

        await ctx.insertRawRow({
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
        });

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

        const trainingKeys = await repo.listTrainingKeysByUsageId({ teamId, usageId });
        expect(trainingKeys).toEqual([
          {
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

        // 2. Legacy null fields accumulate cleanly without MongoDB Error 14
        await ctx.insertRawRow({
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
        });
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
        expect(legacyUpdated).not.toHaveProperty('cacheReadTokens');
        expect(legacyUpdated).not.toHaveProperty('charsLength');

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
            {
              label: 'legacy BSON ObjectId',
              storedModelId: new Types.ObjectId(canonicalModelId),
              incomingModelId: canonicalModelId,
              expectedModelId: canonicalModelId
            },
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

          const mongoModel = getDbRuntime().bindMongoModel<
            UsageItemMongoDoc,
            Model<UsageItemMongoDoc>
          >(usageItemMongoCollection);

          for (const testCase of cases) {
            const usageId = createEntityId();
            const originalRowId = new Types.ObjectId();

            await ctx.insertRawRow({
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
            });
            // 同账单混入其他模型、尾换行字符串与异常类型 modelId 行，验证 $or/$regex/ObjectId 谓词精准隔离
            await ctx.insertRawRow({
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
            });
            await ctx.insertRawRow({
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
            });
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

            const rawUpdated = await mongoModel.findById(originalRowId).lean();
            // 读侧归一化与存储格式独立，累加不可重写历史模型标识。
            expect(rawUpdated?.modelId, testCase.label).toEqual(testCase.storedModelId);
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
          const rawUpserted = await mongoModel
            .findOne({ usageId: new Types.ObjectId(upsertUsageId) })
            .lean();
          expect(rawUpserted?.modelId).toBe(canonicalModelId);

          // 非 ID 模型名保持大小写敏感原文匹配：不同大小写不合并到已有行
          const nonIdUsageId = createEntityId();
          const nonIdRowId = new Types.ObjectId();
          await ctx.insertRawRow({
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
          });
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

      it('uses usageId_hashed index without COLLSCAN or blocking SORT in Mongo explain', async () => {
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
          run: () => repo.listTrainingKeysByUsageId({ teamId, usageId })
        });
        expect(keysExplain.hasCollscan).toBe(false);
        expect(keysExplain.hasSort).toBe(false);
        expect(keysExplain.usesIndex('usageId_hashed')).toBe(true);

        // 捕获 createMany 实际发出的 bulkWrite updateOne，验证新键与重复键均命中局部唯一索引 fg_usage_item_dedupe_u 且零 COLLSCAN
        const dupKey = 'r-explain:1:root:n1:0:0';
        const freshKey = 'r-explain:1:root:n2:0:0';
        await repo.createMany({
          items: [{ teamId, usageId, name: 'Seed dedupe', amount: 1, dedupeKey: dupKey }]
        });
        const capturedOps: { filter: Record<string, unknown>; update: Record<string, unknown> }[] =
          [];
        const origBulkWrite = mongoModel.collection.bulkWrite.bind(mongoModel.collection);
        const bulkSpy = vi
          .spyOn(mongoModel.collection, 'bulkWrite')
          .mockImplementation((ops: any, opts?: any) => {
            for (const op of ops) {
              if (op?.updateOne) {
                capturedOps.push({ filter: op.updateOne.filter, update: op.updateOne.update });
              }
            }
            return origBulkWrite(ops, opts);
          });
        try {
          await repo.createMany({
            items: [
              { teamId, usageId, name: 'Explain fresh', amount: 2, dedupeKey: freshKey },
              { teamId, usageId, name: 'Explain dup', amount: 1, dedupeKey: dupKey }
            ]
          });
        } finally {
          bulkSpy.mockRestore();
        }
        expect(capturedOps).toHaveLength(2);
        await mongoModel.deleteOne({ dedupeKey: freshKey });
        for (const [op, expectedDocs] of [
          [capturedOps[0], 0],
          [capturedOps[1], 1]
        ] as const) {
          const inspected = inspectMongoExplainResult(
            await mongoModel.db.db!.command({
              explain: {
                update: mongoModel.collection.collectionName,
                updates: [{ q: op.filter, u: op.update, upsert: true }]
              },
              verbosity: 'executionStats'
            })
          );
          expect([
            inspected.hasCollscan,
            inspected.usesIndex('fg_usage_item_dedupe_u'),
            inspected.explain.executionStats?.totalDocsExamined
          ]).toEqual([false, true, expectedDocs]);
        }
      });

      it('deduplicates usage_items by dedupeKey across intra-batch, cross-batch, and concurrent transactions while returning only newly inserted subset', async () => {
        const repo = injectRepo(UsageItemRepoToken);
        const teamId = createEntityId();
        const usageId = createEntityId();

        // 1. 多条无 dedupeKey 的历史形态明细在 fg_usage_item_dedupe_u 局部唯一索引下互不冲突
        const plainInserted = await repo.createMany({
          items: [
            { teamId, usageId, name: 'Legacy A', amount: 1 },
            { teamId, usageId, name: 'Legacy B', amount: 2 }
          ]
        });
        expect(plainInserted).toHaveLength(2);
        expect(plainInserted.map((row) => row.inputIndex)).toEqual([0, 1]);

        // 2. 同批重复 dedupeKey 首条胜出，且跨批重投混入新条目时忽略冲突不整批回滚并只返回新插子集
        const firstBatch = await repo.createMany({
          items: [
            { teamId, usageId, name: 'Node 1 item 0', amount: 10, dedupeKey: 'r1:1:root:n1:0:0' },
            {
              teamId,
              usageId,
              name: 'Node 1 item 0 dup',
              amount: 10,
              dedupeKey: 'r1:1:root:n1:0:0'
            },
            { teamId, usageId, name: 'Node 1 item 1', amount: 5, dedupeKey: 'r1:1:root:n1:0:1' }
          ]
        });
        expect(firstBatch).toHaveLength(2);
        expect(
          firstBatch.map((row) => ({
            dedupeKey: row.dedupeKey,
            amount: row.amount,
            inputIndex: row.inputIndex
          }))
        ).toEqual([
          { dedupeKey: 'r1:1:root:n1:0:0', amount: 10, inputIndex: 0 },
          { dedupeKey: 'r1:1:root:n1:0:1', amount: 5, inputIndex: 2 }
        ]);

        // 事务内混合已存在 dedupeKey、全新 dedupeKey 与普通无 dedupeKey 明细：绝不因 E11000 中止事务，仅返回新插两条
        const txBatch = await runInTransaction(
          async (tx) =>
            repo.createMany({
              items: [
                { teamId, usageId, name: 'Dup in tx', amount: 10, dedupeKey: 'r1:1:root:n1:0:0' },
                { teamId, usageId, name: 'Fresh in tx', amount: 7, dedupeKey: 'r1:1:root:n2:0:0' },
                { teamId, usageId, name: 'Plain in tx', amount: 3 }
              ],
              tx
            }),
          { repos: [UsageItemRepoToken] }
        );
        expect(txBatch).toHaveLength(2);
        expect(
          txBatch.map((row) => ({
            dedupeKey: row.dedupeKey,
            amount: row.amount,
            inputIndex: row.inputIndex
          }))
        ).toEqual([
          { dedupeKey: 'r1:1:root:n2:0:0', amount: 7, inputIndex: 1 },
          { dedupeKey: undefined, amount: 3, inputIndex: 2 }
        ]);

        // 2b. 跨 500 条分片边界（502 条，首片与末片均混入已存在重复键）：末片新增明细的 inputIndex 与金额准确无偏移
        const chunkUsageId = createEntityId();
        await repo.createMany({
          items: [
            {
              teamId,
              usageId: chunkUsageId,
              name: 'PreChunk0',
              amount: 1,
              dedupeKey: 'r-chunk:1:0'
            },
            {
              teamId,
              usageId: chunkUsageId,
              name: 'PreChunk500',
              amount: 1,
              dedupeKey: 'r-chunk:1:500'
            }
          ]
        });
        const crossChunkItems = Array.from({ length: 502 }, (_, idx) => ({
          teamId,
          usageId: chunkUsageId,
          name: `ChunkItem-${idx}`,
          amount: idx === 501 ? 13 : 2,
          dedupeKey: `r-chunk:1:${idx}`
        }));
        const crossChunkInserted = await repo.createMany({ items: crossChunkItems });
        expect(crossChunkInserted).toHaveLength(500);
        expect(crossChunkInserted.at(-1)).toMatchObject({
          dedupeKey: 'r-chunk:1:501',
          inputIndex: 501,
          amount: 13
        });
        expect(crossChunkInserted.reduce((sum, row) => sum + row.amount, 0)).toBe(499 * 2 + 13);
        expect(await repo.listByUsageIds({ teamId, usageIds: [chunkUsageId] })).toHaveLength(502);

        // 3. 并发双事务同时写入相同全新 dedupeKey：冲突事务映射为 DbTransactionConflictError 重试收敛，总计仅插 1 条
        const raceKey = 'r-race:1:root:n-race:0:0';
        const [raceA, raceB] = await Promise.all([
          runInTransaction(
            (tx) =>
              repo.createMany({
                items: [{ teamId, usageId, name: 'Race A', amount: 9, dedupeKey: raceKey }],
                tx
              }),
            { repos: [UsageItemRepoToken] }
          ),
          runInTransaction(
            (tx) =>
              repo.createMany({
                items: [{ teamId, usageId, name: 'Race B', amount: 9, dedupeKey: raceKey }],
                tx
              }),
            { repos: [UsageItemRepoToken] }
          )
        ]);
        expect(raceA.length + raceB.length).toBe(1);

        const allRows = await repo.listByUsageIds({ teamId, usageIds: [usageId] });
        expect(allRows).toHaveLength(7);
        expect(allRows.filter((row) => row.dedupeKey === raceKey)).toHaveLength(1);
      });
    });
  }
});
