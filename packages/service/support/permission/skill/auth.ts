import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { AgentSkillDTO } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  AuthUserTypeEnum,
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
  skill: AgentSkillDTO & { permission: SkillPermission };
};

/**
 * Verify skill access permission by tmbId (no request dependency, for internal use).
 *
 * Permission rules:
 * - System skills: read-only for all team members; write/manage are rejected
 * - Team owner or skill creator: owner-level access
 * - Other team members: permission from ResourcePermission table (supports inheritance)
 */
export const authSkillByTmbId = async ({
  tmbId,
  skillId,
  per,
  isRoot = false,
  tmbInfo,
  allowPendingLeave = true
}: {
  tmbId: string;
  skillId: string;
  per: PermissionValueType;
  isRoot?: boolean;
  tmbInfo?: Pick<TeamTmbItemType, 'teamId' | 'permission'>;
  allowPendingLeave?: boolean;
}): Promise<{
  skill: AgentSkillDTO & { permission: SkillPermission };
}> => {
  const skill = await (async () => {
    const [{ teamId, permission: tmbPer }, skill] = await Promise.all([
      tmbInfo ?? getTmbInfoByTmbId({ tmbId, allowPendingLeave }),
      injectRepo(AgentSkillRepoToken).findActiveById({ id: skillId })
    ]);

    if (!skill) {
      return Promise.reject(SkillErrEnum.unExist);
    }

    if (isRoot) {
      return {
        ...skill,
        permission: new SkillPermission({ isOwner: true })
      };
    }

    // System skills are global read-only resources and do not belong to a team.
    if (skill.source === AgentSkillSourceEnum.system) {
      const sysPer = new SkillPermission({ role: ReadRoleVal, isOwner: false });
      if (!sysPer.checkPer(per)) {
        return Promise.reject(SkillErrEnum.unAuthSkill);
      }
      return {
        ...skill,
        permission: sysPer
      };
    }

    if (String(skill.teamId) !== teamId) {
      return Promise.reject(SkillErrEnum.unAuthSkill);
    }

    // Check if should inherit permission from parent folder
    const isOwner = tmbPer.isOwner || String(skill.tmbId) === String(tmbId);
    const isGetParentClb =
      shouldInheritResourcePermission(skill.inheritPermission) &&
      skill.type !== AgentSkillTypeEnum.folder &&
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

    if (!Per.checkPer(per)) {
      return Promise.reject(SkillErrEnum.unAuthSkill);
    }

    return {
      ...skill,
      permission: Per
    };
  })();

  return { skill };
};

/**
 * Verify skill access permission from an HTTP request (for API route use).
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
