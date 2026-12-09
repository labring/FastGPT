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
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  OutLinkUpdateBodySchema,
  OutLinkUpdateResponseSchema,
  type OutLinkUpdateBodyType,
  type OutLinkUpdateResponseType
} from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { McpOutLinkAppSchema } from '@fastgpt/global/support/outLink/type';

// {
// _id?: string; // Outlink 的 ID
// name: string; // Outlink 的名称
// responseDetail?: boolean; // 是否开启详细回复
// immediateResponse?: string; // 立即回复的内容
// defaultResponse?: string; // 默认回复的内容
// limit?: OutLinkSchemaType<T>['limit']; // 限制
// app?: T; // 平台的配置
// }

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

  let nextApp = app;
  if (isMcpLink && app !== undefined) {
    const parsedApp = McpOutLinkAppSchema.safeParse(app);
    if (!parsedApp.success) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }
    nextApp = parsedApp.data;
  }

  const nextLimit =
    isMcpLink && limit !== undefined
      ? (() => {
          const { hookUrl: _ignoredHookUrl, ...restLimit } = limit;
          return restLimit;
        })()
      : limit;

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
    ...(nextLimit !== undefined ? { limit: nextLimit } : {}),
    // 微信连接由扫码和轮询维护。旧客户端可能回传整个 app，编辑时不能覆盖连接状态。
    ...(outLink.type !== PublishChannelEnum.wechat && nextApp !== undefined ? { app: nextApp } : {})
  };
  const updated =
    Object.keys(updateData).length > 0
      ? await injectRepo(OutLinkRepoToken).updateById({
          id: _id,
          teamId,
          data: updateData
        })
      : { shareId: outLink.shareId };

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.UPDATE_APP_PUBLISH_CHANNEL,
      resources: [buildAppAuditResource(logApp)],
      params: {
        appName: logApp.name,
        channelName: outLink.name,
        appType: getI18nAppType(logApp.type)
      }
    });
  })();
  return OutLinkUpdateResponseSchema.parse(updated?.shareId);
}
export default NextAPI(handler);
