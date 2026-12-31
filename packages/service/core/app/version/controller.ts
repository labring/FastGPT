import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import type {
  AppVersionDTO,
  AppVersionWorkflowDTO
} from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  isKnownAppTTSConfigType,
  type AppChatConfigType,
  type AppEntityType,
  type AppResourcesType
} from '@fastgpt/global/core/app/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { filterWorkflowEdgesWithExistingNodes } from '@fastgpt/global/common/workflow/connection';
import {
  migrateWorkflowToCurrent,
  normalizeStoredWorkflowTtsForRead
} from '@fastgpt/global/common/workflow/migration';
import {
  LegacyMcpToolSetRuntimeConfigSchema,
  type StoreWorkflowInput
} from '@fastgpt/global/core/workflow/migration/legacy/schema';
import { legacySystemConfigNodeType } from '@fastgpt/global/core/workflow/migration/legacy/systemConfig';
import { migrateSecretStoreToCurrent } from '@fastgpt/global/core/workflow/migration/secret';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum,
  isInteractiveNodeType
} from '@fastgpt/global/core/workflow/node/constant';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  HttpToolSetRuntimeConfigReadSchema,
  HttpToolSetRuntimeConfigSchema,
  type StoreNodeItemReadType,
  type StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import { decodeToolSetNodesFromStorage } from '../jsonSchemaStorage';
import { resolveStoredAppResources } from '../resource/utils';

type VersionResourceSource = Partial<Pick<AppVersionDTO, 'resources' | 'resourceRefs'>>;
export type AppVersionWorkflowInput = Pick<AppVersionDTO, '_id' | 'nodes' | 'edges'> &
  Partial<
    Pick<
      AppVersionDTO,
      'chatConfig' | 'referenceSnapshots' | 'versionName' | 'resources' | 'resourceRefs'
    >
  >;
type NormalizedWorkflow = ReturnType<typeof migrateWorkflowToCurrent>;
type NormalizedReadWorkflow = Omit<NormalizedWorkflow, 'nodes'> & {
  nodes: StoreNodeItemReadType[];
};
export type AppVersionWorkflow = NormalizedReadWorkflow & {
  versionId?: string;
  versionName?: string;
  resources: AppResourcesType;
};
export type AppPublishedWorkflow = Pick<AppVersionWorkflow, 'nodes'>;

const getVersionResourceSnapshot = (
  version: VersionResourceSource,
  nodes: NormalizedReadWorkflow['nodes'],
  chatConfig: NormalizedReadWorkflow['chatConfig']
): AppResourcesType =>
  resolveStoredAppResources({
    resources: version.resources,
    nodes,
    chatConfig,
    resourceRefs: version.resourceRefs
  });

const normalizeToolSetWorkflowNodes = (
  workflow: StoreWorkflowInput,
  appType: AppTypeEnum | undefined
) => {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const decodedNodes = decodeToolSetNodesFromStorage(workflow.nodes);
  const decodedRoot = decodedNodes[0];
  const nodes = (() => {
    if (
      appType !== AppTypeEnum.mcpToolSet ||
      !isRecord(decodedRoot) ||
      decodedRoot.flowNodeType !== FlowNodeTypeEnum.toolSet ||
      decodedRoot.pluginId ||
      !Array.isArray(decodedRoot.inputs)
    ) {
      return decodedNodes;
    }

    const toolConfig = isRecord(decodedRoot.toolConfig) ? decodedRoot.toolConfig : {};
    const input = decodedRoot.inputs[0];
    if (
      toolConfig.mcpToolSet ||
      toolConfig.httpToolSet ||
      toolConfig.systemToolSet ||
      !isRecord(input) ||
      input.key !== NodeInputKeyEnum.toolSetData ||
      !Array.isArray(input.renderTypeList) ||
      !input.renderTypeList.includes(FlowNodeInputTypeEnum.hidden) ||
      !isRecord(input.value)
    ) {
      return decodedNodes;
    }

    // 2025 年的 MCP 源 App 把完整定义存在首个隐藏输入中；只有校验成功才替换，避免误删业务输入。
    const parsed = LegacyMcpToolSetRuntimeConfigSchema.safeParse({
      url: input.value.url,
      headerSecret: migrateSecretStoreToCurrent(input.value.headerSecret),
      toolList: input.value.toolList
    });
    if (!parsed.success) return decodedNodes;

    return [
      {
        ...decodedRoot,
        inputs: decodedRoot.inputs.slice(1),
        toolConfig: { ...toolConfig, mcpToolSet: parsed.data }
      },
      ...decodedNodes.slice(1)
    ];
  })();
  return { isRecord, nodes, root: nodes[0] };
};

const isHttpToolSetExternalOrSummaryConfig = (value: unknown): boolean =>
  isPlainRecord(value) && ('toolId' in value || 'apiSchemaUrl' in value);

const parseHttpToolSetRuntimeConfigForRead = (value: unknown) => {
  // 显式区分外部引用 / 节点内摘要与完整根配置；完整根配置采用默认对象解析以自动剔除未来扩展字段。
  if (isHttpToolSetExternalOrSummaryConfig(value)) return { success: false as const };
  return HttpToolSetRuntimeConfigReadSchema.safeParse(value);
};

const parseHttpToolSetRuntimeConfigForWrite = (value: unknown) => {
  if (isHttpToolSetExternalOrSummaryConfig(value)) return { success: false as const };
  return HttpToolSetRuntimeConfigSchema.strict().safeParse(value);
};

const runToolSetWorkflowMigration = <
  THttpConfig extends NonNullable<
    NonNullable<StoreNodeItemReadType['toolConfig']>['httpToolSet']
  > & {
    toolList: Array<{ name: string; description: string }>;
  },
  TNode extends StoreNodeItemReadType
>(
  workflow: StoreWorkflowInput,
  appType: AppTypeEnum | undefined,
  parseHttpToolSet: (value: unknown) => { success: true; data: THttpConfig } | { success: false },
  attachHttpToolSet: (node: StoreNodeItemType, config: THttpConfig) => TNode
): Omit<NormalizedWorkflow, 'nodes'> & { nodes: Array<StoreNodeItemType | TNode> } => {
  const { isRecord, nodes, root } = normalizeToolSetWorkflowNodes(workflow, appType);
  const rootToolSet = (() => {
    if (
      !isRecord(root) ||
      root.flowNodeType !== FlowNodeTypeEnum.toolSet ||
      root.pluginId ||
      !isRecord(root.toolConfig)
    ) {
      return;
    }

    if (appType === AppTypeEnum.mcpToolSet) {
      const parsed = LegacyMcpToolSetRuntimeConfigSchema.safeParse(root.toolConfig.mcpToolSet);
      if (!parsed.success) return;
      return {
        node: root,
        toolConfig: root.toolConfig,
        key: 'mcpToolSet' as const,
        config: parsed.data,
        summary: {
          url: parsed.data.url,
          toolList: parsed.data.toolList.map(({ name, description }) => ({ name, description }))
        }
      };
    }

    if (appType === AppTypeEnum.httpToolSet) {
      const parsed = parseHttpToolSet(root.toolConfig.httpToolSet);
      if (!parsed.success) return;
      return {
        node: root,
        toolConfig: root.toolConfig,
        key: 'httpToolSet' as const,
        config: parsed.data,
        summary: {
          toolList: parsed.data.toolList.map(({ name, description }) => ({ name, description }))
        }
      };
    }
  })();

  const nodesForMigration = rootToolSet
    ? [
        {
          ...rootToolSet.node,
          toolConfig: {
            ...rootToolSet.toolConfig,
            [rootToolSet.key]: rootToolSet.summary
          }
        },
        ...nodes.slice(1)
      ]
    : nodes;
  const normalized = migrateWorkflowToCurrent({
    ...workflow,
    nodes: nodesForMigration
  });
  if (!rootToolSet) return normalized;

  return {
    ...normalized,
    nodes: normalized.nodes.map((node, index) => {
      if (index !== 0) return node;
      if (rootToolSet.key === 'mcpToolSet') {
        return {
          ...node,
          toolConfig: { ...node.toolConfig, mcpToolSet: rootToolSet.config }
        };
      }
      return attachHttpToolSet(node, rootToolSet.config);
    })
  };
};

/** 持久化读路径归一化：工具集 App 根节点临时压缩为摘要通过迁移后恢复完整配置，HTTP 工具集按读契约兼容未知 `staticBody.type` 与未来扩展字段。 */
export const normalizeAppWorkflow = (
  workflow: StoreWorkflowInput,
  appType?: AppTypeEnum
): NormalizedReadWorkflow =>
  runToolSetWorkflowMigration(
    workflow,
    appType,
    parseHttpToolSetRuntimeConfigForRead,
    (node, config): StoreNodeItemReadType => ({
      ...node,
      toolConfig: { ...node.toolConfig, httpToolSet: config }
    })
  );

/** 写入路径归一化（创建/发布）：严格按写契约校验 HTTP 工具集根节点，拒绝未知 `staticBody.type` 落库。 */
export const normalizeAppWorkflowForWrite = (
  workflow: StoreWorkflowInput,
  appType?: AppTypeEnum
): NormalizedWorkflow =>
  runToolSetWorkflowMigration(
    workflow,
    appType,
    parseHttpToolSetRuntimeConfigForWrite,
    (node, config): StoreNodeItemType => ({
      ...node,
      toolConfig: { ...node.toolConfig, httpToolSet: config }
    })
  );

/** 读历史工作流时清理悬挂边并对未知 TTS 模式降级为 none，使旧客户端可安全读取；新写入仍走严格校验。 */
const normalizeStoredVersionWorkflow = (
  { nodes, edges, chatConfig, referenceSnapshots }: Parameters<typeof normalizeAppWorkflow>[0],
  appType?: AppTypeEnum
) => {
  const workflow = normalizeAppWorkflow(
    normalizeStoredWorkflowTtsForRead({ nodes, edges, chatConfig, referenceSnapshots }),
    appType
  );
  return { ...workflow, edges: filterWorkflowEdgesWithExistingNodes(workflow) };
};

/** 从持久化版本读取原始 `ttsConfig`（优先顶层 `chatConfig.ttsConfig`，缺失时回退历史 `userGuide` 节点 `tts` 输入）。 */
const extractPersistedTtsConfig = (
  version?: Pick<AppVersionDTO, 'chatConfig' | 'nodes'> | null
): Record<string, unknown> | undefined => {
  if (isPlainRecord(version?.chatConfig) && isPlainRecord(version.chatConfig.ttsConfig)) {
    return version.chatConfig.ttsConfig;
  }

  if (!Array.isArray(version?.nodes)) return undefined;
  const systemConfigNode = version.nodes.find(
    (node) => isPlainRecord(node) && node.flowNodeType === legacySystemConfigNodeType
  );
  if (!isPlainRecord(systemConfigNode) || !Array.isArray(systemConfigNode.inputs)) {
    return undefined;
  }
  const ttsInput = systemConfigNode.inputs.find(
    (input) => isPlainRecord(input) && input.key === NodeInputKeyEnum.tts
  );
  return isPlainRecord(ttsInput) && isPlainRecord(ttsInput.value) ? ttsInput.value : undefined;
};

/** 提取持久化版本中未登记（不支持）的原始 `ttsConfig`；缺失或使用已知模式时返回 `undefined`。 */
const extractUnknownPersistedTtsConfig = (
  version?: Pick<AppVersionDTO, 'chatConfig' | 'nodes'> | null
): Record<string, unknown> | undefined => {
  const persistedTtsConfig = extractPersistedTtsConfig(version);
  if (!persistedTtsConfig || isKnownAppTTSConfigType(persistedTtsConfig.type)) {
    return undefined;
  }
  return persistedTtsConfig;
};

const isSameJsonValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => isSameJsonValue(item, right[index]))
    );
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.hasOwn(right, key) && isSameJsonValue(left[key], right[key])
    );
  }
  return false;
};

/**
 * 保存或发布版本时保护原持久化记录中的未知 `ttsConfig.type`：
 * 详情读路径已将不支持的播报模式（如 `future_tts`）降级展示为 `'none'`；
 * 当编辑器仅修改其他配置而回传缺省或 `'none'` 时，保留来源版本的原 `ttsConfig` 不被静默覆写为 `'none'`；
 * 仅当用户显式切换为当前支持的启用模式（`'web'` / `'model'`）时按新配置覆盖。
 */
export const preserveUnknownPersistedTtsConfig = ({
  previousVersion,
  nextChatConfig
}: {
  previousVersion?: Pick<AppVersionDTO, 'chatConfig' | 'nodes'> | null;
  nextChatConfig: AppChatConfigType;
}): Record<string, unknown> => {
  const persistedTtsConfig = extractUnknownPersistedTtsConfig(previousVersion);
  if (!persistedTtsConfig) {
    return nextChatConfig;
  }

  const nextTtsType = nextChatConfig.ttsConfig?.type;
  if (nextTtsType !== undefined && nextTtsType !== 'none') {
    return nextChatConfig;
  }

  return {
    ...nextChatConfig,
    ttsConfig: persistedTtsConfig
  };
};

/** 按权威发布指针与最新版本索引查询应用当前正式发布版本 ID（仅查 ID 零大字段开销）。 */
export const getAppPublishedVersionId = async ({
  appId,
  tx
}: {
  appId: string;
  tx?: DbSession;
}): Promise<string | undefined> => {
  const normalizedAppId = String(appId);
  if (!isValidEntityId(normalizedAppId)) return undefined;
  const app = await injectRepo(AppRepoToken).findPublishedPointerById({
    id: normalizedAppId,
    tx,
    useReadReplica: false
  });
  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const pointerVersionId =
    app?.publishedVersionId && isValidEntityId(String(app.publishedVersionId))
      ? await appVersionRepo.findIdByIdAndAppId({
          id: String(app.publishedVersionId),
          appId: normalizedAppId,
          tx,
          useReadReplica: false
        })
      : null;
  const versionId =
    pointerVersionId ??
    (await appVersionRepo.findLatestPublishedIdByAppId({
      appId: normalizedAppId,
      tx,
      useReadReplica: false
    }));
  return versionId ? String(versionId) : undefined;
};

/** 在同一事务内读取应用当前正式发布版本（优先 `publishedVersionId`，回退最新 `isPublish` 版本）。 */
export const getAppPublishedVersion = async ({
  appId,
  publishedVersionId,
  tx
}: {
  appId: string;
  publishedVersionId?: unknown;
  tx?: DbSession;
}): Promise<AppVersionDTO | null> => {
  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const pointerVersion =
    publishedVersionId && isValidEntityId(String(publishedVersionId))
      ? await appVersionRepo.findByIdAndAppId({
          id: String(publishedVersionId),
          appId: String(appId),
          tx
        })
      : null;
  if (pointerVersion) return pointerVersion;
  return appVersionRepo.findLatestPublishedByAppId({
    appId: String(appId),
    tx
  });
};

/**
 * 在保存/发布事务内按实际载入的来源版本解析并保护未登记 `ttsConfig`：
 * - 用户显式切换为 `'web'` / `'model'` 时直接采用新配置；
 * - 传入 `sourceVersionId` 时严格按 `(appId, sourceVersionId)` 溯源；若来源版本已不存在/不属于当前应用且线上/草稿含未登记语音配置，则拒绝并提示刷新；
 * - 兼容旧客户端省略 `sourceVersionId`：若最新草稿与当前发布版在未登记语音配置上存在分歧（无法判定编辑基线），拒绝覆盖并提示刷新；无分歧或仅单一版本时安全保留。
 */
export const resolveChatConfigTtsForSave = async ({
  appId,
  publishedVersionId,
  sourceVersionId,
  draftVersion,
  nextChatConfig,
  tx
}: {
  appId: string;
  publishedVersionId?: unknown;
  sourceVersionId?: string;
  draftVersion?: AppVersionDTO | null;
  nextChatConfig: AppChatConfigType;
  tx?: DbSession;
}): Promise<Record<string, unknown>> => {
  const nextTtsType = nextChatConfig.ttsConfig?.type;
  if (nextTtsType !== undefined && nextTtsType !== 'none') {
    return nextChatConfig;
  }

  const loadPublishedVersion = async (): Promise<AppVersionDTO | null> => {
    const pointerId = tx
      ? (await injectRepo(AppRepoToken).findPublishedPointerById({ id: String(appId), tx }))
          ?.publishedVersionId
      : publishedVersionId;
    if (
      draftVersion?.isPublish === true &&
      (!pointerId || normalizeEntityId(draftVersion._id) === normalizeEntityId(String(pointerId)))
    ) {
      return draftVersion;
    }
    return getAppPublishedVersion({ appId, publishedVersionId: pointerId, tx });
  };

  if (sourceVersionId) {
    const sourceVersion =
      draftVersion && normalizeEntityId(draftVersion._id) === normalizeEntityId(sourceVersionId)
        ? draftVersion
        : await injectRepo(AppVersionRepoToken).findByIdAndAppId({
            id: sourceVersionId,
            appId: String(appId),
            tx
          });

    if (sourceVersion) {
      return preserveUnknownPersistedTtsConfig({
        previousVersion: sourceVersion,
        nextChatConfig
      });
    }

    const draftUnknown = extractUnknownPersistedTtsConfig(draftVersion);
    const publishedUnknown =
      draftUnknown !== undefined
        ? undefined
        : extractUnknownPersistedTtsConfig(await loadPublishedVersion());
    if (draftUnknown !== undefined || publishedUnknown !== undefined) {
      throw i18nT('app:version_source_reload_tip');
    }
    return nextChatConfig;
  }

  const draftUnknown = extractUnknownPersistedTtsConfig(draftVersion);
  const publishedVersion = await loadPublishedVersion();
  const publishedUnknown = extractUnknownPersistedTtsConfig(publishedVersion);

  if (draftUnknown === undefined && publishedUnknown === undefined) {
    return nextChatConfig;
  }

  const hasBothDistinctVersions =
    Boolean(draftVersion) &&
    Boolean(publishedVersion) &&
    normalizeEntityId(draftVersion!._id) !== normalizeEntityId(publishedVersion!._id);

  if (hasBothDistinctVersions && !isSameJsonValue(draftUnknown, publishedUnknown)) {
    throw i18nT('app:version_source_reload_tip');
  }

  return {
    ...nextChatConfig,
    ttsConfig: draftUnknown ?? publishedUnknown
  };
};

/**
 * 标准化单条 Version 记录的工作流及其资源快照。
 * 历史版本只迁移该版本自身的系统配置节点，不继承当前应用 chatConfig，
 * 避免当前配置占位导致该版本中的欢迎语、定时任务等旧值被丢弃。
 * 缺失或非法的 resources 会按该版本内容回退提取，确保快照始终合法。
 */
export const normalizeAppVersionWorkflow = (
  version: AppVersionWorkflowInput,
  appType?: AppTypeEnum
): AppVersionWorkflow => {
  // 历史版本只迁移该版本自身的系统配置节点，不继承当前应用 chatConfig，
  // 避免当前配置占位导致该版本中的欢迎语、定时任务等旧值被丢弃。
  const normalizedWorkflow = normalizeStoredVersionWorkflow(version, appType);
  return {
    versionId: String(version._id),
    versionName: version.versionName,
    resources: getVersionResourceSnapshot(
      version,
      normalizedWorkflow.nodes,
      normalizedWorkflow.chatConfig
    ),
    ...normalizedWorkflow
  };
};

const emptyVersionWorkflow = (): AppVersionWorkflow => {
  const normalizedWorkflow = migrateWorkflowToCurrent({
    nodes: [],
    edges: [],
    chatConfig: undefined
  });
  return {
    versionId: undefined,
    versionName: undefined,
    resources: [] as AppResourcesType,
    ...normalizedWorkflow
  };
};

export type AppVersionLookupApp = Partial<AppEntityType> & {
  _id: string;
} & Partial<Pick<AppVersionSchemaType, 'chatConfig' | 'referenceSnapshots'>> & {
    /** @deprecated 仅用于无正式 Version 历史应用的迁移窗口兼容。 */
    edges?: AppVersionSchemaType['edges'] | unknown[];
    /** @deprecated 仅用于无正式 Version 历史应用的迁移窗口兼容。 */
    modules?: AppVersionSchemaType['nodes'] | unknown[];
    /** @deprecated 仅用于无正式 Version 历史应用的迁移窗口兼容。 */
    resourceRefs?: unknown;
  };

const loadApp = async ({
  appId,
  app,
  tx
}: {
  appId: string;
  app?: AppVersionLookupApp;
  tx?: DbSession;
}) =>
  tx
    ? await injectRepo(AppRepoToken).findById({ id: appId, tx })
    : (app ?? (await injectRepo(AppRepoToken).findById({ id: appId })));

/** Version 不保存 App.type；调用方未提供 App 时只查询该字段供根节点归一化。 */
const loadAppType = async ({
  appId,
  app,
  tx
}: {
  appId: string;
  app?: AppVersionLookupApp;
  tx?: DbSession;
}) =>
  app?.type ??
  (await injectRepo(AppRepoToken).findTypeById({ id: appId, ...(tx ? { tx } : {}) })) ??
  undefined;

/**
 * 在非阻塞迁移窗口内读取无正式 Version 应用的旧工作流。
 * 草稿 Version 不能替代旧代码实际运行的 App 图；迁移补出正式 Version 后停止 fallback。
 */
const normalizeLegacyAppWorkflow = (app?: AppVersionLookupApp | null): AppVersionWorkflow => {
  if (!app) return emptyVersionWorkflow();

  const normalizedWorkflow = normalizeStoredVersionWorkflow(
    {
      nodes: Array.isArray(app.modules) ? (app.modules as StoreWorkflowInput['nodes']) : [],
      edges: Array.isArray(app.edges) ? (app.edges as StoreWorkflowInput['edges']) : [],
      chatConfig: app.chatConfig,
      referenceSnapshots: app.referenceSnapshots
    },
    app.type
  );
  return {
    versionId: undefined,
    versionName: undefined,
    resources: resolveStoredAppResources({
      nodes: normalizedWorkflow.nodes,
      chatConfig: normalizedWorkflow.chatConfig,
      resourceRefs: app.resourceRefs
    }),
    ...normalizedWorkflow
  };
};

/**
 * 读取当前正式工作流：优先 publishedVersionId，否则最新 isPublish Version。
 * 传入 `tx` 时在事务快照内重新读取发布指针与版本内容，保证并发更新满足 DAL §4.1（I2）。
 * 找不到正式 Version 时为尚未补建的历史 App 读取旧图；已有草稿不能让线上应用变空。
 */
export const getAppPublishedWorkflow = async ({
  appId,
  app,
  tx
}: {
  appId: string;
  app?: AppVersionLookupApp;
  tx?: DbSession;
}) => {
  if (tx) {
    const pointer = await injectRepo(AppRepoToken).findPublishedPointerById({ id: appId, tx });
    const version = await getAppPublishedVersion({
      appId: String(appId),
      publishedVersionId: pointer?.publishedVersionId,
      tx
    });
    if (version) return normalizeAppVersionWorkflow(version, await loadAppType({ appId, app, tx }));
    const migrationApp = await injectRepo(AppRepoToken).findById({ id: appId, tx });
    return normalizeLegacyAppWorkflow(migrationApp);
  }

  const migrationApp = await loadApp({ appId, app });
  const version = await getAppPublishedVersion({
    appId: String(appId),
    publishedVersionId: migrationApp?.publishedVersionId
  });

  if (version) return normalizeAppVersionWorkflow(version, migrationApp?.type);
  return normalizeLegacyAppWorkflow(migrationApp);
};

/** 读取当前正式工作流（非事务便捷入口，复用 `getAppPublishedWorkflow`）。 */
export const getAppLatestVersion = async (appId: string, app?: AppVersionLookupApp) =>
  getAppPublishedWorkflow({ appId, app });

/**
 * 读取编辑器工作副本：始终取该 App 最新写入的 Version，包含自动保存记录。
 * 找不到 Version 时仅为尚未补建 Version 的历史 App 读取旧图，避免保存空图抢先生成 Version。
 */
export const getAppDraftWorkflow = async (appId: string, app?: AppVersionLookupApp) => {
  const draft = await getAppDraftVersion(appId);
  if (draft) return normalizeAppVersionWorkflow(draft, await loadAppType({ appId, app }));
  const migrationApp = await loadApp({ appId, app });
  return normalizeLegacyAppWorkflow(migrationApp);
};

/**
 * 统一解析保存/发布时的凭据回填来源工作流：
 * - 显式传入 `sourceVersionId` 时严格按 `(appId, sourceVersionId)` 定位；来源已失效且本次提交含脱敏占位时提示刷新重载，避免静默借用其他草稿；
 * - 未传 `sourceVersionId` 时复用当前事务快照 `draftVersion`，若历史应用尚未生成任何 Version 则与 `getAppDraftWorkflow` 对齐，回退读取旧 `App` 图。
 */
export const resolveAppSecretSourceWorkflow = async ({
  appId,
  app,
  sourceVersionId,
  draftVersion,
  hasMaskedSecrets,
  tx
}: {
  appId: string;
  app?: AppVersionLookupApp;
  sourceVersionId?: string;
  draftVersion?: AppVersionDTO | null;
  hasMaskedSecrets: boolean;
  tx?: DbSession;
}): Promise<AppVersionWorkflow | undefined> => {
  if (sourceVersionId) {
    const sourceVersion =
      draftVersion && normalizeEntityId(draftVersion._id) === normalizeEntityId(sourceVersionId)
        ? draftVersion
        : await injectRepo(AppVersionRepoToken).findByIdAndAppId({
            id: sourceVersionId,
            appId: String(appId),
            tx
          });
    if (sourceVersion) {
      return normalizeAppVersionWorkflow(sourceVersion, await loadAppType({ appId, app, tx }));
    }
    if (hasMaskedSecrets) {
      throw new UserConfigError(i18nT('app:secret_source_version_reload_tip'));
    }
    return undefined;
  }

  if (draftVersion) {
    return normalizeAppVersionWorkflow(draftVersion, await loadAppType({ appId, app, tx }));
  }

  const migrationApp = await loadApp({ appId, app, tx });
  if (!migrationApp) return undefined;
  return normalizeLegacyAppWorkflow(migrationApp);
};

/** 读取当前最新 Version，作为保存增量鉴权的 baseline。 */
export const getAppDraftVersion = async (appId: string, tx?: DbSession) => {
  return injectRepo(AppVersionRepoToken).findLatestByAppId({
    appId: String(appId),
    tx
  });
};

/**
 * 在同一事务内更新当前正式 Version，并用 App 正式版本指针做 CAS。
 * ToolSet 没有独立草稿生命周期；无有效指针时只回退到最新正式版本，并在成功后补齐指针。
 * 并发发布改变指针时更新条件不再命中，交给事务入口重试，避免把工具配置写入旧版本。
 */
export const updateAppPublishedVersion = async ({
  appId,
  nodes,
  resources,
  tx
}: {
  appId: string;
  nodes: AppVersionSchemaType['nodes'];
  resources: AppResourcesType;
  tx: DbSession;
}) => {
  const appRepo = injectRepo(AppRepoToken);
  const app = await appRepo.findPublishedPointerById({ id: appId, tx });
  if (!app) throw AppErrEnum.unExist;

  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const pointerVersionId =
    app.publishedVersionId && isValidEntityId(String(app.publishedVersionId))
      ? await appVersionRepo.findIdByIdAndAppId({
          id: String(app.publishedVersionId),
          appId: String(appId),
          tx
        })
      : null;
  const versionId =
    pointerVersionId ??
    (await appVersionRepo.findLatestPublishedIdByAppId({
      appId: String(appId),
      tx
    }));

  if (!versionId) throw AppErrEnum.unExist;

  const versionUpdated = await appVersionRepo.updateNodesAndResourcesByIdAndAppId({
    id: versionId,
    appId: String(appId),
    data: { nodes, resources },
    tx
  });
  if (!versionUpdated) {
    throw new DbTransactionConflictError(
      new Error('Published app version changed during tool set update')
    );
  }

  const expectedPublishedVersionId =
    app.publishedVersionId && isValidEntityId(String(app.publishedVersionId))
      ? app.publishedVersionId
      : undefined;
  const shouldRepairPublishedVersion = !pointerVersionId;
  const pointerUpdated = await appRepo.repairOrTouchPublishedVersion({
    appId,
    expectedPublishedVersionId,
    repairPublishedVersionId: shouldRepairPublishedVersion ? versionId : undefined,
    updateTime: new Date(),
    tx
  });
  if (!pointerUpdated) {
    throw new DbTransactionConflictError(
      new Error('Published app version pointer changed during tool set update')
    );
  }

  return versionId;
};

/** 批量读取 App 当前正式 Version，供运行时入口复用同一份版本选择逻辑。 */
export const getAppPublishedWorkflowMap = async (
  apps: AppEntityType[]
): Promise<Map<string, AppPublishedWorkflow>> => {
  if (apps.length === 0) return new Map<string, AppPublishedWorkflow>();

  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const pointerIds = apps
    .map((app) => app.publishedVersionId)
    .filter((id): id is NonNullable<typeof id> => !!id && isValidEntityId(String(id)))
    .map((id) => String(id));

  const versionById = new Map<string, AppVersionWorkflowDTO>();
  const versionByAppId = new Map<string, AppVersionWorkflowDTO>();

  if (pointerIds.length > 0) {
    const versions = await appVersionRepo.findWorkflowsByIds({ ids: pointerIds });
    versions.forEach((version) => versionById.set(normalizeEntityId(version._id), version));
  }

  const isPointerVersionForApp = (
    app: AppEntityType,
    version?: AppVersionWorkflowDTO
  ): version is AppVersionWorkflowDTO =>
    !!version && normalizeEntityId(version.appId) === normalizeEntityId(String(app._id));

  const appsNeedingLatestPublish = apps
    .filter((app) => {
      if (!app.publishedVersionId || !isValidEntityId(String(app.publishedVersionId))) {
        return true;
      }
      return !isPointerVersionForApp(
        app,
        versionById.get(normalizeEntityId(String(app.publishedVersionId)))
      );
    })
    .map((app) => String(app._id));

  if (appsNeedingLatestPublish.length > 0) {
    const latestPublished = await appVersionRepo.findLatestPublishedWorkflowsByAppIds({
      appIds: appsNeedingLatestPublish
    });
    latestPublished.forEach((version) =>
      versionByAppId.set(normalizeEntityId(version.appId), version)
    );
  }

  return new Map(
    apps.map((app) => {
      const pointerVersion = app.publishedVersionId
        ? versionById.get(normalizeEntityId(String(app.publishedVersionId)))
        : undefined;
      const version = isPointerVersionForApp(app, pointerVersion)
        ? pointerVersion
        : versionByAppId.get(normalizeEntityId(String(app._id)));
      return [
        String(app._id),
        { nodes: version ? normalizeStoredVersionWorkflow(version, app.type).nodes : [] }
      ];
    })
  );
};

/**
 * 评测选应用会过滤含表单输入 / 用户选择等交互节点的工作流。
 * 只扫传入应用列表中 publishedVersionId 对应 Version 的 nodes，不读 App.modules。
 */
export const getInteractiveAppIdSet = async (
  apps: Array<{ _id: unknown; publishedVersionId?: unknown }>
): Promise<Set<string>> => {
  const pointerIds = apps
    .map((app) => app.publishedVersionId)
    .filter((id): id is NonNullable<typeof id> => !!id && isValidEntityId(String(id)))
    .map((id) => String(id));
  if (pointerIds.length === 0) return new Set<string>();

  const versions = await injectRepo(AppVersionRepoToken).findNodesByIds({ ids: pointerIds });
  const versionById = new Map(versions.map((version) => [normalizeEntityId(version._id), version]));
  const ids = new Set<string>();

  for (const app of apps) {
    const version = app.publishedVersionId
      ? versionById.get(normalizeEntityId(String(app.publishedVersionId)))
      : undefined;
    if (!version || normalizeEntityId(version.appId) !== normalizeEntityId(String(app._id))) {
      continue;
    }
    if (
      (version.nodes ?? []).some(
        (node) =>
          isPlainRecord(node) &&
          typeof node.flowNodeType === 'string' &&
          isInteractiveNodeType(node.flowNodeType)
      )
    ) {
      ids.add(String(app._id));
    }
  }

  return ids;
};

export const getAppVersionById = async ({
  appId,
  versionId,
  app
}: {
  appId: string;
  versionId?: string;
  app?: AppVersionLookupApp;
}) => {
  if (versionId && isValidEntityId(versionId)) {
    const version = await injectRepo(AppVersionRepoToken).findByIdAndAppId({
      id: versionId,
      appId: String(appId)
    });

    if (version) return normalizeAppVersionWorkflow(version, await loadAppType({ appId, app }));
  }

  return getAppLatestVersion(appId, app);
};

export const checkIsLatestVersion = async ({
  appId,
  versionId
}: {
  appId: string;
  versionId: string;
}) => {
  if (!isValidEntityId(versionId)) {
    return false;
  }
  const hasNewerPublished = await injectRepo(AppVersionRepoToken).existsPublishedAfterId({
    appId: String(appId),
    afterId: versionId
  });

  return !hasNewerPublished;
};
