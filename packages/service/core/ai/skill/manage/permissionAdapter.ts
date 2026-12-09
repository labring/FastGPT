import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type { AgentSkillRepository } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import type { WritableResourceTreePermissionAdapter } from '../../../../support/permission/resourcePermissionService';

/**
 * 构造 AgentSkill 树的 DB 无关权限同步适配器（实现 `WritableResourceTreePermissionAdapter`）。
 * 延迟在方法调用时解析 `AgentSkillRepoToken`，保持模块导入期零副作用且兼容单测容器注入。
 */
export const createAgentSkillTreePermissionAdapter = (
  deps: {
    agentSkillRepo?: Pick<
      AgentSkillRepository,
      'findChildrenNodesByParentIds' | 'setInheritPermission'
    >;
  } = {}
): WritableResourceTreePermissionAdapter => ({
  findDirectChildren: async ({ teamId, parentIds, tx }) => {
    if (parentIds.length === 0) {
      return [];
    }
    const repo = deps.agentSkillRepo ?? injectRepo(AgentSkillRepoToken);
    const children = await repo.findChildrenNodesByParentIds({
      teamId,
      parentIds,
      includeDeleted: true,
      tx
    });
    return children.map((child) => ({
      _id: child._id,
      parentId: child.parentId,
      inheritPermission: child.inheritPermission
    }));
  },
  setInheritPermission: async ({ teamId, resourceId, inheritPermission, tx }) => {
    const repo = deps.agentSkillRepo ?? injectRepo(AgentSkillRepoToken);
    const updated = await repo.setInheritPermission({
      id: resourceId,
      teamId,
      inheritPermission,
      tx
    });
    if (!updated) {
      // 目标技能在鉴权后被并发软删或归属已变更时中止事务，防止 ACL 变更脱离继承标记单独提交
      return Promise.reject(SkillErrEnum.unExist);
    }
  }
});

/** AgentSkill 树权限同步适配器默认单例。 */
export const agentSkillTreePermissionAdapter = createAgentSkillTreePermissionAdapter();
