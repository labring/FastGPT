/**
 * Agent Sandbox 运维视图应用侧编排层：
 * 通过各业务域提供的窄投影批量读取接口补充 Team / App / Skill / User 展示名称，
 * 避免编排层直接依赖其他域的底层持久化 Model。
 */
import { isAppSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { normalizeEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { AgentSandboxOpsInstanceItem } from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import type { RawSandboxOpsInstanceItem } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { getSkillNameAndDeletedMap } from '@fastgpt/service/core/ai/skill/manage/query';
import { getAppNameAndDeletedMap } from '@fastgpt/service/core/app/controller';
import { getUsernameMap } from '@fastgpt/service/support/user/controller';
import { getTeamMemberMap, getTeamNameMap } from '@fastgpt/service/support/user/team/utils';

/** 批量回表补充沙盒列表或详情中的团队名、应用/技能名与用户名。 */
export async function enrichSandboxOpsInstances(
  items: RawSandboxOpsInstanceItem[]
): Promise<AgentSandboxOpsInstanceItem[]> {
  if (items.length === 0) return [];

  const rawTeamIds = items.map((item) => item.teamId);
  const rawAppIds = items
    .filter((item) => isAppSandboxSourceType(item.sourceType))
    .map((item) => item.sourceId);
  const rawSkillIds = items
    .filter((item) => item.sourceType === ChatSourceTypeEnum.skillEdit)
    .map((item) => item.sourceId);
  // 沙盒记录的 userId 在登录态会话下通常写入 tmbId（TeamMember._id），少数场景可能为 User._id 或外链/skillEdit 标识
  const rawUserIds = items.map((item) => item.userId);

  const [teamNameMap, appMap, skillMap, memberMap, userNameMap] = await Promise.all([
    getTeamNameMap(rawTeamIds),
    getAppNameAndDeletedMap(rawAppIds),
    getSkillNameAndDeletedMap(rawSkillIds),
    // getTeamMemberMap 内部使用 Types.ObjectId.isValid（会放行任意 12 字符字符串），此处先按 24 位 hex 过滤去重
    getTeamMemberMap({ memberIds: toUniqueEntityIds(rawUserIds), fields: '_id name' }),
    getUsernameMap(rawUserIds)
  ]);

  return items.map((item) => {
    const sourceKey = normalizeEntityId(item.sourceId);
    const sourceEntry = isAppSandboxSourceType(item.sourceType)
      ? appMap.get(sourceKey)
      : skillMap.get(sourceKey);

    const teamKey = item.teamId ? normalizeEntityId(item.teamId) : undefined;
    const teamName = teamKey ? (teamNameMap.get(teamKey) ?? null) : null;
    const userKey = normalizeEntityId(item.userId);
    const userName = memberMap.get(userKey)?.name || userNameMap.get(userKey) || null;

    return {
      ...item,
      sourceName: sourceEntry?.name || null,
      sourceDeleted: sourceEntry ? sourceEntry.deleted : true,
      teamName: teamName || null,
      userName
    };
  });
}
