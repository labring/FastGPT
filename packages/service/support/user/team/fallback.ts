import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import type { ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';
import { MongoTeam } from './teamSchema';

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
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const normalizedUserId = String(userId);
  const normalizedExcludedTeamId = excludedTeamId ? String(excludedTeamId) : undefined;

  const ownerTeamQuery = MongoTeam.findOne(
    {
      ownerId: userId,
      ...(excludedTeamId ? { _id: { $ne: excludedTeamId } } : {}),
      $or: [{ deleteTime: { $exists: false } }, { deleteTime: null }]
    },
    { _id: 1 }
  ).sort({ createTime: 1 });
  if (session) ownerTeamQuery.session(session);
  const ownerTeam = await ownerTeamQuery.lean();

  if (ownerTeam) {
    const ownerTmbId = await teamMemberRepo.findActiveIdByTeamAndUser({
      teamId: String(ownerTeam._id),
      userId: normalizedUserId,
      tx
    });
    if (ownerTmbId) {
      return { teamId: String(ownerTeam._id), tmbId: ownerTmbId };
    }
  }

  const members = await teamMemberRepo.listActiveTeamIdsByUser({
    userId: normalizedUserId,
    excludeTeamId: normalizedExcludedTeamId,
    tx
  });

  if (members.length === 0) return null;

  const teamQuery = MongoTeam.find(
    {
      _id: { $in: members.map((member) => member.teamId) },
      $or: [{ deleteTime: { $exists: false } }, { deleteTime: null }]
    },
    { _id: 1, ownerId: 1 }
  );
  if (session) teamQuery.session(session);
  const teams = await teamQuery.lean();
  if (teams.length === 0) return null;

  const validTeams = new Set(teams.map((team) => String(team._id)));
  const candidates = members.flatMap((member) => {
    return validTeams.has(member.teamId) ? [{ teamId: member.teamId, tmbId: member._id }] : [];
  });

  return candidates[0] ?? null;
};
