import fs from 'node:fs';
import path from 'node:path';
import type { Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import {
  USER_ACCOUNT_IDENTITY_INDEX_NAME,
  USER_ACCOUNT_TYPE_USER_INDEX_NAME,
  USER_ACCOUNT_USER_TYPE_INDEX_NAME,
  UserAccountCollectionName,
  userAccountMongoCollection,
  type UserAccountMongoDoc
} from '../../../../db/repos/userAccount/mongo/schema';

describe('UserAccountRepository Phase 1A dialect, schema purity & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/userAccount/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
    expect(source).not.toMatch(/\$set|\$pull|\$in|\$regex/);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(UserAccountRepoToken);
    const userId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByIdentity({ type: 'sso', externalId: 'acme-alice' }),
        () => repo.findByIdentities({ type: 'sso', externalIds: ['acme-alice'] }),
        () => repo.listByUserId({ userId }),
        () => repo.listByUserIds({ userIds: [userId] }),
        () => repo.bind({ data: { userId, type: 'sso', externalId: 'acme-alice' } }),
        () => repo.bulkBind({ items: [{ userId, type: 'sso', externalId: 'acme-alice' }] }),
        () => repo.touchLastLogin({ type: 'sso', externalId: 'acme-alice', userId }),
        () => repo.deleteByUserId({ userId })
      ],
      expectedMessagePattern: /UserAccountRepository/
    });
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos, and rejects foreign DbSessions even on early-return inputs', async () => {
    const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase-mock' }));
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [userAccountMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    const model = getDbRuntime('mongo').bindMongoModel<
      UserAccountMongoDoc,
      Model<UserAccountMongoDoc>
    >(userAccountMongoCollection);
    const rawSession = await model.db.startSession();

    try {
      const repo = injectRepo(UserAccountRepoToken);
      const userId = createEntityId();

      await runInTransaction(
        async (tx) => {
          expect(tx.dialect).toBe('mongo');
          const created = await repo.bind({
            data: { userId, type: 'sso', externalId: 'hybrid-user-1' },
            tx
          });
          expect(created.userId).toBe(userId);
        },
        {
          repos: [UserAccountRepoToken]
        }
      );

      expect(obTxRunner).not.toHaveBeenCalled();
      const loaded = await repo.findByIdentity({ type: 'sso', externalId: 'hybrid-user-1' });
      expect(loaded?.userId).toBe(userId);

      const foreignObTx = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: { engine: 'oceanbase-mock' }
      }).session;
      await expect(
        repo.findByIdentity({ type: '', externalId: '', tx: foreignObTx })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        repo.findByIdentities({ type: 'sso', externalIds: [], tx: foreignObTx })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(repo.listByUserId({ userId: 'not-an-oid', tx: foreignObTx })).rejects.toThrow(
        /dialect mismatch/i
      );
      await expect(repo.listByUserIds({ userIds: [], tx: foreignObTx })).rejects.toThrow(
        /dialect mismatch/i
      );
      await expect(repo.bulkBind({ items: [], tx: foreignObTx })).rejects.toThrow(
        /dialect mismatch/i
      );
      await expect(
        repo.touchLastLogin({ type: '', externalId: '', userId: 'not-an-oid', tx: foreignObTx })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(repo.deleteByUserId({ userId: 'not-an-oid', tx: foreignObTx })).rejects.toThrow(
        /dialect mismatch/i
      );

      const foreignLogTx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: rawSession
      }).session;
      await expect(
        repo.findByIdentities({ type: 'sso', externalIds: [], tx: foreignLogTx })
      ).rejects.toThrow(/datasource mismatch/i);
      await expect(repo.deleteByUserId({ userId: 'not-an-oid', tx: foreignLogTx })).rejects.toThrow(
        /datasource mismatch/i
      );

      const disposedManaged = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: rawSession
      });
      disposedManaged.dispose('aborted');
      await expect(
        repo.findByIdentity({ type: '', externalId: '', tx: disposedManaged.session })
      ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
      await expect(
        repo.listByUserIds({ userIds: [], tx: disposedManaged.session })
      ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
      await expect(
        repo.deleteByUserId({ userId: 'not-an-oid', tx: disposedManaged.session })
      ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
    } finally {
      await rawSession.endSession();
      await harness.close();
    }
  });
});

describe('UserAccountRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [userAccountMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(UserAccountRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('creates all fg_-prefixed indexes on user_external_accounts', async () => {
        const model = getDbRuntime().bindMongoModel(userAccountMongoCollection);
        const report = await inspectMongoIndexes({
          client: model.base,
          collections: [userAccountMongoCollection]
        });

        expect(report.missingIndexes).toEqual([]);
        expect(report.optionMismatches).toEqual([]);
        expect(report.extraManagedIndexes).toEqual([]);

        const rawIndexes = await model.db.db?.collection(UserAccountCollectionName).indexes();
        const indexNames = new Set((rawIndexes ?? []).map((idx) => idx.name));
        expect(indexNames.has(USER_ACCOUNT_IDENTITY_INDEX_NAME)).toBe(true);
        expect(indexNames.has(USER_ACCOUNT_USER_TYPE_INDEX_NAME)).toBe(true);
        expect(indexNames.has(USER_ACCOUNT_TYPE_USER_INDEX_NAME)).toBe(true);
      });

      it('supports bind, idempotent re-bind, lookup, touchLastLogin, batch queries, and deleteByUserId', async () => {
        const userId1 = createEntityId();
        const userId2 = createEntityId();

        // Invalid / empty input guards
        expect(await repo.findByIdentity({ type: '', externalId: 'abc' })).toBeNull();
        expect(await repo.findByIdentity({ type: 'sso', externalId: '   ' })).toBeNull();
        expect(await repo.findByIdentities({ type: 'sso', externalIds: [] })).toEqual([]);
        expect(await repo.listByUserId({ userId: 'not-an-oid' })).toEqual([]);
        expect(await repo.listByUserIds({ userIds: ['not-an-oid'] })).toEqual([]);
        expect(await repo.deleteByUserId({ userId: 'not-an-oid' })).toBe(0);

        // Bind first identity
        const boundAt = new Date('2026-01-01T00:00:00.000Z');
        const created = await repo.bind({
          data: {
            userId: userId1,
            type: 'github',
            externalId: 'octocat',
            rawUsername: 'git-octocat',
            boundAt
          }
        });
        expect(created.userId).toBe(userId1);
        expect(created.type).toBe('github');
        expect(created.externalId).toBe('octocat');
        expect(created.rawUsername).toBe('git-octocat');
        expect(created.boundAt.getTime()).toBe(boundAt.getTime());
        expect(created.lastLoginAt).toBeUndefined();

        // Idempotent re-bind for same user refreshes metadata without replacing _id or boundAt
        const loginTime = new Date('2026-06-01T12:00:00.000Z');
        const rebound = await repo.bind({
          data: {
            userId: userId1,
            type: 'github',
            externalId: 'octocat',
            lastLoginAt: loginTime
          }
        });
        expect(rebound._id).toBe(created._id);
        expect(rebound.boundAt.getTime()).toBe(boundAt.getTime());
        expect(rebound.lastLoginAt?.getTime()).toBe(loginTime.getTime());

        // Bind a second type (1:N support) + custom extensible type on userId1, and sso on userId2
        await repo.bind({
          data: {
            userId: userId1,
            type: 'sso:corp-a',
            externalId: 'emp-001',
            rawUsername: 'corpa-emp-001'
          }
        });
        await repo.bind({
          data: {
            userId: userId2,
            type: 'sso',
            externalId: 'wecom-u2',
            rawUsername: 'wecom-u2'
          }
        });

        // Case-sensitive exact lookup
        expect(await repo.findByIdentity({ type: 'github', externalId: 'octocat' })).toMatchObject({
          userId: userId1
        });
        expect(await repo.findByIdentity({ type: 'github', externalId: 'Octocat' })).toBeNull();

        // Batch lookups
        const byIdentities = await repo.findByIdentities({
          type: 'sso',
          externalIds: ['wecom-u2', 'missing', 'wecom-u2']
        });
        expect(byIdentities).toHaveLength(1);
        expect(byIdentities[0].userId).toBe(userId2);

        const user1Bindings = await repo.listByUserId({ userId: userId1 });
        expect(user1Bindings).toHaveLength(2);
        const user1GithubOnly = await repo.listByUserId({ userId: userId1, type: 'github' });
        expect(user1GithubOnly).toHaveLength(1);

        const batchByUsers = await repo.listByUserIds({
          userIds: [userId1, userId2],
          type: 'sso'
        });
        expect(batchByUsers).toHaveLength(1);
        expect(batchByUsers[0].userId).toBe(userId2);

        // touchLastLogin verifies ownership
        const touchedAt = new Date('2026-07-01T00:00:00.000Z');
        expect(
          await repo.touchLastLogin({
            type: 'github',
            externalId: 'octocat',
            userId: userId2,
            lastLoginAt: touchedAt
          })
        ).toBe(false);
        expect(
          await repo.touchLastLogin({
            type: 'github',
            externalId: 'octocat',
            userId: userId1,
            lastLoginAt: touchedAt
          })
        ).toBe(true);
        const afterTouch = await repo.findByIdentity({ type: 'github', externalId: 'octocat' });
        expect(afterTouch?.lastLoginAt?.getTime()).toBe(touchedAt.getTime());

        // deleteByUserId clears all bindings for userId1 without touching userId2
        expect(await repo.deleteByUserId({ userId: userId1 })).toBe(2);
        expect(await repo.listByUserId({ userId: userId1 })).toEqual([]);
        expect(await repo.listByUserId({ userId: userId2 })).toHaveLength(1);
      });

      it('rejects cross-user hijack with DbUniqueConflictError while allowing concurrent same-user binds', async () => {
        const userId1 = createEntityId();
        const userId2 = createEntityId();

        // Concurrent same-user binds converge without error
        const results = await Promise.all(
          Array.from({ length: 5 }, () =>
            repo.bind({
              data: {
                userId: userId1,
                type: 'wechat',
                externalId: 'openid-concurrent',
                rawUsername: 'wechat-openid-concurrent'
              }
            })
          )
        );
        expect(new Set(results.map((r) => r._id)).size).toBe(1);

        // Cross-user bind MUST throw DbUniqueConflictError and preserve original owner
        await expect(
          repo.bind({
            data: {
              userId: userId2,
              type: 'wechat',
              externalId: 'openid-concurrent'
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const current = await repo.findByIdentity({
          type: 'wechat',
          externalId: 'openid-concurrent'
        });
        expect(current?.userId).toBe(userId1);
      });

      it('supports bulkBind idempotency and rejects cross-user conflicts', async () => {
        const userId1 = createEntityId();
        const userId2 = createEntityId();
        const userId3 = createEntityId();

        const first = await repo.bulkBind({
          items: [
            { userId: userId1, type: 'sso', externalId: 'corp-1', rawUsername: 'corp-1' },
            { userId: userId2, type: 'sso', externalId: 'corp-2', rawUsername: 'corp-2' }
          ]
        });
        expect(first).toEqual({ boundCount: 2, existingCount: 0 });

        // Re-running same items plus a new one is idempotent
        const second = await repo.bulkBind({
          items: [
            { userId: userId1, type: 'sso', externalId: 'corp-1', rawUsername: 'corp-1' },
            { userId: userId3, type: 'sso', externalId: 'corp-3', rawUsername: 'corp-3' }
          ]
        });
        expect(second).toEqual({ boundCount: 1, existingCount: 1 });

        // Cross-user conflict in bulkBind throws DbUniqueConflictError
        await expect(
          repo.bulkBind({
            items: [{ userId: userId3, type: 'sso', externalId: 'corp-1' }]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
      });

      it('participates in Mongo transactions (commit, rollback, and in-tx conflict detection)', async () => {
        const userId1 = createEntityId();
        const userId2 = createEntityId();

        // Rollback discards uncommitted bind
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.bind({
                data: { userId: userId1, type: 'wecom', externalId: 'wc-rollback' },
                tx
              });
              throw new Error('force-rollback');
            },
            { dialect: 'mongo' }
          )
        ).rejects.toThrow('force-rollback');
        expect(await repo.findByIdentity({ type: 'wecom', externalId: 'wc-rollback' })).toBeNull();

        // Commit persists bind and rejects cross-user bind inside transaction without corrupting owner
        await runInTransaction(
          async (tx) => {
            await repo.bind({
              data: { userId: userId1, type: 'wecom', externalId: 'wc-commit' },
              tx
            });
            // Same-user re-bind inside same tx succeeds
            await repo.bind({
              data: {
                userId: userId1,
                type: 'wecom',
                externalId: 'wc-commit',
                rawUsername: 'wecom-wc-commit'
              },
              tx
            });
          },
          { dialect: 'mongo' }
        );

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.bind({
                data: { userId: userId2, type: 'wecom', externalId: 'wc-commit' },
                tx
              });
            },
            { dialect: 'mongo' }
          )
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const committed = await repo.findByIdentity({ type: 'wecom', externalId: 'wc-commit' });
        expect(committed?.userId).toBe(userId1);
        expect(committed?.rawUsername).toBe('wecom-wc-commit');
      });

      it('uses fg_ indexes with zero COLLSCAN and zero blocking SORT across all read paths', async () => {
        const userId1 = createEntityId();
        const userId2 = createEntityId();
        await repo.bulkBind({
          items: [
            {
              userId: userId1,
              type: 'sso',
              externalId: 'plan-u1',
              boundAt: new Date('2026-01-02T00:00:00.000Z')
            },
            {
              userId: userId1,
              type: 'github',
              externalId: 'plan-gh1',
              boundAt: new Date('2026-01-01T00:00:00.000Z')
            },
            {
              userId: userId2,
              type: 'sso',
              externalId: 'plan-u2',
              boundAt: new Date('2026-01-03T00:00:00.000Z')
            }
          ]
        });

        const model = getDbRuntime().bindMongoModel<
          UserAccountMongoDoc,
          Model<UserAccountMongoDoc>
        >(userAccountMongoCollection);

        const { explain: findByIdentityPlan } = await captureAndExplainMongoQuery({
          model,
          method: 'findOne',
          run: async () => {
            expect(
              (await repo.findByIdentity({ type: 'sso', externalId: 'plan-u1' }))?.userId
            ).toBe(userId1);
          }
        });
        expect(findByIdentityPlan.hasCollscan).toBe(false);
        expect(findByIdentityPlan.hasSort).toBe(false);
        expect(findByIdentityPlan.usesIndex(USER_ACCOUNT_IDENTITY_INDEX_NAME)).toBe(true);

        const { explain: findByIdentitiesPlan } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: async () => {
            expect(
              await repo.findByIdentities({ type: 'sso', externalIds: ['plan-u1', 'plan-u2'] })
            ).toHaveLength(2);
          }
        });
        expect(findByIdentitiesPlan.hasCollscan).toBe(false);
        expect(findByIdentitiesPlan.hasSort).toBe(false);
        expect(findByIdentitiesPlan.usesIndex(USER_ACCOUNT_IDENTITY_INDEX_NAME)).toBe(true);

        const { explain: listByUserIdPlan } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: async () => {
            const list = await repo.listByUserId({ userId: userId1 });
            // In-memory deterministic ordering by boundAt asc
            expect(list.map((item) => item.type)).toEqual(['github', 'sso']);
          }
        });
        expect(listByUserIdPlan.hasCollscan).toBe(false);
        expect(listByUserIdPlan.hasSort).toBe(false);
        expect(listByUserIdPlan.usesIndex(USER_ACCOUNT_USER_TYPE_INDEX_NAME)).toBe(true);

        const { explain: listByUserIdsPlan } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: async () => {
            const list = await repo.listByUserIds({ userIds: [userId1, userId2] });
            expect(list.map((item) => item.externalId)).toEqual(['plan-gh1', 'plan-u1', 'plan-u2']);
          }
        });
        expect(listByUserIdsPlan.hasCollscan).toBe(false);
        expect(listByUserIdsPlan.hasSort).toBe(false);
        expect(listByUserIdsPlan.usesIndex(USER_ACCOUNT_USER_TYPE_INDEX_NAME)).toBe(true);

        const { explain: listByUserIdsTypedPlan } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: async () => {
            const list = await repo.listByUserIds({ userIds: [userId1, userId2], type: 'sso' });
            expect(list.map((item) => item.externalId)).toEqual(['plan-u1', 'plan-u2']);
          }
        });
        expect(listByUserIdsTypedPlan.hasCollscan).toBe(false);
        expect(listByUserIdsTypedPlan.hasSort).toBe(false);
        expect(listByUserIdsTypedPlan.usesIndex(USER_ACCOUNT_TYPE_USER_INDEX_NAME)).toBe(true);
      });

      it('reconciles partial concurrent same-user E11000 in bulkBind with exact counts and maps bind retry exhaustion to DbTransactionConflictError', async () => {
        const userId1 = createEntityId();
        const userId2 = createEntityId();
        const userId3 = createEntityId();

        const model = getDbRuntime().bindMongoModel<
          UserAccountMongoDoc,
          Model<UserAccountMongoDoc>
        >(userAccountMongoCollection);

        // Simulate a concurrent login binding (sso, race-2) to userId2 right after bulkBind's pre-check.
        const originalInsertMany = model.collection.insertMany.bind(model.collection);
        let injectedRace = false;
        const insertSpy = vi
          .spyOn(model.collection, 'insertMany')
          .mockImplementation(async (docs, options) => {
            if (!injectedRace) {
              injectedRace = true;
              await repo.bind({
                data: { userId: userId2, type: 'sso', externalId: 'race-2' }
              });
            }
            return originalInsertMany(docs, options);
          });

        try {
          const result = await repo.bulkBind({
            items: [
              { userId: userId1, type: 'sso', externalId: 'race-1' },
              { userId: userId2, type: 'sso', externalId: 'race-2' },
              { userId: userId3, type: 'sso', externalId: 'race-3' }
            ]
          });
          expect(result).toEqual({ boundCount: 2, existingCount: 1 });
        } finally {
          insertSpy.mockRestore();
        }

        // Simulate persistent same-user E11000 exceeding retries -> DbTransactionConflictError (not DbUniqueConflictError)
        const fakeSameUserDupError = Object.assign(new Error('E11000 duplicate key error'), {
          code: 11000
        });
        const findOneAndUpdateSpy = vi
          .spyOn(model.collection, 'findOneAndUpdate')
          .mockRejectedValue(fakeSameUserDupError);

        try {
          await expect(
            repo.bind({
              data: { userId: userId2, type: 'sso', externalId: 'race-2' }
            })
          ).rejects.toBeInstanceOf(DbTransactionConflictError);
        } finally {
          findOneAndUpdateSpy.mockRestore();
        }
      });

      it('maps concurrent target-index E11000 inside active transactions to retryable DbTransactionConflictError', async () => {
        const userId1 = createEntityId();
        const userId2 = createEntityId();
        const model = getDbRuntime().bindMongoModel<
          UserAccountMongoDoc,
          Model<UserAccountMongoDoc>
        >(userAccountMongoCollection);

        const targetDupErr = Object.assign(
          new Error(
            `E11000 duplicate key error collection: test.user_external_accounts index: ${USER_ACCOUNT_IDENTITY_INDEX_NAME} dup key: { type: "sso", externalId: "tx-race" }`
          ),
          {
            code: 11000,
            keyPattern: { type: 1, externalId: 1 }
          }
        );

        // 1. bind active-tx concurrent E11000 -> DbTransactionConflictError (and outer runInTransaction retries & converges)
        let bindFailedOnce = false;
        const createSpy = vi.spyOn(model, 'create').mockImplementationOnce(async () => {
          bindFailedOnce = true;
          await repo.bind({
            data: { userId: userId1, type: 'sso', externalId: 'tx-race-bind' }
          });
          throw targetDupErr;
        });
        try {
          const bound = await runInTransaction(
            async (tx) =>
              repo.bind({
                data: {
                  userId: userId1,
                  type: 'sso',
                  externalId: 'tx-race-bind',
                  rawUsername: 'tx-race-bind'
                },
                tx
              }),
            { dialect: 'mongo' }
          );
          expect(bindFailedOnce).toBe(true);
          expect(bound.userId).toBe(userId1);
          expect(bound.rawUsername).toBe('tx-race-bind');
        } finally {
          createSpy.mockRestore();
        }

        // 2. bulkBind active-tx concurrent E11000 -> DbTransactionConflictError (and outer retry converges)
        let bulkFailedOnce = false;
        const insertManySpy = vi
          .spyOn(model.collection, 'insertMany')
          .mockImplementationOnce(async () => {
            bulkFailedOnce = true;
            await repo.bind({
              data: { userId: userId2, type: 'sso', externalId: 'tx-race-bulk' }
            });
            throw targetDupErr;
          });
        try {
          const result = await runInTransaction(
            async (tx) =>
              repo.bulkBind({
                items: [{ userId: userId2, type: 'sso', externalId: 'tx-race-bulk' }],
                tx
              }),
            { dialect: 'mongo' }
          );
          expect(bulkFailedOnce).toBe(true);
          expect(result).toEqual({ boundCount: 0, existingCount: 1 });
        } finally {
          insertManySpy.mockRestore();
        }
      });
    });
  }
});
