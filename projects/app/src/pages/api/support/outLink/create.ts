import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { getOutLinkBrandCreate } from '@fastgpt/service/support/outLink/branding/service';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { assertCanEnableOutLinkMcpAuthProxy } from '@/service/support/mcp/auth';
import { McpPublishAppTypes } from '@fastgpt/global/core/app/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  OutLinkCreateBodySchema,
  OutLinkCreateResponseSchema,
  type OutLinkCreateBodyType,
  type OutLinkCreateResponseType
} from '@fastgpt/global/openapi/support/outLink/api';

export async function handler(
  req: ApiRequestProps<OutLinkCreateBodyType>
): Promise<OutLinkCreateResponseType> {
  const { appId, ...props } = parseApiInput({
    req,
    bodySchema: OutLinkCreateBodySchema
  }).body;

  const { teamId, tmbId, app, permission } = await authApp({
    req,
    authToken: true,
    appId,
    per: ManagePermissionVal
  });

  if (props.type === PublishChannelEnum.mcp) {
    // MCP 的发布身份、执行和清理都以应用所属团队为边界。
    if (String(app.teamId) !== teamId || !McpPublishAppTypes.includes(app.type)) {
      throw CommonErrEnum.invalidResource;
    }
    if (props.app.authProxy) {
      await assertCanEnableOutLinkMcpAuthProxy({
        tmbId,
        teamId,
        isAppOwner: permission.isOwner
      });
    }
  }

  const shareId = getNanoid(24);
  const brandConfig = await getOutLinkBrandCreate({
    teamId,
    type: props.type,
    getTeamCanHideShareBrand
  });
  await injectRepo(OutLinkRepoToken).create({
    data: {
      shareId,
      teamId,
      tmbId,
      appId,
      ...props,
      ...brandConfig
    }
  });

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_APP_PUBLISH_CHANNEL,
      resources: [buildAppAuditResource(app)],
      params: {
        appName: app.name,
        channelName: props.name,
        appType: getI18nAppType(app.type),
        ...(props.type === PublishChannelEnum.mcp && { authProxy: props.app.authProxy ?? false })
      }
    });
  })();

  return OutLinkCreateResponseSchema.parse(shareId);
}

export default NextAPI(handler);
