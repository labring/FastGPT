import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { UpdateOutLinkWriteInput } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { getOutLinkBrandUpdate } from '@fastgpt/service/support/outLink/branding/service';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { authOutLinkCrud } from '@fastgpt/service/support/permission/publish/authLink';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { assertCanEnableOutLinkMcpAuthProxy } from '@/service/support/mcp/auth';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  OutLinkEditSchema,
  OutLinkUpdateBodySchema,
  OutLinkUpdateResponseSchema,
  type OutLinkUpdateBodyType,
  type OutLinkUpdateResponseType
} from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { McpOutLinkAppSchema } from '@fastgpt/global/support/outLink/type';

export async function handler(
  req: ApiRequestProps<OutLinkUpdateBodyType>
): Promise<OutLinkUpdateResponseType> {
  const {
    _id,
    name,
    showCite,
    limit,
    app,
    canDownloadSource,
    allowAnonymous,
    isShowBrand,
    showRunningStatus,
    showSkillReferences,
    showFullText
  } = parseApiInput({
    req,
    bodySchema: OutLinkUpdateBodySchema
  }).body;

  if (!_id) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  const {
    tmbId,
    teamId,
    outLink,
    app: logApp
  } = await authOutLinkCrud({
    req,
    outLinkId: _id,
    authToken: true,
    per: ManagePermissionVal
  });

  const isShareLink = outLink.type === PublishChannelEnum.share;
  const isMcpLink = outLink.type === PublishChannelEnum.mcp;

  let mcpToolPatch;
  if (isMcpLink && app !== undefined) {
    const parsedApp = McpOutLinkAppSchema.partial().safeParse(app);
    if (!parsedApp.success) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }
    mcpToolPatch = parsedApp.data;
  }
  const authProxy = mcpToolPatch?.authProxy;
  if (authProxy) {
    await assertCanEnableOutLinkMcpAuthProxy({
      tmbId,
      teamId,
      isAppOwner: logApp.permission.isOwner
    });
  }

  const repo = injectRepo(OutLinkRepoToken);
  const updated = await (async () => {
    if (isMcpLink) {
      const { hookUrl: _ignoredHookUrl, ...mcpLimit } = limit ?? {};
      return repo.updateMcpById({
        id: _id,
        teamId,
        data: { name, app: mcpToolPatch, limit: mcpLimit }
      });
    }

    const brandUpdate = await getOutLinkBrandUpdate({
      outLink,
      isShowBrand,
      getTeamCanHideShareBrand
    });
    const updateData: UpdateOutLinkWriteInput = {
      ...brandUpdate,
      ...(name !== undefined ? { name } : {}),
      ...(showCite !== undefined ? { showCite } : {}),
      ...(canDownloadSource !== undefined ? { canDownloadSource } : {}),
      ...(isShareLink && allowAnonymous !== undefined ? { allowAnonymous } : {}),
      ...(showRunningStatus !== undefined ? { showRunningStatus } : {}),
      ...(showSkillReferences !== undefined ? { showSkillReferences } : {}),
      ...(showFullText !== undefined ? { showFullText } : {}),
      ...(limit !== undefined ? { limit: OutLinkEditSchema.shape.limit.parse(limit) } : {}),
      // 微信连接由扫码和轮询维护，旧客户端回传 app 时保留原连接。
      ...(outLink.type !== PublishChannelEnum.wechat && app !== undefined ? { app } : {})
    };
    return Object.keys(updateData).length > 0
      ? repo.updateById({ id: _id, teamId, data: updateData })
      : { shareId: outLink.shareId };
  })();
  const shareId = OutLinkUpdateResponseSchema.parse(updated?.shareId);

  await addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.UPDATE_APP_PUBLISH_CHANNEL,
    resources: [buildAppAuditResource(logApp)],
    params: {
      appName: logApp.name,
      channelName: outLink.name,
      appType: getI18nAppType(logApp.type),
      ...(authProxy !== undefined && { authProxy })
    }
  });
  return shareId;
}
export default NextAPI(handler);
