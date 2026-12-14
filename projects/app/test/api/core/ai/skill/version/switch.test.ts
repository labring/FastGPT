import { beforeEach, describe, expect, it } from 'vitest';
import handler from '@/pages/api/core/ai/skill/version/switch';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  findAgentSkillById,
  insertAgentSkillDocs,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('skill/version/switch', () => {
  let owner: Awaited<ReturnType<typeof getUser>>;
  let writer: Awaited<ReturnType<typeof getUser>>;
  let writableSkillId: string;
  let v1Id: string;
  let v2Id: string;
  let otherSkillVersionId: string;

  beforeEach(async () => {
    owner = await getUser(`skill-switch-owner-${getNanoid(6)}`);
    writer = await getUser(`skill-switch-writer-${getNanoid(6)}`, owner.teamId);

    const [writableSkill, otherSkill] = await insertAgentSkillDocs([
      {
        name: 'Switchable Skill',
        source: AgentSkillSourceEnum.personal,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      },
      {
        name: 'Other Skill',
        source: AgentSkillSourceEnum.personal,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      }
    ]);
    writableSkillId = String(writableSkill._id);
    const otherSkillId = String(otherSkill._id);

    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.agentSkill,
      teamId: owner.teamId,
      resourceId: writableSkillId,
      tmbId: writer.tmbId,
      permission: WritePermissionVal
    });

    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
    const v1 = await versionRepo.create({
      data: {
        skillId: writableSkillId,
        tmbId: String(owner.tmbId),
        versionName: 'v1',
        storageKey: `agent-skills/${owner.teamId}/${writableSkillId}/v1.zip`,
        runtimeSkills: [
          { name: 'alpha', description: 'Alpha skill', path: 'skills/alpha/SKILL.md' }
        ]
      }
    });
    const v2 = await versionRepo.create({
      data: {
        skillId: writableSkillId,
        tmbId: String(owner.tmbId),
        versionName: 'v2',
        storageKey: `agent-skills/${owner.teamId}/${writableSkillId}/v2.zip`,
        runtimeSkills: [{ name: 'beta', description: 'Beta skill', path: 'skills/beta/SKILL.md' }]
      }
    });
    const otherVersion = await versionRepo.create({
      data: {
        skillId: otherSkillId,
        tmbId: String(owner.tmbId),
        versionName: 'other',
        storageKey: `agent-skills/${owner.teamId}/${otherSkillId}/v1.zip`
      }
    });
    v1Id = v1._id;
    v2Id = v2._id;
    otherSkillVersionId = otherVersion._id;

    await updateOneAgentSkillDoc({
      filter: { _id: writableSkillId },
      update: {
        $set: {
          currentVersionId: v2Id,
          currentRuntimeSkills: v2.runtimeSkills
        }
      }
    });
  });

  it('switches currentVersionId and currentRuntimeSkills to target version', async () => {
    const res = await Call(handler, {
      auth: writer,
      body: {
        skillId: writableSkillId,
        versionId: v1Id
      }
    });

    expect(res.code).toBe(200);

    const skill = await findAgentSkillById(writableSkillId);
    expect(String(skill?.currentVersionId)).toBe(v1Id);
    expect(skill?.currentRuntimeSkills).toEqual([
      { name: 'alpha', description: 'Alpha skill', path: 'skills/alpha/SKILL.md' }
    ]);
  });

  it('rejects cross-skill, missing, or invalid versionId without mutating skill', async () => {
    for (const badVersionId of [otherSkillVersionId, createEntityId(), 'not-an-object-id']) {
      const res = await Call(handler, {
        auth: writer,
        body: {
          skillId: writableSkillId,
          versionId: badVersionId
        }
      });

      expect(res.code).not.toBe(200);
      expect(res.error).toBe(SkillErrEnum.invalidSkillId);
    }

    const skill = await findAgentSkillById(writableSkillId);
    expect(String(skill?.currentVersionId)).toBe(v2Id);
  });

  it('allows system root from another team to switch version on a foreign team skill', async () => {
    const root = await getRootUser();

    const res = await Call(handler, {
      auth: root,
      body: {
        skillId: writableSkillId,
        versionId: v1Id
      }
    });

    expect(res.code).toBe(200);
    const skill = await findAgentSkillById(writableSkillId);
    expect(String(skill?.currentVersionId)).toBe(v1Id);
    expect(skill?.currentRuntimeSkills).toEqual([
      { name: 'alpha', description: 'Alpha skill', path: 'skills/alpha/SKILL.md' }
    ]);
  });
});
