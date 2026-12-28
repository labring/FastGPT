import { NextAPI } from '@/service/middleware/entry';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import {
  createSkill,
  updateParentFoldersUpdateTime,
  updateSkillCreationFailed
} from '@fastgpt/service/core/ai/skill/manage';
import { addAgentSkillCreateJob } from '@fastgpt/service/core/ai/skill/manage/creation';
import {
  CreateSkillBodySchema,
  CreateSkillResponseSchema,
  type CreateSkillBody,
  type CreateSkillResponse
} from '@fastgpt/global/core/ai/skill/api';
import {
  AgentSkillCategoryEnum,
  AgentSkillCreationStatusEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { authSkillNode } from '@fastgpt/service/support/permission/skill/auth';
import {
  WritePermissionVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { TeamSkillCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { addAuditLog, getI18nSkillType } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

const logger = getLogger(LogCategories.MODULE.AGENT_SKILLS.CREATION);

async function handler(req: ApiRequestProps<CreateSkillBody>): Promise<CreateSkillResponse> {
  const {
    parentId,
    name,
    description,
    category = [],
    avatar,
    inheritPermission
  } = parseApiInput({ req, bodySchema: CreateSkillBodySchema }).body;

  const inheritPermissionValue = inheritPermission ?? true;

  const requestedName = name.trim();
  const requestedDescription = description?.trim() || '';

  // Authenticate user: if parentId exists, verify parent folder permission
  const { teamId, tmbId, authType } = parentId
    ? await authSkillNode({
        req,
        skillId: parentId,
        per: WritePermissionVal,
        authToken: true,
        authApiKey: true
      })
    : await authUserPer({
        req,
        authToken: true,
        authApiKey: true,
        per: TeamSkillCreatePermissionVal
      });

  // Validate required fields
  if (requestedName.length === 0) {
    return Promise.reject(SkillErrEnum.invalidSkillName);
  }
  if (requestedName.length > 50) {
    return Promise.reject(SkillErrEnum.skillNameTooLong);
  }
  if (requestedDescription.length > 500) {
    return Promise.reject(SkillErrEnum.invalidDescription);
  }
  const validCategories = Object.values(AgentSkillCategoryEnum) as string[];
  if (category.length > 0 && category.some((c) => !validCategories.includes(c))) {
    return Promise.reject(SkillErrEnum.invalidCategory);
  }

  // Create a visible pending skill first. The slow package generation is handled by BullMQ.
  // E11000 from concurrent duplicate creation propagates as-is (409-like conflict)
  const memberWriteCheckMode = resolveMemberWriteCheckModeFromAuthType(authType);
  const skillId = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      runInTransaction(
        async (tx) => {
          await assertActiveMemberInTx({
            teamId,
            tmbId,
            tx,
            mode: memberWriteCheckMode
          });

          const newSkillId = await createSkill(
            {
              parentId: parentId || null,
              name: requestedName,
              description: requestedDescription,
              category: category.length > 0 ? category : [AgentSkillCategoryEnum.other],
              avatar,
              teamId,
              tmbId,
              inheritPermission: inheritPermissionValue,
              creationStatus: AgentSkillCreationStatusEnum.creating
            },
            tx
          );

          await resourcePermissionService.createResourcePermissions({
            resource: {
              _id: newSkillId,
              type: AgentSkillTypeEnum.skill,
              teamId,
              inheritPermission: inheritPermissionValue,
              ...(parentId ? { parentId } : {})
            },
            tmbId,
            resourceType: PerResourceTypeEnum.agentSkill,
            tx
          });

          await getS3AvatarSource().refreshAvatar(avatar, undefined, tx);
          await barrier.verifyValid();

          return newSkillId;
        },
        {
          repos: [
            TeamMemberRepoToken,
            AgentSkillRepoToken,
            ResourcePermissionRepoToken,
            S3TtlRepoToken
          ]
        }
      )
  });

  updateParentFoldersUpdateTime({ parentId });

  const createJobData = {
    skillId,
    teamId,
    tmbId
  };

  try {
    await addAgentSkillCreateJob(createJobData);
  } catch (error) {
    const errorText = getErrText(error, 'Skill creation failed');
    await updateSkillCreationFailed({
      skillId,
      error: errorText
    });
    logger.error('Failed to enqueue skill creation job, marked skill creation failed', {
      skillId,
      teamId,
      error
    });
  }

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_SKILL,
      resources: [
        buildSkillAuditResource({
          _id: skillId,
          name: requestedName,
          avatar,
          type: AgentSkillTypeEnum.skill
        })
      ],
      params: { skillName: requestedName, skillType: getI18nSkillType(AgentSkillTypeEnum.skill) }
    });
  })();

  return CreateSkillResponseSchema.parse(skillId);
}

export default NextAPI(handler);
