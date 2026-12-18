import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import type { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { isKnownAppType, type AppTypeRead } from '@fastgpt/global/core/app/type';
import { postCreateApp } from '@/web/core/app/api';
import { getTemplateMarketItemDetail } from '@/web/core/app/api/template';
import { webPushTrack } from '@/web/common/middle/tracks/utils';
import { resolveTemplateCreateWorkflow } from './appTemplateParse';

/**
 * 拉取模板详情并创建应用：简单模板通过 `AppFormEditFormV1TypeSchema` 校验并转为工作流后才提交创建，
 * 任一入口（创建面板 / 模板市场）校验失败都会终止创建，不会向 `postCreateApp` 写入空图。
 */
export const createAppFromTemplate = async ({
  templateId,
  parentId,
  avatar,
  name,
  type,
  t
}: {
  templateId: string;
  parentId?: ParentIdType;
  avatar?: string;
  name?: string;
  type?: AppTypeRead;
  t: any;
}) => {
  if (type !== undefined && !isKnownAppType(type)) {
    throw new Error(t('app:unknown_app_type_tip'));
  }
  const templateDetail = await getTemplateMarketItemDetail(templateId);
  const resolvedType = type ?? templateDetail.type;
  if (!isKnownAppType(resolvedType)) {
    throw new Error(t('app:unknown_app_type_tip'));
  }
  const appType: AppTypeEnum = resolvedType;
  const workflow = resolveTemplateCreateWorkflow({
    type: appType,
    workflow: templateDetail.workflow,
    t
  });
  const appName = name ?? templateDetail.name;

  const appId = await postCreateApp({
    ...(parentId !== undefined ? { parentId } : {}),
    avatar: avatar ?? templateDetail.avatar,
    name: appName,
    type: appType,
    nodes: workflow.nodes || [],
    edges: workflow.edges || [],
    chatConfig: workflow.chatConfig || {},
    referenceSnapshots: workflow.referenceSnapshots,
    templateId: templateDetail.templateId
  });

  webPushTrack.useAppTemplate({
    id: appId,
    name: appName
  });

  return { appId, appType };
};
