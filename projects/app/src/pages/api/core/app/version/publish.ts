import { NextAPI } from '@/service/middleware/entry';
import { computeCurrentAppModelIssues } from '@/service/core/ai/model/references/issueWrites';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getNextTimeByCronStringAndTimezone } from '@fastgpt/global/common/string/time';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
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
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { createReferenceModelLookup } from '@fastgpt/service/core/ai/model/issue';
import {
  beforeUpdateAppFormat,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/app/controller';
import { assertAppDatasetIndexModelsAvailable } from '@fastgpt/service/core/dataset/model';
import {
  getAppDraftVersion,
  normalizeAppVersionWorkflow,
  normalizeAppWorkflowForWrite,
  resolveChatConfigTtsForSave,
  type AppVersionWorkflowInput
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
import { hasDebugToolInNodes } from '@fastgpt/global/core/app/utils';
import {
  assertNodesTeamSecretAccess,
  type TeamSecretInspectableNode
} from '@fastgpt/service/core/plugin/secret/nodeGuard';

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
      isPublish,
      versionName,
      autoSave,
      returnWorkflow,
      sourceVersionId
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
      ? normalizeAppWorkflowForWrite({ nodes, edges, chatConfig, referenceSnapshots }, app.type)
      : migrateWorkflowToCurrent({ nodes, edges, chatConfig, referenceSnapshots });
  assertWorkflowDocumentStructure(normalizedWorkflow);
  if (isPublish && hasDebugToolInNodes(normalizedWorkflow.nodes)) {
    return Promise.reject(i18nT('app:publish_remove_debug_tool_tip'));
  }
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
    teamId,
    tmbId
  });
  const { resources: extracted, unresolvedToolCandidates } =
    await inspectAppResourcesWithToolModels({
      nodes: normalizedWorkflow.nodes,
      chatConfig: normalizedWorkflow.chatConfig,
      teamId,
      tmbId,
      isRoot,
      modelHandle,
      authorizedIds,
      // 草稿自动保存与非发布保存不阻断已下架普通工具或短暂不可用的插件详情；正式发布必须强校验以保留原发布版本。
      onToolDetailError: isPublish ? 'throw' : 'ignore',
      normalizeToolModelConfig: true
    });

  /** 事务重试时读取同一草稿供快照继承和资源鉴权；显式空数组仍表示清除快照。 */
  const resolveSaveMetadata = async (tx: DbSession) => {
    const draftVersion = await getAppDraftVersion(appId, tx);
    await assertNodesTeamSecretAccess({
      nodes: normalizedWorkflow.nodes,
      previousNodes: draftVersion?.nodes as TeamSecretInspectableNode[] | undefined,
      teamId,
      tmbId
    });
    const compactedSnapshots = compactWorkflowReferenceSnapshots({
      ...normalizedWorkflow,
      referenceSnapshots:
        referenceSnapshots === undefined
          ? (draftVersion?.referenceSnapshots ?? [])
          : normalizedWorkflow.referenceSnapshots
    });
    const resources = await resolveAppResourcesByPermission({
      appId,
      extracted,
      unresolvedToolCandidates,
      tmbId,
      teamId,
      isRoot,
      blockOnUnauthorized: !autoSave && !!isPublish,
      modelHandle,
      tx,
      draftVersion
    });
    const chatConfigToPersist = await resolveChatConfigTtsForSave({
      appId,
      publishedVersionId: app.publishedVersionId,
      sourceVersionId,
      draftVersion,
      nextChatConfig: normalizedWorkflow.chatConfig,
      tx
    });
    return {
      referenceSnapshots: compactedSnapshots,
      resources,
      chatConfig: chatConfigToPersist
    };
  };

  /** 从本次写入的快照构造回执，始终返回最新 versionId 供客户端推进来源基线；仅在 returnWorkflow 时补全工作流详情。 */
  const createSaveResponse = async (
    savedVersion: AppVersionWorkflowInput | undefined
  ): Promise<PublishAppResponseType> => {
    if (!savedVersion) return;
    const versionId = String(savedVersion._id);
    if (!returnWorkflow) {
      return PublishAppResponseSchema.parse({ versionId });
    }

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
    return PublishAppResponseSchema.parse({ versionId, workflow });
  };

  if (autoSave) {
    const savedVersion = await runInTransaction(
      async (tx) => {
        const metadata = await resolveSaveMetadata(tx);
        const version = await injectRepo(AppVersionRepoToken).upsertAutoSave({
          data: {
            tmbId,
            appId,
            nodes: normalizedWorkflow.nodes,
            edges: normalizedWorkflow.edges,
            versionName: i18nT('app:auto_save'),
            time: new Date(),
            ...metadata
          },
          tx
        });

        const updated = await injectRepo(AppRepoToken).touchUpdateTimeById({
          id: appId,
          updateTime: new Date(),
          tx
        });
        if (!updated) throw AppErrEnum.unExist;
        return version;
      },
      {
        repos: [AppRepoToken, AppVersionRepoToken, DatasetRepoToken, AgentSkillRepoToken],
        timeoutScope: 'commit'
      }
    );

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

  const savedVersion = await runInTransaction(
    async (tx) => {
      const metadata = await resolveSaveMetadata(tx);
      if (isPublish) {
        await assertAppDatasetIndexModelsAvailable({
          resources: metadata.resources,
          teamId,
          modelHandle,
          authorizedIds,
          tx
        });
      }

      // create version histories
      const version = await injectRepo(AppVersionRepoToken).create({
        data: {
          appId,
          nodes: normalizedWorkflow.nodes,
          edges: normalizedWorkflow.edges,
          isPublish,
          versionName,
          tmbId,
          ...metadata
        },
        tx
      });

      // update app
      const scheduledConfig = normalizedWorkflow.chatConfig.scheduledTriggerConfig;
      const hasScheduledTrigger = Boolean(isPublish && scheduledConfig?.cronString);
      const modelIssues = isPublish
        ? await computeCurrentAppModelIssues({
            teamId,
            resources: metadata.resources,
            lookup: createReferenceModelLookup(modelHandle.getAllModels()),
            tx
          })
        : undefined;
      const updated = await injectRepo(AppRepoToken).updatePublishedVersionOnPublish({
        modelIssues,
        id: appId,
        updateTime: new Date(),
        version: 'v2',
        ...(isPublish ? { publishedVersionId: version._id } : {}),
        ...(hasScheduledTrigger && scheduledConfig
          ? {
              scheduledTriggerConfig: scheduledConfig,
              scheduledTriggerNextTime: getNextTimeByCronStringAndTimezone(scheduledConfig)
            }
          : {}),
        ...(isPublish && !scheduledConfig?.cronString ? { clearScheduledTrigger: true } : {}),
        nodeVersionId: version._id,
        tx
      });
      if (!updated) throw AppErrEnum.unExist;
      return version;
    },
    {
      repos: [AppRepoToken, AppVersionRepoToken, DatasetRepoToken, AgentSkillRepoToken],
      timeoutScope: 'commit'
    }
  );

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
