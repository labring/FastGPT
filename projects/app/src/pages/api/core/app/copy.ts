import { NextAPI } from '@/service/middleware/entry';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { onCreateApp } from './create';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  CopyAppBodySchema,
  CopyAppResponseSchema,
  type CopyAppBodyType,
  type CopyAppResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  encodeHttpToolSetNodesForStorage,
  encodeMcpToolSetNodesForStorage
} from '@fastgpt/service/core/app/jsonSchemaStorage';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import {
  McpOAuthApiError,
  McpOAuthErrorCodeEnum,
  getNodeMcpToolSet,
  resolveMcpOAuthCredentialContext,
  resolveMcpOAuthNode
} from '@fastgpt/service/core/app/mcpOAuth/credential';

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 复制边界上的 OAuth 清洗：副本不携带 token、client 或租约。
 * 同团队副本只保留非密配置和源节点引用，由源节点负责凭据生命周期。
 * 跨团队 / 导出 / 公共模板同样剥离所有凭据；CIMD 可保留公开的 clientId。
 */
const sanitizeMcpOAuthForCopy = async ({
  oauth,
  sourceAppId,
  sourceNodeId,
  sourceVersion,
  keepCredentials
}: {
  oauth: unknown;
  sourceAppId: string;
  sourceNodeId: string;
  sourceVersion: Awaited<ReturnType<typeof getAppDraftWorkflow>>;
  keepCredentials: boolean;
}): Promise<unknown> => {
  if (!isRecord(oauth)) return oauth;

  const {
    token,
    refreshLease,
    revokeLease,
    client,
    credentialOwner,
    lastError,
    authorizedAt,
    authorizedBy,
    autoDcrFallback,
    ...rest
  } = oauth;

  if (keepCredentials && typeof oauth.resource === 'string') {
    let credentialOwner = {
      appId: sourceAppId,
      nodeId: sourceNodeId,
      resource: oauth.resource
    };
    if (oauth.credentialOwner) {
      try {
        const sourceNode = resolveMcpOAuthNode(sourceVersion, sourceNodeId);
        const sourceToolSet = getNodeMcpToolSet(sourceNode);
        if (sourceToolSet) {
          const context = await resolveMcpOAuthCredentialContext({
            appId: sourceAppId,
            nodeId: sourceNodeId,
            version: sourceVersion as AppVersionSchemaType,
            node: sourceNode,
            toolSet: sourceToolSet
          });
          credentialOwner = {
            appId: context.appId,
            nodeId: context.nodeId,
            resource: oauth.resource
          };
        }
      } catch (error) {
        const oauthCode = error instanceof McpOAuthApiError ? error.oauthCode : undefined;
        if (
          oauthCode !== McpOAuthErrorCodeEnum.reauthRequired &&
          oauthCode !== McpOAuthErrorCodeEnum.appMissing &&
          oauthCode !== McpOAuthErrorCodeEnum.notToolset &&
          oauthCode !== McpOAuthErrorCodeEnum.nodeNotFound &&
          oauthCode !== McpOAuthErrorCodeEnum.nodeAmbiguous
        ) {
          throw error;
        }
        return rest;
      }
    }
    return {
      ...rest,
      credentialOwner
    };
  }

  // clientId 只在 CIMD 场景可复用（公开文档标识，不含密钥）。
  const keepCimdClientId =
    oauth.clientSource === 'cimd' && isRecord(client) && typeof client.clientId === 'string';
  return {
    ...rest,
    ...(keepCimdClientId
      ? {
          client: {
            clientId: client.clientId,
            ...(typeof client.tokenEndpointAuthMethod === 'string'
              ? { tokenEndpointAuthMethod: client.tokenEndpointAuthMethod }
              : {})
          }
        }
      : {})
  };
};

/** 复制前清洗每个 MCP 工具集节点；非 MCP 节点原样返回。 */
const sanitizeMcpToolSetNodesForCopy = async <T>({
  nodes,
  sourceAppId,
  sourceVersion,
  keepCredentials
}: {
  nodes: T;
  sourceAppId: string;
  sourceVersion: Awaited<ReturnType<typeof getAppDraftWorkflow>>;
  keepCredentials: boolean;
}): Promise<T> => {
  if (!Array.isArray(nodes)) return nodes;

  const sanitizedNodes = await Promise.all(nodes.map(async (node) => {
    if (!isRecord(node) || !isRecord(node.toolConfig)) return node;
    const toolSet = node.toolConfig.mcpToolSet;
    if (!isRecord(toolSet) || !('oauth' in toolSet)) return node;

    return {
      ...node,
      toolConfig: {
        ...node.toolConfig,
        mcpToolSet: {
          ...toolSet,
          oauth: await sanitizeMcpOAuthForCopy({
            oauth: toolSet.oauth,
            sourceAppId,
            sourceNodeId: String(node.nodeId),
            sourceVersion,
            keepCredentials
          })
        }
      }
    };
  }));

  return sanitizedNodes as T;
};

async function handler(req: ApiRequestProps<CopyAppBodyType>): Promise<CopyAppResponseType> {
  const { appId: sourceAppId } = parseApiInput({
    req,
    bodySchema: CopyAppBodySchema
  }).body;

  const { app, teamId: operatorTeamId } = await authApp({
    req,
    authToken: true,
    per: WritePermissionVal,
    appId: sourceAppId
  });
  const teamId = String(app.teamId);
  const { tmbId, isRoot } = app.parentId
    ? await authApp({ req, appId: app.parentId, per: WritePermissionVal, authToken: true })
    : await authUserPer({ req, authToken: true, per: TeamAppCreatePermissionVal });

  const draftWorkflow = await getAppDraftWorkflow(app._id, app);
  assertWorkflowDocumentStructure(draftWorkflow);

  // nodes 与 storageNodes 使用同一份清洗结果，避免运行时视图与落库快照不一致。
  const keepOAuthCredentials = String(app.teamId) === String(operatorTeamId);
  const copyNodes = await sanitizeMcpToolSetNodesForCopy({
    nodes: draftWorkflow.nodes,
    sourceAppId: String(app._id),
    sourceVersion: draftWorkflow,
    keepCredentials: keepOAuthCredentials
  });
  const storageNodes = await (async () => {
    if (app.type === AppTypeEnum.mcpToolSet) {
      // encode 前后各清洗一次：编码只改 JSON Schema 形态，清洗保持幂等。
      return sanitizeMcpToolSetNodesForCopy({
        nodes: encodeMcpToolSetNodesForStorage(copyNodes),
        sourceAppId: String(app._id),
        sourceVersion: draftWorkflow,
        keepCredentials: keepOAuthCredentials
      });
    }
    if (app.type === AppTypeEnum.httpToolSet) {
      return encodeHttpToolSetNodesForStorage(copyNodes);
    }
    // 普通应用必须写入 onCreateApp 清洗后的 workflow，不能用原始存储数据绕过模型校验。
    return undefined;
  })();

  const appId = await onCreateApp({
    parentId: app.parentId,
    name: app.name + ' Copy',
    intro: app.intro,
    avatar: app.avatar,
    copyAvatar: true,
    type: app.type,
    nodes: copyNodes,
    storageNodes,
    edges: draftWorkflow.edges,
    chatConfig: draftWorkflow.chatConfig,
    referenceSnapshots: draftWorkflow.referenceSnapshots,
    teamId,
    tmbId,
    isRoot,
    pluginData: app.pluginData
  });

  (async () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.CREATE_APP_COPY,
      resources: [
        buildAppAuditResource(app),
        buildAppAuditResource({
          _id: appId,
          name: app.name + ' Copy',
          avatar: app.avatar,
          type: app.type
        })
      ],
      params: {
        appName: app.name,
        appType: getI18nAppType(app.type)
      }
    });
  })();

  return CopyAppResponseSchema.parse({ appId });
}

export default NextAPI(handler);
