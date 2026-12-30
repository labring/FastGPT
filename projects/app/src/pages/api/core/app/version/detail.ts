import { NextAPI } from '@/service/middleware/entry';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import {
  GetAppVersionDetailQuerySchema,
  GetAppVersionDetailResponseSchema,
  type GetAppVersionDetailResponseType
} from '@fastgpt/global/openapi/core/app/version/api';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { rewriteAppWorkflowToDetail } from '@fastgpt/service/core/app/utils';
import { normalizeAppVersionWorkflow } from '@fastgpt/service/core/app/version/controller';
import { getScheduledTaskClientItems } from '@/service/core/app/scheduledTask';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import type { NextApiRequest } from 'next';

async function handler(req: NextApiRequest): Promise<GetAppVersionDetailResponseType> {
  const { versionId, appId } = parseApiInput({
    req,
    querySchema: GetAppVersionDetailQuerySchema
  }).query;

  const { app, teamId, tmbId, isRoot } = await authApp({
    req,
    authToken: true,
    appId,
    per: WritePermissionVal
  });
  const result = await injectRepo(AppVersionRepoToken).findByIdAndAppId({
    id: versionId,
    appId
  });

  if (!result) {
    return Promise.reject('version not found');
  }

  const normalizedWorkflow = normalizeAppVersionWorkflow(result, app.type);
  await rewriteAppWorkflowToDetail({
    nodes: normalizedWorkflow.nodes,
    teamId,
    viewerTmbId: tmbId,
    ownerTmbId: app.tmbId,
    isRoot,
    lang: getLocale(req),
    resources: normalizedWorkflow.resources
  });
  const scheduledTasks = await getScheduledTaskClientItems({
    appId,
    versionId: String(result._id)
  });
  return GetAppVersionDetailResponseSchema.parse({
    ...result,
    ...normalizedWorkflow,
    scheduledTasks,
    versionName: result?.versionName ?? formatTime2YMDHM(result?.time)
  });
}

export default NextAPI(handler);
