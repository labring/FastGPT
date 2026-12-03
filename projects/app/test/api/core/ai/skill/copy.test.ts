import { describe, expect, it } from 'vitest';
import copyHandler from '@/pages/api/core/ai/skill/copy';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';
import { uploadSkillPackage } from '@fastgpt/service/core/ai/skill/package/storage';
import { getS3SkillSource } from '@fastgpt/service/common/s3/sources/skill';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('skill/copy', () => {
  it('copies source version storage, runtimeSkills, and removes temporary package TTL', async () => {
    const owner = await getUser(`skill-copy-${getNanoid(6)}`);
    const skill = await MongoAgentSkills.create({
      name: 'Source Skill',
      description: 'Original description',
      category: [],
      source: AgentSkillSourceEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const skillId = String(skill._id);

    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
    const runtimeSkills = [
      { name: 'runner', description: 'Runner skill', path: 'skills/runner/SKILL.md' }
    ];
    const sourcePackage = Buffer.from('mock-skill-package-archive');
    const storageInfo = await uploadSkillPackage({
      teamId: owner.teamId,
      skillId,
      packageObjectId: 'v0',
      packageBuffer: sourcePackage,
      extension: 'tar.zst'
    });
    const sourceVersion = await versionRepo.create({
      data: {
        skillId,
        tmbId: String(owner.tmbId),
        versionName: 'v0',
        storageKey: storageInfo.key,
        runtimeSkills
      }
    });
    await MongoAgentSkills.updateOne(
      { _id: skillId },
      { $set: { currentVersionId: sourceVersion._id, currentRuntimeSkills: runtimeSkills } }
    );

    const res = await Call<{ skillId: string }, Record<string, never>, { skillId: string }>(
      copyHandler,
      {
        auth: owner,
        body: { skillId }
      }
    );

    expect(res.code).toBe(200);
    const copiedSkillId = res.data.skillId;
    const copiedSkill = await MongoAgentSkills.findById(copiedSkillId).lean();
    expect(copiedSkill?.name).toBe('Source Skill Copy');
    expect(copiedSkill?.currentRuntimeSkills).toEqual(runtimeSkills);
    expect(copiedSkill?.currentVersionId).toBeTruthy();

    const copiedPage = await versionRepo.findPageBySkillId({ skillId: copiedSkillId });
    expect(copiedPage.total).toBe(1);

    const copiedVersion = await versionRepo.findByIdAndSkillId({
      id: String(copiedSkill!.currentVersionId),
      skillId: copiedSkillId
    });
    expect(copiedVersion).not.toBeNull();
    expect(copiedVersion?._id).toBe(String(copiedSkill?.currentVersionId));
    expect(copiedVersion?.versionName).toBe('Copied from Source Skill');
    expect(copiedVersion?.runtimeSkills).toEqual(runtimeSkills);
    expect(copiedVersion?.storageKey).toMatch(/\.tar\.zst$/);

    const pendingTtls = await injectRepo(S3TtlRepoToken).findPendingKeys({
      bucketName: getS3SkillSource().bucketName,
      keys: [copiedVersion!.storageKey]
    });
    expect(pendingTtls).toEqual([]);
  });

  it('rejects copy when source skill has no currentVersionId', async () => {
    const owner = await getUser(`skill-copy-no-ver-${getNanoid(6)}`);
    const skill = await MongoAgentSkills.create({
      name: 'Empty Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });

    const res = await Call(copyHandler, {
      auth: owner,
      body: { skillId: String(skill._id) }
    });

    expect(res.code).not.toBe(200);
    expect(res.error).toBe(SkillErrEnum.noStorage);
  });
});
