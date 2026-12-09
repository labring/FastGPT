import { afterAll, describe, expect, it } from 'vitest';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getSkillNameAndDeletedMap } from '@fastgpt/service/core/ai/skill/manage/query';
import { deleteAgentSkillDocs, insertAgentSkillDoc } from '@test/utils/agentSkillFixture';

describe('getSkillNameAndDeletedMap', () => {
  const createdSkillIds: Types.ObjectId[] = [];

  afterAll(async () => {
    if (createdSkillIds.length > 0) {
      await deleteAgentSkillDocs({ _id: { $in: createdSkillIds } });
    }
  });

  it('returns an empty map for empty or invalid ids', async () => {
    expect(await getSkillNameAndDeletedMap([])).toEqual(new Map());
    expect(await getSkillNameAndDeletedMap(['invalid-id', '123456789012'])).toEqual(new Map());
  });

  it('resolves active and soft-deleted skills across teams and ignores missing ids', async () => {
    const activeSkill = await insertAgentSkillDoc({
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Active Skill'
    });
    const deletedSkill = await insertAgentSkillDoc({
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

  it('resolves active skill name and deleted=false even when legacy avatar, type, or name is corrupted', async () => {
    const dirtySkill = await insertAgentSkillDoc({
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Legacy Avatar Skill'
    });
    const dirtyNameSkill = await insertAgentSkillDoc({
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Will Become Numeric'
    });
    createdSkillIds.push(dirtySkill._id, dirtyNameSkill._id);

    const collection = connectionMongo.connection.db!.collection('agent_skills');
    await collection.updateOne(
      { _id: dirtySkill._id },
      { $set: { avatar: 12345, type: 'legacy_corrupt_type' } }
    );
    await collection.updateOne({ _id: dirtyNameSkill._id }, { $set: { name: 12345 } });

    const result = await getSkillNameAndDeletedMap([
      String(dirtySkill._id),
      String(dirtyNameSkill._id)
    ]);
    expect(result).toEqual(
      new Map([
        [String(dirtySkill._id), { name: 'Legacy Avatar Skill', deleted: false }],
        [String(dirtyNameSkill._id), { name: '', deleted: false }]
      ])
    );
  });

  it('fails fast instead of silently dropping rows when deleteTime is corrupted', async () => {
    const corruptDeleteTimeSkill = await insertAgentSkillDoc({
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.skill,
      name: 'Corrupt DeleteTime Skill'
    });
    createdSkillIds.push(corruptDeleteTimeSkill._id);

    await connectionMongo.connection
      .db!.collection('agent_skills')
      .updateOne({ _id: corruptDeleteTimeSkill._id }, { $set: { deleteTime: 'not-a-date' } });

    await expect(getSkillNameAndDeletedMap([String(corruptDeleteTimeSkill._id)])).rejects.toThrow(
      DbRecordCorruptedError
    );
  });
});
