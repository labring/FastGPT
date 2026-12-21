import { sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { UserTagsEnum } from '@fastgpt/global/support/user/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import {
  hashUserPasswordForStorage,
  type UserRepository
} from '@fastgpt/dal/db/repos/user/repo.type';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { UserCollectionName, userMongoCollection } from '../../../../db/repos/user/mongo/schema';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  USER_OCEANBASE_DDL,
  UserTableName,
  type UserDatabase
} from '../../../../db/repos/user/oceanbase/table';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';
import { teamMemberMongoCollection } from '../../../../db/repos/teamMember/mongo/schema';
import {
  TEAM_MEMBER_OCEANBASE_DDL,
  TeamMemberTableName
} from '../../../../db/repos/teamMember/oceanbase/table';
import { userAccountMongoCollection } from '../../../../db/repos/userAccount/mongo/schema';
import {
  USER_ACCOUNT_OCEANBASE_DDL,
  UserAccountTableName
} from '../../../../db/repos/userAccount/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [userMongoCollection],
  oceanBaseTables: [UserTableName],
  oceanBaseDdls: [USER_OCEANBASE_DDL]
});

describe.each(backends)('UserRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: UserRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(UserRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles create, password codec parity, chunked createMany, and username unique conflict', async () => {
    const userId = createEntityId();
    const lastLoginTmbId = createEntityId();
    const passwordInput = hashStr('plain-password');
    const createdAt = new Date('2026-12-01T08:00:00.000Z');

    const created = await repo.create({
      data: {
        _id: userId.toUpperCase(),
        username: 'alice@example.com',
        password: passwordInput,
        status: UserStatusEnum.active,
        createTime: createdAt,
        timezone: 'Asia/Shanghai',
        language: LangEnum.zh_CN,
        lastLoginTmbId: lastLoginTmbId.toUpperCase(),
        contact: '13800138000',
        tags: [UserTagsEnum.wecom],
        fastgpt_sem: { visitor_id: 'visitor-1' },
        meta: { isActivatedWecomLicense: true }
      }
    });

    expect(created._id).toBe(userId);
    expect(created.username).toBe('alice@example.com');
    expect(created.status).toBe(UserStatusEnum.active);
    expect(created.lastLoginTmbId).toBe(lastLoginTmbId);
    expect('password' in created).toBe(false);

    // 密码单层摘要在存储层精确按 hashUserPasswordForStorage 编码匹配（含 '' 不哈希语义）
    expect(await repo.existsByIdAndPassword({ id: userId, password: passwordInput })).toBe(true);
    expect(await repo.existsByIdAndPassword({ id: userId, password: 'wrong-password' })).toBe(
      false
    );
    expect(
      await repo.findLoginByCredentials({ username: 'alice@example.com', password: passwordInput })
    ).toMatchObject({
      _id: userId,
      username: 'alice@example.com'
    });
    expect(hashUserPasswordForStorage('')).toBe('');

    const emptyPasswordUser = await repo.create({
      data: {
        username: 'empty-psw@example.com',
        password: ''
      }
    });
    const emptyPasswordStatus: UserStatusEnum = emptyPasswordUser.status;
    expect(emptyPasswordStatus).toBe(UserStatusEnum.active);
    // 对齐 Mongoose 数组字段默认初始化：省略 tags 时创建与回读均为 []
    expect(emptyPasswordUser.tags).toEqual([]);
    expect((await repo.findDetailById({ id: emptyPasswordUser._id }))?.tags).toEqual([]);
    const createdBatch = await repo.createMany({
      items: [{ username: 'batch-default-tags@example.com', password: passwordInput }]
    });
    expect(createdBatch[0]?.tags).toEqual([]);
    expect((await repo.findIdentityStatusById({ id: emptyPasswordUser._id }))?.status).toBe(
      UserStatusEnum.active
    );
    expect((await repo.findDetailById({ id: emptyPasswordUser._id }))?.hasPassword).toBe(false);
    expect((await repo.findPasswordCheckById({ id: userId }))?.hasPassword).toBe(true);

    // 重复 username 映射为 DbUniqueConflictError(constraint: 'username')
    await expect(
      repo.create({
        data: { username: 'alice@example.com', password: passwordInput }
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DbUniqueConflictError && err.constraint === 'username'
    );

    // 空数组安全返回且跨分片 (>500) 有序创建，缺省 status 默认落库并严格返回 active
    expect(await repo.createMany({ items: [] })).toEqual([]);
    const bulkCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const bulkItems = Array.from({ length: bulkCount }, (_, idx) => ({
      username: `bulk-user-${idx}`,
      ...(idx === 0 ? {} : { status: UserStatusEnum.active })
    }));
    const insertedBulk = await repo.createMany({ items: bulkItems });
    expect(insertedBulk).toHaveLength(bulkCount);
    const firstBulkStatus: UserStatusEnum = insertedBulk[0]!.status;
    expect(firstBulkStatus).toBe(UserStatusEnum.active);
    expect(insertedBulk.map((item) => item.username)).toEqual(
      bulkItems.map((item) => item.username)
    );
  });

  it('preserves lean null/absent/legacy compatibility, narrow views, and invalid ID guards', async () => {
    const legacyId = createEntityId();
    const nullContactId = createEntityId();
    const dirtyId = createEntityId();

    if (ctx.dialect === 'mongo') {
      const syncId = createEntityId();
      await ctx.insertRawRow({
        table: UserCollectionName,
        row: {
          _id: new Types.ObjectId(syncId),
          username: 'sync-old-date',
          status: UserStatusEnum.active,
          passwordUpdateTime: '2025-01-01'
        }
      });
      const identity = { _id: syncId, username: 'sync-old-date', status: UserStatusEnum.active };
      expect(await repo.findIdentityStatusById({ id: syncId })).toEqual(identity);
      expect(
        await repo.listSyncCandidatesByIdsAndPrefix({ ids: [syncId], prefix: 'sync-' })
      ).toEqual([identity]);
      await ctx.insertRawRow({
        table: UserCollectionName,
        row: {
          _id: new Types.ObjectId(legacyId),
          username: 'legacy-no-status',
          language: 'ja-JP',
          createTime: new Date('2026-12-01T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: UserCollectionName,
        row: {
          _id: new Types.ObjectId(nullContactId),
          username: 'null-contact@example.com',
          status: UserStatusEnum.active,
          contact: null,
          createTime: new Date('2026-12-02T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: UserCollectionName,
        row: {
          _id: new Types.ObjectId(dirtyId),
          username: 'dirty-tags@example.com',
          status: 'legacy_unknown_status',
          tags: ['wecom', 'unknown_tag', 42],
          fastgpt_sem: { visitor_id: 'v-ok', extraBad: 123 },
          contact: 99999,
          language: 123,
          timezone: null
        }
      });
    } else {
      await ctx.insertRawRow({
        table: UserTableName,
        row: {
          _id: legacyId,
          username: 'legacy-no-status',
          status: null,
          status_is_null: 0,
          language: 'ja-JP',
          create_time: new Date('2026-12-01T00:00:00.000Z'),
          contact_is_null: 0
        }
      });
      await ctx.insertRawRow({
        table: UserTableName,
        row: {
          _id: nullContactId,
          username: 'null-contact@example.com',
          status: UserStatusEnum.active,
          status_is_null: 0,
          contact: null,
          contact_is_null: 1,
          create_time: new Date('2026-12-02T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: UserTableName,
        row: {
          _id: dirtyId,
          username: 'dirty-tags@example.com',
          status: 'legacy_unknown_status',
          status_is_null: 0,
          tags: JSON.stringify(['wecom', 'unknown_tag', 42]),
          fastgpt_sem: JSON.stringify({ visitor_id: 'v-ok', extraBad: 123 }),
          contact: null,
          contact_is_null: 0,
          language: null,
          timezone: null
        }
      });
    }

    expect(await repo.findDetailById({ id: 'invalid' })).toBeNull();
    expect(await repo.findUsernameById({ id: 'invalid' })).toBeNull();
    expect(await repo.findIdByUsername({ username: '' })).toBeNull();
    expect(await repo.existsByUsername({ username: '' })).toBe(false);
    expect(await repo.existsByIdAndStatus({ id: 'invalid', status: UserStatusEnum.active })).toBe(
      false
    );

    // 保留 .lean() 缺失 status 为 undefined（供 syncUser / lifecycle / changeOwner 1:1 判别）与未知语言原样透传
    const legacyStatus = await repo.listStatusesByIds({ ids: [legacyId, 'invalid'] });
    expect(legacyStatus).toEqual([{ _id: legacyId, status: undefined }]);
    expect(await repo.findDetailById({ id: legacyId })).toMatchObject({
      _id: legacyId,
      username: 'legacy-no-status',
      language: 'ja-JP',
      hasPassword: false
    });
    expect((await repo.findDetailById({ id: legacyId }))?.status).toBeUndefined();

    // 管理端列表不虚构 status: active 或 createTime: 1970-01-01，保留持久化缺失与显式无效状态三态差异
    const legacyAdminPage = await repo.findAdminPage({
      userId: legacyId,
      offset: 0,
      limit: 10
    });
    expect(legacyAdminPage.list).toEqual([
      {
        _id: legacyId,
        username: 'legacy-no-status',
        createTime: new Date('2026-12-01T00:00:00.000Z')
      }
    ]);
    expect(Object.hasOwn(legacyAdminPage.list[0]!, 'status')).toBe(false);

    // 显式保留 contact: null 与省略 contact 的三态区别
    expect((await repo.findDetailById({ id: nullContactId }))?.contact).toBeNull();
    expect(await repo.findContactById({ id: nullContactId })).toEqual({
      _id: nullContactId,
      username: 'null-contact@example.com',
      contact: null
    });

    // 历史脏字段按字段降级，绝不丢行或抛 DbRecordCorruptedError；显式无效 status 归一为 'unknown' 而非 undefined
    expect(await repo.existsByUsername({ username: 'dirty-tags@example.com' })).toBe(true);
    const dirtyUser = await repo.findDetailById({ id: dirtyId });
    expect(dirtyUser).toMatchObject({
      _id: dirtyId,
      username: 'dirty-tags@example.com',
      tags: ['wecom'],
      hasPassword: false
    });
    expect(dirtyUser?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(dirtyUser?.contact).toBeUndefined();
    expect((await repo.findLoginById({ id: dirtyId }))?.fastgpt_sem).toEqual({
      visitor_id: 'v-ok'
    });
    expect((await repo.findTimezoneById({ id: dirtyId }))?.timezone).toBeUndefined();
    const dirtyAdminPage = await repo.findAdminPage({
      userId: dirtyId,
      offset: 0,
      limit: 10
    });
    expect(dirtyAdminPage.list).toEqual([
      {
        _id: dirtyId,
        username: 'dirty-tags@example.com',
        status: UNKNOWN_ENUM_VALUE
      }
    ]);
    expect(Object.hasOwn(dirtyAdminPage.list[0]!, 'createTime')).toBe(false);

    // 原子补齐缺失 status 为 inactive（显式 null 与未知枚举不可被当作缺失补齐）
    const nullStatusLegacyId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: UserCollectionName,
            row: {
              _id: new Types.ObjectId(nullStatusLegacyId),
              username: 'legacy-null-status',
              status: null
            }
          }
        : {
            table: UserTableName,
            row: {
              _id: nullStatusLegacyId,
              username: 'legacy-null-status',
              status: null,
              status_is_null: 1,
              contact_is_null: 0
            }
          }
    );
    expect((await repo.findIdentityStatusById({ id: legacyId }))?.status).toBeUndefined();
    expect((await repo.findIdentityStatusById({ id: nullStatusLegacyId }))?.status).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(await repo.markInactiveIfStatusMissing({ id: nullStatusLegacyId })).toBe(false);
    expect((await repo.findIdentityStatusById({ id: nullStatusLegacyId }))?.status).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(await repo.markInactiveIfStatusMissing({ id: dirtyId })).toBe(false);
    expect(await repo.markInactiveIfStatusMissing({ id: legacyId })).toBe(true);
    expect(await repo.markInactiveIfStatusMissing({ id: legacyId })).toBe(false);
    expect((await repo.findIdentityStatusById({ id: legacyId }))?.status).toBe(
      UserStatusEnum.inactive
    );
  });

  it('supports chunked batch reads, search, admin pagination, registration buckets, password guards, and anonymization', async () => {
    const bulkCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const users = await repo.createMany({
      items: Array.from({ length: bulkCount }, (_, idx) => ({
        username: `sync-${idx}@example.com`,
        contact: idx === 0 ? '13900000001' : undefined,
        status: idx % 2 === 0 ? UserStatusEnum.active : UserStatusEnum.forbidden,
        language: idx === 0 ? LangEnum.en : LangEnum.zh_CN,
        createTime: new Date(`2026-12-0${(idx % 5) + 1}T10:00:00.000Z`),
        meta: idx === 1 ? { isActivatedWecomLicense: true } : undefined
      }))
    });

    const ids = users.map((u) => u._id);
    expect(await repo.listUsernamesByIds({ ids: [...ids, 'invalid'] })).toHaveLength(bulkCount);
    expect(
      await repo.listUsernamesByUsernames({
        usernames: [...users.map((u) => u.username), 'missing']
      })
    ).toHaveLength(bulkCount);
    expect(await repo.listStatusesByIds({ ids })).toHaveLength(bulkCount);
    expect(await repo.listLanguagesByIds({ ids })).toHaveLength(bulkCount);
    expect(await repo.listContactsByIds({ ids })).toHaveLength(bulkCount);
    expect(
      (await repo.findUserIdMapByUsernames({ usernames: [users[0]!.username, 'missing'] })).size
    ).toBe(1);
    expect(await repo.listAllIds()).toHaveLength(bulkCount);
    expect(await repo.countAll()).toBe(bulkCount);
    expect(
      await repo.countCreatedBefore({ before: new Date('2026-12-03T00:00:00.000Z') })
    ).toBeGreaterThan(0);

    // 关键字与同步前缀检索
    expect(await repo.listIdsByKeyword({ searchKey: '13900000001', ids })).toEqual([users[0]!._id]);
    expect(
      await repo.listContactsByIdsOrKeyword({
        includedIds: [users[2]!._id],
        scopeIds: [users[0]!._id, users[1]!._id],
        searchKey: '13900000001'
      })
    ).toHaveLength(2);
    expect(
      await repo.listSyncCandidatesByIdsAndPrefix({
        ids: [users[0]!._id, users[1]!._id],
        prefix: 'sync-'
      })
    ).toHaveLength(2);
    expect(await repo.findFirstActivatedWecomLicenseIdByIds({ ids })).toBe(users[1]!._id);

    // 企微 license 更新与分片状态批量更新
    expect(
      await repo.updateWecomLicenseByUsername({ username: users[0]!.username, activated: true })
    ).toBe(true);
    expect(await repo.updateStatusByIds({ ids, status: UserStatusEnum.active })).toBeGreaterThan(0);

    // 改密守卫与资料增量更新
    const target = users[0]!;
    const psw1 = hashStr('first-psw');
    const psw2 = hashStr('second-psw');
    await repo.updateProfileById({
      id: target._id,
      data: { status: UserStatusEnum.forbidden, contact: null }
    });
    expect((await repo.findContactById({ id: target._id }))?.contact).toBeNull();

    // forbidden 账号不能经 excludeStatus: forbidden 的改密通道重新激活
    expect(
      await repo.updatePasswordWithStatusGuard({
        id: target._id,
        password: psw1,
        passwordUpdateTime: new Date(),
        excludeStatus: UserStatusEnum.forbidden,
        nextStatus: UserStatusEnum.active
      })
    ).toBe(false);

    await repo.updateProfileById({
      id: target._id,
      data: { status: UserStatusEnum.inactive }
    });
    expect(
      await repo.updatePasswordWithStatusGuard({
        id: target._id,
        password: psw1,
        passwordUpdateTime: new Date(),
        expectedStatus: UserStatusEnum.inactive,
        nextStatus: UserStatusEnum.active
      })
    ).toBe(true);
    expect(
      await repo.updatePasswordWithStatusGuard({
        id: target._id,
        password: psw2,
        passwordUpdateTime: new Date(),
        excludeStatus: UserStatusEnum.forbidden,
        nextStatus: UserStatusEnum.active
      })
    ).toBe(true);
    expect(await repo.existsByIdAndPassword({ id: target._id, password: psw2 })).toBe(true);

    // 跨版本未知 status 不得命中改密守卫，历史缺省 status 仍按默认 active 放行；Mongo 另验显式 BSON null 与非标量数组脏值
    const unknownStatusId = createEntityId();
    const missingStatusId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: UserCollectionName,
            row: {
              _id: new Types.ObjectId(unknownStatusId),
              username: 'guard-unknown-status@example.com',
              password: hashUserPasswordForStorage(psw1),
              status: 'future_locked'
            }
          }
        : {
            table: UserTableName,
            row: {
              _id: unknownStatusId,
              username: 'guard-unknown-status@example.com',
              password: hashUserPasswordForStorage(psw1),
              status: 'future_locked',
              status_is_null: 0,
              contact_is_null: 0
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: UserCollectionName,
            row: {
              _id: new Types.ObjectId(missingStatusId),
              username: 'guard-missing-status@example.com',
              password: hashUserPasswordForStorage(psw1)
            }
          }
        : {
            table: UserTableName,
            row: {
              _id: missingStatusId,
              username: 'guard-missing-status@example.com',
              password: hashUserPasswordForStorage(psw1),
              status: null,
              status_is_null: 0,
              contact_is_null: 0
            }
          }
    );

    const nullStatusId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: UserCollectionName,
            row: {
              _id: new Types.ObjectId(nullStatusId),
              username: 'guard-null-status@example.com',
              password: hashUserPasswordForStorage(psw1),
              status: null
            }
          }
        : {
            table: UserTableName,
            row: {
              _id: nullStatusId,
              username: 'guard-null-status@example.com',
              password: hashUserPasswordForStorage(psw1),
              status: null,
              status_is_null: 1,
              contact_is_null: 0
            }
          }
    );

    expect(
      await repo.updatePasswordWithStatusGuard({
        id: unknownStatusId,
        password: psw2,
        passwordUpdateTime: new Date(),
        excludeStatus: UserStatusEnum.forbidden,
        nextStatus: UserStatusEnum.active
      })
    ).toBe(false);
    expect((await repo.findIdentityStatusById({ id: unknownStatusId }))?.status).toBe(
      UNKNOWN_ENUM_VALUE
    );

    expect(
      await repo.updatePasswordWithStatusGuard({
        id: nullStatusId,
        password: psw2,
        passwordUpdateTime: new Date(),
        excludeStatus: UserStatusEnum.forbidden,
        nextStatus: UserStatusEnum.active
      })
    ).toBe(false);
    expect((await repo.findIdentityStatusById({ id: nullStatusId }))?.status).toBe(
      UNKNOWN_ENUM_VALUE
    );

    expect(
      await repo.updatePasswordWithStatusGuard({
        id: missingStatusId,
        password: psw2,
        passwordUpdateTime: new Date(),
        excludeStatus: UserStatusEnum.forbidden,
        nextStatus: UserStatusEnum.active
      })
    ).toBe(true);
    expect((await repo.findIdentityStatusById({ id: missingStatusId }))?.status).toBe(
      UserStatusEnum.active
    );

    if (ctx.dialect === 'mongo') {
      const arrayStatusId = createEntityId();
      await ctx.insertRawRow({
        table: UserCollectionName,
        row: {
          _id: new Types.ObjectId(arrayStatusId),
          username: 'guard-array-status@example.com',
          password: hashUserPasswordForStorage(psw1),
          status: [UserStatusEnum.active, UserStatusEnum.inactive]
        }
      });

      expect(
        await repo.updatePasswordWithStatusGuard({
          id: arrayStatusId,
          password: psw2,
          passwordUpdateTime: new Date(),
          excludeStatus: UserStatusEnum.forbidden,
          nextStatus: UserStatusEnum.active
        })
      ).toBe(false);
      expect(
        await repo.updatePasswordWithStatusGuard({
          id: arrayStatusId,
          password: psw2,
          passwordUpdateTime: new Date(),
          expectedStatus: UserStatusEnum.inactive,
          nextStatus: UserStatusEnum.active
        })
      ).toBe(false);
      expect((await repo.findIdentityStatusById({ id: arrayStatusId }))?.status).toBe(
        UNKNOWN_ENUM_VALUE
      );
    }

    // 注销终态匿名化：$set + $unset 敏感/关联字段
    const anonUser = await repo.create({
      data: {
        username: 'cancel-me@example.com',
        password: psw1,
        status: UserStatusEnum.active,
        phonePrefix: 86,
        avatar: '/avatar.png',
        contact: '13800000000',
        tags: [UserTagsEnum.wecom],
        fastgpt_sem: { visitor_id: 'v1' },
        lastLoginTmbId: createEntityId(),
        meta: { isActivatedWecomLicense: true }
      }
    });
    expect(
      await repo.anonymizeById({
        id: anonUser._id,
        username: 'cancel-me@example.com-abcd1234-delete',
        password: 'random-generated-password-32-chars'
      })
    ).toBe(true);
    const afterAnonDetail = await repo.findDetailById({ id: anonUser._id });
    expect(afterAnonDetail?.tags).toBeUndefined();
    expect(afterAnonDetail).toMatchObject({
      _id: anonUser._id,
      username: 'cancel-me@example.com-abcd1234-delete',
      status: UserStatusEnum.forbidden,
      contact: ''
    });
    expect(afterAnonDetail?.tags).toBeUndefined();
    const afterAnonLogin = await repo.findLoginById({ id: anonUser._id });
    expect(afterAnonLogin?.lastLoginTmbId).toBeUndefined();
    expect(afterAnonLogin?.fastgpt_sem).toBeUndefined();
    expect(await repo.findFirstActivatedWecomLicenseIdByIds({ ids: [anonUser._id] })).toBeNull();

    // 管理端分页与虚拟 cancelled 状态组合查询
    const cancelledPage = await repo.findAdminPage({
      statuses: ['cancelled'],
      offset: 0,
      limit: 10
    });
    expect(cancelledPage.total).toBe(1);
    expect(cancelledPage.list[0]?._id).toBe(anonUser._id);

    // 注册分桶聚合（day/month/quarter）
    const dayBuckets = await repo.aggregateRegistrationBuckets({
      startTime: new Date('2026-12-01T00:00:00.000Z'),
      timezone: 'Asia/Shanghai',
      granularity: 'day',
      useReadReplica: true
    });
    expect(dayBuckets.length).toBeGreaterThan(0);
    const quarterBuckets = await repo.aggregateRegistrationBuckets({
      startTime: new Date('2026-12-01T00:00:00.000Z'),
      timezone: 'UTC',
      granularity: 'quarter'
    });
    expect(quarterBuckets.length).toBeGreaterThan(0);
  });

  it('handles extreme years (1970/2500), America/New_York DST transitions, and now+12h in aggregateRegistrationBuckets (Case C1)', async () => {
    const nowPlus12h = new Date(Date.now() + 12 * 60 * 60 * 1000);
    const sampleDates = [
      new Date('1970-01-01T00:00:00.000Z'), // NY: 1969-12-31 (EST)
      new Date('2026-03-08T04:30:00.000Z'), // NY: 2026-03-07 23:30 (EST, before DST spring-forward)
      new Date('2026-03-08T06:30:00.000Z'), // NY: 2026-03-08 01:30 (EST, right before spring-forward)
      new Date('2026-03-08T07:30:00.000Z'), // NY: 2026-03-08 03:30 (EDT, right after spring-forward)
      new Date('2026-11-01T04:30:00.000Z'), // NY: 2026-11-01 00:30 (EDT, before fall-back)
      new Date('2026-11-01T05:30:00.000Z'), // NY: 2026-11-01 01:30 (EDT, first 1:30 AM)
      new Date('2026-11-01T06:30:00.000Z'), // NY: 2026-11-01 01:30 (EST, repeated 1:30 AM)
      nowPlus12h,
      new Date('2500-01-01T00:00:00.000Z') // NY: 2499-12-31 (EST)
    ];

    await repo.createMany({
      items: sampleDates.map((createTime, index) => ({
        username: `dst-c1-${index}@example.com`,
        createTime
      }))
    });

    const formatNyDay = (date: Date) => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(date);
      const year = parts.find((p) => p.type === 'year')!.value;
      const month = parts.find((p) => p.type === 'month')!.value;
      const day = parts.find((p) => p.type === 'day')!.value;
      return `${year}-${month}-${day}`;
    };

    const expectedCounts = new Map<string, number>();
    for (const date of sampleDates) {
      const key = formatNyDay(date);
      expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
    }
    const expectedBuckets = Array.from(expectedCounts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, count]) => ({
        date: new Date(`${day}T00:00:00.000Z`),
        count
      }));

    const startedAt = Date.now();
    const buckets = await repo.aggregateRegistrationBuckets({
      startTime: new Date('1970-01-01T00:00:00.000Z'),
      timezone: 'America/New_York',
      granularity: 'day'
    });
    const elapsedMs = Date.now() - startedAt;

    expect(buckets).toEqual(expectedBuckets);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it('commits and rolls back writes cleanly inside runInTransaction', async () => {
    const committed = await runInTransaction(
      (tx) =>
        repo.create({
          data: { username: 'tx-commit@example.com' },
          tx
        }),
      { repos: [UserRepoToken] }
    );
    expect(await repo.findIdByUsername({ username: 'tx-commit@example.com' })).toBe(committed._id);

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.create({
            data: { username: 'tx-rollback@example.com' },
            tx
          });
          throw new Error('force rollback');
        },
        { repos: [UserRepoToken] }
      )
    ).rejects.toThrow('force rollback');
    expect(await repo.findIdByUsername({ username: 'tx-rollback@example.com' })).toBeNull();
  });

  it('rejects foreign or disposed DbSession even on early-return inputs and rolls back license updates', async () => {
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
        await expect(repo.findDetailById({ id: 'invalid', tx: badTx })).rejects.toThrow(
          expectedPattern
        );
        await expect(repo.findIdByUsername({ username: '', tx: badTx })).rejects.toThrow(
          expectedPattern
        );
        await expect(repo.findUserIdMapByUsernames({ usernames: [], tx: badTx })).rejects.toThrow(
          expectedPattern
        );
        await expect(repo.listUsernamesByIds({ ids: [], tx: badTx })).rejects.toThrow(
          expectedPattern
        );
        await expect(
          repo.listContactsByIdsOrKeyword({
            includedIds: [],
            scopeIds: [],
            searchKey: 'a',
            tx: badTx
          })
        ).rejects.toThrow(expectedPattern);
        await expect(repo.createMany({ items: [], tx: badTx })).rejects.toThrow(expectedPattern);
        await expect(
          repo.updateStatusByIds({
            ids: [],
            status: UserStatusEnum.active,
            tx: badTx
          })
        ).rejects.toThrow(expectedPattern);
        await expect(
          repo.anonymizeById({
            id: 'invalid',
            username: 'x',
            password: 'y',
            tx: badTx
          })
        ).rejects.toThrow(expectedPattern);
      }

      await expect(repo.findDetailById({ id: 'invalid', tx: disposedTx.session })).rejects.toThrow(
        /Invalid or unregistered DbSession instance/i
      );

      const user = await repo.create({
        data: { username: 'tx-license@example.com' }
      });
      await expect(
        runInTransaction(
          async (tx) => {
            await repo.updateWecomLicenseById({ id: user._id, activated: true, tx });
            throw new Error('rollback wecom license');
          },
          { repos: [UserRepoToken] }
        )
      ).rejects.toThrow('rollback wecom license');
      expect(await repo.findFirstActivatedWecomLicenseIdByIds({ ids: [user._id] })).toBeNull();
    } finally {
      foreignDialectTx.dispose('committed');
      foreignLogTx.dispose('committed');
    }
  });
  it('distinguishes İstanbul from i\\u0307stanbul in case-insensitive searches and keeps prefix search case-sensitive', async () => {
    const turkishUser = await repo.create({
      data: { username: 'İstanbul', contact: 'İstanbul@example.com' }
    });
    const plainUser = await repo.create({
      data: { username: 'PrefixUser', contact: 'plain@example.com' }
    });

    expect(await repo.listIdsByKeyword({ searchKey: 'İstanbul' })).toEqual([turkishUser._id]);
    expect(await repo.listIdsByKeyword({ searchKey: 'i\u0307stanbul' })).toEqual([]);

    const hitContacts = await repo.listContactsByIdsOrKeyword({
      includedIds: [],
      scopeIds: [turkishUser._id, plainUser._id],
      searchKey: 'İstanbul'
    });
    const missContacts = await repo.listContactsByIdsOrKeyword({
      includedIds: [],
      scopeIds: [turkishUser._id, plainUser._id],
      searchKey: 'i\u0307stanbul'
    });
    expect(hitContacts.map((u) => u._id)).toEqual([turkishUser._id]);
    expect(missContacts).toEqual([]);

    const hitPage = await repo.findAdminPage({ username: 'İstanbul', offset: 0, limit: 20 });
    const missPage = await repo.findAdminPage({
      username: 'i\u0307stanbul',
      offset: 0,
      limit: 20
    });
    expect(hitPage.total).toBe(1);
    expect(hitPage.list.map((u) => u._id)).toEqual([turkishUser._id]);
    expect(missPage.total).toBe(0);
    expect(missPage.list).toEqual([]);

    // 区分大小写的前缀匹配语义保持不变
    expect(
      (
        await repo.listSyncCandidatesByIdsAndPrefix({
          ids: [plainUser._id],
          prefix: 'Prefix'
        })
      ).map((u) => u._id)
    ).toEqual([plainUser._id]);
    expect(
      await repo.listSyncCandidatesByIdsAndPrefix({
        ids: [plainUser._id],
        prefix: 'prefix'
      })
    ).toEqual([]);
  });
  it('uses OceanBase indexes without TABLE FULL SCAN for core user queries and updates', async () => {
    if (backend.name !== 'oceanbase') return;

    const obDb = getOceanBaseExecutor<UserDatabase>();
    const baseTime = new Date('2026-01-01T00:00:00.000Z');
    const targetUsername = 'explain-target-user';
    const createdTarget = await repo.create({
      data: {
        username: targetUsername,
        password: hashUserPasswordForStorage('secret'),
        status: UserStatusEnum.active
      }
    });
    const noiseRows = Array.from({ length: 150 }, (_, i) => ({
      _id: createEntityId(),
      status: i % 5 === 0 ? UserStatusEnum.forbidden : UserStatusEnum.active,
      status_is_null: 0,
      username: `noise-user-${i}`,
      password: null,
      password_update_time: null,
      create_time: new Date(baseTime.getTime() + i * 1000),
      openai_account: null,
      timezone: null,
      language: null,
      last_login_tmb_id: null,
      fastgpt_sem: null,
      phone_prefix: null,
      contact: null,
      contact_is_null: 0,
      tags: '[]',
      meta: null,
      wecom_license_activated: null,
      avatar: null
    }));
    await obDb.insertInto(UserTableName).values(noiseRows).execute();
    await sql.raw(`ANALYZE TABLE \`${UserTableName}\``).execute(obDb);

    const { captureNonTx, captureRolledBackTx, explainQueries } =
      createOceanBaseExplainCapture<UserDatabase>({
        executor: obDb,
        repoToken: UserRepoToken
      });

    const cases: Array<[string, RegExp, Awaited<ReturnType<typeof captureNonTx>>]> = [
      [
        'findIdByUsername',
        /fg_users_username/i,
        await captureNonTx(() => repo.findIdByUsername({ username: targetUsername }))
      ],
      [
        'findLoginByUsername',
        /fg_users_username/i,
        await captureNonTx(() => repo.findLoginByUsername({ username: targetUsername }))
      ],
      [
        'findLoginByCredentials',
        /fg_users_username/i,
        await captureNonTx(() =>
          repo.findLoginByCredentials({
            username: targetUsername,
            password: hashUserPasswordForStorage('secret')
          })
        )
      ],
      [
        'existsByUsername',
        /fg_users_username/i,
        await captureNonTx(() => repo.existsByUsername({ username: targetUsername }))
      ],
      [
        'findAdminPage_status',
        /fg_users_status_id/i,
        await captureNonTx(() =>
          repo.findAdminPage({ statuses: [UserStatusEnum.active], offset: 0, limit: 20 })
        )
      ],
      [
        'countCreatedBefore',
        /fg_users_create_time/i,
        await captureNonTx(() =>
          repo.countCreatedBefore({ before: new Date(baseTime.getTime() + 10_000) })
        )
      ],
      [
        'anonymizeById',
        /TABLE GET|range_key\(\[users\._id\]\)/i,
        await captureRolledBackTx((tx) =>
          repo.anonymizeById({
            id: createdTarget._id,
            username: 'deleted-user',
            password: hashUserPasswordForStorage('deleted-secret'),
            tx
          })
        )
      ]
    ];

    for (const [label, expectedIndex, captured] of cases) {
      const plans = await explainQueries(captured);
      expect(plans.length, `${label} captured queries`).toBeGreaterThan(0);
      for (const entry of plans) {
        expect(entry.plan, `${label}: ${entry.sql}\n${entry.plan}`).not.toMatch(/TABLE FULL SCAN/i);
        expect(
          expectedIndex.test(entry.plan),
          `${label} query should hit ${expectedIndex}:\n${entry.sql}\n${entry.plan}`
        ).toBe(true);
      }
    }
  });
  it('roundtrips JSON quotes and backslash/!%/_ strings under NO_BACKSLASH_ESCAPES session', async () => {
    if (backend.name !== 'oceanbase') return;

    const specialUsername = 'user\\a!%_1';
    const specialContact = 'c\\a!%_1@example.com';
    const specialAvatar = '/avatar\\user/a!%_1.png';
    const specialTimezone = 'Etc\\Custom';
    const specialLanguage = 'zh\\CN';

    await runInTransaction(
      async (tx) => {
        const obDb = getOceanBaseExecutor<UserDatabase>({ tx });
        const modeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
          obDb
        );
        const originalMode = modeRow.rows[0]?.mode ?? '';
        const strictMode =
          originalMode.length > 0 ? `${originalMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES';
        let createdId = '';
        let batchId = '';
        await sql`SET SESSION sql_mode = ${strictMode}`.execute(obDb);
        try {
          const created = await repo.create({
            data: {
              username: specialUsername,
              contact: specialContact,
              avatar: specialAvatar,
              timezone: specialTimezone,
              language: specialLanguage,
              fastgpt_sem: { keyword: 's\\a"b!%_' },
              tags: [UserTagsEnum.wecom],
              meta: { isActivatedWecomLicense: true }
            },
            tx
          });
          createdId = created._id;
          expect(await repo.findIdByUsername({ username: specialUsername, tx })).toBe(created._id);

          const batchCreated = await repo.createMany({
            items: [
              {
                username: `${specialUsername}-b`,
                avatar: `${specialAvatar}-b`,
                fastgpt_sem: { shortUrlSource: 'r\\q"1' }
              }
            ],
            tx
          });
          batchId = batchCreated[0]._id;

          await repo.updateProfileById({
            id: created._id,
            data: {
              username: `${specialUsername}-u`,
              contact: `${specialContact}-u`,
              timezone: `${specialTimezone}-u`,
              language: `${specialLanguage}-u`,
              fastgpt_sem: { keyword: 's\\u"2' }
            },
            tx
          });
          await repo.updateWecomLicenseById({ id: created._id, activated: false, tx });
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(obDb);
        }

        // 恢复默认 sql_mode 后从库重读，验证原始落库字节无反斜杠翻倍
        expect(await repo.findIdByUsername({ username: `${specialUsername}-u`, tx })).toBe(
          createdId
        );
        const detail = await repo.findDetailById({ id: createdId, tx });
        expect(detail?.username).toBe(`${specialUsername}-u`);
        expect(detail?.contact).toBe(`${specialContact}-u`);
        expect(detail?.timezone).toBe(`${specialTimezone}-u`);
        expect(detail?.language).toBe(`${specialLanguage}-u`);
        expect(
          (
            await obDb
              .selectFrom(UserTableName)
              .select(['avatar'])
              .where('_id', '=', createdId)
              .executeTakeFirstOrThrow()
          ).avatar
        ).toBe(specialAvatar);
        expect((await repo.findFastgptSemById({ id: createdId, tx }))?.fastgpt_sem).toEqual({
          keyword: 's\\u"2'
        });
        expect(
          await repo.findFirstActivatedWecomLicenseIdByIds({ ids: [createdId], tx })
        ).toBeNull();

        expect(await repo.findIdByUsername({ username: `${specialUsername}-b`, tx })).toBe(batchId);
        expect(
          (
            await obDb
              .selectFrom(UserTableName)
              .select(['avatar'])
              .where('_id', '=', batchId)
              .executeTakeFirstOrThrow()
          ).avatar
        ).toBe(`${specialAvatar}-b`);
        expect((await repo.findFastgptSemById({ id: batchId, tx }))?.fastgpt_sem).toEqual({
          shortUrlSource: 'r\\q"1'
        });
      },
      { repos: [UserRepoToken] }
    );
  });
});

describe('UserRepository MongoDB explain & index upgrade', () => {
  it('hits username_1, status_1__id_-1, and createTime_-1 indexes with zero COLLSCAN and upgrades legacy indexes in-place', async () => {
    const harness = await createMongoTestHarness({
      collections: [userMongoCollection]
    });
    try {
      const repo = injectRepo(UserRepoToken);
      const model = harness.getModel(userMongoCollection);

      await repo.create({
        data: {
          username: 'indexed@example.com',
          status: UserStatusEnum.active,
          createTime: new Date('2026-12-01T00:00:00.000Z')
        }
      });

      const byUsernameExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findIdByUsername({ username: 'indexed@example.com' })
      });
      expect(byUsernameExplain.explain.usesIndex('username_1')).toBe(true);
      expect(byUsernameExplain.explain.hasCollscan).toBe(false);

      const adminStatusExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findAdminPage({
            statuses: [UserStatusEnum.active],
            offset: 0,
            limit: 10
          })
      });
      expect(adminStatusExplain.explain.usesIndex('status_1__id_-1')).toBe(true);
      expect(adminStatusExplain.explain.hasCollscan).toBe(false);
      expect(adminStatusExplain.explain.hasSort).toBe(false);

      let capturedCountFilter: Record<string, unknown> | undefined;
      const countBeforeSpy = vi.spyOn(model, 'countDocuments');
      try {
        await repo.countCreatedBefore({
          before: new Date('2026-12-02T00:00:00.000Z')
        });
        const firstArg: unknown = countBeforeSpy.mock.calls[0]?.[0];
        if (typeof firstArg === 'object' && firstArg !== null) {
          capturedCountFilter = { ...firstArg };
        }
      } finally {
        countBeforeSpy.mockRestore();
      }
      expect(capturedCountFilter).toBeDefined();
      const rawCountExplain = await model
        .find(capturedCountFilter ?? {}, { _id: 1 })
        .explain('executionStats');
      const countBeforeExplain = inspectMongoExplainResult(rawCountExplain);
      expect(countBeforeExplain.usesIndex('createTime_-1')).toBe(true);
      expect(countBeforeExplain.hasCollscan).toBe(false);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: userMongoCollection,
        legacyIndexes: [
          { key: { username: 1 }, options: { unique: true } },
          { key: { status: 1, _id: -1 } },
          { key: { createTime: -1 } }
        ]
      });

      // 校验 anonymizeById 精确 $unset 原有 8 个字段（通过原生 collection 写入未在 Schema 声明的 inviterId，防止 strict: true 写入或更新时静默剥离）
      const rawAnonId = createEntityId();
      await model.collection.insertOne({
        _id: new Types.ObjectId(rawAnonId),
        username: 'raw-anon@example.com',
        password: hashStr('raw-anon-psw'),
        status: UserStatusEnum.active,
        phonePrefix: 86,
        avatar: '/raw-avatar.png',
        contact: '13800000001',
        tags: [UserTagsEnum.wecom],
        fastgpt_sem: { visitor_id: 'raw-v1' },
        inviterId: new Types.ObjectId(),
        lastLoginTmbId: new Types.ObjectId(),
        openaiAccount: { key: 'sk-test', baseUrl: 'https://example.invalid' },
        meta: { isActivatedWecomLicense: true }
      });
      const rawBeforeAnon = await model.collection.findOne({ _id: new Types.ObjectId(rawAnonId) });
      expect(Object.hasOwn(rawBeforeAnon ?? {}, 'inviterId')).toBe(true);
      expect(
        await repo.anonymizeById({
          id: rawAnonId,
          username: 'raw-anon@example.com-abcd1234-delete',
          password: 'random-generated-password-32-chars'
        })
      ).toBe(true);
      const rawAfterAnon = await model.collection.findOne({
        _id: new Types.ObjectId(rawAnonId)
      });
      expect(rawAfterAnon).toMatchObject({
        username: 'raw-anon@example.com-abcd1234-delete',
        status: UserStatusEnum.forbidden,
        contact: ''
      });
      for (const unsetField of [
        'phonePrefix',
        'avatar',
        'meta',
        'tags',
        'fastgpt_sem',
        'inviterId',
        'lastLoginTmbId',
        'openaiAccount'
      ]) {
        expect(Object.hasOwn(rawAfterAnon ?? {}, unsetField)).toBe(false);
      }

      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections,
        datasource: 'main'
      });
      expect(syncReport.errors.filter((e) => e.collection === UserCollectionName)).toEqual([]);
      expect(
        syncReport.optionDriftWarnings.filter((w) => w.collection === UserCollectionName)
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('enforces explicit local readConcern on replica reads under majority connection while preserving tx readConcern', async () => {
    const harness = await createMongoTestHarness({
      collections: [userMongoCollection],
      connectOptions: {
        readConcern: { level: 'majority' },
        monitorCommands: true
      }
    });

    try {
      const replicaRepo = injectRepo(UserRepoToken);
      const created = await replicaRepo.create({
        data: { username: 'replica-user@example.com' }
      });

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = harness.client.connection.getClient();
      nativeClient.on('commandStarted', listener);
      const findUserQueries = () =>
        started.filter(
          (entry) => entry.commandName === 'find' && entry.command.find === UserCollectionName
        );

      try {
        started.length = 0;
        expect(
          await replicaRepo.findUsernameById({ id: created._id, useReadReplica: true })
        ).toMatchObject({ _id: created._id, username: 'replica-user@example.com' });
        const replicaCmds = findUserQueries();
        expect(replicaCmds).toHaveLength(1);
        expect(replicaCmds[0]?.command.readConcern).toEqual({ level: 'local' });
        expect(replicaCmds[0]?.command.$readPreference).toEqual({
          mode: 'secondaryPreferred'
        });

        started.length = 0;
        expect(
          await replicaRepo.findUsernameById({ id: created._id, useReadReplica: false })
        ).toMatchObject({ _id: created._id });
        const primaryCmds = findUserQueries();
        expect(primaryCmds).toHaveLength(1);
        expect(primaryCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });

        started.length = 0;
        await runInTransaction(
          async (tx) => {
            expect(
              await replicaRepo.findUsernameById({
                id: created._id,
                useReadReplica: true,
                tx
              })
            ).toMatchObject({ _id: created._id });
          },
          { repos: [UserRepoToken] }
        );
        const txCmds = findUserQueries();
        expect(txCmds).toHaveLength(1);
        expect(txCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });
        for (const txCmd of txCmds) {
          const rawReadPreference = txCmd.command.$readPreference;
          const txReadPreferenceMode =
            typeof rawReadPreference === 'object' &&
            rawReadPreference !== null &&
            'mode' in rawReadPreference
              ? rawReadPreference.mode
              : rawReadPreference;
          expect(txReadPreferenceMode).not.toBe('secondaryPreferred');
          expect([undefined, 'primary', 'primaryPreferred']).toContain(txReadPreferenceMode);
        }
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);
});

const ssoLongUsernameBackends = createContractBackends({
  mongoCollections: [userMongoCollection, teamMemberMongoCollection, userAccountMongoCollection],
  oceanBaseTables: [UserTableName, TeamMemberTableName, UserAccountTableName],
  oceanBaseDdls: [USER_OCEANBASE_DDL, TEAM_MEMBER_OCEANBASE_DDL, USER_ACCOUNT_OCEANBASE_DDL]
});

describe.each(ssoLongUsernameBackends)(
  'SSO long username end-to-end contract ($name)',
  (backend) => {
    let ctx!: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    }, 60_000);

    afterAll(async () => {
      await backend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    it('persists, reads, deduplicates with trailing-space exactness, creates member fallback name, and binds 256-char and 1024-char SSO usernames', async () => {
      const userRepo = injectRepo(UserRepoToken);
      const teamMemberRepo = injectRepo(TeamMemberRepoToken);
      const userAccountRepo = injectRepo(UserAccountRepoToken);
      const teamId = createEntityId();

      const username256 = `sso256-${'a'.repeat(249)}`;
      const username256WithSpace = `${username256} `;
      const username1024 = `sso1024-${'b'.repeat(1016)}`;
      expect(username256.length).toBe(256);
      expect(username1024.length).toBe(1024);

      const createdUsers = await userRepo.createMany({
        items: [
          { username: username256 },
          { username: username256WithSpace },
          { username: username1024 }
        ]
      });
      expect(createdUsers.map((u) => u.username)).toEqual([
        username256,
        username256WithSpace,
        username1024
      ]);

      const [u256, u256Space, u1024] = createdUsers;
      expect((await userRepo.findDetailById({ id: u256._id }))?.username).toBe(username256);
      expect(await userRepo.findIdByUsername({ username: username256 })).toBe(u256._id);
      expect(await userRepo.findIdByUsername({ username: username256WithSpace })).toBe(
        u256Space._id
      );
      expect(await userRepo.existsByUsername({ username: username1024 })).toBe(true);
      expect(await userRepo.existsByUsername({ username: `${username1024} ` })).toBe(false);

      const idMap = await userRepo.findUserIdMapByUsernames({
        usernames: [username256, username256WithSpace, username1024]
      });
      expect(idMap.get(u256._id)).toBe(username256);
      expect(idMap.get(u256Space._id)).toBe(username256WithSpace);
      expect(idMap.get(u1024._id)).toBe(username1024);

      const matchedList = await userRepo.listUsernamesByUsernames({
        usernames: [username256, username1024]
      });
      expect(matchedList.map((u) => u.username).sort()).toEqual([username1024, username256]);

      await expect(userRepo.create({ data: { username: username256 } })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof DbUniqueConflictError && error.constraint === 'username'
      );
      await expect(userRepo.create({ data: { username: username1024 } })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof DbUniqueConflictError && error.constraint === 'username'
      );

      // 同步建号未下发有效成员名时回落为长 username 写入 team_members.name
      const createdMembers = await teamMemberRepo.createMany({
        items: [
          {
            teamId,
            userId: u256._id,
            name: username256,
            nameSortKey: '0:sso256',
            isSetMemberName: false,
            status: TeamMemberStatusEnum.active
          },
          {
            teamId,
            userId: u1024._id,
            name: username1024,
            nameSortKey: '0:sso1024',
            isSetMemberName: false,
            status: TeamMemberStatusEnum.active
          }
        ]
      });
      expect(createdMembers.map((m) => m.name)).toEqual([username256, username1024]);
      expect(
        (await teamMemberRepo.findByTeamAndId({ teamId, id: createdMembers[1]._id }))?.name
      ).toBe(username1024);

      // 批量绑定外部账号
      const bindResult = await userAccountRepo.bulkBind({
        items: [
          {
            userId: u256._id,
            type: 'sso',
            externalId: username256,
            rawUsername: username256
          },
          {
            userId: u1024._id,
            type: 'sso',
            externalId: username1024,
            rawUsername: username1024
          }
        ]
      });
      expect(bindResult).toEqual({ boundCount: 2, existingCount: 0 });
      expect(
        (await userAccountRepo.findByIdentity({ type: 'sso', externalId: username1024 }))?.userId
      ).toBe(u1024._id);
      const foundBindings = await userAccountRepo.findByIdentities({
        type: 'sso',
        externalIds: [username256, username1024]
      });
      expect(foundBindings.map((b) => b.externalId).sort()).toEqual([username1024, username256]);
    });
  }
);
