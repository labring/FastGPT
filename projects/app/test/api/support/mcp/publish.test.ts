import { beforeEach, describe, expect, it, vi } from 'vitest';
import createHandler from '@/pages/api/support/mcp/create';
import deleteHandler from '@/pages/api/support/mcp/delete';
import listHandler from '@/pages/api/support/mcp/list';
import toolListHandler from '@/pages/api/support/mcp/server/toolList';
import updateHandler from '@/pages/api/support/mcp/update';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { TeamApikeyCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import { createAppVersionDoc } from '@test/utils/appVersionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

const lock = vi.hoisted(() => ({ beforeCreate: undefined as undefined | (() => Promise<void>) }));
vi.mock('@fastgpt/service/support/user/lock', () => ({
  withTeamLock: vi.fn(async (_teamId, fn) => {
    await lock.beforeCreate?.();
    return fn();
  })
}));

describe('support/mcp publish management', () => {
  const mcpKeyRepo = injectRepo(McpKeyRepoToken);

  beforeEach(() => {
    lock.beforeCreate = undefined;
  });
  it('returns only MCP publications created by the current member', async () => {
    const { manager, members } = await getFakeUsers(1);
    const [member] = members;
    await mcpKeyRepo.create({
      data: {
        teamId: manager.teamId,
        tmbId: manager.tmbId,
        name: 'manager mcp',
        apps: []
      }
    });
    await mcpKeyRepo.create({
      data: {
        teamId: member.teamId,
        tmbId: member.tmbId,
        name: 'member mcp',
        apps: []
      }
    });

    const result = await Call(listHandler, { auth: manager });

    expect(result.code).toBe(200);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].name).toBe('manager mcp');
    expect(result.data[0].authProxy).toBe(false);
  });

  it('allows a team owner to publish and list an Agent V2 tool with authProxy enabled', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'owner app',
      type: AppTypeEnum.chatAgent
    });

    const result = await Call(createHandler, {
      auth: owner,
      body: {
        name: 'owner proxy mcp',
        authProxy: true,
        apps: [
          {
            appId: String(app._id),
            appName: app.name,
            toolName: 'owner_tool',
            description: 'Owner tool'
          }
        ]
      }
    });

    expect(result.code).toBe(200);
    const createdList = await mcpKeyRepo.listByScope({
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const created = createdList.find((item) => item.name === 'owner proxy mcp');
    if (!created) throw new Error('Expected the Agent V2 MCP publication');
    expect(created.authProxy).toBe(true);

    const tools = await Call(toolListHandler, { query: { key: created.key } });
    expect(tools.code).toBe(200);
    expect(tools.data).toEqual([
      expect.objectContaining({
        name: 'owner_tool',
        inputSchema: expect.objectContaining({ required: ['question'] })
      })
    ]);
  });

  it('rejects authProxy when a non-owner publishes MCP', async () => {
    const { members } = await getFakeUsers(1);
    const [member] = members;
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamApikeyCreatePermissionVal
    });
    const app = await insertAppDoc({
      teamId: member.teamId,
      tmbId: member.tmbId,
      name: 'member app',
      type: AppTypeEnum.simple
    });

    const result = await Call(createHandler, {
      auth: member,
      body: {
        name: 'member proxy mcp',
        authProxy: true,
        apps: [
          {
            appId: String(app._id),
            appName: app.name,
            toolName: 'member_tool',
            description: 'Member tool'
          }
        ]
      }
    });

    expect(result.code).toBe(500);
    const list = await mcpKeyRepo.listByScope({ teamId: member.teamId });
    expect(list.find((item) => item.name === 'member proxy mcp')).toBeUndefined();
  });

  it('allows the owner to enable authProxy on their MCP publication', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'owner update app',
      type: AppTypeEnum.simple
    });
    const mcp = await mcpKeyRepo.create({
      data: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'owner update mcp',
        apps: []
      }
    });

    const result = await Call(updateHandler, {
      auth: owner,
      body: {
        id: mcp._id,
        authProxy: true,
        apps: [
          {
            appId: String(app._id),
            appName: app.name,
            toolName: 'owner_update_tool',
            description: 'Owner update tool'
          }
        ]
      }
    });

    expect(result.code).toBe(200);
    expect((await mcpKeyRepo.findById({ id: mcp._id }))?.authProxy).toBe(true);
  });

  it('rejects enabling authProxy when a non-owner updates their MCP publication', async () => {
    const { members } = await getFakeUsers(1);
    const [member] = members;
    const app = await insertAppDoc({
      teamId: member.teamId,
      tmbId: member.tmbId,
      name: 'member update app',
      type: AppTypeEnum.simple
    });
    const mcp = await mcpKeyRepo.create({
      data: {
        teamId: member.teamId,
        tmbId: member.tmbId,
        name: 'member update mcp',
        apps: []
      }
    });

    const result = await Call(updateHandler, {
      auth: member,
      body: {
        id: mcp._id,
        authProxy: true,
        apps: [
          {
            appId: String(app._id),
            appName: app.name,
            toolName: 'member_update_tool',
            description: 'Member update tool'
          }
        ]
      }
    });

    expect(result.code).toBe(500);
    expect((await mcpKeyRepo.findById({ id: mcp._id }))?.authProxy).toBe(false);
  });

  it('allows a non-owner to disable an existing authProxy setting', async () => {
    const { members } = await getFakeUsers(1);
    const [member] = members;
    const app = await insertAppDoc({
      teamId: member.teamId,
      tmbId: member.tmbId,
      name: 'member disable app',
      type: AppTypeEnum.simple
    });
    const mcp = await mcpKeyRepo.create({
      data: {
        teamId: member.teamId,
        tmbId: member.tmbId,
        name: 'member disable mcp',
        authProxy: true,
        apps: []
      }
    });

    const result = await Call(updateHandler, {
      auth: member,
      body: {
        id: mcp._id,
        authProxy: false,
        apps: [
          {
            appId: String(app._id),
            appName: app.name,
            toolName: 'member_disable_tool',
            description: 'Member disable tool'
          }
        ]
      }
    });

    expect(result.code).toBe(200);
    expect((await mcpKeyRepo.findById({ id: mcp._id }))?.authProxy).toBe(false);
  });

  it('does not allow a team owner to delete another member publication', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;
    const mcp = await mcpKeyRepo.create({
      data: {
        teamId: member.teamId,
        tmbId: member.tmbId,
        name: 'member private mcp',
        apps: []
      }
    });

    const result = await Call(deleteHandler, {
      auth: owner,
      query: { id: mcp._id }
    });

    expect(result.code).toBe(500);
    expect(await mcpKeyRepo.findById({ id: mcp._id })).not.toBeNull();
  });

  it('keeps legacy v4.9.6 MCP keys without tool descriptions listable, inspectable, updatable, and deletable', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'legacy mcp app',
      type: AppTypeEnum.simple
    });
    await createAppVersionDoc({
      appId: app._id,
      tmbId: owner.tmbId,
      nodes: [],
      edges: [],
      chatConfig: {}
    });

    const db = connectionMongo.connection.db;
    expect(db).toBeDefined();
    if (!db) {
      throw new Error('Expected Mongo connection db to be ready');
    }

    const legacyUpdateId = new Types.ObjectId();
    const legacyDeleteId = new Types.ObjectId();
    const legacyKey = 'legacy-v496-mcp-key-001';
    const rawCollection = db.collection('mcp_keys');
    await rawCollection.insertMany([
      {
        _id: legacyUpdateId,
        name: 'legacy updatable mcp',
        key: legacyKey,
        teamId: new Types.ObjectId(owner.teamId),
        tmbId: new Types.ObjectId(owner.tmbId),
        apps: [
          {
            _id: new Types.ObjectId(),
            appId: new Types.ObjectId(String(app._id)),
            toolName: 'legacy_tool'
          }
        ],
        __v: 0
      },
      {
        _id: legacyDeleteId,
        name: 'legacy deletable mcp',
        key: 'legacy-v496-mcp-key-002',
        teamId: new Types.ObjectId(owner.teamId),
        tmbId: new Types.ObjectId(owner.tmbId),
        apps: [
          {
            _id: new Types.ObjectId(),
            appId: new Types.ObjectId(String(app._id)),
            toolName: 'legacy_delete_tool',
            description: null
          }
        ]
      }
    ]);

    const listResult = await Call(listHandler, { auth: owner });
    expect(listResult.code).toBe(200);
    expect(listResult.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _id: String(legacyUpdateId),
          name: 'legacy updatable mcp',
          authProxy: false,
          apps: [
            expect.objectContaining({
              appId: String(app._id),
              toolName: 'legacy_tool',
              description: ''
            })
          ]
        })
      ])
    );

    const toolListResult = await Call(toolListHandler, {
      query: { key: legacyKey }
    });
    expect(toolListResult.code).toBe(200);
    expect(toolListResult.data).toEqual([
      expect.objectContaining({
        name: 'legacy_tool',
        description: ''
      })
    ]);

    const updateResult = await Call(updateHandler, {
      auth: owner,
      body: {
        id: String(legacyUpdateId),
        name: 'migrated mcp',
        apps: [
          {
            appId: String(app._id),
            appName: app.name,
            toolName: 'legacy_tool',
            description: 'Backfilled tool description'
          }
        ]
      }
    });
    expect(updateResult.code).toBe(200);
    expect((await mcpKeyRepo.findById({ id: String(legacyUpdateId) }))?.apps[0]?.description).toBe(
      'Backfilled tool description'
    );

    const deleteResult = await Call(deleteHandler, {
      auth: owner,
      query: { id: String(legacyDeleteId) }
    });
    expect(deleteResult.code).toBe(200);
    expect(await mcpKeyRepo.findById({ id: String(legacyDeleteId) })).toBeNull();
  });

  it('rechecks membership inside the team lock so concurrent handover leaves no orphan MCP key', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamApikeyCreatePermissionVal
    });
    const app = await insertAppDoc({
      teamId: member.teamId,
      tmbId: member.tmbId,
      name: 'handover race app',
      type: AppTypeEnum.simple
    });
    lock.beforeCreate = async () => {
      await updateOneAppDoc({ filter: { _id: app._id }, update: { $set: { tmbId: owner.tmbId } } });
      await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
        id: member.tmbId,
        userId: member.userId,
        status: TeamMemberStatusEnum.leave,
        updateTime: new Date()
      });
    };

    const result = await Call(createHandler, {
      auth: member,
      body: {
        name: 'late mcp key',
        apps: [
          {
            appId: String(app._id),
            appName: app.name,
            toolName: 'late_tool',
            description: 'Late tool'
          }
        ]
      }
    });

    expect(result.error).toBeDefined();
    expect(await mcpKeyRepo.countByMember({ teamId: member.teamId, tmbId: member.tmbId })).toBe(0);
  });
});
