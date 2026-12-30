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
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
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
import {
  assertPublishScheduledTasks,
  getScheduledTaskClientItems,
  hasEffectivePublishedScheduledTasks,
  parseScheduledTasksPayload,
  resolveLegacyTriggerHandover,
  resolveVersionScheduledTasks
} from '@/service/core/app/scheduledTask';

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
      sourceVersionId,
      scheduledTasks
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
  const {
    resources: extracted,
    unresolvedToolCandidates,
    autoRerankModelId
  } = await inspectAppResourcesWithToolModels({
    nodes: normalizedWorkflow.nodes,
    chatConfig: normalizedWorkflow.chatConfig,
    teamId,
    tmbId,
    modelHandle,
    // 草稿自动保存与非发布保存不阻断已下架普通工具或短暂不可用的插件详情；正式发布必须强校验以保留原发布版本。
    onToolDetailError: isPublish ? 'throw' : 'ignore',
    normalizeToolModelConfig: true,
    // 正式发布时静态绑定跨 Embedding 知识库且未显式开启重排的节点/工具必须具备全局默认重排模型。
    requireAutoRerank: !autoSave && !!isPublish
  });

  // App / AppVersion / Dataset（引用技能时含 AgentSkill）及正式发布声明的 AIModel 仓储均已适配 OceanBase；
  // ScheduledTask 行按版本随保存/发布同事务整体替换；通过 withMongoCommitTimeout 统一生成事务选项
  // （Mongo 保留 commit 超时，OceanBase 省略）。
  const hasSkillReference = extracted.some((resource) => resource.type === 'skill');
  const saveTxRepos = [
    AppRepoToken,
    AppVersionRepoToken,
    DatasetRepoToken,
    ScheduledTaskRepoToken,
    ...(hasSkillReference ? [AgentSkillRepoToken] : [])
  ];

  // 客户端 ID 唯一性与数量上限（字段形状已由 body schema 校验）。
  if (scheduledTasks !== undefined) {
    parseScheduledTasksPayload(scheduledTasks);
  }

  /** 事务重试时读取同一草稿供快照继承和资源鉴权；显式空数组仍表示清除快照。 */
  const resolveSaveMetadata = async (tx: DbSession) => {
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
      autoRerankModelId,
      tmbId,
      teamId,
      isRoot,
      blockOnUnauthorized: isPublish,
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
    const scheduledTasksOfVersion = await getScheduledTaskClientItems({
      appId,
      versionId: String(savedVersion._id)
    });
    return PublishAppResponseSchema.parse({
      versionId,
      workflow: { ...workflow, scheduledTasks: scheduledTasksOfVersion }
    });
  };

  if (autoSave) {
    const savedVersion = await runInTransaction(async (tx) => {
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

      // 定时任务跟随版本记录写入（继承顺序见 resolveVersionScheduledTasks）。
      const versionTasks = await resolveVersionScheduledTasks({
        appId,
        scheduledTasks,
        sourceVersionId,
        tx
      });
      await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
        appId,
        teamId,
        versionId: String(version._id),
        tasks: versionTasks,
        tx
      });

      const updated = await injectRepo(AppRepoToken).touchUpdateTimeById({
        id: appId,
        updateTime: new Date(),
        tx
      });
      if (!updated) throw AppErrEnum.unExist;
      return version;
    }, withMongoCommitTimeout(saveTxRepos));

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

      // 定时任务继承决策在写版本记录前完成；发布时启用任务必须通过完整语义校验（错误命名任务与字段）。
      const versionTasks = await resolveVersionScheduledTasks({
        appId,
        scheduledTasks,
        sourceVersionId,
        tx
      });
      if (isPublish) {
        assertPublishScheduledTasks(versionTasks);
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
      // 旧的应用级单定时器（scheduleTrigger）与新版任务并存时，同一条规则会被两条调度路径重复触发。
      // 权威来源统一为新版任务：旧单定时器只在「本次提交仍带旧配置、且新版任务尚未接管该应用」
      // 时继续生效——未迁移的纯旧应用保留存量调度（哪怕它只有未发布的草稿任务），直到迁移把旧
      // 配置转成任务行为止；新版任务一旦接管，或本次发布带出启用任务，旧单定时器一律清除，
      // 已清除的旧配置也不会被 chatConfig 里残留的旧值复活。
      const legacyHandover = resolveLegacyTriggerHandover({
        isPublish,
        legacyConfigExists: Boolean(app.scheduledTriggerConfig?.cronString),
        legacyConfigInRequest: Boolean(scheduledConfig?.cronString),
        newTaskSystemEffective:
          (await hasEffectivePublishedScheduledTasks({
            appId,
            publishedVersionId: app.publishedVersionId,
            tx
          })) || versionTasks.some((task) => task.enabled)
      });
      const hasScheduledTrigger = Boolean(
        legacyHandover.useLegacyTrigger && scheduledConfig?.cronString
      );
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
        ...(legacyHandover.clearLegacyTrigger ? { clearScheduledTrigger: true } : {}),
        nodeVersionId: version._id,
        tx
      });
      if (!updated) throw AppErrEnum.unExist;

      // 定时任务写入新版本记录；发布成功后同事务按发布语义生效（其余版本退回未发布）。
      const scheduledTaskRepo = injectRepo(ScheduledTaskRepoToken);
      await scheduledTaskRepo.replaceByVersion({
        appId,
        teamId,
        versionId: String(version._id),
        tasks: versionTasks,
        tx
      });
      if (isPublish) {
        await scheduledTaskRepo.markVersionPublished({
          appId,
          versionId: String(version._id),
          now: new Date(),
          tx
        });
      }
      return version;
    },
    // isPublish 会在事务内调用 computeCurrentAppModelIssues → AIModelRepoToken.listDeletedSummaries，
    // 必须静态声明 AIModelRepoToken，防止后续 Dataset/AgentSkill 切入 OB 后在事务中途撞方言不匹配（DAL I3）。
    withMongoCommitTimeout(isPublish ? [...saveTxRepos, AIModelRepoToken] : saveTxRepos)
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
