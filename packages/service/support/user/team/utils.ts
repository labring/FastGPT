import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { WorkflowRunAuthPolicy } from '@fastgpt/dal/redis/workflow/runPayload';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  type TeamMemberAuditDisplayDTO,
  type TeamMemberDisplayDTO,
  type TeamMemberDTO,
  type TeamMemberNameDTO
} from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import type { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';
import type { TeamMemberStatusReadType } from '@fastgpt/global/support/user/team/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { assertCancellation } from '../account/cancellation/guard';

export type TeamMemberMapEntry = {
  _id: string;
  teamId?: string;
  userId?: string;
  name?: string;
  isSetMemberName?: boolean;
  role?: TeamMemberRoleEnum;
  status?: TeamMemberStatusReadType;
  avatar?: string;
  createTime?: Date;
  updateTime?: Date;
};

const normalizeMapEntry = (
  item: TeamMemberNameDTO | TeamMemberDisplayDTO | TeamMemberAuditDisplayDTO | TeamMemberDTO
): TeamMemberMapEntry => {
  const entry: TeamMemberMapEntry = {
    _id: item._id,
    name: item.name
  };
  if ('avatar' in item) {
    entry.avatar = item.avatar;
  }
  if ('status' in item) {
    entry.status = item.status;
  }
  if ('teamId' in item) {
    entry.teamId = item.teamId;
    entry.userId = item.userId;
    entry.isSetMemberName = item.isSetMemberName;
    entry.role = item.role;
    entry.createTime = item.createTime;
    entry.updateTime = item.updateTime;
  }
  return entry;
};

/**
 * 按团队 ID 批量查询团队名称，返回以规范化团队 ID 为键的映射。
 * 自动过滤非法 ID 并去重，使用主库窄投影读取。
 */
export async function getTeamNameMap(
  ids: ReadonlyArray<string | null | undefined>
): Promise<Map<string, string>> {
  const uniqueIds = toUniqueEntityIds(ids);
  if (uniqueIds.length === 0) return new Map();

  const teams = await injectRepo(TeamRepoToken).listNamesByIds({ ids: uniqueIds });

  return new Map(teams.map((team) => [team._id, team.name]));
}

/**
 * 批量查询团队成员并按成员 ID 建索引。
 * 统一过滤非法 ID 和空查询，避免调用方在循环中反复 find。
 */
export async function getTeamMemberMap({
  teamId,
  memberIds,
  fields,
  tx
}: {
  teamId?: string | { toString(): string };
  memberIds?: Array<string | { toString(): string }>;
  fields?: string;
  tx?: DbSession;
}): Promise<Map<string, TeamMemberMapEntry>> {
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const normalizedTeamId = teamId !== undefined ? String(teamId) : undefined;

  if (memberIds !== undefined) {
    const ids = toUniqueEntityIds(memberIds.map((id) => String(id)));
    if (ids.length === 0) return new Map();

    if (fields === '_id' && normalizedTeamId !== undefined) {
      const matchedIds = await teamMemberRepo.listIdsByTeamAndIds({
        teamId: normalizedTeamId,
        ids,
        tx
      });
      return new Map(matchedIds.map((id) => [id, { _id: id }]));
    }

    const members = await (() => {
      if (fields === '_id' || fields === '_id name') {
        return teamMemberRepo.listNamesByIds({ ids, teamId: normalizedTeamId, tx });
      }
      if (fields === '_id name avatar' || fields === '_id avatar name') {
        return teamMemberRepo.listDisplaysByIds({ ids, teamId: normalizedTeamId, tx });
      }
      if (fields === '_id name avatar status') {
        return teamMemberRepo.listAuditDisplaysByIds({ ids, teamId: normalizedTeamId, tx });
      }
      return teamMemberRepo.listByIds({ ids, teamId: normalizedTeamId, tx });
    })();

    return new Map(members.map((member) => [member._id, normalizeMapEntry(member)]));
  }

  if (normalizedTeamId === undefined) {
    return new Map();
  }

  if (fields === '_id') {
    const matchedIds = await teamMemberRepo.listIdsByTeam({ teamId: normalizedTeamId, tx });
    return new Map(matchedIds.map((id) => [id, { _id: id }]));
  }

  const members =
    fields === '_id name' || fields === '_id name avatar' || fields === '_id avatar name'
      ? await teamMemberRepo.listDisplaysByTeam({ teamId: normalizedTeamId, tx })
      : await teamMemberRepo.listByTeam({ teamId: normalizedTeamId, tx });

  return new Map(members.map((member) => [member._id, normalizeMapEntry(member)]));
}

export async function getUserIdByTmbId(tmbId: string) {
  const tmb = tmbId
    ? await injectRepo(TeamMemberRepoToken).findUserIdById({ id: String(tmbId) })
    : null;
  if (!tmb) return Promise.reject(TeamErrEnum.notUser);
  return tmb.userId;
}

/**
 * 根据 HTTP 入口已完成的鉴权结果，生成供 Worker 复验运行人状态与注销门禁的权威策略矩阵（单一事实源）。
 */
export function resolveWorkflowRunAuthPolicy({
  isRoot = false,
  authType,
  apiKeyType,
  isAnonymousShareLink = false
}: {
  isRoot?: boolean;
  authType?: `${AuthUserTypeEnum}` | string;
  apiKeyType?: ApiKeyTypeEnum | string;
  isAnonymousShareLink?: boolean;
}): WorkflowRunAuthPolicy {
  if (isRoot) {
    return {
      isRoot: true,
      checkMemberActive: 'skip',
      checkTeamCancellation: false,
      checkUserCancellation: false
    };
  }
  if (apiKeyType === ApiKeyTypeEnum.app) {
    return {
      isRoot: false,
      checkMemberActive: 'skip',
      checkTeamCancellation: true,
      checkUserCancellation: false
    };
  }
  if (isAnonymousShareLink) {
    return {
      isRoot: false,
      checkMemberActive: 'skip',
      checkTeamCancellation: true,
      checkUserCancellation: true
    };
  }
  if (authType === AuthUserTypeEnum.apikey) {
    return {
      isRoot: false,
      checkMemberActive: 'allowPendingLeave',
      checkTeamCancellation: true,
      checkUserCancellation: true
    };
  }
  return {
    isRoot: false,
    checkMemberActive: 'activeOnly',
    checkTeamCancellation: true,
    checkUserCancellation: true
  };
}

/**
 * 根据成员 ID 查询工作流运行人信息及团队外部账号/全局变量配置。
 * 并行回表 user（username/contact/timezone）与 team（name/openaiAccount/externalWorkflowVariables），
 * 避免工作流启动阶段重复查询同一成员的团队与用户信息。
 *
 * 当 Worker 跨进程实时重查运行人时，按 HTTP 传入的 `authPolicy` 复验团队有效态、成员在职态与注销态，
 * 保证与四类合法 HTTP 鉴权口径（普通成员 / 个人 API Key / 应用 API Key / 公开外链 / Root）完全一致。
 */
export async function getRunningUserInfoByTmbId(
  tmbId: string,
  options?: {
    verifyActiveAndCancellation?: boolean;
    expectedTeamId?: string;
    authPolicy?: WorkflowRunAuthPolicy;
  }
) {
  if (!tmbId) {
    return Promise.reject(TeamErrEnum.notUser);
  }

  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const tmb = await teamMemberRepo.findIdentityAndNameById({ id: String(tmbId) });
  if (!tmb) return Promise.reject(TeamErrEnum.notUser);

  if (options?.verifyActiveAndCancellation) {
    const policy: WorkflowRunAuthPolicy = options.authPolicy ?? {
      isRoot: false,
      checkMemberActive: 'activeOnly',
      checkTeamCancellation: true,
      checkUserCancellation: true
    };
    const effectiveTeamId = options.expectedTeamId
      ? String(options.expectedTeamId)
      : String(tmb.teamId);

    // 系统 Root 跨租户排查/管理时豁免 expectedTeamId 一致性检查与注销门禁（与 authCommon 一致）。
    if (
      !policy.isRoot &&
      options.expectedTeamId &&
      String(tmb.teamId) !== String(options.expectedTeamId)
    ) {
      return Promise.reject(TeamErrEnum.notUser);
    }

    if (
      policy.checkMemberActive === 'activeOnly' ||
      policy.checkMemberActive === 'allowPendingLeave'
    ) {
      const activeSession = await teamMemberRepo.findActiveOrPendingLeaveSessionById({
        id: String(tmbId),
        allowPendingLeave: policy.checkMemberActive === 'allowPendingLeave'
      });
      if (!activeSession) {
        return Promise.reject(TeamErrEnum.notUser);
      }
    } else if (!policy.isRoot) {
      // App 级 API Key 与免登录外链独立于归属人在职状态，但仍必须确认归属团队处于有效状态。
      const teamActive = await injectRepo(TeamRepoToken).existsActiveById({ id: effectiveTeamId });
      if (!teamActive) {
        return Promise.reject(TeamErrEnum.notUser);
      }
    }

    if (!policy.isRoot && (policy.checkTeamCancellation || policy.checkUserCancellation)) {
      await assertCancellation({
        teamId: effectiveTeamId,
        userId: policy.checkUserCancellation ? String(tmb.userId) : undefined
      });
    }
  }

  const [team, user] = await Promise.all([
    injectRepo(TeamRepoToken).findExternalProviderById({ id: tmb.teamId }),
    injectRepo(UserRepoToken).findRunningInfoById({ id: tmb.userId })
  ]);
  if (!team || !user) return Promise.reject(TeamErrEnum.notUser);

  return {
    username: user.username,
    teamName: team.name ?? '',
    memberName: tmb.name,
    contact: user.contact || '',
    teamId: tmb.teamId,
    tmbId: tmb._id,
    timezone: user.timezone ?? 'Asia/Shanghai',
    externalProvider: {
      openaiAccount: team.openaiAccount,
      externalWorkflowVariables: team.externalWorkflowVariables
    }
  };
}

export async function getUserChatInfo(tmbId: string) {
  const tmb = tmbId
    ? await injectRepo(TeamMemberRepoToken).findIdentityById({ id: String(tmbId) })
    : null;
  if (!tmb) return Promise.reject(TeamErrEnum.notUser);

  const [team, user] = await Promise.all([
    injectRepo(TeamRepoToken).findExternalProviderById({ id: tmb.teamId }),
    injectRepo(UserRepoToken).findTimezoneById({ id: tmb.userId })
  ]);
  if (!team || !user) return Promise.reject(TeamErrEnum.notUser);

  return {
    timezone: user.timezone ?? 'Asia/Shanghai',
    externalProvider: {
      openaiAccount: team.openaiAccount,
      externalWorkflowVariables: team.externalWorkflowVariables
    }
  };
}
