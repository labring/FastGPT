import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { onCreateApp, onUpdateAppWorkflow } from './create';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { copyAvatarImage } from '@fastgpt/service/common/file/image/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  TransitionWorkflowBodySchema,
  TransitionWorkflowResponseSchema,
  type TransitionWorkflowBodyType,
  type TransitionWorkflowResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';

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
    // 头像在配额锁与事务外带 TTL 拷贝，由 onCreateApp 在同一事务内 refreshAvatar 移除 TTL。
    const avatar = await copyAvatarImage({
      teamId,
      imageUrl: app.avatar,
      temporary: true
    });

    const newAppId = await onCreateApp({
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
      isRoot
    });

    return TransitionWorkflowResponseSchema.parse({ id: newAppId });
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
