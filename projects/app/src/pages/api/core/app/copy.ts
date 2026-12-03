import { NextAPI } from '@/service/middleware/entry';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { onCreateApp } from './create';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { copyAvatarImage } from '@fastgpt/service/common/file/image/controller';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  CopyAppBodySchema,
  CopyAppResponseSchema,
  type CopyAppBodyType,
  type CopyAppResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  encodeHttpToolSetNodesForStorage,
  encodeMcpToolSetNodesForStorage
} from '@fastgpt/service/core/app/jsonSchemaStorage';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import {
  getAppQuotaResource,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';

async function handler(req: ApiRequestProps<CopyAppBodyType>): Promise<CopyAppResponseType> {
  const { appId: sourceAppId } = parseApiInput({
    req,
    bodySchema: CopyAppBodySchema
  }).body;

  const { app } = await authApp({
    req,
    authToken: true,
    per: WritePermissionVal,
    appId: sourceAppId
  });
  const teamId = String(app.teamId);

  const { tmbId, isRoot } = app.parentId
    ? await authApp({ req, appId: app.parentId, per: WritePermissionVal, authToken: true })
    : await authUserPer({ req, authToken: true, per: TeamAppCreatePermissionVal });

  const draftWorkflow = await getAppDraftWorkflow(app._id, app);
  assertWorkflowDocumentStructure(draftWorkflow);

  const storageNodes = (() => {
    if (app.type === AppTypeEnum.mcpToolSet) {
      return encodeMcpToolSetNodesForStorage(draftWorkflow.nodes);
    }
    if (app.type === AppTypeEnum.httpToolSet) {
      return encodeHttpToolSetNodesForStorage(draftWorkflow.nodes);
    }
    // 普通应用必须写入 onCreateApp 清洗后的 workflow，不能用原始存储数据绕过模型校验。
    return undefined;
  })();

  const { appId } = await withTeamResourceQuotaLock(
    { teamId, resource: getAppQuotaResource(app.type) },
    (lease) =>
      mongoSessionRun(async (session) => {
        const avatar = await copyAvatarImage({
          teamId,
          imageUrl: app.avatar,
          temporary: true,
          session
        });

        const appId = await onCreateApp({
          parentId: app.parentId,
          name: app.name + ' Copy',
          intro: app.intro,
          avatar,
          type: app.type,
          nodes: draftWorkflow.nodes,
          storageNodes,
          edges: draftWorkflow.edges,
          chatConfig: draftWorkflow.chatConfig,
          referenceSnapshots: draftWorkflow.referenceSnapshots,
          teamId,
          tmbId,
          isRoot,
          pluginData: app.pluginData,
          session
        });

        await getS3AvatarSource().refreshAvatar(avatar, undefined, session);
        lease.assertValid();

        return { appId };
      })
  );

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_APP_COPY,
      resources: [
        buildAppAuditResource(app),
        buildAppAuditResource({
          _id: appId,
          name: app.name + ' Copy',
          avatar: app.avatar,
          type: app.type
        })
      ],
      params: {
        appName: app.name,
        appType: getI18nAppType(app.type)
      }
    });
  })();

  return CopyAppResponseSchema.parse({ appId });
}

export default NextAPI(handler);
