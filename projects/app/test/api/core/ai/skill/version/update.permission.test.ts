import { beforeEach, describe, expect, it } from 'vitest';
import handler from '@/pages/api/core/ai/skill/version/update';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('skill/version/update permission', () => {
  let owner: Awaited<ReturnType<typeof getUser>>;
  let writer: Awaited<ReturnType<typeof getUser>>;
  let writableSkillId: string;
  let writableVersionId: string;
  let protectedSkillId: string;
  let protectedVersionId: string;

  beforeEach(async () => {
    owner = await getUser(`skill-version-owner-${getNanoid(6)}`);
    writer = await getUser(`skill-version-writer-${getNanoid(6)}`, owner.teamId);

    const [writableSkill, protectedSkill] = await MongoAgentSkills.create([
      {
        name: 'Writable Skill',
        source: AgentSkillSourceEnum.personal,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      },
      {
        name: 'Protected Skill',
        source: AgentSkillSourceEnum.personal,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      }
    ]);
    writableSkillId = String(writableSkill._id);
    protectedSkillId = String(protectedSkill._id);

    await MongoResourcePermission.create({
      resourceType: PerResourceTypeEnum.agentSkill,
      teamId: owner.teamId,
      resourceId: writableSkillId,
      tmbId: writer.tmbId,
      permission: WritePermissionVal
    });

    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
    const writableVersion = await versionRepo.create({
      data: {
        skillId: writableSkillId,
        tmbId: String(owner.tmbId),
        versionName: 'initial version',
        storageKey: `agent-skills/${owner.teamId}/${writableSkillId}/v0.zip`
      }
    });
    writableVersionId = writableVersion._id;

    const protectedVersion = await versionRepo.create({
      data: {
        skillId: protectedSkillId,
        tmbId: String(owner.tmbId),
        versionName: 'protected version',
        storageKey: `agent-skills/${owner.teamId}/${protectedSkillId}/v0.zip`
      }
    });
    protectedVersionId = protectedVersion._id;
  });

  it('不能用有写权限的 skillId 更新另一个 skill 的版本名', async () => {
    const res = await Call(handler, {
      auth: writer,
      body: {
        skillId: writableSkillId,
        versionId: protectedVersionId,
        versionName: 'tampered version'
      }
    });

    expect(res.code).not.toBe(200);
    expect(res.error).toBe(SkillErrEnum.invalidSkillId);

    const version = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
      id: protectedVersionId,
      skillId: protectedSkillId
    });
    expect(version?.versionName).toBe('protected version');
  });

  it('允许有写权限的协作者更新所属 skill 的版本名并拒绝非法 versionId', async () => {
    const okRes = await Call(handler, {
      auth: writer,
      body: {
        skillId: writableSkillId,
        versionId: writableVersionId,
        versionName: 'renamed version'
      }
    });
    expect(okRes.code).toBe(200);

    const updated = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
      id: writableVersionId,
      skillId: writableSkillId
    });
    expect(updated?.versionName).toBe('renamed version');

    const invalidIdRes = await Call(handler, {
      auth: writer,
      body: {
        skillId: writableSkillId,
        versionId: 'not-a-valid-version-id',
        versionName: 'nope'
      }
    });
    expect(invalidIdRes.code).not.toBe(200);
    expect(invalidIdRes.error).toBe(SkillErrEnum.invalidSkillId);
  });
});
