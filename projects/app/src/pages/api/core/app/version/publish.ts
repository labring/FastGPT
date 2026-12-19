import { NextAPI } from '@/service/middleware/entry';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getNextTimeByCronStringAndTimezone } from '@fastgpt/global/common/string/time';
import {
  assertWorkflowDocumentStructure,
  getWorkflowDraftEdges
} from '@fastgpt/global/common/workflow/connection';
import { compactWorkflowReferenceSnapshots } from '@fastgpt/global/common/workflow/editor/runtime/documentRules';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { formatModels } from '@fastgpt/global/common/workflow/model/format';
import {
  PublishAppBodySchema,
  type PublishAppBodyType,
  PublishAppQuerySchema,
  PublishAppResponseSchema,
  PublishHttpToolSetAppBodySchema,
  PublishMcpToolSetAppBodySchema,
  type PublishAppResponseType
} from '@fastgpt/global/openapi/core/app/version/api';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import type { ClientSession } from '@fastgpt/service/common/mongo';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import {
  beforeUpdateAppFormat,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/app/controller';
import { assertAppDatasetIndexModelsAvailable } from '@fastgpt/service/core/dataset/model';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import {
  getAppDraftVersion,
  normalizeAppVersionWorkflow,
  normalizeAppWorkflow
} from '@fastgpt/service/core/app/version/controller';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import {
  inspectAppResourcesWithToolModels,
  resolveAppResourcesByPermission
} from '@fastgpt/service/core/app/resource/service';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { rewriteAppWorkflowToDetail } from '@fastgpt/service/core/app/utils';
import { prepareWorkflowPublication } from '@/global/core/workflow/publish';

/** 保存或发布应用版本，资源归属和模型目录以目标应用团队为边界，ACL 保留实际操作者身份。 */
async function handler(req: ApiRequestProps<PublishAppBodyType>): Promise<PublishAppResponseType> {
  const {
    query: { appId }
  } = parseApiInput({
    req,
    querySchema: PublishAppQuerySchema
  });

  const { app, tmbId, isRoot } = await authApp({
    appId,
    req,
    per: WritePermissionVal,
    authToken: true
  });

  const {
    body: {
      nodes = [],
      edges = [],
      chatConfig,
      referenceSnapshots,
      isPublish: requestedPublish,
      versionName,
      autoSave,
      returnWorkflow
    }
  } = parseApiInput({
    req,
    bodySchema: (() => {
      if (app.type === AppTypeEnum.mcpToolSet) return PublishMcpToolSetAppBodySchema;
      if (app.type === AppTypeEnum.httpToolSet) return PublishHttpToolSetAppBodySchema;
      return PublishAppBodySchema;
    })()
  });

  // Root 可管理其他团队的应用；登录团队不能替代应用团队决定资源归属、默认模型和审计范围。
  const teamId = String(app.teamId);
  const normalizedWorkflow =
    app.type === AppTypeEnum.mcpToolSet || app.type === AppTypeEnum.httpToolSet
      ? normalizeAppWorkflow({ nodes, edges, chatConfig, referenceSnapshots }, app.type)
      : migrateWorkflowToCurrent({ nodes, edges, chatConfig, referenceSnapshots });
  // 自动保存优先于发布标记。编辑中的图可能暂时不完整，只有正式发布才要求可执行。
  const isPublish = !autoSave && !!requestedPublish;
  if (isPublish) assertWorkflowDocumentStructure(normalizedWorkflow);
  else normalizedWorkflow.edges = getWorkflowDraftEdges(normalizedWorkflow);
  const modelHandle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor: { teamId, tmbId, isRoot },
    handle: modelHandle
  });
  formatModels({
    nodes: normalizedWorkflow.nodes,
    chatConfig: normalizedWorkflow.chatConfig,
    models: modelHandle.getActiveModels(),
    defaultModelIds: modelHandle.getDefaultModelIds(authorizedIds),
    modelReferencePolicy: isPublish ? 'validate' : 'preserve'
  });
  await beforeUpdateAppFormat({
    nodes: normalizedWorkflow.nodes,
    teamId
  });
  const { resources: extracted, unresolvedToolCandidates } =
    await inspectAppResourcesWithToolModels({
      nodes: normalizedWorkflow.nodes,
      chatConfig: normalizedWorkflow.chatConfig,
      teamId,
      modelHandle,
      // 草稿自动保存与非发布保存不阻断已下架普通工具或短暂不可用的插件详情；正式发布必须强校验以保留原发布版本。
      onToolDetailError: isPublish ? 'throw' : 'ignore',
      normalizeToolModelConfig: true
    });

  /** 事务重试时读取同一草稿供快照继承和资源鉴权；显式空数组仍表示清除快照。 */
  const resolveSaveMetadata = async (session: ClientSession) => {
    const draftVersion = await getAppDraftVersion(appId, session);
    // 与保存共用同一份快照。旧客户端省略快照时，不能把已删除的 ID 误绑到同名新输出。
    const snapshots =
      referenceSnapshots === undefined
        ? (draftVersion?.referenceSnapshots ?? [])
        : normalizedWorkflow.referenceSnapshots;
    // 旧引用转换只作用于本次尝试的节点副本，事务重试仍从原请求解析。
    const workflow = {
      ...normalizedWorkflow,
      nodes: isPublish ? structuredClone(normalizedWorkflow.nodes) : normalizedWorkflow.nodes,
      referenceSnapshots: snapshots
    };
    if (isPublish) {
      const error = prepareWorkflowPublication(workflow, app.type);
      if (error) throw new UserConfigError(error);
    }
    const compactedSnapshots = compactWorkflowReferenceSnapshots(workflow);
    const resources = await resolveAppResourcesByPermission({
      appId,
      extracted,
      unresolvedToolCandidates,
      tmbId,
      teamId,
      isRoot,
      blockOnUnauthorized: isPublish,
      modelHandle,
      session,
      draftVersion
    });
    return { nodes: workflow.nodes, referenceSnapshots: compactedSnapshots, resources };
  };

  /** 从本次写入的快照构造回执，避免重读最新草稿时将其他成员的并发保存纳入同步基线。 */
  const createSaveResponse = async (
    savedVersion: AppVersionSchemaType | undefined
  ): Promise<PublishAppResponseType> => {
    if (!savedVersion) return;

    const workflow = normalizeAppVersionWorkflow(savedVersion, app.type);
    await rewriteAppWorkflowToDetail({
      nodes: workflow.nodes,
      teamId,
      viewerTmbId: tmbId,
      ownerTmbId: String(app.tmbId),
      isRoot,
      lang: getLocale(req),
      resources: workflow.resources
    });
    return PublishAppResponseSchema.parse({ workflow });
  };

  if (autoSave) {
    const savedVersion = await mongoSessionRun(async (session) => {
      const metadata = await resolveSaveMetadata(session);
      const version = await MongoAppVersion.findOneAndUpdate(
        {
          appId,
          isAutoSave: true
        },
        {
          tmbId,
          appId,
          isAutoSave: true,
          edges: normalizedWorkflow.edges,
          chatConfig: normalizedWorkflow.chatConfig,
          versionName: i18nT('app:auto_save'),
          time: new Date(),
          ...metadata
        },

        { session, upsert: true, new: true }
      );

      const updateResult = await MongoApp.updateOne(
        { _id: appId },
        { $set: { updateTime: new Date() } },
        { session }
      );
      if (updateResult.matchedCount !== 1) throw AppErrEnum.unExist;
      return returnWorkflow ? version.toObject() : undefined;
    });

    updateParentFoldersUpdateTime({
      parentId: app.parentId
    });

    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.SAVE_APP,
      resources: [buildAppAuditResource(app)],
      params: {
        appName: app.name,
        appId: String(app._id),
        appType: getI18nAppType(app.type)
      }
    });

    return createSaveResponse(savedVersion);
  }

  const savedVersion = await mongoSessionRun(async (session) => {
    const metadata = await resolveSaveMetadata(session);
    if (isPublish) {
      await assertAppDatasetIndexModelsAvailable({
        resources: metadata.resources,
        teamId,
        modelHandle,
        authorizedIds,
        session
      });
    }

    // create version histories
    const [version] = await MongoAppVersion.create(
      [
        {
          appId,
          edges: normalizedWorkflow.edges,
          chatConfig: normalizedWorkflow.chatConfig,
          isPublish,
          versionName,
          tmbId,
          ...metadata
        }
      ],
      { session, ordered: true }
    );

    // update app
    const setUpdate = {
      updateTime: new Date(),
      version: 'v2',
      ...(isPublish && { publishedVersionId: version._id }),
      ...(isPublish && normalizedWorkflow.chatConfig.scheduledTriggerConfig?.cronString
        ? {
            scheduledTriggerConfig: normalizedWorkflow.chatConfig.scheduledTriggerConfig,
            scheduledTriggerNextTime: getNextTimeByCronStringAndTimezone(
              normalizedWorkflow.chatConfig.scheduledTriggerConfig
            )
          }
        : {}),
      'pluginData.nodeVersion': version._id
    };
    const updateResult = await MongoApp.updateOne(
      { _id: appId },
      {
        $set: setUpdate,
        ...(isPublish && !normalizedWorkflow.chatConfig.scheduledTriggerConfig?.cronString
          ? { $unset: { scheduledTriggerConfig: '', scheduledTriggerNextTime: '' } }
          : {})
      },
      {
        session
      }
    );
    if (updateResult.matchedCount !== 1) throw AppErrEnum.unExist;
    return returnWorkflow ? version.toObject() : undefined;
  });

  updateParentFoldersUpdateTime({
    parentId: app.parentId
  });

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: isPublish ? AuditEventEnum.PUBLISH_APP : AuditEventEnum.SAVE_APP,
      resources: [buildAppAuditResource(app)],
      params: {
        appName: app.name,
        appId: String(app._id),
        appType: getI18nAppType(app.type)
      }
    });
  })();

  return createSaveResponse(savedVersion);
}

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '5mb'
    }
  }
};
