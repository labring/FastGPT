import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import type { McpOAuthStatusResponseType } from '@fastgpt/global/openapi/core/app/mcpTools/oauth';
import {
  McpOAuthErrorCodeEnum,
  McpOAuthStatusEnum,
  normalizeMcpOAuthClientMode,
  type McpOAuthAuthMode,
  type McpOAuthClientMode
} from '@fastgpt/global/core/app/tool/mcpTool/oauth';
import type {
  McpOAuthClientType,
  McpOAuthServerMetadataType,
  McpToolSetOAuthConfigType
} from '@fastgpt/global/core/app/tool/mcpTool/oauthConfig';
import { McpOAuthApiError } from './errors';
import { MCP_OAUTH_REFRESH_MARGIN_MS } from './token';
import { MongoApp } from '../schema';
import { MongoAppVersion } from '../version/schema';
import { MCP_OAUTH_NODE_MAX_BYTES } from './schema';
import type { ClientSession } from 'mongoose';
import { normalizeMcpResource } from './discovery';

/**
 * 目标版本文档与 OAuth 字段写。
 *
 * 唯一写入口：单条 `updateOne` + `$elemMatch`/arrayFilters + `$inc nodesRevision`。
 * 永不写整个 `nodes`，永不重建版本。
 */

export const seqMatch = (seq: number) =>
  seq === 0
    ? {
        $or: [
          { 'toolConfig.mcpToolSet.oauth.credentialSeq': 0 },
          { 'toolConfig.mcpToolSet.oauth.credentialSeq': { $exists: false } }
        ]
      }
    : { 'toolConfig.mcpToolSet.oauth.credentialSeq': seq };

/** 发布版本解析：`publishedVersionId` 优先，否则最新 `isPublish`。 */
export const getMcpToolSetVersionDoc = async (
  appId: string,
  session?: ClientSession
): Promise<AppVersionSchemaType> => {
  const app = await MongoApp.findById(appId, 'type publishedVersionId')
    .session(session ?? null)
    .lean();
  if (!app) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.appMissing, {
      message: 'App was not found'
    });
  }
  if (app.type !== AppTypeEnum.mcpToolSet) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.notToolset, {
      message: 'App is not an MCP toolset'
    });
  }

  if (app.publishedVersionId) {
    const version = await MongoAppVersion.findOne({
      _id: app.publishedVersionId,
      appId
    })
      .session(session ?? null)
      .lean();
    if (version) return version as AppVersionSchemaType;
  }

  const fallback = await MongoAppVersion.findOne({ appId, isPublish: true })
    .sort({ time: -1, _id: -1 })
    .session(session ?? null)
    .lean();
  if (!fallback) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.appMissing, {
      message: 'Published app version was not found'
    });
  }
  return fallback as AppVersionSchemaType;
};

type ToolSetNodeType = {
  nodeId: string;
  flowNodeType?: string;
  toolConfig?: {
    mcpToolSet?: {
      url?: string;
      authMode?: McpOAuthAuthMode;
      oauth?: McpToolSetOAuthConfigType;
      [key: string]: unknown;
    };
  };
  [key: string]: unknown;
};

export const getToolSetNodes = (version: Pick<AppVersionSchemaType, 'nodes'>): ToolSetNodeType[] =>
  (version.nodes ?? []).filter(
    (node) => node?.flowNodeType === FlowNodeTypeEnum.toolSet
  ) as ToolSetNodeType[];

/** 唯一 toolSet 节点；0 个 → node_not_found；≥2 个 → node_ambiguous。 */
export const resolveMcpOAuthNode = (
  version: Pick<AppVersionSchemaType, 'nodes'>,
  nodeId?: string
): ToolSetNodeType => {
  const nodes = getToolSetNodes(version);

  if (nodeId) {
    const node = nodes.find((item) => item.nodeId === nodeId);
    if (!node) {
      throw new McpOAuthApiError(McpOAuthErrorCodeEnum.nodeNotFound, {
        message: 'OAuth toolset node was not found'
      });
    }
    return node;
  }

  if (nodes.length === 0) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.nodeNotFound, {
      message: 'OAuth toolset node was not found'
    });
  }
  if (nodes.length > 1) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.nodeAmbiguous, {
      message: 'Multiple toolset nodes exist; nodeId is required'
    });
  }
  return nodes[0];
};

export const getNodeMcpToolSet = (node: ToolSetNodeType) => node?.toolConfig?.mcpToolSet;

type CredentialVersionResolver = (appId: string) => Promise<AppVersionSchemaType>;

const resolveMcpOAuthCredentialContextWithResolver = async ({
  appId,
  nodeId,
  version,
  node,
  toolSet,
  resolveVersion,
  visited = new Set<string>()
}: {
  appId: string;
  nodeId: string;
  version: AppVersionSchemaType;
  node: ToolSetNodeType;
  toolSet: NonNullable<ReturnType<typeof getNodeMcpToolSet>>;
  resolveVersion: CredentialVersionResolver;
  visited?: Set<string>;
}): Promise<{
  appId: string;
  nodeId: string;
  version: AppVersionSchemaType;
  node: ToolSetNodeType;
  toolSet: NonNullable<ReturnType<typeof getNodeMcpToolSet>>;
  oauth: NonNullable<ReturnType<typeof getNodeMcpToolSet>>['oauth'];
}> => {
  const oauth = toolSet.oauth;
  const owner = oauth?.credentialOwner;
  if (!owner || (owner.appId === appId && owner.nodeId === node.nodeId)) {
    return { appId, nodeId, version, node, toolSet, oauth };
  }

  const currentKey = `${appId}:${node.nodeId}`;
  if (visited.has(currentKey)) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.reauthRequired, {
      message: 'OAuth credential owner reference is cyclic'
    });
  }
  visited.add(currentKey);

  let resource: string;
  try {
    if (!toolSet.url || typeof owner.resource !== 'string') throw new Error('missing resource');
    resource = normalizeMcpResource(owner.resource);
    if (resource !== normalizeMcpResource(toolSet.url)) throw new Error('resource mismatch');
  } catch {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.reauthRequired, {
      message: 'OAuth credential owner does not match the MCP resource'
    });
  }

  const ownerVersion = await resolveVersion(owner.appId);
  const ownerNode = resolveMcpOAuthNode(ownerVersion, owner.nodeId);
  const ownerToolSet = getNodeMcpToolSet(ownerNode);
  const ownerOAuth = ownerToolSet?.oauth;
  if (
    !ownerToolSet ||
    ownerToolSet.authMode !== 'oauth' ||
    typeof ownerToolSet.url !== 'string' ||
    normalizeMcpResource(ownerToolSet.url) !== resource ||
    !ownerOAuth ||
    (!ownerOAuth.token && !ownerOAuth.credentialOwner) ||
    typeof ownerOAuth.resource !== 'string' ||
    normalizeMcpResource(ownerOAuth.resource) !== resource
  ) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.reauthRequired, {
      message: 'OAuth credential owner is no longer available'
    });
  }

  return resolveMcpOAuthCredentialContextWithResolver({
    appId: owner.appId,
    nodeId: owner.nodeId,
    version: ownerVersion,
    node: ownerNode,
    toolSet: ownerToolSet,
    resolveVersion,
    visited
  });
};

export const resolveMcpOAuthCredentialContext = async ({
  appId,
  nodeId,
  version,
  node,
  toolSet
}: {
  appId: string;
  nodeId: string;
  version: AppVersionSchemaType;
  node: ToolSetNodeType;
  toolSet: NonNullable<ReturnType<typeof getNodeMcpToolSet>>;
}) => {
  return resolveMcpOAuthCredentialContextWithResolver({
    appId,
    nodeId,
    version,
    node,
    toolSet,
    resolveVersion: getMcpToolSetVersionDoc
  });
};

/** start 前置校验：oauth 模式、URL 存在、节点 OAuth 配置 ≤16KB。 */
export const assertMcpOAuthNodeReady = (node: ToolSetNodeType) => {
  const toolSet = getNodeMcpToolSet(node);
  if (!toolSet) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.nodeNotFound, {
      message: 'MCP toolset config was not found'
    });
  }
  if (toolSet.authMode !== 'oauth') {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.notOAuthMode, {
      message: 'MCP toolset is not in oauth mode'
    });
  }
  if (!toolSet.url) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.urlMismatch, {
      message: 'MCP toolset URL is missing'
    });
  }

  const oauthBytes = Buffer.byteLength(JSON.stringify(toolSet.oauth ?? {}), 'utf8');
  if (oauthBytes > MCP_OAUTH_NODE_MAX_BYTES) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.nodeTooLarge, {
      message: 'OAuth config exceeds 16KB'
    });
  }

  return toolSet;
};

/**
 * 唯一 OAuth 字段写入口。
 *
 * `set`/`unset` 的键是 `oauth` 下的相对路径；`nodesRevision` 已在版本 schema
 * 声明，因此写入保持 strict 校验。
 */
export const updateMcpOAuthNodeFields = async ({
  appId,
  nodeId,
  expectedCredentialSeq,
  expectedAuthorizationSeq,
  set,
  unset,
  incrementSeq = false,
  incrementAuthorizationSeq = false,
  leaseOwner
}: {
  appId: string;
  nodeId: string;
  expectedCredentialSeq: number;
  expectedAuthorizationSeq?: number;
  set?: Record<string, unknown>;
  unset?: string[];
  incrementSeq?: boolean;
  incrementAuthorizationSeq?: boolean;
  leaseOwner?: string;
}): Promise<{ matched: boolean }> => {
  const version = await getMcpToolSetVersionDoc(appId);

  const filter = {
    _id: version._id,
    appId,
    nodes: {
      $elemMatch: {
        nodeId,
        'toolConfig.mcpToolSet.authMode': 'oauth',
        $and: [
          seqMatch(expectedCredentialSeq),
          ...(expectedAuthorizationSeq !== undefined
            ? [
                expectedAuthorizationSeq === 0
                  ? {
                      $or: [
                        { 'toolConfig.mcpToolSet.oauth.authorizationSeq': 0 },
                        { 'toolConfig.mcpToolSet.oauth.authorizationSeq': { $exists: false } }
                      ]
                    }
                  : { 'toolConfig.mcpToolSet.oauth.authorizationSeq': expectedAuthorizationSeq }
              ]
            : []),
          ...(leaseOwner ? [{ 'toolConfig.mcpToolSet.oauth.refreshLease.owner': leaseOwner }] : [])
        ]
      }
    }
  };

  const prefix = 'nodes.$[n].toolConfig.mcpToolSet.oauth';
  const $set = Object.fromEntries(
    Object.entries(set ?? {}).map(([key, value]) => [`${prefix}.${key}`, value])
  );
  const $unset = Object.fromEntries((unset ?? []).map((key) => [`${prefix}.${key}`, '']));

  const result = await MongoAppVersion.updateOne(
    filter,
    {
      ...(Object.keys($set).length ? { $set } : {}),
      ...(Object.keys($unset).length ? { $unset } : {}),
      $inc: {
        nodesRevision: 1,
        ...(incrementSeq ? { [`${prefix}.credentialSeq`]: 1 } : {}),
        ...(incrementAuthorizationSeq ? { [`${prefix}.authorizationSeq`]: 1 } : {})
      }
    },
    { arrayFilters: [{ 'n.nodeId': nodeId }] }
  );

  return { matched: result.matchedCount === 1 };
};

export type McpOAuthStatusLastError = McpOAuthStatusResponseType['lastError'];

export const deriveMcpOAuthStatus = ({
  authMode,
  toolSet,
  oauth,
  hasPendingState = false,
  now = Date.now()
}: {
  authMode: McpOAuthAuthMode;
  toolSet: { url?: string };
  oauth?: McpToolSetOAuthConfigType;
  hasPendingState?: boolean;
  now?: number;
}): McpOAuthStatusResponseType => {
  const clientMode: McpOAuthClientMode = normalizeMcpOAuthClientMode(oauth?.clientMode);
  const clientSource = oauth?.clientSource ?? null;
  const issuer = oauth?.issuer ?? null;
  const resource = oauth?.resource ?? null;
  const scope = oauth?.token?.scope ?? null;
  const requestedScope = oauth?.scope ?? null;
  const hasAccessToken = !!oauth?.token?.secret?.access_token;
  const hasRefreshToken = !!oauth?.token?.secret?.refresh_token;
  const hasClientSecret = !!oauth?.client?.clientSecret;
  const expiresAt = oauth?.token?.expiresAt ?? null;
  const refreshDueAt =
    oauth?.token && hasRefreshToken && oauth.token.expiresAt > 0
      ? oauth.token.expiresAt - MCP_OAUTH_REFRESH_MARGIN_MS
      : null;

  const lastError: McpOAuthStatusLastError = oauth?.lastError
    ? {
        code: oauth.lastError.code,
        message: oauth.lastError.code,
        retryable: oauth.lastError.retryable,
        at: oauth.lastError.at,
        ...(oauth.lastError.retryable
          ? { nextRetryAt: oauth.lastError.at + (oauth.lastError.retryAfterMs ?? 0) }
          : {})
      }
    : null;

  const base = {
    schemaVersion: 1 as const,
    authMode,
    clientMode,
    clientSource,
    issuer,
    resource,
    scope,
    requestedScope,
    authorized: false,
    hasAccessToken,
    hasRefreshToken,
    hasClientSecret,
    expiresAt,
    refreshDueAt,
    authorizedAt: oauth?.authorizedAt ?? null,
    authorizedBy: oauth?.authorizedBy ?? null,
    lastError,
    canStart: false,
    canDisconnect: false,
    canResetClient: false,
    updatedAt: now
  };

  if (authMode === 'headers') {
    return {
      ...base,
      state: McpOAuthStatusEnum.headers,
      canStart: false,
      canDisconnect: false,
      canResetClient: false
    };
  }

  const canStart = !!toolSet.url;
  const canDisconnect = hasAccessToken || !!oauth?.credentialOwner;
  const canResetClient = !!oauth?.client || !!oauth?.token || !!oauth?.credentialOwner;
  const withActions = { ...base, canStart, canDisconnect, canResetClient };

  if (!oauth || oauth.schemaVersion !== 1) {
    return { ...withActions, state: McpOAuthStatusEnum.configError };
  }

  // 缺少发现结果且 URL 缺失 → 无法开始，属于配置错误。
  if (!toolSet.url && (!oauth.issuer || !oauth.server)) {
    return { ...withActions, state: McpOAuthStatusEnum.configError };
  }

  if (hasPendingState) {
    return { ...withActions, state: McpOAuthStatusEnum.pendingAuthorization };
  }

  if (oauth.refreshLease && oauth.refreshLease.expiresAt > now) {
    return { ...withActions, state: McpOAuthStatusEnum.refreshing };
  }

  if (lastError && !lastError.retryable) {
    return { ...withActions, state: McpOAuthStatusEnum.reauthRequired };
  }

  if (oauth.credentialOwner && !oauth.client && !oauth.token) {
    return { ...withActions, state: McpOAuthStatusEnum.reauthRequired };
  }

  // client / 非可重试错误的优先级高于 token 可用性：否则 client_missing 永远不会出现，
  // 且持久化的鉴权失败会被一个刚好仍可用的旧 token 掩盖。
  if (toolSet.url && !oauth.client) {
    return { ...withActions, state: McpOAuthStatusEnum.clientMissing };
  }

  if (hasAccessToken) {
    const usable =
      expiresAt === 0 || (expiresAt !== null && expiresAt - now > MCP_OAUTH_REFRESH_MARGIN_MS);
    if (usable) {
      return {
        ...withActions,
        state: McpOAuthStatusEnum.authorized,
        authorized: true,
        canDisconnect: true
      };
    }
  }

  if (
    hasAccessToken &&
    hasRefreshToken &&
    expiresAt !== null &&
    expiresAt - now <= MCP_OAUTH_REFRESH_MARGIN_MS
  ) {
    return { ...withActions, state: McpOAuthStatusEnum.refreshDue, authorized: true };
  }

  if (
    !hasAccessToken ||
    (expiresAt !== null && expiresAt - now <= MCP_OAUTH_REFRESH_MARGIN_MS && !hasRefreshToken)
  ) {
    return { ...withActions, state: McpOAuthStatusEnum.reauthRequired };
  }

  return { ...withActions, state: McpOAuthStatusEnum.reauthRequired };
};

export const getMcpOAuthStatus = async ({
  appId,
  nodeId,
  hasPendingState = false,
  now = Date.now()
}: {
  appId: string;
  nodeId?: string;
  hasPendingState?: boolean;
  now?: number;
}) => {
  const version = await getMcpToolSetVersionDoc(appId);
  const node = resolveMcpOAuthNode(version, nodeId);
  const toolSet = getNodeMcpToolSet(node);
  if (!toolSet) {
    throw new McpOAuthApiError(McpOAuthErrorCodeEnum.nodeNotFound, {
      message: 'MCP toolset config was not found'
    });
  }
  const authMode: McpOAuthAuthMode = toolSet.authMode ?? 'headers';
  const status = deriveMcpOAuthStatus({
    authMode,
    toolSet,
    oauth: toolSet.oauth,
    hasPendingState,
    now
  });
  return { version, node, toolSet, status };
};

const MCP_OAUTH_VERSION_PROJECTION =
  'appId nodes.flowNodeType nodes.nodeId nodes.toolConfig.mcpToolSet.authMode nodes.toolConfig.mcpToolSet.url nodes.toolConfig.mcpToolSet.oauth';

const getCredentialOwnerRefs = (version: Pick<AppVersionSchemaType, 'nodes'>) =>
  getToolSetNodes(version)
    .map((node) => getNodeMcpToolSet(node)?.oauth?.credentialOwner?.appId)
    .filter((appId): appId is string => typeof appId === 'string');

/** 批量预加载可见 MCP 应用及其 OAuth owner 版本，避免列表判断逐应用查询。 */
const loadCredentialOwnerVersions = async (
  sourceVersions: { appId: string; version: AppVersionSchemaType }[]
) => {
  const versionByAppId = new Map(sourceVersions.map(({ appId, version }) => [appId, version]));
  const pending = new Set(
    sourceVersions.flatMap(({ version }) => getCredentialOwnerRefs(version))
  );
  const appTypeById = new Map(sourceVersions.map(({ appId }) => [appId, AppTypeEnum.mcpToolSet]));

  for (let depth = 0; pending.size > 0 && depth < 8; depth += 1) {
    const appIds = [...pending].filter((appId) => !versionByAppId.has(appId));
    pending.clear();
    if (!appIds.length) continue;

    const apps = await MongoApp.find(
      { _id: { $in: appIds } },
      '_id type publishedVersionId'
    ).lean();
    const appById = new Map(apps.map((app) => [String(app._id), app]));
    apps.forEach((app) => appTypeById.set(String(app._id), app.type));

    const publishedVersionIds = apps
      .map((app) => app.publishedVersionId)
      .filter((id): id is NonNullable<typeof id> => !!id);
    const [publishedVersions, fallbackVersions] = await Promise.all([
      publishedVersionIds.length
        ? MongoAppVersion.find(
            { _id: { $in: publishedVersionIds }, appId: { $in: appIds } },
            MCP_OAUTH_VERSION_PROJECTION
          ).lean()
        : [],
      MongoAppVersion.find(
        { appId: { $in: appIds }, isPublish: true },
        MCP_OAUTH_VERSION_PROJECTION
      )
        .sort({ time: -1, _id: -1 })
        .lean()
    ]);
    const publishedByAppId = new Map(
      publishedVersions.map((version) => [String(version.appId), version])
    );
    const fallbackByAppId = new Map<string, (typeof fallbackVersions)[number]>();
    fallbackVersions.forEach((version) => {
      const appId = String(version.appId);
      if (!fallbackByAppId.has(appId)) fallbackByAppId.set(appId, version);
    });

    for (const appId of appIds) {
      const app = appById.get(appId);
      if (!app || app.type !== AppTypeEnum.mcpToolSet) continue;
      const version = publishedByAppId.get(appId) ?? fallbackByAppId.get(appId);
      if (!version) continue;
      const normalizedVersion = version as AppVersionSchemaType;
      versionByAppId.set(appId, normalizedVersion);
      getCredentialOwnerRefs(normalizedVersion).forEach((ownerAppId) => {
        if (!versionByAppId.has(ownerAppId)) pending.add(ownerAppId);
      });
    }
  }

  return { versionByAppId, appTypeById };
};

/** 引用方只读取已发布工具集的可用性，不传递凭据，也不在列举工具时触发刷新。 */
export async function needsMcpAuthorization({
  version,
  appId,
  resolveVersion = getMcpToolSetVersionDoc
}: {
  version: Pick<AppVersionSchemaType, 'nodes'>;
  appId?: string;
  resolveVersion?: CredentialVersionResolver;
}) {
  for (const node of getToolSetNodes(version)) {
    const toolSet = getNodeMcpToolSet(node);
    if (toolSet?.authMode !== 'oauth') continue;

    let statusToolSet = toolSet;
    let statusOAuth = toolSet.oauth;
    if (toolSet.oauth?.credentialOwner && appId) {
      try {
        const context = await resolveMcpOAuthCredentialContextWithResolver({
          appId,
          nodeId: node.nodeId,
          version: version as AppVersionSchemaType,
          node,
          toolSet,
          resolveVersion
        });
        statusToolSet = context.toolSet;
        statusOAuth = context.oauth;
      } catch (error) {
        const oauthCode = error instanceof McpOAuthApiError ? error.oauthCode : undefined;
        if (
          oauthCode === McpOAuthErrorCodeEnum.reauthRequired ||
          oauthCode === McpOAuthErrorCodeEnum.appMissing ||
          oauthCode === McpOAuthErrorCodeEnum.notToolset ||
          oauthCode === McpOAuthErrorCodeEnum.nodeNotFound ||
          oauthCode === McpOAuthErrorCodeEnum.nodeAmbiguous
        ) {
          return true;
        }
        throw error;
      }
    }

    const status = deriveMcpOAuthStatus({
      authMode: 'oauth',
      toolSet: statusToolSet,
      oauth: statusOAuth
    });
    if (!status.authorized && status.state !== McpOAuthStatusEnum.refreshing) return true;
  }
  return false;
}

/** 仅为本页有权限的 MCP 应用匹配其发布版本。 */
export async function getUnavailableMcpAppIds(
  apps: { _id: unknown; type: AppTypeEnum; publishedVersionId?: unknown }[]
) {
  const sources = apps.filter(
    (app) => app.type === AppTypeEnum.mcpToolSet && app.publishedVersionId
  );
  if (!sources.length) return new Set<string>();
  const pointers = new Map(sources.map((app) => [String(app._id), String(app.publishedVersionId)]));
  const versions = await MongoAppVersion.find(
    { _id: { $in: [...pointers.values()] } },
    MCP_OAUTH_VERSION_PROJECTION
  ).lean();
  const sourceVersions = versions
    .filter((version) => pointers.get(String(version.appId)) === String(version._id))
    .map((version) => ({ appId: String(version.appId), version: version as AppVersionSchemaType }));
  const { versionByAppId, appTypeById } = await loadCredentialOwnerVersions(sourceVersions);
  const unavailable = new Set<string>();
  for (const { appId, version } of sourceVersions) {
    const needsAuthorization = await needsMcpAuthorization({
      version,
      appId,
      resolveVersion: async (ownerAppId) => {
        const ownerVersion = versionByAppId.get(ownerAppId);
        if (!ownerVersion || appTypeById.get(ownerAppId) !== AppTypeEnum.mcpToolSet) {
          throw new McpOAuthApiError(McpOAuthErrorCodeEnum.appMissing, {
            message: 'OAuth credential owner app was not found'
          });
        }
        return ownerVersion;
      }
    });
    if (needsAuthorization) unavailable.add(appId);
  }
  return unavailable;
}

/**
 * 用户保存时的 OAuth 合并。纯函数，便于 update 路径复用。
 */
export const mergeMcpOAuthFromPublished = ({
  existingOAuth,
  previousAuthMode,
  nextAuthMode,
  urlChanged,
  nextClientMode,
  nextScope,
  nextIssuer
}: {
  existingOAuth?: McpToolSetOAuthConfigType;
  previousAuthMode: McpOAuthAuthMode;
  nextAuthMode?: McpOAuthAuthMode;
  urlChanged: boolean;
  nextClientMode?: McpOAuthClientMode;
  nextScope?: string;
  /** URL 变更后重新发现到的 issuer；与旧值不同则丢弃 client。 */
  nextIssuer?: string;
}): { oauth?: McpToolSetOAuthConfigType; credentialSeqDelta: number } => {
  // 未显式传 authMode 表示沿用当前模式，不能因此跳过 URL 变更清理。
  const effectiveNextAuthMode = nextAuthMode ?? previousAuthMode;

  if (effectiveNextAuthMode === previousAuthMode) {
    if (!existingOAuth) return { credentialSeqDelta: 0 };

    if (effectiveNextAuthMode === 'oauth' && urlChanged) {
      const {
        token,
        server,
        refreshLease,
        revokeLease,
        lastError,
        client,
        clientSource,
        autoDcrFallback,
        credentialOwner,
        issuer: previousIssuer,
        resource,
        ...rest
      } = existingOAuth;
      // 只有“旧 issuer 已知且与新 issuer 相同”才能证明原 client 仍属于同一 AS。
      // URL 变更且未重新发现 issuer 时无法证明，必须清 client 且不写回旧 issuer；
      // 旧 issuer 未知、新 issuer 已知时同样无法证明，按最保守策略丢弃 client。
      const keepClient =
        !!client &&
        nextIssuer !== undefined &&
        previousIssuer !== undefined &&
        nextIssuer === previousIssuer;
      // client 被丢弃时 clientSource 必须同步清空，避免持久化出“来源已声明但无 client”
      // 的不一致记录（status 投影与 selectMcpOAuthClient 都会据此误判）。
      // 历史数据里的 null 同样视为“未确定”：写回时省略该键，绝不落 null。
      const nextClientSource = keepClient && clientSource ? clientSource : undefined;
      return {
        oauth: {
          ...(rest as McpToolSetOAuthConfigType),
          ...(nextIssuer !== undefined ? { issuer: nextIssuer } : {}),
          ...(keepClient ? { client } : {}),
          ...(nextClientSource !== undefined ? { clientSource: nextClientSource } : {}),
          ...(nextClientMode ? { clientMode: nextClientMode } : {}),
          ...(nextScope !== undefined ? { scope: nextScope } : {})
        },
        credentialSeqDelta: 1
      };
    }

    // 未变更认证模式：原样保留 OAuth 配置。历史记录可能含 `clientSource: null`，
    // 读侧已容忍；写回时剔除该键，避免把 null 继续持久化。
    const { clientSource: existingClientSource, ...existingRest } = existingOAuth;
    return {
      oauth: {
        ...existingRest,
        ...(existingClientSource ? { clientSource: existingClientSource } : {}),
        ...(nextClientMode ? { clientMode: nextClientMode } : {}),
        ...(nextScope !== undefined ? { scope: nextScope } : {})
      },
      credentialSeqDelta: 0
    };
  }

  if (effectiveNextAuthMode === 'oauth') {
    // 与 previousAuthMode 不同且 next 为 oauth 时，previous 只能是 headers（上面已处理）。
    return {
      oauth: {
        schemaVersion: 1,
        clientMode: nextClientMode ?? 'auto',
        ...(nextScope !== undefined ? { scope: nextScope } : {}),
        credentialSeq: existingOAuth?.credentialSeq ?? 0,
        authorizationSeq: existingOAuth?.authorizationSeq ?? 0
      },
      credentialSeqDelta: 0
    };
  }

  // 切到 headers：清 token / secret / 租约 / lastError，保留 clientId 与发现结果。
  const {
    token,
    refreshLease,
    revokeLease,
    lastError,
    client,
    clientSource: previousClientSource,
    autoDcrFallback,
    ...rest
  } = existingOAuth ?? {};
  return {
    oauth: {
      ...(rest as McpToolSetOAuthConfigType),
      ...(previousClientSource ? { clientSource: previousClientSource } : {}),
      ...(client
        ? {
            client: {
              clientId: client.clientId,
              tokenEndpointAuthMethod: client.tokenEndpointAuthMethod
            }
          }
        : {}),
      clientMode: nextClientMode ?? existingOAuth?.clientMode ?? 'auto'
    },
    credentialSeqDelta: 1
  };
};

export type { McpOAuthClientType, McpOAuthServerMetadataType };
