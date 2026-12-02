import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import {
  ManagePermissionVal,
  ManageRoleVal,
  NullRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  ReadRoleVal,
  WritePermissionVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import {
  TeamAppCreatePermissionVal,
  TeamManagePermissionVal
} from '@fastgpt/global/support/permission/user/constant';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoMcpKey } from '@fastgpt/service/support/mcp/schema';
import { MongoOpenApi } from '@fastgpt/service/support/openapi/schema';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import { getTmbPermission } from '@fastgpt/service/support/permission/controller';
import { MongoGroupMemberModel } from '@fastgpt/service/support/permission/memberGroup/groupMemberSchema';
import { MongoMemberGroupModel } from '@fastgpt/service/support/permission/memberGroup/memberGroupSchema';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { transferTeamMemberResources } from '@fastgpt/service/support/user/team/transfer';
import { getFakeUsers } from '@test/datas/users';
import { describe, expect, it, vi } from 'vitest';

const ownerOf = async (model: { findById: (id: unknown) => any }, id: unknown) =>
  String((await model.findById(id).lean())?.tmbId);

const permOf = async (query: Record<string, unknown>) =>
  (await MongoResourcePermission.findOne(query).lean())?.permission ?? null;

const createTeamHelpers = (teamId: string) => ({
  perms: (rows: Record<string, unknown>[]) =>
    MongoResourcePermission.create(rows.map((row) => ({ teamId, ...row }))),
  app: (tmbId: string, name: string) =>
    MongoApp.create({ teamId, tmbId, name, type: AppTypeEnum.simple }),
  col: (params: {
    tmbId: string;
    datasetId: unknown;
    name: string;
    type?: DatasetCollectionTypeEnum;
  }) =>
    MongoDatasetCollection.create({
      teamId,
      type: DatasetCollectionTypeEnum.virtual,
      ...params
    }),
  key: (params: { tmbId: string; type: ApiKeyTypeEnum; name: string; appId?: unknown }) =>
    MongoOpenApi.create({
      teamId,
      apiKey: `fg-${params.name.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}-${Math.random()}`,
      ...params
    })
});

describe('transferTeamMemberResources', () => {
  it('transfers owned resources, merges resource permissions, disables personal keys, and hands over app keys to app owners', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);

    const [groupA, groupB] = await MongoMemberGroupModel.create([
      { teamId, name: 'Group A' },
      { teamId, name: 'Group B' }
    ]);
    await MongoGroupMemberModel.create([
      { groupId: groupA._id, tmbId: leaving.tmbId, role: GroupMemberRole.owner },
      { groupId: groupA._id, tmbId: target.tmbId, role: GroupMemberRole.member },
      { groupId: groupB._id, tmbId: leaving.tmbId, role: GroupMemberRole.owner }
    ]);

    const [ownedApp, ownerApp, deniedApp, workflowApp, pluginApp, hiddenApp, deletedApp] =
      await Promise.all([
        seed.app(leaving.tmbId, 'Leaving App'),
        seed.app(owner.tmbId, 'Owner Shared App'),
        seed.app(owner.tmbId, 'Denied App'),
        MongoApp.create({
          teamId,
          tmbId: leaving.tmbId,
          name: 'Leaving Workflow',
          type: AppTypeEnum.workflow
        }),
        MongoApp.create({
          teamId,
          tmbId: leaving.tmbId,
          name: 'Leaving Plugin',
          type: AppTypeEnum.mcpToolSet
        }),
        MongoApp.create({
          teamId,
          tmbId: leaving.tmbId,
          name: 'Hidden App',
          type: AppTypeEnum.hidden
        }),
        MongoApp.create({
          teamId,
          tmbId: leaving.tmbId,
          name: 'Deleted App',
          type: AppTypeEnum.simple,
          deleteTime: new Date()
        })
      ]);
    const mcpKey = await MongoMcpKey.create({
      teamId,
      tmbId: leaving.tmbId,
      name: 'Leaving MCP',
      apps: []
    });
    const [ownAppOutLink, otherAppOutLink] = await MongoOutLink.create([
      {
        shareId: `share-own-${Date.now()}`,
        teamId,
        tmbId: leaving.tmbId,
        appId: ownedApp._id,
        type: PublishChannelEnum.share,
        name: 'Own'
      },
      {
        shareId: `share-other-${Date.now()}`,
        teamId,
        tmbId: leaving.tmbId,
        appId: ownerApp._id,
        type: PublishChannelEnum.share,
        name: 'Other'
      }
    ]);
    const [enabledDs, disabledDs, managedDs, ownerSharedDs] = await MongoDataset.create([
      {
        teamId,
        tmbId: leaving.tmbId,
        name: 'Enabled Ds',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true
      },
      {
        teamId,
        tmbId: leaving.tmbId,
        name: 'Disabled Ds',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: false
      },
      {
        teamId,
        tmbId: leaving.tmbId,
        name: 'Managed Ds',
        type: DatasetTypeEnum.feishu,
        collectionPermissionEnabled: true,
        apiDatasetServer: { permissionSync: true }
      },
      { teamId, tmbId: owner.tmbId, name: 'Owner Shared Ds', type: DatasetTypeEnum.dataset }
    ]);
    const [enabledCol, disabledCol, managedCol] = await Promise.all([
      seed.col({ tmbId: leaving.tmbId, datasetId: enabledDs._id, name: 'Enabled Col' }),
      seed.col({ tmbId: leaving.tmbId, datasetId: disabledDs._id, name: 'Disabled Col' }),
      seed.col({ tmbId: leaving.tmbId, datasetId: managedDs._id, name: 'Managed Col' })
    ]);
    const ownedSkill = await MongoAgentSkills.create({
      teamId,
      tmbId: leaving.tmbId,
      name: 'Leaving Skill',
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill
    });
    const [personalKey, ownAppKey, otherAppKey] = await Promise.all([
      seed.key({ tmbId: leaving.tmbId, type: ApiKeyTypeEnum.personal, name: 'Personal' }),
      seed.key({
        tmbId: leaving.tmbId,
        type: ApiKeyTypeEnum.app,
        name: 'Own App Key',
        appId: ownedApp._id
      }),
      seed.key({
        tmbId: leaving.tmbId,
        type: ApiKeyTypeEnum.app,
        name: 'Other App Key',
        appId: ownerApp._id
      })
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
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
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
    expect(await ownerOf(MongoApp, workflowApp._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoApp, pluginApp._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoApp, hiddenApp._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoApp, deletedApp._id)).toBe(target.tmbId);
    expect(await MongoMcpKey.findById(mcpKey._id).lean()).toBeNull();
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

    // 成员组所有权转移且不留双 owner。
    for (const group of [groupA, groupB]) {
      const rows = await MongoGroupMemberModel.find({ groupId: group._id }).lean();
      expect(rows).toHaveLength(1);
      expect(String(rows[0].tmbId)).toBe(target.tmbId);
      expect(rows[0].role).toBe(GroupMemberRole.owner);
    }

    // 资源与 API Key 归属（外部托管集合保持原归属，个人 Key 停用且不转移）。
    expect(await ownerOf(MongoApp, ownedApp._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoOutLink, ownAppOutLink._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoOutLink, otherAppOutLink._id)).toBe(owner.tmbId);
    for (const ds of [enabledDs, disabledDs, managedDs]) {
      expect(await ownerOf(MongoDataset, ds._id)).toBe(target.tmbId);
    }
    expect(await ownerOf(MongoDatasetCollection, enabledCol._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoDatasetCollection, disabledCol._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoDatasetCollection, managedCol._id)).toBe(leaving.tmbId);
    expect(await ownerOf(MongoAgentSkills, ownedSkill._id)).toBe(target.tmbId);

    const personalAfter = await MongoOpenApi.findById(personalKey._id).lean();
    expect(personalAfter?.disabled).toBe(true);
    expect(String(personalAfter?.tmbId)).toBe(leaving.tmbId);
    expect(await ownerOf(MongoOpenApi, ownAppKey._id)).toBe(target.tmbId);
    expect(await ownerOf(MongoOpenApi, otherAppKey._id)).toBe(owner.tmbId);

    // 仅保留外部托管集合 ACL；非托管与各类资源 ACL 按规则合并或清理，团队权限不转移。
    const remaining = await MongoResourcePermission.find({ teamId, tmbId: leaving.tmbId }).lean();
    expect(remaining).toHaveLength(1);
    expect(String(remaining[0].resourceId)).toBe(String(managedCol._id));
    expect(remaining[0].permission).toBe(WritePermissionVal);

    const targetPerms: Array<[Record<string, unknown>, number | null]> = [
      [{ resourceType: PerResourceTypeEnum.app, resourceId: ownedApp._id }, OwnerRoleVal],
      [
        { resourceType: PerResourceTypeEnum.app, resourceId: ownerApp._id },
        sumPer(WritePermissionVal, ReadPermissionVal, AppReadChatLogRoleVal)
      ],
      [{ resourceType: PerResourceTypeEnum.app, resourceId: deniedApp._id }, null],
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
      seed.key({
        tmbId: leaving.tmbId,
        type: ApiKeyTypeEnum.personal,
        name: 'Owner Default Personal'
      }),
      seed.key({
        tmbId: leaving.tmbId,
        type: ApiKeyTypeEnum.app,
        name: 'Owner Default Other App',
        appId: otherApp._id
      })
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
    expect(await ownerOf(MongoApp, ownedApp._id)).toBe(owner.tmbId);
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
    expect(await MongoResourcePermission.countDocuments({ teamId, tmbId: leaving.tmbId })).toBe(0);
    expect((await MongoOpenApi.findById(personalKey._id).lean())?.disabled).toBe(true);
    expect(await ownerOf(MongoOpenApi, otherAppKey._id)).toBe(other.tmbId);
  });

  it('rejects self-transfer, inactive target, and cross-team target without mutating data', async () => {
    const teamA = await getFakeUsers(2);
    const seed = createTeamHelpers(teamA.owner.teamId);
    const otherUser = await MongoUser.create({ username: `cross-${Date.now()}`, password: 'pwd' });
    const otherTeam = await MongoTeam.create({ name: 'Other Team', ownerId: otherUser._id });
    const otherMember = await MongoTeamMember.create({
      teamId: otherTeam._id,
      userId: otherUser._id,
      name: 'Other Owner',
      role: 'owner',
      status: TeamMemberStatusEnum.active
    });
    const [leaving, inactive] = teamA.members;
    await MongoTeamMember.updateOne(
      { _id: inactive.tmbId },
      { $set: { status: TeamMemberStatusEnum.leave } }
    );
    const app = await seed.app(leaving.tmbId, 'Protected');
    const personalKey = await seed.key({
      tmbId: leaving.tmbId,
      type: ApiKeyTypeEnum.personal,
      name: 'Protected'
    });
    const mcpKey = await MongoMcpKey.create({
      teamId: teamA.owner.teamId,
      tmbId: leaving.tmbId,
      name: 'Protected MCP',
      apps: []
    });

    await expect(
      transferTeamMemberResources({
        teamId: teamA.owner.teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: leaving.tmbId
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
    expect(await ownerOf(MongoApp, app._id)).toBe(leaving.tmbId);
    expect((await MongoOpenApi.findById(personalKey._id).lean())?.disabled).toBe(false);
    expect(await MongoMcpKey.findById(mcpKey._id).lean()).not.toBeNull();
  });

  it('allows handing over app keys to a forbidden app owner in the same team during another member departure', async () => {
    const {
      owner,
      members: [leaving, forbiddenOwner, target]
    } = await getFakeUsers(3);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);
    const app = await seed.app(forbiddenOwner.tmbId, 'Disabled Owner App');
    await MongoTeamMember.updateOne(
      { _id: forbiddenOwner.tmbId },
      { $set: { status: TeamMemberStatusEnum.forbidden } }
    );
    const appKey = await seed.key({
      tmbId: leaving.tmbId,
      type: ApiKeyTypeEnum.app,
      name: 'Cross Key',
      appId: app._id
    });

    const result = await transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });
    expect(result.appKeyChanges).toEqual([
      expect.objectContaining({
        keyId: String(appKey._id),
        fromTmbId: leaving.tmbId,
        toTmbId: forbiddenOwner.tmbId
      })
    ]);
    expect(await ownerOf(MongoOpenApi, appKey._id)).toBe(forbiddenOwner.tmbId);
  });

  it('uses effective capability mapping for inherited group roles without pinning ManageRoleVal while merging partial inheritance', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);
    const [groupManagedApp, groupWriteApp] = await Promise.all([
      seed.app(owner.tmbId, 'Group Managed App'),
      seed.app(owner.tmbId, 'Group Write App')
    ]);
    const managerGroup = await MongoMemberGroupModel.create({ teamId, name: 'App Managers' });
    await MongoGroupMemberModel.create({
      groupId: managerGroup._id,
      tmbId: target.tmbId,
      role: GroupMemberRole.member
    });
    await seed.perms([
      {
        groupId: managerGroup._id,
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
        groupId: managerGroup._id,
        resourceType: PerResourceTypeEnum.app,
        resourceId: groupWriteApp._id,
        permission: WriteRoleVal
      },
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: groupWriteApp._id,
        permission: AppReadChatLogRoleVal
      }
    ]);

    await transferTeamMemberResources({ teamId, fromTmbId: leaving.tmbId, toTmbId: target.tmbId });

    // 组继承的 ManageRoleVal 已覆盖 ReadRoleVal：不固化个人 ACL，撤销组权限后即时失效。
    expect(
      await permOf({
        teamId,
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: groupManagedApp._id
      })
    ).toBeNull();
    const checkManagedPer = async () =>
      new AppPermission({
        role: await getTmbPermission({
          teamId,
          tmbId: target.tmbId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(groupManagedApp._id)
        })
      });
    expect((await checkManagedPer()).hasManagePer).toBe(true);
    await MongoResourcePermission.deleteOne({
      teamId,
      groupId: managerGroup._id,
      resourceType: PerResourceTypeEnum.app,
      resourceId: groupManagedApp._id
    });
    expect((await checkManagedPer()).hasReadPer).toBe(false);

    // 组继承 WriteRoleVal 未覆盖 AppReadChatLogRoleVal：合并为个人行保留两项能力。
    const mergedPerm = await permOf({
      teamId,
      tmbId: target.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: groupWriteApp._id
    });
    expect(mergedPerm).toBe(sumPer(WriteRoleVal, AppReadChatLogRoleVal));
    const effective = new AppPermission({ role: mergedPerm ?? undefined });
    expect(effective.hasWritePer && effective.hasReadChatLogPer).toBe(true);
  });

  it('serializes collection handover against concurrent permissionSync enablement via collectionPermissionVersion write lock', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);
    const dataset = await MongoDataset.create({
      teamId,
      tmbId: owner.tmbId,
      name: 'Concurrent Sync Ds',
      type: DatasetTypeEnum.apiDataset,
      collectionPermissionEnabled: true,
      apiDatasetServer: {
        apiServer: { baseUrl: 'https://example.com', authorization: 'secret' },
        permissionSync: false
      }
    });
    const [ownedCol, sharedCol] = await Promise.all([
      seed.col({
        tmbId: leaving.tmbId,
        datasetId: dataset._id,
        name: 'Owned Col',
        type: DatasetCollectionTypeEnum.file
      }),
      seed.col({
        tmbId: owner.tmbId,
        datasetId: dataset._id,
        name: 'Shared Col',
        type: DatasetCollectionTypeEnum.file
      })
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
        permission: WriteRoleVal
      }
    ]);

    const toggleSession = await connectionMongo.startSession();
    toggleSession.startTransaction();
    await MongoDataset.findOneAndUpdate(
      { _id: dataset._id, teamId },
      {
        $inc: { collectionPermissionVersion: 1 },
        $set: { 'apiDatasetServer.permissionSync': true }
      },
      { session: toggleSession, new: true }
    ).lean();

    let released = false;
    let commitPromise: Promise<void> | undefined;
    const orig = MongoDataset.findOneAndUpdate.bind(MongoDataset);
    const lockSpy = vi
      .spyOn(MongoDataset, 'findOneAndUpdate')
      .mockImplementation((...args: any[]) => {
        if (!released) {
          released = true;
          commitPromise = toggleSession.commitTransaction().then(() => toggleSession.endSession());
        }
        return (orig as any)(...args);
      });
    try {
      await transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId,
        toTmbId: target.tmbId
      });
      await commitPromise;
    } finally {
      lockSpy.mockRestore();
      if (!released) {
        await toggleSession.abortTransaction();
        await toggleSession.endSession();
      }
    }

    expect(await ownerOf(MongoDatasetCollection, ownedCol._id)).toBe(leaving.tmbId);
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
    ).toBe(WriteRoleVal);
    expect(
      await permOf({
        teamId,
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: { $in: [ownedCol._id, sharedCol._id] }
      })
    ).toBeNull();
    const finalDs = await MongoDataset.findById(dataset._id).lean();
    expect(finalDs?.apiDatasetServer?.permissionSync).toBe(true);
    expect(finalDs?.collectionPermissionVersion).toBeGreaterThanOrEqual(2);
  });

  it('treats uppercase and lowercase entity IDs identically for self-transfer guard and permission merging', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const seed = createTeamHelpers(teamId);
    const sharedApp = await seed.app(owner.tmbId, 'Case App');
    await seed.perms([
      {
        tmbId: leaving.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: sharedApp._id,
        permission: WritePermissionVal
      }
    ]);

    await expect(
      transferTeamMemberResources({
        teamId,
        fromTmbId: leaving.tmbId.toUpperCase(),
        toTmbId: leaving.tmbId.toLowerCase()
      })
    ).rejects.toThrow('Cannot transfer resources to the leaving member');

    const result = await transferTeamMemberResources({
      teamId: teamId.toUpperCase(),
      fromTmbId: leaving.tmbId.toUpperCase(),
      toTmbId: target.tmbId.toUpperCase()
    });
    expect(result.targetTmbId).toBe(target.tmbId);
    expect(
      await permOf({
        teamId,
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: sharedApp._id
      })
    ).toBe(WritePermissionVal);
  });
});
