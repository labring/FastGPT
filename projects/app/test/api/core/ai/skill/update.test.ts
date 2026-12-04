import { describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/ai/skill/update';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('skill update avatar lifecycle', () => {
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
      title: 'passes undefined when avatar is omitted',
      bodyAvatar: undefined,
      expectedRefreshArg: undefined,
      expectedStored: '/api/system/img/avatar/team-1/old-skill.png'
    }
  ])('$title', async ({ bodyAvatar, expectedRefreshArg, expectedStored }) => {
    const { owner } = await getFakeUsers(1);
    const oldAvatar = '/api/system/img/avatar/team-1/old-skill.png';
    const skill = await MongoAgentSkills.create({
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
      expect(refreshAvatarSpy).toHaveBeenCalledTimes(1);
      expect(refreshAvatarSpy.mock.calls[0]?.[0]).toBe(expectedRefreshArg);
      expect(refreshAvatarSpy.mock.calls[0]?.[1]).toBe(oldAvatar);
      expect((await MongoAgentSkills.findById(skill._id).lean())?.avatar).toBe(expectedStored);
    } finally {
      vi.mocked(getS3AvatarSource).mockImplementation(() => baseAvatarSource);
    }
  });
});
