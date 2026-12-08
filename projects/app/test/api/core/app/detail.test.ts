import handler from '@/pages/api/core/app/detail';
import { onCreateApp } from '@/pages/api/core/app/create';
import publishHandler from '@/pages/api/core/app/version/publish';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  GetAppDetailQueryType,
  GetAppDetailResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { PublishAppBodyType } from '@fastgpt/global/openapi/core/app/version/api';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { getFakeUsers, getUser } from '@test/datas/users';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { storeSecretValue } from '@fastgpt/service/common/secret/utils';
import { describe, expect, it } from 'vitest';

describe('get app detail api', () => {
  it('returns draft workflow as nodes', async () => {
    const [owner] = (await getFakeUsers(1)).members;
    const appId = await onCreateApp({
      name: 'detail nodes app',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'start-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [
            {
              key: 'query',
              label: 'Query',
              renderTypeList: [FlowNodeInputTypeEnum.input]
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: { welcomeText: 'hello' }
    });

    const res = await Call<Record<string, never>, GetAppDetailQueryType, GetAppDetailResponseType>(
      handler,
      {
        auth: owner,
        headers: {},
        query: { appId }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data.nodes.map((node) => node.nodeId)).toEqual(['start-1']);
    expect(res.data).not.toHaveProperty('modules');
  });

  it.each([
    {
      flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
      inputKey: NodeInputKeyEnum.datasetSelectList
    },
    { flowNodeType: FlowNodeTypeEnum.agent, inputKey: NodeInputKeyEnum.datasetSelectList },
    { flowNodeType: FlowNodeTypeEnum.agent, inputKey: NodeInputKeyEnum.datasetParams }
  ])(
    '保存 $flowNodeType 的 $inputKey 仅存 ID，详情接口实时补全展示信息',
    async ({ flowNodeType, inputKey }) => {
      const owner = await getUser(`detail-dataset-${getNanoid(6)}`);
      const embeddingModel = getModelTestDefaults().embedding;
      const dataset = await MongoDataset.create({
        name: 'Dataset before rename',
        avatar: '/icon/old-dataset.svg',
        vectorModelId: embeddingModel.modelId,
        vectorModel: embeddingModel.model,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      });
      const datasetId = String(dataset._id);
      const appId = await onCreateApp({
        name: 'Dataset detail hydration',
        type: AppTypeEnum.workflow,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        nodes: []
      });
      const datasets = [
        {
          datasetId,
          name: 'Stale name',
          avatar: '/icon/stale-dataset.svg',
          vectorModel: { modelId: 'stale-model-id', model: 'stale-model' },
          error: 'resource_missing'
        }
      ];
      const isDatasetParams = inputKey === NodeInputKeyEnum.datasetParams;
      const saved = await Call<PublishAppBodyType>(publishHandler, {
        auth: owner,
        query: { appId },
        body: {
          isPublish: false,
          nodes: [
            {
              nodeId: 'dataset-node',
              flowNodeType,
              name: 'Dataset',
              inputs: [
                {
                  key: inputKey,
                  label: 'Datasets',
                  renderTypeList: [
                    isDatasetParams
                      ? FlowNodeInputTypeEnum.selectDatasetParamsModal
                      : FlowNodeInputTypeEnum.selectDataset
                  ],
                  value: isDatasetParams ? { datasets, similarity: 0.5, limit: 5 } : datasets
                }
              ],
              outputs: []
            }
          ]
        }
      });
      expect(saved.code, JSON.stringify(saved)).toBe(200);

      const version = await MongoAppVersion.findOne({ appId }).sort({ time: -1, _id: -1 }).lean();
      expect(version?.nodes[0].inputs.find((input) => input.key === inputKey)?.value).toEqual(
        isDatasetParams ? { datasets: [{ datasetId }], similarity: 0.5, limit: 5 } : [{ datasetId }]
      );

      await MongoDataset.updateOne(
        { _id: dataset._id },
        { $set: { name: 'Current dataset name', avatar: '/icon/current-dataset.svg' } }
      );
      const detail = await Call<
        Record<string, never>,
        GetAppDetailQueryType,
        GetAppDetailResponseType
      >(handler, { auth: owner, headers: {}, query: { appId } });
      expect(detail.code, JSON.stringify(detail)).toBe(200);
      const detailValue = detail.data.nodes[0].inputs.find(
        (input) => input.key === inputKey
      )?.value;
      const hydratedDatasets = isDatasetParams
        ? (detailValue as { datasets: unknown[] }).datasets
        : detailValue;
      expect(hydratedDatasets).toEqual([
        {
          datasetId,
          name: 'Current dataset name',
          avatar: '/icon/current-dataset.svg',
          vectorModel: { modelId: embeddingModel.modelId, model: embeddingModel.model }
        }
      ]);
    }
  );

  it('strips OAuth credentials from MCP toolset detail', async () => {
    const owner = await getUser(`detail-oauth-owner-${getNanoid(6)}`);
    const appId = await onCreateApp({
      name: 'oauth toolset detail',
      type: AppTypeEnum.mcpToolSet,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'mcp-node',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'MCP',
          toolConfig: {
            mcpToolSet: {
              url: 'https://example.com/mcp',
              authMode: 'oauth',
              toolList: [],
              oauth: {
                schemaVersion: 1,
                clientMode: 'auto',
                credentialSeq: 2,
                token: {
                  secret: {
                    access_token: storeSecretValue({ value: 'access-token-value' }),
                    refresh_token: storeSecretValue({ value: 'refresh-token-value' })
                  },
                  expiresAt: 0,
                  obtainedAt: 1
                },
                client: {
                  clientId: 'client-id',
                  tokenEndpointAuthMethod: 'none',
                  clientSecret: storeSecretValue({ value: 'client-secret-value' }),
                  registrationAccessToken: storeSecretValue({
                    value: 'registration-access-token-value'
                  })
                }
              }
            }
          },
          inputs: [],
          outputs: []
        }
      ]
    });

    const res = await Call<Record<string, never>, GetAppDetailQueryType, GetAppDetailResponseType>(
      handler,
      { auth: owner, headers: {}, query: { appId } }
    );
    expect(res.code).toBe(200);

    const serialized = JSON.stringify(res.data);
    expect(serialized).not.toContain('access-token-value');
    expect(serialized).not.toContain('refresh-token-value');
    expect(serialized).not.toContain('client-secret-value');
    expect(serialized).not.toContain('registration-access-token-value');
    expect(serialized).not.toContain('"token"');
    expect(serialized).not.toContain('clientSecret');
    expect(serialized).not.toContain('registrationAccessToken');

    const mcpToolSet = (res.data.nodes[0]?.toolConfig as any)?.mcpToolSet;
    expect(mcpToolSet?.oauth).toMatchObject({
      schemaVersion: 1,
      credentialSeq: 2,
      client: { clientId: 'client-id' }
    });

    // 脱敏只作用于响应副本；持久化的凭据（含 token/client secret/registration token）必须原样保留。
    const storedVersion = await MongoAppVersion.findOne({ appId }).lean();
    const storedOAuth = (storedVersion?.nodes[0]?.toolConfig as any)?.mcpToolSet?.oauth;
    expect(storedOAuth?.token?.secret?.access_token).toBeDefined();
    expect(storedOAuth?.token?.secret?.refresh_token).toBeDefined();
    expect(storedOAuth?.client?.clientSecret).toBeDefined();
    expect(storedOAuth?.client?.registrationAccessToken).toBeDefined();
  });

  it('returns OAuth toolset detail when persisted server metadata contains null optionals', async () => {
    // 回归：Mongo 中 `oauth.server.clientIdMetadataDocumentSupported = null`
    // 曾使 LegacyStoreNodeItemSchema 拒绝节点，detail 返回 500。
    const owner = await getUser(`detail-oauth-null-owner-${getNanoid(6)}`);
    const appId = await onCreateApp({
      name: 'oauth toolset detail with null metadata',
      type: AppTypeEnum.mcpToolSet,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'mcp-node',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'MCP',
          toolConfig: {
            mcpToolSet: {
              url: 'https://example.com/mcp',
              authMode: 'oauth',
              toolList: [],
              oauth: {
                schemaVersion: 1,
                clientMode: 'dcr',
                credentialSeq: 7,
                issuer: 'https://as.example.org/',
                resource: 'https://example.com/mcp',
                server: {
                  issuer: 'https://as.example.org/',
                  authorizationEndpoint: 'https://as.example.org/authorize',
                  tokenEndpoint: 'https://as.example.org/token',
                  registrationEndpoint: null,
                  revocationEndpoint: null,
                  tokenEndpointAuthMethodsSupported: null,
                  codeChallengeMethodsSupported: null,
                  clientIdMetadataDocumentSupported: null,
                  scopesSupported: null,
                  source: 'discovered',
                  fetchedAt: 1
                },
                refreshLease: null
              }
            }
          },
          inputs: [],
          outputs: []
        }
      ]
    });

    const res = await Call<Record<string, never>, GetAppDetailQueryType, GetAppDetailResponseType>(
      handler,
      { auth: owner, headers: {}, query: { appId } }
    );

    expect(res.code).toBe(200);
    const mcpToolSet = (res.data.nodes[0]?.toolConfig as any)?.mcpToolSet;
    expect(mcpToolSet?.authMode).toBe('oauth');
    expect(mcpToolSet?.oauth?.server).toMatchObject({
      issuer: 'https://as.example.org/',
      authorizationEndpoint: 'https://as.example.org/authorize'
    });
    // 详情必须 200；null 读侧被容忍（历史数据原样保留，新写入由 discovery 归一）。
    expect(mcpToolSet?.oauth?.server?.clientIdMetadataDocumentSupported).toBeNull();
    expect(mcpToolSet?.oauth?.server?.registrationEndpoint).toBeNull();
  });

  it('returns OAuth toolset detail when persisted optional oauth fields are null', async () => {
    // 回归：旧版 client reset 把 `oauth.clientSource` 写成 null，
    // 导致 rootToolSet 解析失败并落入 legacy 摘要校验，detail 返回 500。
    const owner = await getUser(`detail-oauth-client-source-null-${getNanoid(6)}`);
    const appId = await onCreateApp({
      name: 'oauth toolset detail with null clientSource',
      type: AppTypeEnum.mcpToolSet,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'mcp-node',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'MCP',
          toolConfig: {
            mcpToolSet: {
              url: 'https://example.com/mcp',
              authMode: 'oauth',
              toolList: [
                { name: 'whoami', description: 'Who am I', inputSchema: { type: 'object' } }
              ],
              oauth: {
                schemaVersion: 1,
                clientMode: 'manual',
                credentialSeq: 4,
                clientSource: null,
                issuer: null,
                resource: 'https://example.com/mcp',
                scope: null,
                authorizedAt: null,
                authorizedBy: null,
                server: null,
                client: null,
                token: null,
                lastError: null,
                refreshLease: null
              }
            }
          },
          inputs: [],
          outputs: []
        }
      ]
    });

    const res = await Call<Record<string, never>, GetAppDetailQueryType, GetAppDetailResponseType>(
      handler,
      { auth: owner, headers: {}, query: { appId } }
    );

    expect(res.code).toBe(200);
    const mcpToolSet = (res.data.nodes[0]?.toolConfig as any)?.mcpToolSet;
    expect(mcpToolSet?.authMode).toBe('oauth');
    expect(mcpToolSet?.toolList).toHaveLength(1);
    // null 读侧被容忍并原样保留；写路径不会再产生 null。
    expect(mcpToolSet?.oauth?.clientSource).toBeNull();
    expect(mcpToolSet?.oauth?.resource).toBe('https://example.com/mcp');
  });

  it('does not expose workflow configuration to a read-only collaborator', async () => {
    const owner = await getUser(`detail-owner-${getNanoid(6)}`);
    const reader = await getUser(`detail-reader-${getNanoid(6)}`, owner.teamId);
    const appId = await onCreateApp({
      name: 'private workflow config',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'start-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {
        instruction: 'private instruction',
        scheduledTriggerConfig: {
          cronString: '0 9 * * *',
          timezone: 'Asia/Shanghai',
          defaultPrompt: 'private prompt'
        }
      }
    });
    await MongoResourcePermission.create({
      resourceType: PerResourceTypeEnum.app,
      teamId: owner.teamId,
      resourceId: appId,
      tmbId: reader.tmbId,
      permission: ReadPermissionVal
    });

    const res = await Call<Record<string, never>, GetAppDetailQueryType, GetAppDetailResponseType>(
      handler,
      {
        auth: reader,
        headers: {},
        query: { appId }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data.nodes).toEqual([]);
    expect(res.data.edges).toEqual([]);
    expect(res.data.chatConfig).toEqual({});
  });

  it('falls back unrecognized node and Agent tool metadataLocale to en across detail and auto-save', async () => {
    const owner = await getUser(`detail-locale-${getNanoid(6)}`);
    const appId = await onCreateApp({
      name: 'Agent metadataLocale fallback',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'start-1',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          name: 'Start',
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'tool-1',
          flowNodeType: FlowNodeTypeEnum.tool,
          name: 'Tool',
          pluginId: 'systemTool-missing-locale-node',
          metadataLocale: 'zh-CN',
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'agent-1',
          flowNodeType: FlowNodeTypeEnum.agent,
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: [
                {
                  id: 'systemTool-missing-locale-tool',
                  metadataLocale: 'zh-CN',
                  config: {}
                }
              ]
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });
    const updated = await MongoAppVersion.updateMany(
      { appId },
      {
        $set: {
          'nodes.1.metadataLocale': 'ja-JP',
          'nodes.2.inputs.0.value.0.metadataLocale': 'ja-JP'
        }
      }
    );
    expect(updated.modifiedCount).toBeGreaterThan(0);

    const detailRes = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(handler, {
      auth: owner,
      headers: {},
      query: { appId }
    });

    expect(detailRes.code).toBe(200);
    expect(detailRes.data.nodes.find((node) => node.nodeId === 'tool-1')?.metadataLocale).toBe(
      'en'
    );
    const detailTools = detailRes.data.nodes
      .find((node) => node.nodeId === 'agent-1')
      ?.inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value;
    expect(detailTools).toMatchObject([
      {
        id: 'systemTool-missing-locale-tool',
        metadataLocale: 'en'
      }
    ]);

    const editedNodes = detailRes.data.nodes.map((node) =>
      node.nodeId === 'start-1' ? { ...node, name: 'Start renamed' } : node
    );
    const saveRes = await Call<PublishAppBodyType>(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        isPublish: false,
        autoSave: true,
        nodes: editedNodes,
        edges: detailRes.data.edges,
        chatConfig: detailRes.data.chatConfig
      }
    });

    expect(saveRes.code).toBe(200);
    const draft = await MongoAppVersion.findOne({ appId, isAutoSave: true }).lean();
    expect(draft?.nodes.find((node) => node.nodeId === 'tool-1')?.metadataLocale).toBe('en');
    const savedTools = draft?.nodes
      .find((node) => node.nodeId === 'agent-1')
      ?.inputs.find((input) => input.key === NodeInputKeyEnum.selectedTools)?.value;
    expect(savedTools).toMatchObject([
      {
        id: 'systemTool-missing-locale-tool',
        metadataLocale: 'en'
      }
    ]);
  });
});
