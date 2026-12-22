import { answerGraph } from '#fastgpt/app/test/utils/workflowFixture';
import copyHandler from '@/pages/api/core/ai/skill/copy';
import createFolderHandler from '@/pages/api/core/ai/skill/folder/create';
import createHandler from '@/pages/api/core/ai/skill/create';
import publishHandler from '@/pages/api/core/app/version/publish';
import resumeInheritHandler from '@/pages/api/core/ai/skill/resumeInheritPermission';
import updateHandler from '@/pages/api/core/ai/skill/update';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import * as imageController from '@fastgpt/service/common/file/image/controller';
import * as avatarSource from '@fastgpt/service/common/s3/sources/avatar';
import * as skillStorage from '@fastgpt/service/core/ai/skill/package/storage';
import { getFakeUsers } from '@test/datas/users';
import { insertAppDoc } from '@test/utils/appFixture';
import { countAppVersionDocs } from '@test/utils/appVersionFixture';
import {
  createHybridAuthMockExecutor,
  ensureHybridAuthDefaultGroup,
  type HybridAuthOwnerIdentity
} from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import { Call } from '@test/utils/request';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('agentSkill hybrid mode (OceanBase + fallbackMongo)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  const enableHybridRuntime = async ({
    owner,
    inheritPermission = false,
    skillId,
    versionId,
    avatar = null,
    teamId,
    tmbId,
    name = 'Hybrid Skill',
    type = AgentSkillTypeEnum.skill,
    parentId = null,
    app
  }: {
    /** OB-15 后鉴权查询会访问 OceanBase 身份/团队表；传入后复用共享只读鉴权夹具。 */
    owner: HybridAuthOwnerIdentity;
    inheritPermission?: boolean;
    skillId?: string;
    versionId?: string;
    avatar?: string | null;
    teamId?: string;
    tmbId?: string;
    name?: string;
    type?: AgentSkillTypeEnum;
    parentId?: string | null;
    /** OB-17 后 authApp 会读取 OceanBase `apps` 表；传入后在 mock 执行器内返回该应用行以抵达事务边界。 */
    app?: {
      _id: string;
      teamId: string;
      tmbId: string;
      name?: string;
      type?: AppTypeEnum;
    };
  }) => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
    const defaultGroup = await ensureHybridAuthDefaultGroup(String(owner.teamId));
    const authMock = createHybridAuthMockExecutor({ owner, defaultGroup });
    const now = new Date('2026-06-01T00:00:00Z');
    const { db, queries } = createMockOceanBaseKysely(async (q) => {
      const lowerSql = q.sql.trim().toLowerCase();
      if (lowerSql.startsWith('select') && lowerSql.includes('from `apps`')) {
        if (!app) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              _id: app._id,
              parent_id: null,
              ancestor_ids: null,
              team_id: app.teamId,
              tmb_id: app.tmbId,
              name: app.name ?? 'Hybrid App',
              type: app.type ?? AppTypeEnum.workflow,
              version: 'v2',
              avatar: '/icon/logo.svg',
              intro: '',
              intro_is_null: 0,
              template_id: null,
              update_time: now,
              update_time_is_null: 0,
              create_time: now,
              modules_json: [],
              edges_json: [],
              chat_config_json: {},
              resource_refs_json: null,
              plugin_data_json: null,
              scheduled_trigger_config_json: null,
              scheduled_trigger_next_time: null,
              published_version_id: null,
              inherit_permission: 1,
              favourite: 0,
              quick: 0,
              is_pinned: 0,
              pinned_at: null,
              default_permission: null,
              inited: 1,
              delete_time: null
            }
          ]
        };
      }
      if (lowerSql.startsWith('select') && lowerSql.includes('from `app_versions`')) {
        return { rows: [] };
      }
      if (q.sql.includes('from `agent_skills_versions`')) {
        if (!versionId || !skillId || !tmbId) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              _id: versionId,
              skill_id: skillId,
              tmb_id: tmbId,
              version_name: 'v1',
              storage_key: `agent-skills/${teamId}/${skillId}/v1.zip`,
              runtime_skills_json: '[]',
              import_source_json: null,
              created_at: new Date('2026-06-01T00:00:00Z')
            }
          ]
        };
      }
      if (q.sql.includes('from `agent_skills`')) {
        if (!skillId || !teamId || !tmbId) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              _id: skillId,
              parent_id: parentId,
              type,
              inherit_permission: inheritPermission ? 1 : 0,
              source: AgentSkillSourceEnum.personal,
              name,
              description: '',
              avatar,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: new Date('2026-06-01T00:00:00Z'),
              update_time: new Date('2026-06-01T00:00:00Z'),
              delete_time: null,
              current_version_id: versionId ?? null,
              current_runtime_skills_json: '[]',
              creation_status: 'ready',
              creation_error: null
            }
          ]
        };
      }
      if (q.sql.includes('from `agent_skill_categories`')) {
        return { rows: [] };
      }
      if (
        lowerSql.startsWith('select') &&
        (lowerSql.includes('`resource_permissions`') ||
          lowerSql.includes('`account_cancellation`') ||
          lowerSql.includes('`team_group_members`') ||
          lowerSql.includes('`team_member_groups`') ||
          lowerSql.includes('`team_org_members`') ||
          lowerSql.includes('from `team_members`') ||
          lowerSql.includes('from `teams`') ||
          lowerSql.includes('from `users`'))
      ) {
        return authMock.db.executeQuery(q);
      }
      return { rows: [], numAffectedRows: 1n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    expect(getDbRuntime().dialect).toBe('oceanbase');
    expect(getDbRuntime('mongo').dialect).toBe('mongo');
    return { queries, obTxSpy };
  };

  it('fails closed before callback when saving or publishing a workflow without skills in hybrid mode, while keeping pure Mongo green', async () => {
    const { owner } = await getFakeUsers(0);
    const app = await insertAppDoc({
      name: 'No Skill Hybrid App',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const appId = String(app._id);
    const beforeMongoVersions = await countAppVersionDocs({ appId: app._id });

    const { obTxSpy, queries } = await enableHybridRuntime({
      owner,
      app: { _id: appId, teamId: String(owner.teamId), tmbId: String(owner.tmbId), name: app.name }
    });

    const saveRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [],
        edges: [],
        autoSave: true,
        isPublish: false
      }
    });
    expect(saveRes.code).not.toBe(200);
    expect(String(saveRes.error)).toMatch(
      /Cannot mix oceanbase-capable and mongo-only repositories/
    );
    expect(obTxSpy).not.toHaveBeenCalled();

    const publishRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        ...answerGraph(),
        isPublish: true,
        versionName: 'v1'
      }
    });
    expect(publishRes.code).not.toBe(200);
    expect(String(publishRes.error)).toMatch(
      /Cannot mix oceanbase-capable and mongo-only repositories/
    );
    expect(obTxSpy).not.toHaveBeenCalled();
    expect(queries.every((q) => q.sql.trim().toLowerCase().startsWith('select'))).toBe(true);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(beforeMongoVersions);

    // 恢复纯 Mongo 运行时后，无技能应用的保存与正式发布均保持正常成功。
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });

    const mongoSaveRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [],
        edges: [],
        autoSave: true,
        isPublish: false
      }
    });
    expect(mongoSaveRes.code, JSON.stringify(mongoSaveRes)).toBe(200);

    const mongoPublishRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        ...answerGraph(),
        isPublish: true,
        versionName: 'v1'
      }
    });
    expect(mongoPublishRes.code, JSON.stringify(mongoPublishRes)).toBe(200);
  });

  it('fails closed before callback when publishing a workflow referencing skills in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const app = await insertAppDoc({
      name: 'Skill Ref Hybrid App',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const appId = String(app._id);
    const beforeMongoVersions = await countAppVersionDocs({ appId: app._id });
    const skillId = createEntityId();
    const { obTxSpy, queries } = await enableHybridRuntime({
      owner,
      app: { _id: appId, teamId: String(owner.teamId), tmbId: String(owner.tmbId), name: app.name }
    });

    const res = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [
          {
            nodeId: 'agent-1',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.skills,
                label: 'Skills',
                renderTypeList: [FlowNodeInputTypeEnum.selectSkill],
                value: [{ skillId }]
              }
            ],
            outputs: []
          }
        ],
        edges: [],
        isPublish: true,
        versionName: 'v1'
      }
    });

    expect(res.code).not.toBe(200);
    expect(String(res.error)).toMatch(/Cannot mix oceanbase-capable and mongo-only repositories/);
    expect(obTxSpy).not.toHaveBeenCalled();
    expect(queries.every((q) => q.sql.trim().toLowerCase().startsWith('select'))).toBe(true);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(beforeMongoVersions);
  });

  it('creates a skill and a skill folder directly on OceanBase without commit-only timeoutScope in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const { obTxSpy, queries } = await enableHybridRuntime({ owner });

    const res = await Call(createHandler, {
      auth: owner,
      body: {
        name: 'Hybrid Create Skill',
        description: ''
      }
    });

    expect(res.code, JSON.stringify(res)).toBe(200);
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.startsWith('insert into `agent_skills`'))).toBe(true);
    expect(queries.some((q) => q.sql.startsWith('insert into `resource_permissions`'))).toBe(true);

    const folderMock = await enableHybridRuntime({ owner });
    const folderRes = await Call(createFolderHandler, {
      auth: owner,
      body: {
        name: 'Hybrid Create Folder',
        description: ''
      }
    });

    expect(folderRes.code, JSON.stringify(folderRes)).toBe(200);
    expect(folderMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(folderMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(folderMock.queries.some((q) => q.sql.startsWith('insert into `agent_skills`'))).toBe(
      true
    );
    expect(
      folderMock.queries.some((q) => q.sql.startsWith('insert into `resource_permissions`'))
    ).toBe(true);
  });

  it('copies skills with no/S3 avatar on OceanBase and fails closed before S3 copy for legacy Mongo avatar', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const skillId = createEntityId();
    const versionId = createEntityId();

    const copyPackageSpy = vi
      .spyOn(skillStorage, 'copySkillPackage')
      .mockResolvedValue({ key: `agent-skills/${teamId}/copied/v1.zip` });
    const removePkgTtlSpy = vi
      .spyOn(skillStorage, 'removeSkillPackageTTL')
      .mockResolvedValue(undefined);
    const prepareAvatarSpy = vi
      .spyOn(imageController, 'prepareS3AvatarCopy')
      .mockImplementation(async ({ imageUrl }) => imageUrl);
    const refreshAvatarSpy = vi
      .spyOn(avatarSource.S3AvatarSource.prototype, 'refreshAvatar')
      .mockResolvedValue(undefined);
    vi.spyOn(avatarSource, 'getS3AvatarSource').mockReturnValue(
      avatarSource.S3AvatarSource.prototype
    );

    for (const avatar of [null, '/api/system/img/avatar/team/my-avatar.png']) {
      copyPackageSpy.mockClear();
      prepareAvatarSpy.mockClear();
      removePkgTtlSpy.mockClear();
      refreshAvatarSpy.mockClear();
      const okMock = await enableHybridRuntime({
        owner,
        skillId,
        versionId,
        avatar,
        teamId,
        tmbId,
        inheritPermission: false
      });
      const res = await Call(copyHandler, {
        auth: owner,
        body: { skillId }
      });
      expect(res.code, JSON.stringify(res)).toBe(200);
      expect(copyPackageSpy).toHaveBeenCalledTimes(1);
      expect(prepareAvatarSpy).toHaveBeenCalledTimes(1);
      expect(okMock.obTxSpy).toHaveBeenCalledTimes(1);
      expect(okMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
      expect(okMock.queries.some((q) => q.sql.startsWith('insert into `agent_skills`'))).toBe(true);
      expect(
        okMock.queries.some((q) => q.sql.startsWith('insert into `agent_skills_versions`'))
      ).toBe(true);
      expect(
        okMock.queries.some((q) => q.sql.startsWith('insert into `resource_permissions`'))
      ).toBe(true);
    }

    copyPackageSpy.mockClear();
    prepareAvatarSpy.mockClear();
    const legacyAvatarId = createEntityId();
    const legacyMock = await enableHybridRuntime({
      owner,
      skillId,
      versionId,
      avatar: `/api/system/img/${legacyAvatarId}.png`,
      teamId,
      tmbId,
      inheritPermission: false
    });
    const legacyRes = await Call(copyHandler, {
      auth: owner,
      body: { skillId }
    });
    expect(legacyRes.code).not.toBe(200);
    expect(String(legacyRes.error)).toMatch(
      /Cannot mix oceanbase-capable and mongo-only repositories/
    );
    expect(copyPackageSpy).not.toHaveBeenCalled();
    expect(prepareAvatarSpy).not.toHaveBeenCalled();
    expect(legacyMock.obTxSpy).not.toHaveBeenCalled();
  });

  it('moves non-inheriting and inheriting skills directly on OceanBase without commit-only timeoutScope in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const independentSkillId = createEntityId();
    const inheritingSkillId = createEntityId();

    const nonInheritMock = await enableHybridRuntime({
      owner,
      skillId: independentSkillId,
      teamId,
      tmbId,
      inheritPermission: false
    });
    const nonInheritRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: independentSkillId, parentId: null }
    });
    expect(nonInheritRes.code, JSON.stringify(nonInheritRes)).toBe(200);
    expect(nonInheritMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(nonInheritMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      nonInheritMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);

    const inheritMock = await enableHybridRuntime({
      owner,
      skillId: inheritingSkillId,
      teamId,
      tmbId,
      inheritPermission: true
    });
    const inheritRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: inheritingSkillId, parentId: null }
    });
    expect(inheritRes.code, JSON.stringify(inheritRes)).toBe(200);
    expect(inheritMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(inheritMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      inheritMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);
  });

  it('handles rename-only, move+rename, move+avatar, and inheriting move+avatar on OceanBase in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const independentSkillId = createEntityId();
    const inheritingSkillId = createEntityId();

    const renameMock = await enableHybridRuntime({
      owner,
      skillId: independentSkillId,
      teamId,
      tmbId,
      inheritPermission: false
    });
    const renameRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: independentSkillId, name: 'Renamed On OB' }
    });
    expect(renameRes.code, JSON.stringify(renameRes)).toBe(200);
    expect(renameMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(
      renameMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `update_time`'))
    ).toBe(true);

    const moveRenameMock = await enableHybridRuntime({
      owner,
      skillId: independentSkillId,
      teamId,
      tmbId,
      inheritPermission: false
    });
    const moveRenameRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: independentSkillId, parentId: null, name: 'Moved And Renamed' }
    });
    expect(moveRenameRes.code, JSON.stringify(moveRenameRes)).toBe(200);
    expect(moveRenameMock.obTxSpy).toHaveBeenCalledTimes(2);
    expect(
      moveRenameMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);
    expect(
      moveRenameMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `update_time`')
      )
    ).toBe(true);

    for (const avatar of ['/api/system/img/avatar/new.png', '']) {
      const moveAvatarMock = await enableHybridRuntime({
        owner,
        skillId: independentSkillId,
        teamId,
        tmbId,
        inheritPermission: false
      });
      const moveAvatarRes = await Call(updateHandler, {
        auth: owner,
        body: {
          skillId: independentSkillId,
          parentId: null,
          name: 'Moved With Avatar',
          avatar
        }
      });
      expect(moveAvatarRes.code, JSON.stringify(moveAvatarRes)).toBe(200);
      expect(moveAvatarMock.obTxSpy).toHaveBeenCalledTimes(2);
      expect(
        moveAvatarMock.queries.some((q) =>
          q.sql.startsWith('update `agent_skills` set `parent_id`')
        )
      ).toBe(true);
      expect(
        moveAvatarMock.queries.some((q) =>
          q.sql.startsWith('update `agent_skills` set `update_time`')
        )
      ).toBe(true);
    }

    const inheritAvatarMock = await enableHybridRuntime({
      owner,
      skillId: inheritingSkillId,
      teamId,
      tmbId,
      inheritPermission: true
    });
    const inheritAvatarRes = await Call(updateHandler, {
      auth: owner,
      body: {
        skillId: inheritingSkillId,
        parentId: null,
        name: 'Moved With Avatar',
        avatar: '/api/system/img/avatar/new.png'
      }
    });
    expect(inheritAvatarRes.code, JSON.stringify(inheritAvatarRes)).toBe(200);
    expect(inheritAvatarMock.obTxSpy).toHaveBeenCalledTimes(2);
    expect(inheritAvatarMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty(
      'timeoutScope',
      'commit'
    );
    expect(
      inheritAvatarMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `parent_id`')
      )
    ).toBe(true);
    expect(
      inheritAvatarMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `update_time`')
      )
    ).toBe(true);
  });

  it('runs non-root and root resumeInheritPermission on OceanBase in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const parentId = createEntityId();
    const childId = createEntityId();

    const childMock = await enableHybridRuntime({
      owner,
      skillId: childId,
      teamId,
      tmbId,
      parentId,
      inheritPermission: false
    });
    const childRes = await Call(resumeInheritHandler, {
      auth: owner,
      query: { skillId: childId }
    });
    expect(childRes.code, JSON.stringify(childRes)).toBe(200);
    expect(childMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(childMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      childMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `inherit_permission`')
      )
    ).toBe(true);

    const rootMock = await enableHybridRuntime({
      owner,
      skillId: childId,
      teamId,
      tmbId,
      parentId: null,
      inheritPermission: false
    });
    const rootRes = await Call(resumeInheritHandler, {
      auth: owner,
      query: { skillId: childId }
    });
    expect(rootRes.code, JSON.stringify(rootRes)).toBe(200);
    expect(
      rootMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `inherit_permission`')
      )
    ).toBe(true);
  });
});
