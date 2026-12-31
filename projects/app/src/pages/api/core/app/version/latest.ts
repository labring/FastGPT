import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { getScheduledTaskClientItems } from '@/service/core/app/scheduledTask';
import { rewriteAppWorkflowToDetail } from '@fastgpt/service/core/app/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import {
  GetLatestAppVersionQuerySchema,
  GetLatestAppVersionResponseSchema,
  type GetLatestAppVersionBodyType,
  type GetLatestAppVersionQueryType,
  type GetLatestAppVersionResponseType
} from '@fastgpt/global/openapi/core/app/version/api';

async function handler(
  req: ApiRequestProps<GetLatestAppVersionBodyType, GetLatestAppVersionQueryType>
): Promise<GetLatestAppVersionResponseType> {
  const { appId } = parseApiInput({
    req,
    querySchema: GetLatestAppVersionQuerySchema
  }).query;

  const { app, isRoot, teamId, tmbId } = await authApp({
    req,
    authToken: true,
    appId,
    per: WritePermissionVal
  });

  const version = await getAppLatestVersion(appId, app);

  await rewriteAppWorkflowToDetail({
    nodes: version.nodes,
    teamId,
    isRoot,
    viewerTmbId: tmbId,
    ownerTmbId: app.tmbId,
    lang: getLocale(req),
    resources: version.resources
  });

  const scheduledTasks = version.versionId
    ? await getScheduledTaskClientItems({ appId, versionId: version.versionId })
    : [];

  return GetLatestAppVersionResponseSchema.parse({ ...version, scheduledTasks });
}

export default NextAPI(handler);
