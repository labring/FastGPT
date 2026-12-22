import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import {
  ManagePermissionVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { resumeInheritPermission } from '@fastgpt/service/support/permission/inheritPermission';
import { datasetResourceTreePermissionAdapter } from '@fastgpt/service/core/dataset/service';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  ResumeDatasetInheritPermissionBodySchema,
  type ResumeDatasetInheritPermissionBody
} from '@fastgpt/global/openapi/core/dataset/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { getResourceOwnedClbs } from '@fastgpt/service/support/permission/controller';
import { syncDatasetToCollections } from '@fastgpt/service/support/permission/collection/controller';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { calculateInheritedResourceCollaborators } from '@fastgpt/service/support/permission/resourcePermissionPolicy';

async function handler(req: ApiRequestProps<ResumeDatasetInheritPermissionBody>) {
  const { datasetId } = parseApiInput({
    req,
    bodySchema: ResumeDatasetInheritPermissionBodySchema
  }).body;
  const { dataset, teamId, tmbId } = await authDataset({
    datasetId,
    req,
    authToken: true,
    per: ManagePermissionVal
  });

  const datasetRepo = injectRepo(DatasetRepoToken);
  const parentDataset = dataset.parentId
    ? await datasetRepo.findNameById({ id: String(dataset.parentId) })
    : undefined;
  const parentResourceName = parentDataset?.name;
  if (dataset.parentId) {
    await runInTransaction(
      async (tx) => {
        // 同一事务内必须串行读取
        const parentClbs = await getResourceOwnedClbs({
          teamId,
          resourceId: String(dataset.parentId),
          resourceType: PerResourceTypeEnum.dataset,
          tx
        });
        const oldEffectiveClbs = await getResourceOwnedClbs({
          teamId,
          resourceId: datasetId,
          resourceType: PerResourceTypeEnum.dataset,
          tx
        });
        // 与 resumeResourcePermissionInheritance 内部重算公式一致：merge(父级, 自身独有位)
        const newEffectiveClbs = calculateInheritedResourceCollaborators({
          oldParentCollaborators: parentClbs,
          newParentCollaborators: parentClbs,
          childCollaborators: oldEffectiveClbs
        });

        // 先同步 collection 再写 dataset 树：syncDatasetToCollections 依赖后代 dataset 的变更前快照。
        await syncDatasetToCollections({
          teamId,
          datasetId: String(dataset._id),
          oldEffectiveClbs,
          newEffectiveClbs,
          tx
        });
        await resumeInheritPermission({
          resource: dataset,
          folderTypeList: [DatasetTypeEnum.folder],
          resourceType: PerResourceTypeEnum.dataset,
          resourceTreeAdapter: datasetResourceTreePermissionAdapter,
          tx
        });
      },
      withMongoCommitTimeout([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        ResourcePermissionRepoToken
      ])
    );
  } else {
    await datasetRepo.setInheritPermission({
      id: String(datasetId),
      inheritPermission: true
    });
  }

  // 权限恢复成功后才写入事件
  addAuditLog({
    teamId,
    tmbId,
    event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
    resources: [buildDatasetAuditResource(dataset)],
    params: {
      targetResource: dataset.name,
      ...(parentResourceName !== undefined ? { parentResource: parentResourceName } : {})
    }
  });
}
export default NextAPI(handler);
