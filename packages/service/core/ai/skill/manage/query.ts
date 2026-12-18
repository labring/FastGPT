import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { AgentSkillListItemDTO } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';

/**
 * Get a live skill by ID.
 */
export async function getSkillById(skillId: string): Promise<AgentSkillListItemDTO | null> {
  return injectRepo(AgentSkillRepoToken).findActiveById({
    id: skillId,
    includeRuntimeSkills: true
  });
}

/**
 * 按 Skill ID 批量查询名称与软删除标记（包含已软删除记录），返回以规范化 Skill ID 为键的映射。
 * 自动过滤非法 ID 并去重，使用主库极窄 3 字段（`_id`/`name`/`deleteTime`）读取以避免从库复制延迟误判缺失或因 `avatar`/`type` 等无关脏字段丢行。
 */
export async function getSkillNameAndDeletedMap(
  ids: ReadonlyArray<string | null | undefined>
): Promise<Map<string, { name: string; deleted: boolean }>> {
  const uniqueIds = toUniqueEntityIds(ids);
  if (uniqueIds.length === 0) return new Map();

  const skills = await injectRepo(AgentSkillRepoToken).findNameStatusesByIds({
    ids: uniqueIds,
    includeDeleted: true
  });

  return new Map(
    skills.map((skill) => [
      skill._id,
      {
        name: skill.name ?? '',
        deleted: skill.deleteTime !== null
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
  const skill = await injectRepo(AgentSkillRepoToken).findNodeById({
    id: skillId
  });

  if (!skill) {
    return false;
  }

  if (skill.source !== AgentSkillSourceEnum.personal) {
    return false;
  }

  return skill.tmbId === tmbId;
}
