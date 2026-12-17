import { injectRepo } from '@fastgpt/dal/db/container';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { accountCancellationCache } from '@fastgpt/dal/redis/caches';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';

/** 读取用户 active 注销记录；inactive Cache 命中时直接返回，active 命中仍需回源获取完整记录；传入 `tx` 时绕过缓存并在当前事务快照上读取。 */
export const getActiveAccountCancellationByUserId = async (
  userId?: string,
  options?: { tx?: DbSession }
) => {
  if (!userId) return null;

  const tx = options?.tx;
  // 事务内必须跳过 Redis inactive 缓存短路径并直接在当前事务快照上回源，避免读到事务外陈旧状态或回填未提交缓存。
  if (tx !== undefined) {
    return injectRepo(AccountCancellationRepoToken).findActiveByUserId({
      userId,
      tx
    });
  }

  const cachedCancellation = await accountCancellationCache.get('user', userId);
  if (cachedCancellation === false) return null;

  const cancellation = await injectRepo(AccountCancellationRepoToken).findActiveByUserId({
    userId
  });

  if (cachedCancellation === undefined) {
    await accountCancellationCache.setIfAbsent('user', userId, !!cancellation);
  }

  return cancellation;
};

/**
 * 通过团队当前 owner 动态关联注销记录，生命周期集合不保存 ownerTeamIds 快照。
 * inactive Cache 命中时直接返回，active 命中仍需回源获取完整记录；传入 `tx` 时绕过缓存并在当前事务快照上读取。
 */
export const getActiveAccountCancellationByTeamId = async (
  teamId?: string,
  options?: { tx?: DbSession }
) => {
  if (!teamId || !isValidEntityId(teamId)) return null;

  const tx = options?.tx;
  if (tx !== undefined) {
    const team = await injectRepo(TeamRepoToken).findOwnerById({ id: teamId, tx });
    if (!team?.ownerId) {
      return null;
    }

    return injectRepo(AccountCancellationRepoToken).findActiveByUserId({
      userId: String(team.ownerId),
      tx
    });
  }

  const cachedCancellation = await accountCancellationCache.get('team', teamId);
  if (cachedCancellation === false) return null;

  const team = await injectRepo(TeamRepoToken).findOwnerById({ id: teamId });
  if (!team?.ownerId) {
    if (cachedCancellation === undefined) {
      await accountCancellationCache.setIfAbsent('team', teamId, false);
    }
    return null;
  }

  const cancellation = await injectRepo(AccountCancellationRepoToken).findActiveByUserId({
    userId: String(team.ownerId)
  });

  if (cachedCancellation === undefined) {
    await accountCancellationCache.setIfAbsent('team', teamId, !!cancellation);
  }

  return cancellation;
};

/** 批量读取已查询团队 owner 的注销状态，避免 fallback 为了注销检查重复读取团队。 */
export const getActiveAccountCancellationsByTeams = async (
  teams: { _id: unknown; ownerId?: unknown }[]
) => {
  const teamsWithOwners = teams.filter((team) => team.ownerId);
  const ownerIds = Array.from(
    new Set(teamsWithOwners.map((team) => normalizeEntityId(String(team.ownerId))))
  );

  const records =
    ownerIds.length > 0
      ? await injectRepo(AccountCancellationRepoToken).findActiveByUserIds({
          userIds: ownerIds
        })
      : [];
  const recordsByOwnerId = new Map(
    records.map((record) => [normalizeEntityId(record.userId), record] as const)
  );

  return teamsWithOwners.flatMap((team) => {
    const record = recordsByOwnerId.get(normalizeEntityId(String(team.ownerId)));
    return record ? [{ teamId: String(team._id), record }] : [];
  });
};

/** 批量读取团队 owner 的注销状态，供只持有团队 ID 的调用方使用。 */
export const getActiveAccountCancellationsByTeamIds = async (teamIds: string[]) => {
  const uniqueTeamIds = Array.from(new Set(teamIds.filter(Boolean)));
  if (uniqueTeamIds.length === 0) return [];

  const teams = await injectRepo(TeamRepoToken).listOwnersByIds({ ids: uniqueTeamIds });

  return getActiveAccountCancellationsByTeams(teams);
};
