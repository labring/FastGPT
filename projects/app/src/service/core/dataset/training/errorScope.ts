import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { Permission } from '@fastgpt/global/support/permission/controller';
import {
  canShortCircuitCollectionPermission,
  getCollectionPermissionMap,
  getReadableCollectionIds
} from '@fastgpt/service/support/permission/collection/auth';
import type { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { getGroupsByTmbId } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '@fastgpt/service/support/permission/org/controllers';
import { findDatasetCollectionsForVisibility } from '../collectionVisibleList';

/** 异常查询和批量重试共享目标库与候选文档，读、写分别按各自权限过滤。 */
export const getDatasetTrainingErrorScope = async (
  { tmbId, isRoot, dataset }: Awaited<ReturnType<typeof authDataset>>,
  access: 'read' | 'write'
): Promise<{
  teamId: string;
  datasetId: string;
  collectionIds?: string[];
}> => {
  // 跨团队管理时按已鉴权的知识库确定归属，操作人仍是登录成员。
  const teamId = String(dataset.teamId);
  const datasetId = String(dataset._id);
  const scope = { teamId, datasetId };
  if (
    isRoot ||
    dataset.collectionPermissionEnabled !== true ||
    (await canShortCircuitCollectionPermission({ teamId, tmbId, datasetIds: [datasetId] }))
  ) {
    return scope;
  }

  const [collections, groups, orgIds] = await Promise.all([
    findDatasetCollectionsForVisibility({ teamId, datasetId }),
    getGroupsByTmbId({ tmbId, teamId }),
    getOrgIdSetWithParentByTmbId({ tmbId, teamId })
  ]);
  const documents = collections.filter(({ type }) => type !== DatasetCollectionTypeEnum.folder);
  const context = {
    collections: documents,
    teamId,
    tmbId,
    groupIds: groups.map(({ _id }) => String(_id)),
    orgIds: Array.from(orgIds)
  };
  if (access === 'read') {
    const collectionIds = await getReadableCollectionIds({
      ...context,
      datasetPermission: dataset.permission.role,
      collectionPermissionEnabled: true
    });
    return { ...scope, collectionIds };
  }

  const permissionMap = await getCollectionPermissionMap(context);
  const writableIds = documents
    .filter(({ _id }) => {
      const role = permissionMap.get(String(_id));
      return (
        role !== undefined && new Permission({ role, isOwner: false }).checkPer(WritePermissionVal)
      );
    })
    .map(({ _id }) => String(_id));
  return { ...scope, collectionIds: writableIds };
};
