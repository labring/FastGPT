import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  RawSandboxOpsEventItem,
  RawSandboxOpsInstanceItem
} from '@fastgpt/service/core/ai/sandbox/application/ops';
import { deleteAgentSkillDocs, insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { deleteAppDocs, insertAppDoc } from '@test/utils/appFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { enrichSandboxOpsEvents, enrichSandboxOpsInstances } from '@/service/admin/agentSandboxOps';

const createdIds = {
  teams: [] as Types.ObjectId[],
  users: [] as Types.ObjectId[],
  tmbs: [] as Types.ObjectId[],
  apps: [] as Types.ObjectId[],
  skills: [] as Types.ObjectId[]
};

const cleanup = async () => {
  await Promise.all([
    createdIds.teams.length &&
      connectionMongo.connection.collection('teams').deleteMany({ _id: { $in: createdIds.teams } }),
    createdIds.users.length &&
      connectionMongo.connection.collection('users').deleteMany({ _id: { $in: createdIds.users } }),
    createdIds.tmbs.length &&
      connectionMongo.connection
        .collection(TeamMemberCollectionName)
        .deleteMany({ _id: { $in: createdIds.tmbs } }),
    createdIds.apps.length && deleteAppDocs({ _id: { $in: createdIds.apps } }),
    createdIds.skills.length && deleteAgentSkillDocs({ _id: { $in: createdIds.skills } })
  ]);
  Object.values(createdIds).forEach((arr) => {
    arr.length = 0;
  });
};

const makeItem = (overrides: Partial<RawSandboxOpsInstanceItem>): RawSandboxOpsInstanceItem => ({
  sandboxId: 'sb-test',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: new Types.ObjectId().toString(),
  userId: new Types.ObjectId().toString(),
  status: 'running',
  isOutdatedImage: false,
  lastActiveAt: '2026-06-01T00:00:00.000Z',
  createdAt: '2026-05-01T00:00:00.000Z',
  ...overrides
});

describe('admin agentSandboxOps enrichment service', () => {
  beforeEach(cleanup);
  afterAll(cleanup);

  it('resolves team/app/skill/user names across active, soft/hard deleted, uppercase hex, and non-hex ids', async () => {
    expect(await enrichSandboxOpsInstances([])).toEqual([]);

    const user = await injectRepo(UserRepoToken).create({
      data: { username: `ops-user-${Date.now()}` }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: 'Ops Platform Team', ownerId: user._id }
    });
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        name: 'Alice Member',
        nameSortKey: buildTeamMemberNameSortKey('Alice Member')
      }
    });
    const activeApp = await insertAppDoc({
      teamId: team._id,
      tmbId: member._id,
      name: 'Research Agent',
      type: AppTypeEnum.simple
    });
    const softDeletedSkill = await insertAgentSkillDoc({
      teamId: team._id,
      tmbId: member._id,
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Old Skill',
      deleteTime: new Date('2026-05-01T00:00:00.000Z')
    });
    createdIds.users.push(new Types.ObjectId(user._id));
    createdIds.teams.push(new Types.ObjectId(team._id));
    createdIds.tmbs.push(new Types.ObjectId(member._id));
    createdIds.apps.push(activeApp._id);
    createdIds.skills.push(softDeletedSkill._id);

    const enriched = await enrichSandboxOpsInstances([
      makeItem({
        sandboxId: 'sb-app-member',
        sourceId: activeApp._id.toString().toUpperCase(),
        teamId: team._id.toString().toUpperCase(),
        userId: member._id.toString()
      }),
      makeItem({
        sandboxId: 'sb-skill-deleted',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: softDeletedSkill._id.toString(),
        teamId: team._id.toString(),
        userId: ChatSourceTypeEnum.skillEdit
      }),
      makeItem({
        sandboxId: 'sb-app-missing-direct-user',
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        sourceId: new Types.ObjectId().toString(),
        teamId: team._id.toString(),
        userId: user._id.toString().toUpperCase()
      }),
      makeItem({
        sandboxId: 'sb-12char-nonhex',
        sourceId: 'shareChat-12',
        teamId: 'teamId123456',
        userId: 'outlinkUid12'
      })
    ]);

    expect(enriched[0]).toMatchObject({
      teamName: 'Ops Platform Team',
      sourceName: 'Research Agent',
      sourceDeleted: false,
      userName: 'Alice Member'
    });
    expect(enriched[1]).toMatchObject({
      teamName: 'Ops Platform Team',
      sourceName: 'Old Skill',
      sourceDeleted: true,
      userName: null
    });
    expect(enriched[2]).toMatchObject({
      teamName: 'Ops Platform Team',
      sourceName: null,
      sourceDeleted: true,
      userName: user.username
    });
    expect(enriched[3]).toMatchObject({
      teamName: null,
      sourceName: null,
      sourceDeleted: true,
      userName: null
    });

    // enrichSandboxOpsEvents: 空数组、完整归属与缺失归属（全局/孤儿事件）安全判空
    expect(await enrichSandboxOpsEvents([])).toEqual([]);
    const makeEvent = (
      overrides: Partial<RawSandboxOpsEventItem> = {}
    ): RawSandboxOpsEventItem => ({
      id: new Types.ObjectId().toString(),
      createdAt: '2026-06-01T00:00:00.000Z',
      level: 'error',
      operation: 'provision',
      errorCategory: 'pod_ready_timeout',
      message: 'Failed to create sandbox',
      ...overrides
    });
    const enrichedEvents = await enrichSandboxOpsEvents([
      makeEvent({
        sandboxId: 'sb-event-full',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: activeApp._id.toString(),
        teamId: team._id.toString(),
        userId: member._id.toString()
      }),
      makeEvent({
        operation: 'reconcile',
        errorCategory: 'orphan_reconciled',
        level: 'warn',
        message: 'Removed orphan PVC'
      }),
      makeEvent({
        sourceType: ChatSourceTypeEnum.app,
        teamId: team._id.toString()
      })
    ]);

    expect(enrichedEvents[0]).toMatchObject({
      teamName: 'Ops Platform Team',
      sourceName: 'Research Agent',
      sourceDeleted: false,
      userName: 'Alice Member'
    });
    expect(enrichedEvents[1]).toMatchObject({
      teamName: null,
      sourceName: null,
      sourceDeleted: false,
      userName: null
    });
    expect(enrichedEvents[2]).toMatchObject({
      teamName: 'Ops Platform Team',
      sourceName: null,
      sourceDeleted: false,
      userName: null
    });
  });

  it('keeps live skillEdit sourceName and sourceDeleted=false when skill document has legacy numeric avatar', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: { username: `ops-dirty-avatar-${Date.now()}` }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: 'Ops Legacy Avatar Team', ownerId: user._id }
    });
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        name: 'Bob Member',
        nameSortKey: buildTeamMemberNameSortKey('Bob Member')
      }
    });
    const liveSkill = await insertAgentSkillDoc({
      teamId: team._id,
      tmbId: member._id,
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Live Skill With Numeric Avatar'
    });
    createdIds.users.push(new Types.ObjectId(user._id));
    createdIds.teams.push(new Types.ObjectId(team._id));
    createdIds.tmbs.push(new Types.ObjectId(member._id));
    createdIds.skills.push(liveSkill._id);

    await connectionMongo.connection
      .db!.collection('agent_skills')
      .updateOne({ _id: liveSkill._id }, { $set: { avatar: 42 } });

    const enriched = await enrichSandboxOpsInstances([
      makeItem({
        sandboxId: 'sb-skill-live-dirty-avatar',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: liveSkill._id.toString(),
        teamId: team._id.toString(),
        userId: ChatSourceTypeEnum.skillEdit
      })
    ]);

    expect(enriched[0]).toMatchObject({
      teamName: 'Ops Legacy Avatar Team',
      sourceName: 'Live Skill With Numeric Avatar',
      sourceDeleted: false,
      userName: null
    });
  });
});
