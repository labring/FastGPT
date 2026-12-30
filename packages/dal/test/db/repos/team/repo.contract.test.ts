import { sql } from 'kysely';
import { type Model, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import {
  TeamInformTargetReadSchema,
  type TeamRepository
} from '@fastgpt/dal/db/repos/team/repo.type';
import {
  closeDbRuntime,
  configureDbRuntime,
  DbRuntime,
  getDbRuntime
} from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  TeamCollectionName,
  teamMongoCollection,
  type TeamMongoDoc
} from '../../../../db/repos/team/mongo/schema';
import { OceanBaseTeamRepository } from '../../../../db/repos/team/oceanbase/repo';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import {
  TEAM_OCEANBASE_DDL,
  TeamTableName,
  type TeamDatabase
} from '../../../../db/repos/team/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [teamMongoCollection],
  oceanBaseTables: [TeamTableName],
  oceanBaseDdls: [TEAM_OCEANBASE_DDL]
});

describe.each(backends)('TeamRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: TeamRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(TeamRepoToken);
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

  describe.skipIf(backend.dialect !== 'mongo')('notification account backfill', () => {
    const notificationAccount = 'owner@example.com';

    it.each([
      { initial: null, expected: notificationAccount, changed: true },
      { initial: '', expected: '', changed: false }
    ])('handles a stored value of $initial', async ({ initial, expected, changed }) => {
      const ownerId = createEntityId();
      const id = createEntityId();
      await ctx.insertRawRow({
        table: TeamCollectionName,
        row: {
          _id: new Types.ObjectId(id),
          ownerId: new Types.ObjectId(ownerId),
          name: 'Team',
          notificationAccount: initial
        }
      });
      expect(
        await repo.setNotificationAccountIfEmptyByOwner({ ownerId, notificationAccount })
      ).toBe(changed);
      expect((await repo.findInformTargetById({ id }))?.notificationAccount).toBe(expected);
    });

    it('preserves an unbind between reading and updating the team', async () => {
      const ownerId = createEntityId();
      const team = await repo.create({ data: { name: 'Team', ownerId } });
      const { collection } = getDbRuntime().bindMongoModel<TeamMongoDoc, Model<TeamMongoDoc>>(
        teamMongoCollection
      );
      const updateOne = collection.updateOne.bind(collection);
      // 只控制写入顺序，解绑和补填都在真实 Mongo 上执行。
      vi.spyOn(collection, 'updateOne').mockImplementationOnce(async (filter, update, options) => {
        await repo.updateNotificationAccountById({ id: team._id, notificationAccount: '' });
        return updateOne(filter, update, options);
      });

      expect(
        await repo.setNotificationAccountIfEmptyByOwner({ ownerId, notificationAccount })
      ).toBe(false);
      expect((await repo.findInformTargetById({ id: team._id }))?.notificationAccount).toBe('');
    });
  });

  it('handles create, full reads, narrow projections, missing/dirty tolerance, and meta.wecom.corpId sparse uniqueness', async () => {
    const teamId = createEntityId();
    const ownerId = createEntityId();
    const createdAt = new Date('2026-03-01T10:00:00.000Z');

    const created = await repo.create({
      data: {
        _id: teamId.toUpperCase(),
        name: 'Alpha [Prod] Team',
        ownerId: ownerId.toUpperCase(),
        avatar: '/alpha-avatar.png',
        createTime: createdAt,
        balance: 2500,
        openaiAccount: {
          key: 'sk-alpha',
          baseUrl: 'https://api.example.invalid/v1'
        },
        externalWorkflowVariables: { ENV: 'prod', TOKEN: 'secret' },
        notificationAccount: 'notify@example.com',
        meta: {
          wecom: {
            corpId: 'ww-corp-alpha',
            permanentCode: 'perm-alpha',
            licenseCapacity: 5
          },
          customFlag: true
        }
      }
    });

    expect(created).toMatchObject({
      _id: teamId,
      name: 'Alpha [Prod] Team',
      ownerId,
      avatar: '/alpha-avatar.png',
      createTime: createdAt,
      balance: 2500,
      openaiAccount: { key: 'sk-alpha', baseUrl: 'https://api.example.invalid/v1' },
      externalWorkflowVariables: { ENV: 'prod', TOKEN: 'secret' },
      notificationAccount: 'notify@example.com',
      meta: {
        wecom: {
          corpId: 'ww-corp-alpha',
          permanentCode: 'perm-alpha',
          licenseCapacity: 5
        },
        customFlag: true
      }
    });

    // 多条缺少 meta.wecom.corpId 的团队可并存，且省略 / 空 {} externalWorkflowVariables 保持省略；
    // 显式 null 与非空重复 corpId 均映射为 DbUniqueConflictError(meta.wecom.corpId)
    const noWecomTeamA = await repo.create({
      data: { name: 'Plain Team A', ownerId }
    });
    const noWecomTeamB = await repo.create({
      data: { name: 'Plain Team B', ownerId, externalWorkflowVariables: {} }
    });
    expect(noWecomTeamA._id).not.toBe(noWecomTeamB._id);
    expect(Object.hasOwn(noWecomTeamA, 'externalWorkflowVariables')).toBe(false);
    expect(Object.hasOwn(noWecomTeamB, 'externalWorkflowVariables')).toBe(false);
    expect(
      Object.hasOwn((await repo.findById({ id: noWecomTeamA._id }))!, 'externalWorkflowVariables')
    ).toBe(false);

    await expect(
      repo.create({
        data: {
          name: 'Dup Corp Team',
          ownerId,
          meta: { wecom: { corpId: 'ww-corp-alpha' } }
        }
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DbUniqueConflictError && err.constraint === 'meta.wecom.corpId'
    );

    const nullCorpTeam = await repo.create({
      data: {
        name: 'Null Corp Team',
        ownerId,
        meta: { wecom: { corpId: null } }
      }
    });
    await expect(
      repo.create({
        data: {
          name: 'Dup Null Corp Team',
          ownerId,
          meta: { wecom: { corpId: null } }
        }
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DbUniqueConflictError && err.constraint === 'meta.wecom.corpId'
    );

    // 清理后释放显式 null 唯一键哨兵
    expect(await repo.clearSensitiveFieldsById({ id: nullCorpTeam._id })).toBe(true);
    const reacquiredNullCorpTeam = await repo.create({
      data: {
        name: 'Reacquired Null Corp Team',
        ownerId,
        meta: { wecom: { corpId: null } }
      }
    });
    expect(reacquiredNullCorpTeam._id).not.toBe(nullCorpTeam._id);

    // 尾空格区分（免疫 utf8mb4_bin PAD SPACE 误撞）
    const corpTrim = await repo.create({
      data: { name: 'Corp Trim', ownerId, meta: { wecom: { corpId: 'ww-corp-space' } } }
    });
    const corpTrailSpace = await repo.create({
      data: { name: 'Corp Trail Space', ownerId, meta: { wecom: { corpId: 'ww-corp-space ' } } }
    });
    expect(corpTrim._id).not.toBe(corpTrailSpace._id);
    expect((await repo.findByWecomCorpId({ corpId: 'ww-corp-space' }))?._id).toBe(corpTrim._id);
    expect((await repo.findByWecomCorpId({ corpId: 'ww-corp-space ' }))?._id).toBe(
      corpTrailSpace._id
    );

    expect(await repo.existsById({ id: teamId.toUpperCase() })).toBe(true);
    expect(await repo.existsById({ id: createEntityId() })).toBe(false);
    expect(await repo.existsById({ id: 'invalid-id' })).toBe(false);

    expect(await repo.existsActiveById({ id: teamId.toUpperCase() })).toBe(true);
    expect(await repo.existsActiveById({ id: 'invalid-id' })).toBe(false);

    expect(await repo.findById({ id: teamId })).toMatchObject({
      _id: teamId,
      name: 'Alpha [Prod] Team'
    });
    expect(await repo.findById({ id: 'invalid-id' })).toBeNull();

    expect(await repo.findByIdAndOwner({ id: teamId, ownerId })).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team',
      ownerId
    });
    expect(await repo.findByIdAndOwner({ id: teamId, ownerId: createEntityId() })).toBeNull();
    expect(await repo.findByIdAndOwner({ id: 'bad', ownerId })).toBeNull();

    expect(await repo.findByWecomCorpId({ corpId: 'ww-corp-alpha' })).toMatchObject({
      _id: teamId
    });
    expect(await repo.findByWecomCorpId({ corpId: '' })).toBeNull();
    expect(await repo.findByWecomCorpId({ corpId: 'missing-corp' })).toBeNull();

    expect(await repo.findNameById({ id: teamId })).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team'
    });
    expect(await repo.findActiveNameById({ id: teamId })).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team'
    });
    expect(await repo.findOwnerById({ id: teamId })).toEqual({ _id: teamId, ownerId });
    expect(await repo.findOwnerNameById({ id: teamId })).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team',
      ownerId
    });
    expect(await repo.findBasicDisplayById({ id: teamId })).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team',
      avatar: '/alpha-avatar.png',
      ownerId
    });
    expect(await repo.findActiveBasicDisplayById({ id: teamId })).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team',
      avatar: '/alpha-avatar.png',
      ownerId
    });
    expect(await repo.findExternalProviderById({ id: teamId })).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team',
      openaiAccount: { key: 'sk-alpha', baseUrl: 'https://api.example.invalid/v1' },
      externalWorkflowVariables: { ENV: 'prod', TOKEN: 'secret' }
    });
    expect(await repo.findInformTargetById({ id: teamId })).toEqual({
      _id: teamId,
      ownerId,
      name: 'Alpha [Prod] Team',
      notificationAccount: 'notify@example.com'
    });
    expect(await repo.findActiveInformTargetById({ id: teamId })).toEqual({
      _id: teamId,
      ownerId,
      name: 'Alpha [Prod] Team',
      notificationAccount: 'notify@example.com'
    });

    // findActiveSelectorByIdExcludingOwner 排除 ownerId 与软删团队并转义正则字符
    const otherOwnerId = createEntityId();
    expect(
      await repo.findActiveSelectorByIdExcludingOwner({
        id: teamId,
        excludeOwnerId: ownerId
      })
    ).toBeNull();
    expect(
      await repo.findActiveSelectorByIdExcludingOwner({
        id: teamId,
        excludeOwnerId: otherOwnerId,
        searchKey: '[Prod]'
      })
    ).toEqual({
      _id: teamId,
      name: 'Alpha [Prod] Team',
      avatar: '/alpha-avatar.png'
    });
    expect(
      await repo.findActiveSelectorByIdExcludingOwner({
        id: 'invalid',
        excludeOwnerId: otherOwnerId
      })
    ).toBeNull();

    // 软删除团队对 active 窄读可见性隔离与非 active 读取保留
    const deletedTeam = await repo.create({
      data: {
        name: 'Soft Deleted Team',
        ownerId,
        deleteTime: new Date('2026-04-01T00:00:00.000Z')
      }
    });
    expect(await repo.findById({ id: deletedTeam._id })).not.toBeNull();
    expect(await repo.existsById({ id: deletedTeam._id })).toBe(true);
    expect(await repo.existsActiveById({ id: deletedTeam._id })).toBe(false);
    expect(await repo.findNameById({ id: deletedTeam._id })).toEqual({
      _id: deletedTeam._id,
      name: 'Soft Deleted Team'
    });
    expect(await repo.findActiveNameById({ id: deletedTeam._id })).toBeNull();
    expect(await repo.findActiveBasicDisplayById({ id: deletedTeam._id })).toBeNull();
    expect(await repo.findActiveInformTargetById({ id: deletedTeam._id })).toBeNull();
    expect(
      await repo.findActiveSelectorByIdExcludingOwner({
        id: deletedTeam._id,
        excludeOwnerId: otherOwnerId
      })
    ).toBeNull();

    // 已软删除且包含脏数据的团队：existsById 仅查主键仍返回 true（不因脏字段阻断删除），findById 仍走完整读校验
    const corruptedDeletedTeamId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamCollectionName,
            row: {
              _id: new Types.ObjectId(corruptedDeletedTeamId),
              name: 'Corrupted Deleted Team',
              ownerId: new Types.ObjectId(ownerId),
              balance: '1200',
              deleteTime: new Date('2026-04-02T00:00:00.000Z')
            }
          }
        : {
            table: TeamTableName,
            row: {
              _id: corruptedDeletedTeamId,
              name: null,
              owner_id: ownerId,
              balance: 1200,
              wecom_corp_id_uk: `missing:${corruptedDeletedTeamId}`,
              delete_time: new Date('2026-04-02T00:00:00.000Z')
            }
          }
    );
    expect(await repo.existsById({ id: corruptedDeletedTeamId })).toBe(true);
    expect(await repo.existsActiveById({ id: corruptedDeletedTeamId })).toBe(false);
    await expect(repo.findById({ id: corruptedDeletedTeamId })).rejects.toThrow(
      DbRecordCorruptedError
    );

    // 审计窄读对历史非字符串/空值 name / avatar 独立回退为 undefined，不丢行
    const dirtyTeamId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamCollectionName,
            row: {
              _id: new Types.ObjectId(dirtyTeamId),
              name: 12345,
              avatar: { url: 'invalid' },
              ownerId: new Types.ObjectId(ownerId),
              openaiAccount: { key: 'sk-dirty', baseUrl: 'https://dirty.example.invalid/v1' },
              externalWorkflowVariables: { ENV: 'dirty' }
            }
          }
        : {
            table: TeamTableName,
            row: {
              _id: dirtyTeamId,
              name: null,
              avatar: null,
              owner_id: ownerId,
              openai_account: JSON.stringify({
                key: 'sk-dirty',
                baseUrl: 'https://dirty.example.invalid/v1'
              }),
              external_workflow_variables: JSON.stringify({ ENV: 'dirty' }),
              wecom_corp_id_uk: `missing:${dirtyTeamId}`
            }
          }
    );
    expect(await repo.findAuditDisplayById({ id: dirtyTeamId })).toEqual({
      _id: dirtyTeamId,
      name: undefined,
      avatar: undefined
    });

    // findExternalProviderById 对缺失及非字符串 name 的历史团队将 name 归约为 undefined，不抛错阻断运行
    const missingNameProviderTeamId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamCollectionName,
            row: {
              _id: new Types.ObjectId(missingNameProviderTeamId),
              ownerId: new Types.ObjectId(ownerId),
              openaiAccount: {
                key: 'sk-missing-name',
                baseUrl: 'https://missing-name.example.invalid/v1'
              },
              externalWorkflowVariables: { ENV: 'legacy' }
            }
          }
        : {
            table: TeamTableName,
            row: {
              _id: missingNameProviderTeamId,
              name: null,
              owner_id: ownerId,
              openai_account: JSON.stringify({
                key: 'sk-missing-name',
                baseUrl: 'https://missing-name.example.invalid/v1'
              }),
              external_workflow_variables: JSON.stringify({ ENV: 'legacy' }),
              wecom_corp_id_uk: `missing:${missingNameProviderTeamId}`
            }
          }
    );
    expect(await repo.findExternalProviderById({ id: missingNameProviderTeamId })).toEqual({
      _id: missingNameProviderTeamId,
      name: undefined,
      openaiAccount: {
        key: 'sk-missing-name',
        baseUrl: 'https://missing-name.example.invalid/v1'
      },
      externalWorkflowVariables: { ENV: 'legacy' }
    });
    expect(await repo.findExternalProviderById({ id: dirtyTeamId })).toEqual({
      _id: dirtyTeamId,
      name: undefined,
      openaiAccount: { key: 'sk-dirty', baseUrl: 'https://dirty.example.invalid/v1' },
      externalWorkflowVariables: { ENV: 'dirty' }
    });

    // 历史显式 notificationAccount: null 与字段缺省 undefined 的三态语义仅保留 Mongo 单侧；
    // OceanBase 按方案 A 两态语义统一将 SQL NULL 归约为 undefined。
    const omittedNotifyTeamId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamCollectionName,
            row: {
              _id: new Types.ObjectId(omittedNotifyTeamId),
              name: 'Omitted Notify Team',
              ownerId: new Types.ObjectId(ownerId)
            }
          }
        : {
            table: TeamTableName,
            row: {
              _id: omittedNotifyTeamId,
              name: 'Omitted Notify Team',
              owner_id: ownerId,
              notification_account: null,
              wecom_corp_id_uk: `missing:${omittedNotifyTeamId}`
            }
          }
    );
    expect((await repo.findById({ id: omittedNotifyTeamId }))?.notificationAccount).toBeUndefined();
    expect(
      (await repo.findInformTargetById({ id: omittedNotifyTeamId }))?.notificationAccount
    ).toBeUndefined();

    if (ctx.dialect === 'mongo') {
      const nullNotifyTeamId = createEntityId();
      await ctx.insertRawRow({
        table: TeamCollectionName,
        row: {
          _id: new Types.ObjectId(nullNotifyTeamId),
          name: 'Null Notify Team',
          ownerId: new Types.ObjectId(ownerId),
          notificationAccount: null
        }
      });
      expect((await repo.findById({ id: nullNotifyTeamId }))?.notificationAccount).toBeNull();
      expect(
        (await repo.findInformTargetById({ id: nullNotifyTeamId }))?.notificationAccount
      ).toBeNull();
    }
  });

  it('supports owner queries, keyset scan, chunked batch reads, and admin pagination', async () => {
    const ownerId = createEntityId();
    const otherOwnerId = createEntityId();
    const t1 = new Types.ObjectId('000000000000000000000010').toHexString();
    const t2 = new Types.ObjectId('000000000000000000000020').toHexString();
    const t3 = new Types.ObjectId('000000000000000000000030').toHexString();
    const tDeleted = new Types.ObjectId('000000000000000000000040').toHexString();

    // createTime 与 _id 刻意反序，分别验证 sortBy='createTime' 与 sortBy='_id'
    await repo.create({
      data: {
        _id: t1,
        name: 'T1 Latest Time Lowest Id',
        ownerId,
        createTime: new Date('2026-06-03T00:00:00.000Z')
      }
    });
    await repo.create({
      data: {
        _id: t2,
        name: 'T2 Earliest Time [Match]',
        ownerId,
        createTime: new Date('2026-06-01T00:00:00.000Z')
      }
    });
    await repo.create({
      data: {
        _id: t3,
        name: 'T3 Middle Time [Match]',
        ownerId,
        createTime: new Date('2026-06-02T00:00:00.000Z')
      }
    });
    await repo.create({
      data: {
        _id: tDeleted,
        name: 'T4 Deleted',
        ownerId,
        deleteTime: new Date('2026-06-05T00:00:00.000Z')
      }
    });
    const otherTeam = await repo.create({
      data: { name: 'Other Owner Team', ownerId: otherOwnerId }
    });

    expect(await repo.findOldestActiveIdByOwner({ ownerId, sortBy: 'createTime' })).toBe(t2);
    expect(
      await repo.findOldestActiveIdByOwner({ ownerId, excludeTeamId: t2, sortBy: 'createTime' })
    ).toBe(t3);
    expect(await repo.findOldestActiveIdByOwner({ ownerId, sortBy: '_id' })).toBe(t1);
    expect(
      await repo.findOldestActiveIdByOwner({ ownerId, excludeTeamId: t1, sortBy: '_id' })
    ).toBe(t2);
    expect(await repo.findOldestActiveIdByOwner({ ownerId: 'bad-id' })).toBeNull();
    expect(await repo.findOldestActiveIdByOwner({ ownerId, excludeTeamId: 'bad-id' })).toBeNull();

    expect((await repo.findOldestByOwner({ ownerId }))?._id).toBe(t2);
    expect(await repo.findOldestByOwner({ ownerId: 'bad-id' })).toBeNull();

    expect(await repo.countActive({})).toBe(4);
    expect(await repo.countActive({ searchKey: '[Match]' })).toBe(2);
    expect(await repo.countActiveByOwner({ ownerId })).toBe(3);
    expect(await repo.countActiveByOwner({ ownerId: 'bad-id' })).toBe(0);

    const ownerIds = await repo.listIdsByOwner({ ownerId });
    expect(new Set(ownerIds)).toEqual(new Set([t1, t2, t3, tDeleted]));
    expect(await repo.listIdsByOwner({ ownerId: 'bad-id' })).toEqual([]);

    // Mongo BSON 脏 deleteTime（非 Date 类型）不得在 listIdsByOwner 的 parseList 阶段被静默丢弃，确保注销删队重试全量投递
    if (ctx.dialect === 'mongo') {
      const dirtyDeleteTimeOwnerId = createEntityId();
      const dirtyDeleteStrId = createEntityId();
      const dirtyDeleteNumId = createEntityId();
      await ctx.insertRawRow({
        table: TeamCollectionName,
        row: {
          _id: new Types.ObjectId(dirtyDeleteStrId),
          name: 'Dirty String DeleteTime Team',
          ownerId: new Types.ObjectId(dirtyDeleteTimeOwnerId),
          deleteTime: '2026-06-05T00:00:00.000Z'
        }
      });
      await ctx.insertRawRow({
        table: TeamCollectionName,
        row: {
          _id: new Types.ObjectId(dirtyDeleteNumId),
          name: 'Dirty Number DeleteTime Team',
          ownerId: new Types.ObjectId(dirtyDeleteTimeOwnerId),
          deleteTime: 1749081600000
        }
      });
      expect(new Set(await repo.listIdsByOwner({ ownerId: dirtyDeleteTimeOwnerId }))).toEqual(
        new Set([dirtyDeleteStrId, dirtyDeleteNumId])
      );
    }

    const activeOwnerNames = await repo.listActiveNamesByOwner({ ownerId });
    expect(activeOwnerNames.map((item) => item._id).sort()).toEqual([t1, t2, t3]);
    expect(await repo.listActiveNamesByOwner({ ownerId: 'bad-id' })).toEqual([]);

    // 游标范围扫描（模型下架通知扫描上界 + keyset 分页）
    expect(await repo.findLatestActiveId()).toBe(otherTeam._id);
    const upperTeamId = t3;
    const page1 = await repo.listActiveInformTargetsByIdRange({
      cursorTeamId: null,
      upperTeamId,
      limit: 2
    });
    expect(page1.items.map((t) => t._id)).toEqual([t1, t2]);
    expect(page1.nextCursor).toBe(t2);
    const page2 = await repo.listActiveInformTargetsByIdRange({
      cursorTeamId: page1.nextCursor,
      upperTeamId,
      limit: 2
    });
    expect(page2.items.map((t) => t._id)).toEqual([t3]);
    expect(page2.nextCursor).toBe(t3);
    expect(
      await repo.listActiveInformTargetsByIdRange({
        cursorTeamId: page2.nextCursor,
        upperTeamId,
        limit: 2
      })
    ).toEqual({ items: [], nextCursor: null });
    expect(
      await repo.listActiveInformTargetsByIdRange({
        cursorTeamId: 'bad-cursor',
        upperTeamId,
        limit: 10
      })
    ).toEqual({ items: [], nextCursor: null });
    expect(
      await repo.listActiveInformTargetsByIdRange({
        cursorTeamId: null,
        upperTeamId: 'bad-upper',
        limit: 10
      })
    ).toEqual({ items: [], nextCursor: null });

    // 超过 DEFAULT_MONGO_INSERT_CHUNK_SIZE (500) 的分片批量查询 + 脏展示行容错
    const bulkIds = Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5 }, (_, index) =>
      new Types.ObjectId((0x1000 + index).toString(16).padStart(24, '0')).toHexString()
    );
    const bulkBatchSize = 50;
    for (let start = 0; start < bulkIds.length; start += bulkBatchSize) {
      const chunk = bulkIds.slice(start, start + bulkBatchSize);
      await Promise.all(
        chunk.map((id, offsetIdx) => {
          const index = start + offsetIdx;
          return ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: TeamCollectionName,
                  row: {
                    _id: new Types.ObjectId(id),
                    name: index === 502 ? { broken: true } : `Bulk Team ${index}`,
                    avatar: index === 502 ? 404 : undefined,
                    ownerId: new Types.ObjectId(ownerId)
                  }
                }
              : {
                  table: TeamTableName,
                  row: {
                    _id: id,
                    name: index === 502 ? null : `Bulk Team ${index}`,
                    avatar: null,
                    owner_id: ownerId,
                    wecom_corp_id_uk: `missing:${id}`
                  }
                }
          );
        })
      );
    }
    const auditBatch = await repo.listAuditDisplaysByIds({
      ids: [...bulkIds, 'invalid-id', bulkIds[0].toUpperCase()]
    });
    expect(auditBatch).toHaveLength(bulkIds.length);
    expect(auditBatch.find((item) => item._id === bulkIds[502])).toEqual({
      _id: bulkIds[502],
      name: undefined,
      avatar: undefined
    });

    // 窄读与全量批量查询（含 deleted 过滤与大小写去重）
    const mixedIds = [t1.toUpperCase(), t1, tDeleted, 'invalid'];
    expect((await repo.listByIds({ ids: mixedIds })).map((d) => d._id).sort()).toEqual([
      t1,
      tDeleted
    ]);
    expect((await repo.listNamesByIds({ ids: mixedIds })).map((d) => d._id).sort()).toEqual([
      t1,
      tDeleted
    ]);
    expect((await repo.listActiveNamesByIds({ ids: mixedIds })).map((d) => d._id)).toEqual([t1]);
    expect(await repo.listActiveIdsByIds({ ids: mixedIds })).toEqual([t1]);
    expect(await repo.listOwnersByIds({ ids: [t1, tDeleted] })).toEqual([
      { _id: t1, ownerId },
      { _id: tDeleted, ownerId }
    ]);
    expect(await repo.listOwnerNamesByIds({ ids: [t1] })).toEqual([
      { _id: t1, name: 'T1 Latest Time Lowest Id', ownerId }
    ]);

    // findAdminPage：空字符串 teamId 视为未传，非法 teamId 返回空页，teamName 转义正则
    const emptyTeamIdPage = await repo.findAdminPage({
      teamId: '',
      teamName: '[Match]',
      offset: 0,
      limit: 1
    });
    expect(emptyTeamIdPage.total).toBe(2);
    expect(emptyTeamIdPage.list.map((d) => d._id)).toEqual([t3]);
    expect(
      await repo.findAdminPage({
        teamId: 'not-an-object-id',
        offset: 0,
        limit: 10
      })
    ).toEqual({ list: [], total: 0 });
    const byExactId = await repo.findAdminPage({
      teamId: t2.toUpperCase(),
      offset: 0,
      limit: 10
    });
    expect(byExactId.total).toBe(1);
    expect(byExactId.list[0]?._id).toBe(t2);

    // 无过滤 findAdminPage 同 createTime 跨页翻页：严格按 _id DESC 稳定排序且各页 total 一致
    const baselinePage = await repo.findAdminPage({ offset: 0, limit: 1 });
    const sharedCreateTime = new Date('2030-01-01T00:00:00.000Z');
    const tieIdLow = new Types.ObjectId('f00000000000000000000001').toHexString();
    const tieIdMid = new Types.ObjectId('f00000000000000000000002').toHexString();
    const tieIdHigh = new Types.ObjectId('f00000000000000000000003').toHexString();
    await repo.create({
      data: { _id: tieIdMid, name: 'Tie Mid', ownerId, createTime: sharedCreateTime }
    });
    await repo.create({
      data: { _id: tieIdLow, name: 'Tie Low', ownerId, createTime: sharedCreateTime }
    });
    await repo.create({
      data: { _id: tieIdHigh, name: 'Tie High', ownerId, createTime: sharedCreateTime }
    });
    const expectedTotal = baselinePage.total + 3;
    const prevTopId = baselinePage.list[0]?._id;
    const tiePage1 = await repo.findAdminPage({ offset: 0, limit: 2 });
    const tiePage2 = await repo.findAdminPage({ offset: 2, limit: 2 });
    const tiePageShift = await repo.findAdminPage({ offset: 1, limit: 2 });
    expect(tiePage1.total).toBe(expectedTotal);
    expect(tiePage2.total).toBe(expectedTotal);
    expect(tiePageShift.total).toBe(expectedTotal);
    expect(tiePage1.list.map((d) => d._id)).toEqual([tieIdHigh, tieIdMid]);
    expect(tiePageShift.list.map((d) => d._id)).toEqual([tieIdMid, tieIdLow]);
    expect(tiePage2.list.map((d) => d._id)).toEqual(
      prevTopId !== undefined ? [tieIdLow, prevTopId] : [tieIdLow]
    );
  }, 60_000);

  it('handles atomic updates, settings $unset/previousAvatar, TTL rate-limits, and tx commit/rollback', async () => {
    const ownerId = createEntityId();
    const newOwnerId = createEntityId();
    const team = await repo.create({
      data: {
        name: 'Mutable Team',
        ownerId,
        avatar: '/before-avatar.png',
        balance: 100
      }
    });

    // updateProfileById 与空补丁语义
    expect(await repo.updateProfileById({ id: team._id, data: {} })).toBe(true);
    expect(await repo.updateProfileById({ id: 'invalid', data: { name: 'X' } })).toBe(false);
    expect(
      await repo.updateProfileById({
        id: team._id,
        data: { name: 'Renamed Team', avatar: '/mid-avatar.png' }
      })
    ).toBe(true);

    // updateSettingsAndReturnPreviousAvatarById：写入与 $unset，并返回更新前旧头像
    // 父对象缺失时删除不存在的 key（null / ''）必须保持 undefined，不物化空对象 {}
    const noVarsTeam = await repo.create({
      data: { name: 'No Vars Team', ownerId }
    });
    expect(
      (await repo.findById({ id: noVarsTeam._id }))?.externalWorkflowVariables
    ).toBeUndefined();
    await repo.updateSettingsAndReturnPreviousAvatarById({
      id: noVarsTeam._id,
      data: { externalWorkflowVariable: { key: 'nonexistent', value: null } }
    });
    expect(
      (await repo.findById({ id: noVarsTeam._id }))?.externalWorkflowVariables
    ).toBeUndefined();
    await repo.updateSettingsAndReturnPreviousAvatarById({
      id: noVarsTeam._id,
      data: { externalWorkflowVariable: { key: 'nonexistent', value: '' } }
    });
    expect(
      (await repo.findById({ id: noVarsTeam._id }))?.externalWorkflowVariables
    ).toBeUndefined();

    const setSettingsRes = await repo.updateSettingsAndReturnPreviousAvatarById({
      id: team._id,
      data: {
        avatar: '/after-avatar.png',
        openaiAccount: { key: 'sk-team', baseUrl: 'https://openai.example.invalid' },
        externalWorkflowVariable: { key: 'API_HOST', value: 'https://wf.example.invalid' }
      }
    });
    expect(setSettingsRes).toEqual({ previousAvatar: '/mid-avatar.png' });

    const afterSet = await repo.findById({ id: team._id });
    expect(afterSet?.avatar).toBe('/after-avatar.png');
    expect(afterSet?.openaiAccount).toEqual({
      key: 'sk-team',
      baseUrl: 'https://openai.example.invalid'
    });
    expect(afterSet?.externalWorkflowVariables).toEqual({
      API_HOST: 'https://wf.example.invalid'
    });

    await repo.updateSettingsAndReturnPreviousAvatarById({
      id: team._id,
      data: {
        openaiAccount: { key: '' },
        externalWorkflowVariable: { key: 'API_HOST', value: null }
      }
    });
    const afterUnset = await repo.findById({ id: team._id });
    expect(afterUnset?.openaiAccount).toBeUndefined();
    expect(afterUnset?.externalWorkflowVariables).toEqual({});
    expect(
      await repo.updateSettingsAndReturnPreviousAvatarById({ id: 'bad', data: { name: 'Noop' } })
    ).toBeNull();

    // setNotificationAccountIfEmptyByOwner & updateNotificationAccountById
    expect(
      await repo.setNotificationAccountIfEmptyByOwner({
        ownerId: 'invalid',
        notificationAccount: 'ignored@example.com'
      })
    ).toBe(false);
    expect(
      await repo.setNotificationAccountIfEmptyByOwner({
        ownerId,
        notificationAccount: 'first@example.com'
      })
    ).toBe(true);
    expect(
      await repo.setNotificationAccountIfEmptyByOwner({
        ownerId,
        notificationAccount: 'second@example.com'
      })
    ).toBe(false);
    expect(
      await repo.updateNotificationAccountById({
        id: team._id,
        notificationAccount: 'updated@example.com'
      })
    ).toEqual({ _id: team._id, ownerId });
    expect((await repo.findById({ id: team._id }))?.notificationAccount).toBe(
      'updated@example.com'
    );

    // 余额与企微授权容量原子更新
    expect(await repo.setBalanceById({ id: team._id, balance: 500 })).toBe(true);
    expect(await repo.incrementBalanceById({ id: team._id, amount: -120 })).toBe(true);
    expect(await repo.updateWecomPermanentCodeById({ id: team._id, permanentCode: 'perm-1' })).toBe(
      true
    );
    expect(await repo.incrementWecomLicenseCapacityById({ id: team._id, delta: 3 })).toBe(true);
    expect(await repo.reserveWecomLicensePendingCapacityById({ id: team._id, delta: 10 })).toBe(
      true
    );
    expect(await repo.findById({ id: team._id })).toMatchObject({
      balance: 380,
      meta: { wecom: { permanentCode: 'perm-1', licenseCapacity: 3, licensePendingCapacity: 10 } }
    });
    expect(
      await repo.incrementWecomLicenseCapacityById({
        id: team._id,
        delta: 6,
        releasePendingDelta: 6
      })
    ).toBe(true);
    expect(await repo.findById({ id: team._id })).toMatchObject({
      meta: { wecom: { permanentCode: 'perm-1', licenseCapacity: 9, licensePendingCapacity: 4 } }
    });
    // 释放超出在途余量时下限归零，不产生负数并保留兄弟字段
    expect(await repo.releaseWecomLicensePendingCapacityById({ id: team._id, delta: 10 })).toBe(
      true
    );
    expect(await repo.findById({ id: team._id })).toMatchObject({
      meta: { wecom: { permanentCode: 'perm-1', licenseCapacity: 9, licensePendingCapacity: 0 } }
    });

    // 原子领取正余额：命中返回清零前余额，非正余额/无效 ID 返回 null，事务回滚恢复余额
    expect(await repo.claimPositiveBalanceToZero({ id: team._id })).toBe(380);
    expect((await repo.findById({ id: team._id }))?.balance).toBe(0);
    expect(await repo.claimPositiveBalanceToZero({ id: team._id })).toBeNull();
    expect(await repo.setBalanceById({ id: team._id, balance: -10 })).toBe(true);
    expect(await repo.claimPositiveBalanceToZero({ id: team._id })).toBeNull();
    expect(await repo.claimPositiveBalanceToZero({ id: 'invalid-id' })).toBeNull();
    expect(await repo.setBalanceById({ id: team._id, balance: 200 })).toBe(true);
    await expect(
      runInTransaction(
        async (tx) => {
          expect(await repo.claimPositiveBalanceToZero({ id: team._id, tx })).toBe(200);
          throw new Error('rollback balance claim');
        },
        { repos: [TeamRepoToken] }
      )
    ).rejects.toThrow('rollback balance claim');
    expect((await repo.findById({ id: team._id }))?.balance).toBe(200);

    // 并发 claimPositiveBalanceToZero 只允许一次命中正余额，其余返回 null
    const concurrentTeam = await repo.create({
      data: { name: 'Concurrent Balance Team', ownerId, balance: 500 }
    });
    const concurrentClaims = await Promise.all([
      repo.claimPositiveBalanceToZero({ id: concurrentTeam._id }),
      repo.claimPositiveBalanceToZero({ id: concurrentTeam._id })
    ]);
    expect(concurrentClaims).toHaveLength(2);
    expect(concurrentClaims.filter((v) => v === 500)).toHaveLength(1);
    expect(concurrentClaims.filter((v) => v === null)).toHaveLength(1);
    expect((await repo.findById({ id: concurrentTeam._id }))?.balance).toBe(0);

    // 存量 BSON Decimal128 正余额可正常归一化领取，非有限 Decimal128 命中时抛 DbRecordCorruptedError 并回滚清零
    if (ctx.dialect === 'mongo') {
      const decimalTeamId = createEntityId();
      await ctx.insertRawRow({
        table: TeamCollectionName,
        row: {
          _id: new Types.ObjectId(decimalTeamId),
          name: 'Decimal Balance Team',
          ownerId: new Types.ObjectId(ownerId),
          balance: Types.Decimal128.fromString('1500000')
        }
      });
      expect(await repo.claimPositiveBalanceToZero({ id: decimalTeamId })).toBe(1500000);
      expect((await repo.findById({ id: decimalTeamId }))?.balance).toBe(0);

      const infiniteTeamId = createEntityId();
      await ctx.insertRawRow({
        table: TeamCollectionName,
        row: {
          _id: new Types.ObjectId(infiniteTeamId),
          name: 'Infinite Balance Team',
          ownerId: new Types.ObjectId(ownerId),
          balance: Types.Decimal128.fromString('Infinity')
        }
      });
      await expect(
        runInTransaction(
          async (tx) => {
            await repo.claimPositiveBalanceToZero({ id: infiniteTeamId, tx });
          },
          { repos: [TeamRepoToken] }
        )
      ).rejects.toThrow(DbRecordCorruptedError);
      // 事务回滚后原非有限正值仍在（未被误清零），再次领取仍命中并抛出 DbRecordCorruptedError
      await expect(repo.claimPositiveBalanceToZero({ id: infiniteTeamId })).rejects.toThrow(
        DbRecordCorruptedError
      );
    }

    // TTL 频控（相对当前时间的窗口判定）
    const now = new Date();
    const pastCutoff = new Date(now.getTime() - 60_000);
    const futureCutoff = new Date(now.getTime() + 60_000);
    expect(await repo.isExportDatasetLimitAllowed({ id: team._id, cutoff: pastCutoff })).toBe(true);
    expect(await repo.touchExportDatasetLimitById({ id: team._id, now })).toBe(true);
    expect(await repo.isExportDatasetLimitAllowed({ id: team._id, cutoff: pastCutoff })).toBe(
      false
    );
    expect(await repo.isExportDatasetLimitAllowed({ id: team._id, cutoff: futureCutoff })).toBe(
      true
    );

    expect(await repo.isWebSyncLimitAllowed({ id: team._id, cutoff: pastCutoff })).toBe(true);
    expect(await repo.touchWebSyncLimitById({ id: team._id, now })).toBe(true);
    expect(await repo.isWebSyncLimitAllowed({ id: team._id, cutoff: pastCutoff })).toBe(false);
    expect(await repo.clearWebSyncLimitById({ id: team._id })).toBe(true);
    expect(await repo.isWebSyncLimitAllowed({ id: team._id, cutoff: pastCutoff })).toBe(true);

    // 所有权转移 CAS 与敏感字段清理 + 软删 + 物理删除
    expect(
      await repo.updateOwnerByIdAndOwner({
        id: team._id,
        oldOwnerId: createEntityId(),
        newOwnerId
      })
    ).toBe(false);
    expect(
      await repo.updateOwnerByIdAndOwner({
        id: team._id,
        oldOwnerId: ownerId,
        newOwnerId
      })
    ).toBe(true);

    expect(await repo.clearSensitiveFieldsById({ id: team._id })).toBe(true);
    const cleared = await repo.findById({ id: team._id });
    expect(cleared?.notificationAccount).toBe('');
    expect(cleared?.openaiAccount).toBeUndefined();
    expect(cleared?.externalWorkflowVariables).toBeUndefined();
    expect(cleared?.meta).toBeUndefined();

    const deleteAt = new Date();
    expect(await repo.markDeletedById({ id: team._id, deleteTime: deleteAt })).toBe(true);
    expect(await repo.existsActiveById({ id: team._id })).toBe(false);
    const markedIds: string[] = [];
    for await (const id of repo.iterateMarkedDeletionIds()) {
      markedIds.push(id);
    }
    expect(markedIds).toContain(team._id);
    expect(markedIds).not.toContain(noVarsTeam._id);
    expect(await repo.deleteById({ id: team._id })).toBe(true);
    expect(await repo.findById({ id: team._id })).toBeNull();

    // 事务提交与回滚
    const committed = await runInTransaction(
      (tx) =>
        repo.create({
          data: { name: 'TX Commit Team', ownerId },
          tx
        }),
      { repos: [TeamRepoToken] }
    );
    expect(await repo.findById({ id: committed._id })).not.toBeNull();

    let rolledBackId = '';
    await expect(
      runInTransaction(
        async (tx) => {
          const temp = await repo.create({
            data: { name: 'TX Rollback Team', ownerId },
            tx
          });
          rolledBackId = temp._id;
          throw new Error('force rollback');
        },
        { repos: [TeamRepoToken] }
      )
    ).rejects.toThrow('force rollback');
    expect(await repo.findById({ id: rolledBackId })).toBeNull();
  });

  it('retains missing-name teams in inform targets and advances cursor from raw tail doc even when parseList filters items', async () => {
    const ownerId = createEntityId();
    const startCursor = new Types.ObjectId('000000000000000000000049').toHexString();
    const missing1 = new Types.ObjectId('000000000000000000000050').toHexString();
    const missing2 = new Types.ObjectId('000000000000000000000051').toHexString();
    const namedAfter = new Types.ObjectId('000000000000000000000052').toHexString();

    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamCollectionName,
            row: {
              _id: new Types.ObjectId(missing1),
              ownerId: new Types.ObjectId(ownerId)
            }
          }
        : {
            table: TeamTableName,
            row: {
              _id: missing1,
              name: null,
              owner_id: ownerId,
              wecom_corp_id_uk: `missing:${missing1}`
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamCollectionName,
            row: {
              _id: new Types.ObjectId(missing2),
              ownerId: new Types.ObjectId(ownerId),
              notificationAccount: 'missing-name@example.com'
            }
          }
        : {
            table: TeamTableName,
            row: {
              _id: missing2,
              name: null,
              owner_id: ownerId,
              notification_account: 'missing-name@example.com',
              wecom_corp_id_uk: `missing:${missing2}`
            }
          }
    );
    await repo.create({
      data: {
        _id: namedAfter,
        name: 'Named Team After Missing Page',
        ownerId
      }
    });

    // 1. 整页缺 name 团队保留且 name 归一化为 undefined，同时可翻到后续正常团队
    const missingPage = await repo.listActiveInformTargetsByIdRange({
      cursorTeamId: startCursor,
      upperTeamId: namedAfter,
      limit: 2
    });
    expect(missingPage).toEqual({
      items: [
        {
          _id: missing1,
          ownerId,
          name: undefined,
          notificationAccount: undefined
        },
        {
          _id: missing2,
          ownerId,
          name: undefined,
          notificationAccount: 'missing-name@example.com'
        }
      ],
      nextCursor: missing2
    });
    expect(await repo.findInformTargetById({ id: missing1 })).toEqual({
      _id: missing1,
      ownerId,
      name: undefined,
      notificationAccount: undefined
    });
    expect(await repo.findActiveInformTargetById({ id: missing2 })).toEqual({
      _id: missing2,
      ownerId,
      name: undefined,
      notificationAccount: 'missing-name@example.com'
    });

    const normalNextPage = await repo.listActiveInformTargetsByIdRange({
      cursorTeamId: missingPage.nextCursor,
      upperTeamId: namedAfter,
      limit: 2
    });
    expect(normalNextPage).toEqual({
      items: [
        {
          _id: namedAfter,
          ownerId,
          name: 'Named Team After Missing Page',
          notificationAccount: undefined
        }
      ],
      nextCursor: namedAfter
    });

    // 2. 即使整页记录在 parseList 阶段全部被跳过（items 为空或与原始末条不一致），nextCursor 仍按原始页尾 ID 推进并翻到后续团队
    const originalSafeParse = TeamInformTargetReadSchema.safeParse.bind(TeamInformTargetReadSchema);
    const safeParseSpy = vi
      .spyOn(TeamInformTargetReadSchema, 'safeParse')
      .mockImplementation(() => originalSafeParse({}));
    let skippedPage!: Awaited<ReturnType<TeamRepository['listActiveInformTargetsByIdRange']>>;
    try {
      skippedPage = await repo.listActiveInformTargetsByIdRange({
        cursorTeamId: startCursor,
        upperTeamId: namedAfter,
        limit: 2
      });
    } finally {
      safeParseSpy.mockRestore();
    }

    expect(skippedPage).toEqual({
      items: [],
      nextCursor: missing2
    });
    const pageAfterSkipped = await repo.listActiveInformTargetsByIdRange({
      cursorTeamId: skippedPage.nextCursor,
      upperTeamId: namedAfter,
      limit: 2
    });
    expect(pageAfterSkipped.items.map((item) => item._id)).toEqual([namedAfter]);
    expect(pageAfterSkipped.nextCursor).toBe(namedAfter);
  });

  it('isolates point settings, rejects stale revisions and ignores deleted teams', async () => {
    if (ctx.dialect !== 'mongo') return;
    const id = createEntityId();
    const insert = async (id: string, data: Record<string, unknown>) =>
      ctx.insertRawRow({
        table: TeamCollectionName,
        row: { _id: new Types.ObjectId(id), name: 'Alerts', ownerId: new Types.ObjectId(), ...data }
      });
    expect(await repo.findPointNoticeById!({ id: 'invalid' })).toBeNull();
    await insert(id, { pointReminder: null, pointNotice: null });
    const deleted = createEntityId();
    await insert(deleted, { deleteTime: new Date() });
    const legacy = createEntityId();
    await insert(legacy, { pointReminder: 'future', pointNotice: { revision: 123 } });
    expect(await repo.findActiveInformTargetById({ id: legacy })).toMatchObject({ name: 'Alerts' });
    expect(await repo.findPointNoticeById!({ id: legacy })).toMatchObject({ pointReminder: 'off' });
    expect(await repo.findPointNoticeById!({ id })).toEqual({});
    const notice = { revision: 'first', lowCount: 0, exhausted: false };
    expect(await repo.savePointNotice!({ id, expectedRevision: null, notice })).toBe(true);
    expect(await repo.savePointNotice!({ id, expectedRevision: null, notice })).toBe(false);
    expect(
      await repo.savePointNotice!({
        id,
        expectedRevision: 'first',
        notice: { ...notice, revision: 'next' }
      })
    ).toBe(true);
    expect(await repo.savePointNotice!({ id, expectedRevision: 'first', notice })).toBe(false);
    expect((await repo.findPointNoticeById!({ id }))?.pointNotice?.revision).toBe('next');
    expect(await repo.findPointNoticeById!({ id: deleted })).toBeNull();
    expect(await repo.savePointNotice!({ id: deleted, notice })).toBe(false);
  });

  it('rejects foreign or disposed DbSession across early-return and write paths', async () => {
    const team = await repo.create({ data: { name: 'Tx Guard Team', ownerId: createEntityId() } });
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
      if (repo.findPointNoticeById)
        await expect(
          repo.findPointNoticeById({ id: 'invalid', tx: foreignDialectTx.session })
        ).rejects.toThrow(/dialect mismatch/i);
      if (repo.savePointNotice) {
        await expect(
          repo.savePointNotice({
            id: 'invalid',
            notice: { revision: 'cycle', lowCount: 0, exhausted: false },
            tx: foreignDialectTx.session
          })
        ).rejects.toThrow(/dialect mismatch/i);
      }
      await expect(repo.findById({ id: team._id, tx: foreignDialectTx.session })).rejects.toThrow(
        /dialect mismatch/i
      );
      await expect(
        repo.setNotificationAccountIfEmptyByOwner({
          ownerId: 'invalid',
          notificationAccount: 'ignored@example.com',
          tx: foreignDialectTx.session
        })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        repo.listIdsByOwner({ ownerId: 'invalid', tx: foreignDialectTx.session })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        repo.updateProfileById({
          id: team._id,
          data: { name: 'Nope' },
          tx: foreignDialectTx.session
        })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(repo.deleteById({ id: team._id, tx: foreignLogTx.session })).rejects.toThrow(
        /datasource mismatch/i
      );
      await expect(
        repo.claimPositiveBalanceToZero({ id: 'invalid-id', tx: disposedTx.session })
      ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
    } finally {
      foreignDialectTx.dispose('committed');
      foreignLogTx.dispose('committed');
    }
  });
  it('distinguishes İstanbul from i\\u0307stanbul in case-insensitive team searches', async () => {
    const ownerId = createEntityId();
    const otherUserId = createEntityId();
    const turkishTeam = await repo.create({
      data: { name: 'İstanbul', ownerId }
    });
    await repo.create({
      data: { name: 'Plain Team', ownerId }
    });

    expect(await repo.countActive({ searchKey: 'İstanbul' })).toBe(1);
    expect(await repo.countActive({ searchKey: 'i\u0307stanbul' })).toBe(0);

    expect(
      (
        await repo.findActiveSelectorByIdExcludingOwner({
          id: turkishTeam._id,
          excludeOwnerId: otherUserId,
          searchKey: 'İstanbul'
        })
      )?._id
    ).toBe(turkishTeam._id);
    expect(
      await repo.findActiveSelectorByIdExcludingOwner({
        id: turkishTeam._id,
        excludeOwnerId: otherUserId,
        searchKey: 'i\u0307stanbul'
      })
    ).toBeNull();

    const hitPage = await repo.findAdminPage({ teamName: 'İstanbul', offset: 0, limit: 20 });
    const missPage = await repo.findAdminPage({
      teamName: 'i\u0307stanbul',
      offset: 0,
      limit: 20
    });
    expect(hitPage.total).toBe(1);
    expect(hitPage.list.map((t) => t._id)).toEqual([turkishTeam._id]);
    expect(missPage.total).toBe(0);
    expect(missPage.list).toEqual([]);
  });
  it('uses OceanBase indexes without base-table FULL SCAN for core team queries and updates', async () => {
    if (backend.name !== 'oceanbase') return;

    const obDb = getOceanBaseExecutor<TeamDatabase>();
    const targetOwnerId = createEntityId();
    const baseTime = new Date('2026-01-01T00:00:00.000Z');
    const targetCorpId = 'ww-explain-corp-id';
    // 灌入 2,000 活跃团队 + 103 软删团队（前 101 条同 delete_time 触发第 2 页等值 tie-breaker 游标）
    const markedDeletedIds: string[] = [];
    const noiseTeams = Array.from({ length: 2103 }, (_, i) => {
      const id = createEntityId();
      const isMarkedDeleted = i >= 2000;
      if (isMarkedDeleted) {
        markedDeletedIds.push(id);
      }
      return {
        _id: id,
        name: `noise-team-${i}`,
        owner_id: i === 0 ? targetOwnerId : createEntityId(),
        avatar: null,
        create_time: new Date(baseTime.getTime() + i * 1000),
        balance: i === 0 ? 100 : 0,
        last_export_dataset_time: null,
        last_website_sync_time: null,
        openai_account: null,
        external_workflow_variables: null,
        notification_account: 'notify@example.com',
        meta: null,
        wecom_corp_id: i === 0 ? targetCorpId : null,
        wecom_corp_id_uk: i === 0 ? `val:${'a'.repeat(64)}` : `missing:${id}`,
        wecom_permanent_code: null,
        wecom_license_capacity: null,
        wecom_license_pending_capacity: null,
        delete_time: isMarkedDeleted
          ? i < 2101
            ? baseTime
            : new Date(baseTime.getTime() + 1000)
          : null
      };
    });
    const createdTarget = await repo.create({
      data: {
        name: 'explain-target',
        ownerId: targetOwnerId,
        notificationAccount: 'target@example.com',
        balance: 50,
        meta: { wecom: { corpId: targetCorpId } }
      }
    });
    const remainingNoise = noiseTeams.slice(1);
    for (let offset = 0; offset < remainingNoise.length; offset += 200) {
      await obDb
        .insertInto(TeamTableName)
        .values(remainingNoise.slice(offset, offset + 200))
        .execute();
    }
    await sql.raw(`ANALYZE TABLE \`${TeamTableName}\``).execute(obDb);

    const { captureNonTx, captureRolledBackTx, explainQueries } =
      createOceanBaseExplainCapture<TeamDatabase>({
        executor: obDb,
        repoToken: TeamRepoToken
      });

    const iteratedMarkedIds: string[] = [];
    const iterateMarkedCapture = await captureNonTx(async () => {
      for await (const id of repo.iterateMarkedDeletionIds()) {
        iteratedMarkedIds.push(id);
      }
    });
    expect(iteratedMarkedIds.length).toBe(markedDeletedIds.length);
    expect(new Set(iteratedMarkedIds)).toEqual(new Set(markedDeletedIds));
    expect(iterateMarkedCapture.length).toBeGreaterThanOrEqual(2);

    const cases: Array<[string, RegExp, Awaited<ReturnType<typeof captureNonTx>>]> = [
      ['iterateMarkedDeletionIds_pages', /fg_teams_delete_time_id/i, iterateMarkedCapture],
      [
        'findById',
        /TABLE GET|range_key\(\[teams\._id\]\)/i,
        await captureNonTx(() => repo.findById({ id: createdTarget._id }))
      ],
      [
        'findByWecomCorpId',
        /fg_teams_wecom_corp_id/i,
        await captureNonTx(() => repo.findByWecomCorpId({ corpId: targetCorpId }))
      ],
      [
        'findOldestActiveIdByOwner',
        /fg_teams_owner_create_id/i,
        await captureNonTx(() => repo.findOldestActiveIdByOwner({ ownerId: targetOwnerId }))
      ],
      [
        'findLatestActiveId',
        /fg_teams_create_id|fg_teams_delete_time_id/i,
        await captureNonTx(() => repo.findLatestActiveId())
      ],
      [
        'listActiveInformTargetsByIdRange_page2',
        /TABLE GET|range_key\(\[teams\._id\]\)|fg_teams_delete_time_id/i,
        await captureNonTx(() =>
          repo.listActiveInformTargetsByIdRange({
            cursorTeamId: remainingNoise[0]._id,
            upperTeamId: 'f'.repeat(24),
            limit: 10
          })
        )
      ],
      [
        'findAdminPage_filteredByTeamId',
        /TABLE GET|range_key\(\[teams\._id\]\)/i,
        await captureNonTx(() =>
          repo.findAdminPage({ teamId: createdTarget._id, offset: 0, limit: 20 })
        )
      ],
      [
        'findAdminPage',
        /fg_teams_create_id/i,
        await captureNonTx(() => repo.findAdminPage({ offset: 0, limit: 20 }))
      ],
      [
        'claimPositiveBalanceToZero',
        /TABLE GET|range_key\(\[teams\._id\]\)/i,
        await captureRolledBackTx((tx) =>
          repo.claimPositiveBalanceToZero({ id: createdTarget._id, tx })
        )
      ],
      [
        'markDeletedById',
        /TABLE GET|range_key\(\[teams\._id\]\)/i,
        await captureRolledBackTx((tx) => repo.markDeletedById({ id: createdTarget._id, tx }))
      ]
    ];

    for (const [label, expectedIndex, captured] of cases) {
      if (label === 'findAdminPage') {
        expect(captured).toHaveLength(2);
        const [countQuery, pageQuery] = captured;
        // COUNT(*) 与无过滤分页统一经共享 explainQueries 逐算子检查，仅允许窄覆盖二级索引 fg_teams_create_id 无回表扫描。
        const [countPlan, pagePlan] = await explainQueries([countQuery!, pageQuery!], {
          allowedCoveringIndexes: [{ table: TeamTableName, indexNames: ['fg_teams_create_id'] }]
        });
        expect(countPlan?.plan, `${label}: ${countPlan?.sql}\n${countPlan?.plan}`).toMatch(
          /teams\(fg_teams_create_id(?:,Reverse)?\)/i
        );
        expect(pagePlan?.plan, `${label}: ${pagePlan?.sql}\n${pagePlan?.plan}`).toMatch(
          /teams\(fg_teams_create_id(?:,Reverse)?\)/i
        );
        expect(pagePlan?.plan, `${label}: ${pagePlan?.sql}\n${pagePlan?.plan}`).toContain(
          'limit(20)'
        );
        continue;
      }

      const plans = await explainQueries(captured);
      expect(plans.length, `${label} captured queries`).toBeGreaterThan(0);
      for (const entry of plans) {
        if (label === 'iterateMarkedDeletionIds_pages') {
          // 首页与翻页均必须走 fg_teams_delete_time_id 覆盖索引范围扫描，禁止主表 TABLE FULL SCAN
          expect(entry.plan, `${label}: ${entry.sql}\n${entry.plan}`).not.toMatch(
            /TABLE FULL SCAN/i
          );
          expect(entry.plan, `${label}: ${entry.sql}\n${entry.plan}`).toMatch(
            /teams\(fg_teams_delete_time_id\)/i
          );
        } else {
          expect(entry.plan, `${label}: ${entry.sql}\n${entry.plan}`).not.toMatch(
            /TABLE FULL SCAN/i
          );
          expect(
            expectedIndex.test(entry.plan),
            `${label} query should hit ${expectedIndex}:\n${entry.sql}\n${entry.plan}`
          ).toBe(true);
        }
      }
    }
  }, 60_000);
  it('roundtrips JSON quotes and backslash/!%/_ strings under NO_BACKSLASH_ESCAPES session', async () => {
    if (backend.name !== 'oceanbase') return;

    const ownerId = createEntityId();
    const emptyNotifyOwnerId = createEntityId();
    const specialCorpId = 'corp\\a!%_1';
    const specialPermCode = 'perm\\code!%_1';
    const specialName = 'Team\\quote"a!%_1';
    const specialAvatar = '/avatar\\team/a!%_1.png';
    const specialNotify = 'notify\\acct!%_1@example.com';
    const specialVarVal = 'val\\quote"a!%_1';

    await runInTransaction(
      async (tx) => {
        const obDb = getOceanBaseExecutor<TeamDatabase>({ tx });
        const modeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
          obDb
        );
        const originalMode = modeRow.rows[0]?.mode ?? '';
        const strictMode =
          originalMode.length > 0 ? `${originalMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES';
        let createdId = '';
        let emptyNotifyTeamId = '';
        await sql`SET SESSION sql_mode = ${strictMode}`.execute(obDb);
        try {
          const created = await repo.create({
            data: {
              name: specialName,
              ownerId,
              avatar: specialAvatar,
              notificationAccount: specialNotify,
              openaiAccount: { key: 'sk\\a"b', baseUrl: 'https://example.com/a\\b' },
              externalWorkflowVariables: { k1: specialVarVal },
              meta: { wecom: { corpId: specialCorpId, permanentCode: specialPermCode } }
            },
            tx
          });
          createdId = created._id;

          const emptyNotifyTeam = await repo.create({
            data: { name: 'Empty Notify', ownerId: emptyNotifyOwnerId },
            tx
          });
          emptyNotifyTeamId = emptyNotifyTeam._id;

          const byId = await repo.findById({ id: created._id, tx });
          expect(byId?.name).toBe(specialName);
          expect(byId?.avatar).toBe(specialAvatar);
          expect(byId?.notificationAccount).toBe(specialNotify);
          expect(byId?.openaiAccount).toEqual({
            key: 'sk\\a"b',
            baseUrl: 'https://example.com/a\\b'
          });
          expect(byId?.externalWorkflowVariables).toEqual({ k1: specialVarVal });
          expect(byId?.meta?.wecom?.permanentCode).toBe(specialPermCode);
          expect((await repo.findByWecomCorpId({ corpId: specialCorpId, tx }))?._id).toBe(
            created._id
          );

          await repo.updateSettingsAndReturnPreviousAvatarById({
            id: created._id,
            data: {
              name: `${specialName}-u`,
              avatar: `${specialAvatar}-u`,
              openaiAccount: { key: 'sk\\updated"2', baseUrl: 'https://example.com/u\\2' },
              externalWorkflowVariable: { key: 'k2', value: 'v2\\x"y' }
            },
            tx
          });
          await repo.updateNotificationAccountById({
            id: created._id,
            notificationAccount: `${specialNotify}-u`,
            tx
          });
          await repo.updateWecomPermanentCodeById({
            id: created._id,
            permanentCode: `${specialPermCode}-u`,
            tx
          });
          expect(
            await repo.setNotificationAccountIfEmptyByOwner({
              ownerId: emptyNotifyOwnerId,
              notificationAccount: `${specialNotify}-empty`,
              tx
            })
          ).toBe(true);
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(obDb);
        }

        // 恢复默认 sql_mode 后从库重读，确保落库原始字节无双写反斜杠
        const updated = await repo.findById({ id: createdId, tx });
        expect(updated?.name).toBe(`${specialName}-u`);
        expect(updated?.avatar).toBe(`${specialAvatar}-u`);
        expect(updated?.notificationAccount).toBe(`${specialNotify}-u`);
        expect(updated?.meta?.wecom?.permanentCode).toBe(`${specialPermCode}-u`);
        expect(updated?.openaiAccount).toEqual({
          key: 'sk\\updated"2',
          baseUrl: 'https://example.com/u\\2'
        });
        expect(updated?.externalWorkflowVariables).toEqual({
          k1: specialVarVal,
          k2: 'v2\\x"y'
        });
        expect((await repo.findById({ id: emptyNotifyTeamId, tx }))?.notificationAccount).toBe(
          `${specialNotify}-empty`
        );
      },
      { repos: [TeamRepoToken] }
    );
  });
});

describe('TeamRepository explain, legacy index upgrade & readConcern', () => {
  it('hits meta.wecom.corpId_1, ownerId_1, createTime_-1__id_-1 with zero COLLSCAN and upgrades legacy indexes in-place', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamMongoCollection]
    });

    try {
      const repo = injectRepo(TeamRepoToken);
      const model = harness.getModel(teamMongoCollection);
      const ownerId = createEntityId();

      await repo.create({
        data: {
          name: 'Indexed Team',
          ownerId,
          createTime: new Date('2026-08-01T00:00:00.000Z'),
          meta: { wecom: { corpId: 'ww-indexed-corp' } }
        }
      });

      const reminderId = createEntityId();
      const reminder = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findPointNoticeById!({ id: reminderId })
      });
      expect(reminder.explain.usesIndex('_id_')).toBe(true);
      const save = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.savePointNotice!({
            id: reminderId,
            expectedRevision: null,
            notice: { revision: 'new', lowCount: 0, exhausted: false }
          })
      });
      expect(save.explain.usesIndex('_id_')).toBe(true);
      const byWecomExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByWecomCorpId({ corpId: 'ww-indexed-corp' })
      });
      expect(byWecomExplain.explain.usesIndex('meta.wecom.corpId_1')).toBe(true);
      expect(byWecomExplain.explain.hasCollscan).toBe(false);

      const byOwnerExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listIdsByOwner({ ownerId })
      });
      expect(byOwnerExplain.explain.usesIndex('ownerId_1')).toBe(true);
      expect(byOwnerExplain.explain.hasCollscan).toBe(false);

      const adminPageExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findAdminPage({ offset: 0, limit: 10 })
      });
      expect(adminPageExplain.explain.usesIndex('createTime_-1__id_-1')).toBe(true);
      expect(adminPageExplain.explain.hasCollscan).toBe(false);
      expect(adminPageExplain.explain.hasSort).toBe(false);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: teamMongoCollection,
        legacyIndexes: [
          { key: { name: 1 } },
          { key: { ownerId: 1 } },
          { key: { createTime: -1, _id: -1 } },
          { key: { 'meta.wecom.corpId': 1 }, options: { sparse: true, unique: true } }
        ]
      });
    } finally {
      await harness.close();
    }

    const freshHarness = await createMongoTestHarness({ collections: [] });
    try {
      const report = await syncMongoCollectionIndexes({
        client: freshHarness.client,
        collections: coreMongoCollections.filter((col) => col.name === TeamCollectionName),
        datasource: 'main'
      });
      expect(report.errors).toEqual([]);
      expect(report.optionDriftWarnings).toEqual([]);
      expect(report.created).toHaveLength(4);
    } finally {
      await freshHarness.close();
    }
  }, 60_000);

  it('enforces explicit local readConcern on replica reads under majority connection while preserving tx readConcern', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamMongoCollection],
      connectOptions: {
        readConcern: { level: 'majority' },
        monitorCommands: true
      }
    });

    try {
      const repo = injectRepo(TeamRepoToken);
      const created = await repo.create({
        data: { name: 'Replica Team', ownerId: createEntityId() }
      });

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = harness.client.connection.getClient();
      nativeClient.on('commandStarted', listener);
      const findTeamQueries = () =>
        started.filter(
          (entry) => entry.commandName === 'find' && entry.command.find === TeamCollectionName
        );

      try {
        started.length = 0;
        expect(await repo.findNameById({ id: created._id, useReadReplica: true })).toEqual({
          _id: created._id,
          name: 'Replica Team'
        });
        const replicaCmds = findTeamQueries();
        expect(replicaCmds).toHaveLength(1);
        expect(replicaCmds[0]?.command.readConcern).toEqual({ level: 'local' });
        expect(replicaCmds[0]?.command.$readPreference).toEqual({ mode: 'secondaryPreferred' });

        started.length = 0;
        expect(await repo.findNameById({ id: created._id, useReadReplica: false })).toEqual({
          _id: created._id,
          name: 'Replica Team'
        });
        const primaryCmds = findTeamQueries();
        expect(primaryCmds).toHaveLength(1);
        expect(primaryCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });

        started.length = 0;
        await runInTransaction(
          async (tx) => {
            expect(await repo.findNameById({ id: created._id, useReadReplica: true, tx })).toEqual({
              _id: created._id,
              name: 'Replica Team'
            });
          },
          { repos: [TeamRepoToken] }
        );
        const txCmds = findTeamQueries();
        expect(txCmds).toHaveLength(1);
        expect(txCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });
        const rawReadPreference = txCmds[0]?.command.$readPreference;
        const txReadPrefMode =
          typeof rawReadPreference === 'object' &&
          rawReadPreference !== null &&
          'mode' in rawReadPreference
            ? rawReadPreference.mode
            : rawReadPreference;
        expect(txReadPrefMode).not.toBe('secondaryPreferred');
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('fails closed via prepareWriteTx when an OceanBase repo bound to runtime A opens an implicit tx while runtime B is active', async () => {
    const teamId = createEntityId();
    const mockA = createMockOceanBaseKysely(() => ({ rows: [{ _id: teamId, balance: 11 }] }));
    const mockB = createMockOceanBaseKysely(() => ({ rows: [{ _id: teamId, balance: 19 }] }));
    let runnerACalls = 0;
    let runnerBCalls = 0;
    const runnerA: DbTransactionRunner = ({ execute }) => {
      runnerACalls += 1;
      return execute(mockA.db);
    };
    const runnerB: DbTransactionRunner = ({ execute }) => {
      runnerBCalls += 1;
      return execute(mockB.db);
    };

    const runtimeA = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_a',
      oceanBaseExecutorResolver: () => mockA.db,
      transactionRunner: runnerA
    });
    const repoBoundToA = new OceanBaseTeamRepository(runtimeA);

    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_b',
        oceanBaseExecutorResolver: () => mockB.db,
        transactionRunner: runnerB
      });

      await expect(repoBoundToA.claimPositiveBalanceToZero({ id: teamId })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(repoBoundToA.claimPositiveBalanceToZero({ id: teamId })).rejects.toThrow(
        /non-active DbRuntime/
      );
      expect(runnerACalls).toBe(0);
      expect(runnerBCalls).toBe(0);
      expect(mockA.queries).toHaveLength(0);
      expect(mockB.queries).toHaveLength(0);
    } finally {
      await runtimeA.close();
      await closeDbRuntime();
    }
  });
});
