import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import type { ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';

/**
 * 找到用户可继续使用的团队，排除已删除团队和无效成员关系。
 */
export const getUserFallbackTeam = async ({
  userId,
  excludedTeamId,
  session
}: {
  userId: string;
  excludedTeamId?: string;
  session?: ClientSession;
}) => {
  const tx = bridgeClientSessionToDbSession(session, 'main');
  const teamRepo = injectRepo(TeamRepoToken);
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const normalizedUserId = String(userId);
  const normalizedExcludedTeamId = excludedTeamId ? String(excludedTeamId) : undefined;

  const ownerTeamId = await teamRepo.findOldestActiveIdByOwner({
    ownerId: normalizedUserId,
    ...(normalizedExcludedTeamId ? { excludeTeamId: normalizedExcludedTeamId } : {}),
    sortBy: 'createTime',
    tx
  });

  if (ownerTeamId) {
    const ownerTmbId = await teamMemberRepo.findActiveIdByTeamAndUser({
      teamId: ownerTeamId,
      userId: normalizedUserId,
      tx
    });
    if (ownerTmbId) {
      return { teamId: ownerTeamId, tmbId: ownerTmbId };
    }
  }

  const members = await teamMemberRepo.listActiveTeamIdsByUser({
    userId: normalizedUserId,
    excludeTeamId: normalizedExcludedTeamId,
    tx
  });

  if (members.length === 0) return null;

  const activeTeamIds = await teamRepo.listActiveIdsByIds({
    ids: members.map((member) => member.teamId),
    tx
  });
  if (activeTeamIds.length === 0) return null;

  const validTeams = new Set(activeTeamIds);
  const candidates = members.flatMap((member) => {
    return validTeams.has(member.teamId) ? [{ teamId: member.teamId, tmbId: member._id }] : [];
  });

  return candidates[0] ?? null;
};
