import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authSkillNode } from '@fastgpt/service/support/permission/skill/auth';
import {
  ManagePermissionVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { resumeInheritPermission } from '@fastgpt/service/support/permission/inheritPermission';
import { agentSkillTreePermissionAdapter } from '@fastgpt/service/core/ai/skill/manage/permissionAdapter';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  ResumeSkillInheritPermissionQuerySchema,
  ResumeSkillInheritPermissionResponseSchema,
  type ResumeSkillInheritPermissionQuery,
  type ResumeSkillInheritPermissionResponse
} from '@fastgpt/global/openapi/core/ai/skill/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';

export type ResumeInheritPermissionQuery = ResumeSkillInheritPermissionQuery;
export type ResumeInheritPermissionBody = Record<string, never>;

// Resume the skill's inherit permission.
async function handler(
  req: ApiRequestProps<ResumeInheritPermissionBody, ResumeInheritPermissionQuery>
): Promise<ResumeSkillInheritPermissionResponse> {
  const { skillId } = parseApiInput({
    req,
    querySchema: ResumeSkillInheritPermissionQuerySchema
  }).query;
  const { teamId, tmbId, skill } = await authSkillNode({
    skillId,
    req,
    authToken: true,
    per: ManagePermissionVal
  });

  const agentSkillRepo = injectRepo(AgentSkillRepoToken);
  const parentSkill = skill.parentId
    ? (
        await agentSkillRepo.findNameStatusesByIds({
          ids: [skill.parentId],
          includeDeleted: true
        })
      )[0]
    : undefined;
  const parentResourceName = parentSkill?.name;

  if (skill.parentId) {
    await resumeInheritPermission({
      resource: { ...skill, teamId: skill.teamId! },
      folderTypeList: [AgentSkillTypeEnum.folder],
      resourceType: PerResourceTypeEnum.agentSkill,
      resourceTreeAdapter: agentSkillTreePermissionAdapter
    });
  } else {
    await agentSkillRepo.setInheritPermission({
      id: skillId,
      inheritPermission: true
    });
  }

  addAuditLog({
    teamId,
    tmbId,
    event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
    resources: [buildSkillAuditResource(skill)],
    params: {
      targetResource: skill.name,
      ...(parentResourceName !== undefined ? { parentResource: parentResourceName } : {})
    }
  });

  return ResumeSkillInheritPermissionResponseSchema.parse(undefined);
}

export default NextAPI(handler);
