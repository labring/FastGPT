import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';

/**
 * 统一的个人协作者/成员关系写入守卫（必须在 `withTeamLock` + 写事务内调用）：
 * 禁止将已离职（`leave`）成员写入或写回个人 ACL、群组或组织，同时保留 `pendingLeave` 与外来 `root` 既有语义。
 */
export async function assertCollaboratorMembersNotLeft({
  teamId,
  tmbIds,
  tx
}: {
  teamId: string;
  tmbIds: readonly (string | undefined)[];
  tx: DbSession;
}): Promise<void> {
  const uniqueTmbIds = Array.from(
    new Set(
      tmbIds.filter((id): id is string => Boolean(id)).map((id) => normalizeEntityId(String(id)))
    )
  );
  if (uniqueTmbIds.length === 0) return;

  const leftTmbIds = await injectRepo(TeamMemberRepoToken).listIdsByTeamAndIds({
    teamId: String(teamId),
    ids: uniqueTmbIds,
    statuses: [TeamMemberStatusEnum.leave],
    tx
  });
  if (leftTmbIds.length > 0) {
    return Promise.reject(TeamErrEnum.userNotActive);
  }
}
