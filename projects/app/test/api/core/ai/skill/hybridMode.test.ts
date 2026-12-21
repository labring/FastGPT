import { answerGraph } from '#fastgpt/app/test/utils/workflowFixture';
import createHandler from '@/pages/api/core/ai/skill/create';
import publishHandler from '@/pages/api/core/app/version/publish';
import resumeInheritHandler from '@/pages/api/core/ai/skill/resumeInheritPermission';
import updateHandler from '@/pages/api/core/ai/skill/update';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { getFakeUsers } from '@test/datas/users';
import { insertAppDoc } from '@test/utils/appFixture';
import {
  clearAgentSkillCollection,
  insertAgentSkillDoc,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import { insertResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import {
  createHybridAuthReadOnlyMockExecutor,
  type HybridAuthOwnerIdentity
} from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import { Call } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('agentSkill hybrid mode (OceanBase + fallbackMongo)', () => {
  beforeEach(async () => {
    await clearAgentSkillCollection();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  const enableHybridRuntime = async ({
    owner,
    inheritPermission = false,
    skillId,
    teamId,
    tmbId,
    name = 'Hybrid Skill',
    type = AgentSkillTypeEnum.skill,
    parentId = null,
    txInheritPermission,
    flipOnMoveUpdate = false
  }: {
    /** OB-15 后鉴权查询会访问 OceanBase 身份/团队表；传入后复用共享只读鉴权夹具。 */
    owner: HybridAuthOwnerIdentity;
    inheritPermission?: boolean;
    skillId?: string;
    teamId?: string;
    tmbId?: string;
    name?: string;
    type?: AgentSkillTypeEnum;
    parentId?: string | null;
    /** 若传入，模拟事务内复核时 inherit_permission 被并发切换。 */
    txInheritPermission?: boolean;
    /** 若为 true，模拟复核 SELECT 之后、moveById UPDATE 之前发生并发翻转（CAS 命中 0 行）。 */
    flipOnMoveUpdate?: boolean;
  }) => {
    let inTx = false;
    const authMock = createHybridAuthReadOnlyMockExecutor(undefined, { owner });
    const { db, queries } = createMockOceanBaseKysely(async (q) => {
      if (q.sql.includes('from `agent_skills`')) {
        if (!skillId || !teamId || !tmbId) {
          return { rows: [] };
        }
        const effectiveInherit =
          txInheritPermission !== undefined && inTx ? txInheritPermission : inheritPermission;
        return {
          rows: [
            {
              _id: skillId,
              parent_id: parentId,
              type,
              inherit_permission: effectiveInherit ? 1 : 0,
              source: AgentSkillSourceEnum.personal,
              name,
              description: '',
              avatar: null,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: new Date('2026-06-01T00:00:00Z'),
              update_time: new Date('2026-06-01T00:00:00Z'),
              delete_time: null,
              current_version_id: null,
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
      if (flipOnMoveUpdate && q.sql.startsWith('update `agent_skills` set `parent_id`')) {
        return { rows: [], numAffectedRows: 0n };
      }
      const lowerSql = q.sql.trim().toLowerCase();
      if (
        lowerSql.startsWith('select') &&
        (lowerSql.includes('from `team_members`') ||
          lowerSql.includes('from `teams`') ||
          lowerSql.includes('from `users`'))
      ) {
        return authMock.db.executeQuery(q);
      }
      return { rows: [], numAffectedRows: 1n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => {
      inTx = true;
      try {
        return await execute(db);
      } finally {
        inTx = false;
      }
    });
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

  it('saves and publishes a workflow without skill references on fallbackMongo in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const app = await insertAppDoc({
      name: 'No Skill Hybrid App',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });

    const { obTxSpy } = await enableHybridRuntime({ owner });

    const saveRes = await Call(publishHandler, {
      auth: owner,
      query: { appId: String(app._id) },
      body: {
        nodes: [],
        edges: [],
        autoSave: true,
        isPublish: false
      }
    });
    expect(saveRes.code, JSON.stringify(saveRes)).toBe(200);
    expect(obTxSpy).not.toHaveBeenCalled();

    const publishRes = await Call(publishHandler, {
      auth: owner,
      query: { appId: String(app._id) },
      body: {
        ...answerGraph(),
        isPublish: true,
        versionName: 'v1'
      }
    });
    expect(publishRes.code, JSON.stringify(publishRes)).toBe(200);
    expect(obTxSpy).not.toHaveBeenCalled();
  });

  it('fails closed before callback when publishing a workflow referencing skills in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const app = await insertAppDoc({
      name: 'Skill Ref Hybrid App',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const skillId = createEntityId();
    const { obTxSpy } = await enableHybridRuntime({ owner });

    const res = await Call(publishHandler, {
      auth: owner,
      query: { appId: String(app._id) },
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
  });

  it('creates a skill directly on OceanBase without commit-only timeoutScope in hybrid mode', async () => {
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
  });

  it('moves non-inheriting and inheriting skills on OceanBase, and catches TOCTOU flip in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);

    const independentSkill = await insertAgentSkillDoc({
      teamId,
      tmbId,
      name: 'Independent Hybrid Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });
    await updateOneAgentSkillDoc({
      filter: { _id: independentSkill._id },
      update: { inheritPermission: false }
    });
    const inheritingSkill = await insertAgentSkillDoc({
      teamId,
      tmbId,
      name: 'Inheriting Hybrid Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId,
        resourceId: String(independentSkill._id),
        tmbId,
        permission: OwnerRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId,
        resourceId: String(inheritingSkill._id),
        tmbId,
        permission: OwnerRoleVal
      }
    ]);

    // 1. 非继承态仅声明 [AgentSkillRepoToken]，直接走 OceanBase 事务成功
    const nonInheritMock = await enableHybridRuntime({
      owner,
      skillId: String(independentSkill._id),
      teamId,
      tmbId,
      inheritPermission: false
    });
    const nonInheritRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(independentSkill._id), parentId: null }
    });
    expect(nonInheritRes.code, JSON.stringify(nonInheritRes)).toBe(200);
    expect(nonInheritMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(nonInheritMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      nonInheritMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);

    // 2. 继承态依赖 [AgentSkillRepoToken, ResourcePermissionRepoToken]，OB-14 合入后全链路走 OceanBase 且不传 timeoutScope: 'commit'
    const inheritMock = await enableHybridRuntime({
      owner,
      skillId: String(inheritingSkill._id),
      teamId,
      tmbId,
      inheritPermission: true
    });
    const inheritRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(inheritingSkill._id), parentId: null }
    });
    expect(inheritRes.code, JSON.stringify(inheritRes)).toBe(200);
    expect(inheritMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(inheritMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      inheritMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);

    // 3. TOCTOU：预读非继承态但事务内复核变为继承态时拒绝写入 parent_id，且返回静态 i18n 文案
    const toctouMock = await enableHybridRuntime({
      owner,
      skillId: String(independentSkill._id),
      teamId,
      tmbId,
      inheritPermission: false,
      txInheritPermission: true
    });
    const toctouRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(independentSkill._id), parentId: null }
    });
    expect(toctouRes.code).not.toBe(200);
    expect(toctouRes.error).toMatchObject({
      name: 'UserError',
      message: i18nT('common:error.inheritPermissionError')
    });
    expect(
      toctouMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(false);

    // 4. CAS：复核 SELECT 之后、moveById UPDATE 之前发生并发翻转，条件更新命中 0 行并中止移动
    const casMock = await enableHybridRuntime({
      owner,
      skillId: String(independentSkill._id),
      teamId,
      tmbId,
      inheritPermission: false,
      flipOnMoveUpdate: true
    });
    const casRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(independentSkill._id), parentId: null }
    });
    expect(casRes.code).not.toBe(200);
    expect(casRes.error).toMatchObject({
      name: 'UserError',
      message: i18nT('common:error.inheritPermissionError')
    });
    const casUpdate = casMock.queries.find((q) =>
      q.sql.startsWith('update `agent_skills` set `parent_id`')
    );
    expect(casUpdate).toBeDefined();
    expect(casUpdate?.sql).toContain('`parent_id` is null');
    expect(casUpdate?.sql).toContain('`inherit_permission` = ?');
    expect(casUpdate?.parameters).toContain(0);
  });

  it('handles rename-only, move+rename, move+avatar, and inheriting move+avatar on OceanBase in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const independentSkill = await insertAgentSkillDoc({
      teamId,
      tmbId,
      name: 'Rename Hybrid Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });
    await updateOneAgentSkillDoc({
      filter: { _id: independentSkill._id },
      update: { inheritPermission: false }
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId,
        resourceId: String(independentSkill._id),
        tmbId,
        permission: OwnerRoleVal
      }
    ]);

    // 1. 仅改名仅声明 AgentSkillRepoToken，直接在 OceanBase 成功
    const renameMock = await enableHybridRuntime({
      owner,
      skillId: String(independentSkill._id),
      teamId,
      tmbId,
      inheritPermission: false
    });
    const renameRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(independentSkill._id), name: 'Renamed On OB' }
    });
    expect(renameRes.code, JSON.stringify(renameRes)).toBe(200);
    expect(renameMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(
      renameMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `update_time`'))
    ).toBe(true);

    // 2. 非继承移动 + 改名均只依赖 OceanBase 仓储，两步均可成功
    const moveRenameMock = await enableHybridRuntime({
      owner,
      skillId: String(independentSkill._id),
      teamId,
      tmbId,
      inheritPermission: false
    });
    const moveRenameRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(independentSkill._id), parentId: null, name: 'Moved And Renamed' }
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

    // 3. 非继承态移动 + 头像（含空串清空语义）在 OB-2 适配 S3TtlRepoToken 后全链路走 OceanBase 成功
    for (const avatar of ['/api/system/img/avatar/new.png', '']) {
      const moveAvatarMock = await enableHybridRuntime({
        owner,
        skillId: String(independentSkill._id),
        teamId,
        tmbId,
        inheritPermission: false
      });
      const moveAvatarRes = await Call(updateHandler, {
        auth: owner,
        body: {
          skillId: String(independentSkill._id),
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

    // 4. 继承态移动 + 头像（OB-2 + OB-14 + OB-18 均已适配）全链路走 OceanBase 成功且不传 timeoutScope: 'commit'
    const inheritingSkill = await insertAgentSkillDoc({
      teamId,
      tmbId,
      name: 'Inheriting Avatar Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId,
        resourceId: String(inheritingSkill._id),
        tmbId,
        permission: OwnerRoleVal
      }
    ]);
    const inheritAvatarMock = await enableHybridRuntime({
      owner,
      skillId: String(inheritingSkill._id),
      teamId,
      tmbId,
      inheritPermission: true
    });
    const inheritAvatarRes = await Call(updateHandler, {
      auth: owner,
      body: {
        skillId: String(inheritingSkill._id),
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
