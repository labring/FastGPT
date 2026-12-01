import { afterAll, describe, expect, it } from 'vitest';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { getSkillNameAndDeletedMap } from '@fastgpt/service/core/ai/skill/manage/query';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';

describe('getSkillNameAndDeletedMap', () => {
  const createdSkillIds: Types.ObjectId[] = [];

  afterAll(async () => {
    if (createdSkillIds.length > 0) {
      await MongoAgentSkills.deleteMany({ _id: { $in: createdSkillIds } });
    }
  });

  it('returns an empty map for empty or invalid ids', async () => {
    expect(await getSkillNameAndDeletedMap([])).toEqual(new Map());
    expect(await getSkillNameAndDeletedMap(['invalid-id', '123456789012'])).toEqual(new Map());
  });

  it('resolves active and soft-deleted skills across teams and ignores missing ids', async () => {
    const activeSkill = await MongoAgentSkills.create({
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Active Skill'
    });
    const deletedSkill = await MongoAgentSkills.create({
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Deleted Skill',
      deleteTime: new Date('2026-05-01T00:00:00.000Z')
    });
    createdSkillIds.push(activeSkill._id, deletedSkill._id);

    const activeId = String(activeSkill._id);
    const deletedId = String(deletedSkill._id);
    const missingId = new Types.ObjectId().toHexString();

    const result = await getSkillNameAndDeletedMap([
      activeId.toUpperCase(),
      activeId,
      deletedId,
      missingId,
      'skillEdit'
    ]);

    expect(result).toEqual(
      new Map([
        [activeId, { name: 'Active Skill', deleted: false }],
        [deletedId, { name: 'Deleted Skill', deleted: true }]
      ])
    );
  });
});
