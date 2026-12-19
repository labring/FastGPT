import createHandler from '@/pages/api/core/ai/skill/create';
import publishHandler from '@/pages/api/core/app/version/publish';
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
    inheritPermission = false,
    skillId,
    teamId,
    tmbId,
    name = 'Hybrid Skill',
    type = AgentSkillTypeEnum.skill,
    txInheritPermission
  }: {
    inheritPermission?: boolean;
    skillId?: string;
    teamId?: string;
    tmbId?: string;
    name?: string;
    type?: AgentSkillTypeEnum;
    /** 若传入，模拟事务内复核时 inherit_permission 被并发切换。 */
    txInheritPermission?: boolean;
  } = {}) => {
    let inTx = false;
    const { db, queries } = createMockOceanBaseKysely((q) => {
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
              parent_id: null,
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

    const { obTxSpy } = await enableHybridRuntime();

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
        nodes: [],
        edges: [],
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
    const { obTxSpy } = await enableHybridRuntime();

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

  it('fails closed before callback when creating a skill in hybrid mode (mixed with ResourcePermission/S3Ttl)', async () => {
    const { owner } = await getFakeUsers(0);
    const { obTxSpy } = await enableHybridRuntime();

    const res = await Call(createHandler, {
      auth: owner,
      body: {
        name: 'Hybrid Create Skill',
        description: ''
      }
    });

    expect(res.code).not.toBe(200);
    expect(String(res.error)).toMatch(/Cannot mix oceanbase-capable and mongo-only repositories/);
    expect(obTxSpy).not.toHaveBeenCalled();
  });

  it('moves non-inheriting skill on OceanBase, fails closed for inheriting skill, and catches TOCTOU flip in hybrid mode', async () => {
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

    // 2. 继承态声明 [AgentSkillRepoToken, ResourcePermissionRepoToken]，进入回调前 fail-closed
    const inheritMock = await enableHybridRuntime({
      skillId: String(inheritingSkill._id),
      teamId,
      tmbId,
      inheritPermission: true
    });
    const inheritRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(inheritingSkill._id), parentId: null }
    });
    expect(inheritRes.code).not.toBe(200);
    expect(String(inheritRes.error)).toMatch(
      /Cannot mix oceanbase-capable and mongo-only repositories/
    );
    expect(inheritMock.obTxSpy).not.toHaveBeenCalled();

    // 3. TOCTOU：预读非继承态但事务内复核变为继承态时拒绝写入 parent_id
    const toctouMock = await enableHybridRuntime({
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
    expect(String(toctouRes.error)).toContain('permission inheritance state changed');
    expect(
      toctouMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(false);
  });
});
