import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { type AppResourcesType, type AppSchemaType } from '@fastgpt/global/core/app/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { filterWorkflowEdgesWithExistingNodes } from '@fastgpt/global/common/workflow/connection';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import {
  LegacyMcpToolSetRuntimeConfigSchema,
  type StoreWorkflowInput
} from '@fastgpt/global/core/workflow/migration/legacy/schema';
import { migrateSecretStoreToCurrent } from '@fastgpt/global/core/workflow/migration/secret';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum,
  isInteractiveNodeType
} from '@fastgpt/global/core/workflow/node/constant';
import { HttpToolSetRuntimeConfigSchema } from '@fastgpt/global/core/workflow/type/node';
import { Types, type ClientSession } from '../../../common/mongo';
import type { FilterQuery } from 'mongoose';
import { MongoTransactionConflictError } from '../../../common/mongo/sessionRun';
import { decodeToolSetNodesFromStorage } from '../jsonSchemaStorage';
import { resolveStoredAppResources } from '../resource/utils';
import { MongoApp } from '../schema';
import { MongoAppVersion } from './schema';

type VersionResourceSource = Pick<AppVersionSchemaType, 'nodes' | 'chatConfig' | 'resources'> & {
  resourceRefs?: unknown;
};
type NormalizedWorkflow = ReturnType<typeof migrateWorkflowToCurrent>;
export type AppVersionWorkflow = NormalizedWorkflow & {
  versionId?: string;
  versionName?: string;
  resources: AppResourcesType;
};
export type AppPublishedWorkflow = Pick<AppVersionSchemaType, 'nodes'>;

const getVersionResourceSnapshot = (
  version: VersionResourceSource,
  nodes = version.nodes,
  chatConfig = version.chatConfig
): AppResourcesType =>
  resolveStoredAppResources({
    resources: version.resources,
    nodes,
    chatConfig,
    resourceRefs: version.resourceRefs
  });

/** 工具集 App 根节点通过严格迁移时临时压缩为摘要，归一化后恢复完整运行配置。 */
export const normalizeAppWorkflow = (workflow: StoreWorkflowInput, appType?: AppTypeEnum) => {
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
  const root = nodes[0];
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
      const parsed = HttpToolSetRuntimeConfigSchema.strict().safeParse(root.toolConfig.httpToolSet);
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
      return {
        ...node,
        toolConfig: { ...node.toolConfig, httpToolSet: rootToolSet.config }
      };
    })
  };
};

/** 读历史工作流时清理悬挂边，使旧客户端可原样保存。新写入仍检查完整结构。 */
const normalizeStoredVersionWorkflow = (
  { nodes, edges, chatConfig, referenceSnapshots }: Parameters<typeof normalizeAppWorkflow>[0],
  appType?: AppTypeEnum
) => {
  const workflow = normalizeAppWorkflow({ nodes, edges, chatConfig, referenceSnapshots }, appType);
  return { ...workflow, edges: filterWorkflowEdgesWithExistingNodes(workflow) };
};

/**
 * 标准化单条 Version 记录的工作流及其资源快照。
 * 历史版本只迁移该版本自身的系统配置节点，不继承当前应用 chatConfig，
 * 避免当前配置占位导致该版本中的欢迎语、定时任务等旧值被丢弃。
 * 缺失或非法的 resources 会按该版本内容回退提取，确保快照始终合法。
 */
export const normalizeAppVersionWorkflow = (
  version: AppVersionSchemaType,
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

export type AppVersionLookupApp = AppSchemaType &
  Partial<Pick<AppVersionSchemaType, 'edges' | 'chatConfig' | 'referenceSnapshots'>> & {
    /** @deprecated 仅用于无正式 Version 历史应用的迁移窗口兼容。 */
    modules?: AppVersionSchemaType['nodes'];
    /** @deprecated 仅用于无正式 Version 历史应用的迁移窗口兼容。 */
    resourceRefs?: unknown;
  };

const loadApp = async (appId: string, app?: AppVersionLookupApp) =>
  app ?? ((await MongoApp.findById(appId).lean()) as AppVersionLookupApp | null | undefined);

/** Version 不保存 App.type；调用方未提供 App 时只查询该字段供根节点归一化。 */
const loadAppType = async (appId: string, app?: AppVersionLookupApp) =>
  app?.type ?? (await MongoApp.findById(appId, 'type').lean())?.type;

/**
 * 在非阻塞迁移窗口内读取无正式 Version 应用的旧工作流。
 * 草稿 Version 不能替代旧代码实际运行的 App 图；迁移补出正式 Version 后停止 fallback。
 */
const normalizeLegacyAppWorkflow = (app?: AppVersionLookupApp | null): AppVersionWorkflow => {
  if (!app) return emptyVersionWorkflow();

  const normalizedWorkflow = normalizeStoredVersionWorkflow(
    {
      nodes: Array.isArray(app.modules) ? app.modules : [],
      edges: Array.isArray(app.edges) ? app.edges : [],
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
 * 找不到正式 Version 时为尚未补建的历史 App 读取旧图；已有草稿不能让线上应用变空。
 */
export const getAppLatestVersion = async (appId: string, app?: AppVersionLookupApp) => {
  const migrationApp = await loadApp(appId, app);
  const publishedVersion =
    migrationApp?.publishedVersionId &&
    Types.ObjectId.isValid(String(migrationApp.publishedVersionId))
      ? await MongoAppVersion.findOne({
          _id: migrationApp.publishedVersionId,
          appId
        }).lean()
      : null;
  const version =
    publishedVersion ??
    (await MongoAppVersion.findOne({
      appId,
      isPublish: true
    })
      .sort({
        time: -1,
        _id: -1
      })
      .lean());

  if (version) return normalizeAppVersionWorkflow(version, migrationApp?.type);
  return normalizeLegacyAppWorkflow(migrationApp);
};

/**
 * 读取编辑器工作副本：始终取该 App 最新写入的 Version，包含自动保存记录。
 * 找不到 Version 时仅为尚未补建 Version 的历史 App 读取旧图，避免保存空图抢先生成 Version。
 */
export const getAppDraftWorkflow = async (appId: string, app?: AppVersionLookupApp) => {
  const draft = await getAppDraftVersion(appId);
  if (draft) return normalizeAppVersionWorkflow(draft, await loadAppType(appId, app));
  const migrationApp = await loadApp(appId, app);
  return normalizeLegacyAppWorkflow(migrationApp);
};

/** 读取当前最新 Version，作为保存增量鉴权的 baseline。 */
export const getAppDraftVersion = async (appId: string, session?: ClientSession) => {
  const query = MongoAppVersion.findOne({ appId }).sort({ time: -1, _id: -1 });
  if (session) query.session(session);
  return query.lean();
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
  session,
  nodeFence
}: {
  appId: string;
  nodes: AppVersionSchemaType['nodes'];
  resources: AppResourcesType;
  session: ClientSession;
  /**
   * OAuth 节点保存围栏：整图写入前确认该节点 credentialSeq 未变化。
   * 刷新令牌会 `$inc credentialSeq`，命中失败时由事务重试重新合并，避免覆盖新 token。
   */
  nodeFence?: { nodeId: string; credentialSeq: number };
}) => {
  const app = await MongoApp.findById(appId, 'publishedVersionId').session(session).lean();
  if (!app) throw AppErrEnum.unExist;

  const pointerVersion =
    app.publishedVersionId && Types.ObjectId.isValid(String(app.publishedVersionId))
      ? await MongoAppVersion.findOne(
          {
            _id: app.publishedVersionId,
            appId
          },
          '_id'
        )
          .session(session)
          .lean()
      : null;
  const version =
    pointerVersion ??
    (await MongoAppVersion.findOne(
      {
        appId,
        isPublish: true
      },
      '_id'
    )
      .sort({ time: -1, _id: -1 })
      .session(session)
      .lean());

  if (!version) throw AppErrEnum.unExist;

  const versionFilter: FilterQuery<AppVersionSchemaType> = {
    _id: version._id,
    appId
  };
  if (nodeFence) {
    versionFilter.nodes = {
      $elemMatch: {
        nodeId: nodeFence.nodeId,
        'toolConfig.mcpToolSet.authMode': 'oauth',
        $and: [
          nodeFence.credentialSeq === 0
            ? {
                $or: [
                  { 'toolConfig.mcpToolSet.oauth.credentialSeq': 0 },
                  { 'toolConfig.mcpToolSet.oauth.credentialSeq': { $exists: false } }
                ]
              }
            : { 'toolConfig.mcpToolSet.oauth.credentialSeq': nodeFence.credentialSeq }
        ]
      }
    };
  }

  const versionUpdateResult = await MongoAppVersion.updateOne(
    versionFilter,
    {
      $set: {
        nodes,
        resources
      },
      ...(nodeFence ? { $inc: { nodesRevision: 1 } } : {})
    },
    { session }
  );
  if (versionUpdateResult.matchedCount !== 1) {
    throw new MongoTransactionConflictError(
      new Error('Published app version changed during tool set update')
    );
  }

  const expectedPublishedVersionId =
    app.publishedVersionId && Types.ObjectId.isValid(String(app.publishedVersionId))
      ? app.publishedVersionId
      : undefined;
  const appFilter = expectedPublishedVersionId
    ? {
        _id: appId,
        publishedVersionId: expectedPublishedVersionId
      }
    : {
        _id: appId,
        $or: [{ publishedVersionId: null }, { publishedVersionId: { $exists: false } }]
      };
  const shouldRepairPublishedVersion = !pointerVersion;
  const appUpdateResult = await MongoApp.updateOne(
    appFilter,
    {
      $set: {
        updateTime: new Date(),
        ...(shouldRepairPublishedVersion ? { publishedVersionId: version._id } : {})
      }
    },
    { session }
  );
  if (appUpdateResult.matchedCount !== 1) {
    throw new MongoTransactionConflictError(
      new Error('Published app version pointer changed during tool set update')
    );
  }

  return version._id;
};

/** 批量读取 App 当前正式 Version，供运行时入口复用同一份版本选择逻辑。 */
export const getAppPublishedWorkflowMap = async (
  apps: AppSchemaType[]
): Promise<Map<string, AppPublishedWorkflow>> => {
  if (apps.length === 0) return new Map<string, AppPublishedWorkflow>();

  const pointerIds = apps
    .map((app) => app.publishedVersionId)
    .filter((id): id is NonNullable<typeof id> => !!id && Types.ObjectId.isValid(String(id)));

  const versionById = new Map<string, AppVersionSchemaType>();
  const versionByAppId = new Map<string, AppVersionSchemaType>();

  if (pointerIds.length > 0) {
    const versions = await MongoAppVersion.find({ _id: { $in: pointerIds } }).lean();
    versions.forEach((version) => versionById.set(String(version._id), version));
  }

  const isPointerVersionForApp = (
    app: AppSchemaType,
    version?: AppVersionSchemaType
  ): version is AppVersionSchemaType => !!version && String(version.appId) === String(app._id);

  const appsNeedingLatestPublish = apps
    .filter((app) => {
      if (!app.publishedVersionId || !Types.ObjectId.isValid(String(app.publishedVersionId))) {
        return true;
      }
      return !isPointerVersionForApp(app, versionById.get(String(app.publishedVersionId)));
    })
    .map((app) => app._id);

  if (appsNeedingLatestPublish.length > 0) {
    const latestPublished = await MongoAppVersion.aggregate<{
      _id: unknown;
      doc: AppVersionSchemaType;
    }>([
      {
        $match: {
          appId: {
            $in: appsNeedingLatestPublish.map((id) =>
              Types.ObjectId.isValid(String(id)) ? new Types.ObjectId(String(id)) : id
            )
          },
          isPublish: true
        }
      },
      { $sort: { time: -1, _id: -1 } },
      {
        $group: {
          _id: '$appId',
          doc: { $first: '$$ROOT' }
        }
      }
    ]);
    latestPublished.forEach((item) => versionByAppId.set(String(item._id), item.doc));
  }

  return new Map(
    apps.map((app) => {
      const pointerVersion = app.publishedVersionId
        ? versionById.get(String(app.publishedVersionId))
        : undefined;
      const version = isPointerVersionForApp(app, pointerVersion)
        ? pointerVersion
        : versionByAppId.get(String(app._id));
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
    .filter((id): id is NonNullable<typeof id> => !!id && Types.ObjectId.isValid(String(id)));
  if (pointerIds.length === 0) return new Set<string>();

  const versions = await MongoAppVersion.find(
    { _id: { $in: pointerIds } },
    { _id: 1, appId: 1, nodes: 1 }
  ).lean();
  const versionById = new Map(versions.map((version) => [String(version._id), version]));
  const ids = new Set<string>();

  for (const app of apps) {
    const version = app.publishedVersionId
      ? versionById.get(String(app.publishedVersionId))
      : undefined;
    if (!version || String(version.appId) !== String(app._id)) continue;
    if ((version.nodes ?? []).some((node) => isInteractiveNodeType(node.flowNodeType))) {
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
  if (versionId && Types.ObjectId.isValid(versionId)) {
    const version = await MongoAppVersion.findOne({
      _id: versionId,
      appId
    }).lean();

    if (version) return normalizeAppVersionWorkflow(version, await loadAppType(appId, app));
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
  if (!Types.ObjectId.isValid(versionId)) {
    return false;
  }
  const version = await MongoAppVersion.findOne(
    {
      appId,
      isPublish: true,
      _id: { $gt: new Types.ObjectId(versionId) }
    },
    '_id'
  ).lean();

  return !version;
};
