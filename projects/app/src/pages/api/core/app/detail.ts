import type { NextApiRequest } from 'next';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { NextAPI } from '@/service/middleware/entry';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { rewriteAppWorkflowToDetail } from '@fastgpt/service/core/app/utils';
import { maskChatConfigSecretsForDetail } from '@fastgpt/service/core/app/tool/secretConfig';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  GetAppDetailQuerySchema,
  GetAppDetailResponseSchema,
  type GetAppDetailResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';

/* 获取应用详情 */
async function handler(req: NextApiRequest): Promise<GetAppDetailResponseType> {
  const { appId, version } = parseApiInput({
    req,
    querySchema: GetAppDetailQuerySchema
  }).query;

  // 凭证校验
  const { app, teamId, tmbId, isRoot } = await authApp({
    req,
    authToken: true,
    appId,
    per: ReadPermissionVal
  });

  if (!app.permission.hasWritePer) {
    return GetAppDetailResponseSchema.parse({
      ...app,
      avatar: app.avatar,
      intro: app.intro ?? '',
      nodes: [],
      edges: [],
      chatConfig: undefined,
      referenceSnapshots: undefined
    });
  }

  const workflow = await (version === 'published'
    ? getAppLatestVersion(app._id, app)
    : getAppDraftWorkflow(app._id, app));
  await rewriteAppWorkflowToDetail({
    nodes: workflow.nodes,
    teamId,
    viewerTmbId: tmbId,
    ownerTmbId: app.tmbId,
    isRoot,
    lang: getLocale(req),
    resources: workflow.resources
  });

  return GetAppDetailResponseSchema.parse({
    ...app,
    versionId: workflow.versionId,
    avatar: app.avatar,
    intro: app.intro ?? '',
    nodes: workflow.nodes,
    edges: workflow.edges,
    chatConfig: maskChatConfigSecretsForDetail(workflow.chatConfig),
    referenceSnapshots: workflow.referenceSnapshots
  });
}

export default NextAPI(handler);
