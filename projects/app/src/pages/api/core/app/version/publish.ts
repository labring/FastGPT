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
  getAppDraftWorkflow,
  normalizeAppVersionWorkflow,
  normalizeAppWorkflow,
  type AppVersionWorkflowInput
} from '@fastgpt/service/core/app/version/controller';
import { hydrateWorkflowNodeSecrets } from '@fastgpt/service/core/app/tool/secretBinding';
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
  await hydrateWorkflowNodeSecrets({
    nodes: normalizedWorkflow.nodes,
    loadPreviousNodes: async () => (await getAppDraftWorkflow(app._id, app)).nodes,
    loadFallbackNodeSets: async () => {
      const appVersionRepo = injectRepo(AppVersionRepoToken);
      const { list } = await appVersionRepo.findPageByAppId({
        appId: String(app._id),
        offset: 0,
        limit: 50
      });
      if (list.length === 0) return [];
      const rows = await appVersionRepo.findNodesByIds({
        ids: list.map((item) => item._id)
      });
      const nodesById = new Map(rows.map((row) => [String(row._id), row.nodes]));
      return list.flatMap((item) => {
        const versionNodes = nodesById.get(String(item._id));
        if (!versionNodes) return [];
        const { nodes: normalizedNodes } =
          app.type === AppTypeEnum.mcpToolSet || app.type === AppTypeEnum.httpToolSet
            ? normalizeAppWorkflow({ nodes: versionNodes, edges: [] }, app.type)
            : migrateWorkflowToCurrent({ nodes: versionNodes, edges: [] });
        return [normalizedNodes];
      });
    },
    onUnmatchedCipher: 'reject'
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
      modelHandle,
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
    return { referenceSnapshots: compactedSnapshots, resources };
  };

  /** 从本次写入的快照构造回执，避免重读最新草稿时将其他成员的并发保存纳入同步基线。 */
  const createSaveResponse = async (
    savedVersion: AppVersionWorkflowInput | undefined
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
    const savedVersion = await runInTransaction(
      async (tx) => {
        const metadata = await resolveSaveMetadata(tx);
        const version = await injectRepo(AppVersionRepoToken).upsertAutoSave({
          data: {
            tmbId,
            appId,
            nodes: normalizedWorkflow.nodes,
            edges: normalizedWorkflow.edges,
            chatConfig: normalizedWorkflow.chatConfig,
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
        return returnWorkflow ? version : undefined;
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
          chatConfig: normalizedWorkflow.chatConfig,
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
      return returnWorkflow ? version : undefined;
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
