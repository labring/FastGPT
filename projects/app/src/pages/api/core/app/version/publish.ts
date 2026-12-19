import { NextAPI } from '@/service/middleware/entry';
import { computeCurrentAppModelIssues } from '@/service/core/ai/model/references/issueWrites';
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
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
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
import { prepareWorkflowPublication } from '@/global/core/workflow/publish';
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
      isPublish: requestedPublish,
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

  // 仅在工作流实际引用技能时才声明 AgentSkillRepoToken（混合模式下引用技能仍 fail-closed，无技能普通应用可正常走 Mongo 事务）。
  const hasSkillReference = extracted.some((resource) => resource.type === 'skill');
  const saveTxRepos = hasSkillReference
    ? [AppRepoToken, AppVersionRepoToken, DatasetRepoToken, AgentSkillRepoToken]
    : [AppRepoToken, AppVersionRepoToken, DatasetRepoToken];

  /** 事务重试时读取同一草稿供快照继承和资源鉴权；显式空数组仍表示清除快照。 */
  const resolveSaveMetadata = async (tx: DbSession) => {
    if (!hasSkillReference && extracted.some((resource) => resource.type === 'skill')) {
      throw new DbConfigurationError(
        'Cannot validate skill resources without declaring AgentSkillRepoToken in transaction repos'
      );
    }
    const draftVersion = await getAppDraftVersion(appId, tx);
    await assertNodesTeamSecretAccess({
      nodes: normalizedWorkflow.nodes,
      previousNodes: draftVersion?.nodes as TeamSecretInspectableNode[] | undefined,
      teamId,
      tmbId
    });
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
      tx,
      draftVersion
    });
    if (!hasSkillReference && resources.some((resource) => resource.type === 'skill')) {
      throw new DbConfigurationError(
        'Unexpected skill resource resolved without declaring AgentSkillRepoToken in transaction repos'
      );
    }
    const chatConfigToPersist = await resolveChatConfigTtsForSave({
      appId,
      publishedVersionId: app.publishedVersionId,
      sourceVersionId,
      draftVersion,
      nextChatConfig: normalizedWorkflow.chatConfig,
      tx
    });
    return {
      nodes: workflow.nodes,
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
        repos: saveTxRepos,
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
      repos: saveTxRepos,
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
