import jwt from 'jsonwebtoken';
import { getChatFileTypeByFilename } from '@fastgpt/global/core/chat/file/utils';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { i18nT, parseLocale, selectPluginText } from '@fastgpt/global/common/i18n/utils';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { stripUnsetOptionalToolInputs } from '@fastgpt/global/core/app/tool/systemTool/utils';
import {
  getTeamPluginSource,
  isDebugToolSource,
  splitCombineToolId
} from '@fastgpt/global/core/app/tool/utils';
import {
  jsonSchema2NodeInput,
  type JSONSchemaInputType
} from '@fastgpt/global/core/app/jsonschema';
import { getSelectedInputRenderType } from '@fastgpt/global/common/workflow/reference';
import { normalizeDatasetIdList } from '@fastgpt/global/common/workflow/input';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  PluginPermissionEnum,
  type PluginPermissionEnumType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { ChatFileTypeEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import type {
  InvokeFileUploadResponseType,
  InvokeUserInfoResponseType
} from '@fastgpt/global/openapi/plugin/invoke';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { removeS3TTL } from '../../common/s3/utils';
import { getStorageFileUrlExpiredTime } from '../../common/s3/config/constants';
import { SystemToolRepo } from '../../core/app/tool/systemTool/systemTool.repo';
import { serviceEnv } from '../../env';
import { getGroupsByTmbId } from '../permission/memberGroup/controllers';
import { getOrgsByTmbId } from '../permission/org/controllers';
import { MongoOrgModel } from '../permission/org/orgSchema';
import { getUserDetail } from '../user/controller';
import { MongoTeam } from '../user/team/teamSchema';
import { InvokeFileUploadSchema, InvokeSessionSchema, type InvokeFileUploadType } from './type';
import type { InvokeSessionType } from './type';

const INVOKE_TOKEN_EXPIRES_IN = 60 * 60;
export const DEFAULT_INVOKE_TOOL_NAME = i18nT('app:core.module.template.System Tools');

/**
 * 根据 invokeToken 中的 toolId 安全解析工具展示名，用于反向调用账单明细 moduleName。
 *
 * 解析失败或 toolId 为空时逐级回退到原始 toolId 与通用系统工具 i18n 文案，
 * 保证任何工具元数据查询失败都不会阻断模型反向调用或计费记账。
 */
export const resolveInvokeToolName = async ({
  toolId,
  teamId,
  tmbId,
  lang
}: {
  toolId?: string;
  teamId?: string;
  tmbId?: string;
  lang?: string;
}): Promise<string> => {
  const trimmedToolId = toolId?.trim() ?? '';
  if (trimmedToolId === '') {
    return DEFAULT_INVOKE_TOOL_NAME;
  }

  // 1. 归一化组合工具 ID，兼容带前缀的标准 ID 与不带前缀的原始插件 ID。
  const normalizedPluginId = (() => {
    try {
      const { source, pluginId } = splitCombineToolId(trimmedToolId);
      if (source === AppToolSourceEnum.systemTool || source === AppToolSourceEnum.commercial) {
        return `${source}-${pluginId}`;
      }
      return `${AppToolSourceEnum.systemTool}-${trimmedToolId}`;
    } catch {
      return `${AppToolSourceEnum.systemTool}-${trimmedToolId}`;
    }
  })();

  const resolvedLocale = parseLocale(lang);
  const isCommercialTool = normalizedPluginId.startsWith(`${AppToolSourceEnum.commercial}-`);
  const candidateSources = isCommercialTool
    ? ['system']
    : [
        'system',
        ...(teamId ? [getTeamPluginSource(teamId)] : []),
        ...(tmbId ? [`debug:tmbId:${tmbId}`] : [])
      ];

  // 2. 按系统/商业工具 -> 团队插件 -> 调试工具顺序解析名称，异常时静默降级。
  for (const source of candidateSources) {
    try {
      const systemToolRepo = SystemToolRepo.getInstance();
      const toolInfo = systemToolRepo.getSystemToolDisplayInfo
        ? await systemToolRepo.getSystemToolDisplayInfo({
            pluginId: normalizedPluginId,
            source,
            lang: resolvedLocale
          })
        : await systemToolRepo.getSystemToolDetail({
            pluginId: normalizedPluginId,
            source,
            lang: resolvedLocale,
            fallbackLatestVersion: true
          });

      const resolvedName =
        selectPluginText(toolInfo?.name, resolvedLocale).trim() ||
        selectPluginText(toolInfo?.name, LangEnum.zh_CN).trim() ||
        selectPluginText(toolInfo?.name, LangEnum.en).trim();

      if (resolvedName !== '') {
        return resolvedName;
      }
    } catch {
      // 工具查询异常不影响计费主流程，继续尝试候选 source 或使用最终兜底。
    }
  }

  return trimmedToolId;
};

/**
 * 从请求头提取标准 Bearer Token；非 Bearer 方案或空凭证统一返回空字符串。
 */
export const extractBearerToken = (authorization?: string | string[]): string => {
  const rawHeader = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!rawHeader) {
    return '';
  }

  const match = rawHeader.trim().match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? '';
};

/**
 * 判断 session.toolId 是否来自本地调试通道（如 `debug:tmbId:...` 或 `debug-...`）。
 * 无 usageId 的纯调试调用不创建兜底 Usage 账单。
 */
export const isDebugInvokeToolId = (toolId?: string): boolean => {
  const trimmedToolId = toolId?.trim() ?? '';
  if (trimmedToolId === '') {
    return false;
  }
  return (
    trimmedToolId.startsWith('debug:') ||
    trimmedToolId.startsWith('debug-') ||
    isDebugToolSource(trimmedToolId)
  );
};

type SchemaResourceKeys = {
  modelKeys: string[];
  datasetKeys: string[];
};

const extractSchemaResourceKeys = (
  inputSchema: JSONSchemaInputType | undefined
): SchemaResourceKeys => {
  if (!inputSchema) return { modelKeys: [], datasetKeys: [] };

  const modelKeys: string[] = [];
  const datasetKeys: string[] = [];
  for (const schemaInput of jsonSchema2NodeInput({
    jsonSchema: inputSchema,
    schemaType: 'systemTool'
  })) {
    const renderType = getSelectedInputRenderType(schemaInput);
    if (renderType === FlowNodeInputTypeEnum.selectLLMModel) {
      modelKeys.push(schemaInput.key);
    } else if (renderType === FlowNodeInputTypeEnum.selectDataset) {
      datasetKeys.push(schemaInput.key);
    }
  }

  return { modelKeys, datasetKeys };
};

const extractExplicitModelIds = (rawValue: unknown): string[] => {
  const rawModelId =
    typeof rawValue === 'string'
      ? rawValue.trim()
      : typeof rawValue === 'object' &&
          rawValue !== null &&
          !Array.isArray(rawValue) &&
          'modelId' in rawValue &&
          typeof rawValue.modelId === 'string'
        ? rawValue.modelId.trim()
        : '';
  return rawModelId ? [normalizeEntityId(rawModelId)] : [];
};

const resolveAuthorizedInvokeResourceIds = ({
  resourceContext,
  teamId,
  resourceType,
  normalizeSnapshotId = (id: string) => id,
  schemaKeys,
  toolInput,
  extractInputIds
}: {
  resourceContext?: {
    teamId?: string;
    resourceMap: Map<string, { type: string; id: string }>;
  };
  teamId: string;
  resourceType: 'model' | 'dataset';
  normalizeSnapshotId?: (id: string) => string;
  schemaKeys: string[];
  toolInput?: Record<string, unknown>;
  extractInputIds: (rawValue: unknown) => string[];
}): string[] => {
  if (!resourceContext || (resourceContext.teamId && resourceContext.teamId !== teamId)) {
    return [];
  }

  const snapshotIds = new Set(
    Array.from(resourceContext.resourceMap.values())
      .filter((item) => item.type === resourceType)
      .map((item) => normalizeSnapshotId(item.id))
  );
  if (snapshotIds.size === 0 || !toolInput || schemaKeys.length === 0) {
    return [];
  }

  const authorizedIds = new Set<string>();
  for (const key of schemaKeys) {
    // 仅授权当前调用显式传入的参数，不采信插件 Schema 静态默认值。
    if (!Object.hasOwn(toolInput, key)) {
      continue;
    }

    for (const id of extractInputIds(toolInput[key])) {
      if (snapshotIds.has(id)) {
        authorizedIds.add(id);
      }
    }
  }

  return Array.from(authorizedIds);
};

/**
 * 将工作流发布资源快照中的模型授权收窄到当前工具实际声明并绑定的模型参数：
 * 1. 未声明 `model:invoke` 或 `dataset:read` 权限，或不存在同团队工作流资源快照时，不签发任何发布模型授权；
 * 2. 仅从当前工具 `inputSchema` 中渲染类型为 `selectLLMModel` 的字段提取本次运行显式传入的模型参数；
 * 3. 仅保留命中应用发布快照 `resourceMap` 的模型 ID，防止同一应用内其他节点的模型越权进入当前工具凭证。
 *    未命中的模型由反向调用路由按实际运行成员执行 `use` ACL 校验。
 */
export const resolveAuthorizedInvokeModelIds = ({
  permissions,
  resourceContext,
  teamId,
  inputSchema,
  toolInput
}: {
  permissions?: PluginPermissionEnumType[];
  resourceContext?: {
    teamId?: string;
    resourceMap: Map<string, { type: string; id: string }>;
  };
  teamId: string;
  inputSchema?: JSONSchemaInputType;
  toolInput?: Record<string, unknown>;
}): string[] => {
  if (
    !permissions?.includes(PluginPermissionEnum['model:invoke']) &&
    !permissions?.includes(PluginPermissionEnum['dataset:read'])
  ) {
    return [];
  }

  return resolveAuthorizedInvokeResourceIds({
    resourceContext,
    teamId,
    resourceType: 'model',
    normalizeSnapshotId: (id) => normalizeEntityId(id.trim()),
    schemaKeys: extractSchemaResourceKeys(inputSchema).modelKeys,
    toolInput,
    extractInputIds: extractExplicitModelIds
  });
};

/**
 * 将工作流发布资源快照中的知识库授权收窄到当前工具实际声明并绑定的知识库参数：
 * 1. 未声明 `dataset:read` 权限，或不存在同团队工作流资源快照时，不签发任何发布知识库授权；
 * 2. 仅从当前工具 `inputSchema` 中渲染类型为 `selectDataset` 的字段提取本次运行显式传入的知识库参数（不采信插件 Schema 静态默认值）；
 * 3. 仅保留命中应用发布快照 `resourceMap`（`type === 'dataset'`）的知识库 ID，防止同一应用内其他节点的知识库越权进入当前工具凭证。
 *    未命中的知识库由反向调用路由按实际运行成员执行读 ACL 校验。
 */
export const resolveAuthorizedInvokeDatasetIds = ({
  permissions,
  resourceContext,
  teamId,
  inputSchema,
  toolInput
}: {
  permissions?: PluginPermissionEnumType[];
  resourceContext?: {
    teamId?: string;
    resourceMap: Map<string, { type: string; id: string }>;
  };
  teamId: string;
  inputSchema?: JSONSchemaInputType;
  toolInput?: Record<string, unknown>;
}): string[] => {
  if (!permissions?.includes(PluginPermissionEnum['dataset:read'])) {
    return [];
  }

  return resolveAuthorizedInvokeResourceIds({
    resourceContext,
    teamId,
    resourceType: 'dataset',
    schemaKeys: extractSchemaResourceKeys(inputSchema).datasetKeys,
    toolInput,
    extractInputIds: normalizeDatasetIdList
  });
};

const normalizeInvokeToolDatasetInputsByKeys = (
  datasetKeys: string[],
  toolInput: Record<string, unknown>
): Record<string, unknown> => {
  if (datasetKeys.length === 0) return toolInput;

  let normalized: Record<string, unknown> | undefined;
  for (const key of datasetKeys) {
    if (!Object.hasOwn(toolInput, key)) continue;
    const rawValue = toolInput[key];
    if (rawValue === undefined || rawValue === null) continue;
    if (!normalized) {
      normalized = { ...toolInput };
    }
    normalized[key] = normalizeDatasetIdList(rawValue);
  }

  return normalized ?? toolInput;
};

/**
 * 将工具运行入参中声明为 `selectDataset` 的字段归一化为纯 `string[]`，
 * 屏蔽前端选择器存储的 `SelectedDatasetType[]` 展示对象结构，使插件侧始终只处理标准知识库 ID 数组。
 */
export const normalizeInvokeToolDatasetInputs = ({
  inputSchema,
  toolInput
}: {
  inputSchema?: JSONSchemaInputType;
  toolInput: Record<string, unknown>;
}): Record<string, unknown> =>
  normalizeInvokeToolDatasetInputsByKeys(
    extractSchemaResourceKeys(inputSchema).datasetKeys,
    toolInput
  );

/**
 * 统一编排系统工具执行的入参归一（`selectDataset` 展示对象投影与未填可选字段清理）
 * 与反向调用 `invokeToken` 签发（按发布快照收敛本次调用的模型与知识库授权白名单）。
 */
export const prepareSystemToolInvoke = ({
  appId,
  chatId,
  uId,
  teamId,
  tmbId,
  usageId,
  toolId,
  permissions,
  resourceContext,
  inputSchema,
  rawToolInput
}: {
  appId?: string;
  chatId: string;
  uId: string;
  teamId: string;
  tmbId: string;
  usageId?: string;
  toolId: string;
  permissions?: PluginPermissionEnumType[];
  resourceContext?: {
    teamId?: string;
    isRoot?: boolean;
    resourceMap: Map<string, { type: string; id: string }>;
  };
  inputSchema?: JSONSchemaInputType;
  rawToolInput: Record<string, unknown>;
}): {
  toolInput: Record<string, unknown>;
  pluginInput: Record<string, unknown>;
  invokeToken?: string;
} => {
  const { modelKeys, datasetKeys } = extractSchemaResourceKeys(inputSchema);
  const toolInput = normalizeInvokeToolDatasetInputsByKeys(datasetKeys, rawToolInput);
  const pluginInput = stripUnsetOptionalToolInputs({
    input: toolInput,
    inputSchema
  });
  const authorizedModelIds =
    permissions?.includes(PluginPermissionEnum['model:invoke']) ||
    permissions?.includes(PluginPermissionEnum['dataset:read'])
      ? resolveAuthorizedInvokeResourceIds({
          resourceContext,
          teamId,
          resourceType: 'model',
          normalizeSnapshotId: (id) => normalizeEntityId(id.trim()),
          schemaKeys: modelKeys,
          toolInput,
          extractInputIds: extractExplicitModelIds
        })
      : [];
  const authorizedDatasetIds = permissions?.includes(PluginPermissionEnum['dataset:read'])
    ? resolveAuthorizedInvokeResourceIds({
        resourceContext,
        teamId,
        resourceType: 'dataset',
        schemaKeys: datasetKeys,
        toolInput,
        extractInputIds: normalizeDatasetIdList
      })
    : [];
  const invokeToken = appId
    ? new InvokeProcessor({
        appId,
        chatId,
        uId,
        permissions: permissions ?? [],
        teamId,
        tmbId,
        usageId,
        toolId,
        ...(resourceContext?.isRoot ? { isRoot: true } : {}),
        ...(authorizedModelIds.length > 0 ? { authorizedModelIds } : {}),
        ...(authorizedDatasetIds.length > 0 ? { authorizedDatasetIds } : {})
      }).generateToken()
    : undefined;

  return {
    toolInput,
    pluginInput,
    invokeToken
  };
};

/** 反向调用处理器 */
export class InvokeProcessor {
  private _session: InvokeSessionType;
  static jwtSecret = serviceEnv.INVOKE_TOKEN_SECRET;

  public get session(): InvokeSessionType {
    return this._session;
  }

  constructor(options: InvokeSessionType) {
    this._session = options;
  }

  generateToken(): string {
    const session = InvokeSessionSchema.parse(this._session);

    return jwt.sign(session, InvokeProcessor.jwtSecret, {
      expiresIn: INVOKE_TOKEN_EXPIRES_IN
    });
  }

  static getInstanceFromToken(token?: string): InvokeProcessor {
    if (!token) {
      throw ERROR_ENUM.unAuthorization;
    }
    try {
      const payload = jwt.verify(token, this.jwtSecret);
      const session = InvokeSessionSchema.parse(payload);

      return new InvokeProcessor(session);
    } catch {
      throw ERROR_ENUM.unAuthorization;
    }
  }

  assertPermission(permission: PluginPermissionEnumType) {
    const { permissions } = InvokeSessionSchema.parse(this._session);

    if (!permissions.includes(permission)) {
      throw ERROR_ENUM.unAuthorization;
    }
  }

  assertModelInvokePermission() {
    this.assertPermission(PluginPermissionEnum['model:invoke']);
  }

  getSessionWithPermission(permission: PluginPermissionEnumType): InvokeSessionType {
    this.assertPermission(permission);
    return InvokeSessionSchema.parse(this._session);
  }

  getModelInvokeSession(): InvokeSessionType {
    return this.getSessionWithPermission(PluginPermissionEnum['model:invoke']);
  }

  getDatasetReadSession(): InvokeSessionType {
    return this.getSessionWithPermission(PluginPermissionEnum['dataset:read']);
  }

  async resolveToolName(options?: string | { lang?: string }): Promise<string> {
    const lang = typeof options === 'string' ? options : options?.lang;
    const { toolId, teamId, tmbId } = InvokeSessionSchema.parse(this._session);
    return resolveInvokeToolName({
      toolId,
      teamId,
      tmbId,
      lang
    });
  }

  async handleFileUpload(params: InvokeFileUploadType): Promise<InvokeFileUploadResponseType> {
    this.assertPermission(PluginPermissionEnum['file-upload:allow']);

    const { appId, chatId, uId } = InvokeSessionSchema.parse(this._session);

    const { filename, body, contentType } = InvokeFileUploadSchema.parse(params);
    const result = await getS3ChatSource().uploadChatFile({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      uId,
      filename,
      body,
      contentType,
      expiredTime: getStorageFileUrlExpiredTime()
    });

    await removeS3TTL({ key: result.key, bucketName: 'private' });

    const type = (() => {
      if (contentType?.startsWith('image/')) return ChatFileTypeEnum.image;
      if (contentType?.startsWith('audio/')) return ChatFileTypeEnum.audio;
      if (contentType?.startsWith('video/')) return ChatFileTypeEnum.video;

      return getChatFileTypeByFilename(filename);
    })();

    return {
      url: result.accessUrl.url,
      key: result.key,
      filename,
      contentType,
      type
    };
  }

  async handleGetUserInfo(): Promise<InvokeUserInfoResponseType> {
    this.assertPermission(PluginPermissionEnum['userInfo:read']);

    const { tmbId, teamId } = InvokeSessionSchema.parse(this._session);

    const [user, orgs, groups, team] = await Promise.all([
      getUserDetail({ tmbId }),
      getOrgsByTmbId({ teamId, tmbId }),
      getGroupsByTmbId({ tmbId, teamId }),
      MongoTeam.findById(teamId, {
        name: 1
      }).lean()
    ]);

    if (!team) throw new Error('Team not found');

    const orgInfos = orgs.length
      ? await MongoOrgModel.find(
          {
            _id: {
              $in: orgs.map((org) => org.orgId)
            }
          },
          {
            name: 1,
            pathId: 1
          }
        ).lean()
      : [];

    return {
      username: user.username,
      memberName: user.team.memberName,
      contact: user.contact,
      orgs: orgInfos.map((org) => ({
        name: org.name,
        pathId: org.pathId
      })),
      groups: groups.map((group) => ({
        name: group.name === DefaultGroupName ? team.name : group.name
      }))
    };
  }
}
