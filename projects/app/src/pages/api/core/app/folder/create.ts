import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { FolderImgUrl } from '@fastgpt/global/common/file/image/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import {
  assertActiveMemberInTx,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  checkTeamAppTypeLimit,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkCreateFolderDepth } from '@fastgpt/service/common/parentFolder/depth';
import { getFolderAncestorIdsFromParentId } from '@fastgpt/service/common/parentFolder/ancestorIds';
import { resolveOptionalAppParentId } from '@fastgpt/service/core/app/controller';
import { validateParentFolderType } from '@fastgpt/service/core/app/folderTree';
import {
  CreateAppFolderBodySchema,
  type CreateAppFolderBodyType
} from '@fastgpt/global/openapi/core/app/folder/api';

async function handler(req: ApiRequestProps<CreateAppFolderBodyType>): Promise<void> {
  const {
    name,
    intro,
    parentId,
    type,
    inheritPermission = true
  } = parseApiInput({
    req,
    bodySchema: CreateAppFolderBodySchema
  }).body;

  if (!name || !type) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  if (type !== AppTypeEnum.folder && type !== AppTypeEnum.toolFolder) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  // 凭证校验
  const { teamId, tmbId } = parentId
    ? await authApp({ req, appId: parentId, per: WritePermissionVal, authToken: true })
    : await authUserPer({ req, authToken: true, per: TeamAppCreatePermissionVal });

  // 普通文件夹与工具文件夹是两棵独立的树，父文件夹类型必须与新建文件夹一致。
  await validateParentFolderType({ parentId, childType: type });

  const appRepo = injectRepo(AppRepoToken);

  await checkCreateFolderDepth({
    parentId,
    findResource: (id) => appRepo.findFolderStructureNode({ id: String(id), teamId }),
    isFolderType: (parentType) => parentType === type
  });

  // Create app folder（锁顺序：成员写屏障 → 配额锁 → DB 事务）
  const createdApp = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      withTeamResourceQuotaLock({ teamId, resource: 'appFolder' }, async (lease) => {
        await checkTeamAppTypeLimit({ teamId, appCheckType: 'folder' });

        return runInTransaction(
          async (tx) => {
            await assertActiveMemberInTx({ teamId, tmbId, tx });

            // parentId 是权威来源，兼容尚未完成回填的历史目录。
            const ancestorIds = await getFolderAncestorIdsFromParentId({
              parentId: parentId ? String(parentId) : null,
              findFolder: (id) =>
                appRepo.findFolderParentLink({
                  id: String(id),
                  teamId,
                  type,
                  tx
                })
            });

            const app = await appRepo.create({
              data: {
                parentId: resolveOptionalAppParentId(parentId),
                ancestorIds,
                avatar: FolderImgUrl,
                name,
                intro,
                teamId,
                tmbId,
                type,
                // 独立态只写创建者 ACL，不合并父文件夹权限；未传时保持历史默认继承。
                inheritPermission
              },
              tx
            });

            await createResourceDefaultCollaborators({
              tmbId,
              tx,
              resource: app,
              resourceType: PerResourceTypeEnum.app
            });
            await barrier.verifyValid();
            lease.assertValid();
            return app;
          },
          { repos: [TeamMemberRepoToken, AppRepoToken, ResourcePermissionRepoToken] }
        );
      })
  });
  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_APP_FOLDER,
      resources: [buildAppAuditResource(createdApp)],
      params: {
        folderName: name
      }
    });
  })();
}

export default NextAPI(handler);
