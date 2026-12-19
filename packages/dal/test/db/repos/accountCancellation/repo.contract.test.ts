import { sql, type Kysely } from 'kysely';
import mongoose, { Schema, type ClientSession } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { isMongoUniqueConflictOnFields } from '@fastgpt/dal/db/mongo/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { isOceanBaseUniqueConflictOnKey } from '@fastgpt/dal/db/oceanbase/base';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import {
  AccountCancellationReadSchema,
  type AccountCancellationDTO
} from '@fastgpt/dal/db/repos/accountCancellation/repo.type';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import {
  AccountCancellationCollectionName,
  accountCancellationMongoCollection,
  type AccountCancellationMongoDoc
} from '../../../../db/repos/accountCancellation/mongo/schema';
import {
  ACCOUNT_CANCELLATION_OCEANBASE_DDL,
  AccountCancellationTableName,
  type AccountCancellationDatabase
} from '../../../../db/repos/accountCancellation/oceanbase/table';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';

const makeHexId = (seed: string): string => seed.repeat(24).slice(0, 24);
const USER_A = makeHexId('a');
const USER_B = makeHexId('b');
const USER_C = makeHexId('c');
const USER_D = makeHexId('d');

const collectCandidates = async (records: AsyncIterable<AccountCancellationDTO>) => {
  const rows: AccountCancellationDTO[] = [];
  for await (const record of records) rows.push(record);
  return rows;
};

const makeInvalidDbSessions = (mongoSession: ClientSession) => ({
  oceanbase: createManagedDbSession({
    dialect: 'oceanbase',
    datasource: 'main',
    nativeTx: {}
  }).session,
  logMongo: createManagedDbSession({
    dialect: 'mongo',
    datasource: 'log',
    nativeTx: mongoSession
  }).session
});

describe('AccountCancellationRepository OceanBase DDL & dual-engine topology guards', () => {
  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and registers both backends', () => {
    expect(ACCOUNT_CANCELLATION_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `account_cancellation`'
    );
    expect(ACCOUNT_CANCELLATION_OCEANBASE_DDL).toContain('`requested_at` DATETIME(3) NOT NULL');
    expect(ACCOUNT_CANCELLATION_OCEANBASE_DDL).toContain('UNIQUE KEY `fg_ac_user_id` (`user_id`)');
    expect(ACCOUNT_CANCELLATION_OCEANBASE_DDL).toContain(
      'KEY `fg_ac_status_req` (`status`, `requested_at`, `_id`)'
    );
    expect(ACCOUNT_CANCELLATION_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const backends = createContractBackends({
      mongoCollections: [accountCancellationMongoCollection],
      oceanBaseTables: [AccountCancellationTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://127.0.0.1:2881/fastgpt_test'
      }
    });

    expect(backends.map((backend) => backend.dialect)).toEqual(['mongo', 'oceanbase']);
  });
});

describe('AccountCancellationMongoCollection legacy schema & index upgrade in place', () => {
  let harness: MongoTestHarness;

  beforeAll(async () => {
    harness = await createMongoTestHarness({
      collections: [accountCancellationMongoCollection]
    });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.clearAll();
  });

  it('matches legacy 2-arg model collection name, upgrades indexes cleanly, and stays bidirectionally compatible', async () => {
    const legacyConnection = new mongoose.Mongoose()
      .createConnection()
      .setClient(harness.client.connection.getClient())
      .useDb(harness.client.connection.name);

    try {
      const legacySchema = new Schema(
        {
          userId: { type: Schema.Types.ObjectId, required: true },
          status: {
            type: String,
            enum: ['pending', 'finalizing', 'completed'],
            required: true
          },
          requestedAt: { type: Date, required: true },
          notificationStatus: { type: Number, required: true, default: 0 }
        },
        {
          collection: 'account_cancellation',
          timestamps: false,
          versionKey: false
        }
      );

      // 2-arg legacy registration verifies the explicit singular collection option prevents pluralization.
      const LegacyModel = legacyConnection.model('account_cancellation', legacySchema);
      expect(LegacyModel.collection.name).toBe(accountCancellationMongoCollection.name);
      expect(LegacyModel.collection.name).toBe('account_cancellation');

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: accountCancellationMongoCollection,
        legacyIndexes: [
          {
            key: { userId: 1 },
            options: {
              name: 'userId_1',
              unique: true
            }
          },
          {
            key: { status: 1, requestedAt: 1 },
            options: {
              name: 'status_1_requestedAt_1'
            }
          }
        ],
        expectedCreatedIndexNames: []
      });

      const indexNames = liveIndexes.map((idx) => idx.name);
      expect(indexNames).toContain('userId_1');
      expect(indexNames).toContain('status_1_requestedAt_1');

      const legacyInsertDate = new Date('2026-02-01T08:00:00.000Z');
      const legacyOid = new mongoose.Types.ObjectId(USER_A);
      const insertedLegacy = await LegacyModel.collection.insertOne({
        _id: new mongoose.Types.ObjectId(makeHexId('e')),
        userId: legacyOid,
        status: 'pending',
        requestedAt: legacyInsertDate,
        notificationStatus: null,
        __v: 0
      });
      expect(insertedLegacy.acknowledged).toBe(true);

      const repo = injectRepo(AccountCancellationRepoToken);
      const readFromRepo = await repo.findByUserId({ userId: USER_A });
      expect(readFromRepo).toEqual({
        _id: makeHexId('e'),
        userId: USER_A,
        status: 'pending',
        requestedAt: legacyInsertDate,
        notificationStatus: 0
      });
      expect(() => AccountCancellationReadSchema.parse(readFromRepo)).not.toThrow();

      const repoCreatedDate = new Date('2026-02-03T10:30:00.000Z');
      const createdByRepo = await repo.create({
        data: {
          userId: USER_B,
          status: 'finalizing',
          requestedAt: repoCreatedDate
        }
      });

      const readByLegacy = await LegacyModel.findById(createdByRepo._id).lean();
      expect(readByLegacy).toBeTruthy();
      expect(String(readByLegacy?.userId)).toBe(USER_B);
      expect(readByLegacy?.status).toBe('finalizing');
      expect(readByLegacy?.requestedAt).toEqual(repoCreatedDate);
      expect(readByLegacy?.notificationStatus).toBe(0);
    } finally {
      legacyConnection.deleteModel('account_cancellation');
    }
  });
});

describe('AccountCancellationRepository contract', () => {
  const backends = createContractBackends({
    mongoCollections: [accountCancellationMongoCollection],
    oceanBaseTables: [AccountCancellationTableName],
    // 全量注册表幂等建表由 schema-drift-guard.test.ts 覆盖，单域契约仅建本表避免共享 SeekDB 启动超时。
    oceanBaseDdls: [ACCOUNT_CANCELLATION_OCEANBASE_DDL]
  });

  describe.each(backends)('$name backend', (backend) => {
    let ctx: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    }, 60_000);

    afterAll(async () => {
      await backend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    it('creates documents, normalizes DTO fields, and enforces unique userId and _id conflicts', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const requestedAt = new Date('2026-03-01T12:00:00.000Z');

      const created = await repo.create({
        data: {
          userId: USER_A.toUpperCase(),
          status: 'pending',
          requestedAt
        }
      });

      expect(created._id).toMatch(/^[0-9a-f]{24}$/);
      expect(created.userId).toBe(USER_A);
      expect(created.status).toBe('pending');
      expect(created.requestedAt).toEqual(requestedAt);
      expect(created.notificationStatus).toBe(0);

      let dupUserError: unknown;
      try {
        await repo.create({
          data: {
            userId: USER_A,
            status: 'completed',
            requestedAt: new Date('2026-03-02T00:00:00.000Z')
          }
        });
      } catch (err) {
        dupUserError = err;
      }

      expect(isDbUniqueConflictError(dupUserError)).toBe(true);
      if (ctx.dialect === 'mongo') {
        expect(isMongoUniqueConflictOnFields({ error: dupUserError, fields: ['userId'] })).toBe(
          true
        );
      } else {
        expect(
          isOceanBaseUniqueConflictOnKey({
            error: dupUserError,
            table: AccountCancellationTableName,
            keyNames: ['fg_ac_user_id']
          })
        ).toBe(true);
      }

      let dupIdError: unknown;
      try {
        await repo.create({
          data: {
            _id: created._id,
            userId: USER_B,
            status: 'pending',
            requestedAt
          }
        });
      } catch (err) {
        dupIdError = err;
      }

      expect(isDbUniqueConflictError(dupIdError)).toBe(true);
      if (ctx.dialect === 'mongo') {
        expect(isMongoUniqueConflictOnFields({ error: dupIdError, fields: ['_id'] })).toBe(true);
      } else {
        expect(
          isOceanBaseUniqueConflictOnKey({
            error: dupIdError,
            table: AccountCancellationTableName,
            keyNames: ['PRIMARY']
          })
        ).toBe(true);
      }

      await expect(
        repo.create({
          data: {
            userId: 'not-an-oid',
            status: 'pending',
            requestedAt
          }
        })
      ).rejects.toThrow();

      await expect(
        repo.create({
          data: {
            userId: USER_C,
            status: 'pending',
            requestedAt,
            notificationStatus: -1
          }
        })
      ).rejects.toThrow();
    });

    it('reads by userId, active status, and batched deduplicated userIds', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const t1 = new Date('2026-03-01T00:00:00.000Z');
      const t2 = new Date('2026-03-02T00:00:00.000Z');
      const t3 = new Date('2026-03-03T00:00:00.000Z');

      const pending = await repo.create({
        data: { userId: USER_A, status: 'pending', requestedAt: t1, notificationStatus: 2 }
      });
      const finalizing = await repo.create({
        data: { userId: USER_B, status: 'finalizing', requestedAt: t2 }
      });
      const completed = await repo.create({
        data: { userId: USER_C, status: 'completed', requestedAt: t3 }
      });

      expect(await repo.findByUserId({ userId: 'invalid-id' })).toBeNull();
      expect(await repo.findActiveByUserId({ userId: 'invalid-id' })).toBeNull();

      expect(await repo.findByUserId({ userId: USER_C })).toEqual(completed);
      expect(await repo.findByUserId({ userId: USER_D })).toBeNull();
      expect(await repo.findByUserId({ userId: USER_A, useReadReplica: true })).toEqual(pending);

      expect(await repo.findActiveByUserId({ userId: USER_A })).toEqual(pending);
      expect(await repo.findActiveByUserId({ userId: USER_B, useReadReplica: true })).toEqual(
        finalizing
      );
      expect(await repo.findActiveByUserId({ userId: USER_C })).toBeNull();

      expect(await repo.findActiveByUserIds({ userIds: [] })).toEqual([]);
      expect(await repo.findActiveByUserIds({ userIds: ['bad-id', 'also-bad'] })).toEqual([]);

      const batchResults = await repo.findActiveByUserIds({
        userIds: [USER_A, USER_A.toUpperCase(), USER_B, USER_C, USER_D, 'bad-id'],
        useReadReplica: true
      });
      expect(batchResults).toHaveLength(2);
      expect(batchResults.map((doc) => doc.userId).sort()).toEqual([USER_A, USER_B]);
    });

    it('batches findActiveByUserIds across DEFAULT_MONGO_INSERT_CHUNK_SIZE without dropping tail chunks', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const requestedAt = new Date('2026-03-05T00:00:00.000Z');
      const userIds = Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1 }, () =>
        createEntityId()
      );
      const firstId = userIds[0];
      const lastId = userIds[userIds.length - 1];

      await repo.create({
        data: { userId: firstId, status: 'pending', requestedAt }
      });
      await repo.create({
        data: { userId: lastId, status: 'finalizing', requestedAt }
      });

      const active = await repo.findActiveByUserIds({ userIds });
      expect(active.map((doc) => doc.userId).sort()).toEqual([firstId, lastId].sort());
    });

    it('deletes pending cancellation atomically only when id, userId, and pending status all match', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const t = new Date('2026-03-01T00:00:00.000Z');

      const pending = await repo.create({
        data: { userId: USER_A, status: 'pending', requestedAt: t }
      });
      const finalizing = await repo.create({
        data: { userId: USER_B, status: 'finalizing', requestedAt: t }
      });

      expect(await repo.deletePendingByIdAndUser({ id: 'invalid', userId: USER_A })).toBe(false);
      expect(await repo.deletePendingByIdAndUser({ id: pending._id, userId: 'invalid' })).toBe(
        false
      );
      expect(await repo.deletePendingByIdAndUser({ id: pending._id, userId: USER_B })).toBe(false);
      expect(await repo.deletePendingByIdAndUser({ id: finalizing._id, userId: USER_B })).toBe(
        false
      );

      expect(await repo.deletePendingByIdAndUser({ id: pending._id, userId: USER_A })).toBe(true);
      expect(await repo.deletePendingByIdAndUser({ id: pending._id, userId: USER_A })).toBe(false);
      expect(await repo.findByUserId({ userId: USER_A })).toBeNull();
      expect(await repo.findByUserId({ userId: USER_B })).toEqual(finalizing);
    });

    it('claims pending cancellation atomically with CAS under concurrent claims', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const t = new Date('2026-03-01T00:00:00.000Z');

      const pending = await repo.create({
        data: { userId: USER_A, status: 'pending', requestedAt: t }
      });

      expect(await repo.claimPendingToFinalizing({ id: 'bad', userId: USER_A })).toBeNull();
      expect(await repo.claimPendingToFinalizing({ id: pending._id, userId: USER_B })).toBeNull();

      const [claim1, claim2] = await Promise.all([
        repo.claimPendingToFinalizing({ id: pending._id, userId: USER_A }),
        repo.claimPendingToFinalizing({ id: pending._id, userId: USER_A })
      ]);

      const succeeded = [claim1, claim2].filter(
        (item): item is AccountCancellationDTO => item !== null
      );
      expect(succeeded).toHaveLength(1);
      expect(succeeded[0]).toEqual({
        ...pending,
        status: 'finalizing'
      });

      expect(await repo.claimPendingToFinalizing({ id: pending._id, userId: USER_A })).toBeNull();
    });

    it('updates status conditionally via updateStatusIfMatches with optional userId guard', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const t = new Date('2026-03-01T00:00:00.000Z');

      const recA = await repo.create({
        data: { userId: USER_A, status: 'pending', requestedAt: t }
      });

      expect(
        await repo.updateStatusIfMatches({
          id: 'bad',
          fromStatus: 'pending',
          toStatus: 'finalizing'
        })
      ).toBe(false);
      expect(
        await repo.updateStatusIfMatches({
          id: recA._id,
          userId: 'bad',
          fromStatus: 'pending',
          toStatus: 'finalizing'
        })
      ).toBe(false);
      expect(
        await repo.updateStatusIfMatches({
          id: recA._id,
          userId: USER_B,
          fromStatus: 'pending',
          toStatus: 'finalizing'
        })
      ).toBe(false);
      expect(
        await repo.updateStatusIfMatches({
          id: recA._id,
          fromStatus: 'finalizing',
          toStatus: 'completed'
        })
      ).toBe(false);

      // Admin initiation path: pending -> finalizing without userId
      expect(
        await repo.updateStatusIfMatches({
          id: recA._id,
          fromStatus: 'pending',
          toStatus: 'finalizing'
        })
      ).toBe(true);

      // Finalizer completion path: finalizing -> completed with userId guard
      expect(
        await repo.updateStatusIfMatches({
          id: recA._id,
          userId: USER_A,
          fromStatus: 'finalizing',
          toStatus: 'completed'
        })
      ).toBe(true);
      expect(
        await repo.updateStatusIfMatches({
          id: recA._id,
          userId: USER_A,
          fromStatus: 'finalizing',
          toStatus: 'completed'
        })
      ).toBe(false);

      const finalDoc = await repo.findByUserId({ userId: USER_A });
      expect(finalDoc?.status).toBe('completed');
    });

    it('marks pending reminder bits idempotently and atomically across concurrent calls', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const t = new Date('2026-03-01T00:00:00.000Z');

      const pending = await repo.create({
        data: { userId: USER_A, status: 'pending', requestedAt: t }
      });
      const finalizing = await repo.create({
        data: { userId: USER_B, status: 'finalizing', requestedAt: t }
      });

      const [firstSeven, secondSeven] = await Promise.all([
        repo.markPendingReminderBit({ id: pending._id, bit: 4 }),
        repo.markPendingReminderBit({ id: pending._id, bit: 4 })
      ]);
      expect([firstSeven, secondSeven].filter(Boolean)).toHaveLength(1);
      expect((await repo.findByUserId({ userId: USER_A }))?.notificationStatus).toBe(4);

      expect(await repo.markPendingReminderBit({ id: pending._id, bit: 2 })).toBe(true);
      expect(await repo.markPendingReminderBit({ id: pending._id, bit: 1 })).toBe(true);
      expect(await repo.markPendingReminderBit({ id: pending._id, bit: 1 })).toBe(false);
      expect((await repo.findByUserId({ userId: USER_A }))?.notificationStatus).toBe(7);

      expect(await repo.markPendingReminderBit({ id: finalizing._id, bit: 4 })).toBe(false);
      expect(await repo.markPendingReminderBit({ id: 'invalid-id', bit: 4 })).toBe(false);

      await expect(repo.markPendingReminderBit({ id: pending._id, bit: 0 })).rejects.toThrow();
      await expect(repo.markPendingReminderBit({ id: pending._id, bit: -1 })).rejects.toThrow();
    });

    it('separates reminder windows, due pending records and all finalizing records', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const beforeFrom = new Date('2026-03-01T00:00:00.000Z');
      const fromInclusive = new Date('2026-03-02T00:00:00.000Z');
      const inside = new Date('2026-03-02T12:00:00.000Z');
      const toExclusive = new Date('2026-03-03T00:00:00.000Z');

      const pBefore = await repo.create({
        data: { userId: makeHexId('1'), status: 'pending', requestedAt: beforeFrom }
      });
      const pStart = await repo.create({
        data: { userId: makeHexId('2'), status: 'pending', requestedAt: fromInclusive }
      });
      const pInside = await repo.create({
        data: { userId: makeHexId('3'), status: 'pending', requestedAt: inside }
      });
      const pEnd = await repo.create({
        data: { userId: makeHexId('4'), status: 'pending', requestedAt: toExclusive }
      });
      const fRecent = await repo.create({
        data: { userId: makeHexId('5'), status: 'finalizing', requestedAt: toExclusive }
      });
      await repo.create({
        data: { userId: makeHexId('6'), status: 'completed', requestedAt: beforeFrom }
      });

      const windowMatches = await repo.findPendingInRequestedAtWindow({
        fromInclusive,
        toExclusive
      });
      expect(windowMatches.map((d) => d._id).sort()).toEqual([pStart._id, pInside._id].sort());

      await expect(
        repo.findPendingInRequestedAtWindow({
          fromInclusive: new Date('invalid'),
          toExclusive
        })
      ).rejects.toThrow();

      const dueMatches = await collectCandidates(
        repo.iterateFinalizationCandidates({ status: 'pending', requestedBefore: toExclusive })
      );
      expect(dueMatches.map((d) => d._id).sort()).toEqual(
        [pBefore._id, pStart._id, pInside._id].sort()
      );
      expect(dueMatches.some((d) => d._id === pEnd._id)).toBe(false);
      expect(
        await collectCandidates(repo.iterateFinalizationCandidates({ status: 'finalizing' }))
      ).toEqual([fRecent]);

      await expect(
        repo
          .iterateFinalizationCandidates({
            status: 'pending',
            requestedBefore: new Date('invalid')
          })
          .next()
      ).rejects.toThrow();
    });

    it('streams >100 equal-timestamp pending records while claiming in-flight and skips dirty negative notificationStatus', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const requestedAt = new Date('2026-04-01T00:00:00.000Z');
      const dirtyUserId = createEntityId();
      const firstUserId = createEntityId();
      const validUsers = [firstUserId, ...Array.from({ length: 105 }, () => createEntityId())];

      // 注入 1 条损坏负 notificationStatus 的早到记录，验证游标推进与 Warn & Skip
      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: AccountCancellationCollectionName,
              row: {
                _id: new mongoose.Types.ObjectId(),
                userId: new mongoose.Types.ObjectId(dirtyUserId),
                status: 'pending',
                requestedAt: new Date(requestedAt.getTime() - 1),
                notificationStatus: -1
              }
            }
          : {
              table: AccountCancellationTableName,
              row: {
                _id: createEntityId(),
                user_id: dirtyUserId,
                status: 'pending',
                requested_at: new Date(requestedAt.getTime() - 1),
                notification_status: -1
              }
            }
      );

      for (let start = 0; start < validUsers.length; start += 25) {
        await Promise.all(
          validUsers
            .slice(start, start + 25)
            .map((userId) => repo.create({ data: { userId, status: 'pending', requestedAt } }))
        );
      }

      const claimed = new Set<string>();
      for await (const row of repo.iterateFinalizationCandidates({
        status: 'pending',
        requestedBefore: new Date(requestedAt.getTime() + 1)
      })) {
        if (row.userId === firstUserId) {
          continue;
        }
        const claimedRow = await repo.claimPendingToFinalizing({
          id: row._id,
          userId: row.userId
        });
        expect(claimedRow?.status).toBe('finalizing');
        claimed.add(row._id);
      }

      expect(claimed.size).toBe(validUsers.length - 1);
      const finalizingRows = await collectCandidates(
        repo.iterateFinalizationCandidates({ status: 'finalizing' })
      );
      expect(new Set(finalizingRows.map((row) => row._id))).toEqual(claimed);
    }, 60_000);

    it('supports runInTransaction commit/rollback, afterCommit hooks, and rejects foreign dialect/datasource DbSession', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const requestedAt = new Date('2026-04-20T00:00:00.000Z');
      const events: string[] = [];

      const created = await runInTransaction(
        async (tx) => {
          expect(tx.dialect).toBe(ctx.dialect);
          tx.afterCommit(() => {
            events.push('committed');
          });
          return repo.create({
            data: { userId: USER_A, status: 'pending', requestedAt },
            tx
          });
        },
        { repos: [AccountCancellationRepoToken] }
      );
      expect(events).toEqual(['committed']);
      expect(await repo.findByUserId({ userId: USER_A })).toEqual(created);

      await expect(
        runInTransaction(
          async (tx) => {
            await repo.create({
              data: { userId: USER_B, status: 'pending', requestedAt },
              tx
            });
            tx.afterCommit(() => {
              events.push('should-not-run');
            });
            throw new Error('rollback cancellation tx');
          },
          { repos: [AccountCancellationRepoToken] }
        )
      ).rejects.toThrow('rollback cancellation tx');
      expect(events).toEqual(['committed']);
      expect(await repo.findByUserId({ userId: USER_B })).toBeNull();

      const foreignDialect = createManagedDbSession({
        dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      const wrongDatasource = createManagedDbSession({
        dialect: ctx.dialect,
        datasource: 'log',
        nativeTx: {}
      });
      try {
        for (const invalidTx of [foreignDialect.session, wrongDatasource.session]) {
          await expect(repo.findByUserId({ userId: 'invalid', tx: invalidTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(repo.findActiveByUserIds({ userIds: [], tx: invalidTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.deletePendingByIdAndUser({ id: 'invalid', userId: 'invalid', tx: invalidTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.claimPendingToFinalizing({ id: 'invalid', userId: 'invalid', tx: invalidTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.updateStatusIfMatches({
              id: 'invalid',
              fromStatus: 'pending',
              toStatus: 'finalizing',
              tx: invalidTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.markPendingReminderBit({ id: 'invalid', bit: 1, tx: invalidTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.iterateFinalizationCandidates({ status: 'finalizing', tx: invalidTx }).next()
          ).rejects.toThrow(DbConfigurationError);
        }
      } finally {
        foreignDialect.dispose('aborted');
        wrongDatasource.dispose('aborted');
      }
    });

    it('matches status byte-exact (rejecting trailing-space "pending ") and keeps SeekDB composite index plan', async () => {
      const repo = injectRepo(AccountCancellationRepoToken);
      const rawId = createEntityId();
      const rawUserId = createEntityId();
      const requestedAt = new Date('2026-03-02T12:00:00.000Z');
      const fromInclusive = new Date('2026-03-02T00:00:00.000Z');
      const toExclusive = new Date('2026-03-03T00:00:00.000Z');

      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: AccountCancellationCollectionName,
              row: {
                _id: new mongoose.Types.ObjectId(rawId),
                userId: new mongoose.Types.ObjectId(rawUserId),
                status: 'pending ',
                requestedAt,
                notificationStatus: 0
              }
            }
          : {
              table: AccountCancellationTableName,
              row: {
                _id: rawId,
                user_id: rawUserId,
                status: 'pending ',
                requested_at: requestedAt,
                notification_status: 0
              }
            }
      );

      const readRawRow = async (): Promise<{
        status: string;
        notificationStatus: number;
      } | null> => {
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<
            AccountCancellationMongoDoc,
            mongoose.Model<AccountCancellationMongoDoc>
          >(accountCancellationMongoCollection);
          const doc = await model.collection.findOne<{
            status: string;
            notificationStatus: number;
          }>({ _id: new mongoose.Types.ObjectId(rawId) });
          return doc ? { status: doc.status, notificationStatus: doc.notificationStatus } : null;
        }
        const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
          datasource: 'main'
        }) as Kysely<AccountCancellationDatabase>;
        const row = await obDb
          .selectFrom(AccountCancellationTableName)
          .select(['status', 'notification_status'])
          .where('_id', '=', rawId)
          .executeTakeFirst();
        return row ? { status: row.status, notificationStatus: row.notification_status } : null;
      };

      expect(await repo.findActiveByUserId({ userId: rawUserId })).toBeNull();
      expect(await repo.findActiveByUserIds({ userIds: [rawUserId] })).toEqual([]);
      expect(await repo.findPendingInRequestedAtWindow({ fromInclusive, toExclusive })).toEqual([]);
      expect(
        await collectCandidates(
          repo.iterateFinalizationCandidates({ status: 'pending', requestedBefore: toExclusive })
        )
      ).toEqual([]);

      expect(await repo.claimPendingToFinalizing({ id: rawId, userId: rawUserId })).toBeNull();
      expect(await readRawRow()).toEqual({ status: 'pending ', notificationStatus: 0 });

      expect(await repo.deletePendingByIdAndUser({ id: rawId, userId: rawUserId })).toBe(false);
      expect(await readRawRow()).toEqual({ status: 'pending ', notificationStatus: 0 });

      expect(
        await repo.updateStatusIfMatches({
          id: rawId,
          userId: rawUserId,
          fromStatus: 'pending',
          toStatus: 'finalizing'
        })
      ).toBe(false);
      expect(await readRawRow()).toEqual({ status: 'pending ', notificationStatus: 0 });

      expect(await repo.markPendingReminderBit({ id: rawId, bit: 1 })).toBe(false);
      expect(await readRawRow()).toEqual({ status: 'pending ', notificationStatus: 0 });

      if (ctx.dialect === 'oceanbase') {
        const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
          datasource: 'main'
        }) as Kysely<AccountCancellationDatabase>;
        const noiseRows = Array.from({ length: 500 }, (_, idx) => ({
          _id: createEntityId(),
          user_id: createEntityId(),
          status: (idx % 2 === 0 ? 'completed' : 'finalizing') as 'completed' | 'finalizing',
          requested_at: new Date(fromInclusive.getTime() + idx * 1000),
          notification_status: 0
        }));
        const finalizingUserId = noiseRows.find((row) => row.status === 'finalizing')!.user_id;
        await obDb.insertInto(AccountCancellationTableName).values(noiseRows).execute();
        await sql.raw(`ANALYZE TABLE \`${AccountCancellationTableName}\``).execute(obDb);

        const { captureNonTx, explainQueries } =
          createOceanBaseExplainCapture<AccountCancellationDatabase>({
            executor: obDb,
            repoToken: AccountCancellationRepoToken
          });

        const windowCaptured = await captureNonTx(() =>
          repo.findPendingInRequestedAtWindow({ fromInclusive, toExclusive })
        );
        expect(windowCaptured).toHaveLength(1);
        const [windowPlan] = await explainQueries(windowCaptured);
        expect(windowPlan?.plan, windowPlan?.sql).toContain(
          'account_cancellation(fg_ac_status_req)'
        );
        expect(windowPlan?.plan, windowPlan?.sql).not.toContain('TABLE FULL SCAN');

        // FINALIZATION_SCAN_BATCH_SIZE = 100，250 条 'finalizing' 行会真实触发 3 页查询并覆盖第 2 页游标 OR 分支。
        let scannedCount = 0;
        const scanCaptured = await captureNonTx(async () => {
          const rows = await collectCandidates(
            repo.iterateFinalizationCandidates({ status: 'finalizing' })
          );
          scannedCount = rows.length;
        });
        expect(scannedCount).toBe(250);
        expect(scanCaptured.length).toBeGreaterThanOrEqual(2);
        expect(scanCaptured.some((query) => /\bor\b/i.test(query.sql))).toBe(true);
        const scanPlans = await explainQueries(scanCaptured);
        expect(scanPlans).toHaveLength(scanCaptured.length);
        for (const entry of scanPlans) {
          expect(entry.plan, entry.sql).toContain('account_cancellation(fg_ac_status_req)');
          expect(entry.plan, entry.sql).not.toContain('TABLE FULL SCAN');
        }

        const userIndexCases: Array<{ name: string; run: () => Promise<unknown> }> = [
          {
            name: 'findByUserId',
            run: () => repo.findByUserId({ userId: finalizingUserId })
          },
          {
            name: 'findActiveByUserId',
            run: () => repo.findActiveByUserId({ userId: finalizingUserId })
          },
          {
            name: 'findActiveByUserIds',
            run: () => repo.findActiveByUserIds({ userIds: [rawUserId, finalizingUserId] })
          }
        ];
        for (const target of userIndexCases) {
          const captured = await captureNonTx(target.run);
          expect(captured, target.name).toHaveLength(1);
          const [explain] = await explainQueries(captured);
          expect(explain?.plan, `${target.name}: ${explain?.sql}`).toContain(
            'account_cancellation(fg_ac_user_id)'
          );
          expect(explain?.plan, `${target.name}: ${explain?.sql}`).not.toContain('TABLE FULL SCAN');
        }
      }
    });
  });
});

describe('AccountCancellationRepository Mongo index explain & transaction boundaries', () => {
  let harness: MongoTestHarness;

  beforeAll(async () => {
    harness = await createMongoTestHarness({
      collections: [accountCancellationMongoCollection]
    });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.clearAll();
  });

  it('uses declared Mongo indexes without COLLSCAN or blocking in-memory SORT', async () => {
    const repo = injectRepo(AccountCancellationRepoToken);
    const t0 = new Date('2026-04-01T00:00:00.000Z');
    const t1 = new Date('2026-04-02T00:00:00.000Z');
    const t2 = new Date('2026-04-03T00:00:00.000Z');

    await repo.create({ data: { userId: USER_A, status: 'pending', requestedAt: t0 } });
    await repo.create({ data: { userId: USER_B, status: 'finalizing', requestedAt: t1 } });
    await repo.create({ data: { userId: USER_C, status: 'completed', requestedAt: t2 } });

    const model = harness.getModel(accountCancellationMongoCollection);

    const byUserCapture = await captureAndExplainMongoQuery({
      model,
      method: 'findOne',
      run: () => repo.findByUserId({ userId: USER_A })
    });
    expect(byUserCapture.explain.hasCollscan).toBe(false);
    expect(byUserCapture.explain.hasSort).toBe(false);
    expect(byUserCapture.explain.usesIndex('userId_1')).toBe(true);

    const activeByUserCapture = await captureAndExplainMongoQuery({
      model,
      method: 'findOne',
      run: () => repo.findActiveByUserId({ userId: USER_B })
    });
    expect(activeByUserCapture.explain.hasCollscan).toBe(false);
    expect(activeByUserCapture.explain.hasSort).toBe(false);
    expect(activeByUserCapture.explain.usesIndex('userId_1')).toBe(true);

    const windowCapture = await captureAndExplainMongoQuery({
      model,
      method: 'find',
      run: () =>
        repo.findPendingInRequestedAtWindow({
          fromInclusive: t0,
          toExclusive: t2
        })
    });
    expect(windowCapture.explain.hasCollscan).toBe(false);
    expect(windowCapture.explain.hasSort).toBe(false);
    expect(windowCapture.explain.usesIndex('status_1_requestedAt_1')).toBe(true);

    for (const filter of [
      { status: 'pending', requestedBefore: t1 },
      { status: 'finalizing' }
    ] as const) {
      const { explain } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => collectCandidates(repo.iterateFinalizationCandidates(filter))
      });
      expect(explain.hasCollscan).toBe(false);
      expect(explain.hasSort).toBe(false);
      expect(explain.usesIndex('status_1_requestedAt_1')).toBe(true);
    }
  });

  it('preserves the original query error when cursor initialization fails', async () => {
    const repo = injectRepo(AccountCancellationRepoToken);
    const model = harness.getModel(accountCancellationMongoCollection);
    const error = new Error('cursor initialization failed');
    const find = vi.spyOn(model.collection, 'find').mockImplementationOnce(() => {
      throw error;
    });
    onTestFinished(() => {
      find.mockRestore();
    });

    await expect(repo.iterateFinalizationCandidates({ status: 'finalizing' }).next()).rejects.toBe(
      error
    );
  });

  it('streams equal timestamps across batches while claims move records out of pending', async () => {
    const repo = injectRepo(AccountCancellationRepoToken);
    const model = harness.getModel(accountCancellationMongoCollection);
    const requestedAt = new Date('2026-04-01T00:00:00Z');
    const docs = Array.from({ length: 205 }, () => ({
      userId: new mongoose.Types.ObjectId(),
      status: 'pending',
      requestedAt
    }));
    await model.collection.insertOne({
      userId: new mongoose.Types.ObjectId(),
      status: 'pending',
      requestedAt: new Date(requestedAt.getTime() - 1),
      notificationStatus: -1
    });
    await model.insertMany(docs);
    const find = vi.spyOn(model.collection, 'find');
    onTestFinished(() => {
      find.mockRestore();
    });
    const claimed = new Set<string>();
    for await (const row of repo.iterateFinalizationCandidates({
      status: 'pending',
      requestedBefore: new Date(requestedAt.getTime() + 1)
    })) {
      // 留下第一条未认领的记录，后面的记录仍应全部可达。
      if (row.userId === String(docs[0].userId)) continue;
      expect(
        await repo.claimPendingToFinalizing({ id: row._id, userId: row.userId })
      ).not.toBeNull();
      claimed.add(row._id);
    }
    expect(claimed.size).toBe(docs.length - 1);
    const records = await collectCandidates(
      repo.iterateFinalizationCandidates({ status: 'finalizing' })
    );
    expect(find.mock.calls.map(([, options]) => options?.batchSize)).toEqual([100, 100]);
    expect(records).toHaveLength(claimed.size);
    expect(new Set(records.map((row) => row._id))).toEqual(claimed);
  });

  it('splits findActiveByUserIds Mongo queries at DEFAULT_MONGO_INSERT_CHUNK_SIZE boundary', async () => {
    const repo = injectRepo(AccountCancellationRepoToken);
    const model = harness.getModel(accountCancellationMongoCollection);
    const requestedAt = new Date('2026-04-04T00:00:00.000Z');
    const userIds = Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1 }, () =>
      createEntityId()
    );
    const firstId = userIds[0];
    const lastId = userIds[userIds.length - 1];

    await repo.create({ data: { userId: firstId, status: 'pending', requestedAt } });
    await repo.create({ data: { userId: lastId, status: 'finalizing', requestedAt } });

    const batchSizes: number[] = [];
    const findSpy = vi.spyOn(model, 'find');
    let active: AccountCancellationDTO[];
    try {
      active = await repo.findActiveByUserIds({ userIds });
      const calls: unknown[][] = findSpy.mock.calls;
      for (const [filter] of calls) {
        if (typeof filter !== 'object' || filter === null || !('userId' in filter)) {
          batchSizes.push(0);
          continue;
        }
        const userIdFilter: unknown = filter.userId;
        if (
          typeof userIdFilter === 'object' &&
          userIdFilter !== null &&
          '$in' in userIdFilter &&
          Array.isArray(userIdFilter.$in)
        ) {
          batchSizes.push(userIdFilter.$in.length);
        } else {
          batchSizes.push(1);
        }
      }
    } finally {
      findSpy.mockRestore();
    }

    expect(active.map((doc) => doc.userId).sort()).toEqual([firstId, lastId].sort());
    expect(batchSizes).toEqual([DEFAULT_MONGO_INSERT_CHUNK_SIZE, 1]);
  });

  it('commits and rolls back runInTransaction and fires afterCommit only on commit', async () => {
    const repo = injectRepo(AccountCancellationRepoToken);
    const requestedAt = new Date('2026-04-10T00:00:00.000Z');
    let committedHookCount = 0;

    const committed = await runInTransaction(
      async (tx) => {
        const created = await repo.create({
          data: { userId: USER_A, status: 'pending', requestedAt },
          tx
        });
        await repo.markPendingReminderBit({ id: created._id, bit: 4, tx });
        tx.afterCommit(async () => {
          committedHookCount += 1;
        });
        return created;
      },
      { dialect: 'mongo' }
    );

    expect(committedHookCount).toBe(1);
    const persisted = await repo.findByUserId({ userId: USER_A });
    expect(persisted).toEqual({
      ...committed,
      notificationStatus: 4
    });

    let rolledBackHookCount = 0;
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.create({
            data: { userId: USER_B, status: 'pending', requestedAt },
            tx
          });
          tx.afterCommit(async () => {
            rolledBackHookCount += 1;
          });
          throw new Error('force rollback');
        },
        { dialect: 'mongo' }
      )
    ).rejects.toThrow('force rollback');

    expect(rolledBackHookCount).toBe(0);
    expect(await repo.findByUserId({ userId: USER_B })).toBeNull();
  });

  it('rejects foreign oceanbase/log/disposed/wrapper DbSessions before any early return and supports bridged native ClientSession', async () => {
    const repo = injectRepo(AccountCancellationRepoToken);
    const model = harness.getModel(accountCancellationMongoCollection);
    const rawSession = await model.db.startSession();
    const requestedAt = new Date('2026-04-15T00:00:00.000Z');

    try {
      const { oceanbase, logMongo } = makeInvalidDbSessions(rawSession);

      // Even with invalid IDs or empty arrays (potential early-return paths), foreign tx must fail closed first.
      await expect(repo.findByUserId({ userId: 'invalid', tx: oceanbase })).rejects.toThrow();
      await expect(repo.findActiveByUserId({ userId: 'invalid', tx: logMongo })).rejects.toThrow();
      await expect(repo.findActiveByUserIds({ userIds: [], tx: oceanbase })).rejects.toThrow();
      await expect(
        repo.deletePendingByIdAndUser({ id: 'invalid', userId: 'invalid', tx: oceanbase })
      ).rejects.toThrow();
      await expect(
        repo.claimPendingToFinalizing({ id: 'invalid', userId: 'invalid', tx: logMongo })
      ).rejects.toThrow();
      await expect(
        repo.updateStatusIfMatches({
          id: 'invalid',
          fromStatus: 'pending',
          toStatus: 'finalizing',
          tx: oceanbase
        })
      ).rejects.toThrow();
      await expect(
        repo.markPendingReminderBit({ id: 'invalid', bit: 4, tx: logMongo })
      ).rejects.toThrow();

      // Disposed DbSession must also reject
      let settledTx: Parameters<Parameters<typeof runInTransaction>[0]>[0] | undefined;
      await runInTransaction(
        async (tx) => {
          settledTx = tx;
        },
        { dialect: 'mongo' }
      );
      await expect(repo.findByUserId({ userId: 'invalid', tx: settledTx })).rejects.toThrow();

      // Invalid wrapper object passed as nativeTx must not silently succeed or bypass driver checks
      const badWrapperSession = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: { session: rawSession }
      }).session;
      await expect(
        repo.create({
          data: { userId: USER_D, status: 'pending', requestedAt },
          tx: badWrapperSession
        })
      ).rejects.toThrow();

      // Valid bridged ClientSession commit & rollback
      await rawSession.withTransaction(async () => {
        const bridged = createManagedDbSession({
          dialect: 'mongo',
          datasource: 'main',
          nativeTx: rawSession
        });
        await repo.create({
          data: { userId: USER_A, status: 'pending', requestedAt },
          tx: bridged.session
        });
        bridged.dispose('committed');
      });
      expect((await repo.findByUserId({ userId: USER_A }))?.status).toBe('pending');

      await expect(
        rawSession.withTransaction(async () => {
          const bridged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
          });
          try {
            await repo.create({
              data: { userId: USER_C, status: 'pending', requestedAt },
              tx: bridged.session
            });
            throw new Error('abort bridged transaction');
          } finally {
            bridged.dispose('aborted');
          }
        })
      ).rejects.toThrow('abort bridged transaction');
      expect(await repo.findByUserId({ userId: USER_C })).toBeNull();
    } finally {
      await rawSession.endSession();
    }
  });
});
