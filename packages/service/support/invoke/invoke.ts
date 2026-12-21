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
  extractSystemToolResourceKeys,
  type JSONSchemaInputType
} from '@fastgpt/global/core/app/jsonschema';
import { normalizeDatasetIdList } from '@fastgpt/global/common/workflow/input';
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
import { getTeamModelHandle } from '../../core/ai/model/catalog/service';
import { SystemToolRepo } from '../../core/app/tool/systemTool/systemTool.repo';
import { serviceEnv } from '../../env';
import { getGroupsByTmbId } from '../permission/memberGroup/controllers';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { getOrgsByTmbId } from '../permission/org/controllers';
import { getUserDetail } from '../user/controller';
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

const extractExplicitDatasetIds = (rawValue: unknown): string[] =>
  normalizeDatasetIdList(rawValue).map((id) => normalizeEntityId(id));

const resolveAuthorizedInvokeResourceIds = ({
  resourceContext,
  teamId,
  resourceType,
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
      .map((item) => normalizeEntityId(item.id.trim()))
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

const resolveAuthorizedInvokeDatasetGroups = ({
  datasetKeys,
  toolInput,
  authorizedDatasetIdSet
}: {
  datasetKeys: string[];
  toolInput?: Record<string, unknown>;
  authorizedDatasetIdSet: ReadonlySet<string>;
}): string[][] => {
  if (!toolInput || datasetKeys.length === 0 || authorizedDatasetIdSet.size < 2) {
    return [];
  }

  const groups: string[][] = [];
  for (const key of datasetKeys) {
    if (!Object.hasOwn(toolInput, key)) continue;
    const uniqueAuthorizedIds = Array.from(
      new Set(
        extractExplicitDatasetIds(toolInput[key]).filter((id) => authorizedDatasetIdSet.has(id))
      )
    );
    if (uniqueAuthorizedIds.length >= 2) {
      groups.push(uniqueAuthorizedIds);
    }
  }
  return groups;
};

const hasSameTeamSnapshotModel = ({
  resourceContext,
  teamId,
  modelId
}: {
  resourceContext?: {
    teamId?: string;
    resourceMap: Map<string, { type: string; id: string }>;
  };
  teamId: string;
  modelId?: string;
}): string | undefined => {
  if (!resourceContext || (resourceContext.teamId && resourceContext.teamId !== teamId)) {
    return undefined;
  }
  const trimmed = modelId?.trim();
  if (!trimmed) return undefined;
  const normalizedId = normalizeEntityId(trimmed);
  for (const item of resourceContext.resourceMap.values()) {
    if (item.type === 'model' && normalizeEntityId(item.id.trim()) === normalizedId) {
      return normalizedId;
    }
  }
  return undefined;
};

/**
 * 按需为静态绑定多个知识库的系统工具解析当前团队全局默认重排模型 ID。
 * 仅在工具拥有 `dataset:read` 权限、同团队发布快照含模型资源且存在至少一组 `>= 2` 个静态已授权知识库时才读取模型目录，
 * 避免普通工具调用产生额外目录查询，且绝不扩大通用 `authorizedModelIds` 范围。
 */
export const resolveSystemToolAutoRerankModelId = async ({
  teamId,
  permissions,
  resourceContext,
  inputSchema,
  boundToolInput
}: {
  teamId: string;
  permissions?: PluginPermissionEnumType[];
  resourceContext?: {
    teamId?: string;
    resourceMap: Map<string, { type: string; id: string }>;
  };
  inputSchema?: JSONSchemaInputType;
  boundToolInput?: Record<string, unknown>;
}): Promise<string | undefined> => {
  if (
    !permissions?.includes(PluginPermissionEnum['dataset:read']) ||
    !resourceContext ||
    (resourceContext.teamId && resourceContext.teamId !== teamId) ||
    !boundToolInput
  ) {
    return undefined;
  }

  let hasSnapshotModel = false;
  for (const item of resourceContext.resourceMap.values()) {
    if (item.type === 'model') {
      hasSnapshotModel = true;
      break;
    }
  }
  if (!hasSnapshotModel) return undefined;

  const { datasetKeys } = extractSystemToolResourceKeys(inputSchema);
  if (datasetKeys.length === 0) return undefined;

  const authorizationInput = normalizeInvokeToolDatasetInputsByKeys(datasetKeys, boundToolInput);
  const authorizedDatasetIds = resolveAuthorizedInvokeResourceIds({
    resourceContext,
    teamId,
    resourceType: 'dataset',
    schemaKeys: datasetKeys,
    toolInput: authorizationInput,
    extractInputIds: extractExplicitDatasetIds
  });
  const authorizedDatasetGroups = resolveAuthorizedInvokeDatasetGroups({
    datasetKeys,
    toolInput: authorizationInput,
    authorizedDatasetIdSet: new Set(authorizedDatasetIds)
  });
  if (authorizedDatasetGroups.length === 0) return undefined;

  const handle = await getTeamModelHandle({ teamId });
  const defaultRerank = handle.getDefaultModelData('rerank', { optional: true });
  return hasSameTeamSnapshotModel({
    resourceContext,
    teamId,
    modelId: defaultRerank?.modelId
  });
};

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
  hasVerifiedMember,
  isAnonymousVisitor,
  usageId,
  toolId,
  permissions,
  resourceContext,
  inputSchema,
  rawToolInput,
  boundToolInput,
  defaultRerankModelId
}: {
  appId?: string;
  chatId: string;
  uId: string;
  teamId: string;
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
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
  /**
   * 当前工具节点/Agent 工具持久化的静态手动绑定入参（排除工作流引用、模板插值、AI 生成和调试覆盖值）。
   * 仅此处的资源 ID 允许与工作流发布快照取交集签发预授权白名单，缺省时 fail-closed 不签发预授权。
   */
  boundToolInput?: Record<string, unknown>;
  /**
   * 当前团队全局默认重排模型 ID（由调用方按需解析）。
   * 仅当该模型命中同团队应用发布快照且当前工具静态绑定了 `>= 2` 个已授权知识库时，
   * 才签发限于该静态库组自动重排的 `autoRerankAuthorization`，绝不混入通用 `authorizedModelIds`。
   */
  defaultRerankModelId?: string;
}): {
  toolInput: Record<string, unknown>;
  pluginInput: Record<string, unknown>;
  invokeToken?: string;
} => {
  const { modelKeys, datasetKeys } = extractSystemToolResourceKeys(inputSchema);
  const toolInput = normalizeInvokeToolDatasetInputsByKeys(datasetKeys, rawToolInput);
  const pluginInput = stripUnsetOptionalToolInputs({
    inputSchema,
    input: toolInput
  });
  const authorizationInput = boundToolInput
    ? normalizeInvokeToolDatasetInputsByKeys(datasetKeys, boundToolInput)
    : undefined;
  const authorizedModelIds =
    permissions?.includes(PluginPermissionEnum['model:invoke']) ||
    permissions?.includes(PluginPermissionEnum['dataset:read'])
      ? resolveAuthorizedInvokeResourceIds({
          resourceContext,
          teamId,
          resourceType: 'model',
          schemaKeys: modelKeys,
          toolInput: authorizationInput,
          extractInputIds: extractExplicitModelIds
        })
      : [];
  const authorizedDatasetIds = permissions?.includes(PluginPermissionEnum['dataset:read'])
    ? resolveAuthorizedInvokeResourceIds({
        resourceContext,
        teamId,
        resourceType: 'dataset',
        schemaKeys: datasetKeys,
        toolInput: authorizationInput,
        extractInputIds: extractExplicitDatasetIds
      })
    : [];
  const authorizedDatasetGroups = permissions?.includes(PluginPermissionEnum['dataset:read'])
    ? resolveAuthorizedInvokeDatasetGroups({
        datasetKeys,
        toolInput: authorizationInput,
        authorizedDatasetIdSet: new Set(authorizedDatasetIds)
      })
    : [];
  const snapshotAutoRerankModelId =
    authorizedDatasetGroups.length > 0
      ? hasSameTeamSnapshotModel({
          resourceContext,
          teamId,
          modelId: defaultRerankModelId
        })
      : undefined;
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
        ...(hasVerifiedMember && !isAnonymousVisitor ? { hasVerifiedMember: true } : {}),
        ...(isAnonymousVisitor ? { isAnonymousVisitor: true } : {}),
        ...(resourceContext?.isRoot ? { isRoot: true } : {}),
        ...(authorizedModelIds.length > 0 ? { authorizedModelIds } : {}),
        ...(authorizedDatasetIds.length > 0 ? { authorizedDatasetIds } : {}),
        ...(snapshotAutoRerankModelId
          ? {
              autoRerankAuthorization: {
                modelId: snapshotAutoRerankModelId,
                datasetGroups: authorizedDatasetGroups
              }
            }
          : {})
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
      // 插件上传到当前 Chat 前缀目录，随 Chat/App 删除按前缀回收，无需临时 TTL。
      expiredTime: null
    });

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
      injectRepo(TeamRepoToken).findNameById({ id: teamId })
    ]);

    if (!team) throw new Error('Team not found');

    const orgInfos = orgs.length
      ? await injectRepo(OrgRepoToken).listNamePathIdsByIds({
          ids: orgs.map((org) => org.orgId)
        })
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
