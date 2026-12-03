import { describe, expect, it, vi } from 'vitest';
import copyHandler from '@/pages/api/core/ai/skill/copy';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as sessionRunModule from '@fastgpt/service/common/mongo/sessionRun';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';
import * as skillManage from '@fastgpt/service/core/ai/skill/manage';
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

  it('copies S3 avatar before transaction and rolls back legacy Mongo avatar copy on tx abort', async () => {
    const owner = await getUser(`skill-copy-avatar-${getNanoid(6)}`);
    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);

    // 1. S3 托管头像必须在 mongoSessionRun 开启之前完成拷贝，并在事务内移除临时 TTL。
    const sourceS3Avatar = `/api/system/img/avatar/${owner.teamId}/skill-src.png`;
    const copiedS3Avatar = `/api/system/img/avatar/${owner.teamId}/skill-copied.png`;
    const s3Skill = await MongoAgentSkills.create({
      name: 'S3 Avatar Skill',
      avatar: sourceS3Avatar,
      source: AgentSkillSourceEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const s3SkillId = String(s3Skill._id);
    const s3Pkg = await uploadSkillPackage({
      teamId: owner.teamId,
      skillId: s3SkillId,
      packageObjectId: 'v0',
      packageBuffer: Buffer.from('mock-pkg'),
      extension: 'tar.zst'
    });
    const s3Version = await versionRepo.create({
      data: {
        skillId: s3SkillId,
        tmbId: String(owner.tmbId),
        versionName: 'v0',
        storageKey: s3Pkg.key,
        runtimeSkills: []
      }
    });
    await MongoAgentSkills.updateOne(
      { _id: s3SkillId },
      { $set: { currentVersionId: s3Version._id } }
    );

    const order: string[] = [];
    const baseAvatarSource = getS3AvatarSource();
    const copyAvatarSpy = vi.fn().mockImplementation(async () => {
      order.push('copyAvatar');
      return copiedS3Avatar;
    });
    const refreshAvatarSpy = vi.fn().mockImplementation(async () => {
      order.push('refreshAvatar');
    });
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      copyAvatar: copyAvatarSpy,
      refreshAvatar: refreshAvatarSpy
    }));
    const actualSessionRun = await vi.importActual<typeof sessionRunModule>(
      '@fastgpt/service/common/mongo/sessionRun'
    );
    const sessionRunSpy = vi
      .spyOn(sessionRunModule, 'mongoSessionRun')
      .mockImplementation(async (fn, options) => {
        order.push('tx:start');
        const result = await actualSessionRun.mongoSessionRun(fn, options);
        order.push('tx:end');
        return result;
      });

    try {
      const s3Res = await Call<{ skillId: string }, Record<string, never>, { skillId: string }>(
        copyHandler,
        {
          auth: owner,
          body: { skillId: s3SkillId }
        }
      );

      expect(s3Res.code).toBe(200);
      expect(order.slice(0, 4)).toEqual(['copyAvatar', 'tx:start', 'refreshAvatar', 'tx:end']);
      expect(copyAvatarSpy).toHaveBeenCalledTimes(1);
      expect(refreshAvatarSpy).toHaveBeenCalledTimes(1);
      expect(copyAvatarSpy).toHaveBeenCalledWith(
        expect.objectContaining({ key: sourceS3Avatar, teamId: owner.teamId, temporary: true })
      );
      expect(refreshAvatarSpy).toHaveBeenCalledWith(copiedS3Avatar, undefined, expect.anything());
    } finally {
      sessionRunSpy.mockRestore();
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }

    // 2. 历史 Mongo 二进制头像在事务内复制；事务中止时必须回滚，图片总数保持不变。
    const legacyImage = await injectRepo(ImageRepoToken).create({
      data: {
        teamId: owner.teamId,
        binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        metadata: { mime: 'image/png' }
      }
    });
    const legacySkill = await MongoAgentSkills.create({
      name: 'Legacy Avatar Skill',
      avatar: `${imageBaseUrl}${legacyImage._id}.png`,
      source: AgentSkillSourceEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const legacySkillId = String(legacySkill._id);
    const legacyPkg = await uploadSkillPackage({
      teamId: owner.teamId,
      skillId: legacySkillId,
      packageObjectId: 'v0',
      packageBuffer: Buffer.from('mock-pkg-legacy'),
      extension: 'tar.zst'
    });
    const legacyVersion = await versionRepo.create({
      data: {
        skillId: legacySkillId,
        tmbId: String(owner.tmbId),
        versionName: 'v0',
        storageKey: legacyPkg.key,
        runtimeSkills: []
      }
    });
    await MongoAgentSkills.updateOne(
      { _id: legacySkillId },
      { $set: { currentVersionId: legacyVersion._id } }
    );

    const imagesCollection = connectionMongo.connection.db!.collection('images');
    const teamObjectId = new Types.ObjectId(owner.teamId);
    expect(await imagesCollection.countDocuments({ teamId: teamObjectId })).toBe(1);

    const legacySessionSpy = vi
      .spyOn(sessionRunModule, 'mongoSessionRun')
      .mockImplementation((fn, options) => actualSessionRun.mongoSessionRun(fn, options));
    const createSkillSpy = vi
      .spyOn(skillManage, 'createSkill')
      .mockRejectedValueOnce(new Error('tx-abort-after-legacy-avatar'));
    try {
      const failedRes = await Call(copyHandler, {
        auth: owner,
        body: { skillId: legacySkillId }
      });

      expect(failedRes.code).toBe(500);
      expect(await imagesCollection.countDocuments({ teamId: teamObjectId })).toBe(1);
    } finally {
      createSkillSpy.mockRestore();
      legacySessionSpy.mockRestore();
    }
  });
});
