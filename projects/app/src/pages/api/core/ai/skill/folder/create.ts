import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import {
  createSkillFolder,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/ai/skill/manage';
import { authSkillNode } from '@fastgpt/service/support/permission/skill/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  CreateSkillFolderBodySchema,
  type CreateSkillFolderBody
} from '@fastgpt/global/core/ai/skill/api';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { TeamSkillCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps<CreateSkillFolderBody>) {
  const { name, description, parentId, inheritPermission } = parseApiInput({
    req,
    bodySchema: CreateSkillFolderBodySchema
  }).body;

  if (!name) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  // If parentId is provided, verify write permission on the parent; otherwise check team permission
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

  const memberWriteCheckMode = resolveMemberWriteCheckModeFromAuthType(authType);
  // Create the folder within a transaction and copy collaborators from parent
  const folderId = await withMemberResourceWriteBarrier({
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

          const folder = await createSkillFolder(
            {
              name,
              description,
              parentId,
              teamId,
              tmbId,
              inheritPermission
            },
            tx
          );

          // Create default collaborators (copy from parent if exists)
          await createResourceDefaultCollaborators({
            tmbId,
            tx,
            resource: folder,
            resourceType: PerResourceTypeEnum.agentSkill
          });
          await barrier.verifyValid();

          return folder._id.toString();
        },
        { repos: [TeamMemberRepoToken, AgentSkillRepoToken, ResourcePermissionRepoToken] }
      )
  });

  updateParentFoldersUpdateTime({ parentId });

  // Add audit log
  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_SKILL_FOLDER,
      resources: [
        buildSkillAuditResource({
          _id: folderId,
          name,
          type: AgentSkillTypeEnum.folder
        })
      ],
      params: {
        folderName: name
      }
    });
  })();

  return { folderId };
}

export default NextAPI(handler);
