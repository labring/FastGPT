import { injectRepo } from '@fastgpt/dal/db/container';
import { PluginToolSecretRepoToken } from '@fastgpt/dal/db/repos/pluginToolSecret/repo';
import type {
  PluginToolSecretDomainDTO,
  PluginToolSecretRepository
} from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { ToolSecretRolePerMap } from '@fastgpt/global/support/permission/toolSecret/constant';
import { ToolSecretPermission } from '@fastgpt/global/support/permission/toolSecret/permission';
import { isProVersion } from '../../../common/system/constants';
import { getTmbPermissionMap } from '../controller';
import { getGroupsByTmbId } from '../memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '../org/controllers';
import { resourcePermissionService } from '../resourcePermissionService';

/**
 * 严格判定当前成员是否为密钥创建者本人。
 * 密钥归属个人付费凭证，团队所有者/管理员不可隐式获得编辑、删除或修改分享范围的权限。
 */
export const isToolSecretOwner = ({
  secret,
  teamId,
  tmbId
}: {
  secret: Pick<PluginToolSecretDomainDTO, 'teamId' | 'tmbId'>;
  teamId: string;
  tmbId: string;
}): boolean => String(secret.teamId) === String(teamId) && String(secret.tmbId) === String(tmbId);

/**
 * 查询当前成员通过细粒度协作者表（成员/群组/组织部门）获得「使用权（read）」的全部密钥 ID。
 */
export const getSharedToolSecretIds = async ({
  teamId,
  tmbId
}: {
  teamId: string;
  tmbId: string;
}): Promise<string[]> => {
  // 开源版不启用团队协作者共享查询，所有非本人密钥均不可被他人列表发现。
  if (!isProVersion()) {
    return [];
  }

  const [groups, orgIdSet] = await Promise.all([
    getGroupsByTmbId({ tmbId, teamId }),
    getOrgIdSetWithParentByTmbId({ tmbId, teamId })
  ]);

  return resourcePermissionService.findResourceKeysByCollaboratorsPermission({
    teamId,
    resourceType: PerResourceTypeEnum.toolSecret,
    tmbId,
    groupIds: groups.map((group) => String(group._id)),
    orgIds: Array.from(orgIdSet).map(String),
    permission: ReadPermissionVal,
    matchLogic: 'or',
    personalPermissionPriority: true,
    rolePerMap: ToolSecretRolePerMap
  });
};

/**
 * 批量校验当前成员对候选密钥列表的使用权（本人创建或协作者表授予 read）。
 * 返回有权使用的 `secretId -> PluginToolSecretDomainDTO` 映射，供保存防越权校验与复制应用过滤复用。
 */
export const getAuthorizedToolSecretMap = async ({
  teamId,
  tmbId,
  secretIds,
  secretRepo = injectRepo(PluginToolSecretRepoToken)
}: {
  teamId: string;
  tmbId: string;
  secretIds: readonly string[];
  secretRepo?: PluginToolSecretRepository;
}): Promise<Map<string, PluginToolSecretDomainDTO>> => {
  const uniqueIds = Array.from(
    new Set(secretIds.map((id) => normalizeEntityId(id.trim())).filter((id) => isValidEntityId(id)))
  );
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const secrets = await secretRepo.findByIds({ ids: uniqueIds, teamId });
  if (secrets.length === 0) {
    return new Map();
  }

  const authorized = new Map<string, PluginToolSecretDomainDTO>();
  const nonOwned: PluginToolSecretDomainDTO[] = [];

  for (const secret of secrets) {
    if (isToolSecretOwner({ secret, teamId, tmbId })) {
      authorized.set(secret._id, secret);
    } else {
      nonOwned.push(secret);
    }
  }

  if (nonOwned.length === 0 || !isProVersion()) {
    return authorized;
  }

  const [groups, orgIdSet] = await Promise.all([
    getGroupsByTmbId({ tmbId, teamId }),
    getOrgIdSetWithParentByTmbId({ tmbId, teamId })
  ]);
  const perMap = await getTmbPermissionMap({
    resourceType: PerResourceTypeEnum.toolSecret,
    resourceIds: nonOwned.map((secret) => secret._id),
    teamId,
    tmbId,
    groupIds: groups.map((group) => String(group._id)),
    orgIds: Array.from(orgIdSet).map(String)
  });

  for (const secret of nonOwned) {
    const role = perMap.get(secret._id) ?? 0;
    const per = new ToolSecretPermission({ role, isOwner: false });
    if (per.checkPer(ReadPermissionVal)) {
      authorized.set(secret._id, secret);
    }
  }

  return authorized;
};
