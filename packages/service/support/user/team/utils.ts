import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  LEGACY_TEAM_MEMBER_WAITING_STATUS,
  type TeamMemberAuditDisplayDTO,
  type TeamMemberDisplayDTO,
  type TeamMemberDTO,
  type TeamMemberNameDTO,
  type TeamMemberStoredStatus
} from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import type {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { Types, ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';
import { MongoTeam } from './teamSchema';

export type TeamMemberMapEntry = {
  _id: string;
  teamId?: string;
  userId?: string;
  name?: string;
  isSetMemberName?: boolean;
  role?: TeamMemberRoleEnum;
  status?: TeamMemberStatusEnum;
  avatar?: string;
  createTime?: Date;
  updateTime?: Date;
};

const toBusinessMemberStatus = (
  status?: TeamMemberStoredStatus
): TeamMemberStatusEnum | undefined =>
  status === LEGACY_TEAM_MEMBER_WAITING_STATUS ? undefined : status;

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
    entry.status = toBusinessMemberStatus(item.status);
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

  const teams = await MongoTeam.find({ _id: { $in: uniqueIds } }, { _id: 1, name: 1 }).lean<
    Array<{ _id: unknown; name?: string }>
  >();

  return new Map(teams.map((team) => [String(team._id), team.name ?? '']));
}

/**
 * 批量查询团队成员并按成员 ID 建索引。
 * 统一过滤非法 ID 和空查询，避免调用方在循环中反复 find。
 */
export async function getTeamMemberMap({
  teamId,
  memberIds,
  fields,
  session
}: {
  teamId?: string | Types.ObjectId;
  memberIds?: Array<string | Types.ObjectId>;
  fields?: string;
  session?: ClientSession;
}): Promise<Map<string, TeamMemberMapEntry>> {
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const tx = bridgeClientSessionToDbSession(session, 'main');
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
 * 根据成员 ID 查询工作流运行人信息及团队外部账号/全局变量配置。
 * 并行回表 user（username/contact/timezone）与 team（name/openaiAccount/externalWorkflowVariables），
 * 避免工作流启动阶段重复查询同一成员的团队与用户信息。
 */
export async function getRunningUserInfoByTmbId(tmbId: string) {
  if (!tmbId) {
    return Promise.reject(TeamErrEnum.notUser);
  }

  const tmb = await injectRepo(TeamMemberRepoToken).findIdentityAndNameById({ id: String(tmbId) });
  if (!tmb) return Promise.reject(TeamErrEnum.notUser);

  const [team, user] = await Promise.all([
    MongoTeam.findById(tmb.teamId, 'name openaiAccount externalWorkflowVariables').lean(),
    injectRepo(UserRepoToken).findRunningInfoById({ id: tmb.userId })
  ]);
  if (!team || !user) return Promise.reject(TeamErrEnum.notUser);

  return {
    username: user.username,
    teamName: team.name,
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
    MongoTeam.findById(tmb.teamId, 'openaiAccount externalWorkflowVariables').lean(),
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
