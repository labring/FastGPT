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
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import {
  findAgentSkillById,
  insertAgentSkillDoc,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import * as skillManage from '@fastgpt/service/core/ai/skill/manage';
import * as skillStorage from '@fastgpt/service/core/ai/skill/package/storage';
import { uploadSkillPackage } from '@fastgpt/service/core/ai/skill/package/storage';
import { getS3SkillSource } from '@fastgpt/service/common/s3/sources/skill';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

type TestUser = Awaited<ReturnType<typeof getUser>>;

/** 创建带当前版本存储包的源 Skill，返回 skillId。 */
const createSourceSkill = async ({
  owner,
  name,
  avatar,
  description,
  runtimeSkills = []
}: {
  owner: TestUser;
  name: string;
  avatar?: string;
  description?: string;
  runtimeSkills?: { name: string; description: string; path: string }[];
}) => {
  const skill = await insertAgentSkillDoc({
    name,
    avatar,
    description,
    category: [],
    source: AgentSkillSourceEnum.personal,
    teamId: owner.teamId,
    tmbId: owner.tmbId
  });
  const skillId = String(skill._id);
  const storageInfo = await uploadSkillPackage({
    teamId: owner.teamId,
    skillId,
    packageObjectId: 'v0',
    packageBuffer: Buffer.from(`mock-skill-package-${skillId}`),
    extension: 'tar.zst'
  });
  const version = await injectRepo(AgentSkillsVersionRepoToken).create({
    data: {
      skillId,
      tmbId: String(owner.tmbId),
      versionName: 'v0',
      storageKey: storageInfo.key,
      runtimeSkills
    }
  });
  await updateOneAgentSkillDoc({
    filter: { _id: skillId },
    update: { $set: { currentVersionId: version._id, currentRuntimeSkills: runtimeSkills } }
  });
  return skillId;
};

const callCopy = (owner: TestUser, skillId: string) =>
  Call<{ skillId: string }, Record<string, never>, { skillId: string }>(copyHandler, {
    auth: owner,
    body: { skillId }
  });

describe('skill/copy', () => {
  it('copies source version storage, runtimeSkills, and removes temporary package TTL', async () => {
    const owner = await getUser(`skill-copy-${getNanoid(6)}`);
    const runtimeSkills = [
      { name: 'runner', description: 'Runner skill', path: 'skills/runner/SKILL.md' }
    ];
    const skillId = await createSourceSkill({
      owner,
      name: 'Source Skill',
      description: 'Original description',
      runtimeSkills
    });

    const res = await callCopy(owner, skillId);

    expect(res.code).toBe(200);
    const copiedSkillId = res.data.skillId;
    const copiedSkill = await findAgentSkillById(copiedSkillId);
    expect(copiedSkill?.name).toBe('Source Skill Copy');
    expect(copiedSkill?.currentRuntimeSkills).toEqual(runtimeSkills);
    expect(copiedSkill?.currentVersionId).toBeTruthy();

    const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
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

  it('falls back to source skill currentRuntimeSkills when legacy version document lacks runtimeSkills', async () => {
    const owner = await getUser(`skill-copy-legacy-rt-${getNanoid(6)}`);
    const fallbackRuntimeSkills = [
      { name: 'legacy-runner', description: 'Legacy metadata', path: 'skills/legacy/SKILL.md' }
    ];
    const skillId = await createSourceSkill({
      owner,
      name: 'Legacy Metadata Skill',
      runtimeSkills: fallbackRuntimeSkills
    });

    const sourceSkill = await findAgentSkillById(skillId);
    expect(sourceSkill?.currentVersionId).toBeTruthy();

    // 模拟历史版本文档缺失 runtimeSkills 字段（读取层归一化为空数组），仅源 Skill 快照保留元数据
    await connectionMongo.connection.db
      ?.collection('agent_skills_versions')
      .updateOne(
        { _id: new Types.ObjectId(String(sourceSkill!.currentVersionId)) },
        { $unset: { runtimeSkills: '' } }
      );

    const res = await callCopy(owner, skillId);
    expect(res.code).toBe(200);

    const copiedSkill = await findAgentSkillById(res.data.skillId);
    expect(copiedSkill?.currentRuntimeSkills).toEqual(fallbackRuntimeSkills);

    const copiedVersion = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
      id: String(copiedSkill!.currentVersionId),
      skillId: res.data.skillId
    });
    expect(copiedVersion?.runtimeSkills).toEqual(fallbackRuntimeSkills);
  });

  it('ignores corrupted main-table currentRuntimeSkills cache when source version has valid runtimeSkills', async () => {
    const owner = await getUser(`skill-copy-dirty-cache-${getNanoid(6)}`);
    const versionRuntimeSkills = [
      { name: 'version-runner', description: 'From version', path: 'skills/version/SKILL.md' }
    ];
    const skillId = await createSourceSkill({
      owner,
      name: 'Valid Version Dirty Cache Skill',
      runtimeSkills: versionRuntimeSkills
    });

    // 模拟主表缓存 currentRuntimeSkills 存在缺失 path 的旧脏记录，但当前版本自身元数据完整
    await connectionMongo.connection.db!.collection('agent_skills').updateOne(
      { _id: new Types.ObjectId(skillId) },
      {
        $set: {
          currentRuntimeSkills: [{ name: 'broken-cache-entry', description: 'missing path' }]
        }
      }
    );

    const res = await callCopy(owner, skillId);
    expect(res.code).toBe(200);

    const copiedSkill = await findAgentSkillById(res.data.skillId);
    expect(copiedSkill?.currentRuntimeSkills).toEqual(versionRuntimeSkills);

    const copiedVersion = await injectRepo(AgentSkillsVersionRepoToken).findByIdAndSkillId({
      id: String(copiedSkill!.currentVersionId),
      skillId: res.data.skillId
    });
    expect(copiedVersion?.runtimeSkills).toEqual(versionRuntimeSkills);
  });

  it('rejects copy when source skill has no currentVersionId', async () => {
    const owner = await getUser(`skill-copy-no-ver-${getNanoid(6)}`);
    const skill = await insertAgentSkillDoc({
      name: 'Empty Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });

    const res = await callCopy(owner, String(skill._id));

    expect(res.code).not.toBe(200);
    expect(res.error).toBe(SkillErrEnum.noStorage);
  });

  it('copies S3 avatar before the transaction and removes its TTL inside the transaction', async () => {
    const owner = await getUser(`skill-copy-s3-avatar-${getNanoid(6)}`);
    const sourceS3Avatar = `/api/system/img/avatar/${owner.teamId}/skill-src.png`;
    const copiedS3Avatar = `/api/system/img/avatar/${owner.teamId}/skill-copied.png`;
    const skillId = await createSourceSkill({
      owner,
      name: 'S3 Avatar Skill',
      avatar: sourceS3Avatar
    });

    const order: string[] = [];
    const baseAvatarSource = getS3AvatarSource();
    const copyAvatarSpy = vi.spyOn(baseAvatarSource, 'copyAvatar').mockImplementation(async () => {
      order.push('copyAvatar');
      return copiedS3Avatar;
    });
    const refreshAvatarSpy = vi
      .spyOn(baseAvatarSource, 'refreshAvatar')
      .mockImplementation(async () => {
        order.push('refreshAvatar');
      });
    const prevAvatarSourceImpl = vi.mocked(getS3AvatarSource).getMockImplementation();
    vi.mocked(getS3AvatarSource).mockReturnValue(baseAvatarSource);
    const origRunInTransaction = dalTransaction.runInTransaction;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation(async (fn, options) => {
        order.push('tx:start');
        const result = await origRunInTransaction(fn, options);
        order.push('tx:end');
        return result;
      });

    try {
      const res = await callCopy(owner, skillId);

      expect(res.code).toBe(200);
      expect(order.slice(0, 4)).toEqual(['copyAvatar', 'tx:start', 'refreshAvatar', 'tx:end']);
      expect(copyAvatarSpy).toHaveBeenCalledTimes(1);
      expect(copyAvatarSpy).toHaveBeenCalledWith(
        expect.objectContaining({ key: sourceS3Avatar, teamId: owner.teamId, temporary: true })
      );
      expect(refreshAvatarSpy).toHaveBeenCalledTimes(1);
      expect(refreshAvatarSpy).toHaveBeenCalledWith(copiedS3Avatar, undefined, expect.anything());
    } finally {
      txSpy.mockRestore();
      copyAvatarSpy.mockRestore();
      refreshAvatarSpy.mockRestore();
      if (prevAvatarSourceImpl) {
        vi.mocked(getS3AvatarSource).mockImplementation(prevAvatarSourceImpl);
      } else {
        vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
      }
    }
  });

  it('copies legacy Mongo avatar inside the transaction and rolls it back on abort', async () => {
    const owner = await getUser(`skill-copy-legacy-avatar-${getNanoid(6)}`);
    const legacyImage = await injectRepo(ImageRepoToken).create({
      data: {
        teamId: owner.teamId,
        binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        metadata: { mime: 'image/png' }
      }
    });
    const skillId = await createSourceSkill({
      owner,
      name: 'Legacy Avatar Skill',
      avatar: `${imageBaseUrl}${legacyImage._id}.png`
    });

    const imagesCollection = connectionMongo.connection.db!.collection('images');
    const teamObjectId = new Types.ObjectId(owner.teamId);
    expect(await imagesCollection.countDocuments({ teamId: teamObjectId })).toBe(1);

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation((fn, options) => origRunInTransaction(fn, options));
    const createSkillSpy = vi
      .spyOn(skillManage, 'createSkill')
      .mockRejectedValueOnce(new Error('tx-abort-after-legacy-avatar'));
    try {
      const res = await callCopy(owner, skillId);

      expect(res.code).toBe(500);
      expect(await imagesCollection.countDocuments({ teamId: teamObjectId })).toBe(1);
    } finally {
      createSkillSpy.mockRestore();
      txSpy.mockRestore();
    }
  });

  it('rejects copy fail-closed when source skill has unknown type or unknown category', async () => {
    const owner = await getUser(`skill-copy-unknown-enum-${getNanoid(6)}`);
    const unknownTypeSkillId = await createSourceSkill({
      owner,
      name: 'Unknown Type Source'
    });
    const unknownCategorySkillId = await createSourceSkill({
      owner,
      name: 'Unknown Category Source'
    });
    const collection = connectionMongo.connection.db!.collection('agent_skills');
    await collection.updateOne(
      { _id: new Types.ObjectId(unknownTypeSkillId) },
      { $set: { type: 'future_node_type' } }
    );
    await collection.updateOne(
      { _id: new Types.ObjectId(unknownCategorySkillId) },
      { $set: { category: ['coding', 'future_category'] } }
    );

    const createSkillSpy = vi.spyOn(skillManage, 'createSkill');
    try {
      const unknownTypeRes = await callCopy(owner, unknownTypeSkillId);
      expect(unknownTypeRes.code).not.toBe(200);
      expect(unknownTypeRes.error).toBe(SkillErrEnum.unAuthSkill);

      const unknownCategoryRes = await callCopy(owner, unknownCategorySkillId);
      expect(unknownCategoryRes.code).not.toBe(200);
      expect(unknownCategoryRes.error).toBe(SkillErrEnum.invalidCategory);

      expect(createSkillSpy).not.toHaveBeenCalled();
    } finally {
      createSkillSpy.mockRestore();
    }
  });

  it('rejects copying a skill with unknown creationStatus without S3 copy or new versions, while normal ready skill still copies', async () => {
    const owner = await getUser(`skill-copy-archiving-${getNanoid(6)}`);
    const readySkillId = await createSourceSkill({
      owner,
      name: 'Ready Copy Source'
    });
    const archivingSkillId = await createSourceSkill({
      owner,
      name: 'Archiving Copy Source'
    });
    const skillsCollection = connectionMongo.connection.db!.collection('agent_skills');
    const versionsCollection = connectionMongo.connection.db!.collection('agent_skills_versions');
    await skillsCollection.updateOne(
      { _id: new Types.ObjectId(archivingSkillId) },
      { $set: { creationStatus: 'archiving' } }
    );

    const teamObjectId = new Types.ObjectId(owner.teamId);
    const skillCountBefore = await skillsCollection.countDocuments({ teamId: teamObjectId });
    const versionCountBefore = await versionsCollection.countDocuments({
      skillId: { $in: [new Types.ObjectId(readySkillId), new Types.ObjectId(archivingSkillId)] }
    });
    const copyPackageSpy = vi.spyOn(skillStorage, 'copySkillPackage');

    try {
      const archivingRes = await callCopy(owner, archivingSkillId);
      expect(archivingRes.code).not.toBe(200);
      expect(archivingRes.error).toBe(SkillErrEnum.noStorage);
      expect(copyPackageSpy).not.toHaveBeenCalled();
      expect(await skillsCollection.countDocuments({ teamId: teamObjectId })).toBe(
        skillCountBefore
      );
      expect(
        await versionsCollection.countDocuments({
          skillId: {
            $in: [new Types.ObjectId(readySkillId), new Types.ObjectId(archivingSkillId)]
          }
        })
      ).toBe(versionCountBefore);

      // 正常 ready 技能对照组仍可成功复制
      const readyRes = await callCopy(owner, readySkillId);
      expect(readyRes.code).toBe(200);
      expect(copyPackageSpy).toHaveBeenCalledTimes(1);
    } finally {
      copyPackageSpy.mockRestore();
    }
  });
});
