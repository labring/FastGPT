import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { onCreateApp, onUpdateAppWorkflow } from './create';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { copyAvatarImage } from '@fastgpt/service/common/file/image/controller';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  TransitionWorkflowBodySchema,
  TransitionWorkflowResponseSchema,
  type TransitionWorkflowBodyType,
  type TransitionWorkflowResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import {
  getAppQuotaResource,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';

async function handler(
  req: ApiRequestProps<TransitionWorkflowBodyType>
): Promise<TransitionWorkflowResponseType> {
  const { appId, createNew } = parseApiInput({
    req,
    bodySchema: TransitionWorkflowBodySchema
  }).body;

  const { app, tmbId, isRoot } = await authApp({
    req,
    appId,
    authToken: true,
    per: OwnerPermissionVal
  });
  const teamId = String(app.teamId);

  // 当前前端只从 Simple App 表单调用；不在 API 层限制应用类型转换。

  const draftWorkflow = await getAppDraftWorkflow(app._id, app);
  assertWorkflowDocumentStructure(draftWorkflow);
  if (createNew) {
    const { appId } = await withTeamResourceQuotaLock(
      { teamId, resource: getAppQuotaResource(AppTypeEnum.workflow) },
      (lease) =>
        mongoSessionRun(async (session) => {
          // Copy avatar
          const avatar = await copyAvatarImage({
            teamId,
            imageUrl: app.avatar,
            temporary: true,
            session
          });

          const appId = await onCreateApp({
            parentId: app.parentId,
            name: app.name + ' Copy',
            avatar,
            type: AppTypeEnum.workflow,
            nodes: draftWorkflow.nodes,
            edges: draftWorkflow.edges,
            chatConfig: draftWorkflow.chatConfig,
            referenceSnapshots: draftWorkflow.referenceSnapshots,
            teamId,
            tmbId,
            isRoot,
            session
          });
          await getS3AvatarSource().refreshAvatar(avatar, undefined, session);
          lease.assertValid();

          return {
            appId
          };
        })
    );

    return TransitionWorkflowResponseSchema.parse({ id: appId });
  }

  await mongoSessionRun(async (session) => {
    await onUpdateAppWorkflow({
      appId,
      nodes: draftWorkflow.nodes,
      edges: draftWorkflow.edges,
      chatConfig: draftWorkflow.chatConfig,
      referenceSnapshots: draftWorkflow.referenceSnapshots,
      resources: draftWorkflow.resources,
      teamId,
      tmbId,
      isRoot,
      session
    });
  });

  return TransitionWorkflowResponseSchema.parse(undefined);
}

export default NextAPI(handler);
