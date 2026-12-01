import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { AgentSkillSchemaType } from '@fastgpt/global/core/ai/skill/type';
import { MongoAgentSkills } from '../model/schema';

/**
 * Get a live skill by ID.
 */
export async function getSkillById(skillId: string): Promise<AgentSkillSchemaType | null> {
  const skill = await MongoAgentSkills.findOne({
    _id: skillId,
    deleteTime: null
  }).lean();

  return skill as AgentSkillSchemaType | null;
}

/**
 * 按 Skill ID 批量查询名称与软删除标记（包含已软删除记录），返回以规范化 Skill ID 为键的映射。
 * 自动过滤非法 ID 并去重，使用主库窄投影读取以避免从库复制延迟误判缺失。
 */
export async function getSkillNameAndDeletedMap(
  ids: ReadonlyArray<string | null | undefined>
): Promise<Map<string, { name: string; deleted: boolean }>> {
  const uniqueIds = toUniqueEntityIds(ids);
  if (uniqueIds.length === 0) return new Map();

  const skills = await MongoAgentSkills.find(
    { _id: { $in: uniqueIds } },
    { _id: 1, name: 1, deleteTime: 1 }
  ).lean<Array<{ _id: unknown; name?: string; deleteTime?: Date | null }>>();

  return new Map(
    skills.map((skill) => [
      String(skill._id),
      {
        name: skill.name ?? '',
        deleted: skill.deleteTime !== null && skill.deleteTime !== undefined
      }
    ])
  );
}

/**
 * Check if user can modify/delete a skill.
 *
 * This is a narrow ownership helper; API routes should prefer authSkill for
 * full permission and inheritance semantics.
 */
export async function canModifySkill(skillId: string, tmbId: string): Promise<boolean> {
  const skill = await MongoAgentSkills.findOne({
    _id: skillId,
    deleteTime: null
  });

  if (!skill) {
    return false;
  }

  if (skill.source === AgentSkillSourceEnum.system) {
    return false;
  }

  return skill.tmbId?.toString() === tmbId;
}
