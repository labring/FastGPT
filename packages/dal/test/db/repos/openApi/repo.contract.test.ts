import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/oceanbase/base';
import {
  OPEN_API_KEY_TAG_OCEANBASE_DDL,
  OPEN_API_OCEANBASE_DDL,
  OpenApiKeyTagTableName,
  OpenApiTableName,
  type OpenApiDatabase
} from '../../../../db/repos/openApi/oceanbase/table';
import {
  OpenApiCollectionName,
  openApiMongoCollection,
  type OpenApiMongoDoc
} from '../../../../db/repos/openApi/mongo/schema';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import {
  CreateOpenApiWriteSchema,
  OPEN_API_DEFAULT_MAX_USAGE_POINTS
} from '@fastgpt/dal/db/repos/openApi/repo.type';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { CompiledQuery, sql, type Kysely } from 'kysely';

const legacyOpenApiIndexes = [
  { key: { teamId: 1 } },
  { key: { apiKey: 1 } },
  { key: { teamId: 1, tmbId: 1, tagIds: 1, _id: -1 } },
  { key: { teamId: 1, tmbId: 1, appId: 1, _id: -1 } },
  { key: { teamId: 1, tmbId: 1, name: 1 } },
  { key: { teamId: 1, type: 1, appId: 1, _id: -1 } }
] as const;

describe.each(
  createContractBackends({
    mongoCollections: [openApiMongoCollection],
    oceanBaseTables: [OpenApiTableName, OpenApiKeyTagTableName],
    oceanBaseDdls: [OPEN_API_OCEANBASE_DDL, OPEN_API_KEY_TAG_OCEANBASE_DDL]
  })
)('OpenApiRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(OpenApiRepoToken);
  let ctx: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 120_000);

  afterAll(async () => {
    await backend.teardown();
  }, 120_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('creates, reads by key/id/team, updates, increments usage, touches lastUsedTime, and deletes cleanly', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const tagId1 = createEntityId();
    const tagId2 = createEntityId();
    const expiredTime = new Date('2028-01-01T00:00:00.000Z');

    const personal = await repo.create({
      data: {
        teamId: teamId.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-personal-key-1',
        name: 'Personal Key',
        tagIds: [tagId1],
        authProxy: true,
        limit: {
          expiredTime,
          maxUsagePoints: 500
        }
      }
    });

    expect(personal.teamId).toBe(teamId);
    expect(personal.tmbId).toBe(tmbId);
    expect(personal.type).toBe(ApiKeyTypeEnum.personal);
    expect(personal.apiKey).toBe('fg-personal-key-1');
    expect(personal.name).toBe('Personal Key');
    expect(personal.tagIds).toEqual([tagId1]);
    expect(personal.authProxy).toBe(true);
    expect(personal.disabled).toBe(false);
    expect(personal.usagePoints).toBe(0);
    expect(personal.limit).toEqual({
      expiredTime,
      maxUsagePoints: 500
    });

    // 省略 limit 创建时 1:1 匹配 Mongo 默认嵌套对象 { maxUsagePoints: -1 }
    const defaultLimitPersonal = await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-personal-default-limit',
        name: 'Default Limit Personal'
      }
    });
    expect(defaultLimitPersonal.limit).toEqual({
      maxUsagePoints: OPEN_API_DEFAULT_MAX_USAGE_POINTS
    });
    expect((await repo.findById({ id: defaultLimitPersonal._id }))?.limit).toEqual({
      maxUsagePoints: OPEN_API_DEFAULT_MAX_USAGE_POINTS
    });
    expect((await repo.findByApiKey({ apiKey: 'fg-personal-default-limit' }))?.limit).toEqual({
      maxUsagePoints: OPEN_API_DEFAULT_MAX_USAGE_POINTS
    });
    expect(
      (
        await repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId
        })
      ).find((item) => item._id === defaultLimitPersonal._id)?.limit
    ).toEqual({
      maxUsagePoints: OPEN_API_DEFAULT_MAX_USAGE_POINTS
    });

    const appKey = await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.app,
        appId: appId.toUpperCase(),
        apiKey: 'fg-app-key-1',
        name: 'App Key'
      }
    });
    expect(appKey.appId).toBe(appId);
    expect(appKey.limit).toEqual({
      maxUsagePoints: OPEN_API_DEFAULT_MAX_USAGE_POINTS
    });

    // 查询按 apiKey / _id / (id, teamId) 与团队边界隔离
    expect(await repo.findByApiKey({ apiKey: 'fg-personal-key-1' })).toEqual(personal);
    expect(await repo.findByApiKey({ apiKey: '' })).toBeNull();
    expect(await repo.findById({ id: personal._id.toUpperCase() })).toEqual(personal);
    expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
    expect(await repo.findByIdInTeam({ id: personal._id, teamId })).toEqual(personal);
    expect(await repo.findByIdInTeam({ id: personal._id, teamId: otherTeamId })).toBeNull();
    expect(await repo.findByIdInTeam({ id: 'bad', teamId })).toBeNull();

    // 窄投影 findNamesByTeamAndIds 仅取回 {_id, name} 且严守团队边界
    const foreign = await repo.create({
      data: {
        teamId: otherTeamId,
        tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-foreign-key',
        name: 'Foreign Secret Name'
      }
    });
    const names = await repo.findNamesByTeamAndIds({
      teamId,
      ids: [personal._id, personal._id.toUpperCase(), foreign._id, 'not-an-id']
    });
    expect(names).toEqual([{ _id: personal._id, name: 'Personal Key' }]);
    expect(Object.keys(names[0] ?? {}).sort()).toEqual(['_id', 'name']);
    expect(await repo.findNamesByTeamAndIds({ teamId, ids: [] })).toEqual([]);

    // updateById 严格校验团队归属与部分字段更新
    const newExpired = new Date('2029-05-01T00:00:00.000Z');
    expect(
      await repo.updateById({
        id: personal._id,
        teamId: otherTeamId,
        data: { name: 'Cross Team Reject' }
      })
    ).toBe(false);
    expect(
      await repo.updateById({
        id: personal._id,
        teamId,
        data: {
          name: 'Renamed Personal Key',
          authProxy: false,
          tagIds: [tagId1, tagId2],
          limit: { expiredTime: newExpired }
        }
      })
    ).toBe(true);

    const afterUpdate = await repo.findById({ id: personal._id, useReadReplica: true });
    expect(afterUpdate?.name).toBe('Renamed Personal Key');
    expect(afterUpdate?.authProxy).toBe(false);
    expect(afterUpdate?.tagIds).toEqual([tagId1, tagId2]);
    expect(afterUpdate?.limit).toEqual({
      expiredTime: newExpired,
      maxUsagePoints: -1
    });

    // touchLastUsedTime & incrementUsagePointsByApiKey
    const usedAt = new Date('2026-12-01T12:00:00.000Z');
    expect(await repo.touchLastUsedTime({ id: personal._id, lastUsedTime: usedAt })).toBe(true);
    expect(await repo.touchLastUsedTime({ id: 'bad' })).toBe(false);
    expect(
      await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-personal-key-1', delta: 12.5 })
    ).toBe(true);
    expect(
      await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-personal-key-1', delta: 7.5 })
    ).toBe(true);
    expect(await repo.incrementUsagePointsByApiKey({ apiKey: '', delta: 1 })).toBe(false);

    const afterUsage = await repo.findById({ id: personal._id });
    expect(afterUsage?.lastUsedTime).toEqual(usedAt);
    expect(afterUsage?.usagePoints).toBe(20);

    // deleteById 团队隔离与删除
    expect(await repo.deleteById({ id: personal._id, teamId: otherTeamId })).toBe(0);
    expect(await repo.deleteById({ id: personal._id, teamId })).toBe(1);
    expect(await repo.findById({ id: personal._id })).toBeNull();

    // deleteByTeam 全删团队所有凭证
    expect(await repo.deleteByTeam({ teamId: 'bad-team' })).toBe(0);
    expect(await repo.deleteByTeam({ teamId })).toBe(2);
    expect(await repo.findById({ id: appKey._id })).toBeNull();
    expect(await repo.findById({ id: defaultLimitPersonal._id })).toBeNull();
    expect(await repo.findById({ id: foreign._id })).not.toBeNull();
  });

  it('enforces CreateOpenApiWriteSchema and UpdateOpenApiWriteSchema invariants', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();

    expect(
      CreateOpenApiWriteSchema.safeParse({
        teamId,
        tmbId,
        apiKey: 'missing-type'
      }).success
    ).toBe(false);

    await expect(
      repo.create({
        data: {
          teamId,
          tmbId,
          type: ApiKeyTypeEnum.app,
          apiKey: 'missing-appid'
        }
      })
    ).rejects.toThrow();

    await expect(
      repo.create({
        data: {
          teamId,
          tmbId,
          type: ApiKeyTypeEnum.personal,
          appId,
          apiKey: 'personal-with-appid'
        }
      })
    ).rejects.toThrow();

    await expect(
      repo.create({
        data: {
          teamId,
          tmbId,
          type: ApiKeyTypeEnum.personal,
          apiKey: 'blank-name',
          name: '   '
        }
      })
    ).rejects.toThrow();

    await expect(
      repo.updateById({
        id: createEntityId(),
        teamId,
        data: {}
      })
    ).rejects.toThrow();
  });

  it('lists, counts quota, transfers app keys with CAS, disables legacy personal keys, unbinds tags, and cleans app/member pairs', async () => {
    const teamId = createEntityId();
    const memberA = createEntityId();
    const memberB = createEntityId();
    const nextOwner = createEntityId();
    const appId1 = createEntityId();
    const appId2 = createEntityId();
    const tag1 = createEntityId();
    const tag2 = createEntityId();

    const p1 = await repo.create({
      data: {
        teamId,
        tmbId: memberA,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-p1',
        name: 'P1',
        tagIds: [tag1, tag2]
      }
    });
    const p2 = await repo.create({
      data: {
        teamId,
        tmbId: memberA,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-p2',
        name: 'P2',
        tagIds: [tag1]
      }
    });
    const pDisabled = await repo.create({
      data: {
        teamId,
        tmbId: memberA,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-p-disabled',
        name: 'P Disabled',
        disabled: true,
        tagIds: [tag1]
      }
    });
    const appKey1 = await repo.create({
      data: {
        teamId,
        tmbId: memberA,
        type: ApiKeyTypeEnum.app,
        appId: appId1,
        apiKey: 'fg-app1',
        name: 'App1 Key'
      }
    });
    const appKey2 = await repo.create({
      data: {
        teamId,
        tmbId: memberB,
        type: ApiKeyTypeEnum.app,
        appId: appId2,
        apiKey: 'fg-app2',
        name: 'App2 Key'
      }
    });

    // listForManage：标签 $all 筛选 + 非法标签返回空 + _id 倒序
    expect(
      (
        await repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId: memberA,
          tags: [tag1]
        })
      ).map((k) => k._id)
    ).toEqual([pDisabled._id, p2._id, p1._id]);
    expect(
      (
        await repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId: memberA,
          tags: [tag1, tag2]
        })
      ).map((k) => k._id)
    ).toEqual([p1._id]);
    expect(
      (
        await repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId: memberA,
          tags: [tag1, tag1.toUpperCase()]
        })
      ).map((k) => k._id)
    ).toEqual([pDisabled._id, p2._id, p1._id]);
    expect(
      await repo.listForManage({
        teamId,
        type: ApiKeyTypeEnum.personal,
        tmbId: memberA,
        tags: [tag1, 'invalid-tag']
      })
    ).toEqual([]);
    expect(
      await repo.listForManage({
        teamId,
        type: ApiKeyTypeEnum.personal,
        tmbId: memberA,
        tags: ['']
      })
    ).toEqual([]);
    expect(
      (await repo.listForManage({ teamId, type: ApiKeyTypeEnum.app, appId: appId1 })).map(
        (k) => k._id
      )
    ).toEqual([appKey1._id]);

    // countForCreateQuota：个人排除 disabled，应用独立计数
    expect(
      await repo.countForCreateQuota({
        teamId,
        type: ApiKeyTypeEnum.personal,
        tmbId: memberA,
        excludeDisabled: true
      })
    ).toBe(2);
    expect(
      await repo.countForCreateQuota({
        teamId,
        type: ApiKeyTypeEnum.personal,
        tmbId: memberA
      })
    ).toBe(3);
    expect(
      await repo.countForCreateQuota({
        teamId,
        type: ApiKeyTypeEnum.app,
        appId: appId1
      })
    ).toBe(1);

    // findAppKeysForTransfer + CAS transferAppKeyOwner
    const transferCandidates = await repo.findAppKeysForTransfer({
      teamId,
      tmbIds: [memberA, memberB],
      appIds: [appId1]
    });
    expect(transferCandidates).toEqual([
      { _id: appKey1._id, name: 'App1 Key', appId: appId1, tmbId: memberA }
    ]);
    expect(
      await repo.transferAppKeyOwner({
        id: appKey1._id,
        teamId,
        expectedTmbId: memberB,
        expectedAppId: appId1,
        nextTmbId: nextOwner
      })
    ).toBe(false);
    expect(
      await repo.transferAppKeyOwner({
        id: appKey1._id,
        teamId,
        expectedTmbId: memberA,
        expectedAppId: appId2,
        nextTmbId: nextOwner
      })
    ).toBe(false);
    expect(
      await repo.transferAppKeyOwner({
        id: appKey1._id,
        teamId,
        expectedTmbId: memberA,
        expectedAppId: appId1,
        nextTmbId: nextOwner
      })
    ).toBe(true);
    expect((await repo.findById({ id: appKey1._id }))?.tmbId).toBe(nextOwner);

    // countPersonalKeysByTagIds & unbindTagFromPersonalKeys（含历史 tagIds: null / 非数组脏数据 & 重复 tagIds 免疫）
    const dedupedKey = await repo.create({
      data: {
        teamId,
        tmbId: memberA,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-dedupe-tags-key',
        tagIds: [tag1, tag1.toUpperCase(), tag2, tag2]
      }
    });
    expect(dedupedKey.tagIds).toEqual([tag1, tag2]);
    await repo.updateById({
      id: dedupedKey._id,
      teamId,
      data: { tagIds: [tag2, tag2.toUpperCase()] }
    });
    expect((await repo.findById({ id: dedupedKey._id }))?.tagIds).toEqual([tag2]);

    if (ctx.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(memberA),
          type: ApiKeyTypeEnum.personal,
          apiKey: 'fg-legacy-duplicate-tags',
          tagIds: [new Types.ObjectId(tag1), new Types.ObjectId(tag1)]
        }
      });
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(memberA),
          type: ApiKeyTypeEnum.personal,
          apiKey: 'fg-corrupted-null-tags',
          tagIds: null
        }
      });
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(memberA),
          type: ApiKeyTypeEnum.personal,
          apiKey: 'fg-corrupted-scalar-tags',
          tagIds: 'corrupted-non-array'
        }
      });
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(memberA),
          type: ApiKeyTypeEnum.personal,
          apiKey: 'fg-corrupted-single-oid-tags',
          tagIds: new Types.ObjectId(tag1)
        }
      });
    } else {
      const legacyDupKeyId = createEntityId();
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: legacyDupKeyId,
          team_id: teamId,
          tmb_id: memberA,
          type: ApiKeyTypeEnum.personal,
          api_key: 'fg-legacy-duplicate-tags'
        }
      });
      await ctx.insertRawRow({
        table: OpenApiKeyTagTableName,
        row: { key_id: legacyDupKeyId, tag_id: tag1, seq: 0 }
      });
      for (const suffix of ['null-tags', 'scalar-tags', 'single-oid-tags']) {
        await ctx.insertRawRow({
          table: OpenApiTableName,
          row: {
            _id: createEntityId(),
            team_id: teamId,
            tmb_id: memberA,
            type: ApiKeyTypeEnum.personal,
            api_key: `fg-ob-${suffix}`
          }
        });
      }
    }

    const counts = await repo.countPersonalKeysByTagIds({
      teamId,
      tmbId: memberA,
      tagIds: [tag1, tag2]
    });
    // 与 OpenApiDomainReadSchema / unbindTagFromPersonalKeys 一致：忽略非数组脏值，且历史重复 tagIds 单条 Key 仅计数一次。
    expect(new Map(counts.map((c) => [c.tagId, c.count]))).toEqual(
      new Map([
        [tag1, 4],
        [tag2, 2]
      ])
    );
    expect(await repo.unbindTagFromPersonalKeys({ teamId, tmbId: memberA, tagId: tag1 })).toBe(4);
    expect((await repo.findById({ id: p1._id }))?.tagIds).toEqual([tag2]);

    // disablePersonalKeysByMembers 排除 appKey 但保留禁用缺失 type 的历史个人 Key
    const legacyNoTypeId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: OpenApiCollectionName,
            row: {
              _id: new Types.ObjectId(legacyNoTypeId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(memberA),
              apiKey: 'fg-legacy-no-type'
            }
          }
        : {
            table: OpenApiTableName,
            row: {
              _id: legacyNoTypeId,
              team_id: teamId,
              tmb_id: memberA,
              api_key: 'fg-legacy-no-type'
            }
          }
    );
    const disabledCount = await repo.disablePersonalKeysByMembers({
      teamId,
      tmbIds: [memberA]
    });
    expect(disabledCount).toBe(8);
    expect((await repo.findById({ id: legacyNoTypeId }))?.disabled).toBe(true);
    expect((await repo.findById({ id: appKey2._id }))?.disabled).toBe(false);

    // transferAppKeyOwner 拒绝携带历史默认 appId 的个人 Key；unsetDefaultAppByApps & deleteAppKeysByApps
    const legacyDefaultPersonalId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: OpenApiCollectionName,
            row: {
              _id: new Types.ObjectId(legacyDefaultPersonalId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(memberB),
              type: ApiKeyTypeEnum.personal,
              appId: new Types.ObjectId(appId1),
              appName: 'Legacy Snapshot',
              apiKey: 'fg-legacy-default-app'
            }
          }
        : {
            table: OpenApiTableName,
            row: {
              _id: legacyDefaultPersonalId,
              team_id: teamId,
              tmb_id: memberB,
              type: ApiKeyTypeEnum.personal,
              app_id: appId1,
              app_name: 'Legacy Snapshot',
              api_key: 'fg-legacy-default-app'
            }
          }
    );
    expect(
      await repo.transferAppKeyOwner({
        id: legacyDefaultPersonalId,
        teamId,
        expectedTmbId: memberB,
        expectedAppId: appId1,
        nextTmbId: nextOwner
      })
    ).toBe(false);
    expect((await repo.findById({ id: legacyDefaultPersonalId }))?.tmbId).toBe(memberB);
    expect(await repo.unsetDefaultAppByApps({ teamId, appIds: [appId1] })).toBe(1);
    const unsetAfter = await repo.findById({ id: legacyDefaultPersonalId });
    expect(unsetAfter?.appId).toBeUndefined();
    expect(unsetAfter?.appName).toBeUndefined();
    expect((await repo.findById({ id: appKey1._id }))?.appId).toBe(appId1);

    expect(await repo.deleteAppKeysByApps({ teamId, appIds: [appId1] })).toBe(1);
    expect(await repo.findById({ id: appKey1._id })).toBeNull();
    expect(await repo.findById({ id: legacyDefaultPersonalId })).not.toBeNull();

    // countByTeamMemberPairs & deleteByTeamMemberPairs（含空数组立即返回 0）
    expect(await repo.countByTeamMemberPairs({ pairs: [] })).toBe(0);
    expect(await repo.deleteByTeamMemberPairs({ pairs: [] })).toBe(0);
    expect(
      await repo.countByTeamMemberPairs({
        pairs: [
          { teamId, tmbId: memberB },
          { teamId, tmbId: memberB },
          { teamId: 'bad', tmbId: memberA }
        ]
      })
    ).toBe(2);
    expect(
      await repo.deleteByTeamMemberPairs({
        pairs: [{ teamId, tmbId: memberB }]
      })
    ).toBe(2);
    expect(await repo.findById({ id: appKey2._id })).toBeNull();
    expect(await repo.findById({ id: p1._id })).not.toBeNull();

    // 对称覆盖全部 5 个个人维度查询/更新方法对「缺失 type 历史个人 Key」的兼容，且排除 type: null / unknown 脏行
    const legacyScopeMember = createEntityId();
    const legacyAppId = createEntityId();
    const legacyTagId = createEntityId();
    const legacyNoTypeManageId = createEntityId();
    const legacyCorruptNullTypeId = createEntityId();
    const legacyCorruptUnknownTypeId = createEntityId();

    if (ctx.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: new Types.ObjectId(legacyNoTypeManageId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(legacyScopeMember),
          apiKey: 'fg-legacy-personal-no-type-all5',
          appId: new Types.ObjectId(legacyAppId),
          appName: 'Legacy App Snapshot',
          tagIds: [new Types.ObjectId(legacyTagId)]
        }
      });
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: new Types.ObjectId(legacyCorruptNullTypeId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(legacyScopeMember),
          type: null,
          apiKey: 'fg-legacy-corrupt-null-type',
          appId: new Types.ObjectId(legacyAppId),
          appName: 'Corrupt Null',
          tagIds: [new Types.ObjectId(legacyTagId)]
        }
      });
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: new Types.ObjectId(legacyCorruptUnknownTypeId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(legacyScopeMember),
          type: 'unknown',
          apiKey: 'fg-legacy-corrupt-unknown-type',
          appId: new Types.ObjectId(legacyAppId),
          appName: 'Corrupt Unknown',
          tagIds: [new Types.ObjectId(legacyTagId)]
        }
      });
    } else {
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: legacyNoTypeManageId,
          team_id: teamId,
          tmb_id: legacyScopeMember,
          api_key: 'fg-legacy-personal-no-type-all5',
          app_id: legacyAppId,
          app_name: 'Legacy App Snapshot'
        }
      });
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: legacyCorruptNullTypeId,
          team_id: teamId,
          tmb_id: legacyScopeMember,
          type: null,
          api_key: 'fg-legacy-corrupt-null-type',
          app_id: legacyAppId,
          app_name: 'Corrupt Null'
        }
      });
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: legacyCorruptUnknownTypeId,
          team_id: teamId,
          tmb_id: legacyScopeMember,
          type: 'unknown',
          api_key: 'fg-legacy-corrupt-unknown-type',
          app_id: legacyAppId,
          app_name: 'Corrupt Unknown'
        }
      });
      for (const keyId of [
        legacyNoTypeManageId,
        legacyCorruptNullTypeId,
        legacyCorruptUnknownTypeId
      ]) {
        await ctx.insertRawRow({
          table: OpenApiKeyTagTableName,
          row: { key_id: keyId, tag_id: legacyTagId, seq: 0 }
        });
      }
    }

    // 1) listForManage(personal)
    const managedLegacyKeys = await repo.listForManage({
      teamId,
      type: ApiKeyTypeEnum.personal,
      tmbId: legacyScopeMember,
      tags: [legacyTagId]
    });
    expect(managedLegacyKeys.map((item) => item._id)).toEqual([legacyNoTypeManageId]);

    // 2) countForCreateQuota(personal)
    expect(
      await repo.countForCreateQuota({
        teamId,
        type: ApiKeyTypeEnum.personal,
        tmbId: legacyScopeMember,
        excludeDisabled: true
      })
    ).toBe(1);

    // 3) countPersonalKeysByTagIds
    expect(
      await repo.countPersonalKeysByTagIds({
        teamId,
        tmbId: legacyScopeMember,
        tagIds: [legacyTagId]
      })
    ).toEqual([{ tagId: legacyTagId, count: 1 }]);

    // 4) unbindTagFromPersonalKeys
    expect(
      await repo.unbindTagFromPersonalKeys({
        teamId,
        tmbId: legacyScopeMember,
        tagId: legacyTagId
      })
    ).toBe(1);
    expect((await repo.findById({ id: legacyNoTypeManageId }))?.tagIds).toEqual([]);

    // 5) unsetDefaultAppByApps
    expect(await repo.unsetDefaultAppByApps({ teamId, appIds: [legacyAppId] })).toBe(1);
    const unsetLegacyNoType = await repo.findById({ id: legacyNoTypeManageId });
    expect(unsetLegacyNoType?.appId).toBeUndefined();
    expect(unsetLegacyNoType?.appName).toBeUndefined();

    // 损坏 type 行在 unset/unbind 后应保持未改动
    if (ctx.dialect === 'mongo') {
      const model = getDbRuntime().bindMongoModel<OpenApiMongoDoc, Model<OpenApiMongoDoc>>(
        openApiMongoCollection
      );
      const untouchedCorrupt = await model
        .findById(new Types.ObjectId(legacyCorruptNullTypeId))
        .lean();
      expect(untouchedCorrupt?.appId?.toHexString()).toBe(legacyAppId);
      expect(untouchedCorrupt?.tagIds?.map(String)).toEqual([legacyTagId]);
    } else {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<OpenApiDatabase>;
      const rawNullRow = await obDb
        .selectFrom(OpenApiTableName)
        .select(['app_id', 'app_name'])
        .where('_id', '=', legacyCorruptNullTypeId)
        .executeTakeFirst();
      const rawNullTags = await obDb
        .selectFrom(OpenApiKeyTagTableName)
        .select('tag_id')
        .where('key_id', '=', legacyCorruptNullTypeId)
        .execute();
      expect(rawNullRow?.app_id).toBe(legacyAppId);
      expect(rawNullTags.map((row) => row.tag_id)).toEqual([legacyTagId]);
    }

    // 6) unsetDefaultAppByApps 同步清理历史字符串 appId（大小写 hex）与 ObjectId appId，且在 Mongo 下保持 IXSCAN
    const mixedAppId = createEntityId();
    const lowerStrKeyId = createEntityId();
    const upperStrKeyId = createEntityId();
    const oidKeyId = createEntityId();
    const corruptStrNullTypeId = createEntityId();
    if (ctx.dialect === 'mongo') {
      await Promise.all([
        ctx.insertRawRow({
          table: OpenApiCollectionName,
          row: {
            _id: new Types.ObjectId(lowerStrKeyId),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(legacyScopeMember),
            apiKey: 'fg-legacy-str-lower',
            appId: mixedAppId.toLowerCase(),
            appName: 'Lower String App'
          }
        }),
        ctx.insertRawRow({
          table: OpenApiCollectionName,
          row: {
            _id: new Types.ObjectId(upperStrKeyId),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(legacyScopeMember),
            apiKey: 'fg-legacy-str-upper',
            appId: mixedAppId.toUpperCase(),
            appName: 'Upper String App'
          }
        }),
        ctx.insertRawRow({
          table: OpenApiCollectionName,
          row: {
            _id: new Types.ObjectId(oidKeyId),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(legacyScopeMember),
            apiKey: 'fg-legacy-oid',
            appId: new Types.ObjectId(mixedAppId),
            appName: 'ObjectId App'
          }
        }),
        ctx.insertRawRow({
          table: OpenApiCollectionName,
          row: {
            _id: new Types.ObjectId(corruptStrNullTypeId),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(legacyScopeMember),
            type: null,
            apiKey: 'fg-legacy-str-null-type',
            appId: mixedAppId.toLowerCase(),
            appName: 'Corrupt Str Null'
          }
        })
      ]);

      const model = getDbRuntime().bindMongoModel<OpenApiMongoDoc, Model<OpenApiMongoDoc>>(
        openApiMongoCollection
      );
      let mixedModified = 0;
      const mixedExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: async () => {
          mixedModified = await repo.unsetDefaultAppByApps({ teamId, appIds: [mixedAppId] });
        }
      });
      expect(mixedModified).toBe(3);
      expect(mixedExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(mixedExplain.explain.hasCollscan).toBe(false);

      const rawCorruptStr = await model.collection.findOne({
        _id: new Types.ObjectId(corruptStrNullTypeId)
      });
      expect(rawCorruptStr?.appId).toBe(mixedAppId.toLowerCase());
      expect(rawCorruptStr?.appName).toBe('Corrupt Str Null');
    } else {
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: lowerStrKeyId,
          team_id: teamId,
          tmb_id: legacyScopeMember,
          api_key: 'fg-legacy-str-lower',
          app_id: mixedAppId.toLowerCase(),
          app_name: 'Lower String App'
        }
      });
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: upperStrKeyId,
          team_id: teamId,
          tmb_id: legacyScopeMember,
          api_key: 'fg-legacy-str-upper',
          app_id: mixedAppId.toUpperCase(),
          app_name: 'Upper String App'
        }
      });
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: oidKeyId,
          team_id: teamId,
          tmb_id: legacyScopeMember,
          api_key: 'fg-legacy-oid',
          app_id: mixedAppId,
          app_name: 'ObjectId App'
        }
      });
      await ctx.insertRawRow({
        table: OpenApiTableName,
        row: {
          _id: corruptStrNullTypeId,
          team_id: teamId,
          tmb_id: legacyScopeMember,
          type: null,
          api_key: 'fg-legacy-str-null-type',
          app_id: mixedAppId.toLowerCase(),
          app_name: 'Corrupt Str Null'
        }
      });

      expect(await repo.unsetDefaultAppByApps({ teamId, appIds: [mixedAppId] })).toBe(3);
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<OpenApiDatabase>;
      const rawCorruptStr = await obDb
        .selectFrom(OpenApiTableName)
        .select(['app_id', 'app_name'])
        .where('_id', '=', corruptStrNullTypeId)
        .executeTakeFirst();
      expect(rawCorruptStr?.app_id).toBe(mixedAppId.toLowerCase());
      expect(rawCorruptStr?.app_name).toBe('Corrupt Str Null');
    }

    for (const clearedId of [lowerStrKeyId, upperStrKeyId, oidKeyId]) {
      const doc = await repo.findById({ id: clearedId });
      expect(doc?.appId).toBeUndefined();
      expect(doc?.appName).toBeUndefined();
    }
  });

  it('counts app cleanup impact symmetrically before deleting app keys and unsetting default personal bindings', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const otherAppId = createEntityId();
    const tagId1 = createEntityId();
    const tagId2 = createEntityId();
    const legacyPersonalId = createEntityId();

    await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.app,
        appId,
        apiKey: 'fg-impact-app-1',
        name: 'App Key 1',
        tagIds: [tagId1, tagId2]
      }
    });
    await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.app,
        appId: appId.toUpperCase(),
        apiKey: 'fg-impact-app-2',
        name: 'App Key 2',
        tagIds: [tagId1]
      }
    });
    await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.app,
        appId: otherAppId,
        apiKey: 'fg-impact-other-app',
        name: 'Other App Key',
        tagIds: [tagId1]
      }
    });
    await repo.create({
      data: {
        teamId: otherTeamId,
        tmbId,
        type: ApiKeyTypeEnum.app,
        appId,
        apiKey: 'fg-impact-foreign-team',
        name: 'Foreign Team Key',
        tagIds: [tagId1]
      }
    });
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: OpenApiCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apiKey: 'fg-impact-personal-default-app',
              type: ApiKeyTypeEnum.personal,
              appId: new Types.ObjectId(appId),
              appName: 'Target App',
              tagIds: [],
              createTime: new Date('2026-12-01T08:00:00.000Z'),
              authProxy: false,
              disabled: false,
              name: 'Personal With Default App',
              usagePoints: 0
            }
          }
        : {
            table: OpenApiTableName,
            row: {
              _id: legacyPersonalId,
              team_id: teamId,
              tmb_id: tmbId,
              api_key: 'fg-impact-personal-default-app',
              type: ApiKeyTypeEnum.personal,
              app_id: appId,
              app_name: 'Target App',
              create_time: new Date('2026-12-01T08:00:00.000Z'),
              auth_proxy: 0,
              disabled: 0,
              name: 'Personal With Default App',
              usage_points: 0
            }
          }
    );
    const secondPersonalId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: OpenApiCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apiKey: 'fg-impact-personal-default-other-app',
              type: ApiKeyTypeEnum.personal,
              appId: new Types.ObjectId(otherAppId),
              appName: 'Other Target App',
              tagIds: [],
              createTime: new Date('2026-12-01T08:00:00.000Z'),
              authProxy: false,
              disabled: false,
              name: 'Personal With Other Default App',
              usagePoints: 0
            }
          }
        : {
            table: OpenApiTableName,
            row: {
              _id: secondPersonalId,
              team_id: teamId,
              tmb_id: tmbId,
              api_key: 'fg-impact-personal-default-other-app',
              type: ApiKeyTypeEnum.personal,
              app_id: otherAppId,
              app_name: 'Other Target App',
              create_time: new Date('2026-12-01T08:00:00.000Z'),
              auth_proxy: 0,
              disabled: 0,
              name: 'Personal With Other Default App',
              usage_points: 0
            }
          }
    );

    expect(await repo.countAppCleanupImpactByApps({ teamId: 'bad-id', appIds: [] })).toEqual({
      appKeyCount: 0,
      appKeyTagCount: 0,
      personalKeyCount: 0
    });
    expect(
      await repo.countAppCleanupImpactByApps({
        teamId: teamId.toUpperCase(),
        appIds: [appId.toUpperCase(), appId, 'bad-id']
      })
    ).toEqual({
      appKeyCount: 2,
      appKeyTagCount: 3,
      personalKeyCount: 1
    });
    const crossChunkAppIds = [
      appId,
      ...Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE - 1 }, () => createEntityId()),
      otherAppId
    ];
    expect(crossChunkAppIds).toHaveLength(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1);
    expect(
      await repo.countAppCleanupImpactByApps({
        teamId,
        appIds: crossChunkAppIds.slice(0, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
      })
    ).toEqual({
      appKeyCount: 2,
      appKeyTagCount: 3,
      personalKeyCount: 1
    });
    expect(await repo.countAppCleanupImpactByApps({ teamId, appIds: crossChunkAppIds })).toEqual({
      appKeyCount: 3,
      appKeyTagCount: 4,
      personalKeyCount: 2
    });

    expect(await repo.deleteAppKeysByApps({ teamId, appIds: [appId] })).toBe(2);
    expect(await repo.unsetDefaultAppByApps({ teamId, appIds: [appId] })).toBe(1);
    expect(await repo.countAppCleanupImpactByApps({ teamId, appIds: [appId] })).toEqual({
      appKeyCount: 0,
      appKeyTagCount: 0,
      personalKeyCount: 0
    });
  });

  it('normalizes historical raw rows and rejects corrupted fields fail-fast', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();

    // 合法历史文档：缺省 type、字符串 appId、空/null appId、缺失 createTime、null 可选字段
    const validLegacyId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: OpenApiCollectionName,
            row: {
              _id: new Types.ObjectId(validLegacyId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apiKey: 'fg-legacy-valid-1',
              appId: appId.toUpperCase(),
              tagIds: null,
              authProxy: null,
              disabled: null,
              name: null,
              usagePoints: null,
              createTime: null,
              lastUsedTime: null,
              limit: { expiredTime: null, maxUsagePoints: null }
            }
          }
        : {
            table: OpenApiTableName,
            row: {
              _id: validLegacyId,
              team_id: teamId,
              tmb_id: tmbId,
              api_key: 'fg-legacy-valid-1',
              app_id: appId.toUpperCase(),
              auth_proxy: null,
              disabled: null,
              name: null,
              usage_points: null,
              create_time: null,
              last_used_time: null,
              limit_config: JSON.stringify({ expiredTime: null, maxUsagePoints: null })
            }
          }
    );
    const parsedLegacy = await repo.findById({ id: validLegacyId });
    expect(parsedLegacy).toEqual({
      _id: validLegacyId,
      teamId,
      tmbId,
      apiKey: 'fg-legacy-valid-1',
      type: ApiKeyTypeEnum.personal,
      createTime: new Date(0),
      lastUsedTime: undefined,
      appId,
      appName: undefined,
      tagIds: [],
      authProxy: false,
      disabled: false,
      name: 'Api Key',
      usagePoints: 0,
      limit: { expiredTime: undefined, maxUsagePoints: -1 }
    });

    // 历史缺省 type + 大写字符串 appId 的个人 Key 也按与 unsetDefaultAppByApps 一致的口径计入清理影响
    expect(await repo.countAppCleanupImpactByApps({ teamId, appIds: [appId] })).toEqual({
      appKeyCount: 0,
      appKeyTagCount: 0,
      personalKeyCount: 1
    });

    // 历史 usagePoints: null 文档经单次原子更新后可从 0 正常连续累加落库
    expect(await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-legacy-valid-1', delta: 3 })).toBe(
      true
    );
    expect((await repo.findById({ id: validLegacyId }))?.usagePoints).toBe(3);
    expect(
      await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-legacy-valid-1', delta: 2.5 })
    ).toBe(true);
    expect((await repo.findById({ id: validLegacyId }))?.usagePoints).toBe(5.5);

    const emptyAppIdDoc = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: OpenApiCollectionName,
            row: {
              _id: new Types.ObjectId(emptyAppIdDoc),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              apiKey: 'fg-legacy-empty-appid',
              appId: '',
              limit: null
            }
          }
        : {
            table: OpenApiTableName,
            row: {
              _id: emptyAppIdDoc,
              team_id: teamId,
              tmb_id: tmbId,
              api_key: 'fg-legacy-empty-appid',
              app_id: '',
              limit_config: null
            }
          }
    );
    const parsedEmptyAppId = await repo.findById({ id: emptyAppIdDoc });
    expect(parsedEmptyAppId?.appId).toBeUndefined();
    expect(parsedEmptyAppId?.limit).toBeUndefined();
    expect(
      await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-legacy-empty-appid', delta: 4 })
    ).toBe(true);
    expect((await repo.findById({ id: emptyAppIdDoc }))?.usagePoints).toBe(4);

    if (ctx.dialect === 'mongo') {
      // 脏数据：type 为 null / 非法枚举、appId 为数组/普通对象、字符串日期均必须 fail-fast 抛出 DbRecordCorruptedError
      for (const [suffix, badFields] of [
        ['null-type', { type: null }],
        ['bad-type', { type: 'unknown' }],
        ['array-appid', { appId: [appId] }],
        ['obj-appid', { appId: { id: appId } }],
        ['string-create-time', { createTime: '2026-01-01T00:00:00.000Z' }],
        ['string-last-used-time', { lastUsedTime: '2026-01-01T00:00:00.000Z' }]
      ] as const) {
        const badId = createEntityId();
        await ctx.insertRawRow({
          table: OpenApiCollectionName,
          row: {
            _id: new Types.ObjectId(badId),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            apiKey: `fg-corrupted-${suffix}`,
            ...badFields
          }
        });
        await expect(repo.findById({ id: badId })).rejects.toThrow(DbRecordCorruptedError);
      }
    } else {
      for (const [suffix, badFields] of [
        ['null-type', { type: null }],
        ['bad-type', { type: 'unknown' }],
        ['bad-appid', { app_id: 'not-an-entity-id' }],
        ['empty-api-key', { api_key: '' }],
        ['bad-limit-date', { limit_config: JSON.stringify({ expiredTime: 'not-a-date' }) }],
        ['scalar-limit', { limit_config: JSON.stringify('corrupted') }]
      ] as const) {
        const badId = createEntityId();
        await ctx.insertRawRow({
          table: OpenApiTableName,
          row: {
            _id: badId,
            team_id: teamId,
            tmb_id: tmbId,
            api_key: `fg-corrupted-${suffix}`,
            ...badFields
          }
        });
        await expect(repo.findById({ id: badId })).rejects.toThrow(DbRecordCorruptedError);
      }
    }
  });

  it('keeps app-key/tag impact counts snapshot-consistent under concurrent commits', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const tag1 = createEntityId();
    const tag2 = createEntityId();
    const allowed = new Set(['0:0:0', '1:2:0']);

    const writer = (async () => {
      for (let i = 0; i < 6; i += 1) {
        await runInTransaction(
          async (tx) => {
            await repo.create({
              data: {
                teamId,
                tmbId,
                type: ApiKeyTypeEnum.app,
                appId,
                apiKey: `snap-impact-key-${i}`,
                name: 'Snap Impact Key',
                tagIds: [tag1, tag2]
              },
              tx
            });
          },
          { repos: [OpenApiRepoToken] }
        );
        await runInTransaction(
          async (tx) => {
            await repo.deleteByTeam({ teamId, tx });
          },
          { repos: [OpenApiRepoToken] }
        );
      }
    })();
    const reader = (async () => {
      for (let i = 0; i < 40; i += 1) {
        const impact = await repo.countAppCleanupImpactByApps({ teamId, appIds: [appId] });
        expect(
          allowed.has(`${impact.appKeyCount}:${impact.appKeyTagCount}:${impact.personalKeyCount}`)
        ).toBe(true);
      }
    })();

    await Promise.all([writer, reader]);
  });

  it('handles 501-tag cross-chunk $all filtering/counting, snapshot consistency under concurrent updates, and OceanBase EXPLAIN plans', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const tags = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1 }, () =>
      createEntityId()
    );
    const firstChunkPlusSecondChunkAll = tags;
    const missingOnlyLastTag = tags.slice(0, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);

    const keyMissingLast = await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-chunk-missing-501st',
        name: 'Missing 501st Tag',
        tagIds: missingOnlyLastTag
      }
    });
    const keyWithAll = await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-chunk-has-all-501',
        name: 'Has All 501 Tags',
        tagIds: firstChunkPlusSecondChunkAll
      }
    });

    const filtered = await repo.listForManage({
      teamId,
      type: ApiKeyTypeEnum.personal,
      tmbId,
      tags: firstChunkPlusSecondChunkAll
    });
    expect(filtered.map((item) => item._id)).toEqual([keyWithAll._id]);
    expect(filtered[0]?.tagIds).toEqual(firstChunkPlusSecondChunkAll);
    expect(keyMissingLast._id).not.toBe(keyWithAll._id);

    const crossChunkCounts = await repo.countPersonalKeysByTagIds({
      teamId,
      tmbId,
      tagIds: firstChunkPlusSecondChunkAll
    });
    expect(crossChunkCounts).toHaveLength(firstChunkPlusSecondChunkAll.length);
    const crossChunkCountMap = new Map(crossChunkCounts.map((item) => [item.tagId, item.count]));
    expect(crossChunkCountMap.get(tags[0]!)).toBe(2);
    expect(crossChunkCountMap.get(tags[DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE]!)).toBe(1);

    // 并发 listForManage({ tags: [tagA] }) 与 updateById(改名 + 摘除 tagA) 时，单条快照查询绝不能返回已不含 tagA 的记录
    const tagA = createEntityId();
    const tagB = createEntityId();
    const raceKey = await repo.create({
      data: {
        teamId,
        tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-race-snapshot-key',
        name: 'Initial Race Name',
        tagIds: [tagA]
      }
    });

    const writerPromise = (async () => {
      for (let i = 0; i < 8; i += 1) {
        const hasTagA = i % 2 === 0;
        await repo.updateById({
          id: raceKey._id,
          teamId,
          data: {
            name: hasTagA ? `WithA-${i}` : `OnlyB-${i}`,
            tagIds: hasTagA ? [tagA] : [tagB]
          }
        });
      }
    })();
    const readerPromise = (async () => {
      for (let i = 0; i < 16; i += 1) {
        const rows = await repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId,
          tags: [tagA]
        });
        for (const row of rows) {
          if (row._id === raceKey._id) {
            expect(row.tagIds).toContain(tagA);
          }
        }
      }
    })();
    await Promise.all([writerPromise, readerPromise]);

    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<OpenApiDatabase>;
      // 填充多租户/多 Key 噪声行并刷新优化器统计信息，确保 SeekDB CBO 选择 fg_oapi_* / fg_okt_* 索引
      const noiseParents = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE }, (_, i) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        tmb_id: createEntityId(),
        api_key: `fg-noise-${i}`,
        type: ApiKeyTypeEnum.personal,
        create_time: new Date(),
        last_used_time: null,
        app_id: null,
        app_name: null,
        auth_proxy: 0,
        disabled: 0,
        name: `Noise Key ${i}`,
        usage_points: 0,
        limit_config: null
      }));
      await obDb.insertInto(OpenApiTableName).values(noiseParents).execute();
      const noiseTags = noiseParents.flatMap((parent) => [
        { key_id: parent._id, tag_id: createEntityId(), seq: 0 },
        { key_id: parent._id, tag_id: createEntityId(), seq: 1 }
      ]);
      for (let i = 0; i < noiseTags.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await obDb
          .insertInto(OpenApiKeyTagTableName)
          .values(noiseTags.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      const countExplainAppId = createEntityId();
      await repo.create({
        data: {
          teamId,
          tmbId,
          type: ApiKeyTypeEnum.app,
          appId: countExplainAppId,
          apiKey: 'fg-explain-impact-app-key',
          name: 'Explain Impact App Key',
          tagIds: [tags[0]!, tags[1]!]
        }
      });
      const explainPersonalKeyId = createEntityId();
      await obDb
        .insertInto(OpenApiTableName)
        .values({
          _id: explainPersonalKeyId,
          team_id: teamId,
          tmb_id: tmbId,
          api_key: 'fg-explain-impact-personal',
          type: ApiKeyTypeEnum.personal,
          create_time: new Date(),
          last_used_time: null,
          app_id: countExplainAppId,
          app_name: 'Explain Impact App',
          auth_proxy: 0,
          disabled: 0,
          name: 'Explain Impact Personal',
          usage_points: 0,
          limit_config: null
        })
        .execute();
      await sql.raw(`ANALYZE TABLE \`${OpenApiTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${OpenApiKeyTagTableName}\``).execute(obDb);

      const explainCapturedQueries = async (
        run: () => Promise<unknown>,
        expectedCallCount = 1
      ): Promise<string[]> => {
        const executor = obDb.getExecutor();
        const executeSpy = vi.spyOn(executor, 'executeQuery');
        const captured: CompiledQuery[] = [];
        try {
          await run();
          for (const call of executeSpy.mock.calls) {
            if (call[0] !== undefined) {
              captured.push(call[0]);
            }
          }
        } finally {
          executeSpy.mockRestore();
        }
        expect(captured).toHaveLength(expectedCallCount);
        const plans: string[] = [];
        for (const query of captured) {
          const explainResult = await obDb.executeQuery<Record<string, unknown>>(
            CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
          );
          plans.push(JSON.stringify(explainResult.rows));
        }
        return plans;
      };

      const [apiKeyPlanText] = await explainCapturedQueries(() =>
        repo.findByApiKey({ apiKey: 'fg-chunk-has-all-501' })
      );
      expect(apiKeyPlanText).toContain('openapis(fg_oapi_api_key)');

      const [managePlanText] = await explainCapturedQueries(() =>
        repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId
        })
      );
      expect(managePlanText).toMatch(/openapis\((fg_oapi_team_tmb_id|fg_oapi_team_type_app)/);
      expect(managePlanText).not.toMatch(/TABLE FULL SCAN\s*\|\s*openapis/);

      const [manageWithTagsPlanText] = await explainCapturedQueries(() =>
        repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId,
          tags: [tags[0]!, tags[DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE]!]
        })
      );
      expect(manageWithTagsPlanText).toContain('openapi_key_tags(fg_okt_tag_key)');
      expect(manageWithTagsPlanText).toMatch(
        /TABLE GET\s*\|\s*openapis|openapis\((fg_oapi_team_tmb_id|fg_oapi_team_type_app)/
      );
      expect(manageWithTagsPlanText).not.toContain('TABLE FULL SCAN');

      // 501-tag 跨分片查询保留单语句快照读语义（1 次查询内包含两片 tag_id IN 子查询），
      // 约千行夹具下 500 项 IN 命中率高，SeekDB CBO 会对子表选主键 MERGE GROUP BY，但主表 openapis 仍保持索引查找。
      const [manageWith501TagsPlanText] = await explainCapturedQueries(() =>
        repo.listForManage({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId,
          tags: firstChunkPlusSecondChunkAll
        })
      );
      expect(manageWith501TagsPlanText).toMatch(
        /TABLE GET\s*\|\s*openapis|openapis\((fg_oapi_team_tmb_id|fg_oapi_team_type_app)/
      );
      expect(manageWith501TagsPlanText).not.toMatch(/TABLE FULL SCAN\s*\|\s*openapis/);

      const explainCapture = createOceanBaseExplainCapture<OpenApiDatabase>({
        executor: obDb,
        repoToken: OpenApiRepoToken
      });
      const impactCaptured = await explainCapture.captureNonTx(() =>
        repo.countAppCleanupImpactByApps({ teamId, appIds: [countExplainAppId] })
      );
      const impactPlans = await explainCapture.explainQueries(impactCaptured);
      expect(impactPlans).toHaveLength(2);
      const appKeyImpactPlanText = impactPlans[0]!.plan;
      const personalImpactPlanText = impactPlans[1]!.plan;
      expect(appKeyImpactPlanText).toContain('openapis(fg_oapi_team_type_app)');
      expect(appKeyImpactPlanText).toMatch(/TABLE RANGE SCAN\s*\|\s*openapi_key_tags/);
      expect(appKeyImpactPlanText).not.toContain('TABLE FULL SCAN');
      expect(personalImpactPlanText).toContain('fg_oapi_team_type_app');
      expect(personalImpactPlanText).not.toContain('TABLE FULL SCAN');
    }
  }, 60_000);

  it('commits and rolls back atomically in runInTransaction and rejects wrong-dialect/datasource sessions', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const tag1 = createEntityId();
    const tag2 = createEntityId();

    const committed = await runInTransaction(
      async (tx) => {
        const created = await repo.create({
          data: {
            teamId,
            tmbId,
            type: ApiKeyTypeEnum.personal,
            apiKey: 'fg-tx-commit',
            name: 'Tx Commit',
            tagIds: [tag1]
          },
          tx
        });
        await repo.updateById({
          id: created._id,
          teamId,
          data: { name: 'Tx Committed Updated', tagIds: [tag1, tag2] },
          tx
        });
        return repo.findById({ id: created._id, tx });
      },
      { repos: [OpenApiRepoToken] }
    );
    expect(committed?.name).toBe('Tx Committed Updated');
    expect(committed?.tagIds).toEqual([tag1, tag2]);

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.create({
            data: {
              teamId,
              tmbId,
              type: ApiKeyTypeEnum.personal,
              apiKey: 'fg-tx-rollback',
              name: 'Tx Rollback',
              tagIds: [tag1]
            },
            tx
          });
          throw new Error('simulated rollback');
        },
        { repos: [OpenApiRepoToken] }
      )
    ).rejects.toThrow('simulated rollback');
    expect(await repo.findByApiKey({ apiKey: 'fg-tx-rollback' })).toBeNull();

    // 错误数据源与错误方言会话均需在 line-1 txOpts/readOpts / db/readDb 拒绝
    const wrongDatasourceManaged = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: undefined
    });
    const wrongDialect = ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo';
    const wrongDialectManaged = createManagedDbSession({
      dialect: wrongDialect,
      datasource: 'main',
      nativeTx:
        wrongDialect === 'oceanbase'
          ? createMockOceanBaseKysely(() => ({ rows: [] })).db
          : undefined
    });
    try {
      await expect(
        repo.findById({ id: 'bad', tx: wrongDatasourceManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.countByTeamMemberPairs({ pairs: [], tx: wrongDatasourceManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.countAppCleanupImpactByApps({
          teamId,
          appIds: [],
          tx: wrongDatasourceManaged.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.countAppCleanupImpactByApps({
          teamId,
          appIds: [],
          tx: wrongDialectManaged.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.deleteByTeamMemberPairs({ pairs: [], tx: wrongDialectManaged.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      await wrongDatasourceManaged.dispose('aborted');
      await wrongDialectManaged.dispose('aborted');
    }
  });
});

describe('OpenApiRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDLs for openapis and openapi_key_tags', () => {
    expect(OPEN_API_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `openapis`');
    expect(OPEN_API_OCEANBASE_DDL).toContain('`limit_config` JSON NULL');
    expect(OPEN_API_OCEANBASE_DDL).toContain('`app_name` TEXT NULL');
    expect(OPEN_API_OCEANBASE_DDL).toContain('KEY `fg_oapi_team_type_app`');
    expect(OPEN_API_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
    expect(OPEN_API_KEY_TAG_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `openapi_key_tags`'
    );
    expect(OPEN_API_KEY_TAG_OCEANBASE_DDL).toContain('PRIMARY KEY (`key_id`, `tag_id`)');
    expect(OPEN_API_KEY_TAG_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles single-statement LEFT JOIN reads with explicit columns and subtable cascades in L0 OceanBase mock', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const id = createEntityId();
    const tag1 = createEntityId();
    const tag2 = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('from `openapis`') && q.sql.includes('for update')) {
        return { rows: [{ _id: id }] };
      }
      if (q.sql.includes('left join `openapi_key_tags`')) {
        return {
          rows: [
            {
              _id: id,
              team_id: teamId,
              tmb_id: tmbId,
              api_key: 'fg-ob-l0-key',
              type: 'personal',
              create_time: new Date('2026-12-01T00:00:00.000Z'),
              last_used_time: null,
              app_id: null,
              app_name: null,
              auth_proxy: 0,
              disabled: 0,
              name: 'Api Key',
              usage_points: 0,
              limit_config: JSON.stringify({ maxUsagePoints: -1 }),
              tag_id: tag1
            },
            {
              _id: id,
              team_id: teamId,
              tmb_id: tmbId,
              api_key: 'fg-ob-l0-key',
              type: 'personal',
              create_time: new Date('2026-12-01T00:00:00.000Z'),
              last_used_time: null,
              app_id: null,
              app_name: null,
              auth_proxy: 0,
              disabled: 0,
              name: 'Api Key',
              usage_points: 0,
              limit_config: JSON.stringify({ maxUsagePoints: -1 }),
              tag_id: tag2
            }
          ]
        };
      }
      if (q.sql.startsWith('delete from')) {
        return { rows: [], numAffectedRows: 1n };
      }
      return { rows: [] };
    });

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(OpenApiRepoToken);
    const created = await repo.create({
      data: {
        _id: id.toUpperCase(),
        teamId: teamId.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        type: ApiKeyTypeEnum.personal,
        apiKey: 'fg-ob-l0-key',
        tagIds: [tag1, tag2, tag1.toUpperCase()]
      }
    });
    expect(created.tagIds).toEqual([tag1, tag2]);
    expect(created.limit).toEqual({ maxUsagePoints: -1 });
    expect(queries.some((q) => q.sql.includes('insert into `openapi_key_tags`'))).toBe(true);

    const beforeReadCount = queries.length;
    const byId = await repo.findById({ id });
    expect(byId?.tagIds).toEqual([tag1, tag2]);
    expect(queries.length - beforeReadCount).toBe(1);

    const byApiKey = await repo.findByApiKey({ apiKey: 'fg-ob-l0-key' });
    expect(byApiKey?.tagIds).toEqual([tag1, tag2]);
    expect(queries.length - beforeReadCount).toBe(2);

    const list = await repo.listForManage({ teamId, type: ApiKeyTypeEnum.personal });
    expect(list).toHaveLength(1);
    expect(list[0]?.tagIds).toEqual([tag1, tag2]);
    expect(queries.length - beforeReadCount).toBe(3);

    expect(queries.every((q) => !q.sql.toLowerCase().includes('select *'))).toBe(true);

    expect(await repo.deleteById({ id, teamId })).toBe(1);
    expect(queries.some((q) => q.sql.includes('delete from `openapi_key_tags`'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('delete from `openapis`'))).toBe(true);
  });
});

describe('OpenApiRepository Mongo-specific behavior, legacy upgrade, and IXSCAN verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('upgrades a legacy 2-arg mongoose "openapi" collection in place without recreating the 6 legacy indexes', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({ collections: [] });
    try {
      const legacySchema = new Schema(
        {
          teamId: Schema.Types.ObjectId,
          tmbId: Schema.Types.ObjectId,
          apiKey: String
        },
        { versionKey: false }
      );
      const legacyModel = harness.client.connection.model('openapi', legacySchema);
      expect(legacyModel.collection.name).toBe(OpenApiCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: openApiMongoCollection,
        legacyIndexes: legacyOpenApiIndexes,
        expectedCreatedIndexNames: []
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'apiKey_1',
        'teamId_1',
        'teamId_1_tmbId_1_appId_1__id_-1',
        'teamId_1_tmbId_1_name_1',
        'teamId_1_tmbId_1_tagIds_1__id_-1',
        'teamId_1_type_1_appId_1__id_-1'
      ]);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN without COLLSCAN or blocking in-memory SORT across core queries', async () => {
    const harness = await createMongoTestHarness({ collections: [openApiMongoCollection] });
    try {
      const repo = injectRepo(OpenApiRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<OpenApiMongoDoc, Model<OpenApiMongoDoc>>(
        openApiMongoCollection
      );
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const appId = createEntityId();
      const tagId = createEntityId();

      await repo.create({
        data: {
          teamId,
          tmbId,
          type: ApiKeyTypeEnum.personal,
          apiKey: 'fg-explain-personal',
          tagIds: [tagId]
        }
      });
      await repo.create({
        data: {
          teamId,
          tmbId,
          type: ApiKeyTypeEnum.app,
          appId,
          apiKey: 'fg-explain-app'
        }
      });

      const byApiKey = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByApiKey({ apiKey: 'fg-explain-personal' })
      });
      expect(byApiKey.explain.hasStage('IXSCAN')).toBe(true);
      expect(byApiKey.explain.hasCollscan).toBe(false);
      expect(byApiKey.explain.usesIndex('apiKey_1')).toBe(true);

      const listPersonal = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listForManage({
            teamId,
            type: ApiKeyTypeEnum.personal,
            tmbId,
            tags: [tagId]
          })
      });
      expect(listPersonal.explain.hasStage('IXSCAN')).toBe(true);
      expect(listPersonal.explain.hasCollscan).toBe(false);
      expect(listPersonal.explain.hasSort).toBe(false);
      expect(listPersonal.explain.usesIndex('teamId_1_tmbId_1_tagIds_1__id_-1')).toBe(true);

      const listApp = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listForManage({
            teamId,
            type: ApiKeyTypeEnum.app,
            appId
          })
      });
      expect(listApp.explain.hasStage('IXSCAN')).toBe(true);
      expect(listApp.explain.hasCollscan).toBe(false);
      expect(listApp.explain.hasSort).toBe(false);
      expect(listApp.explain.usesIndex('teamId_1_type_1_appId_1__id_-1')).toBe(true);

      const countSpy = vi.spyOn(model, 'countDocuments');
      try {
        await repo.countForCreateQuota({
          teamId,
          type: ApiKeyTypeEnum.personal,
          tmbId,
          excludeDisabled: true
        });
        expect(countSpy).toHaveBeenCalledTimes(1);
        const capturedFilter = countSpy.mock.calls[0]?.[0];
        const quotaExplain = inspectMongoExplainResult(
          await model.find(capturedFilter ?? {}, { _id: 1 }).explain('executionStats')
        );
        expect(quotaExplain.hasStage('IXSCAN')).toBe(true);
        expect(quotaExplain.hasCollscan).toBe(false);
      } finally {
        countSpy.mockRestore();
      }

      const transferExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findAppKeysForTransfer({
            teamId,
            tmbIds: [tmbId],
            appIds: [appId]
          })
      });
      expect(transferExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(transferExplain.explain.hasCollscan).toBe(false);

      const unsetExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: () => repo.unsetDefaultAppByApps({ teamId, appIds: [appId] })
      });
      expect(unsetExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(unsetExplain.explain.hasCollscan).toBe(false);

      const unbindExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateMany',
        run: () => repo.unbindTagFromPersonalKeys({ teamId, tmbId, tagId })
      });
      expect(unbindExplain.explain.hasStage('IXSCAN')).toBe(true);
      expect(unbindExplain.explain.hasCollscan).toBe(false);

      const aggSpy = vi.spyOn(model, 'aggregate');
      try {
        await repo.countPersonalKeysByTagIds({ teamId, tmbId, tagIds: [tagId] });
        const capturedPipeline = aggSpy.mock.calls[0]?.[0];
        expect(capturedPipeline).toBeDefined();
        const tagCountExplain = inspectMongoExplainResult(
          await model.aggregate(capturedPipeline!).explain('executionStats')
        );
        expect(tagCountExplain.hasStage('IXSCAN')).toBe(true);
        expect(tagCountExplain.hasCollscan).toBe(false);
      } finally {
        aggSpy.mockRestore();
      }
    } finally {
      await harness.close();
    }
  });

  it('supports bridged Mongo ClientSessions (plain and transactional)', async () => {
    const harness = await createMongoTestHarness({ collections: [openApiMongoCollection] });
    try {
      const repo = injectRepo(OpenApiRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();

      // 1. 原生 Mongoose ClientSession（非事务态 + 活跃事务态）经 createManagedDbSession().session 桥接生效
      const plainSession = await harness.client.startSession();
      const plainManaged = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: plainSession
      });
      try {
        const plainCreated = await repo.create({
          data: {
            teamId,
            tmbId,
            type: ApiKeyTypeEnum.personal,
            apiKey: 'fg-plain-session',
            name: 'Plain Session'
          },
          tx: plainManaged.session
        });
        expect(await repo.findById({ id: plainCreated._id, tx: plainManaged.session })).toEqual(
          plainCreated
        );
      } finally {
        await plainManaged.dispose('committed');
        await plainSession.endSession();
      }

      const activeSession = await harness.client.startSession();
      try {
        await expect(
          activeSession.withTransaction(async () => {
            const bridgedManaged = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              await repo.create({
                data: {
                  teamId,
                  tmbId,
                  type: ApiKeyTypeEnum.personal,
                  apiKey: 'fg-bridged-rollback',
                  name: 'Bridged Rollback'
                },
                tx: bridgedManaged.session
              });
              throw new Error('abort native clientSession');
            } finally {
              await bridgedManaged.dispose('aborted');
            }
          })
        ).rejects.toThrow('abort native clientSession');
        expect(await repo.findByApiKey({ apiKey: 'fg-bridged-rollback' })).toBeNull();
      } finally {
        await activeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });

  it('rejects createContractBackends with OceanBase tables when FASTGPT_TEST_REQUIRED_OCEANBASE=1 lacks URI', () => {
    expect(() =>
      createContractBackends({
        mongoCollections: [openApiMongoCollection],
        oceanBaseTables: ['openapis'],
        oceanBaseDdls: ['CREATE TABLE openapis (id VARCHAR(24))'],
        env: { FASTGPT_TEST_REQUIRED_OCEANBASE: '1' }
      })
    ).toThrow(DbConfigurationError);
  });
});
