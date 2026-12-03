import { NextAPI } from '@/service/middleware/entry';
import { FolderImgUrl } from '@fastgpt/global/common/file/image/constants';
import { parseParentIdInMongo } from '@fastgpt/global/common/parentFolder/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import {
  checkTeamDatasetFolderLimit,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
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

  const { teamId, tmbId } = parentId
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

  await checkCreateFolderDepth({
    parentId,
    findResource: (id) => MongoDataset.findOne({ _id: id, teamId }, '_id parentId type').lean(),
    isFolderType: (parentType) => parentType === DatasetTypeEnum.folder
  });

  const createdDataset = await withTeamResourceQuotaLock(
    { teamId, resource: 'datasetFolder' },
    async (lease) => {
      await checkTeamDatasetFolderLimit({ teamId });
      lease.assertValid();

      return await mongoSessionRun(async (session) => {
        // parentId 是权威来源，兼容尚未完成回填的历史目录。
        const ancestorIds = await getFolderAncestorIdsFromParentId({
          parentId: parentId ? String(parentId) : null,
          findFolder: (id) =>
            MongoDataset.findOne({ _id: id, teamId, type: DatasetTypeEnum.folder })
              .select('_id parentId')
              .session(session)
              .lean()
        });

        lease.assertValid();

        const [dataset] = await MongoDataset.create(
          [
            {
              ...parseParentIdInMongo(parentId),
              ancestorIds,
              avatar: FolderImgUrl,
              name,
              intro,
              teamId,
              tmbId,
              type: DatasetTypeEnum.folder,
              // 独立态创建（sangfor 专用）：下级建权不合并父级快照，只写 owner
              inheritPermission
            }
          ],
          { session }
        );

        await createResourceDefaultCollaborators({
          tmbId,
          session,
          resource: dataset,
          resourceType: PerResourceTypeEnum.dataset
        });
        lease.assertValid();
        return dataset;
      });
    }
  );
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
