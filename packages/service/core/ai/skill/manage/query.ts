import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';

/**
 * 按 Skill ID 批量查询名称与软删除标记（包含已软删除记录），返回以规范化 Skill ID 为键的映射。
 * 自动过滤非法 ID 并去重，使用主库窄投影读取以避免从库复制延迟误判缺失。
 */
export async function getSkillNameAndDeletedMap(
  ids: ReadonlyArray<string | null | undefined>
): Promise<Map<string, { name: string; deleted: boolean }>> {
  const uniqueIds = toUniqueEntityIds(ids);
  if (uniqueIds.length === 0) return new Map();

  const skills = await injectRepo(AgentSkillRepoToken).findNodesByIds({
    ids: uniqueIds,
    includeDeleted: true
  });

  return new Map(
    skills.map((skill) => [
      skill._id,
      {
        name: skill.name,
        deleted: skill.deleteTime !== null
      }
    ])
  );
}
