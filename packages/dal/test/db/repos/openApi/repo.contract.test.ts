import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import {
  OpenApiCollectionName,
  openApiMongoCollection,
  type OpenApiMongoDoc
} from '../../../../db/repos/openApi/mongo/schema';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { CreateOpenApiWriteSchema } from '@fastgpt/dal/db/repos/openApi/repo.type';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';

const legacyOpenApiIndexes = [
  { key: { teamId: 1 } },
  { key: { apiKey: 1 } },
  { key: { teamId: 1, tmbId: 1, tagIds: 1, _id: -1 } },
  { key: { teamId: 1, tmbId: 1, appId: 1, _id: -1 } },
  { key: { teamId: 1, tmbId: 1, name: 1 } },
  { key: { teamId: 1, type: 1, appId: 1, _id: -1 } }
] as const;

describe.each(createContractBackends({ mongoCollections: [openApiMongoCollection] }))(
  'OpenApiRepository contract (%s backend)',
  (backend) => {
    const repo = injectRepo(OpenApiRepoToken);
    let ctx: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    });

    afterAll(async () => {
      await backend.teardown();
    });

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
      expect(await repo.deleteByTeam({ teamId })).toBe(1);
      expect(await repo.findById({ id: appKey._id })).toBeNull();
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
      const legacyNoTypeId = new Types.ObjectId();
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: legacyNoTypeId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(memberA),
          apiKey: 'fg-legacy-no-type'
        }
      });
      const disabledCount = await repo.disablePersonalKeysByMembers({
        teamId,
        tmbIds: [memberA]
      });
      expect(disabledCount).toBe(8);
      expect((await repo.findById({ id: legacyNoTypeId.toHexString() }))?.disabled).toBe(true);
      expect((await repo.findById({ id: appKey2._id }))?.disabled).toBe(false);

      // transferAppKeyOwner 拒绝携带历史默认 appId 的个人 Key；unsetDefaultAppByApps & deleteAppKeysByApps
      const legacyDefaultPersonalId = new Types.ObjectId();
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: legacyDefaultPersonalId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(memberB),
          type: ApiKeyTypeEnum.personal,
          appId: new Types.ObjectId(appId1),
          appName: 'Legacy Snapshot',
          apiKey: 'fg-legacy-default-app'
        }
      });
      expect(
        await repo.transferAppKeyOwner({
          id: legacyDefaultPersonalId.toHexString(),
          teamId,
          expectedTmbId: memberB,
          expectedAppId: appId1,
          nextTmbId: nextOwner
        })
      ).toBe(false);
      expect((await repo.findById({ id: legacyDefaultPersonalId.toHexString() }))?.tmbId).toBe(
        memberB
      );
      expect(await repo.unsetDefaultAppByApps({ teamId, appIds: [appId1] })).toBe(1);
      const unsetAfter = await repo.findById({ id: legacyDefaultPersonalId.toHexString() });
      expect(unsetAfter?.appId).toBeUndefined();
      expect(unsetAfter?.appName).toBeUndefined();
      expect((await repo.findById({ id: appKey1._id }))?.appId).toBe(appId1);

      expect(await repo.deleteAppKeysByApps({ teamId, appIds: [appId1] })).toBe(1);
      expect(await repo.findById({ id: appKey1._id })).toBeNull();
      expect(await repo.findById({ id: legacyDefaultPersonalId.toHexString() })).not.toBeNull();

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
      const legacyNoTypeManageId = new Types.ObjectId();
      const legacyCorruptNullTypeId = new Types.ObjectId();
      const legacyCorruptUnknownTypeId = new Types.ObjectId();

      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: legacyNoTypeManageId,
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
          _id: legacyCorruptNullTypeId,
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
          _id: legacyCorruptUnknownTypeId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(legacyScopeMember),
          type: 'unknown',
          apiKey: 'fg-legacy-corrupt-unknown-type',
          appId: new Types.ObjectId(legacyAppId),
          appName: 'Corrupt Unknown',
          tagIds: [new Types.ObjectId(legacyTagId)]
        }
      });

      // 1) listForManage(personal)
      const managedLegacyKeys = await repo.listForManage({
        teamId,
        type: ApiKeyTypeEnum.personal,
        tmbId: legacyScopeMember,
        tags: [legacyTagId]
      });
      expect(managedLegacyKeys.map((item) => item._id)).toEqual([
        legacyNoTypeManageId.toHexString()
      ]);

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
      expect((await repo.findById({ id: legacyNoTypeManageId.toHexString() }))?.tagIds).toEqual([]);

      // 5) unsetDefaultAppByApps
      expect(await repo.unsetDefaultAppByApps({ teamId, appIds: [legacyAppId] })).toBe(1);
      const unsetLegacyNoType = await repo.findById({ id: legacyNoTypeManageId.toHexString() });
      expect(unsetLegacyNoType?.appId).toBeUndefined();
      expect(unsetLegacyNoType?.appName).toBeUndefined();

      // 损坏 type 行在 unset/unbind 后应保持未改动
      const model = getDbRuntime().bindMongoModel<OpenApiMongoDoc, Model<OpenApiMongoDoc>>(
        openApiMongoCollection
      );
      const untouchedCorrupt = await model.findById(legacyCorruptNullTypeId).lean();
      expect(untouchedCorrupt?.appId?.toHexString()).toBe(legacyAppId);
      expect(untouchedCorrupt?.tagIds?.map(String)).toEqual([legacyTagId]);

      // 6) unsetDefaultAppByApps 同步清理历史字符串 appId（大小写 hex）与 ObjectId appId，且保持 IXSCAN
      const mixedAppId = createEntityId();
      const lowerStrKeyId = new Types.ObjectId();
      const upperStrKeyId = new Types.ObjectId();
      const oidKeyId = new Types.ObjectId();
      const corruptStrNullTypeId = new Types.ObjectId();
      await Promise.all([
        ctx.insertRawRow({
          table: OpenApiCollectionName,
          row: {
            _id: lowerStrKeyId,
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
            _id: upperStrKeyId,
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
            _id: oidKeyId,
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
            _id: corruptStrNullTypeId,
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(legacyScopeMember),
            type: null,
            apiKey: 'fg-legacy-str-null-type',
            appId: mixedAppId.toLowerCase(),
            appName: 'Corrupt Str Null'
          }
        })
      ]);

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

      for (const clearedId of [lowerStrKeyId, upperStrKeyId, oidKeyId]) {
        const doc = await repo.findById({ id: clearedId.toHexString() });
        expect(doc?.appId).toBeUndefined();
        expect(doc?.appName).toBeUndefined();
      }
      const rawCorruptStr = await model.collection.findOne({ _id: corruptStrNullTypeId });
      expect(rawCorruptStr?.appId).toBe(mixedAppId.toLowerCase());
      expect(rawCorruptStr?.appName).toBe('Corrupt Str Null');
    });

    it('normalizes historical raw rows and rejects corrupted fields fail-fast', async () => {
      const teamOid = new Types.ObjectId();
      const tmbOid = new Types.ObjectId();
      const appOid = new Types.ObjectId();

      // 合法历史文档：缺省 type、字符串 appId、空/null appId、缺失 createTime、null 可选字段
      const validLegacyId = new Types.ObjectId();
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: validLegacyId,
          teamId: teamOid,
          tmbId: tmbOid,
          apiKey: 'fg-legacy-valid-1',
          appId: appOid.toHexString().toUpperCase(),
          tagIds: null,
          authProxy: null,
          disabled: null,
          name: null,
          usagePoints: null,
          createTime: null,
          lastUsedTime: null,
          limit: { expiredTime: null, maxUsagePoints: null }
        }
      });
      const parsedLegacy = await repo.findById({ id: validLegacyId.toHexString() });
      expect(parsedLegacy).toEqual({
        _id: validLegacyId.toHexString(),
        teamId: teamOid.toHexString(),
        tmbId: tmbOid.toHexString(),
        apiKey: 'fg-legacy-valid-1',
        type: ApiKeyTypeEnum.personal,
        createTime: new Date(0),
        lastUsedTime: undefined,
        appId: appOid.toHexString(),
        appName: undefined,
        tagIds: [],
        authProxy: false,
        disabled: false,
        name: 'Api Key',
        usagePoints: 0,
        limit: { expiredTime: undefined, maxUsagePoints: -1 }
      });

      // 历史 usagePoints: null 文档经单次原子更新后可从 0 正常连续累加落库
      expect(
        await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-legacy-valid-1', delta: 3 })
      ).toBe(true);
      expect((await repo.findById({ id: validLegacyId.toHexString() }))?.usagePoints).toBe(3);
      expect(
        await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-legacy-valid-1', delta: 2.5 })
      ).toBe(true);
      expect((await repo.findById({ id: validLegacyId.toHexString() }))?.usagePoints).toBe(5.5);

      const emptyAppIdDoc = new Types.ObjectId();
      await ctx.insertRawRow({
        table: OpenApiCollectionName,
        row: {
          _id: emptyAppIdDoc,
          teamId: teamOid,
          tmbId: tmbOid,
          apiKey: 'fg-legacy-empty-appid',
          appId: '',
          limit: null
        }
      });
      const parsedEmptyAppId = await repo.findById({ id: emptyAppIdDoc.toHexString() });
      expect(parsedEmptyAppId?.appId).toBeUndefined();
      expect(parsedEmptyAppId?.limit).toBeUndefined();
      expect(
        await repo.incrementUsagePointsByApiKey({ apiKey: 'fg-legacy-empty-appid', delta: 4 })
      ).toBe(true);
      expect((await repo.findById({ id: emptyAppIdDoc.toHexString() }))?.usagePoints).toBe(4);

      // 脏数据：type 为 null / 非法枚举、appId 为数组/普通对象、字符串日期均必须 fail-fast 抛出 DbRecordCorruptedError
      for (const [suffix, badFields] of [
        ['null-type', { type: null }],
        ['bad-type', { type: 'unknown' }],
        ['array-appid', { appId: [appOid.toHexString()] }],
        ['obj-appid', { appId: { id: appOid.toHexString() } }],
        ['string-create-time', { createTime: '2026-01-01T00:00:00.000Z' }],
        ['string-last-used-time', { lastUsedTime: '2026-01-01T00:00:00.000Z' }]
      ] as const) {
        const badId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: OpenApiCollectionName,
          row: {
            _id: badId,
            teamId: teamOid,
            tmbId: tmbOid,
            apiKey: `fg-corrupted-${suffix}`,
            ...badFields
          }
        });
        await expect(repo.findById({ id: badId.toHexString() })).rejects.toThrow(
          DbRecordCorruptedError
        );
      }
    });

    it('commits and rolls back atomically in runInTransaction and rejects wrong-dialect/datasource sessions', async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();

      const committed = await runInTransaction(
        async (tx) =>
          repo.create({
            data: {
              teamId,
              tmbId,
              type: ApiKeyTypeEnum.personal,
              apiKey: 'fg-tx-commit',
              name: 'Tx Commit'
            },
            tx
          }),
        { repos: [OpenApiRepoToken] }
      );
      expect(await repo.findById({ id: committed._id })).toEqual(committed);

      await expect(
        runInTransaction(
          async (tx) => {
            await repo.create({
              data: {
                teamId,
                tmbId,
                type: ApiKeyTypeEnum.personal,
                apiKey: 'fg-tx-rollback',
                name: 'Tx Rollback'
              },
              tx
            });
            throw new Error('simulated rollback');
          },
          { repos: [OpenApiRepoToken] }
        )
      ).rejects.toThrow('simulated rollback');
      expect(await repo.findByApiKey({ apiKey: 'fg-tx-rollback' })).toBeNull();

      // 错误数据源与错误方言会话均需在 line-1 txOpts/readOpts 拒绝
      const wrongDatasourceManaged = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: undefined
      });
      const wrongDialectManaged = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: createMockOceanBaseKysely(() => ({ rows: [] })).db
      });
      try {
        await expect(
          repo.findById({ id: 'bad', tx: wrongDatasourceManaged.session })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.countByTeamMemberPairs({ pairs: [], tx: wrongDatasourceManaged.session })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteByTeamMemberPairs({ pairs: [], tx: wrongDialectManaged.session })
        ).rejects.toThrow(DbConfigurationError);
      } finally {
        await wrongDatasourceManaged.dispose('aborted');
        await wrongDialectManaged.dispose('aborted');
      }
    });
  }
);

describe('OpenApiRepository Mongo-specific behavior, legacy upgrade, hybrid mode, and IXSCAN verification', () => {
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

  it('supports bridged Mongo ClientSessions (plain and transactional) and hybrid OceanBase+Mongo tx isolation', async () => {
    await runPhase1AHybridVerification({
      collections: [openApiMongoCollection],
      verify: async ({ harness, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(OpenApiRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();

        // 1. 混合模式下 runInTransaction(..., { repos: [OpenApiRepoToken] }) 自动选 Mongo 且不触发 OB runner
        const created = await runInTransaction(
          async (tx) =>
            repo.create({
              data: {
                teamId,
                tmbId,
                type: ApiKeyTypeEnum.personal,
                apiKey: 'fg-hybrid-mongo-key',
                name: 'Hybrid Key'
              },
              tx
            }),
          { repos: [OpenApiRepoToken] }
        );
        expect(created.name).toBe('Hybrid Key');

        // 2. 混合模式下直接把 OceanBase 事务 tx 传给 OpenApiRepository 即使遇空输入也必须 fail-closed
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findNamesByTeamAndIds({ teamId, ids: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.findById({ id: created._id, tx: obTx }));

        // 3. 混合模式下误传 log 数据源事务必须 fail-closed 拒绝
        await expect(
          runInTransaction(async (logTx) => repo.findById({ id: created._id, tx: logTx }), {
            dialect: 'mongo',
            datasource: 'log'
          })
        ).rejects.toThrow(DbConfigurationError);

        // 4. 原生 Mongoose ClientSession（非事务态 + 活跃事务态）经 createManagedDbSession().session 桥接生效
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
      }
    });
  });

  it('fails closed across all operations in Phase 1A pure OceanBase mode', async () => {
    const repo = injectRepo(OpenApiRepoToken);
    const id = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByApiKey({ apiKey: 'fg-missing' }),
        () => repo.findById({ id }),
        () => repo.findByIdInTeam({ id, teamId: id }),
        () => repo.findNamesByTeamAndIds({ teamId: id, ids: [id] }),
        () => repo.listForManage({ teamId: id, type: ApiKeyTypeEnum.personal }),
        () => repo.countForCreateQuota({ teamId: id, type: ApiKeyTypeEnum.personal }),
        () => repo.findAppKeysForTransfer({ teamId: id, tmbIds: [id] }),
        () =>
          repo.create({
            data: { teamId: id, tmbId: id, type: ApiKeyTypeEnum.personal, apiKey: 'fg-ob' }
          }),
        () => repo.updateById({ id, teamId: id, data: { name: 'OB' } }),
        () =>
          repo.transferAppKeyOwner({
            id,
            teamId: id,
            expectedTmbId: id,
            expectedAppId: id,
            nextTmbId: id
          }),
        () => repo.touchLastUsedTime({ id }),
        () => repo.incrementUsagePointsByApiKey({ apiKey: 'fg-ob', delta: 1 }),
        () => repo.disablePersonalKeysByMembers({ teamId: id, tmbIds: [id] }),
        () => repo.deleteById({ id, teamId: id }),
        () => repo.deleteByTeam({ teamId: id }),
        () => repo.deleteAppKeysByApps({ teamId: id, appIds: [id] }),
        () => repo.unsetDefaultAppByApps({ teamId: id, appIds: [id] }),
        () => repo.countPersonalKeysByTagIds({ teamId: id, tmbId: id, tagIds: [id] }),
        () => repo.unbindTagFromPersonalKeys({ teamId: id, tmbId: id, tagId: id }),
        () => repo.deleteByTeamMemberPairs({ pairs: [{ teamId: id, tmbId: id }] }),
        () => repo.countByTeamMemberPairs({ pairs: [{ teamId: id, tmbId: id }] })
      ]
    });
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
