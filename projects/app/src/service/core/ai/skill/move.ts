import type { ApiRequestProps } from '@fastgpt/next/type';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { isOperablePersonalSkillNode } from '@fastgpt/global/core/ai/skill/utils';
import {
  ManagePermissionVal,
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamSkillCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { AgentSkillDTO } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { authSkill, authSkillNode } from '@fastgpt/service/support/permission/skill/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { updateParentFoldersUpdateTime } from '@fastgpt/service/core/ai/skill/manage';
import { agentSkillTreePermissionAdapter } from '@fastgpt/service/core/ai/skill/manage/permissionAdapter';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { checkMoveFolderDepth } from '@fastgpt/service/common/parentFolder/depth';
import { syncCollaborators } from '@fastgpt/service/support/permission/inheritPermission';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { getResourceOwnedClbs } from '@fastgpt/service/support/permission/controller';
import { shouldInheritResourcePermission } from '@fastgpt/service/support/permission/resourcePermissionPolicy';
import { addAuditLog, getI18nSkillType } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';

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
  parentId: rawParentId,
  extraTxRepos
}: {
  req: ApiRequestProps;
  skillId: string;
  parentId: ParentIdType;
  /** 组合请求（如同时移动与改头像）后续事务依赖的额外仓储 Token，用于在首次写入前统一拦截混合方言冲突。 */
  extraTxRepos?: readonly DialectAwareRepoToken[];
}) => {
  const parentId = rawParentId || null;
  const { teamId, tmbId, skill } = await authSkill({
    req,
    skillId,
    per: ReadPermissionVal,
    authToken: true,
    authApiKey: true
  });

  if (!isOperablePersonalSkillNode(skill)) {
    return Promise.reject(SkillErrEnum.unAuthSkill);
  }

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
  await checkMoveFolderDepth({
    resourceId: skillId,
    targetParentId: parentId,
    findResource: (id) => agentSkillRepo.findTreeLinkById({ id, teamId, includeDeleted: true }),
    findChildren: (currentParentId) =>
      agentSkillRepo.findChildrenLinksByParentIds({
        teamId,
        parentIds: [currentParentId],
        includeDeleted: true
      }),
    isFolderType: (type) => type === AgentSkillTypeEnum.folder
  });

  const inheritsPermission = shouldInheritResourcePermission(skill.inheritPermission);
  const expectedParentId = skill.parentId ?? null;
  const moveRepos: readonly DialectAwareRepoToken[] = inheritsPermission
    ? [AgentSkillRepoToken, ResourcePermissionRepoToken]
    : [AgentSkillRepoToken];
  const moveDialect = resolveTransactionDialect(moveRepos);

  if (extraTxRepos !== undefined && extraTxRepos.length > 0) {
    // 组合请求在首次写入前统一核验全部参与仓储方言，避免移动先提交后再于后续更新阶段失败。
    resolveTransactionDialect([...moveRepos, ...extraTxRepos]);
  }

  await runInTransaction(
    async (tx) => {
      // 事务内复核继承态与原父目录，并在 moveById 中带 CAS 条件防并发窗口（TOCTOU）。
      const latestSkill = await agentSkillRepo.findTreeLinkById({
        id: skillId,
        teamId,
        tx
      });
      if (!latestSkill) {
        throw SkillErrEnum.unExist;
      }
      if (
        shouldInheritResourcePermission(latestSkill.inheritPermission) !== inheritsPermission ||
        (latestSkill.parentId ?? null) !== expectedParentId
      ) {
        throw new UserError(i18nT('common:error.inheritPermissionError'));
      }

      // 非继承态，仅改parentId 即可。
      if (!inheritsPermission) {
        const moved = await agentSkillRepo.moveById({
          id: skillId,
          teamId,
          parentId,
          expectedParentId,
          expectedInheritPermission: false,
          updateTime: new Date(),
          tx
        });
        if (!moved) {
          throw new UserError(i18nT('common:error.inheritPermissionError'));
        }
        return;
      }

      // 继承态，需要改内容，同时更新协作者（同一事务内必须串行读取）
      const parentClbs = await getResourceOwnedClbs({
        teamId,
        resourceId: parentId,
        resourceType: PerResourceTypeEnum.agentSkill,
        tx
      });
      const oldParentClbs = skill.parentId
        ? await getResourceOwnedClbs({
            teamId,
            resourceId: skill.parentId,
            resourceType: PerResourceTypeEnum.agentSkill,
            tx
          })
        : [];
      const oldResourceClbs = await getResourceOwnedClbs({
        teamId,
        resourceId: skillId,
        resourceType: PerResourceTypeEnum.agentSkill,
        tx
      });
      const newResourceClbs = await syncCollaborators({
        resourceId: skillId,
        resourceType: PerResourceTypeEnum.agentSkill,
        collaborators: parentClbs,
        oldParentCollaborators: oldParentClbs,
        tx,
        teamId
      });
      await resourcePermissionService.syncResourceTreePermissions({
        resource: { ...skill, teamId: skill.teamId! },
        resourceType: PerResourceTypeEnum.agentSkill,
        resourceTreeAdapter: agentSkillTreePermissionAdapter,
        oldParentCollaborators: oldResourceClbs,
        newParentCollaborators: newResourceClbs,
        tx
      });
      const moved = await agentSkillRepo.moveById({
        id: skillId,
        teamId,
        parentId,
        inheritPermission: true,
        expectedParentId,
        expectedInheritPermission: true,
        updateTime: new Date(),
        tx
      });
      if (!moved) {
        throw new UserError(i18nT('common:error.inheritPermissionError'));
      }
    },
    {
      repos: moveRepos,
      // OceanBase 事务暂不支持 commit-only timeoutScope，仅在 Mongo 方言下保留。
      ...(moveDialect === 'mongo' ? { timeoutScope: 'commit' as const } : {})
    }
  );

  updateParentFoldersUpdateTime({ parentId: skill.parentId ?? null });
  updateParentFoldersUpdateTime({ parentId });

  logSkillMove({ tmbId, teamId, skill, targetFolderName });
};
