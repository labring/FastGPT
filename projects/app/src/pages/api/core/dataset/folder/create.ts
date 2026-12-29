import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { NextAPI } from '@/service/middleware/entry';
import { FolderImgUrl } from '@fastgpt/global/common/file/image/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import {
  checkTeamDatasetFolderLimit,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkCreateFolderDepth } from '@fastgpt/service/common/parentFolder/depth';
import { getFolderAncestorIdsFromParentId } from '@fastgpt/service/common/parentFolder/ancestorIds';
import {
  CreateDatasetFolderBodySchema,
  type CreateDatasetFolderBody
} from '@fastgpt/global/openapi/core/dataset/api';

async function handler(req: ApiRequestProps<CreateDatasetFolderBody>): Promise<void> {
  const { parentId, name, intro, inheritPermission } = parseApiInput({
    req,
    bodySchema: CreateDatasetFolderBodySchema
  }).body;

  const { teamId, tmbId, authType } = parentId
    ? await authDataset({
        req,
        datasetId: parentId,
        authToken: true,
        authApiKey: true,
        per: WritePermissionVal
      })
    : await authUserPer({
        req,
        authToken: true,
        authApiKey: true,
        per: TeamDatasetCreatePermissionVal
      });

  const datasetRepo = injectRepo(DatasetRepoToken);
  await checkCreateFolderDepth({
    parentId,
    findResource: (id) =>
      datasetRepo.findParentLinkById({ id: String(id), teamId: String(teamId) }),
    isFolderType: (parentType) => parentType === DatasetTypeEnum.folder
  });

  const memberWriteCheckMode = resolveMemberWriteCheckModeFromAuthType(authType);
  const createdDataset = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      withTeamResourceQuotaLock({ teamId, resource: 'datasetFolder' }, async (lease) => {
        await checkTeamDatasetFolderLimit({ teamId });

        return runInTransaction(
          async (tx) => {
            await assertActiveMemberInTx({
              teamId,
              tmbId,
              tx,
              mode: memberWriteCheckMode
            });

            // parentId 是权威来源，兼容尚未完成回填的历史目录。
            const ancestorIds = await getFolderAncestorIdsFromParentId({
              parentId: parentId ? String(parentId) : null,
              findFolder: (id) =>
                datasetRepo.findParentLinkById({
                  id: String(id),
                  teamId: String(teamId),
                  folderOnly: true,
                  tx
                })
            });

            const dataset = await datasetRepo.create({
              data: {
                parentId: parentId ? String(parentId) : null,
                ancestorIds,
                avatar: FolderImgUrl,
                name,
                intro,
                teamId: String(teamId),
                tmbId: String(tmbId),
                type: DatasetTypeEnum.folder,
                // 独立态创建（sangfor 专用）：下级建权不合并父级快照，只写 owner
                inheritPermission
              },
              tx
            });

            await createResourceDefaultCollaborators({
              tmbId,
              tx,
              resource: dataset,
              resourceType: PerResourceTypeEnum.dataset
            });
            await barrier.verifyValid();
            lease.assertValid();
            return dataset;
          },
          withMongoCommitTimeout([
            TeamMemberRepoToken,
            DatasetRepoToken,
            ResourcePermissionRepoToken
          ])
        );
      })
  });
  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_DATASET_FOLDER,
      resources: [buildDatasetAuditResource(createdDataset)],
      params: {
        folderName: name
      }
    });
  })();
}
export default NextAPI(handler);
