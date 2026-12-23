/**
 * Agent Sandbox 运维视图应用侧编排层：
 * 通过各业务域提供的窄投影批量读取接口补充 Team / App / Skill / User 展示名称，
 * 避免编排层直接依赖其他域的底层持久化 Model。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { isAppSandboxSourceType, isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import {
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { MAX_OPS_EVENT_KEYWORD_LENGTH } from '@fastgpt/global/common/opsEvent/constants';
import type { SandboxSourceTypeRead } from '@fastgpt/global/core/ai/sandbox/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  AgentSandboxOpsEventItem,
  AgentSandboxOpsInstanceItem
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import type {
  RawSandboxOpsEventItem,
  RawSandboxOpsInstanceItem
} from '@fastgpt/service/core/ai/sandbox/application/ops';
import { getSkillNameAndDeletedMap } from '@fastgpt/service/core/ai/skill/manage/query';
import { getAppNameAndDeletedMap } from '@fastgpt/service/core/app/controller';
import { getUsernameMap } from '@fastgpt/service/support/user/controller';
import { getTeamMemberMap, getTeamNameMap } from '@fastgpt/service/support/user/team/utils';

type SandboxOpsOwnershipFields = {
  sourceType?: SandboxSourceTypeRead;
  sourceId?: string;
  teamId?: string;
  userId?: string;
};

type SandboxOpsOwnershipDisplay = {
  sourceName: string | null;
  sourceDeleted: boolean;
  teamName: string | null;
  userName: string | null;
};

async function loadSandboxOpsOwnershipMaps(items: ReadonlyArray<SandboxOpsOwnershipFields>) {
  const rawTeamIds: string[] = [];
  const rawAppIds: string[] = [];
  const rawSkillIds: string[] = [];
  // 沙盒记录的 userId 在登录态会话下通常写入 tmbId（TeamMember._id），少数场景可能为 User._id 或外链/skillEdit 标识
  const rawUserIds: string[] = [];

  for (const item of items) {
    if (item.teamId) {
      rawTeamIds.push(item.teamId);
    }
    if (item.userId) {
      rawUserIds.push(item.userId);
    }
    if (item.sourceId && isSandboxSourceType(item.sourceType)) {
      if (isAppSandboxSourceType(item.sourceType)) {
        rawAppIds.push(item.sourceId);
      } else if (item.sourceType === ChatSourceTypeEnum.skillEdit) {
        rawSkillIds.push(item.sourceId);
      }
    }
  }

  const uniqueMemberIds = toUniqueEntityIds(rawUserIds);

  const [teamNameMap, appMap, skillMap, memberMap, userNameMap] = await Promise.all([
    rawTeamIds.length > 0 ? getTeamNameMap(rawTeamIds) : Promise.resolve(new Map<string, string>()),
    rawAppIds.length > 0
      ? getAppNameAndDeletedMap(rawAppIds)
      : Promise.resolve(new Map<string, { name: string; deleted: boolean }>()),
    rawSkillIds.length > 0
      ? getSkillNameAndDeletedMap(rawSkillIds)
      : Promise.resolve(new Map<string, { name: string; deleted: boolean }>()),
    // getTeamMemberMap 内部使用 Types.ObjectId.isValid（会放行任意 12 字符字符串），此处先按 24 位 hex 过滤去重
    uniqueMemberIds.length > 0
      ? getTeamMemberMap({ memberIds: uniqueMemberIds, fields: '_id name' })
      : Promise.resolve(new Map<string, { name?: string }>()),
    rawUserIds.length > 0 ? getUsernameMap(rawUserIds) : Promise.resolve(new Map<string, string>())
  ]);

  return { teamNameMap, appMap, skillMap, memberMap, userNameMap };
}

function resolveSandboxOpsOwnershipDisplay(
  item: SandboxOpsOwnershipFields,
  maps: Awaited<ReturnType<typeof loadSandboxOpsOwnershipMaps>>
): SandboxOpsOwnershipDisplay {
  const { teamNameMap, appMap, skillMap, memberMap, userNameMap } = maps;

  let sourceName: string | null = null;
  let sourceDeleted = false;
  // 跨版本未知 sourceType 无法查表，保留 sourceDeleted=false 避免误标为源已删除
  if (item.sourceId && isSandboxSourceType(item.sourceType)) {
    const sourceKey = normalizeEntityId(item.sourceId);
    const sourceEntry = isAppSandboxSourceType(item.sourceType)
      ? appMap.get(sourceKey)
      : item.sourceType === ChatSourceTypeEnum.skillEdit
        ? skillMap.get(sourceKey)
        : undefined;
    sourceName = sourceEntry?.name || null;
    sourceDeleted = sourceEntry ? sourceEntry.deleted : true;
  }

  const teamKey = item.teamId ? normalizeEntityId(item.teamId) : undefined;
  const teamName = teamKey ? teamNameMap.get(teamKey) || null : null;

  const userKey = item.userId ? normalizeEntityId(item.userId) : undefined;
  const userName = userKey
    ? memberMap.get(userKey)?.name || userNameMap.get(userKey) || null
    : null;

  return {
    sourceName,
    sourceDeleted,
    teamName,
    userName
  };
}

/** 按精确登录用户名反查匹配沙盒记录的 `tmbId` / `userId`（传入 `teamId` 时限定团队内成员）。 */
export async function resolveSandboxOpsKeywordUserIds(params: {
  keyword?: string;
  teamId?: string;
}): Promise<string[]> {
  const trimmedKeyword = params.keyword?.trim().slice(0, MAX_OPS_EVENT_KEYWORD_LENGTH);
  if (!trimmedKeyword) return [];

  const trimmedTeamId = params.teamId?.trim();
  if (trimmedTeamId && !isValidEntityId(trimmedTeamId)) {
    return [];
  }

  const userId = await injectRepo(UserRepoToken).findIdByUsername({
    username: trimmedKeyword,
    useReadReplica: true
  });
  if (!userId) return [];

  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  if (trimmedTeamId) {
    const tmbIds = await teamMemberRepo.listIdsByTeamAndUserIds({
      teamId: trimmedTeamId,
      userIds: [userId],
      useReadReplica: true
    });
    return tmbIds.length > 0 ? [...tmbIds, userId] : [];
  }

  const tmbIds = await teamMemberRepo.listIdsByUserIds({
    userIds: [userId],
    useReadReplica: true
  });
  return [...tmbIds, userId];
}

/** 批量回表补充沙盒列表或详情中的团队名、应用/技能名与用户名。 */
export async function enrichSandboxOpsInstances(
  items: RawSandboxOpsInstanceItem[]
): Promise<AgentSandboxOpsInstanceItem[]> {
  if (items.length === 0) return [];

  const maps = await loadSandboxOpsOwnershipMaps(items);
  return items.map((item) => ({
    ...item,
    ...resolveSandboxOpsOwnershipDisplay(item, maps)
  }));
}

/** 批量回表补充沙盒异常事件中的团队名、应用/技能名与用户名（对孤儿或全局事件的可选归属字段安全判空）。 */
export async function enrichSandboxOpsEvents(
  items: RawSandboxOpsEventItem[]
): Promise<AgentSandboxOpsEventItem[]> {
  if (items.length === 0) return [];

  const maps = await loadSandboxOpsOwnershipMaps(items);
  return items.map((item) => ({
    ...item,
    ...resolveSandboxOpsOwnershipDisplay(item, maps)
  }));
}
