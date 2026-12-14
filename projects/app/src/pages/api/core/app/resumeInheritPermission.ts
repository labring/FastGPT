import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { appResourceTreePermissionAdapter } from '@fastgpt/service/core/app/service';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import {
  ManagePermissionVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { resumeInheritPermission } from '@fastgpt/service/support/permission/inheritPermission';
import { AppFolderTypeList } from '@fastgpt/global/core/app/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  ResumeInheritPermissionQuerySchema,
  ResumeInheritPermissionResponseSchema,
  type ResumeInheritPermissionBodyType,
  type ResumeInheritPermissionQueryType,
  type ResumeInheritPermissionResponseType
} from '@fastgpt/global/openapi/core/app/permission/api';

// resume the app's inherit permission.
async function handler(
  req: ApiRequestProps<ResumeInheritPermissionBodyType, ResumeInheritPermissionQueryType>
): Promise<ResumeInheritPermissionResponseType> {
  const { appId } = parseApiInput({
    req,
    querySchema: ResumeInheritPermissionQuerySchema
  }).query;
  const { teamId, tmbId, app } = await authApp({
    appId,
    req,
    authToken: true,
    per: ManagePermissionVal
  });

  const appRepo = injectRepo(AppRepoToken);
  const parentResourceName = app.parentId
    ? ((await appRepo.findNameById({ id: String(app.parentId) })) ?? undefined)
    : undefined;
  if (app.parentId) {
    await resumeInheritPermission({
      resource: app,
      folderTypeList: AppFolderTypeList,
      resourceType: PerResourceTypeEnum.app,
      resourceTreeAdapter: appResourceTreePermissionAdapter
    });
  } else {
    await appRepo.setInheritPermission({
      id: appId,
      inheritPermission: true
    });
  }

  addAuditLog({
    teamId,
    tmbId,
    event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
    resources: [buildAppAuditResource(app)],
    params: {
      targetResource: app.name,
      ...(parentResourceName !== undefined ? { parentResource: parentResourceName } : {})
    }
  });

  return ResumeInheritPermissionResponseSchema.parse(undefined);
}
export default NextAPI(handler);
