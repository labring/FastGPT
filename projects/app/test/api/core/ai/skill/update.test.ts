import { beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/ai/skill/update';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import {
  findAgentSkillById,
  insertAgentSkillDoc,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import * as skillAuth from '@fastgpt/service/support/permission/skill/auth';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('skill update avatar lifecycle', () => {
  beforeEach(() => {
    vi.mocked(addAuditLog).mockClear();
  });
  it.each([
    {
      title: 'passes new avatar and old avatar on replacement',
      bodyAvatar: '/api/system/img/avatar/team-1/new-skill.png',
      expectedRefreshArg: '/api/system/img/avatar/team-1/new-skill.png',
      expectedStored: '/api/system/img/avatar/team-1/new-skill.png'
    },
    {
      title:
        'maps explicit empty-string avatar clear to null so old avatar is scheduled for deletion',
      bodyAvatar: '',
      expectedRefreshArg: null,
      expectedStored: ''
    },
    {
      title: 'skips refreshAvatar when avatar is omitted',
      bodyAvatar: undefined,
      expectedRefreshArg: undefined,
      expectedStored: '/api/system/img/avatar/team-1/old-skill.png'
    }
  ])('$title', async ({ bodyAvatar, expectedRefreshArg, expectedStored }) => {
    const { owner } = await getFakeUsers(1);
    const oldAvatar = '/api/system/img/avatar/team-1/old-skill.png';
    const skill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Avatar Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      avatar: oldAvatar
    });

    const baseAvatarSource = getS3AvatarSource();
    const refreshAvatarSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      refreshAvatar: refreshAvatarSpy
    }));

    try {
      const res = await Call(handler, {
        auth: owner,
        body: {
          skillId: String(skill._id),
          name: 'Updated Skill',
          ...(bodyAvatar !== undefined ? { avatar: bodyAvatar } : {})
        }
      });

      expect(res.code).toBe(200);
      if (bodyAvatar === undefined) {
        expect(refreshAvatarSpy).not.toHaveBeenCalled();
      } else {
        expect(refreshAvatarSpy).toHaveBeenCalledExactlyOnceWith(
          expectedRefreshArg,
          oldAvatar,
          expect.anything()
        );
      }
      expect((await findAgentSkillById(skill._id))?.avatar).toBe(expectedStored);
    } finally {
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });

  it('uses the in-transaction pre-update avatar instead of stale authSkill avatar under concurrent updates', async () => {
    const { owner } = await getFakeUsers(1);
    const avatarA = `/api/system/img/avatar/${owner.teamId}/skill-a.png`;
    const avatarB = `/api/system/img/avatar/${owner.teamId}/skill-b.png`;
    const avatarC = `/api/system/img/avatar/${owner.teamId}/skill-c.png`;
    const skill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Concurrent Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      avatar: avatarA
    });

    const originalAuthSkill = skillAuth.authSkill;
    const authSpy = vi.spyOn(skillAuth, 'authSkill').mockImplementationOnce(async (params) => {
      const authResult = await originalAuthSkill(params);
      // 模拟鉴权后、当前事务执行前，另一笔并发保存已把头像 A 替换为 B。
      await updateOneAgentSkillDoc({
        filter: { _id: skill._id },
        update: { $set: { avatar: avatarB } }
      });
      return authResult;
    });

    const baseAvatarSource = getS3AvatarSource();
    const refreshAvatarSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      refreshAvatar: refreshAvatarSpy
    }));

    try {
      const res = await Call(handler, {
        auth: owner,
        body: { skillId: String(skill._id), avatar: avatarC }
      });

      expect(res.code).toBe(200);
      expect(refreshAvatarSpy).toHaveBeenCalledExactlyOnceWith(avatarC, avatarB, expect.anything());
      expect((await findAgentSkillById(skill._id))?.avatar).toBe(avatarC);
    } finally {
      authSpy.mockRestore();
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });

  it('rejects with unExist and skips TTL promotion and audit when skill is deleted after auth', async () => {
    const { owner } = await getFakeUsers(1);
    const oldAvatar = `/api/system/img/avatar/${owner.teamId}/del-skill-old.png`;
    const newAvatar = `/api/system/img/avatar/${owner.teamId}/del-skill-new.png`;
    const skill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Deleting Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      avatar: oldAvatar
    });

    const originalAuthSkill = skillAuth.authSkill;
    const authSpy = vi.spyOn(skillAuth, 'authSkill').mockImplementationOnce(async (params) => {
      const authResult = await originalAuthSkill(params);
      await updateOneAgentSkillDoc({
        filter: { _id: skill._id },
        update: { $set: { deleteTime: new Date() } }
      });
      return authResult;
    });

    const baseAvatarSource = getS3AvatarSource();
    const refreshAvatarSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getS3AvatarSource).mockImplementation(() => ({
      ...baseAvatarSource,
      refreshAvatar: refreshAvatarSpy
    }));

    try {
      const res = await Call(handler, {
        auth: owner,
        body: { skillId: String(skill._id), name: 'Should Fail', avatar: newAvatar }
      });

      expect(res.code).toBe(500);
      expect(res.error).toBe(SkillErrEnum.unExist);
      expect(refreshAvatarSpy).not.toHaveBeenCalled();
      expect(addAuditLog).not.toHaveBeenCalled();
      expect((await findAgentSkillById(skill._id))?.avatar).toBe(oldAvatar);
    } finally {
      authSpy.mockRestore();
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });

  it('allows system root to update cross-team personal skills and system skills', async () => {
    const [{ owner }, root] = await Promise.all([getFakeUsers(1), getRootUser()]);
    const foreignSkill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Foreign Team Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });
    const systemSkill = await insertAgentSkillDoc({
      name: 'Global System Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.system
    });

    const foreignRes = await Call(handler, {
      auth: root,
      body: {
        skillId: String(foreignSkill._id),
        name: 'Updated Foreign Skill'
      }
    });
    expect(foreignRes.code).toBe(200);
    expect((await findAgentSkillById(foreignSkill._id))?.name).toBe('Updated Foreign Skill');

    const systemRes = await Call(handler, {
      auth: root,
      body: {
        skillId: String(systemSkill._id),
        name: 'Updated System Skill'
      }
    });
    expect(systemRes.code).toBe(200);
    expect((await findAgentSkillById(systemSkill._id))?.name).toBe('Updated System Skill');
  });

  it('allows renaming a personal skill whose legacy currentRuntimeSkills cache is corrupted', async () => {
    const { owner } = await getFakeUsers(1);
    const skill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Corrupted Runtime Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });

    await connectionMongo.connection.db!.collection('agent_skills').updateOne(
      { _id: new Types.ObjectId(String(skill._id)) },
      {
        $set: {
          currentRuntimeSkills: [{ name: 999, path: null }]
        }
      }
    );

    const res = await Call(handler, {
      auth: owner,
      body: {
        skillId: String(skill._id),
        name: 'Renamed Despite Corrupted Cache'
      }
    });

    expect(res.code).toBe(200);
    expect((await findAgentSkillById(skill._id))?.name).toBe('Renamed Despite Corrupted Cache');
  });
});
