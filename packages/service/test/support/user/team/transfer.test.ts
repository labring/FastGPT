import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import {
  ManagePermissionVal,
  ManageRoleVal,
  NullRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  ReadRoleVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import {
  TeamAppCreatePermissionVal,
  TeamManagePermissionVal
} from '@fastgpt/global/support/permission/user/constant';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import {
  TeamMemberCollectionName,
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { findAgentSkillById, insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { APP_COLLECTION_NAME, findAppById, insertAppDoc } from '@test/utils/appFixture';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import * as aiConfig from '@fastgpt/service/core/ai/config';
import { aiProxyClient } from '@fastgpt/service/thirdProvider/aiproxy/client';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/db/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { getMemberGroupId } from '@fastgpt/service/thirdProvider/aiproxy/group';
import {
  countResourcePermissionDocs,
  findOneResourcePermissionDoc,
  findResourcePermissionDocs,
  insertResourcePermissionDocs,
  type ResourcePermissionRawDocInput
} from '@test/utils/resourcePermissionFixture';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { LeaseCache, RedisLeaseLostError } from '@fastgpt/dal/redis/caches/lease';
import {
  TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS,
  transferTeamMemberResources
} from '@fastgpt/service/support/user/team/transfer';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { getFakeUsers } from '@test/datas/users';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { datasetRepoOverrides, realDatasetRepo } = vi.hoisted(() => ({
  datasetRepoOverrides: {} as Partial<DatasetRepository>,
  realDatasetRepo: { current: undefined as DatasetRepository | undefined }
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, { DatasetRepoToken: token }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    import('@fastgpt/dal/db/repos/dataset/repo'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  realDatasetRepo.current = actual.injectRepo(token);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: datasetRepoOverrides
  });
});

beforeEach(() => {
  vi.spyOn(aiConfig, 'getAiProxyBaseUrl').mockReturnValue(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetDalRepoOverrides(datasetRepoOverrides);
  await closeDbRuntime();
  configureDalRuntime({ dialect: 'mongo' });
});

const ownerOf = async (id: unknown) =>
  String((await findAppById(id as Types.ObjectId | string))?.tmbId);

const permOf = async (query: Record<string, unknown>) =>
  (await findOneResourcePermissionDoc(query))?.permission ?? null;

const createTeamHelpers = (teamId: string) => ({
  perms: (rows: Omit<ResourcePermissionRawDocInput, 'teamId'>[]) =>
    insertResourcePermissionDocs(rows.map((row) => ({ teamId, ...row }))),
  app: (tmbId: string, name: string, extra: Record<string, unknown> = {}) =>
    insertAppDoc({ teamId, tmbId, name, type: AppTypeEnum.simple, ...extra }),
  col: async (
    tmbId: string,
    datasetId: unknown,
    name: string,
    type = DatasetCollectionTypeEnum.virtual
  ) => {
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId: String(datasetId),
          name,
          nameSortKey: buildDatasetCollectionNameSortKey(name),
          type
        }
      ]
    });
    return collection;
  },
  key: (tmbId: string, type: ApiKeyTypeEnum, name: string, appId?: unknown) =>
    injectRepo(OpenApiRepoToken).create({
      data: {
        teamId,
        tmbId,
        type,
        name,
        ...(appId ? { appId: String(appId) } : {}),
        apiKey: `fg-${name.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}-${Math.random()}`
      }
    })
});

describe('transferTeamMemberResources', () => {
  it('transfers owned resources, merges ACLs (respecting inherited group perms), disables personal keys, deletes MCP keys, and routes app keys to app owners', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);

    const memberGroupRepo = injectRepo(MemberGroupRepoToken);
    const groupMemberRepo = injectRepo(GroupMemberRepoToken);
    const [groupA, groupB] = await Promise.all([
      memberGroupRepo.create({ data: { teamId, name: 'Group A' } }),
      memberGroupRepo.create({ data: { teamId, name: 'Group B' } })
    ]);
    await Promise.all([
      groupMemberRepo.create({
        data: { groupId: groupA._id, tmbId: leaving.tmbId, role: GroupMemberRole.owner }
      }),
      groupMemberRepo.create({
        data: { groupId: groupA._id, tmbId: target.tmbId, role: GroupMemberRole.member }
      }),
      groupMemberRepo.create({
        data: { groupId: groupB._id, tmbId: leaving.tmbId, role: GroupMemberRole.owner }
      })
    ]);

    const [
      ownedApp,
      ownerApp,
      deniedApp,
      groupManagedApp,
      workflowApp,
      pluginApp,
      hiddenApp,
      deletedApp
    ] = await Promise.all([
      seed.app(leaving.tmbId, 'Leaving App'),
      seed.app(owner.tmbId, 'Owner Shared App'),
      seed.app(owner.tmbId, 'Denied App'),
      seed.app(owner.tmbId, 'Group Managed App'),
      seed.app(leaving.tmbId, 'Leaving Workflow', { type: AppTypeEnum.workflow }),
      seed.app(leaving.tmbId, 'Leaving Plugin', { type: AppTypeEnum.mcpToolSet }),
      seed.app(leaving.tmbId, 'Hidden App', { type: AppTypeEnum.hidden }),
      seed.app(leaving.tmbId, 'Deleted App', { deleteTime: new Date() })
    ]);
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const mcpKey = await mcpKeyRepo.create({
      data: {
        teamId,
        tmbId: leaving.tmbId,
        name: 'MCP',
        apps: []
      }
    });
    const outLinkRepo = injectRepo(OutLinkRepoToken);
    const ownAppOutLink = await outLinkRepo.create({
      data: {
        shareId: `own-${Date.now()}`,
        teamId,
        tmbId: leaving.tmbId,
        appId: String(ownedApp._id),
        type: PublishChannelEnum.share,
        name: 'Own'
      }
    });
    const otherAppOutLink = await outLinkRepo.create({
      data: {
        shareId: `other-${Date.now()}`,
        teamId,
        tmbId: leaving.tmbId,
        appId: String(ownerApp._id),
        type: PublishChannelEnum.share,
        name: 'Other'
      }
    });
    const datasetRepo = injectRepo(DatasetRepoToken);
    const [enabledDs, disabledDs, managedDs, ownerSharedDs] = await Promise.all([
      datasetRepo.create({
        data: {
          teamId,
          tmbId: leaving.tmbId,
          name: 'Enabled Ds',
          type: DatasetTypeEnum.dataset,
          collectionPermissionEnabled: true
        }
      }),
      datasetRepo.create({
        data: {
          teamId,
          tmbId: leaving.tmbId,
          name: 'Disabled Ds',
          type: DatasetTypeEnum.dataset,
          collectionPermissionEnabled: false
        }
      }),
      datasetRepo.create({
        data: {
          teamId,
          tmbId: leaving.tmbId,
          name: 'Managed Ds',
          type: DatasetTypeEnum.feishu,
          collectionPermissionEnabled: true,
          apiDatasetServer: { permissionSync: true }
        }
      }),
      datasetRepo.create({
        data: {
          teamId,
          tmbId: owner.tmbId,
          name: 'Owner Shared Ds',
          type: DatasetTypeEnum.dataset
        }
      })
    ]);
    const [enabledCol, disabledCol, managedCol] = await Promise.all([
      seed.col(leaving.tmbId, enabledDs._id, 'Enabled Col'),
      seed.col(leaving.tmbId, disabledDs._id, 'Disabled Col'),
      seed.col(leaving.tmbId, managedDs._id, 'Managed Col')
    ]);
    const ownedSkill = await insertAgentSkillDoc({
      teamId,
      tmbId: leaving.tmbId,
      name: 'Leaving Skill',
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill
    });
    const [personalKey, ownAppKey, otherAppKey] = await Promise.all([
      seed.key(leaving.tmbId, ApiKeyTypeEnum.personal, 'Personal'),
      seed.key(leaving.tmbId, ApiKeyTypeEnum.app, 'Own App Key', ownedApp._id),
      seed.key(leaving.tmbId, ApiKeyTypeEnum.app, 'Other App Key', ownerApp._id)
    ]);

    await seed.perms([
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: ownedApp._id,
        permission: OwnerRoleVal
      },
      {
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: ownedApp._id,
        permission: ReadPermissionVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: ownerApp._id,
        permission: WritePermissionVal
      },
      {
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: ownerApp._id,
        permission: sumPer(ReadPermissionVal, AppReadChatLogRoleVal)
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: deniedApp._id,
        permission: NullRoleVal
      },
      // 接收人已通过 groupA 继承 ManageRoleVal，不固化为个人 ACL。
      {
        groupId: groupA._id,
        resourceType: PerResourceTypeEnum.app,
        resourceId: groupManagedApp._id,
        permission: ManageRoleVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: groupManagedApp._id,
        permission: ReadRoleVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: ownerSharedDs._id,
        permission: ManagePermissionVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: disabledCol._id,
        permission: ReadPermissionVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: managedCol._id,
        permission: WritePermissionVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.model,
        resourceName: 'gpt-4o-mini',
        permission: ReadPermissionVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.team,
        resourceId: null,
        permission: sumPer(TeamManagePermissionVal, TeamAppCreatePermissionVal)
      }
    ]);

    const result = await transferTeamMemberResources({
      teamId: teamId.toUpperCase(),
      fromTmbId: leaving.tmbId.toUpperCase(),
      toTmbId: target.tmbId.toUpperCase()
    });
    expect(result).toMatchObject({
      targetTmbId: target.tmbId,
      targetUserId: target.userId,
      isTargetTeamOwner: false,
      disabledPersonalApiKeyCount: 1,
      deletedMcpKeyCount: 1
    });
    expect(result.transferredResources).toEqual(
      expect.arrayContaining([
        { kind: 'agent', name: 'Leaving App' },
        { kind: 'workflow', name: 'Leaving Workflow' },
        { kind: 'plugin', name: 'Leaving Plugin' },
        { kind: 'dataset', name: 'Enabled Ds' },
        { kind: 'skill', name: 'Leaving Skill' },
        { kind: 'group', name: 'Group A' },
        { kind: 'group', name: 'Group B' }
      ])
    );
    expect(result.transferredResources.map((item) => item.name)).not.toEqual(
      expect.arrayContaining(['Hidden App', 'Deleted App'])
    );
    expect(result.appKeyChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyId: String(ownAppKey._id),
          fromTmbId: leaving.tmbId,
          toTmbId: target.tmbId
        }),
        expect.objectContaining({
          keyId: String(otherAppKey._id),
          fromTmbId: leaving.tmbId,
          toTmbId: owner.tmbId
        })
      ])
    );

    // 成员组所有权转移且不留双 owner；MCP Key 彻底删除。
    for (const group of [groupA, groupB]) {
      const rows = await groupMemberRepo.listByGroupIds({ groupIds: [group._id] });
      expect(rows).toHaveLength(1);
      expect(rows[0].tmbId).toBe(target.tmbId);
      expect(rows[0].role).toBe(GroupMemberRole.owner);
    }
    expect(await mcpKeyRepo.findById({ id: mcpKey._id })).toBeNull();

    // 资源与 Key 归属（外部托管集合保持原归属，个人 Key 停用且不转移）。
    for (const app of [ownedApp, workflowApp, pluginApp, hiddenApp, deletedApp]) {
      expect(await ownerOf(app._id)).toBe(target.tmbId);
    }
    expect((await outLinkRepo.findByIdInTeam({ id: ownAppOutLink._id, teamId }))?.tmbId).toBe(
      target.tmbId
    );
    expect((await outLinkRepo.findByIdInTeam({ id: otherAppOutLink._id, teamId }))?.tmbId).toBe(
      owner.tmbId
    );
    for (const ds of [enabledDs, disabledDs, managedDs]) {
      expect((await datasetRepo.findById({ id: ds._id }))?.tmbId).toBe(target.tmbId);
    }
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    expect((await collectionRepo.findById({ id: enabledCol._id }))?.tmbId).toBe(target.tmbId);
    expect((await collectionRepo.findById({ id: disabledCol._id }))?.tmbId).toBe(target.tmbId);
    expect((await collectionRepo.findById({ id: managedCol._id }))?.tmbId).toBe(leaving.tmbId);
    expect(String((await findAgentSkillById(ownedSkill._id))?.tmbId)).toBe(target.tmbId);

    const openApiRepo = injectRepo(OpenApiRepoToken);
    const personalAfter = await openApiRepo.findById({ id: personalKey._id });
    expect(personalAfter?.disabled).toBe(true);
    expect(personalAfter?.tmbId).toBe(leaving.tmbId);
    expect((await openApiRepo.findById({ id: ownAppKey._id }))?.tmbId).toBe(target.tmbId);
    expect((await openApiRepo.findById({ id: otherAppKey._id }))?.tmbId).toBe(owner.tmbId);

    // 离职者仅保留外部托管集合 ACL；接收人 ACL 按规则合并或跳过。
    const remaining = await findResourcePermissionDocs({ teamId, tmbId: leaving.tmbId });
    expect(remaining).toHaveLength(1);
    expect(String(remaining[0].resourceId)).toBe(String(managedCol._id));
    expect(remaining[0].permission).toBe(WritePermissionVal);

    const targetPerms: Array<[Record<string, unknown>, number | null | undefined]> = [
      [{ resourceType: PerResourceTypeEnum.app, resourceId: ownedApp._id }, OwnerRoleVal],
      [
        { resourceType: PerResourceTypeEnum.app, resourceId: ownerApp._id },
        sumPer(WritePermissionVal, ReadPermissionVal, AppReadChatLogRoleVal) ?? null
      ],
      [{ resourceType: PerResourceTypeEnum.app, resourceId: deniedApp._id }, null],
      [{ resourceType: PerResourceTypeEnum.app, resourceId: groupManagedApp._id }, null],
      [
        { resourceType: PerResourceTypeEnum.dataset, resourceId: ownerSharedDs._id },
        ManagePermissionVal
      ],
      [{ resourceType: PerResourceTypeEnum.model, resourceName: 'gpt-4o-mini' }, ReadPermissionVal],
      [{ resourceType: PerResourceTypeEnum.collection, resourceId: enabledCol._id }, OwnerRoleVal],
      [{ resourceType: PerResourceTypeEnum.collection, resourceId: disabledCol._id }, null],
      [{ resourceType: PerResourceTypeEnum.collection, resourceId: managedCol._id }, null],
      [{ resourceType: PerResourceTypeEnum.agentSkill, resourceId: ownedSkill._id }, OwnerRoleVal],
      [{ resourceType: PerResourceTypeEnum.team }, null]
    ];
    for (const [filter, expected] of targetPerms) {
      expect(await permOf({ teamId, tmbId: target.tmbId, ...filter })).toBe(expected);
    }
  });

  it('defaults to team owner, skips copying collaborator rows, and keeps app key routing to app owner', async () => {
    const {
      owner,
      members: [leaving, other]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);
    const [ownedApp, otherApp] = await Promise.all([
      seed.app(leaving.tmbId, 'Own App'),
      seed.app(other.tmbId, 'Other App')
    ]);
    const [personalKey, otherAppKey] = await Promise.all([
      seed.key(leaving.tmbId, ApiKeyTypeEnum.personal, 'Owner Default Personal'),
      seed.key(leaving.tmbId, ApiKeyTypeEnum.app, 'Owner Default Other App', otherApp._id)
    ]);
    await seed.perms([
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: otherApp._id,
        permission: WritePermissionVal
      }
    ]);

    const result = await transferTeamMemberResources({ teamId, fromTmbId: leaving.tmbId });
    expect(result).toMatchObject({
      targetTmbId: owner.tmbId,
      isTargetTeamOwner: true,
      disabledPersonalApiKeyCount: 1
    });
    expect(await ownerOf(ownedApp._id)).toBe(owner.tmbId);
    expect(
      await permOf({
        teamId,
        tmbId: owner.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: ownedApp._id
      })
    ).toBe(OwnerRoleVal);
    expect(
      await permOf({
        teamId,
        tmbId: owner.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: otherApp._id
      })
    ).toBeNull();
    expect(await countResourcePermissionDocs({ teamId, tmbId: leaving.tmbId })).toBe(0);
    const openApiRepo = injectRepo(OpenApiRepoToken);
    expect((await openApiRepo.findById({ id: personalKey._id }))?.disabled).toBe(true);
    expect((await openApiRepo.findById({ id: otherAppKey._id }))?.tmbId).toBe(other.tmbId);
  });

  it('rejects self-transfer (case-insensitive), inactive target, and cross-team target without mutating data', async () => {
    const teamA = await getFakeUsers(2);
    const seed = createTeamHelpers(teamA.owner.teamId);
    const otherUser = await injectRepo(UserRepoToken).create({
      data: { username: `cross-${Date.now()}`, password: 'pwd' }
    });
    const otherTeam = await injectRepo(TeamRepoToken).create({
      data: { name: 'Other Team', ownerId: otherUser._id }
    });
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const otherMember = await teamMemberRepo.create({
      data: {
        teamId: String(otherTeam._id),
        userId: String(otherUser._id),
        name: 'Other Owner',
        nameSortKey: buildTeamMemberNameSortKey('Other Owner'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });
    const [leaving, inactive] = teamA.members;
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId: teamA.owner.teamId,
      id: inactive.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });
    const app = await seed.app(leaving.tmbId, 'Protected');
    const personalKey = await seed.key(leaving.tmbId, ApiKeyTypeEnum.personal, 'Protected');
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const mcpKey = await mcpKeyRepo.create({
      data: {
        teamId: teamA.owner.teamId,
        tmbId: leaving.tmbId,
        name: 'Protected MCP',
        apps: []
      }
    });

    await expect(
      transferTeamMemberResources({
        teamId: teamA.owner.teamId,
        fromTmbId: leaving.tmbId.toUpperCase(),
        toTmbId: leaving.tmbId.toLowerCase()
      })
    ).rejects.toThrow('Cannot transfer resources to the leaving member');
    for (const badTarget of [inactive.tmbId, String(otherMember._id)]) {
      await expect(
        transferTeamMemberResources({
          teamId: teamA.owner.teamId,
          fromTmbId: leaving.tmbId,
          toTmbId: badTarget
        })
      ).rejects.toBe(TeamErrEnum.userNotActive);
    }
    expect(await ownerOf(app._id)).toBe(leaving.tmbId);
    expect((await injectRepo(OpenApiRepoToken).findById({ id: personalKey._id }))?.disabled).toBe(
      false
    );
    expect(await mcpKeyRepo.findById({ id: mcpKey._id })).not.toBeNull();
  });

  it('serializes collection handover against concurrent permissionSync enablement via collectionPermissionVersion write lock', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Concurrent Sync Ds',
        type: DatasetTypeEnum.apiDataset,
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com', authorization: 'secret' },
          permissionSync: false
        }
      }
    });
    const [ownedCol, sharedCol] = await Promise.all([
      seed.col(leaving.tmbId, dataset._id, 'Owned Col', DatasetCollectionTypeEnum.file),
      seed.col(owner.tmbId, dataset._id, 'Shared Col', DatasetCollectionTypeEnum.file)
    ]);
    await seed.perms([
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: ownedCol._id,
        permission: OwnerRoleVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: sharedCol._id,
        permission: WritePermissionVal
      }
    ]);

    const toggleSession = await connectionMongo.startSession();
    toggleSession.startTransaction();
    await connectionMongo.connection.collection('datasets').findOneAndUpdate(
      { _id: new Types.ObjectId(dataset._id), teamId: new Types.ObjectId(teamId) },
      {
        $inc: { collectionPermissionVersion: 1 },
        $set: { 'apiDatasetServer.permissionSync': true }
      },
      { session: toggleSession, returnDocument: 'after' }
    );

    let released = false;
    let commitPromise: Promise<void> | undefined;
    datasetRepoOverrides.lockCollectionPermissionMeta = vi.fn(
      (params: Parameters<DatasetRepository['lockCollectionPermissionMeta']>[0]) => {
        if (!released) {
          released = true;
          commitPromise = toggleSession.commitTransaction().then(() => toggleSession.endSession());
        }
        return realDatasetRepo.current!.lockCollectionPermissionMeta(params);
      }
    );
    try {
      await transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: target.tmbId
      });
      await commitPromise;
    } finally {
      resetDalRepoOverrides(datasetRepoOverrides);
      if (!released) {
        await toggleSession.abortTransaction();
        await toggleSession.endSession();
      }
    }

    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: ownedCol._id }))?.tmbId
    ).toBe(leaving.tmbId);
    expect(
      await permOf({
        teamId,
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: ownedCol._id
      })
    ).toBe(OwnerRoleVal);
    expect(
      await permOf({
        teamId,
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: sharedCol._id
      })
    ).toBe(WritePermissionVal);
    expect(
      await permOf({
        teamId,
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: { $in: [ownedCol._id, sharedCol._id] }
      })
    ).toBeNull();
    const finalDs = await connectionMongo.connection
      .collection('datasets')
      .findOne({ _id: new Types.ObjectId(dataset._id) });
    expect(finalDs?.apiDatasetServer?.permissionSync).toBe(true);
    expect(finalDs?.collectionPermissionVersion).toBeGreaterThanOrEqual(2);
  });

  it('历史缺失 name 的知识库目录在成员离职交接中仍能正常转移所有权', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const datasetRepo = injectRepo(DatasetRepoToken);
    const folder = await datasetRepo.create({
      data: {
        teamId,
        tmbId: leaving.tmbId,
        name: 'temporary-folder-name',
        type: DatasetTypeEnum.folder
      }
    });
    const dataset = await datasetRepo.create({
      data: {
        teamId,
        tmbId: leaving.tmbId,
        name: 'Normal Dataset',
        type: DatasetTypeEnum.dataset
      }
    });

    // 模拟历史库中缺失 name 字段的旧目录文档
    await connectionMongo.connection
      .collection('datasets')
      .updateOne({ _id: new Types.ObjectId(folder._id) }, { $unset: { name: '' } });

    const result = await transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });

    const rawFolder = await connectionMongo.connection
      .collection('datasets')
      .findOne({ _id: new Types.ObjectId(folder._id) });
    const rawDataset = await connectionMongo.connection
      .collection('datasets')
      .findOne({ _id: new Types.ObjectId(dataset._id) });
    expect(String(rawFolder?.tmbId)).toBe(target.tmbId);
    expect(String(rawDataset?.tmbId)).toBe(target.tmbId);
    expect(result.transferredResources).toEqual(
      expect.arrayContaining([
        { kind: 'datasetFolder', name: '' },
        { kind: 'dataset', name: 'Normal Dataset' }
      ])
    );
  });

  it('transfers resources even when the target member has a malformed non-string name', async () => {
    const { owner, members } = await getFakeUsers(2);
    const [leaving, target] = members;
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: leaving.tmbId,
      name: 'App for malformed target',
      type: AppTypeEnum.simple
    });

    await connectionMongo.connection
      .collection(TeamMemberCollectionName)
      .updateOne({ _id: new Types.ObjectId(target.tmbId) }, { $set: { name: 12345 } });

    const result = await transferTeamMemberResources({
      teamId: owner.teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });

    expect(await ownerOf(app._id)).toBe(target.tmbId);
    expect(result.transferredResources).toContainEqual({
      kind: 'agent',
      name: 'App for malformed target'
    });
  });

  it('transfers soft-deleted legacy apps with unknown types or non-Date deleteTime and omits them from notifications without rolling back', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const activeApp = await insertAppDoc({
      teamId,
      tmbId: leaving.tmbId,
      name: 'Active App',
      type: AppTypeEnum.simple
    });
    const deletedUnknownId = new Types.ObjectId();
    const stringDeletedAppId = new Types.ObjectId();
    await connectionMongo.connection.db!.collection(APP_COLLECTION_NAME).insertMany([
      {
        _id: deletedUnknownId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(leaving.tmbId),
        type: 'legacy_deleted_type',
        deleteTime: new Date('2026-01-01T00:00:00.000Z')
      },
      {
        _id: stringDeletedAppId,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(leaving.tmbId),
        name: 'Legacy String DeleteTime App',
        type: AppTypeEnum.simple,
        deleteTime: 'not-a-date'
      }
    ]);

    const result = await transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });

    expect(await ownerOf(activeApp._id)).toBe(target.tmbId);
    expect(await ownerOf(deletedUnknownId)).toBe(target.tmbId);
    expect(await ownerOf(stringDeletedAppId)).toBe(target.tmbId);
    expect(result.transferredResources).toEqual([{ kind: 'agent', name: 'Active App' }]);
  });

  it('routes transferTeamMemberResources to OceanBase in hybrid mode (zero Mongo writes) and completes normally after restoring Mongo mode', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);

    const app = await seed.app(leaving.tmbId, 'Hybrid Protected Transfer App');
    const personalKey = await seed.key(leaving.tmbId, ApiKeyTypeEnum.personal, 'Hybrid Personal');
    const appKey = await seed.key(leaving.tmbId, ApiKeyTypeEnum.app, 'Hybrid App', app._id);
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const mcpKey = await mcpKeyRepo.create({
      data: {
        teamId,
        tmbId: leaving.tmbId,
        name: 'Hybrid Protected MCP',
        apps: []
      }
    });
    const memberGroupRepo = injectRepo(MemberGroupRepoToken);
    const groupMemberRepo = injectRepo(GroupMemberRepoToken);
    const orgRepo = injectRepo(OrgRepoToken);
    const orgMemberRepo = injectRepo(OrgMemberRepoToken);

    const group = await memberGroupRepo.create({
      data: { teamId, name: 'Hybrid Leaving Group' }
    });
    await groupMemberRepo.create({
      data: { groupId: group._id, tmbId: leaving.tmbId, role: GroupMemberRole.owner }
    });
    const org = await orgRepo.create({
      data: { teamId, name: 'Hybrid Dept', path: '/hybrid-dept', pathId: 'hybrid-dept' }
    });
    await orgMemberRepo.createMany({
      items: [{ teamId, orgId: org._id, tmbId: leaving.tmbId }]
    });

    await closeDbRuntime();
    const mockOb = createMockOceanBaseKysely((query) =>
      query.sql.toLowerCase().startsWith('select')
        ? { rows: [] }
        : { rows: [], numAffectedRows: BigInt(1) }
    );
    const obTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');

    try {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: obTxSpy
      });
      expect(getDbRuntime().dialect).toBe('oceanbase');
      expect(getDbRuntime('mongo').dialect).toBe('mongo');
      expect(TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS).toContain(TmpDataRepoToken);
      expect(TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS).toContain(AIModelRepoToken);
      expect(TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS).toContain(AIModelCatalogRepoToken);
      expect(TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS).toContain(ModelStatusProbeRecordRepoToken);

      const transferAttempt = transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: target.tmbId
      });
      await expect(transferAttempt).rejects.toBe(TeamErrEnum.userNotActive);
      expect(obTxSpy).toHaveBeenCalledTimes(1);
      expect(
        mockOb.queries.some((query) => query.sql.toLowerCase().includes('`team_members`'))
      ).toBe(true);
      expect(mongoStartSessionSpy).not.toHaveBeenCalled();
      expect(await ownerOf(app._id)).toBe(leaving.tmbId);
    } finally {
      mongoStartSessionSpy.mockRestore();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }

    const openApiRepo = injectRepo(OpenApiRepoToken);
    expect(await ownerOf(app._id)).toBe(leaving.tmbId);
    const personalBeforeRestore = await openApiRepo.findById({ id: personalKey._id });
    expect(personalBeforeRestore?.disabled).toBe(false);
    expect(personalBeforeRestore?.tmbId).toBe(leaving.tmbId);
    expect((await openApiRepo.findById({ id: appKey._id }))?.tmbId).toBe(leaving.tmbId);
    expect(await mcpKeyRepo.findById({ id: mcpKey._id })).not.toBeNull();
    // 混合模式拒绝发生在事务回调前，群组所有权与组织关系均未被部分写入
    expect(
      (await groupMemberRepo.findByGroupAndTmb({ groupId: group._id, tmbId: leaving.tmbId }))?.role
    ).toBe(GroupMemberRole.owner);
    expect(
      await orgMemberRepo.listOrgIdsByTeamAndTmb({ teamId, tmbId: leaving.tmbId })
    ).toHaveLength(1);

    const result = await transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });
    expect(result).toMatchObject({
      targetTmbId: target.tmbId,
      disabledPersonalApiKeyCount: 1,
      deletedMcpKeyCount: 1
    });
    expect(await ownerOf(app._id)).toBe(target.tmbId);
    expect((await openApiRepo.findById({ id: personalKey._id }))?.disabled).toBe(true);
    expect((await openApiRepo.findById({ id: appKey._id }))?.tmbId).toBe(target.tmbId);
    expect(await mcpKeyRepo.findById({ id: mcpKey._id })).toBeNull();
    expect(
      (await groupMemberRepo.findByGroupAndTmb({ groupId: group._id, tmbId: target.tmbId }))?.role
    ).toBe(GroupMemberRole.owner);
  });

  it('deletes leaving member private team models, cleans their ACL and probe history, clears AI Proxy channels synchronously, and preserves target models and shared model ACLs', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const probeRepo = injectRepo(ModelStatusProbeRecordRepoToken);
    const leavingGroupId = getMemberGroupId(leaving.tmbId);
    const targetGroupId = getMemberGroupId(target.tmbId);
    const channelStore = new Map<string, number[]>([
      [leavingGroupId, [501, 502]],
      [targetGroupId, [601]]
    ]);
    const baseUrlSpy = vi
      .spyOn(aiConfig, 'getAiProxyBaseUrl')
      .mockReturnValue('https://aiproxy.test/v1');
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    const groupSpy = vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () =>
            (channelStore.get(gid) ?? []).map((id) => ({
              id,
              name: `ch-${id}`,
              group_id: gid
            }))
          ),
          batchDelete: vi.fn(async (ids: number[]) => {
            const idSet = new Set(ids);
            channelStore.set(
              gid,
              (channelStore.get(gid) ?? []).filter((id) => !idSet.has(id))
            );
          })
        }
      };
    });

    const [leavingPrivateModel, targetPrivateModel] = await Promise.all([
      aiModelRepo.create({
        data: {
          model: `leaving-private-${Date.now()}`,
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Leaving Private LLM',
          scope: ModelScopeEnum.team,
          teamId,
          tmbId: leaving.tmbId
        }
      }),
      aiModelRepo.create({
        data: {
          model: `target-private-${Date.now()}`,
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Target Private LLM',
          scope: ModelScopeEnum.team,
          teamId,
          tmbId: target.tmbId
        }
      })
    ]);

    const probeTime = new Date();
    await probeRepo.create({
      data: {
        modelId: leavingPrivateModel._id,
        name: leavingPrivateModel.name,
        model: leavingPrivateModel.model,
        provider: leavingPrivateModel.provider,
        type: ModelTypeEnum.llm,
        status: ModelStatusProbeStatusEnum.green,
        latencyMs: 85,
        attempts: 1,
        startedAt: probeTime,
        requestStartedAt: probeTime,
        requestEndedAt: probeTime
      }
    });
    await seed.perms([
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: leavingPrivateModel._id,
        permission: OwnerRoleVal
      },
      {
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: leavingPrivateModel._id,
        permission: ReadPermissionVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.model,
        resourceName: 'gpt-4o-shared',
        permission: ReadPermissionVal
      }
    ]);

    try {
      await transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: target.tmbId
      });
    } finally {
      groupSpy.mockRestore();
      baseUrlSpy.mockRestore();
    }

    // 离职成员的私有模型被软删且不转移，关联 ACL、探测记录与 AI Proxy 分组渠道一并清除
    expect(
      await aiModelRepo.findByIdInScope({
        modelId: leavingPrivateModel._id,
        scope: { scope: ModelScopeEnum.team, teamId }
      })
    ).toBeNull();
    expect(
      await countResourcePermissionDocs({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: new Types.ObjectId(leavingPrivateModel._id)
      })
    ).toBe(0);
    expect(
      await probeRepo.findLatestStatusByModelId({
        modelId: leavingPrivateModel._id,
        minRequestEndedAt: new Date(probeTime.getTime() - 60_000)
      })
    ).toBeNull();
    expect(channelStore.get(leavingGroupId)).toEqual([]);

    // 接收人自有私有模型、AI Proxy 渠道不受影响，离职成员对共享/系统模型的 ACL 照常转移
    expect(
      await aiModelRepo.findByIdInScope({
        modelId: targetPrivateModel._id,
        scope: { scope: ModelScopeEnum.team, teamId, tmbId: target.tmbId }
      })
    ).not.toBeNull();
    expect(channelStore.get(targetGroupId)).toEqual([601]);
    expect(
      await permOf({
        teamId,
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.model,
        resourceName: 'gpt-4o-shared'
      })
    ).toBe(ReadPermissionVal);
  });

  it('aborts and rolls back self-managed transfer transaction when member channel lock loses lease before commit', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const aiModelRepo = injectRepo(AIModelRepoToken);

    const app = await insertAppDoc({
      teamId,
      tmbId: leaving.tmbId,
      name: 'Lease Lost Transfer App',
      type: AppTypeEnum.simple
    });
    const privateModel = await aiModelRepo.create({
      data: {
        model: `lease-lost-private-${Date.now()}`,
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        name: 'Lease Lost Private LLM',
        scope: ModelScopeEnum.team,
        teamId,
        tmbId: leaving.tmbId
      }
    });

    const baseUrlSpy = vi
      .spyOn(aiConfig, 'getAiProxyBaseUrl')
      .mockReturnValue('https://aiproxy.test/v1');
    const originalGroup = aiProxyClient.group.bind(aiProxyClient);
    const groupSpy = vi.spyOn(aiProxyClient, 'group').mockImplementation((gid: string) => {
      const base = originalGroup(gid);
      return {
        ...base,
        channels: {
          ...base.channels,
          listAll: vi.fn(async () => [])
        }
      };
    });
    let assertCount = 0;
    const leaseSpy = vi
      .spyOn(LeaseCache.prototype, 'withConcurrency')
      .mockImplementationOnce(async ({ key, label, fn }) => {
        const controller = new AbortController();
        const lostError = new RedisLeaseLostError({
          key: `lock:concurrency:${key}`,
          label
        });
        return fn({
          signal: controller.signal,
          assertValid: () => {
            assertCount += 1;
            // 前两次校验位于清渠阶段（listAll 前后），第 3 次位于事务提交前，确保触发真实 DB 事务回滚
            if (assertCount <= 2) return;
            if (!controller.signal.aborted) {
              controller.abort(lostError);
            }
            throw lostError;
          }
        });
      });

    try {
      const err = await transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: target.tmbId
      }).catch((error) => error);
      expect(err).toBeInstanceOf(UserError);
      expect(err.message).toBe(ModelErrEnum.channelWriteBusy);
      expect(assertCount).toBe(3);
    } finally {
      leaseSpy.mockRestore();
      groupSpy.mockRestore();
      baseUrlSpy.mockRestore();
    }

    // 事务已完整回滚：应用仍归属原成员、私有模型未被软删
    expect(await ownerOf(app._id)).toBe(leaving.tmbId);
    expect(
      await aiModelRepo.findByIdInScope({
        modelId: privateModel._id,
        scope: { scope: ModelScopeEnum.team, teamId, tmbId: leaving.tmbId }
      })
    ).not.toBeNull();
  });
});
