import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  ManagePermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import type { AuthModeType } from '@fastgpt/service/support/permission/type';

/** 连接测试、远端选库和创建知识库使用同一创建权限。 */
export const authDatasetCreate = async ({
  parentId,
  ...auth
}: AuthModeType & { parentId?: ParentIdType }) => {
  if (!parentId) {
    return authUserPer({ ...auth, per: TeamDatasetCreatePermissionVal });
  }

  const result = await authDataset({ ...auth, datasetId: parentId, per: WritePermissionVal });
  if (result.dataset.type !== DatasetTypeEnum.folder || result.dataset.teamId !== result.teamId) {
    throw CommonErrEnum.invalidParams;
  }
  return result;
};

export const authExternalDatasetConnection = async ({
  datasetId,
  parentId,
  ...auth
}: AuthModeType & { datasetId?: string; parentId?: string }) => {
  if (!datasetId) {
    const { teamId, tmbId } = await authDatasetCreate({ ...auth, parentId });
    return { teamId, tmbId };
  }

  // 仅编辑当前外部知识库时，允许合并该库已保存的连接配置。
  const { teamId, tmbId, dataset } = await authDataset({
    ...auth,
    datasetId,
    per: ManagePermissionVal
  });
  if (dataset.type !== DatasetTypeEnum.externalDataset) throw CommonErrEnum.invalidParams;
  return { teamId, tmbId, existingConfig: dataset.externalDatasetConfig };
};
