/*
  get plugin preview modules
 */
import { getClientToolPreviewNode } from '@fastgpt/service/core/app/tool/utils/client';
import { type FlowNodeTemplateType } from '@fastgpt/global/core/workflow/type/node';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import {
  isDebugToolSource,
  isTeamPluginSource,
  parseUntypedV2ChildToolLookupId,
  splitCombineToolId
} from '@fastgpt/global/core/app/tool/utils';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  GetPreviewNodeQuerySchema,
  GetPreviewNodeResponseSchema,
  type GetPreviewNodeQuery
} from '@fastgpt/global/openapi/core/app/tool/api';

async function handler(
  req: ApiRequestProps<Record<string, never>, GetPreviewNodeQuery>
): Promise<FlowNodeTemplateType> {
  const {
    query: { appId, versionId, getLatestVersion, source, lang }
  } = parseApiInput({
    req,
    querySchema: GetPreviewNodeQuerySchema
  });

  const authAppId =
    parseUntypedV2ChildToolLookupId(appId)?.parentId ?? splitCombineToolId(appId).authAppId;
  if (authAppId) {
    await authApp({ req, authToken: true, appId: authAppId, per: ReadPermissionVal });
  }
  const previewSource =
    isDebugToolSource(source) || isTeamPluginSource(source) ? source : undefined;
  const authInfo =
    isTeamPluginSource(source) || isDebugToolSource(source)
      ? await authCert({ req, authToken: true })
      : undefined;

  return GetPreviewNodeResponseSchema.parse(
    await getClientToolPreviewNode({
      appId,
      versionId,
      getLatestVersion,
      lang: lang ?? getLocale(req),
      source: previewSource,
      ...(isTeamPluginSource(source) && authInfo?.teamId ? { teamId: authInfo.teamId } : {}),
      ...(isDebugToolSource(source) && authInfo?.tmbId ? { tmbId: authInfo.tmbId } : {})
    })
  );
}

export default NextAPI(handler);
