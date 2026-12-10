import { describe, expect, it, vi } from 'vitest';
import deleteHandler from '@/pages/api/core/ai/skill/delete';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { findAgentSkillById, insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

const { mockAddAgentSkillDeleteJob } = vi.hoisted(() => ({
  mockAddAgentSkillDeleteJob: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@fastgpt/service/core/ai/skill/delete', () => ({
  addAgentSkillDeleteJob: mockAddAgentSkillDeleteJob
}));

describe('skill/delete API', () => {
  it('deletes a personal skill and folder subtree even when root non-node fields are corrupted', async () => {
    const { owner } = await getFakeUsers(1);
    const leafSkill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Corrupted Leaf Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });
    const folder = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Corrupted Root Folder',
      type: AgentSkillTypeEnum.folder,
      source: AgentSkillSourceEnum.personal
    });
    const childSkill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      parentId: folder._id,
      name: 'Healthy Child Skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });

    await connectionMongo.connection.db!.collection('agent_skills').updateMany(
      {
        _id: {
          $in: [new Types.ObjectId(String(leafSkill._id)), new Types.ObjectId(String(folder._id))]
        }
      },
      {
        $set: {
          currentRuntimeSkills: [{ name: 999, path: null }],
          category: ['legacy_unknown_category'],
          creationStatus: 'corrupted_status'
        }
      }
    );

    const leafRes = await Call(deleteHandler, {
      auth: owner,
      query: { skillId: String(leafSkill._id) }
    });
    expect(leafRes.code).toBe(200);
    expect((await findAgentSkillById(leafSkill._id))?.deleteTime).toBeInstanceOf(Date);
    expect(mockAddAgentSkillDeleteJob).toHaveBeenCalledWith({
      teamId: owner.teamId,
      skillId: String(leafSkill._id)
    });

    const folderRes = await Call(deleteHandler, {
      auth: owner,
      query: { skillId: String(folder._id) }
    });
    expect(folderRes.code).toBe(200);
    expect((await findAgentSkillById(folder._id))?.deleteTime).toBeInstanceOf(Date);
    expect((await findAgentSkillById(childSkill._id))?.deleteTime).toBeInstanceOf(Date);
    expect(mockAddAgentSkillDeleteJob).toHaveBeenCalledWith({
      teamId: owner.teamId,
      skillId: String(folder._id)
    });
  });

  it('deletes a folder subtree via ID-only projection when a child skill has legacy numeric avatar', async () => {
    const { owner } = await getFakeUsers(1);
    const folder = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Folder With Dirty Child Avatar',
      type: AgentSkillTypeEnum.folder,
      source: AgentSkillSourceEnum.personal
    });
    const childSkill = await insertAgentSkillDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      parentId: folder._id,
      name: 'Numeric Avatar Child',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal
    });

    await connectionMongo.connection
      .db!.collection('agent_skills')
      .updateOne(
        { _id: new Types.ObjectId(String(childSkill._id)) },
        { $set: { avatar: 12345, type: 'legacy_corrupt_type' } }
      );

    const res = await Call<Record<string, never>, { skillId: string }, string[]>(deleteHandler, {
      auth: owner,
      query: { skillId: String(folder._id) }
    });
    expect(res.code).toBe(200);
    expect((await findAgentSkillById(folder._id))?.deleteTime).toBeInstanceOf(Date);
    expect((await findAgentSkillById(childSkill._id))?.deleteTime).toBeInstanceOf(Date);
  });
});
