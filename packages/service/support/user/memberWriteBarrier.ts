import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction, type RunInTransactionOptions } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  memberWriteBarrier,
  MemberWriteBarrierDrainTimeoutError,
  MemberWriteBarrierFencedError,
  MemberWriteBarrierFenceUnavailableError,
  type MemberWriteBarrierContext,
  type WithLeaveFenceOptions
} from '@fastgpt/dal/redis/lease/memberWriteBarrier';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { ApiHttpError } from '../../common/http/apiError';

/**
 * 成员写屏障事务内状态核验策略：
 * - `active`（默认）：Web 会话交互式创建，严格要求成员状态为 `active`；
 * - `activeOrPendingLeave`：个人 API Key 创建路径，与鉴权口径一致，放行非停用转入的 `pendingLeave` 成员（离职 confirmLeave 时仍由栅栏排空并置 `leave` 阻断）；
 * - `notLeft`：后台定时同步复用历史 `dataset.tmbId` 的路径，仅放行已知在队/暂停态（`active`/`pendingLeave`/`forbidden`），对 `leave`、历史 `waiting`、`unknown` 及缺失成员一律 fail-closed 拦截。
 */
export type MemberWriteBarrierCheckMode = 'active' | 'activeOrPendingLeave' | 'notLeft';

/** 按请求认证类型映射成员写屏障校验口径，确保 Web 会话与个人 API Key 与鉴权边界保持单一事实源。 */
export const resolveMemberWriteCheckModeFromAuthType = (
  authType?: `${AuthUserTypeEnum}`
): MemberWriteBarrierCheckMode =>
  authType === AuthUserTypeEnum.apikey ? 'activeOrPendingLeave' : 'active';

/**
 * 在写事务（或写屏障保护的落库临界区）内校验归属成员仍具备写入资格。
 * 复用既有双库 `TeamMemberRepoToken` 方法，零 `oceanbase/**` 改动即在 Mongo 与 OceanBase 双引擎生效。
 */
export const assertActiveMemberInTx = async ({
  teamId,
  tmbId,
  tx,
  mode = 'active'
}: {
  teamId: string;
  tmbId: string;
  tx?: DbSession;
  mode?: MemberWriteBarrierCheckMode;
}): Promise<void> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const normalizedTmbId = normalizeEntityId(String(tmbId));
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);

  if (mode === 'active') {
    const activeId = await teamMemberRepo.findActiveIdByIdAndTeam({
      id: normalizedTmbId,
      teamId: normalizedTeamId,
      tx
    });
    if (!activeId) {
      return Promise.reject(TeamErrEnum.userNotActive);
    }
    return;
  }

  if (mode === 'activeOrPendingLeave') {
    const allowed = await teamMemberRepo.existsActiveOrPendingLeaveByIdAndTeam({
      id: normalizedTmbId,
      teamId: normalizedTeamId,
      tx
    });
    if (!allowed) {
      return Promise.reject(TeamErrEnum.userNotActive);
    }
    return;
  }

  const member = await teamMemberRepo.findStatusByTeamAndId({
    teamId: normalizedTeamId,
    id: normalizedTmbId,
    tx
  });
  if (
    !member ||
    (member.status !== TeamMemberStatusEnum.active &&
      member.status !== TeamMemberStatusEnum.pendingLeave &&
      member.status !== TeamMemberStatusEnum.forbidden)
  ) {
    return Promise.reject(TeamErrEnum.userNotActive);
  }
};

/**
 * 资源创建持久化临界区的成员级共享写屏障：
 * - 严格位于既有配额锁 / 团队锁 / 数据库事务之外（锁顺序：成员写屏障 → 配额锁/团队锁 → DB 事务）；
 * - 仅包裹持久化临界区，严禁包住 S3 上传拷贝、外部 HTTP 或大文件解析等慢 I/O；
 * - 命中成员离职栅栏时统一映射为 `TeamErrEnum.userNotActive`（HTTP 403）。
 */
export const withMemberResourceWriteBarrier = async <T>({
  teamId,
  tmbId,
  ttlMs,
  fn
}: {
  teamId: string;
  tmbId: string;
  ttlMs?: number;
  fn: (barrier: MemberWriteBarrierContext) => Promise<T>;
}): Promise<T> => {
  try {
    return await memberWriteBarrier.withWriteSlot({
      teamId,
      tmbId,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      fn
    });
  } catch (error) {
    if (error instanceof MemberWriteBarrierFencedError) {
      return Promise.reject(TeamErrEnum.userNotActive);
    }
    throw error;
  }
};

/**
 * 单成员、无需额外锁的写事务。重试时重新检查成员，提交前实时核验写槽。
 * 有配额锁或团队锁时，仍由调用方在屏障内先取锁再开事务。
 */
export const runMemberResourceWriteTransaction = <T>({
  teamId,
  tmbId,
  mode,
  checkAt = 'beforeWrite',
  write,
  options
}: {
  teamId: string;
  tmbId: string;
  mode?: MemberWriteBarrierCheckMode;
  /** 集合先校验知识库和父目录，再在提交前校验成员，保留原有错误优先级。 */
  checkAt?: 'beforeWrite' | 'beforeCommit';
  write: (tx: DbSession) => Promise<T>;
  options: RunInTransactionOptions;
}): Promise<T> =>
  withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      runInTransaction(async (tx) => {
        const checkMember = () => assertActiveMemberInTx({ teamId, tmbId, mode, tx });
        if (checkAt !== 'beforeCommit') await checkMember();
        const result = await write(tx);
        if (checkAt === 'beforeCommit') await checkMember();
        await barrier.verifyValid();
        return result;
      }, options)
  });

/**
 * 成员离职排空栅栏（严格位于 `withTeamLock` 与数据库事务之外）：
 * 先阻断该成员一切后续资源创建，排空先进入的在途写槽位后，在心跳保护下执行离职交接；
 * 栅栏抢占超时或在途写排空超时统一映射为 HTTP 409（`operation_in_progress`），保持主仓与 Pro 语义一致。
 */
export const withMemberLeaveWriteFence = async <T>(
  options: WithLeaveFenceOptions<T>
): Promise<T> => {
  try {
    return await memberWriteBarrier.withLeaveFence(options);
  } catch (error) {
    if (
      error instanceof MemberWriteBarrierFenceUnavailableError ||
      error instanceof MemberWriteBarrierDrainTimeoutError
    ) {
      throw new ApiHttpError(409, i18nT('common:code_error.team_error.operation_in_progress'));
    }
    throw error;
  }
};
