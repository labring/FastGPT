import { sql } from 'kysely';
import type { Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  USER_ACCOUNT_IDENTITY_INDEX_NAME,
  USER_ACCOUNT_TYPE_USER_INDEX_NAME,
  USER_ACCOUNT_USER_TYPE_INDEX_NAME,
  UserAccountCollectionName,
  userAccountMongoCollection,
  type UserAccountMongoDoc
} from '../../../../db/repos/userAccount/mongo/schema';
import {
  USER_ACCOUNT_OCEANBASE_DDL,
  UserAccountTableName,
  type UserAccountDatabase
} from '../../../../db/repos/userAccount/oceanbase/table';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';

describe('UserAccountRepository OceanBase DDL definition', () => {
  it('declares native OceanBase utf8mb4_bin DDL with fg_ unique and lookup indexes', () => {
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `user_external_accounts`'
    );
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain('`external_id` MEDIUMTEXT NOT NULL');
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain(
      '`external_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`external_id`, 256)) STORED'
    );
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain('`raw_username` MEDIUMTEXT NULL');
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_user_acct_identity_uq` (`type`, `external_id_hash`)'
    );
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain(
      'KEY `fg_user_acct_user_type_idx` (`user_id`, `type`)'
    );
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain(
      'KEY `fg_user_acct_type_user_idx` (`type`, `user_id`)'
    );
    expect(USER_ACCOUNT_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });
});

describe('UserAccountRepository live contract (MongoDB + OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [userAccountMongoCollection],
    oceanBaseTables: [UserAccountTableName],
    oceanBaseDdls: [USER_ACCOUNT_OCEANBASE_DDL]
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
        if (ctx.dialect === 'oceanbase') {
          const executor = getOceanBaseExecutor({
            runtime: getDbRuntime('oceanbase'),
            datasource: 'main'
          });
          const result = await sql<{ Key_name?: string; key_name?: string }>`
            SHOW INDEX FROM ${sql.table(UserAccountTableName)}
          `.execute(executor);
          const indexNames = new Set(
            result.rows
              .map((row) => row.Key_name ?? row.key_name)
              .filter((name): name is string => typeof name === 'string')
          );
          expect(indexNames.has('fg_user_acct_identity_uq')).toBe(true);
          expect(indexNames.has('fg_user_acct_user_type_idx')).toBe(true);
          expect(indexNames.has('fg_user_acct_type_user_idx')).toBe(true);
          return;
        }

        const model = getDbRuntime().bindMongoModel<
          UserAccountMongoDoc,
          Model<UserAccountMongoDoc>
        >(userAccountMongoCollection);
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

      it('participates in transactions (commit, rollback, and in-tx conflict detection)', async () => {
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
            { repos: [UserAccountRepoToken] }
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
          { repos: [UserAccountRepoToken] }
        );

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.bind({
                data: { userId: userId2, type: 'wecom', externalId: 'wc-commit' },
                tx
              });
            },
            { repos: [UserAccountRepoToken] }
          )
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const committed = await repo.findByIdentity({ type: 'wecom', externalId: 'wc-commit' });
        expect(committed?.userId).toBe(userId1);
        expect(committed?.rawUsername).toBe('wecom-wc-commit');
      });

      it('rejects foreign or disposed DbSession even on early-return inputs and reconciles concurrent binds', async () => {
        const foreignDialectTx = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: { mocked: true }
        });
        const foreignLogTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: { mocked: true }
        });
        const disposedTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'main',
          nativeTx: { mocked: true }
        });
        disposedTx.dispose('aborted');

        try {
          for (const badTx of [foreignDialectTx.session, foreignLogTx.session]) {
            const expectedPattern =
              badTx === foreignDialectTx.session ? /dialect mismatch/i : /datasource mismatch/i;
            await expect(
              repo.findByIdentity({ type: '', externalId: '', tx: badTx })
            ).rejects.toThrow(expectedPattern);
            await expect(
              repo.findByIdentities({ type: 'sso', externalIds: [], tx: badTx })
            ).rejects.toThrow(expectedPattern);
            await expect(repo.listByUserId({ userId: 'not-an-oid', tx: badTx })).rejects.toThrow(
              expectedPattern
            );
            await expect(repo.listByUserIds({ userIds: [], tx: badTx })).rejects.toThrow(
              expectedPattern
            );
            await expect(repo.bulkBind({ items: [], tx: badTx })).rejects.toThrow(expectedPattern);
            await expect(
              repo.touchLastLogin({ type: '', externalId: '', userId: 'not-an-oid', tx: badTx })
            ).rejects.toThrow(expectedPattern);
            await expect(repo.deleteByUserId({ userId: 'not-an-oid', tx: badTx })).rejects.toThrow(
              expectedPattern
            );
          }

          await expect(
            repo.findByIdentity({ type: '', externalId: '', tx: disposedTx.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
          await expect(repo.listByUserIds({ userIds: [], tx: disposedTx.session })).rejects.toThrow(
            /Invalid or unregistered DbSession instance/i
          );
          await expect(
            repo.deleteByUserId({ userId: 'not-an-oid', tx: disposedTx.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
        } finally {
          foreignDialectTx.dispose('committed');
          foreignLogTx.dispose('committed');
        }

        // 并发同用户 idempotent bind + 并发 bulkBind 重叠对账
        const raceUserA = createEntityId();
        const raceUserB = createEntityId();
        const [b1, b2] = await Promise.all([
          repo.bind({ data: { userId: raceUserA, type: 'sso', externalId: 'race-same-user' } }),
          repo.bind({
            data: {
              userId: raceUserA,
              type: 'sso',
              externalId: 'race-same-user',
              rawUsername: 'alice'
            }
          })
        ]);
        expect(b1._id).toBe(b2._id);

        const settledCross = await Promise.allSettled([
          repo.bind({ data: { userId: raceUserA, type: 'sso', externalId: 'race-cross-user' } }),
          repo.bind({ data: { userId: raceUserB, type: 'sso', externalId: 'race-cross-user' } })
        ]);
        expect(settledCross.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const crossRejection = settledCross.find((r) => r.status === 'rejected');
        expect(crossRejection?.reason).toBeInstanceOf(DbUniqueConflictError);

        // 并发 bulkBind 重叠对账 + >500 分片批量绑定
        const overlapItems = [
          { userId: raceUserA, type: 'sso', externalId: 'bulk-race-1' },
          { userId: raceUserA, type: 'sso', externalId: 'bulk-race-2' }
        ];
        const [bulkA, bulkB] = await Promise.all([
          repo.bulkBind({ items: overlapItems }),
          repo.bulkBind({ items: overlapItems })
        ]);
        expect(bulkA.boundCount + bulkB.boundCount).toBe(2);
        expect(bulkA.existingCount + bulkB.existingCount).toBe(2);

        const bulkManyRes = await repo.bulkBind({
          items: Array.from({ length: 505 }, (_, idx) => ({
            userId: raceUserA,
            type: 'oidc',
            externalId: `bulk-many-${idx}`
          }))
        });
        expect(bulkManyRes).toEqual({ boundCount: 505, existingCount: 0 });

        // 双引擎对齐：256 与 1024 字符 SSO externalId / rawUsername 均无损往返存储、精确命中与跨用户冲突拦截
        const long256Id = 'x'.repeat(256);
        const long256Username = 'u'.repeat(256);
        const long1024Id = 'y'.repeat(1024);
        const long1024Username = 'v'.repeat(1024);
        const boundLong256 = await repo.bind({
          data: {
            userId: raceUserA,
            type: 'sso',
            externalId: long256Id,
            rawUsername: long256Username
          }
        });
        expect(boundLong256.externalId).toBe(long256Id);
        expect(boundLong256.rawUsername).toBe(long256Username);
        expect(
          (await repo.findByIdentity({ type: 'sso', externalId: long256Id }))?.rawUsername
        ).toBe(long256Username);
        expect(
          await repo.findByIdentity({ type: 'sso', externalId: long256Id.slice(0, 255) })
        ).toBeNull();
        expect(
          await repo.findByIdentities({
            type: 'sso',
            externalIds: [long256Id, long256Id.slice(0, 255)]
          })
        ).toHaveLength(1);
        await expect(
          repo.bind({
            data: { userId: raceUserB, type: 'sso', externalId: long256Id }
          })
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof DbUniqueConflictError &&
            err.table ===
              (ctx.dialect === 'oceanbase' ? UserAccountTableName : UserAccountCollectionName) &&
            err.constraint === USER_ACCOUNT_IDENTITY_INDEX_NAME
        );
        expect(
          await repo.bulkBind({
            items: [
              { userId: raceUserA, type: 'sso', externalId: long256Id },
              {
                userId: raceUserA,
                type: 'sso',
                externalId: long1024Id,
                rawUsername: long1024Username
              }
            ]
          })
        ).toEqual({ boundCount: 1, existingCount: 1 });
        expect(
          (await repo.findByIdentity({ type: 'sso', externalId: long1024Id }))?.rawUsername
        ).toBe(long1024Username);
        expect(
          await repo.touchLastLogin({
            type: 'sso',
            externalId: long1024Id,
            userId: raceUserA
          })
        ).toBe(true);

        // 非法超长 type（>64）与空 externalId/rawUsername 精确抛出 Zod 校验错误且零残留
        await expect(
          repo.bind({
            data: {
              userId: raceUserA,
              type: 't'.repeat(65),
              externalId: 'rejected-overlong-type'
            }
          })
        ).rejects.toMatchObject({
          issues: [expect.objectContaining({ code: 'too_big', path: ['type'] })]
        });
        await expect(
          repo.bind({
            data: { userId: raceUserA, type: 'sso', externalId: '   ' }
          })
        ).rejects.toMatchObject({
          issues: [expect.objectContaining({ code: 'too_small', path: ['externalId'] })]
        });
        await expect(
          repo.bulkBind({
            items: [
              {
                userId: raceUserA,
                type: 'sso',
                externalId: 'rejected-empty-raw-username',
                rawUsername: ''
              }
            ]
          })
        ).rejects.toMatchObject({
          issues: [expect.objectContaining({ code: 'too_small', path: ['rawUsername'] })]
        });
        expect(
          await repo.findByIdentity({ type: 'sso', externalId: 'rejected-empty-raw-username' })
        ).toBeNull();
        expect(
          await repo.findByIdentity({ type: 't'.repeat(65), externalId: 'rejected-overlong-type' })
        ).toBeNull();
      });

      it('uses fg_ indexes with zero COLLSCAN and zero blocking SORT across all read paths', async () => {
        // MongoDB 专属 explain() 查询计划断言（OceanBase 索引覆盖见上方 SHOW INDEX 检查）
        if (ctx.dialect !== 'mongo') {
          return;
        }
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
        // 依赖 MongoDB collection.insertMany / findOneAndUpdate spy 注入 E11000 重试耗尽故障
        if (ctx.dialect !== 'mongo') {
          return;
        }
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
        // 依赖 MongoDB model.create / collection.insertMany spy 注入事务内 E11000 故障
        if (ctx.dialect !== 'mongo') {
          return;
        }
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
      it('uses OceanBase indexes without TABLE FULL SCAN for core userAccount queries and mutations', async () => {
        if (backend.name !== 'oceanbase') return;

        const obDb = getOceanBaseExecutor<UserAccountDatabase>();
        const targetUserId = createEntityId();
        const targetExternalId = 'explain-target-ext-id';
        const now = new Date('2026-01-01T00:00:00.000Z');
        await repo.bind({
          data: {
            userId: targetUserId,
            type: 'sso',
            externalId: targetExternalId,
            rawUsername: targetExternalId
          }
        });
        const noiseRows = Array.from({ length: 150 }, (_, i) => ({
          _id: createEntityId(),
          user_id: i < 5 ? targetUserId : createEntityId(),
          type: i % 3 === 0 ? 'sso' : i % 3 === 1 ? 'wechat' : 'wecom',
          external_id: `noise-ext-${i}`,
          raw_username: `noise-user-${i}`,
          bound_at: new Date(now.getTime() + i * 1000),
          last_login_at: null,
          update_time: new Date(now.getTime() + i * 1000)
        }));
        await obDb.insertInto(UserAccountTableName).values(noiseRows).execute();
        await sql.raw(`ANALYZE TABLE \`${UserAccountTableName}\``).execute(obDb);

        const { captureNonTx, captureRolledBackTx, explainQueries } =
          createOceanBaseExplainCapture<UserAccountDatabase>({
            executor: obDb,
            repoToken: UserAccountRepoToken
          });

        const cases: Array<[string, RegExp, Awaited<ReturnType<typeof captureNonTx>>]> = [
          [
            'findByIdentity',
            /fg_user_acct_identity_uq/i,
            await captureNonTx(() =>
              repo.findByIdentity({ type: 'sso', externalId: targetExternalId })
            )
          ],
          [
            'findByIdentities',
            /fg_user_acct_identity_uq/i,
            await captureNonTx(() =>
              repo.findByIdentities({
                type: 'sso',
                externalIds: [targetExternalId, 'noise-ext-0']
              })
            )
          ],
          [
            'listByUserId',
            /fg_user_acct_user_type_idx/i,
            await captureNonTx(() => repo.listByUserId({ userId: targetUserId }))
          ],
          [
            'listByUserIds',
            /fg_user_acct_user_type_idx/i,
            await captureNonTx(() =>
              repo.listByUserIds({ userIds: [targetUserId, noiseRows[10].user_id] })
            )
          ],
          [
            'touchLastLogin',
            /fg_user_acct_identity_uq|TABLE GET|range_key\(\[user_external_accounts\._id\]\)/i,
            await captureRolledBackTx((tx) =>
              repo.touchLastLogin({
                type: 'sso',
                externalId: targetExternalId,
                userId: targetUserId,
                tx
              })
            )
          ],
          [
            'deleteByUserId',
            /fg_user_acct_user_type_idx/i,
            await captureRolledBackTx((tx) => repo.deleteByUserId({ userId: targetUserId, tx }))
          ]
        ];

        for (const [label, expectedIndex, captured] of cases) {
          const plans = await explainQueries(captured);
          expect(plans.length, `${label} captured queries`).toBeGreaterThan(0);
          for (const entry of plans) {
            expect(entry.plan, `${label}: ${entry.sql}\n${entry.plan}`).not.toMatch(
              /TABLE FULL SCAN/i
            );
            expect(
              expectedIndex.test(entry.plan),
              `${label} query should hit ${expectedIndex}:\n${entry.sql}\n${entry.plan}`
            ).toBe(true);
          }
        }
      });
      it('roundtrips backslash/!%/_ type, externalId, and rawUsername under NO_BACKSLASH_ESCAPES session', async () => {
        if (backend.name !== 'oceanbase') return;

        const userId = createEntityId();
        const specialType = 'sso\\custom!%_1';
        const specialExtId = 'ext\\a!%_1';
        const specialRaw = 'raw\\a!%_1';
        const bulkExtId = 'ext\\bulk!%_2';
        const bulkRaw = 'raw\\bulk!%_2';

        await runInTransaction(
          async (tx) => {
            const obDb = getOceanBaseExecutor<UserAccountDatabase>({ tx });
            const modeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
              obDb
            );
            const originalMode = modeRow.rows[0]?.mode ?? '';
            const strictMode =
              originalMode.length > 0
                ? `${originalMode},NO_BACKSLASH_ESCAPES`
                : 'NO_BACKSLASH_ESCAPES';
            let boundId = '';
            await sql`SET SESSION sql_mode = ${strictMode}`.execute(obDb);
            try {
              const bound = await repo.bind({
                data: {
                  userId,
                  type: specialType,
                  externalId: specialExtId,
                  rawUsername: specialRaw
                },
                tx
              });
              boundId = bound._id;
              expect(bound.type).toBe(specialType);
              expect(bound.externalId).toBe(specialExtId);
              expect(bound.rawUsername).toBe(specialRaw);

              const found = await repo.findByIdentity({
                type: specialType,
                externalId: specialExtId,
                tx
              });
              expect(found?._id).toBe(boundId);
              expect(found?.type).toBe(specialType);

              const bulkRes = await repo.bulkBind({
                items: [{ userId, type: specialType, externalId: bulkExtId, rawUsername: bulkRaw }],
                tx
              });
              expect(bulkRes).toEqual({ boundCount: 1, existingCount: 0 });
              expect(
                await repo.touchLastLogin({
                  type: specialType,
                  externalId: specialExtId,
                  userId,
                  tx
                })
              ).toBe(true);
            } finally {
              await sql`SET SESSION sql_mode = ${originalMode}`.execute(obDb);
            }

            // 恢复默认 sql_mode 后从库重读验证 type/external_id/raw_username 原始字节一致
            const foundAfter = await repo.findByIdentity({
              type: specialType,
              externalId: specialExtId,
              tx
            });
            expect(foundAfter?._id).toBe(boundId);
            expect(foundAfter?.type).toBe(specialType);
            expect(foundAfter?.externalId).toBe(specialExtId);
            expect(foundAfter?.rawUsername).toBe(specialRaw);

            const byIds = await repo.findByIdentities({
              type: specialType,
              externalIds: [specialExtId, bulkExtId],
              tx
            });
            expect(byIds.map((r) => r.externalId).sort()).toEqual([bulkExtId, specialExtId].sort());
            expect(
              (await repo.listByUserId({ userId, type: specialType, tx })).map((r) => r.type)
            ).toEqual([specialType, specialType]);
            expect(
              (await repo.listByUserIds({ userIds: [userId], type: specialType, tx }))
                .map((r) => r.externalId)
                .sort()
            ).toEqual([bulkExtId, specialExtId].sort());
          },
          { repos: [UserAccountRepoToken] }
        );
      });
    });
  }
});
