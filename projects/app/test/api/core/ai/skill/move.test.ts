import { connectionMongo } from '@fastgpt/service/common/mongo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import updateHandler from '@/pages/api/core/ai/skill/update';
import moveHandler from '@/pages/api/core/ai/skill/batch/move';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { TeamSkillCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { agentSkillTreePermissionAdapter } from '@fastgpt/service/core/ai/skill/manage/permissionAdapter';
import {
  clearAgentSkillCollection,
  findAgentSkillById,
  insertAgentSkillDoc,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  createResourceDefaultCollaborators,
  getResourceOwnedClbs
} from '@fastgpt/service/support/permission/controller';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, it, expect, beforeEach } from 'vitest';

const toPermissionRows = (collaborators: { tmbId?: unknown; permission: number }[]) =>
  collaborators
    .map((collaborator) => ({
      tmbId: String(collaborator.tmbId),
      permission: collaborator.permission
    }))
    .sort((a, b) => a.tmbId.localeCompare(b.tmbId));

const createSkillWithOwnerSnapshot = async ({
  teamId,
  tmbId,
  name,
  type
}: {
  teamId: string;
  tmbId: string;
  name: string;
  type: AgentSkillTypeEnum;
}) => {
  const skill = await insertAgentSkillDoc({
    teamId,
    tmbId,
    name,
    type,
    source: AgentSkillSourceEnum.personal
  });
  await runInTransaction((tx) =>
    createResourceDefaultCollaborators({
      resource: {
        _id: String(skill._id),
        type: skill.type,
        teamId: String(skill.teamId)
      },
      resourceType: PerResourceTypeEnum.agentSkill,
      tmbId: String(skill.tmbId),
      tx
    })
  );
  return skill;
};

const setSkillCollaborators = async ({
  skillId,
  teamId,
  type,
  collaborators
}: {
  skillId: string;
  teamId: string;
  type: string;
  collaborators: { tmbId: string; permission: number }[];
}) => {
  await runInTransaction(async (tx) => {
    await resourcePermissionService.updateResourceCollaborators({
      resource: { _id: skillId, type, teamId },
      resourceTreeAdapter: agentSkillTreePermissionAdapter,
      resourceType: PerResourceTypeEnum.agentSkill,
      oldCollaborators: await getResourceOwnedClbs({
        teamId,
        resourceId: skillId,
        resourceType: PerResourceTypeEnum.agentSkill,
        tx
      }),
      newCollaborators: collaborators,
      tx
    });
  });
};

describe('move skill', () => {
  beforeEach(async () => {
    await clearAgentSkillCollection();
  });

  it('keeps an independent skill isolated when moved into a shared folder', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'target-folder',
      type: AgentSkillTypeEnum.folder
    });
    await setSkillCollaborators({
      skillId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const skill = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'independent-skill',
      type: AgentSkillTypeEnum.skill
    });
    await updateOneAgentSkillDoc({
      filter: { _id: skill._id },
      update: { inheritPermission: false }
    });

    const res = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(skill._id), parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updated = await findAgentSkillById(skill._id);
    expect(String(updated?.parentId)).toBe(String(target._id));
    expect(updated?.inheritPermission).toBe(false);

    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(skill._id),
        resourceType: PerResourceTypeEnum.agentSkill
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );
  });

  it('merges the target folder collaborators when an inheriting skill is moved', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'target-folder',
      type: AgentSkillTypeEnum.folder
    });
    await setSkillCollaborators({
      skillId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const skill = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'inheriting-skill',
      type: AgentSkillTypeEnum.skill
    });

    const res = await Call(updateHandler, {
      auth: owner,
      body: { skillId: String(skill._id), parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updated = await findAgentSkillById(skill._id);
    expect(String(updated?.parentId)).toBe(String(target._id));
    expect(updated?.inheritPermission).toBe(true);

    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(skill._id),
        resourceType: PerResourceTypeEnum.agentSkill
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ])
    );
  });

  it.each([null, ''])(
    'keeps an independent skill isolated when moved back to root (%s) and enforces team create permission',
    async (rootParentId) => {
      const { owner, members } = await getFakeUsers(1);
      const member = members[0];
      const teamId = String(owner.teamId);

      const folder = await createSkillWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name: 'folder',
        type: AgentSkillTypeEnum.folder
      });
      await setSkillCollaborators({
        skillId: String(folder._id),
        teamId,
        type: folder.type,
        collaborators: [
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: OwnerRoleVal }
        ]
      });
      const skill = await createSkillWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name: 'independent-skill',
        type: AgentSkillTypeEnum.skill
      });
      await setSkillCollaborators({
        skillId: String(skill._id),
        teamId,
        type: skill.type,
        collaborators: [
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: ReadRoleVal }
        ]
      });
      await updateOneAgentSkillDoc({
        filter: { _id: skill._id },
        update: { parentId: String(folder._id), inheritPermission: false }
      });

      const denied = await Call(updateHandler, {
        auth: member,
        body: { skillId: String(skill._id), parentId: rootParentId }
      });
      expect(denied.code).not.toBe(200);

      const res = await Call(updateHandler, {
        auth: owner,
        body: { skillId: String(skill._id), parentId: rootParentId }
      });

      expect(res.error).toBeUndefined();
      expect(res.code).toBe(200);

      const updated = await findAgentSkillById(skill._id);
      expect(updated?.parentId ?? null).toBeNull();
      expect(updated?.inheritPermission).toBe(false);

      await expect(
        getResourceOwnedClbs({
          teamId,
          resourceId: String(skill._id),
          resourceType: PerResourceTypeEnum.agentSkill
        }).then(toPermissionRows)
      ).resolves.toEqual(
        toPermissionRows([
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: ReadRoleVal }
        ])
      );
    }
  );

  it('keeps independent skills isolated during batch move', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'batch-target-folder',
      type: AgentSkillTypeEnum.folder
    });
    await setSkillCollaborators({
      skillId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const independentSkill = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'independent-skill',
      type: AgentSkillTypeEnum.skill
    });
    await updateOneAgentSkillDoc({
      filter: { _id: independentSkill._id },
      update: { inheritPermission: false }
    });

    const inheritingSkill = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'inheriting-skill',
      type: AgentSkillTypeEnum.skill
    });

    const res = await Call(moveHandler, {
      auth: owner,
      body: {
        ids: [String(independentSkill._id), String(inheritingSkill._id)],
        parentId: String(target._id)
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    expect(res.data.successIds).toEqual(
      expect.arrayContaining([String(independentSkill._id), String(inheritingSkill._id)])
    );

    const updatedIndependent = await findAgentSkillById(independentSkill._id);
    expect(String(updatedIndependent?.parentId)).toBe(String(target._id));
    expect(updatedIndependent?.inheritPermission).toBe(false);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(independentSkill._id),
        resourceType: PerResourceTypeEnum.agentSkill
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );

    const updatedInheriting = await findAgentSkillById(inheritingSkill._id);
    expect(String(updatedInheriting?.parentId)).toBe(String(target._id));
    expect(updatedInheriting?.inheritPermission).toBe(true);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(inheritingSkill._id),
        resourceType: PerResourceTypeEnum.agentSkill
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ])
    );
  });

  it('rejects moving a root skill when the member only has read permission on it', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.team,
      teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamSkillCreatePermissionVal
    });

    const skill = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'root-skill',
      type: AgentSkillTypeEnum.skill
    });
    await setSkillCollaborators({
      skillId: String(skill._id),
      teamId,
      type: skill.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const memberFolder = await createSkillWithOwnerSnapshot({
      teamId,
      tmbId: String(member.tmbId),
      name: 'member-folder',
      type: AgentSkillTypeEnum.folder
    });

    const res = await Call(updateHandler, {
      auth: member,
      body: { skillId: String(skill._id), parentId: String(memberFolder._id) }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(SkillErrEnum.unAuthSkill);

    const unchanged = await findAgentSkillById(skill._id);
    expect(unchanged?.parentId ?? null).toBeNull();
  });
});

it('rejects moving a leaf beneath another leaf without changing its parent', async () => {
  const { owner } = await getFakeUsers(1);
  const props = {
    teamId: owner.teamId,
    tmbId: owner.tmbId,
    type: AgentSkillTypeEnum.skill,
    source: AgentSkillSourceEnum.personal
  };
  const target = await insertAgentSkillDoc({ ...props, name: 'leaf-target' });
  const source = await insertAgentSkillDoc({ ...props, name: 'source' });
  const res = await Call(updateHandler, {
    auth: owner,
    body: { skillId: String(source._id), parentId: String(target._id) }
  });
  expect(res.error).toBe(CommonErrEnum.invalidParams);
  expect((await findAgentSkillById(source._id))?.parentId).toBeNull();
});

it('rejects moving an unknown-type node even when it resides in a manageable folder', async () => {
  const { owner } = await getFakeUsers(1);
  const folder = await createSkillWithOwnerSnapshot({
    teamId: owner.teamId,
    tmbId: owner.tmbId,
    name: 'parent-folder',
    type: AgentSkillTypeEnum.folder
  });
  const targetFolder = await createSkillWithOwnerSnapshot({
    teamId: owner.teamId,
    tmbId: owner.tmbId,
    name: 'target-folder',
    type: AgentSkillTypeEnum.folder
  });
  const unknownNode = await insertAgentSkillDoc({
    teamId: owner.teamId,
    tmbId: owner.tmbId,
    parentId: folder._id,
    name: 'future-node',
    type: AgentSkillTypeEnum.skill,
    source: AgentSkillSourceEnum.personal
  });
  await connectionMongo.connection
    .db!.collection('agent_skills')
    .updateOne({ _id: unknownNode._id }, { $set: { type: 'bundle_v2' } });

  const res = await Call(updateHandler, {
    auth: owner,
    body: { skillId: String(unknownNode._id), parentId: String(targetFolder._id) }
  });
  expect(res.error).toBe(SkillErrEnum.unAuthSkill);
  expect(String((await findAgentSkillById(unknownNode._id))?.parentId)).toBe(String(folder._id));
});
