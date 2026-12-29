import { LeaseCache } from '@fastgpt/dal/redis/caches/lease';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { getOutLinkBrandCreate } from '@fastgpt/service/support/outLink/branding/service';
import { getTeamCanHideShareBrand } from '@fastgpt/service/support/wallet/sub/service';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import {
  assertActiveMemberInTx,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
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

const createLease = new LeaseCache();

/** 按应用与渠道类型检查数量上限，创建成功后返回访问 ID。 */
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
  // 同一应用下同一渠道的计数和创建必须串行，避免并发请求同时占用最后一个名额；
  // 锁顺序严格固定为：成员写屏障 → 外链并发租约 → 活跃成员复核与落库。
  const repo = injectRepo(OutLinkRepoToken);
  await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      createLease.withConcurrency({
        key: `outlink-create:${normalizeEntityId(appId)}:${props.type}`,
        label: 'outlink-create',
        concurrency: 1,
        ttlMs: 30_000,
        fn: async ({ assertValid }) => {
          const count = await repo.countByAppAndType({ appId, type: props.type });
          if (count >= getSystemInstanceConfig().resource.outLinkMaxCount) {
            throw OutLinkErrEnum.exceedLimit;
          }
          await assertActiveMemberInTx({ teamId, tmbId });
          await barrier.verifyValid();
          assertValid();
          await repo.create({
            data: {
              shareId,
              teamId,
              tmbId,
              appId,
              ...props,
              ...brandConfig
            }
          });
        }
      })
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
