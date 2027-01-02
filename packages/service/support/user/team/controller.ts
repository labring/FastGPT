import { runTransactionalReadPair } from '@fastgpt/dal/db/base';
import { injectRepo } from '@fastgpt/dal/db/container';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  type TeamMemberDTO,
  type TeamMemberDisplayDTO,
  type TeamMemberSessionInfoDTO
} from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { validateHeaderValue } from 'node:http';
import OpenAI from 'openai';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  isServerConfigError,
  isUserConfigError,
  UserConfigError
} from '@fastgpt/global/common/error/utils';
import { LOGO_ICON } from '@fastgpt/global/common/system/constants';
import { PRIVATE_URL_TEXT } from '@fastgpt/global/common/system/network';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamDefaultRoleVal } from '@fastgpt/global/support/permission/user/constant';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import {
  canManageTeamNotifications,
  type UpdateTeamProps
} from '@fastgpt/global/support/user/team/controller';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum,
  effectiveTeamMemberStatuses
} from '@fastgpt/global/support/user/team/constant';
import { normalizeExternalTeamMemberName } from '@fastgpt/global/support/user/team/memberName';
import { type TeamTmbItemType } from '@fastgpt/global/support/user/team/type';
import { getLogger, LogCategories } from '../../../common/logger';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getS3AvatarSource } from '../../../common/s3/sources/avatar';
import { checkUrlSafety } from '../../../common/system/utils';
import { defaultUserOpenAIBaseUrl, getAIApi } from '../../../core/ai/config';
import {
  classifyModelUpstreamError,
  isModelUpstreamTransportErrorCode
} from '../../../core/ai/error';
import { createTeamDefaultGroup } from '../../permission/memberGroup/teamDefaultGroup';
import { getTmbPermission } from '../../permission/controller';
import { createRootOrg } from '../../permission/org/controllers';
import { initTeamFreePlan } from '../../wallet/sub/utils';
import {
  assertAccountCancellationUserCanOwnTeam,
  formatTeamAccountCancellationSummary,
  getActiveAccountCancellationsByTeamIds
} from '../account/cancellation';
import { getUserFallbackTeam } from './fallback';
import { buildTeamMemberNameSortKey } from './sortKey';

const logger = getLogger(LogCategories.MODULE.USER.TEAM);
// 仅保留团队 OpenAI Key 探测特有的远端协议/证书传输错误码；核心网络与超时码复用 core/ai/error.ts。
const OPENAI_PROBE_EXTRA_TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  // Undici 远端代理与响应协议错误
  'UND_ERR_PRX_TLS',
  'UND_ERR_RESPONSE_STATUS_CODE',
  'UND_ERR_INVALID_RETURN_VALUE',
  'UND_ERR_RES_EXCEEDED_MAX_SIZE',
  // 其余 TLS / 证书校验错误
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_NOT_YET_VALID',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
]);

const isExternalTransportErrorCode = (code: string): boolean =>
  isModelUpstreamTransportErrorCode(code) ||
  OPENAI_PROBE_EXTRA_TRANSPORT_ERROR_CODES.has(code) ||
  code.startsWith('ERR_SSL_') ||
  code.startsWith('HPE_');

/** 根据登录用户名生成与多团队默认团队一致的团队名称。 */
export const getUserDefaultTeamName = (username: string) => `${username.slice(0, 10)} Team`;

async function buildTeamTmbItem(
  tmb: TeamMemberSessionInfoDTO | null,
  tx?: DbSession
): Promise<TeamTmbItemType> {
  if (!tmb) {
    throw TeamErrEnum.unAuthTeam;
  }
  const team = await injectRepo(TeamRepoToken).findById({
    id: tmb.teamId,
    tx
  });
  if (!team || team.deleteTime) {
    throw TeamErrEnum.unAuthTeam;
  }

  const [[[cancellation], roleResult], memberUser] = await runTransactionalReadPair({
    tx,
    runFirst: () =>
      runTransactionalReadPair({
        tx,
        runFirst: async () => getActiveAccountCancellationsByTeamIds([tmb.teamId]),
        runSecond: async () =>
          getTmbPermission({
            resourceType: PerResourceTypeEnum.team,
            teamId: tmb.teamId,
            tmbId: tmb._id,
            tx
          })
      }),
    runSecond: async () =>
      injectRepo(UserRepoToken).findUsernameById({
        id: tmb.userId,
        tx
      })
  });

  const role = roleResult ?? TeamDefaultRoleVal;
  // root 代管租户团队时不写入持久化 role='owner' 以免污染团队真实 owner 查询，但在运行时权限中始终具备团队最高所有权。
  const isRootUser = memberUser?.username === 'root';
  const isOwner = tmb.role === TeamMemberRoleEnum.owner || isRootUser;
  const status = tmb.status === undefined ? TeamMemberStatusEnum.active : tmb.status;
  const permission = new TeamPermission({ role, isOwner });

  return {
    userId: tmb.userId,
    teamId: tmb.teamId,
    teamAvatar: team.avatar,
    teamName: team.name,
    memberName: tmb.name,
    isSetMemberName: tmb.isSetMemberName ?? false,
    avatar: tmb.avatar,
    balance: team.balance,
    tmbId: tmb._id,
    role: tmb.role,
    status,
    permission,
    ...(canManageTeamNotifications({ status, permission })
      ? { notificationAccount: team.notificationAccount }
      : {}),

    openaiAccount: team.openaiAccount,
    externalWorkflowVariables: team.externalWorkflowVariables,
    isWecomTeam: !!team.meta?.wecom,
    ...(tmb.lastSwitchTime ? { lastSwitchTime: tmb.lastSwitchTime } : {}),
    ...(cancellation
      ? {
          accountCancellation: formatTeamAccountCancellationSummary(cancellation.record)
        }
      : {})
  };
}

export const getTeamOwner = async (teamId: string): Promise<TeamMemberDisplayDTO | null> => {
  return injectRepo(TeamMemberRepoToken).findOwnerDisplayByTeam({ teamId: String(teamId) });
};

export async function getTmbInfoByTmbId({
  tmbId,
  tx,
  allowPendingLeave = false
}: {
  tmbId: string;
  tx?: DbSession;
  /** 仅限个人 API Key / MCP 运行时调用链放行暂存态成员，Web 登录态保持默认 false。 */
  allowPendingLeave?: boolean;
}) {
  if (!tmbId) {
    return Promise.reject('tmbId or userId is required');
  }
  const tmb = await injectRepo(TeamMemberRepoToken).findActiveOrPendingLeaveSessionById({
    id: String(tmbId),
    allowPendingLeave,
    tx
  });
  return buildTeamTmbItem(tmb, tx);
}

export async function getUserDefaultTeam({ userId, tx }: { userId: string; tx?: DbSession }) {
  if (!userId) {
    return Promise.reject('tmbId or userId is required');
  }
  const tmb = await injectRepo(TeamMemberRepoToken).findFirstActiveSessionByUser({
    userId: String(userId),
    tx
  });
  return buildTeamTmbItem(tmb, tx);
}

/**
 * 在登录事务中为没有任何可用团队的用户创建个人团队。
 * 调用方必须在覆盖完整登录事务生命周期的用户锁中调用；函数内部再次检查团队，
 * 避免已提交的团队被重复创建。
 */
export async function createUserLoginTeam({
  userId,
  username,
  memberName,
  memberAvatar,
  tx
}: {
  userId: string;
  username: string;
  memberName?: string;
  memberAvatar?: string;
  tx: DbSession;
}) {
  await assertAccountCancellationUserCanOwnTeam(userId);

  const fallback = await getUserFallbackTeam({ userId, tx });
  if (fallback) return fallback.tmbId;

  const team = await injectRepo(TeamRepoToken).create({
    data: {
      ownerId: String(userId),
      name: getUserDefaultTeamName(username),
      avatar: LOGO_ICON
    },
    tx
  });
  const validMemberName = normalizeExternalTeamMemberName(memberName);
  const resolvedName = validMemberName ?? normalizeExternalTeamMemberName(username) ?? 'Member';
  const tmb = await injectRepo(TeamMemberRepoToken).create({
    data: {
      teamId: String(team._id),
      userId: String(userId),
      name: resolvedName,
      nameSortKey: buildTeamMemberNameSortKey(resolvedName),
      isSetMemberName: Boolean(validMemberName),
      role: TeamMemberRoleEnum.owner,
      status: TeamMemberStatusEnum.active,
      avatar: memberAvatar ?? LOGO_ICON
    },
    tx
  });

  // 兜底建队也按环境配置初始化全员组权限，并与登录事务一起提交或回滚。
  await createTeamDefaultGroup({ teamId: String(team._id), avatar: LOGO_ICON, tx });
  await initTeamFreePlan({ teamId: String(team._id), tx });
  await createRootOrg({ teamId: String(team._id), tx });

  logger.info('Login fallback team created', {
    userId,
    teamId: team._id,
    tmbId: tmb._id
  });

  return tmb._id;
}

export async function createDefaultTeam({
  userId,
  teamName = 'My Team',
  avatar = '/icon/logo.svg',
  tx
}: {
  userId: string;
  teamName?: string;
  avatar?: string;
  tx: DbSession;
}): Promise<TeamMemberDTO> {
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const normalizedUserId = String(userId);

  // auth default team
  const tmb = await teamMemberRepo.findFirstByUser({
    userId: normalizedUserId,
    tx
  });

  if (!tmb) {
    // create team
    const createdTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: normalizedUserId,
        name: teamName,
        avatar,
        createTime: new Date()
      },
      tx
    });
    const createdTeamId = createdTeam._id;
    // create team member
    const newMember = await teamMemberRepo.create({
      data: {
        teamId: createdTeamId,
        userId: normalizedUserId,
        name: 'Owner',
        nameSortKey: buildTeamMemberNameSortKey('Owner'),
        // root/默认团队初始化规则不变：系统常量名视为已设置
        isSetMemberName: true,
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      },
      tx
    });
    await createTeamDefaultGroup({ teamId: newMember.teamId, avatar, tx });
    await createRootOrg({ teamId: newMember.teamId, tx });
    logger.info('Default team created', { userId, teamId: newMember.teamId, tmbId: newMember._id });
    return newMember;
  } else {
    logger.info('Default team exists', { userId });
    return tmb;
  }
}

export async function updateTeam({
  pointReminder,
  teamId,
  name,
  avatar,
  openaiAccount,
  externalWorkflowVariable
}: UpdateTeamProps & { teamId: string }) {
  if (pointReminder !== undefined && !injectRepo(TeamRepoToken).savePointNotice) {
    throw new Error('Point reminders are unavailable for the current storage provider');
  }
  if (openaiAccount?.key) {
    const baseUrl = openaiAccount.baseUrl || defaultUserOpenAIBaseUrl;
    await checkUrlSafety(baseUrl, 'openaiAccount.baseUrl');

    // 在进入 SDK 构造请求头与发网前校验 Authorization 请求头合法性，
    // 防止含非 ByteString/换行/控制字符的 Key 触发未捕获 TypeError 并将原 Key 回显到响应或日志。
    const validateOpenAIKeyHeader = (apiKey: string) => {
      const authorization = `Bearer ${apiKey}`;
      try {
        validateHeaderValue('Authorization', authorization);
        new Headers({ Authorization: authorization });
      } catch {
        throw new UserConfigError(ModelErrEnum.invalidModelConfig);
      }
    };
    validateOpenAIKeyHeader(openaiAccount.key);

    openaiAccount = { ...openaiAccount, baseUrl };

    const { ai } = getAIApi({
      userKey: openaiAccount
    });

    /**
     * 探测异常归一化判定表（按来源优先级）：
     * 1. 带合法 HTTP status 的 OpenAI.APIError：已收到上游 HTTP 响应，响应体中的 error.code
     *    属于上游业务码（可能与 EMFILE 等本机码同名），统一交由上游分类器映射为不含原文的 UserConfigError。
     * 2. 非 HTTP 响应异常：优先沿顶层 cause 链保留 ServerConfigError（500）与既有 UserConfigError（400）；
     *    随后核验是否为确认的外部网络/超时/SSRF 拦截（多地址 AggregateError 同时带顶层 code 与 errors 时，
     *    优先检查非空 errors，仅当所有子项均确认为外部传输错误时才降级，避免首项网络码掩盖后续 ENOBUFS/EMFILE），
     *    或上游损坏 JSON（SyntaxError）；本机资源故障及其他未知本地异常保持原样抛出（HTTP 500）。
     */
    const normalizeOpenAIKeyCheckError = (error: unknown): unknown => {
      if (
        error instanceof OpenAI.APIError &&
        typeof error.status === 'number' &&
        Number.isInteger(error.status) &&
        error.status >= 100 &&
        error.status <= 599
      ) {
        const classification = classifyModelUpstreamError(error);
        return new UserConfigError(classification.errorCode ?? ModelErrEnum.invalidModelConfig);
      }

      const configError = (() => {
        const visited = new WeakSet<object>();
        let current: unknown = error;
        let depth = 0;
        while (
          typeof current === 'object' &&
          current !== null &&
          depth < 5 &&
          !visited.has(current)
        ) {
          visited.add(current);
          if (isServerConfigError(current) || isUserConfigError(current)) {
            return current;
          }
          current = 'cause' in current ? current.cause : undefined;
          depth++;
        }
        return undefined;
      })();
      if (configError !== undefined) {
        return configError;
      }

      const isConfirmedExternalTransportFailure = (
        target: unknown,
        state: { ancestors: ReadonlySet<object>; aggregateDepth: number } = {
          ancestors: new Set(),
          aggregateDepth: 0
        }
      ): boolean => {
        const chainVisited = new Set<object>(state.ancestors);
        let current: unknown = target;
        let depth = 0;
        let deepestCode: string | undefined;
        let deepestAggregateErrors: unknown[] | undefined;
        let hasTimeoutErrorName = false;
        let hasPrivateUrlText = false;
        let hasExternalTransportMessage = false;

        while (
          typeof current === 'object' &&
          current !== null &&
          depth < 5 &&
          !chainVisited.has(current)
        ) {
          chainVisited.add(current);
          if (isServerConfigError(current)) {
            return false;
          }
          if (isUserConfigError(current)) {
            return true;
          }
          // Node 多地址连接失败的 AggregateError 同时带取自首项的 code 与非空 errors，
          // 必须先识别非空 errors，避免首项外部网络码跳过全项检查。
          if ('errors' in current && Array.isArray(current.errors) && current.errors.length > 0) {
            deepestAggregateErrors = current.errors;
            deepestCode = undefined;
          } else if ('code' in current && typeof current.code === 'string' && current.code) {
            deepestCode = current.code;
            deepestAggregateErrors = undefined;
          }
          if ('name' in current && current.name === 'TimeoutError') {
            hasTimeoutErrorName = true;
          }
          if ('message' in current && typeof current.message === 'string') {
            if (current.message.includes(PRIVATE_URL_TEXT)) {
              hasPrivateUrlText = true;
            }
            if (
              /^Proxy response \(\d{3}\) !== 200 when HTTP Tunneling$/.test(current.message) ||
              /socket hang up/i.test(current.message)
            ) {
              hasExternalTransportMessage = true;
            }
          }
          current = 'cause' in current ? current.cause : undefined;
          depth++;
        }

        if (
          hasPrivateUrlText ||
          target instanceof OpenAI.APIConnectionTimeoutError ||
          hasTimeoutErrorName
        ) {
          return true;
        }
        if (deepestAggregateErrors !== undefined) {
          if (state.aggregateDepth >= 3) {
            return false;
          }
          return deepestAggregateErrors.every((item) =>
            isConfirmedExternalTransportFailure(item, {
              ancestors: chainVisited,
              aggregateDepth: state.aggregateDepth + 1
            })
          );
        }
        if (deepestCode !== undefined) {
          return isExternalTransportErrorCode(deepestCode);
        }
        return hasExternalTransportMessage;
      };

      if (isConfirmedExternalTransportFailure(error)) {
        const classification = classifyModelUpstreamError(error);
        return new UserConfigError(classification.errorCode ?? ModelErrEnum.networkError);
      }

      if (error instanceof SyntaxError) {
        const classification = classifyModelUpstreamError(error);
        if (classification.errorCode) {
          return new UserConfigError(classification.errorCode);
        }
      }

      return error;
    };

    const response = await (async () => {
      try {
        return await ai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'hi' }]
        });
      } catch (error) {
        throw normalizeOpenAIKeyCheckError(error);
      }
    })();

    if (response?.choices?.[0]?.message?.content === undefined) {
      throw new UserConfigError(ModelErrEnum.invalidResponse);
    }
  }

  return runInTransaction(
    async (tx) => {
      const updated = await injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById({
        id: teamId,
        data: {
          ...(name ? { name } : {}),
          ...(avatar ? { avatar } : {}),
          ...(openaiAccount !== undefined ? { openaiAccount } : {}),
          ...(pointReminder !== undefined ? { pointReminder } : {}),
          ...(externalWorkflowVariable ? { externalWorkflowVariable } : {})
        },
        tx
      });

      // Update member group avatar
      if (avatar) {
        await injectRepo(MemberGroupRepoToken).updateDefaultGroupAvatar({
          teamId: String(teamId),
          avatar,
          tx
        });

        await getS3AvatarSource().refreshAvatar(avatar, updated?.previousAvatar, tx);
      }
    },
    // Team、MemberGroup 与 S3Ttl 均已支持 OceanBase，移除 Phase 1A commit-only timeoutScope 防止 OB 事务报错。
    { repos: [TeamRepoToken, MemberGroupRepoToken, S3TtlRepoToken] }
  );
}

/**
 * 为系统 root 用户在目标团队中按需（JIT）确保存在有效活跃成员记录。
 *
 * 设计约束：
 * 1. 仅当目标团队本身归 root 所有时保留 `role: 'owner'`；跨团队代管时不写 `role` 字段，
 *    避免污染 `getTeamOwner` 查询及破坏成员角色迁移约束。
 * 2. 直接跳过团队最大成员数（`maxTeamMember`）配额校验，且记录持久保留以维持历史资源外键完整性。
 * 3. 通过唯一索引 `{ userId: 1, teamId: 1 }` 配合并发冲突重试保证幂等。
 */
export async function ensureRootTeamMember({
  targetTeamId,
  rootUserId,
  tx
}: {
  targetTeamId: string;
  rootUserId: string;
  tx?: DbSession;
}) {
  // 1. 校验目标团队存在且未被软删除。
  const targetTeam = await injectRepo(TeamRepoToken).findActiveBasicDisplayById({
    id: String(targetTeamId),
    tx
  });
  if (!targetTeam) {
    return Promise.reject(CommonErrEnum.invalidResource);
  }

  // 2. 原子 upsert root 在该团队的活跃成员锚点；并发首次插入命中唯一冲突时收敛为更新。
  const isOwnTeam = String(targetTeam.ownerId) === String(rootUserId);
  const tmb = await injectRepo(TeamMemberRepoToken).upsertRootMember({
    teamId: String(targetTeam._id),
    userId: String(rootUserId),
    isOwner: isOwnTeam,
    lastSwitchTime: new Date(),
    nameSortKey: buildTeamMemberNameSortKey('root'),
    avatar: LOGO_ICON,
    tx
  });

  return {
    team: targetTeam,
    tmb
  };
}

/**
 * 统计团队实际占用的有效成员席位数。
 * 当 root 用户并非该团队真实所有者时，排除其跨团队代管产生的 JIT 成员记录，避免占用租户席位。
 */
export async function countEffectiveTeamMembers(
  teamId: string,
  options?: { tx?: DbSession }
): Promise<number> {
  const tx = options?.tx;
  const [team, rootUserId] = await runTransactionalReadPair({
    tx,
    runFirst: () =>
      injectRepo(TeamRepoToken).findOwnerById({
        id: teamId,
        tx
      }),
    runSecond: () =>
      injectRepo(UserRepoToken).findIdByUsername({
        username: 'root',
        tx
      })
  });

  const shouldExcludeRoot = Boolean(rootUserId) && String(team?.ownerId) !== rootUserId;

  return injectRepo(TeamMemberRepoToken).countByTeam({
    teamId: String(teamId),
    statuses: [...effectiveTeamMemberStatuses],
    ...(shouldExcludeRoot && rootUserId ? { excludeUserId: rootUserId } : {}),
    tx
  });
}

/**
 * 查询非 root 所属租户团队中的 root 代管成员信息，用于对普通租户成员隐藏 root 记录。
 * 若当前团队本就归 root 所有，返回 `null`（不隐藏）；支持在已有事务会话内顺序读取。
 */
export async function getForeignRootMemberInfo(
  teamId: string,
  tx?: DbSession
): Promise<{
  rootUserId: string;
  rootTmbId?: string;
  rootStatus?: string;
} | null> {
  const [team, rootUserId] = await runTransactionalReadPair({
    tx,
    runFirst: () => injectRepo(TeamRepoToken).findOwnerById({ id: teamId, tx }),
    runSecond: () => injectRepo(UserRepoToken).findIdByUsername({ username: 'root', tx })
  });

  if (!rootUserId || String(team?.ownerId) === rootUserId) {
    return null;
  }

  const rootTmb = await injectRepo(TeamMemberRepoToken).findStatusByTeamAndUser({
    teamId: String(teamId),
    userId: rootUserId,
    tx
  });

  return {
    rootUserId,
    ...(rootTmb ? { rootTmbId: rootTmb._id, rootStatus: rootTmb.status } : {})
  };
}

/**
 * 校验待变更或删除的目标成员不包含系统 root 账号。
 * 租户任何成员（含租户原 Owner）均无权修改、降级、移除或将团队所有权强制变更给 root 成员。
 */
export async function assertTargetMemberNotRoot({
  tmbIds = [],
  userIds = []
}: {
  tmbIds?: string[];
  userIds?: string[];
}): Promise<void> {
  const validTmbIds = tmbIds.filter((id) => isValidEntityId(String(id))).map(normalizeEntityId);
  const validUserIds = userIds.filter((id) => isValidEntityId(String(id))).map(normalizeEntityId);
  if (validTmbIds.length === 0 && validUserIds.length === 0) return;

  const rootUserId = await injectRepo(UserRepoToken).findIdByUsername({ username: 'root' });
  if (!rootUserId) return;

  const rootUserIdStr = normalizeEntityId(rootUserId);
  if (validUserIds.some((uid) => uid === rootUserIdStr)) {
    return Promise.reject(TeamErrEnum.unPermission);
  }

  if (validTmbIds.length > 0) {
    const matchedRootMember = await injectRepo(TeamMemberRepoToken).existsByIdsAndUser({
      ids: validTmbIds,
      userId: rootUserIdStr
    });
    if (matchedRootMember) {
      return Promise.reject(TeamErrEnum.unPermission);
    }
  }
}
