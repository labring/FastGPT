import pLimit from 'p-limit';
import { isValidEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import type { AppChatConfigType, AppEntityType } from '@fastgpt/global/core/app/type';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import {
  AppFieldNames,
  type AppDTO,
  type AppDeleteNodeDTO,
  type AppField,
  type AppListParentScope,
  type AppOwnerRefDTO,
  type AppPartialDTO,
  type AppReferenceSourceNodeDTO
} from '@fastgpt/dal/db/repos/app/repo.type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { isSystemOrCommercialToolId } from '@fastgpt/global/core/app/tool/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { StoreSecretValueTypeSchema } from '@fastgpt/global/common/secret/type';
import { HttpToolSetRuntimeConfigSchema } from '@fastgpt/global/core/workflow/type/node';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { getClientToolPreviewNode } from './tool/utils/client';
import {
  formatChatConfigSecrets,
  formatToolConfigHeaderSecrets,
  formatToolInputSecrets,
  getAgentToolPreviewKey
} from './tool/secretConfig';
import { storeSecretValue } from '../../common/secret/utils';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import { removeEvaluationJob } from './evaluation/mq';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { chatInputGuideService } from '../chat/inputGuide/service';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { removeImageByPath } from '../../common/file/image/controller';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { appLogKeysService } from './logs/logKeysService';
import { appRegistrationService } from '../../support/appRegistration/service';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { AppRecordRepoToken } from '@fastgpt/dal/db/repos/appRecord/repo';
import { appRecordService } from './record/service';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../../common/logger';
import { deleteAppSandboxes } from '../ai/sandbox/interface/resource/sourceCleanup';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import {
  StoredSelectedAgentSkillItemTypeSchema,
  type AppFormEditFormType
} from '@fastgpt/global/core/app/formEdit/type';
import { parseApiInput } from '../../common/zod/requestParseError';
import z from 'zod';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import {
  normalizeDatasetIdList,
  normalizeDatasetSelectValue
} from '@fastgpt/global/common/workflow/input';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { deleteChatResourcesBySource } from '../chat/delete';
import { MAX_SYNC_DELETE_AFFECTED_ROWS, SyncDeleteLimitExceededError } from './syncDeleteLimit';

const logger = getLogger(LogCategories.MODULE.APP.FOLDER);
const EVALUATION_JOB_REMOVE_CONCURRENCY = 10;

export type AgentToolPreviewFormatSchema = {
  flowNodeType: FlowNodeTypeEnum;
  inputs: Awaited<ReturnType<typeof getClientToolPreviewNode>>['inputs'];
};

const formatDatasetSelectValue = (value: unknown) => {
  return normalizeDatasetSelectValue(value).map(({ datasetId }) => ({ datasetId }));
};

const formatToolDatasetSelectValue = (value: unknown) => {
  return normalizeDatasetIdList(value).map((datasetId) => ({ datasetId }));
};

/**
 * 预处理工作流节点中的非凭据字段（知识库、Skill）并拉取 Agent 子工具预览定义。
 * 该步骤包含外部工具查询，应在事务外执行；返回的子工具定义供事务内纯函数完成凭据加密。
 */
export const prepareAppWorkflowFormat = async ({
  nodes,
  teamId,
  tmbId
}: {
  nodes?: StoreNodeItemType[];
  teamId?: string;
  tmbId?: string;
}): Promise<Map<string, AgentToolPreviewFormatSchema>> => {
  const agentToolPreviews = new Map<string, AgentToolPreviewFormatSchema>();
  if (!nodes) return agentToolPreviews;

  nodes.forEach((node) => {
    const isDatasetNode =
      node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode ||
      node.flowNodeType === FlowNodeTypeEnum.agent;

    node.inputs.forEach((input) => {
      if (nodeInputIsReference(input)) return;
      // 知识库
      if (isDatasetNode) {
        // Agent
        if (input.key === NodeInputKeyEnum.datasetSelectList) {
          input.value = formatDatasetSelectValue(input.value);
        }
        // workflow
        if (input.key === NodeInputKeyEnum.datasetParams) {
          const datasetParams = input.value as AppFormEditFormType['dataset'] | undefined;
          if (datasetParams?.datasets) {
            input.value = {
              ...datasetParams,
              datasets: formatDatasetSelectValue(datasetParams.datasets)
            };
          }
        }
      }

      // 工具节点的知识库选择入参仅持久化 datasetId，展示摘要由详情接口实时补全。
      if (
        node.flowNodeType === FlowNodeTypeEnum.tool &&
        getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.selectDataset &&
        input.value !== undefined &&
        input.value !== null
      ) {
        input.value = formatToolDatasetSelectValue(input.value);
      }

      // Skills
      if (input.key === NodeInputKeyEnum.skills && input.value !== undefined) {
        input.value = parseApiInput({
          req: { body: input.value },
          bodySchema: z.array(StoredSelectedAgentSkillItemTypeSchema)
        }).body;
      }
    });
  });

  await Promise.all(
    nodes.map(async (node) => {
      if (node.flowNodeType !== FlowNodeTypeEnum.agent) return;

      const selectedToolsInput = node.inputs.find(
        (input) => input.key === NodeInputKeyEnum.selectedTools
      );
      if (!selectedToolsInput || nodeInputIsReference(selectedToolsInput)) return;
      if (!Array.isArray(selectedToolsInput.value)) return;

      await Promise.all(
        selectedToolsInput.value.map(async (selectedTool: any, toolIndex: number) => {
          if (!selectedTool?.id || !selectedTool.config) return;

          try {
            const preview = await getClientToolPreviewNode({
              appId: selectedTool.id,
              versionId: selectedTool.version,
              source: selectedTool.source,
              lang: selectedTool.metadataLocale ?? 'en',
              teamId,
              ...(tmbId ? { tmbId } : {})
            });
            agentToolPreviews.set(getAgentToolPreviewKey(node.nodeId, toolIndex), {
              flowNodeType: preview.flowNodeType,
              inputs: preview.inputs
            });

            const inputMap = new Map(preview.inputs.map((input) => [input.key, input]));
            Object.keys(selectedTool.config).forEach((key) => {
              const input = inputMap.get(key);
              if (!input) return;
              if (
                getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.selectDataset &&
                selectedTool.config[key] !== undefined &&
                selectedTool.config[key] !== null
              ) {
                selectedTool.config[key] = formatToolDatasetSelectValue(selectedTool.config[key]);
              }
            });
          } catch {
            // 预览不可用时交由 formatAppWorkflowSecretsForStorage 对系统工具执行降级清理。
          }
        })
      );
    })
  );

  return agentToolPreviews;
};

/**
 * 纯同步加密工作流节点与 chatConfig 中的静态凭据；可安全在事务体内重放。
 */
export const formatAppWorkflowSecretsForStorage = ({
  nodes,
  chatConfig,
  agentToolPreviews
}: {
  nodes?: StoreNodeItemType[];
  chatConfig?: AppChatConfigType;
  agentToolPreviews?: ReadonlyMap<string, AgentToolPreviewFormatSchema>;
}) => {
  formatChatConfigSecrets(chatConfig);
  if (!nodes) return;

  nodes.forEach((node) => {
    const mcpToolSet = node.toolConfig?.mcpToolSet;
    if (
      mcpToolSet &&
      'url' in mcpToolSet &&
      mcpToolSet.headerSecret !== null &&
      mcpToolSet.headerSecret !== undefined
    ) {
      mcpToolSet.headerSecret = storeSecretValue(mcpToolSet.headerSecret);
    }
    const httpToolSet = node.toolConfig?.httpToolSet;
    if (httpToolSet && !('toolId' in httpToolSet)) {
      const headerSecret = StoreSecretValueTypeSchema.safeParse(httpToolSet.headerSecret);
      if (headerSecret.success) {
        Object.assign(httpToolSet, { headerSecret: storeSecretValue(headerSecret.data) });
      }

      const runtimeToolSet = HttpToolSetRuntimeConfigSchema.safeParse(httpToolSet);
      if (runtimeToolSet.success) {
        const toolList = runtimeToolSet.data.toolList.map((tool, index) => {
          if (tool.headerSecret === undefined || tool.headerSecret === null) {
            return httpToolSet.toolList[index];
          }
          return {
            ...httpToolSet.toolList[index],
            headerSecret: storeSecretValue(tool.headerSecret)
          };
        });
        Object.assign(httpToolSet, { toolList });
      }
    }

    node.inputs.forEach((input) => {
      formatToolInputSecrets({ inputs: [input], flowNodeType: node.flowNodeType });
    });

    if (node.flowNodeType !== FlowNodeTypeEnum.agent) return;
    const selectedToolsInput = node.inputs.find(
      (input) => input.key === NodeInputKeyEnum.selectedTools
    );
    if (!selectedToolsInput || nodeInputIsReference(selectedToolsInput)) return;
    if (!Array.isArray(selectedToolsInput.value)) return;

    selectedToolsInput.value.forEach((selectedTool: any, toolIndex: number) => {
      // 即使工具预览不可用，已确认的鉴权容器也不能保存明文。
      formatToolConfigHeaderSecrets(selectedTool?.toolConfig);
      if (
        isPlainRecord(selectedTool?.config) &&
        (selectedTool.flowNodeType === undefined ||
          selectedTool.flowNodeType === FlowNodeTypeEnum.tool)
      ) {
        const legacyInputs = [NodeInputKeyEnum.toolData, 'toolData']
          .filter((key) => selectedTool.config[key] !== undefined)
          .map((key) => ({
            key,
            renderTypeList: [] as FlowNodeInputTypeEnum[],
            value: selectedTool.config[key]
          }));
        if (legacyInputs.length > 0) {
          formatToolInputSecrets({
            flowNodeType: FlowNodeTypeEnum.tool,
            inputs: legacyInputs
          });
          legacyInputs.forEach((item) => {
            selectedTool.config[item.key] = item.value;
          });
        }
      }
      if (!selectedTool?.id || !selectedTool.config) return;

      const preview = agentToolPreviews?.get(getAgentToolPreviewKey(node.nodeId, toolIndex));
      if (preview) {
        const inputMap = new Map(preview.inputs.map((input) => [input.key, input]));
        const configInputs = Object.keys(selectedTool.config)
          .map((key) => inputMap.get(key))
          .filter((input): input is (typeof preview.inputs)[number] => !!input)
          .map((input) => ({
            ...input,
            value: selectedTool.config[input.key]
          }));

        formatToolInputSecrets({ inputs: configInputs, flowNodeType: preview.flowNodeType });
        configInputs.forEach((input) => {
          selectedTool.config[input.key] = input.value;
        });
        return;
      }

      // 预览不可用时，只对可确认身份的系统工具清理临时值，不能猜测业务参数。
      if (!isSystemOrCommercialToolId(selectedTool.id)) return;
      const fallbackInput = {
        key: NodeInputKeyEnum.systemInputConfig,
        renderTypeList: [],
        value: selectedTool.config[NodeInputKeyEnum.systemInputConfig]
      };
      formatToolInputSecrets({
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [fallbackInput]
      });
      selectedTool.config[NodeInputKeyEnum.systemInputConfig] = fallbackInput.value;
    });
  });
};

/**
 * 在更新应用前，对工作流节点数据进行格式化和安全处理。
 * 主要职责：
 * 1. 知识库：仅保存 datasetId，展示信息由应用详情接口实时补全。
 * 2. Skill: 移除编辑态状态并保留展示快照（skillId, avatar, name, description）。
 * 3. 密钥输入与 MCP/HTTP 工具集鉴权：使用服务级密钥加密。
 */
export const beforeUpdateAppFormat = async ({
  nodes,
  chatConfig,
  teamId,
  tmbId
}: {
  nodes?: StoreNodeItemType[];
  chatConfig?: AppChatConfigType;
  teamId?: string;
  tmbId?: string;
}) => {
  const agentToolPreviews = await prepareAppWorkflowFormat({ nodes, teamId, tmbId });
  formatAppWorkflowSecretsForStorage({ nodes, chatConfig, agentToolPreviews });
};

/* Get apps */
export async function findAppAndAllChildren(params: {
  teamId: string;
  appId: string;
  fields: '_id tmbId';
  tx?: DbSession;
}): Promise<AppOwnerRefDTO[]>;
export async function findAppAndAllChildren(params: {
  teamId: string;
  appId: string;
  fields: '_id type deleteTime';
  tx?: DbSession;
}): Promise<AppReferenceSourceNodeDTO[]>;
export async function findAppAndAllChildren(params: {
  teamId: string;
  appId: string;
  fields: '_id type avatar';
  tx?: DbSession;
}): Promise<AppDeleteNodeDTO[]>;
export async function findAppAndAllChildren({
  teamId,
  appId,
  fields,
  tx
}: {
  teamId: string;
  appId: string;
  fields: '_id tmbId' | '_id type deleteTime' | '_id type avatar';
  tx?: DbSession;
}): Promise<AppOwnerRefDTO[] | AppReferenceSourceNodeDTO[] | AppDeleteNodeDTO[]> {
  const appRepo = injectRepo(AppRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedAppId = String(appId);

  const collectSubtree = async <TNode extends { _id: string }>({
    findRoot,
    findChildren
  }: {
    findRoot: () => Promise<TNode | null>;
    findChildren: (parentId: string) => Promise<TNode[]>;
  }): Promise<TNode[]> => {
    const walk = async (id: string): Promise<TNode[]> => {
      const children = await findChildren(id);
      const apps: TNode[] = [...children];
      for (const child of children) {
        const grandChildren = await walk(String(child._id));
        apps.push(...grandChildren);
      }
      return apps;
    };

    // 活跃事务内严禁同会话并发查询；先查根节点不存在即可提前返回。
    const app = await findRoot();
    if (!app) {
      return Promise.reject('Dataset not found');
    }
    const childApps = await walk(normalizedAppId);

    return [app, ...childApps];
  };

  switch (fields) {
    case '_id tmbId':
      return collectSubtree({
        findRoot: () => appRepo.findSubtreeNodeById({ id: normalizedAppId, view: 'owner', tx }),
        findChildren: (parentId) =>
          appRepo.listSubtreeNodesByParent({
            teamId: normalizedTeamId,
            parentId,
            view: 'owner',
            tx
          })
      });
    case '_id type deleteTime':
      return collectSubtree({
        findRoot: () =>
          appRepo.findSubtreeNodeById({ id: normalizedAppId, view: 'referenceSource', tx }),
        findChildren: (parentId) =>
          appRepo.listSubtreeNodesByParent({
            teamId: normalizedTeamId,
            parentId,
            view: 'referenceSource',
            tx
          })
      });
    case '_id type avatar':
      return collectSubtree({
        findRoot: () =>
          appRepo.findSubtreeNodeById({ id: normalizedAppId, view: 'deleteCleanup', tx }),
        findChildren: (parentId) =>
          appRepo.listSubtreeNodesByParent({
            teamId: normalizedTeamId,
            parentId,
            view: 'deleteCleanup',
            tx
          })
      });
  }
}

export const getAppBasicInfoByIds = async ({ teamId, ids }: { teamId: string; ids: string[] }) => {
  const apps = await injectRepo(AppRepoToken).listBasicInfoByIds({
    teamId: String(teamId),
    ids: ids.map(String)
  });

  return apps.map((item) => ({
    id: item._id,
    name: item.name,
    avatar: item.avatar
  }));
};

/**
 * 按应用 ID 批量查询名称与软删除标记（包含已软删除记录），返回以规范化应用 ID 为键的映射。
 * 自动过滤非法 ID 并去重，使用主库窄投影读取以避免从库复制延迟误判缺失。
 */
export async function getAppNameAndDeletedMap(
  ids: ReadonlyArray<string | null | undefined>
): Promise<Map<string, { name: string; deleted: boolean }>> {
  const uniqueIds = toUniqueEntityIds(ids);
  if (uniqueIds.length === 0) return new Map();

  const apps = await injectRepo(AppRepoToken).listNameAndDeletedByIds({ ids: uniqueIds });

  return new Map(
    apps.map((app) => [
      app._id,
      {
        name: app.name,
        deleted: app.deleted
      }
    ])
  );
}

const cleanupWorkflowToolSystemToolAssociation = async (appIds: string[], tx?: DbSession) => {
  if (appIds.length === 0) return;

  await injectRepo(SystemPluginToolRepoToken).clearAssociatedPluginIds({
    associatedPluginIds: appIds,
    tx
  });
};

export const deleteAppDataProcessor = async ({
  app,
  teamId
}: {
  app: AppDeleteNodeDTO | AppEntityType;
  teamId: string;
}) => {
  const appId = String(app._id);

  if (app.type === AppTypeEnum.workflowTool) {
    await cleanupWorkflowToolSystemToolAssociation([appId]);
  }

  // 1. 删除聊天记录、S3 文件和 sandbox 资源。App logs 属于应用统计域，单独清理。
  await deleteAppSandboxes(appId);
  // 三类会话都属于应用，但按 sourceType 清理，避免误删独立 Skill 的同 ID 记录。
  for (const sourceType of [
    ChatSourceTypeEnum.app,
    ChatSourceTypeEnum.workflowBuilder,
    ChatSourceTypeEnum.chatAgentHelper
  ] as const) {
    await deleteChatResourcesBySource({ sourceType, sourceId: appId });
  }
  await injectRepo(AppChatLogRepoToken).deleteByApp({ teamId: String(teamId), appId });

  // 2. 清理外部引用与快捷入口（分享链接、精选应用、快捷应用、MCP Key 关联，兼容旧 MQ 或补偿执行）
  await cleanupAppDirectRefs({ teamId, appIds: [appId] });

  {
    // 删除应用版本
    await injectRepo(AppVersionRepoToken).deleteByAppId({ appId });
    // 删除聊天输入引导
    await chatInputGuideService.deleteByAppId({ appId });
    // 删除权限记录
    await injectRepo(ResourcePermissionRepoToken).deleteByResource({
      resourceType: PerResourceTypeEnum.app,
      teamId: String(teamId),
      resourceId: String(appId)
    });
    // 删除日志列配置（覆盖应用所属团队与 root 跨团队管理写入的全部记录）
    await appLogKeysService.deleteByAppId({ appId });
    // 删除应用注册记录
    await appRegistrationService.deleteAppRegistrations({ teamId, appId });

    // 预约清理头像（S3 写延迟 TTL / 历史 Mongo 图片删除）后硬删主记录；app 已软删除且两步均幂等，无需额外事务。
    await removeImageByPath(app.avatar);
    await injectRepo(AppRepoToken).deleteById({ id: appId });
  }
};

/**
 * 清理应用的外部引用与快捷入口（分享链接、精选应用、快捷应用、MCP Key 关联）。
 * 在应用删除时立即执行，并在 MQ 异步清理中幂等兜底执行。
 */
export const cleanupAppDirectRefs = async ({
  teamId,
  appIds,
  tx
}: {
  teamId: string;
  appIds: string[];
  tx?: DbSession;
}) => {
  if (appIds.length === 0) return;

  const normalizedTeamId = String(teamId);
  const normalizedAppIds = appIds.map((id) => String(id));
  // 应用凭证随绑定应用删除，不能解除绑定后提升为个人凭证。
  await injectRepo(OpenApiRepoToken).deleteAppKeysByApps({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });
  // 个人 Key 的历史 appId 只是默认目标；删除应用时解除默认值，保留凭证及其他资源权限。
  await injectRepo(OpenApiRepoToken).unsetDefaultAppByApps({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });
  // 删除分享链接
  await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });
  // 删除精选应用记录
  await injectRepo(ChatFavouriteAppRepoToken).deleteByTeamAndApps({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });
  // 从快捷应用中移除对应应用
  await injectRepo(ChatSettingRepoToken).removeQuickAppsFromTeam({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });
  // 从 MCP key apps 数组中移除对应应用
  await injectRepo(McpKeyRepoToken).removeAppsFromTeam({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });
};

/**
 * 统计同步删除应用即时清理将影响的父应用与子/关联行总量（仅统计实际删除或解除绑定的行）。
 * 事务内顺序读取，避免同一 DbSession 并发查询触发 Mongo/OceanBase 单连接冲突。
 */
const countDeleteAppsImmediateAffectedRows = async ({
  teamId,
  appIds,
  workflowToolAppIds,
  tx
}: {
  teamId: string;
  appIds: string[];
  workflowToolAppIds: readonly string[];
  tx: DbSession;
}): Promise<number> => {
  let total = toUniqueEntityIds(appIds).length;

  if (workflowToolAppIds.length > 0) {
    total += await injectRepo(SystemPluginToolRepoToken).countByAssociatedPluginIds({
      associatedPluginIds: workflowToolAppIds,
      tx
    });
  }

  total += await injectRepo(AppRecordRepoToken).countByTeamAndAppIds({ teamId, appIds, tx });

  const openApiImpact = await injectRepo(OpenApiRepoToken).countAppCleanupImpactByApps({
    teamId,
    appIds,
    tx
  });
  total +=
    openApiImpact.appKeyCount + openApiImpact.appKeyTagCount + openApiImpact.personalKeyCount;

  total += await injectRepo(OutLinkRepoToken).countByTeamAndApps({ teamId, appIds, tx });

  const chatFavImpact = await injectRepo(ChatFavouriteAppRepoToken).countByTeamAndApps({
    teamId,
    appIds,
    tx
  });
  total += chatFavImpact.favouriteCount + chatFavImpact.favouriteTagCount;

  const chatSettingImpact = await injectRepo(ChatSettingRepoToken).countQuickAppsByTeamAndApps({
    teamId,
    appIds,
    tx
  });
  total += chatSettingImpact.settingCount + chatSettingImpact.quickAppCount;

  const mcpKeyImpact = await injectRepo(McpKeyRepoToken).countByTeamAndApps({
    teamId,
    appIds,
    tx
  });
  total += mcpKeyImpact.keyCount + mcpKeyImpact.appRefCount;

  return total;
};

/**
 * 有界并发移除待删应用关联的评测任务队列作业。
 * 评测 ID 不受行数上限约束，统一通过 p-limit 限制同时在途的 removeJob 调用数。
 */
const removeEvaluationJobs = async (evalIds: readonly string[]) => {
  if (evalIds.length === 0) return;
  const limit = pLimit(EVALUATION_JOB_REMOVE_CONCURRENCY);
  await Promise.all(evalIds.map((evalId) => limit(() => removeEvaluationJob(evalId))));
};

/**
 * 立即移除一些重要的 app 资源。
 * 传入显式 `tx` 时在写前校验实际影响的父子行总量，超限抛错零写入；
 * 异步团队注销（`onDelAllApp`）不传 `tx`，保持原有后台全量清理语义。
 */
export const deleteAppsImmediate = async ({
  teamId,
  appIds,
  tx
}: {
  teamId: string;
  appIds: string[];
  tx?: DbSession;
}) => {
  const normalizedTeamId = String(teamId);
  const rawAppIds = appIds.map((id) => String(id));
  // 显式事务同步路径先规范化并去重，后续查询与清理统一复用该集合；无事务异步路径保持原有入参处理。
  const normalizedAppIds = tx === undefined ? rawAppIds : toUniqueEntityIds(rawAppIds);

  // 父应用数量是第一道上限：超限时必须在任何仓储分批查询（含工作流应用查询）前拒绝。
  if (tx !== undefined && normalizedAppIds.length > MAX_SYNC_DELETE_AFFECTED_ROWS) {
    throw new SyncDeleteLimitExceededError({
      operation: 'deleteAppsImmediate',
      actualRows: normalizedAppIds.length
    });
  }

  // 解除工作流插件与系统工具的关联
  const workflowToolAppIds = await injectRepo(AppRepoToken).listWorkflowToolIdsByTeamAndIds({
    teamId: normalizedTeamId,
    ids: normalizedAppIds,
    tx
  });

  if (tx !== undefined) {
    const affectedRows = await countDeleteAppsImmediateAffectedRows({
      teamId: normalizedTeamId,
      appIds: normalizedAppIds,
      workflowToolAppIds,
      tx
    });
    if (affectedRows > MAX_SYNC_DELETE_AFFECTED_ROWS) {
      throw new SyncDeleteLimitExceededError({
        operation: 'deleteAppsImmediate',
        actualRows: affectedRows
      });
    }
  }

  await cleanupWorkflowToolSystemToolAssociation(workflowToolAppIds, tx);

  // 立即清理应用访问记录（归一化历史 Mongoose ObjectId，避免 DAL 实体 ID 契约过滤）
  await appRecordService.deleteByTeamAndAppIds({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });

  // 立即清理外部引用与快捷入口（分享链接、精选应用、快捷应用、MCP Key 关联，避免 MQ 异步延迟导致仍可访问）
  await cleanupAppDirectRefs({ teamId: normalizedTeamId, appIds: normalizedAppIds, tx });

  // 终止运行中的评测任务；有显式事务时延迟到提交后移除，避免标记失败或回滚时提前取消可用评测任务。
  const evalIds = await injectRepo(EvaluationRepoToken).findIdsByTeamAndAppIds({
    teamId: normalizedTeamId,
    appIds: normalizedAppIds,
    tx
  });
  if (tx !== undefined) {
    if (evalIds.length > 0) {
      tx.afterCommit(() => removeEvaluationJobs(evalIds));
    }
  } else {
    await removeEvaluationJobs(evalIds);
  }
};

export const updateParentFoldersUpdateTime = ({ parentId }: { parentId?: string | null }) => {
  runInTransaction(
    async (tx) => {
      const appRepo = injectRepo(AppRepoToken);
      const existsId = new Set<string>();
      while (true) {
        if (!parentId || existsId.has(parentId)) return;

        existsId.add(parentId);

        const parentApp = await appRepo.touchUpdateTimeById({
          id: String(parentId),
          tx
        });
        if (!parentApp) return;

        // 递归更新上层
        parentId = parentApp.parentId;
      }
    },
    { repos: [AppRepoToken] }
  ).catch((err) => {
    logger.error('Failed to update parent folder updateTime', { error: err });
  });
};

/**
 * 更新应用或文件夹的置顶状态。
 *
 * 置顶只影响列表排序，因此刻意不改动任何既有副作用：
 * - 不刷新 updateTime，否则取消置顶后资源无法回到原排序位置；
 * - 不刷新父文件夹 updateTime；
 * - 不写审计日志。
 *
 * 重复置顶保持幂等，不刷新 pinnedAt，避免置顶项之间顺序抖动。
 */
export const updateAppPin = async ({
  teamId,
  appId,
  isPinned,
  tx
}: {
  teamId: string;
  appId: string;
  isPinned: boolean;
  tx?: DbSession;
}) => {
  await injectRepo(AppRepoToken).updatePin({
    teamId: String(teamId),
    appId: String(appId),
    isPinned,
    pinnedAt: isPinned ? new Date() : undefined,
    tx
  });
};

const APP_FIELD_SET = new Set<string>(AppFieldNames);

const resolveProjectedAppFields = (field: Record<string, boolean>): AppField[] => {
  const fields = Object.entries(field)
    .filter(([key, enabled]) => enabled && APP_FIELD_SET.has(key))
    .map(([key]) => key as AppField);
  if (!fields.includes('publishedVersionId')) {
    fields.push('publishedVersionId');
  }
  return fields;
};

/** 按团队与 ID 列表读取工具集应用，支持按布尔字段映射裁剪返回投影（默认必含 `publishedVersionId`）。 */
export const getProjectedAppToolsets = async ({
  teamId,
  ids,
  field
}: {
  teamId: string;
  ids: string[];
  field?: Record<string, boolean>;
}): Promise<(AppDTO | AppPartialDTO)[]> => {
  const appRepo = injectRepo(AppRepoToken);
  if (!field) {
    return appRepo.listByTeamAndIds({ teamId, ids });
  }
  return appRepo.listPartialByTeamAndIds({
    teamId,
    ids,
    fields: resolveProjectedAppFields(field)
  });
};

/** 将路由层 `parentId` 入参解析为仓储三态目录过滤作用域。 */
export const resolveAppListParentScope = (parentId: ParentIdType): AppListParentScope => {
  if (parentId === undefined) return { kind: 'none' };
  if (parentId === null || parentId === '') return { kind: 'rootOnly' };
  return isValidEntityId(parentId) ? { kind: 'singleParent', parentId } : { kind: 'none' };
};

/** 将路由层可选 `parentId` 规范化为创建入参格式（空串/`null` 归 `null`，非法 ID 忽略为 `undefined`）。 */
export const resolveOptionalAppParentId = (value?: ParentIdType): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return isValidEntityId(value) ? value : undefined;
};

/** 当老文档缺失 `createTime` 时，从 24-hex ObjectId 前缀推导创建时间。 */
export const getAppCreatedTimestamp = (id: string) =>
  new Date(Number.parseInt(id.slice(0, 8), 16) * 1000);
