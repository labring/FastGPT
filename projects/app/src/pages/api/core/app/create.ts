import { prepareWorkflowPublication } from '@/global/core/workflow/publish';
import { NextAPI } from '@/service/middleware/entry';
import { computeCurrentAppModelIssues } from '@/service/core/ai/model/references/issueWrites';
import { createReferenceModelLookup } from '@fastgpt/service/core/ai/model/issue';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { AppFolderTypeList, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppResourcesType, AppSchemaType } from '@fastgpt/global/core/app/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import { compactWorkflowReferenceSnapshots } from '@fastgpt/global/common/workflow/editor/runtime/documentRules';
import { formatModels } from '@fastgpt/global/common/workflow/model/format';
import {
  CreateAppRequestBodySchema,
  CreateAppResponseSchema,
  type CreateAppBodyType
} from '@fastgpt/global/openapi/core/app/common/api';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { type ApiRequestProps } from '@fastgpt/next/type';
import {
  copyLegacyMongoAvatar,
  prepareS3AvatarCopy
} from '@fastgpt/service/common/file/image/controller';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { getS3AvatarSource, S3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import {
  beforeUpdateAppFormat,
  resolveOptionalAppParentId,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/app/controller';
import { extractAppResourcesWithToolModels } from '@fastgpt/service/core/app/resource/service';
import { getAppResourceModelIds } from '@fastgpt/service/core/app/resource/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { isPluginSystemTemplate } from '@fastgpt/service/core/app/templates/service';
import {
  getAppDraftVersion,
  normalizeAppWorkflowForWrite,
  preserveUnknownPersistedTtsConfig
} from '@fastgpt/service/core/app/version/controller';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { filterAuthorizedAppResources } from '@fastgpt/service/support/permission/app/resource';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import {
  checkTeamAppTypeLimit,
  getAppQuotaResource,
  withTeamResourceQuotaLock
} from '@fastgpt/service/support/permission/teamLimit';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier,
  type MemberWriteBarrierCheckMode
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { getFolderAncestorIdsFromParentId } from '@fastgpt/service/common/parentFolder/ancestorIds';
import { getAppFolderTree, validateParentFolderType } from '@fastgpt/service/core/app/folderTree';

import { checkCreateResourceParent } from '@fastgpt/service/common/parentFolder/depth';
import { assertNodesTeamSecretAccess } from '@fastgpt/service/core/plugin/secret/nodeGuard';
import { hydrateClientWorkflowSecrets } from '@fastgpt/service/core/app/tool/secretConfig';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps<CreateAppBodyType>) {
  const { body } = parseApiInput({
    req,
    bodySchema: CreateAppRequestBodySchema
  });
  const {
    parentId,
    name,
    avatar,
    intro,
    type,
    nodes,
    edges,
    chatConfig,
    referenceSnapshots,
    templateId,
    utmParams,
    inheritPermission
  } = body;

  // 凭证校验
  const { teamId, tmbId, isRoot, authType } = parentId
    ? await authApp({
        req,
        appId: parentId,
        authToken: true,
        authApiKey: true,
        per: WritePermissionVal
      })
    : await authUserPer({
        req,
        authToken: true,
        authApiKey: true,
        per: TeamAppCreatePermissionVal
      });

  const tmb = await injectRepo(TeamMemberRepoToken).findUserIdById({ id: String(tmbId) });
  const creatorUser = tmb
    ? await injectRepo(UserRepoToken).findUsernameById({ id: tmb.userId })
    : null;

  // 客户端新建边界先拒绝原始密文并清理无效脱敏占位；服务端内部 copy/transition 不经由此 HTTP 入口。
  const clientWorkflow = AppFolderTypeList.includes(type)
    ? undefined
    : (() => {
        const normalized = normalizeAppWorkflowForWrite(
          {
            nodes: nodes ?? [],
            edges: edges ?? [],
            chatConfig,
            referenceSnapshots
          },
          type
        );
        hydrateClientWorkflowSecrets({
          nodes: normalized.nodes,
          chatConfig: normalized.chatConfig
        });
        return normalized;
      })();

  // 创建app
  const appId = await onCreateApp({
    parentId,
    name,
    avatar: avatar ?? undefined,
    intro: intro ?? undefined,
    type,
    nodes: clientWorkflow ? clientWorkflow.nodes : nodes,
    edges: clientWorkflow ? clientWorkflow.edges : edges,
    chatConfig: clientWorkflow ? clientWorkflow.chatConfig : chatConfig,
    referenceSnapshots: clientWorkflow ? clientWorkflow.referenceSnapshots : referenceSnapshots,
    teamId,
    tmbId,
    userAvatar: undefined,
    username: creatorUser?.username,
    templateId,
    inheritPermission,
    isRoot,
    memberWriteCheckMode: resolveMemberWriteCheckModeFromAuthType(authType)
  });

  pushTrack.createApp({
    type,
    teamId,
    tmbId,
    appId,
    ...utmParams
  });

  return CreateAppResponseSchema.parse(appId);
}

export default NextAPI(handler);
export const config = {
  api: {
    bodyParser: {
      sizeLimit: '5mb'
    }
  }
};

/**
 * 将创建、复制或转换传入的工作流统一迁移为当前 canonical 结构，
 * 按应用类型保留源工具集 App 的完整根配置，再按团队模型目录与操作人可用模型完成 fallback 及敏感字段处理。
 */
const formatAppWorkflowForSave = async ({
  nodes,
  previousNodes,
  edges,
  chatConfig,
  referenceSnapshots,
  teamId,
  tmbId,
  isRoot,
  appType
}: {
  appType?: AppTypeEnum;
  nodes?: unknown[];
  previousNodes?: AppVersionSchemaType['nodes'];
  edges?: AppVersionSchemaType['edges'];
  chatConfig?: AppVersionSchemaType['chatConfig'];
  referenceSnapshots?: AppVersionSchemaType['referenceSnapshots'];
  teamId: string;
  tmbId: string;
  isRoot?: boolean;
}) => {
  const workflow = normalizeAppWorkflowForWrite(
    {
      nodes: nodes ?? [],
      edges: edges ?? [],
      chatConfig,
      referenceSnapshots
    },
    appType
  );
  assertWorkflowDocumentStructure(workflow);
  const modelHandle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor: { teamId, tmbId, isRoot: Boolean(isRoot) },
    handle: modelHandle
  });
  formatModels({
    nodes: workflow.nodes,
    chatConfig: workflow.chatConfig,
    models: modelHandle.getActiveModels(),
    defaultModelIds: modelHandle.getDefaultModelIds(authorizedIds),
    modelReferencePolicy: 'fallback'
  });
  await beforeUpdateAppFormat({
    nodes: workflow.nodes,
    chatConfig: workflow.chatConfig,
    teamId,
    tmbId
  });
  await assertNodesTeamSecretAccess({
    nodes: workflow.nodes,
    previousNodes,
    teamId,
    tmbId
  });
  workflow.referenceSnapshots = compactWorkflowReferenceSnapshots(workflow);

  return { workflow, modelHandle };
};

/**
 * 新建应用及初始版本、默认协作者。所有新增入口（含复制、转换新建与工具集创建）统一由此处
 * 校验父链/目录深度，并在独立配额锁内拥有完整的 Mongo 事务与提交后副作用生命周期；原地转换不走此入口。
 */
export const onCreateApp = async ({
  parentId,
  name,
  intro,
  avatar,
  type,
  nodes,
  storageNodes,
  edges,
  chatConfig,
  referenceSnapshots,
  teamId,
  tmbId,
  pluginData,
  templateId,
  inheritPermission,
  isRoot,
  copyAvatar = false,
  memberWriteCheckMode = 'active'
}: {
  parentId?: ParentIdType;
  name?: string;
  avatar?: string;
  type: AppTypeEnum;
  nodes?: unknown[];
  storageNodes?: AppVersionSchemaType['nodes'];
  edges?: AppVersionSchemaType['edges'];
  chatConfig?: AppVersionSchemaType['chatConfig'];
  referenceSnapshots?: AppVersionSchemaType['referenceSnapshots'];
  intro?: string;
  teamId: string;
  tmbId: string;
  pluginData?: AppSchemaType['pluginData'];
  username?: string;
  userAvatar?: string;
  templateId?: string;
  inheritPermission?: boolean;
  isRoot?: boolean;
  /** 为复制/转换新建复用源头像时开启：S3 头像锁外带 TTL 预拷，旧版 Mongo 头像留在事务内拷贝。 */
  copyAvatar?: boolean;
  memberWriteCheckMode?: MemberWriteBarrierCheckMode;
}) => {
  const quotaResource = getAppQuotaResource(type);
  const isFolder = quotaResource === 'appFolder';
  const appCheckType = isFolder ? 'folder' : quotaResource;

  const appRepo = injectRepo(AppRepoToken);

  // 普通应用与工具分属两棵目录树，父文件夹类型必须是同一棵树内的文件夹。
  await validateParentFolderType({ parentId, childType: type });

  const folderTree = getAppFolderTree(type);
  await checkCreateResourceParent({
    parentId,
    findResource: (id) => appRepo.findFolderStructureNode({ id: String(id), teamId }),
    isFolder,
    isFolderType: (parentType) =>
      AppFolderTypeList.includes(parentType as AppTypeEnum) &&
      (!folderTree || getAppFolderTree(parentType) === folderTree)
  });

  // 文件夹不创建版本记录，跳过工作流迁移、模型目录读取与资源权限过滤。
  const preparedVersion = isFolder
    ? undefined
    : await (async () => {
        const { workflow, modelHandle } = await formatAppWorkflowForSave({
          appType: type,
          nodes,
          edges,
          chatConfig,
          referenceSnapshots,
          teamId,
          tmbId,
          isRoot
        });
        // 新建、导入或复制应用时，仅将操作人有权限读取的资源写入初始快照，无权限或不存在的资源不阻断创建。
        const resources = await filterAuthorizedAppResources({
          resources: await extractAppResourcesWithToolModels({
            nodes: workflow.nodes,
            chatConfig: workflow.chatConfig,
            teamId,
            tmbId,
            modelHandle,
            onToolDetailError: 'ignore',
            normalizeToolModelConfig: true
          }),
          tmbId,
          teamId,
          isRoot,
          modelHandle
        });
        // 空白画布及不完整的导入保留为可编辑草稿，不生成线上版本。
        const isPublish = !prepareWorkflowPublication(workflow, type);
        return { workflow, resources, modelHandle, isPublish };
      })();

  const templateAvatar =
    templateId && !isPluginSystemTemplate(templateId)
      ? (await injectRepo(AppTemplateRepoToken).findMetaByTemplateId({ templateId }))?.avatar
      : undefined;
  const sourceAvatar = templateAvatar || avatar;

  // 仅当实际选用商业模板头像或调用方显式要求 copyAvatar 时才执行头像复制；
  // 商业模板未配置头像时直接沿用请求入参 avatar，不额外复制。
  const shouldCopyAvatar = Boolean(sourceAvatar && (copyAvatar || templateAvatar));

  // 在 prepareS3AvatarCopy（物理复制 S3 + 写 s3_ttls）之前推导事务仓储集合并预检方言，
  // 防止混合模式拒绝事务前已泄漏 S3 副本与 TTL 记录。
  const isManagedS3Avatar = Boolean(S3AvatarSource.extractManagedKey(sourceAvatar));
  const maybeCopyLegacyAvatar = (() => {
    if (!shouldCopyAvatar || !sourceAvatar || isManagedS3Avatar) return false;
    const segments = sourceAvatar.split('/');
    const filename = segments[segments.length - 1];
    const imageId = filename?.split('.')[0];
    return Boolean(imageId && isValidEntityId(imageId));
  })();
  const modelLookup = preparedVersion
    ? createReferenceModelLookup(preparedVersion.modelHandle.getAllModels())
    : undefined;
  const needsMissingModelLookup =
    preparedVersion !== undefined &&
    modelLookup !== undefined &&
    getAppResourceModelIds(preparedVersion.resources).some((id) => !modelLookup.byId.has(id));
  const repos: DialectAwareRepoToken[] = [
    TeamMemberRepoToken,
    AppRepoToken,
    ResourcePermissionRepoToken,
    ...(preparedVersion ? [AppVersionRepoToken] : []),
    ...(needsMissingModelLookup ? [AIModelRepoToken] : []),
    ...(maybeCopyLegacyAvatar ? [ImageRepoToken] : []),
    ...(isManagedS3Avatar ? [S3TtlRepoToken] : [])
  ];
  resolveTransactionDialect(repos);

  // S3 头像在配额锁与事务外带 24h TTL 拷贝（失败/回滚由 TTL 回收，不拉长锁与事务）；
  // 旧版 Mongo 图片记录无 TTL，延后到落库事务内拷贝以随应用记录原子提交或回滚。
  const preparedAvatar =
    shouldCopyAvatar && sourceAvatar
      ? await prepareS3AvatarCopy({
          teamId,
          imageUrl: sourceAvatar,
          temporary: true
        })
      : sourceAvatar;

  // 锁顺序严格固定为：成员写屏障 → 配额锁 → DB 事务；屏障不包住上方模型查询与 S3 预拷。
  const { app, resolvedAvatar } = await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      withTeamResourceQuotaLock({ teamId, resource: quotaResource }, async (lease) => {
        // 配额属于新增资源的约束，放在共享入口并在配额锁内与落库事务串行执行。
        await checkTeamAppTypeLimit({
          teamId,
          appCheckType
        });

        return runInTransaction(
          async (tx) => {
            await assertActiveMemberInTx({
              teamId,
              tmbId,
              tx,
              mode: memberWriteCheckMode
            });

            const ancestorIds = isFolder
              ? await getFolderAncestorIdsFromParentId({
                  parentId: parentId ? String(parentId) : null,
                  findFolder: (id) =>
                    appRepo.findFolderParentLink({
                      id: String(id),
                      teamId,
                      type,
                      tx
                    })
                })
              : undefined;

            const finalAvatar =
              shouldCopyAvatar && preparedAvatar
                ? await copyLegacyMongoAvatar({
                    teamId,
                    imageUrl: preparedAvatar,
                    tx
                  })
                : preparedAvatar;

            const createdApp = await appRepo.create({
              data: {
                parentId: resolveOptionalAppParentId(parentId),
                ...(ancestorIds ? { ancestorIds } : {}),
                avatar: finalAvatar ?? undefined,
                name: name ?? '',
                intro: intro ?? undefined,
                teamId,
                tmbId,
                type,
                version: 'v2',
                pluginData,
                templateId,
                inheritPermission: inheritPermission ?? true
              },
              tx
            });

            const appId = String(createdApp._id);

            if (preparedVersion && modelLookup) {
              const modelIssues = await computeCurrentAppModelIssues({
                teamId,
                resources: preparedVersion.resources,
                lookup: modelLookup,
                tx
              });
              const version = await injectRepo(AppVersionRepoToken).create({
                data: {
                  tmbId,
                  appId,
                  nodes: storageNodes ?? preparedVersion.workflow.nodes,
                  edges: preparedVersion.workflow.edges,
                  chatConfig: preparedVersion.workflow.chatConfig,
                  referenceSnapshots: preparedVersion.workflow.referenceSnapshots,
                  versionName: name,
                  isPublish: preparedVersion.isPublish,
                  resources: preparedVersion.resources
                },
                tx
              });
              if (preparedVersion.isPublish)
                await appRepo.updatePublishedVersionAndNodeVersion({
                  id: appId,
                  versionId: version._id,
                  modelIssues,
                  tx
                });
            }

            await createResourceDefaultCollaborators({
              resource: createdApp,
              resourceType: PerResourceTypeEnum.app,
              tmbId,
              tx
            });

            await getS3AvatarSource().refreshAvatar(finalAvatar, undefined, tx);
            await barrier.verifyValid();
            lease.assertValid();

            return { app: createdApp, resolvedAvatar: finalAvatar };
          },
          { repos }
        );
      })
  });

  const appId = String(app._id);

  updateParentFoldersUpdateTime({
    parentId
  });

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_APP,
      resources: [
        buildAppAuditResource({ _id: appId, name, avatar: resolvedAvatar, type: app.type })
      ],
      params: {
        appName: name!,
        appType: getI18nAppType(type!)
      }
    });
  })();

  return appId;
};

/**
 * 将已有应用转换为 workflow 时写入其 workflow 数据。
 *
 * 该入口只服务 Transition 的 createNew=false 分支：源 workflow 可能是历史数据，写入前统一
 * 产出 canonical 数据并格式化敏感字段。resources 直接复用当前最新 Version 的权限快照，不按
 * 转化操作者重新校验或过滤。调用方必须传入同一事务的 tx，普通更新接口不复用。
 */
export const onUpdateAppWorkflow = async ({
  appId,
  nodes,
  previousNodes,
  edges,
  chatConfig,
  referenceSnapshots,
  resources,
  teamId,
  tmbId,
  isRoot,
  tx
}: {
  appId: string;
  nodes?: AppVersionSchemaType['nodes'];
  previousNodes?: AppVersionSchemaType['nodes'];
  edges?: AppVersionSchemaType['edges'];
  chatConfig?: AppVersionSchemaType['chatConfig'];
  referenceSnapshots?: AppVersionSchemaType['referenceSnapshots'];
  resources: AppResourcesType;
  teamId: string;
  tmbId: string;
  isRoot?: boolean;
  tx?: DbSession;
}) => {
  const { workflow } = await formatAppWorkflowForSave({
    nodes,
    previousNodes,
    edges,
    chatConfig,
    referenceSnapshots,
    teamId,
    tmbId,
    isRoot
  });

  const previousVersion = await getAppDraftVersion(appId, tx);
  const persistedChatConfig = preserveUnknownPersistedTtsConfig({
    previousVersion,
    nextChatConfig: workflow.chatConfig
  });

  await injectRepo(AppVersionRepoToken).upsertAutoSave({
    data: {
      tmbId,
      appId,
      nodes: workflow.nodes,
      edges: workflow.edges,
      chatConfig: persistedChatConfig,
      referenceSnapshots: workflow.referenceSnapshots,
      time: new Date(),
      resources
    },
    tx
  });

  return injectRepo(AppRepoToken).updateTypeById({
    id: appId,
    type: AppTypeEnum.workflow,
    tx
  });
};
