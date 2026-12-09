import type { ApiRequestProps } from '@fastgpt/next/type';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import {
  ManagePermissionVal,
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamSkillCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { AgentSkillDTO } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { authSkill, authSkillNode } from '@fastgpt/service/support/permission/skill/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { updateParentFoldersUpdateTime } from '@fastgpt/service/core/ai/skill/manage';
import { agentSkillTreePermissionAdapter } from '@fastgpt/service/core/ai/skill/manage/permissionAdapter';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { checkMoveFolderDepth } from '@fastgpt/service/common/parentFolder/depth';
import {
  syncChildrenPermission,
  syncCollaborators
} from '@fastgpt/service/support/permission/inheritPermission';
import { getResourceOwnedClbs } from '@fastgpt/service/support/permission/controller';
import { shouldInheritResourcePermission } from '@fastgpt/service/support/permission/resourcePermissionPolicy';
import { addAuditLog, getI18nSkillType } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';

const logSkillMove = ({
  tmbId,
  teamId,
  skill,
  targetFolderName
}: {
  tmbId: string;
  teamId: string;
  skill: Pick<AgentSkillDTO, '_id' | 'name' | 'avatar' | 'type'>;
  targetFolderName: string;
}) => {
  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.MOVE_SKILL,
    resources: [buildSkillAuditResource(skill)],
    params: {
      skillName: skill.name,
      skillType: getI18nSkillType(skill.type),
      targetFolderName
    }
  });
};

/** 移动单个技能或文件夹，处理深度、权限继承与更新时间更新。 */
export const moveSkill = async ({
  req,
  skillId,
  parentId: rawParentId
}: {
  req: ApiRequestProps;
  skillId: string;
  parentId: ParentIdType;
}) => {
  const parentId = rawParentId || null;
  const { teamId, tmbId, skill } = await authSkill({
    req,
    skillId,
    per: ReadPermissionVal,
    authToken: true,
    authApiKey: true
  });

  if (skill.creationStatus && skill.creationStatus !== AgentSkillCreationStatusEnum.ready) {
    return Promise.reject(skill.creationError || 'Skill is not ready');
  }
  let targetFolderName = 'root';
  if (parentId) {
    const { skill: targetSkill } = await authSkillNode({
      req,
      skillId: parentId,
      per: ManagePermissionVal,
      authToken: true,
      authApiKey: true
    });
    targetFolderName = targetSkill.name;
  }
  if (skill.parentId) {
    await authSkillNode({
      req,
      skillId: String(skill.parentId),
      per: ManagePermissionVal,
      authToken: true,
      authApiKey: true
    });
  } else if (!skill.permission.hasManagePer) {
    return Promise.reject(SkillErrEnum.unAuthSkill);
  }
  if (parentId === null || !skill.parentId) {
    await authUserPer({
      req,
      authToken: true,
      authApiKey: true,
      per: TeamSkillCreatePermissionVal
    });
  }
  const agentSkillRepo = injectRepo(AgentSkillRepoToken);
  const targetTeamId = skill.teamId ?? teamId;
  await checkMoveFolderDepth({
    resourceId: skillId,
    targetParentId: parentId,
    findResource: (id) =>
      agentSkillRepo.findNodeById({ id, teamId: targetTeamId, includeDeleted: true }),
    findChildren: (currentParentId) =>
      agentSkillRepo.findChildrenNodesByParentIds({
        teamId: targetTeamId,
        parentIds: [currentParentId],
        includeDeleted: true
      }),
    isFolderType: (type) => type === AgentSkillTypeEnum.folder
  });

  await mongoSessionRun(async (session) => {
    const tx = bridgeClientSessionToDbSession(session, 'main');
    // 非继承态，仅改parentId 即可。
    if (!shouldInheritResourcePermission(skill.inheritPermission)) {
      await agentSkillRepo.moveById({
        id: skillId,
        teamId: targetTeamId,
        parentId,
        updateTime: new Date(),
        tx
      });
      return;
    }

    // 继承态，需要改内容，同时更新协作者（同一事务 session 内必须串行读取）
    const parentClbs = await getResourceOwnedClbs({
      teamId: targetTeamId,
      resourceId: parentId,
      resourceType: PerResourceTypeEnum.agentSkill,
      session
    });
    const oldParentClbs = skill.parentId
      ? await getResourceOwnedClbs({
          teamId: targetTeamId,
          resourceId: skill.parentId,
          resourceType: PerResourceTypeEnum.agentSkill,
          session
        })
      : [];
    const oldResourceClbs = await getResourceOwnedClbs({
      teamId: targetTeamId,
      resourceId: skillId,
      resourceType: PerResourceTypeEnum.agentSkill,
      session
    });
    const newResourceClbs = await syncCollaborators({
      resourceId: skillId,
      resourceType: PerResourceTypeEnum.agentSkill,
      collaborators: parentClbs,
      oldParentCollaborators: oldParentClbs,
      session,
      teamId: targetTeamId
    });
    await syncChildrenPermission({
      resource: { ...skill, teamId: targetTeamId },
      resourceType: PerResourceTypeEnum.agentSkill,
      resourceTreeAdapter: agentSkillTreePermissionAdapter,
      folderTypeList: [AgentSkillTypeEnum.folder],
      oldParentCollaborators: oldResourceClbs,
      newParentCollaborators: newResourceClbs,
      session
    });
    await agentSkillRepo.moveById({
      id: skillId,
      teamId: targetTeamId,
      parentId,
      inheritPermission: true,
      updateTime: new Date(),
      tx
    });
  });

  updateParentFoldersUpdateTime({ parentId: skill.parentId ?? null });
  updateParentFoldersUpdateTime({ parentId });

  logSkillMove({ tmbId, teamId, skill, targetFolderName });
};
