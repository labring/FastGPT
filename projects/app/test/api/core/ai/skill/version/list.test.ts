import { describe, expect, it } from 'vitest';
import handler from '@/pages/api/core/ai/skill/version/list';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { insertAgentSkillDoc, updateOneAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import type { ListSkillVersionsResponse } from '@fastgpt/global/openapi/core/ai/skill/api';

const callList = Call<unknown, Record<string, never>, ListSkillVersionsResponse>;

describe('skill version list', () => {
  it('should return the publisher avatar', async () => {
    const root = await getRootUser();
    const publisher = await getUser(`skill-version-publisher-${Date.now()}`, root.teamId);
    const skill = await insertAgentSkillDoc({
      name: 'Version list skill',
      source: AgentSkillSourceEnum.personal,
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    await injectRepo(AgentSkillsVersionRepoToken).create({
      data: {
        skillId: String(skill._id),
        tmbId: String(publisher.tmbId),
        versionName: 'v1',
        storageKey: `agent-skills/${root.teamId}/${skill._id}/v1.zip`
      }
    });

    const member = await injectRepo(TeamMemberRepoToken).findUserAndAvatarById({
      id: publisher.tmbId
    });
    const res = await callList(handler, {
      auth: root,
      body: {
        skillId: String(skill._id),
        pageSize: 10,
        offset: 0
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list[0]?.sourceMember.avatar).toBe(member?.avatar);
    expect(res.data.list[0]).not.toHaveProperty('storageKey');
    expect(res.data.list[0]).not.toHaveProperty('importSource');
  }, 60_000);

  it('supports isCurrent filtering, descending createdAt/_id order, and empty currentVersionId short-circuit', async () => {
    const root = await getRootUser();
    const skill = await insertAgentSkillDoc({
      name: 'Version filter skill',
      source: AgentSkillSourceEnum.personal,
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    const skillId = String(skill._id);

    const emptyCurrentRes = await callList(handler, {
      auth: root,
      body: {
        skillId,
        pageSize: 10,
        isCurrent: true
      }
    });
    expect(emptyCurrentRes.code).toBe(200);
    expect(emptyCurrentRes.data).toEqual({ total: 0, list: [] });

    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
    const sameCreatedAt = new Date('2026-06-01T12:00:00.000Z');
    const v1Id = createEntityId();
    const v2Id = createEntityId();
    const v3Id = createEntityId();

    await versionRepo.create({
      data: {
        id: v1Id,
        skillId,
        tmbId: String(root.tmbId),
        versionName: 'v1-oldest',
        storageKey: `agent-skills/${root.teamId}/${skillId}/v1.zip`,
        createdAt: new Date('2026-06-01T10:00:00.000Z')
      }
    });
    await versionRepo.create({
      data: {
        id: v2Id,
        skillId,
        tmbId: String(root.tmbId),
        versionName: 'v2-current',
        storageKey: `agent-skills/${root.teamId}/${skillId}/v2.zip`,
        createdAt: sameCreatedAt
      }
    });
    await versionRepo.create({
      data: {
        id: v3Id,
        skillId,
        tmbId: String(root.tmbId),
        versionName: 'v3-newest-same-ms',
        storageKey: `agent-skills/${root.teamId}/${skillId}/v3.zip`,
        createdAt: sameCreatedAt
      }
    });

    await updateOneAgentSkillDoc({
      filter: { _id: skillId },
      update: { $set: { currentVersionId: v2Id } }
    });

    const allRes = await callList(handler, {
      auth: root,
      body: { skillId, pageSize: 10 }
    });
    expect(allRes.code).toBe(200);
    expect(allRes.data.total).toBe(3);
    expect(allRes.data.list.map((item) => ({ id: item._id, isCurrent: item.isCurrent }))).toEqual([
      { id: v3Id, isCurrent: false },
      { id: v2Id, isCurrent: true },
      { id: v1Id, isCurrent: false }
    ]);

    const next = await callList(handler, { auth: root, body: { skillId, offset: 1, pageSize: 2 } });
    expect(next.data).toEqual({ total: 3, list: allRes.data.list.slice(1) });

    const currentOnlyRes = await callList(handler, {
      auth: root,
      body: { skillId, pageSize: 10, isCurrent: true }
    });
    expect(currentOnlyRes.code).toBe(200);
    expect(currentOnlyRes.data.total).toBe(1);
    expect(currentOnlyRes.data.list.map((item) => item._id)).toEqual([v2Id]);

    const nonCurrentRes = await callList(handler, {
      auth: root,
      body: { skillId, pageSize: 10, isCurrent: false }
    });
    expect(nonCurrentRes.code).toBe(200);
    expect(nonCurrentRes.data.total).toBe(2);
    expect(nonCurrentRes.data.list.map((item) => item._id)).toEqual([v3Id, v1Id]);
  }, 60_000);
});
