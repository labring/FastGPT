import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type {
  AgentSkillListItemDTO,
  AgentSkillNodeDTO
} from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  isKnownAgentSkillSource,
  isKnownAgentSkillType
} from '@fastgpt/global/core/ai/skill/utils';
import {
  AuthUserTypeEnum,
  NullRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { SkillPermission } from '@fastgpt/global/support/permission/skill/controller';
import type { PermissionValueType } from '@fastgpt/global/support/permission/type';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import type { TeamTmbItemType } from '@fastgpt/global/support/user/team/type';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { parseHeaderCert } from '../auth/common';
import { getTmbPermission } from '../controller';
import {
  shouldInheritResourcePermission,
  toInheritedPermissionValue
} from '../resourcePermissionPolicy';
import type { AuthModeType, AuthResponseType } from '../type';

export type AuthSkillResponse = AuthResponseType<SkillPermission> & {
  skill: AgentSkillListItemDTO & { permission: SkillPermission };
};

export type AuthSkillNodeResponse = AuthResponseType<SkillPermission> & {
  skill: AgentSkillNodeDTO & { permission: SkillPermission };
};

type AuthSkillByTmbIdParams = {
  tmbId: string;
  skillId: string;
  per: PermissionValueType;
  isRoot?: boolean;
  tmbInfo?: Pick<TeamTmbItemType, 'teamId' | 'permission'>;
  allowPendingLeave?: boolean;
};

const authorizeSkillByTmbId = async <TSkill extends AgentSkillNodeDTO>({
  tmbId,
  skillId,
  per,
  isRoot = false,
  tmbInfo,
  allowPendingLeave = true,
  loadSkill
}: AuthSkillByTmbIdParams & {
  loadSkill: (id: string) => Promise<TSkill | null>;
}): Promise<{
  skill: TSkill & { permission: SkillPermission };
}> => {
  const [{ teamId, permission: tmbPer }, skill] = await Promise.all([
    tmbInfo ?? getTmbInfoByTmbId({ tmbId, allowPendingLeave }),
    loadSkill(skillId)
  ]);

  if (!skill) {
    return Promise.reject(SkillErrEnum.unExist);
  }

  // Fail-closed: 未知跨版本来源无法确认所属隔离域，所有角色（含 root）一律拒绝授权。
  if (!isKnownAgentSkillSource(skill.source)) {
    return Promise.reject(SkillErrEnum.unAuthSkill);
  }

  const isKnownType = isKnownAgentSkillType(skill.type);
  const readOnlyPer = new SkillPermission({ role: ReadRoleVal, isOwner: false });
  const finalizePermission = (rawPer: SkillPermission) => {
    // 未知节点类型仅保留展示所需的只读权限，禁止对 owner / 已有 ACL / root 授予写、管理或所有者权限。
    const effectivePer = isKnownType
      ? rawPer
      : rawPer.hasReadPer
        ? readOnlyPer
        : new SkillPermission({ role: NullRoleVal, isOwner: false });

    if (!effectivePer.checkPer(per)) {
      return Promise.reject(SkillErrEnum.unAuthSkill);
    }

    return {
      skill: {
        ...skill,
        permission: effectivePer
      }
    };
  };

  if (isRoot) {
    return finalizePermission(new SkillPermission({ isOwner: true }));
  }

  // System skills are global read-only resources and do not belong to a team.
  if (skill.source === AgentSkillSourceEnum.system) {
    return finalizePermission(readOnlyPer);
  }

  if (String(skill.teamId) !== teamId) {
    return Promise.reject(SkillErrEnum.unAuthSkill);
  }

  // Check if should inherit permission from parent folder (仅明确为 skill 节点才继承父目录权限，未知类型 fail-closed)
  const isOwner = tmbPer.isOwner || String(skill.tmbId) === String(tmbId);
  const isGetParentClb =
    shouldInheritResourcePermission(skill.inheritPermission) &&
    skill.type === AgentSkillTypeEnum.skill &&
    !!skill.parentId;
  const [folderPer = 0, myPer = 0] = await Promise.all([
    isGetParentClb
      ? getTmbPermission({
          teamId,
          tmbId,
          resourceId: skill.parentId!,
          resourceType: PerResourceTypeEnum.agentSkill
        })
      : 0,
    getTmbPermission({
      teamId,
      tmbId,
      resourceId: skillId,
      resourceType: PerResourceTypeEnum.agentSkill
    })
  ]);

  // 父级 owner 在子级只能是 manage；物化快照已含父级贡献，这里只兜底历史缺失快照。
  const Per = new SkillPermission({
    role: sumPer(toInheritedPermissionValue(folderPer), myPer),
    isOwner
  });

  return finalizePermission(Per);
};

/**
 * Verify skill access permission by tmbId (no request dependency, for internal use).
 *
 * 读取不含 `currentRuntimeSkills` 的基础元数据视图，避免损坏的运行时子技能缓存阻断元数据维护与鉴权。
 *
 * Permission rules:
 * - System skills: read-only for all team members; write/manage are rejected
 * - Team owner or skill creator: owner-level access
 * - Other team members: permission from ResourcePermission table (supports inheritance)
 */
export const authSkillByTmbId = async (
  params: AuthSkillByTmbIdParams
): Promise<{
  skill: AgentSkillListItemDTO & { permission: SkillPermission };
}> =>
  authorizeSkillByTmbId({
    ...params,
    loadSkill: (id) => injectRepo(AgentSkillRepoToken).findActiveById({ id })
  });

/**
 * Verify skill access permission from an HTTP request (for API routes needing skill metadata).
 */
export const authSkill = async ({
  skillId,
  per,
  ...props
}: AuthModeType & {
  skillId: string;
  per: PermissionValueType;
}): Promise<AuthSkillResponse> => {
  const result = await parseHeaderCert(props);
  const { tmbId } = result;

  if (!skillId) {
    return Promise.reject(SkillErrEnum.unExist);
  }

  const { skill } = await authSkillByTmbId({
    tmbId,
    skillId,
    per,
    isRoot: result.isRoot,
    allowPendingLeave: result.authType === AuthUserTypeEnum.apikey
  });

  return {
    ...result,
    permission: skill.permission,
    skill
  };
};

/**
 * 窄节点视图鉴权入口：仅读取权限、目录树与审计所需的核心节点字段（`AgentSkillNodeDTO`），
 * 供删除、恢复继承、协作者、交接与父目录校验等入口使用，隔离无关历史扩展字段。
 */
export const authSkillNode = async ({
  skillId,
  per,
  ...props
}: AuthModeType & {
  skillId: string;
  per: PermissionValueType;
}): Promise<AuthSkillNodeResponse> => {
  const result = await parseHeaderCert(props);
  const { tmbId } = result;

  if (!skillId) {
    return Promise.reject(SkillErrEnum.unExist);
  }

  const { skill } = await authorizeSkillByTmbId({
    tmbId,
    skillId,
    per,
    isRoot: result.isRoot,
    allowPendingLeave: result.authType === AuthUserTypeEnum.apikey,
    loadSkill: (id) => injectRepo(AgentSkillRepoToken).findNodeById({ id })
  });

  return {
    ...result,
    permission: skill.permission,
    skill
  };
};
