import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { getUser } from '@test/datas/users';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { serializeAgentTool } from '@fastgpt/global/core/app/formEdit/utils';
import { SelectedToolItemTypeSchema } from '@fastgpt/global/core/app/formEdit/type';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type {
  FlowNodeTemplateType,
  StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import type {
  CopyAppResponseType,
  GetAppDetailResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import type { PublishAppResponseType } from '@fastgpt/global/openapi/core/app/version/api';
import { decryptSecret, encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import * as clientToolUtils from '@fastgpt/service/core/app/tool/utils/client';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';

const mocks = vi.hoisted(() => ({
  runHTTPTool: vi.fn(),
  mcpConstructor: vi.fn(),
  mcpGetTools: vi.fn(),
  mcpToolCall: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/app/http')>()),
  runHTTPTool: mocks.runHTTPTool
}));

vi.mock('@fastgpt/service/core/app/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/app/mcp')>()),
  MCPClient: vi.fn(function (options) {
    mocks.mcpConstructor(options);
    return {
      getTools: mocks.mcpGetTools,
      toolCall: mocks.mcpToolCall
    };
  })
}));

import createAppHandler, { onCreateApp } from '@/pages/api/core/app/create';
import copyAppHandler from '@/pages/api/core/app/copy';
import detailAppHandler from '@/pages/api/core/app/detail';
import versionDetailHandler from '@/pages/api/core/app/version/detail';
import versionLatestHandler from '@/pages/api/core/app/version/latest';
import publishAppHandler from '@/pages/api/core/app/version/publish';
import getPreviewNodeHandler from '@/pages/api/core/app/tool/getPreviewNode';
import runHttpToolHandler from '@/pages/api/core/app/httpTools/runTool';
import updateHttpToolHandler from '@/pages/api/core/app/httpTools/update';
import createMcpToolHandler from '@/pages/api/core/app/mcpTools/create';
import updateMcpToolHandler from '@/pages/api/core/app/mcpTools/update';
import runMcpToolHandler from '@/pages/api/core/app/mcpTools/runTool';
import getMcpToolsHandler from '@/pages/api/core/app/mcpTools/getTools';
import chatInitHandler from '@/pages/api/core/chat/init';
import outLinkInitHandler from '@/pages/api/core/chat/outLink/init';

const readCipherFromValue = (value: unknown): string => {
  if (!isPlainRecord(value) || typeof value.secret !== 'string') {
    throw new Error(`Expected secret cipher wrapper, got: ${JSON.stringify(value)}`);
  }
  return value.secret;
};

const readHeaderSecretFromToolConfig = (
  toolConfig: unknown,
  key: 'mcpToolSet' | 'httpToolSet'
): Record<string, unknown> => {
  if (!isPlainRecord(toolConfig)) throw new Error('Expected toolConfig record');
  const entry = toolConfig[key];
  if (!isPlainRecord(entry) || !isPlainRecord(entry.headerSecret)) {
    throw new Error(`Expected ${key}.headerSecret record`);
  }
  return entry.headerSecret;
};

describe('secret isolation across preview, chat init, editor detail, save, and debug APIs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runHTTPTool.mockResolvedValue({ data: { ok: true } });
    mocks.mcpGetTools.mockResolvedValue([]);
    mocks.mcpToolCall.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  });

  it('blocks GHSA-pfq6-rvq7-72g4: read-only preview and chat/outLink init never expose ciphertexts, and debug routes reject raw ciphertexts', async () => {
    const owner = await getUser('sec-ghsa-owner');
    const reader = await getUser('sec-ghsa-reader', owner.teamId);

    const createRes = await Call(createAppHandler, {
      auth: owner,
      body: {
        name: 'ghsa-plugin-app',
        type: AppTypeEnum.workflowTool,
        inheritPermission: false,
        edges: [
          {
            source: 'plugin-in',
            target: 'plugin-out',
            sourceHandle: 'plugin-in-source-right',
            targetHandle: 'plugin-out-target-left'
          }
        ],
        chatConfig: {},
        nodes: [
          {
            nodeId: 'plugin-in',
            flowNodeType: FlowNodeTypeEnum.pluginInput,
            name: 'Plugin Input',
            avatar: '',
            inputs: [
              {
                key: 'apiKey',
                label: 'API Key',
                renderTypeList: [FlowNodeInputTypeEnum.password],
                valueType: WorkflowIOValueTypeEnum.string,
                value: { value: 'TOP-SECRET-API-KEY' }
              }
            ],
            outputs: []
          },
          {
            nodeId: 'plugin-out',
            flowNodeType: FlowNodeTypeEnum.pluginOutput,
            name: 'Plugin Output',
            avatar: '',
            inputs: [],
            outputs: []
          }
        ]
      }
    });
    expect(createRes.code, String(createRes.error)).toBe(200);
    const appId = String(createRes.data);

    const storedVersion = await getAppDraftWorkflow(appId);
    const storedPasswordSecret = readCipherFromValue(storedVersion.nodes[0].inputs[0].value);
    expect(storedPasswordSecret).toBeTruthy();
    expect(decryptSecret(storedPasswordSecret)).toBe('TOP-SECRET-API-KEY');

    await insertResourcePermissionDoc({
      teamId: owner.teamId,
      tmbId: reader.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      permission: ReadRoleVal
    });

    // 1. 只读协作者调用 getPreviewNode 不应拿到密文或明文
    const previewRes = await Call<
      Record<string, never>,
      { appId: string; getLatestVersion: boolean },
      FlowNodeTemplateType
    >(getPreviewNodeHandler, {
      auth: reader,
      query: { appId, getLatestVersion: true }
    });
    expect(previewRes.code).toBe(200);
    const previewText = JSON.stringify(previewRes.data);
    expect(previewText).not.toContain(storedPasswordSecret);
    expect(previewText).not.toContain('TOP-SECRET-API-KEY');
    const previewApiKey = previewRes.data?.inputs.find((item) => item.key === 'apiKey');
    expect(previewApiKey).toBeDefined();
    expect(previewApiKey?.value).toBeUndefined();
    expect(previewApiKey?.defaultValue).toBeUndefined();

    // 2. 对话初始化与公开外链初始化均不得泄漏插件默认密码密文
    const chatInitRes = await Call(chatInitHandler, {
      auth: reader,
      query: { appId, chatId: 'chat-sec-1' }
    });
    expect(chatInitRes.code).toBe(200);
    expect(JSON.stringify(chatInitRes.data)).not.toContain(storedPasswordSecret);
    expect(JSON.stringify(chatInitRes.data)).not.toContain('TOP-SECRET-API-KEY');

    const shareId = `sec-share-${Date.now()}`;
    await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        appId,
        type: PublishChannelEnum.share,
        name: 'Public share'
      }
    });
    const outLinkInitRes = await Call(outLinkInitHandler, {
      query: {
        outLinkAuthData: JSON.stringify({ shareId, outLinkUid: 'public-visitor' })
      }
    });
    expect(outLinkInitRes.code).toBe(200);
    expect(JSON.stringify(outLinkInitRes.data)).not.toContain(storedPasswordSecret);
    expect(JSON.stringify(outLinkInitRes.data)).not.toContain('TOP-SECRET-API-KEY');

    // 3. 即使攻击者通过其他渠道拿到密文，所有工具调试接口都必须硬拒绝解密客户端提交的真密文
    const rawCipherHeader = { Authorization: { secret: storedPasswordSecret } };
    const httpRunRes = await Call(runHttpToolHandler, {
      auth: reader,
      body: {
        baseUrl: 'https://203.0.113.10',
        toolPath: '/steal',
        method: 'GET',
        params: {},
        headerSecret: rawCipherHeader
      }
    });
    expect(httpRunRes.error).toBeInstanceOf(UserConfigError);
    expect(mocks.runHTTPTool).not.toHaveBeenCalled();

    const mcpRunRes = await Call(runMcpToolHandler, {
      auth: reader,
      body: {
        url: 'https://203.0.113.10/mcp',
        toolName: 'probe',
        params: {},
        headerSecret: rawCipherHeader
      }
    });
    expect(mcpRunRes.error).toBeInstanceOf(UserConfigError);
    expect(mocks.mcpToolCall).not.toHaveBeenCalled();

    const mcpGetRes = await Call(getMcpToolsHandler, {
      auth: reader,
      body: {
        url: 'https://203.0.113.10/mcp',
        headerSecret: rawCipherHeader
      }
    });
    expect(mcpGetRes.error).toBeInstanceOf(UserConfigError);
    expect(mocks.mcpGetTools).not.toHaveBeenCalled();
  });

  it('strips inline single-tool headerSecret in getPreviewNode for legacy versions', async () => {
    const owner = await getUser('sec-legacy-owner');
    const reader = await getUser('sec-legacy-reader', owner.teamId);
    const httpCipher = encryptSecret('LEGACY-HTTP-SECRET');
    const mcpCipher = encryptSecret('LEGACY-MCP-SECRET');

    const appId = await onCreateApp({
      name: 'legacy-inline-tool',
      type: AppTypeEnum.workflowTool,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [],
      edges: [],
      chatConfig: {}
    });

    const legacyToolNode: StoreNodeItemType = {
      nodeId: 'legacy-tool',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Legacy Tool',
      inputs: [
        {
          key: 'token',
          label: 'Token',
          renderTypeList: [FlowNodeInputTypeEnum.password],
          valueType: WorkflowIOValueTypeEnum.string,
          value: { secret: httpCipher }
        }
      ],
      outputs: [],
      toolConfig: {
        httpTool: {
          name: 'legacyHttp',
          description: 'legacy',
          baseUrl: 'https://api.example.com',
          path: '/v1',
          method: 'GET',
          headerSecret: { Authorization: { secret: httpCipher } }
        },
        mcpTool: {
          name: 'legacyMcp',
          description: 'legacy',
          url: 'https://mcp.example.com',
          headerSecret: { 'X-Mcp': { secret: mcpCipher } }
        }
      }
    };

    await injectRepo(AppVersionRepoToken).create({
      data: {
        tmbId: owner.tmbId,
        appId,
        versionName: 'legacy',
        isPublish: true,
        nodes: [legacyToolNode],
        edges: [],
        chatConfig: {},
        time: new Date()
      }
    });

    await insertResourcePermissionDoc({
      teamId: owner.teamId,
      tmbId: reader.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      permission: ReadRoleVal
    });

    const previewRes = await Call(getPreviewNodeHandler, {
      auth: reader,
      query: { appId, getLatestVersion: true }
    });
    expect(previewRes.code).toBe(200);
    const serialized = JSON.stringify(previewRes.data);
    expect(serialized).not.toContain(httpCipher);
    expect(serialized).not.toContain(mcpCipher);
  });

  it('masks editor details, hydrates saved secrets from DB on publish/update/debug, enforces target URL binding, and rejects raw client ciphertexts', async () => {
    const owner = await getUser('sec-editor-owner');
    const reader = await getUser('sec-editor-reader', owner.teamId);

    // 1. 创建 MCP 工具集
    const mcpCreateRes = await Call(createMcpToolHandler, {
      auth: owner,
      body: {
        name: 'sec-mcp-toolset',
        url: 'https://203.0.113.20/mcp',
        headerSecret: { Authorization: { value: 'MCP-SECRET-VALUE' } },
        toolList: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }]
      }
    });
    expect(mcpCreateRes.code).toBe(200);
    const mcpAppId = String(mcpCreateRes.data);

    const mcpStored = await getAppLatestVersion(mcpAppId);
    const mcpStoredCipher = readCipherFromValue(
      readHeaderSecretFromToolConfig(mcpStored.nodes[0].toolConfig, 'mcpToolSet').Authorization
    );
    expect(decryptSecret(mcpStoredCipher)).toBe('MCP-SECRET-VALUE');

    await insertResourcePermissionDoc({
      teamId: owner.teamId,
      tmbId: reader.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: mcpAppId,
      permission: ReadRoleVal
    });

    // 2. 编辑详情接口只返回占位标记，不返回真密文
    const detailRes = await Call<
      Record<string, never>,
      { appId: string },
      GetAppDetailResponseType
    >(detailAppHandler, {
      auth: owner,
      query: { appId: mcpAppId }
    });
    expect(detailRes.code).toBe(200);
    expect(JSON.stringify(detailRes.data)).not.toContain(mcpStoredCipher);
    expect(JSON.stringify(detailRes.data)).not.toContain('MCP-SECRET-VALUE');
    expect(
      readHeaderSecretFromToolConfig(detailRes.data?.nodes[0]?.toolConfig, 'mcpToolSet')
    ).toEqual({
      Authorization: { secret: SecretMaskedValue }
    });

    const latestRes = await Call(versionLatestHandler, {
      auth: owner,
      query: { appId: mcpAppId }
    });
    expect(latestRes.code).toBe(200);
    expect(JSON.stringify(latestRes.data)).not.toContain(mcpStoredCipher);

    const versionDetailRes = await Call(versionDetailHandler, {
      auth: owner,
      query: { appId: mcpAppId, versionId: String(mcpStored.versionId) }
    });
    expect(versionDetailRes.code).toBe(200);
    expect(JSON.stringify(versionDetailRes.data)).not.toContain(mcpStoredCipher);

    // 3. 授权编辑者使用 appId + 占位标记调试同地址 MCP 工具 -> 服务端查库解密成功
    const mcpDebugOk = await Call(runMcpToolHandler, {
      auth: owner,
      body: {
        appId: mcpAppId,
        url: 'https://203.0.113.20/mcp',
        toolName: 'ping',
        params: {},
        headerSecret: { Authorization: { secret: SecretMaskedValue } }
      }
    });
    expect(mcpDebugOk.code).toBe(200);
    expect(mocks.mcpConstructor).toHaveBeenCalledWith({
      url: 'https://203.0.113.20/mcp',
      headers: { Authorization: 'MCP-SECRET-VALUE' }
    });

    // 4. 修改目标 URL 但复用占位标记 -> 目标绑定拦截
    mocks.mcpConstructor.mockClear();
    const mcpDebugRedirect = await Call(runMcpToolHandler, {
      auth: owner,
      body: {
        appId: mcpAppId,
        url: 'https://203.0.113.99/mcp',
        toolName: 'ping',
        params: {},
        headerSecret: { Authorization: { secret: SecretMaskedValue } }
      }
    });
    expect(mcpDebugRedirect.error).toBeInstanceOf(UserConfigError);
    expect(mocks.mcpConstructor).not.toHaveBeenCalled();

    // 5. 只读协作者使用 appId + 占位标记调试 -> 权限不足拦截
    const mcpDebugReader = await Call(runMcpToolHandler, {
      auth: reader,
      body: {
        appId: mcpAppId,
        url: 'https://203.0.113.20/mcp',
        toolName: 'ping',
        params: {},
        headerSecret: { Authorization: { secret: SecretMaskedValue } }
      }
    });
    expect(mcpDebugReader.error).toBe(AppErrEnum.unAuthApp);

    // 6. 回传占位标记更新 MCP 工具集 -> 服务端保留数据库中的原密文
    const mcpUpdateRes = await Call(updateMcpToolHandler, {
      auth: owner,
      body: {
        appId: mcpAppId,
        url: 'https://203.0.113.20/mcp',
        headerSecret: { Authorization: { secret: SecretMaskedValue } },
        toolList: [{ name: 'ping2', description: 'Ping 2', inputSchema: { type: 'object' } }]
      }
    });
    expect(mcpUpdateRes.code).toBe(200);
    const mcpAfterUpdate = await getAppLatestVersion(mcpAppId);
    expect(
      decryptSecret(
        readCipherFromValue(
          readHeaderSecretFromToolConfig(mcpAfterUpdate.nodes[0].toolConfig, 'mcpToolSet')
            .Authorization
        )
      )
    ).toBe('MCP-SECRET-VALUE');

    // 7. 服务端内部复制应用仍可正常保留数据库密文
    const copyRes = await Call<{ appId: string }, Record<string, never>, CopyAppResponseType>(
      copyAppHandler,
      {
        auth: owner,
        body: { appId: mcpAppId }
      }
    );
    expect(copyRes.code).toBe(200);
    const copiedVersion = await getAppLatestVersion(String(copyRes.data?.appId));
    expect(
      decryptSecret(
        readCipherFromValue(
          readHeaderSecretFromToolConfig(copiedVersion.nodes[0].toolConfig, 'mcpToolSet')
            .Authorization
        )
      )
    ).toBe('MCP-SECRET-VALUE');

    // 8. 客户端向 create / publish 直接提交真密文必须被硬拒绝
    const forgedCreate = await Call(createAppHandler, {
      auth: owner,
      body: {
        name: 'forged-app',
        type: AppTypeEnum.workflowTool,
        edges: [],
        chatConfig: {},
        nodes: [
          {
            nodeId: 'plugin-in',
            flowNodeType: FlowNodeTypeEnum.pluginInput,
            name: 'Plugin Input',
            inputs: [
              {
                key: 'apiKey',
                label: 'API Key',
                renderTypeList: [FlowNodeInputTypeEnum.password],
                valueType: WorkflowIOValueTypeEnum.string,
                value: { secret: mcpStoredCipher }
              }
            ],
            outputs: []
          },
          {
            nodeId: 'plugin-out',
            flowNodeType: FlowNodeTypeEnum.pluginOutput,
            name: 'Plugin Output',
            inputs: [],
            outputs: []
          }
        ]
      }
    });
    expect(forgedCreate.error).toBeInstanceOf(UserConfigError);

    // 9. HTTP 工具集完整回填与目标地址绑定验证
    const httpAppId = await onCreateApp({
      name: 'sec-http-toolset',
      type: AppTypeEnum.httpToolSet,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'http-toolset',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'HTTP Toolset',
          inputs: [],
          outputs: [],
          toolConfig: {
            httpToolSet: {
              baseUrl: 'https://203.0.113.30/api',
              headerSecret: { Authorization: { value: 'HTTP-PARENT-SECRET' } },
              toolList: [
                {
                  name: 'search',
                  description: 'Search',
                  path: '/api/search',
                  method: 'GET',
                  inputSchema: { type: 'object' },
                  outputSchema: { type: 'object' }
                }
              ]
            }
          }
        }
      ],
      edges: [],
      chatConfig: {}
    });

    const httpDetailRes = await Call<
      Record<string, never>,
      { appId: string },
      GetAppDetailResponseType
    >(detailAppHandler, {
      auth: owner,
      query: { appId: String(httpAppId) }
    });
    expect(httpDetailRes.code).toBe(200);
    expect(
      readHeaderSecretFromToolConfig(httpDetailRes.data?.nodes[0]?.toolConfig, 'httpToolSet')
    ).toEqual({
      Authorization: { secret: SecretMaskedValue }
    });

    const httpRunOk = await Call(runHttpToolHandler, {
      auth: owner,
      body: {
        appId: String(httpAppId),
        toolName: 'search',
        baseUrl: 'https://203.0.113.30/api',
        toolPath: '/api/search',
        method: 'GET',
        params: {},
        headerSecret: { Authorization: { secret: SecretMaskedValue } }
      }
    });
    expect(httpRunOk.code).toBe(200);
    const passedHeaderSecret = mocks.runHTTPTool.mock.calls[0][0].headerSecret;
    expect(decryptSecret(passedHeaderSecret.Authorization.secret)).toBe('HTTP-PARENT-SECRET');

    mocks.runHTTPTool.mockClear();
    const httpRunRedirect = await Call(runHttpToolHandler, {
      auth: owner,
      body: {
        appId: String(httpAppId),
        toolName: 'search',
        baseUrl: 'https://203.0.113.99/api',
        toolPath: '/api/search',
        method: 'GET',
        params: {},
        headerSecret: { Authorization: { secret: SecretMaskedValue } }
      }
    });
    expect(httpRunRedirect.error).toBeInstanceOf(UserConfigError);
    expect(mocks.runHTTPTool).not.toHaveBeenCalled();

    const httpUpdateOk = await Call(updateHttpToolHandler, {
      auth: owner,
      body: {
        appId: String(httpAppId),
        baseUrl: 'https://203.0.113.30/api',
        headerSecret: { Authorization: { secret: SecretMaskedValue } },
        toolList: [
          {
            name: 'search',
            description: 'Updated',
            path: '/api/search',
            method: 'GET',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' }
          }
        ]
      }
    });
    expect(httpUpdateOk.code).toBe(200);
    const httpStoredAfter = await getAppLatestVersion(String(httpAppId));
    expect(
      decryptSecret(
        readCipherFromValue(
          readHeaderSecretFromToolConfig(httpStoredAfter.nodes[0].toolConfig, 'httpToolSet')
            .Authorization
        )
      )
    ).toBe('HTTP-PARENT-SECRET');

    // 10. 工作流插件 detail -> publish 回传占位标记后保留密文，加密 chatConfig 密码变量，并拒绝真密文
    const pluginCreate = await Call(createAppHandler, {
      auth: owner,
      body: {
        name: 'sec-workflow-plugin',
        type: AppTypeEnum.workflowTool,
        edges: [
          {
            source: 'plugin-in',
            target: 'plugin-out',
            sourceHandle: 'plugin-in-source-right',
            targetHandle: 'plugin-out-target-left'
          }
        ],
        chatConfig: {
          variables: [
            {
              id: 'var-pwd-1',
              key: 'chatPwd',
              label: 'Chat Password',
              description: '',
              type: VariableInputEnum.password,
              valueType: WorkflowIOValueTypeEnum.string,
              defaultValue: { value: 'CHAT-VAR-SECRET' }
            }
          ]
        },
        nodes: [
          {
            nodeId: 'plugin-in',
            flowNodeType: FlowNodeTypeEnum.pluginInput,
            name: 'Plugin Input',
            inputs: [
              {
                key: 'apiKey',
                label: 'API Key',
                renderTypeList: [FlowNodeInputTypeEnum.password],
                valueType: WorkflowIOValueTypeEnum.string,
                value: { value: 'PLUGIN-PUBLISH-SECRET' },
                defaultValue: { value: 'PLUGIN-DEFAULT-SECRET' }
              }
            ],
            outputs: []
          },
          {
            nodeId: 'plugin-out',
            flowNodeType: FlowNodeTypeEnum.pluginOutput,
            name: 'Plugin Output',
            inputs: [],
            outputs: []
          }
        ]
      }
    });
    expect(pluginCreate.code, String(pluginCreate.error)).toBe(200);
    const pluginAppId = String(pluginCreate.data);
    const pluginBeforeDetail = await getAppLatestVersion(pluginAppId);
    expect(
      decryptSecret(
        readCipherFromValue(pluginBeforeDetail.chatConfig?.variables?.[0]?.defaultValue)
      )
    ).toBe('CHAT-VAR-SECRET');
    expect(
      decryptSecret(readCipherFromValue(pluginBeforeDetail.nodes[0].inputs[0].defaultValue))
    ).toBe('PLUGIN-DEFAULT-SECRET');

    const pluginDetail = await Call<
      Record<string, never>,
      { appId: string },
      GetAppDetailResponseType
    >(detailAppHandler, {
      auth: owner,
      query: { appId: pluginAppId }
    });
    const detailData = pluginDetail.data;
    if (!detailData) throw new Error('Expected plugin detail data');
    expect(detailData.nodes[0].inputs[0].value).toEqual({
      secret: SecretMaskedValue
    });
    expect(detailData.chatConfig?.variables?.[0]?.defaultValue).toEqual({
      secret: SecretMaskedValue
    });

    const publishRes = await Call<
      Record<string, unknown>,
      { appId: string },
      PublishAppResponseType
    >(publishAppHandler, {
      auth: owner,
      query: { appId: pluginAppId },
      body: {
        nodes: detailData.nodes,
        edges: detailData.edges,
        chatConfig: detailData.chatConfig,
        isPublish: true,
        returnWorkflow: true
      }
    });
    expect(publishRes.code, String(publishRes.error)).toBe(200);
    expect(publishRes.data?.workflow?.nodes[0].inputs[0].value).toEqual({
      secret: SecretMaskedValue
    });
    expect(publishRes.data?.workflow?.chatConfig?.variables?.[0]?.defaultValue).toEqual({
      secret: SecretMaskedValue
    });
    const pluginAfterPublish = await getAppLatestVersion(pluginAppId);
    expect(decryptSecret(readCipherFromValue(pluginAfterPublish.nodes[0].inputs[0].value))).toBe(
      'PLUGIN-PUBLISH-SECRET'
    );
    expect(
      decryptSecret(readCipherFromValue(pluginAfterPublish.nodes[0].inputs[0].defaultValue))
    ).toBe('PLUGIN-DEFAULT-SECRET');
    expect(
      decryptSecret(
        readCipherFromValue(pluginAfterPublish.chatConfig?.variables?.[0]?.defaultValue)
      )
    ).toBe('CHAT-VAR-SECRET');

    const forgedPublish = await Call(publishAppHandler, {
      auth: owner,
      query: { appId: pluginAppId },
      body: {
        nodes: [
          {
            ...detailData.nodes[0],
            inputs: [
              {
                ...detailData.nodes[0].inputs[0],
                value: { secret: mcpStoredCipher }
              }
            ]
          },
          detailData.nodes[1]
        ],
        edges: detailData.edges,
        chatConfig: {},
        isPublish: true
      }
    });
    expect(forgedPublish.error).toBeInstanceOf(UserConfigError);
  });

  it('preserves legacy App plain-string password defaults on first save, rejects stale explicit sourceVersionId, handles HTTP tool renames, and supports OpenAPI baseUrl path prefixes', async () => {
    const owner = await getUser('sec-review-owner');

    // 1. 历史旧应用（尚无 AppVersion，图和历史纯字符串密码默认值仅存于 App 文档）首次保存保留并加密旧密码
    const legacyAppObjectId = new Types.ObjectId();
    await connectionMongo.connection.collection('apps').insertOne({
      _id: legacyAppObjectId,
      teamId: new Types.ObjectId(owner.teamId),
      tmbId: new Types.ObjectId(owner.tmbId),
      name: 'legacy-no-version-plugin',
      type: AppTypeEnum.workflowTool,
      avatar: '/icon/logo.svg',
      intro: '',
      updateTime: new Date(),
      inheritPermission: true,
      modules: [
        {
          nodeId: 'plugin-in',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          name: 'Plugin Input',
          avatar: '',
          inputs: [
            {
              key: 'legacyKey',
              label: 'Legacy Key',
              renderTypeList: [FlowNodeInputTypeEnum.password],
              valueType: WorkflowIOValueTypeEnum.string,
              value: 'LEGACY-PLAIN-INPUT',
              defaultValue: 'LEGACY-PLAIN-DEFAULT'
            }
          ],
          outputs: []
        },
        {
          nodeId: 'plugin-out',
          flowNodeType: FlowNodeTypeEnum.pluginOutput,
          name: 'Plugin Output',
          avatar: '',
          inputs: [],
          outputs: []
        }
      ],
      edges: [
        {
          source: 'plugin-in',
          target: 'plugin-out',
          sourceHandle: 'plugin-in-source-right',
          targetHandle: 'plugin-out-target-left'
        }
      ],
      chatConfig: {
        variables: [
          {
            id: 'legacy-var',
            key: 'legacyPwd',
            label: 'Legacy Password',
            description: '',
            type: VariableInputEnum.password,
            valueType: WorkflowIOValueTypeEnum.string,
            defaultValue: 'LEGACY-VAR-PLAIN'
          }
        ]
      }
    });
    const legacyAppId = String(legacyAppObjectId);

    const legacyDetail = await Call<
      Record<string, never>,
      { appId: string },
      GetAppDetailResponseType
    >(detailAppHandler, {
      auth: owner,
      query: { appId: legacyAppId }
    });
    expect(legacyDetail.code).toBe(200);
    expect(legacyDetail.data?.nodes[0].inputs[0].value).toEqual({ secret: SecretMaskedValue });
    expect(legacyDetail.data?.nodes[0].inputs[0].defaultValue).toEqual({
      secret: SecretMaskedValue
    });
    expect(legacyDetail.data?.chatConfig?.variables?.[0]?.defaultValue).toEqual({
      secret: SecretMaskedValue
    });

    const firstPublish = await Call<
      Record<string, unknown>,
      { appId: string },
      PublishAppResponseType
    >(publishAppHandler, {
      auth: owner,
      query: { appId: legacyAppId },
      body: {
        nodes: legacyDetail.data?.nodes,
        edges: legacyDetail.data?.edges,
        chatConfig: legacyDetail.data?.chatConfig,
        isPublish: true
      }
    });
    expect(firstPublish.code, String(firstPublish.error)).toBe(200);
    const savedLegacy = await getAppLatestVersion(legacyAppId);
    expect(decryptSecret(readCipherFromValue(savedLegacy.nodes[0].inputs[0].value))).toBe(
      'LEGACY-PLAIN-INPUT'
    );
    expect(decryptSecret(readCipherFromValue(savedLegacy.nodes[0].inputs[0].defaultValue))).toBe(
      'LEGACY-PLAIN-DEFAULT'
    );
    expect(
      decryptSecret(readCipherFromValue(savedLegacy.chatConfig?.variables?.[0]?.defaultValue))
    ).toBe('LEGACY-VAR-PLAIN');

    // 2. 显式传入已失效的 sourceVersionId 且含脱敏占位时提示刷新重载，不静默借用其他草稿
    const staleSourceRes = await Call(publishAppHandler, {
      auth: owner,
      query: { appId: legacyAppId },
      body: {
        nodes: legacyDetail.data?.nodes,
        edges: legacyDetail.data?.edges,
        chatConfig: legacyDetail.data?.chatConfig,
        sourceVersionId: '507f1f77bcf86cd799439099',
        isPublish: false
      }
    });
    expect(staleSourceRes.error).toBeInstanceOf(UserConfigError);
    expect(staleSourceRes.error).toMatchObject({
      message: 'app:secret_source_version_reload_tip'
    });

    // 3. OpenAPI baseUrl 带 /v1 前缀且 toolPath 为 /items 时，原配置调试正常通过
    const openApiSchemaStr = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Items API', version: '1.0.0' },
      servers: [{ url: 'https://203.0.113.50/v1' }],
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: { '200': { description: 'OK' } }
          }
        }
      }
    });
    const openApiHttpAppId = await onCreateApp({
      name: 'openapi-v1-http-toolset',
      type: AppTypeEnum.httpToolSet,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'http-toolset',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'OpenAPI Toolset',
          inputs: [],
          outputs: [],
          toolConfig: {
            httpToolSet: {
              baseUrl: 'https://203.0.113.50/v1',
              apiSchemaStr: openApiSchemaStr,
              headerSecret: { Authorization: { value: 'OPENAPI-V1-SECRET' } },
              toolList: [
                {
                  name: 'listItems',
                  description: 'List items',
                  path: '/items',
                  method: 'GET',
                  inputSchema: { type: 'object' },
                  outputSchema: { type: 'object' }
                }
              ]
            }
          }
        }
      ],
      edges: [],
      chatConfig: {}
    });

    mocks.runHTTPTool.mockClear();
    const openApiRunRes = await Call(runHttpToolHandler, {
      auth: owner,
      body: {
        appId: String(openApiHttpAppId),
        toolName: 'listItems',
        apiSchemaStr: openApiSchemaStr,
        baseUrl: 'https://203.0.113.50/v1',
        toolPath: '/items',
        method: 'GET',
        params: {},
        headerSecret: { Authorization: { secret: SecretMaskedValue } }
      }
    });
    expect(openApiRunRes.code, String(openApiRunRes.error)).toBe(200);
    expect(
      decryptSecret(mocks.runHTTPTool.mock.calls[0][0].headerSecret.Authorization.secret)
    ).toBe('OPENAPI-V1-SECRET');

    // 4. 手工 HTTP 子工具仅改名（相同 GET + 绝对地址）保留请求头，不静默清空
    const manualHttpAppId = await onCreateApp({
      name: 'manual-rename-http-toolset',
      type: AppTypeEnum.httpToolSet,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'http-toolset',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'Manual Toolset',
          inputs: [],
          outputs: [],
          toolConfig: {
            httpToolSet: {
              baseUrl: '',
              headerSecret: {},
              toolList: [
                {
                  name: 'oldToolName',
                  description: 'Manual tool',
                  path: 'https://203.0.113.60/v1/items',
                  method: 'GET',
                  headerSecret: { 'X-Api-Key': { value: 'MANUAL-CHILD-SECRET' } },
                  inputSchema: { type: 'object' },
                  outputSchema: { type: 'object' }
                }
              ]
            }
          }
        }
      ],
      edges: [],
      chatConfig: {}
    });

    const renameRes = await Call(updateHttpToolHandler, {
      auth: owner,
      body: {
        appId: String(manualHttpAppId),
        baseUrl: '',
        headerSecret: {},
        toolList: [
          {
            name: 'renamedToolName',
            description: 'Manual tool renamed',
            path: 'https://203.0.113.60/v1/items',
            method: 'GET',
            headerSecret: { 'X-Api-Key': { secret: SecretMaskedValue } },
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' }
          }
        ]
      }
    });
    expect(renameRes.code, String(renameRes.error)).toBe(200);
    const afterRename = await getAppLatestVersion(String(manualHttpAppId));
    const renamedToolSet = afterRename.nodes[0].toolConfig?.httpToolSet;
    const renamedFirstTool: unknown =
      isPlainRecord(renamedToolSet) && Array.isArray(renamedToolSet.toolList)
        ? renamedToolSet.toolList[0]
        : undefined;
    const renamedChildHeader =
      isPlainRecord(renamedFirstTool) && isPlainRecord(renamedFirstTool.headerSecret)
        ? renamedFirstTool.headerSecret['X-Api-Key']
        : undefined;
    expect(decryptSecret(readCipherFromValue(renamedChildHeader))).toBe('MANUAL-CHILD-SECRET');

    // 4b. 手工 HTTP 子工具同时改名与改方法（GET -> POST，绝对地址不变）保留请求头；同时改地址且留占位时中止保存不静默清空
    const comboEditRes = await Call(updateHttpToolHandler, {
      auth: owner,
      body: {
        appId: String(manualHttpAppId),
        baseUrl: '',
        headerSecret: {},
        toolList: [
          {
            name: 'renamedAndPostTool',
            description: 'Manual tool renamed and changed to POST',
            path: 'https://203.0.113.60/v1/items',
            method: 'POST',
            headerSecret: { 'X-Api-Key': { secret: SecretMaskedValue } },
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' }
          }
        ]
      }
    });
    expect(comboEditRes.code, String(comboEditRes.error)).toBe(200);
    const afterComboEdit = await getAppLatestVersion(String(manualHttpAppId));
    const comboToolSet = afterComboEdit.nodes[0].toolConfig?.httpToolSet;
    const comboFirstTool: unknown =
      isPlainRecord(comboToolSet) && Array.isArray(comboToolSet.toolList)
        ? comboToolSet.toolList[0]
        : undefined;
    const comboChildHeader =
      isPlainRecord(comboFirstTool) && isPlainRecord(comboFirstTool.headerSecret)
        ? comboFirstTool.headerSecret['X-Api-Key']
        : undefined;
    expect(decryptSecret(readCipherFromValue(comboChildHeader))).toBe('MANUAL-CHILD-SECRET');

    const unlocatableMaskRes = await Call(updateHttpToolHandler, {
      auth: owner,
      body: {
        appId: String(manualHttpAppId),
        baseUrl: '',
        headerSecret: {},
        toolList: [
          {
            name: 'totallyDifferentTool',
            description: 'Changed name, method, and URL while keeping masked secret',
            path: 'https://203.0.113.60/v2/different',
            method: 'DELETE',
            headerSecret: { 'X-Api-Key': { secret: SecretMaskedValue } },
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' }
          }
        ]
      }
    });
    expect(unlocatableMaskRes.error).toBeInstanceOf(UserConfigError);
    expect(unlocatableMaskRes.error).toMatchObject({
      message: 'app:saved_secret_unavailable_reenter'
    });
    // 中止写入后数据库仍保留原请求头，未被静默清空
    const afterRejectedCombo = await getAppLatestVersion(String(manualHttpAppId));
    const preservedToolSet = afterRejectedCombo.nodes[0].toolConfig?.httpToolSet;
    const preservedFirstTool: unknown =
      isPlainRecord(preservedToolSet) && Array.isArray(preservedToolSet.toolList)
        ? preservedToolSet.toolList[0]
        : undefined;
    const preservedChildHeader =
      isPlainRecord(preservedFirstTool) && isPlainRecord(preservedFirstTool.headerSecret)
        ? preservedFirstTool.headerSecret['X-Api-Key']
        : undefined;
    expect(decryptSecret(readCipherFromValue(preservedChildHeader))).toBe('MANUAL-CHILD-SECRET');

    // 5. autoSave 事务冲突重试时，从最新事务快照重新回填并加密，不覆盖并发提交的新密钥
    const autoSaveInitial = await Call<
      Record<string, unknown>,
      { appId: string },
      PublishAppResponseType
    >(publishAppHandler, {
      auth: owner,
      query: { appId: legacyAppId },
      body: {
        nodes: legacyDetail.data?.nodes,
        edges: legacyDetail.data?.edges,
        chatConfig: {
          variables: [
            {
              id: 'legacy-var',
              key: 'legacyPwd',
              label: 'Legacy Password',
              description: '',
              type: VariableInputEnum.password,
              valueType: WorkflowIOValueTypeEnum.string,
              defaultValue: { value: 'AUTOSAVE-V1-SECRET' }
            }
          ]
        },
        autoSave: true
      }
    });
    expect(autoSaveInitial.code, String(autoSaveInitial.error)).toBe(200);
    const autoSaveVersionId = String(autoSaveInitial.data?.versionId);

    const origRunInTransaction = dalTransaction.runInTransaction;
    let attempts = 0;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation((callback, options) =>
        origRunInTransaction(async (tx) => {
          attempts += 1;
          if (attempts === 2) {
            // 第一次尝试已回滚，模拟并发请求 B 抢先更新了同一条 autoSave 草稿的密码变量
            const concurrentCipher = encryptSecret('CONCURRENT-B-AUTOSAVE-SECRET');
            await connectionMongo.connection.collection('app_versions').updateOne(
              { _id: new Types.ObjectId(autoSaveVersionId) },
              {
                $set: {
                  'chatConfig.variables.0.defaultValue': { secret: concurrentCipher }
                }
              }
            );
          }
          const result = await callback(tx);
          if (attempts === 1) {
            throw new DbTransactionConflictError(
              new Error('Simulated concurrent autoSave conflict')
            );
          }
          return result;
        }, options)
      );

    try {
      const autoSaveRetryRes = await Call<
        Record<string, unknown>,
        { appId: string },
        PublishAppResponseType
      >(publishAppHandler, {
        auth: owner,
        query: { appId: legacyAppId },
        body: {
          nodes: legacyDetail.data?.nodes,
          edges: legacyDetail.data?.edges,
          chatConfig: {
            variables: [
              {
                id: 'legacy-var',
                key: 'legacyPwd',
                label: 'Legacy Password',
                description: '',
                type: VariableInputEnum.password,
                valueType: WorkflowIOValueTypeEnum.string,
                defaultValue: { secret: SecretMaskedValue }
              }
            ]
          },
          sourceVersionId: autoSaveVersionId,
          autoSave: true
        }
      });
      expect(autoSaveRetryRes.code, String(autoSaveRetryRes.error)).toBe(200);
    } finally {
      txSpy.mockRestore();
    }

    expect(attempts).toBeGreaterThanOrEqual(2);
    const draftAfterRetry = await getAppDraftWorkflow(legacyAppId);
    expect(
      decryptSecret(readCipherFromValue(draftAfterRetry.chatConfig?.variables?.[0]?.defaultValue))
    ).toBe('CONCURRENT-B-AUTOSAVE-SECRET');

    // 6. Agent 子工具密码字段（含与旧 MCP 同名的 toolData / system_toolData）及历史纯字符串密码：
    //    详情读取成功并经 serializeAgentTool 序列化（不含 flowNodeType），
    //    在预览可用和预览暂不可用两种情况下原样自动保存，均应保留并加密原值（不报错、不写成占位符或清空），且保留普通字符串。
    for (const passwordKey of ['legacyPwd', 'toolData', 'system_toolData'] as const) {
      const childPluginCreate = await Call(createAppHandler, {
        auth: owner,
        body: {
          name: `agent-child-legacy-plugin-${passwordKey}`,
          type: AppTypeEnum.workflowTool,
          edges: [
            {
              source: 'plugin-in',
              target: 'plugin-out',
              sourceHandle: 'plugin-in-source-right',
              targetHandle: 'plugin-out-target-left'
            }
          ],
          chatConfig: {},
          nodes: [
            {
              nodeId: 'plugin-in',
              flowNodeType: FlowNodeTypeEnum.pluginInput,
              name: 'Plugin Input',
              inputs: [
                {
                  key: passwordKey,
                  label: `Password ${passwordKey}`,
                  renderTypeList: [FlowNodeInputTypeEnum.password],
                  valueType: WorkflowIOValueTypeEnum.string
                },
                {
                  key: 'ordinaryText',
                  label: 'Ordinary Text',
                  renderTypeList: [FlowNodeInputTypeEnum.input],
                  valueType: WorkflowIOValueTypeEnum.string
                }
              ],
              outputs: []
            },
            {
              nodeId: 'plugin-out',
              flowNodeType: FlowNodeTypeEnum.pluginOutput,
              name: 'Plugin Output',
              inputs: [],
              outputs: []
            }
          ]
        }
      });
      expect(childPluginCreate.code, String(childPluginCreate.error)).toBe(200);
      const childPluginAppId = String(childPluginCreate.data);
      const agentAppId = await onCreateApp({
        name: `agent-legacy-tool-autosave-${passwordKey}`,
        type: AppTypeEnum.workflow,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        nodes: [],
        edges: [],
        chatConfig: {}
      });
      const agentToolRefId = `personal-${childPluginAppId}`;
      const expectedSecret = `LEGACY-AGENT-AUTOSAVE-${passwordKey}`;
      const legacyAgentVersion = await injectRepo(AppVersionRepoToken).create({
        data: {
          tmbId: owner.tmbId,
          appId: agentAppId,
          versionName: `legacy-agent-v1-${passwordKey}`,
          isPublish: true,
          nodes: [
            {
              nodeId: 'agent-node',
              flowNodeType: FlowNodeTypeEnum.agent,
              name: 'Agent',
              inputs: [
                {
                  key: NodeInputKeyEnum.selectedTools,
                  label: 'Selected Tools',
                  renderTypeList: [FlowNodeInputTypeEnum.hidden],
                  value: [
                    {
                      id: agentToolRefId,
                      name: `agent-child-legacy-plugin-${passwordKey}`,
                      inputs: [
                        { key: passwordKey, mode: 'manual' },
                        { key: 'ordinaryText', mode: 'manual' }
                      ],
                      config: {
                        [passwordKey]: expectedSecret,
                        ordinaryText: 'keep-agent-text'
                      }
                    }
                  ]
                }
              ],
              outputs: []
            }
          ],
          edges: [],
          chatConfig: {},
          time: new Date()
        }
      });

      const agentDetailRes = await Call<
        Record<string, never>,
        { appId: string },
        GetAppDetailResponseType
      >(detailAppHandler, {
        auth: owner,
        query: { appId: agentAppId }
      });
      expect(agentDetailRes.code, String(agentDetailRes.error)).toBe(200);
      const agentDetailNode = agentDetailRes.data?.nodes[0];
      const selectedToolsInput = agentDetailNode?.inputs.find(
        (item) => item.key === NodeInputKeyEnum.selectedTools
      );
      if (!agentDetailNode || !Array.isArray(selectedToolsInput?.value)) {
        throw new Error('Expected agent detail selectedTools array');
      }
      const detailTool = SelectedToolItemTypeSchema.parse(selectedToolsInput.value[0]);
      expect(detailTool.inputs.find((item) => item.key === passwordKey)?.value).toEqual({
        secret: SecretMaskedValue
      });
      expect(detailTool.inputs.find((item) => item.key === 'ordinaryText')?.value).toBe(
        'keep-agent-text'
      );

      const serializedAgentTool = serializeAgentTool({ tool: detailTool });
      expect(serializedAgentTool).not.toHaveProperty('flowNodeType');
      expect(serializedAgentTool.config?.[passwordKey]).toEqual({ secret: SecretMaskedValue });
      expect(serializedAgentTool.config?.ordinaryText).toBe('keep-agent-text');

      // 6a. 预览可用时自动保存
      const autoSavePreviewOkRes = await Call<
        Record<string, unknown>,
        { appId: string },
        PublishAppResponseType
      >(publishAppHandler, {
        auth: owner,
        query: { appId: agentAppId },
        body: {
          nodes: [
            {
              ...agentDetailNode,
              inputs: agentDetailNode.inputs.map((input) =>
                input.key === NodeInputKeyEnum.selectedTools
                  ? { ...input, value: [serializedAgentTool] }
                  : input
              )
            }
          ],
          edges: [],
          chatConfig: agentDetailRes.data?.chatConfig,
          sourceVersionId: String(legacyAgentVersion._id),
          autoSave: true
        }
      });
      expect(
        autoSavePreviewOkRes.code,
        `${passwordKey} preview-ok: ${String(autoSavePreviewOkRes.error)}`
      ).toBe(200);

      const savedDraftPreviewOk = await getAppDraftWorkflow(agentAppId);
      const savedSelectedToolsOk = savedDraftPreviewOk.nodes[0]?.inputs.find(
        (item) => item.key === NodeInputKeyEnum.selectedTools
      )?.value;
      const savedToolEntryOk: unknown = Array.isArray(savedSelectedToolsOk)
        ? savedSelectedToolsOk[0]
        : undefined;
      const savedToolConfigOk =
        isPlainRecord(savedToolEntryOk) && isPlainRecord(savedToolEntryOk.config)
          ? savedToolEntryOk.config
          : undefined;
      expect(
        decryptSecret(readCipherFromValue(savedToolConfigOk?.[passwordKey])),
        `${passwordKey} preview-ok`
      ).toBe(expectedSecret);
      expect(savedToolConfigOk?.ordinaryText).toBe('keep-agent-text');

      // 6b. 仅在保存时模拟预览暂不可用，仍应保留加密原值而不写入占位符
      const previewFailSpy = vi
        .spyOn(clientToolUtils, 'getClientToolPreviewNode')
        .mockRejectedValue(new Error('Preview temporarily unavailable'));
      try {
        const autoSavePreviewFailRes = await Call<
          Record<string, unknown>,
          { appId: string },
          PublishAppResponseType
        >(publishAppHandler, {
          auth: owner,
          query: { appId: agentAppId },
          body: {
            nodes: [
              {
                ...agentDetailNode,
                inputs: agentDetailNode.inputs.map((input) =>
                  input.key === NodeInputKeyEnum.selectedTools
                    ? { ...input, value: [serializedAgentTool] }
                    : input
                )
              }
            ],
            edges: [],
            chatConfig: agentDetailRes.data?.chatConfig,
            sourceVersionId: String(legacyAgentVersion._id),
            autoSave: true
          }
        });
        expect(
          autoSavePreviewFailRes.code,
          `${passwordKey} preview-fail: ${String(autoSavePreviewFailRes.error)}`
        ).toBe(200);
      } finally {
        previewFailSpy.mockRestore();
      }

      const savedAgentDraft = await getAppDraftWorkflow(agentAppId);
      const savedSelectedTools = savedAgentDraft.nodes[0]?.inputs.find(
        (item) => item.key === NodeInputKeyEnum.selectedTools
      )?.value;
      const savedToolEntry: unknown = Array.isArray(savedSelectedTools)
        ? savedSelectedTools[0]
        : undefined;
      const savedToolConfig =
        isPlainRecord(savedToolEntry) && isPlainRecord(savedToolEntry.config)
          ? savedToolEntry.config
          : undefined;
      expect(
        decryptSecret(readCipherFromValue(savedToolConfig?.[passwordKey])),
        `${passwordKey} preview-fail`
      ).toBe(expectedSecret);
      expect(savedToolConfig?.ordinaryText).toBe('keep-agent-text');
    }

    // 7. Agent 同时选择同 ID 的系统工具与团队工具（含旧 toolConfig.systemTool.source），
    //    原样自动保存应各自保留独立凭据 [A, B]，不互相覆盖。
    const sysCipherA = encryptSecret('AGENT-SAME-ID-SYS-A');
    const teamCipherB = encryptSecret('AGENT-SAME-ID-TEAM-B');
    const teamPluginSource = `teamId:${owner.teamId}`;
    const multiSourceAgentAppId = await onCreateApp({
      name: 'agent-same-id-multi-source',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [],
      edges: [],
      chatConfig: {}
    });
    const multiSourceVersion = await injectRepo(AppVersionRepoToken).create({
      data: {
        tmbId: owner.tmbId,
        appId: multiSourceAgentAppId,
        versionName: 'multi-source-v1',
        isPublish: true,
        nodes: [
          {
            nodeId: 'agent-multi',
            flowNodeType: FlowNodeTypeEnum.agent,
            name: 'Agent',
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: 'Selected Tools',
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                value: [
                  {
                    id: 'systemTool-shared-demo',
                    name: 'Shared System',
                    inputs: [],
                    config: {
                      [NodeInputKeyEnum.systemInputConfig]: {
                        type: 'manual',
                        value: { apiKey: { secret: sysCipherA } }
                      }
                    }
                  },
                  {
                    id: 'systemTool-shared-demo',
                    name: 'Shared Team',
                    toolConfig: {
                      systemTool: {
                        toolId: 'systemTool-shared-demo',
                        source: teamPluginSource
                      }
                    },
                    inputs: [],
                    config: {
                      [NodeInputKeyEnum.systemInputConfig]: {
                        type: 'manual',
                        value: { apiKey: { secret: teamCipherB } }
                      }
                    }
                  }
                ]
              }
            ],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: {},
        time: new Date()
      }
    });

    const multiSourcePreviewSpy = vi
      .spyOn(clientToolUtils, 'getClientToolPreviewNode')
      .mockImplementation(async ({ appId: toolAppId, source }) => ({
        id: `preview-${source ?? 'system'}`,
        pluginId: toolAppId,
        source,
        flowNodeType: FlowNodeTypeEnum.tool,
        name: toolAppId,
        avatar: '',
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: 'Auth',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }]
          }
        ],
        outputs: []
      }));
    try {
      const multiAutoSaveRes = await Call<
        Record<string, unknown>,
        { appId: string },
        PublishAppResponseType
      >(publishAppHandler, {
        auth: owner,
        query: { appId: multiSourceAgentAppId },
        body: {
          nodes: [
            {
              nodeId: 'agent-multi',
              flowNodeType: FlowNodeTypeEnum.agent,
              name: 'Agent',
              inputs: [
                {
                  key: NodeInputKeyEnum.selectedTools,
                  label: 'Selected Tools',
                  renderTypeList: [FlowNodeInputTypeEnum.hidden],
                  value: [
                    {
                      id: 'systemTool-shared-demo',
                      name: 'Shared System',
                      source: 'system',
                      inputs: [],
                      config: {
                        [NodeInputKeyEnum.systemInputConfig]: {
                          type: 'manual',
                          value: { apiKey: { secret: SecretMaskedValue } }
                        }
                      }
                    },
                    {
                      id: 'systemTool-shared-demo',
                      name: 'Shared Team',
                      source: teamPluginSource,
                      inputs: [],
                      config: {
                        [NodeInputKeyEnum.systemInputConfig]: {
                          type: 'manual',
                          value: { apiKey: { secret: SecretMaskedValue } }
                        }
                      }
                    }
                  ]
                }
              ],
              outputs: []
            }
          ],
          edges: [],
          chatConfig: {},
          sourceVersionId: String(multiSourceVersion._id),
          autoSave: true
        }
      });
      expect(multiAutoSaveRes.code, String(multiAutoSaveRes.error)).toBe(200);
    } finally {
      multiSourcePreviewSpy.mockRestore();
    }

    const savedMultiDraft = await getAppDraftWorkflow(multiSourceAgentAppId);
    const savedMultiTools = savedMultiDraft.nodes[0]?.inputs.find(
      (item) => item.key === NodeInputKeyEnum.selectedTools
    )?.value;
    if (!Array.isArray(savedMultiTools) || savedMultiTools.length !== 2) {
      throw new Error('Expected two saved multi-source tools');
    }
    const readSavedSysApiKey = (entry: unknown) => {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.config)) return undefined;
      const sysCfg = entry.config[NodeInputKeyEnum.systemInputConfig];
      if (!isPlainRecord(sysCfg) || !isPlainRecord(sysCfg.value)) return undefined;
      return decryptSecret(readCipherFromValue(sysCfg.value.apiKey));
    };
    expect(savedMultiTools.map(readSavedSysApiKey)).toEqual([
      'AGENT-SAME-ID-SYS-A',
      'AGENT-SAME-ID-TEAM-B'
    ]);
  });

  it('masks password variables in non-stream detail=true JSON responses and stopped completion responses', async () => {
    const { writeStoppedChatCompletionResponse } =
      await import('@fastgpt/service/core/chat/stoppedResponse');
    const { runAppChatCompletionsViaTransport } =
      await import('@/service/core/workflow/completionsTransport');
    const { ChatRoleEnum, ChatSourceEnum, ChatSourceTypeEnum } =
      await import('@fastgpt/global/core/chat/constants');
    const { AuthUserTypeEnum } = await import('@fastgpt/global/support/permission/constant');
    const { createNextHttpContext } = await import('@test/utils/httpFixture');

    const variableConfig = [
      {
        id: 'v-pwd',
        key: 'pwd',
        label: 'API Password',
        description: '',
        type: VariableInputEnum.password,
        valueType: WorkflowIOValueTypeEnum.string
      },
      {
        id: 'v-plain',
        key: 'topic',
        label: 'Topic',
        description: '',
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];
    const cipher = encryptSecret('NON-STREAM-PWD');

    // 1. writeStoppedChatCompletionResponse（非流式 detail=true）不得泄漏密文
    const stoppedCtx = createNextHttpContext({});
    let stoppedJson: Record<string, unknown> | undefined;
    stoppedCtx.res.json = ((payload: Record<string, unknown>) => {
      stoppedJson = payload;
      return stoppedCtx.res;
    }) as typeof stoppedCtx.res.json;

    await writeStoppedChatCompletionResponse({
      req: stoppedCtx.req,
      res: stoppedCtx.res,
      stream: false,
      detail: true,
      teamId: 'team-1',
      sourceId: 'app-1',
      chatId: 'chat-stopped-1',
      variablesConfig: variableConfig,
      inputVariables: { pwd: { secret: cipher }, topic: 'hello' },
      maxFileAmount: 5
    });
    expect(stoppedJson?.newVariables).toEqual({
      pwd: { secret: SecretMaskedValue },
      topic: 'hello'
    });
    expect(JSON.stringify(stoppedJson)).not.toContain(cipher);
    expect(JSON.stringify(stoppedJson)).not.toContain('NON-STREAM-PWD');

    // 2. runAppChatCompletionsViaTransport（非流式 detail=true）脱敏 newVariables 中的密码密文
    const completionCtx = createNextHttpContext({});
    let completionJson: Record<string, unknown> | undefined;
    completionCtx.res.json = ((payload: Record<string, unknown>) => {
      completionJson = payload;
      return completionCtx.res;
    }) as typeof completionCtx.res.json;

    const fakeTransport: Parameters<typeof runAppChatCompletionsViaTransport>[0]['transport'] = {
      mode: 'loopback',
      enqueue: vi.fn(async () => undefined),
      removePendingJob: vi.fn(async () => false),
      isRunAlive: vi.fn(async () => false),
      deleteInput: vi.fn(async () => false),
      subscribeStream: vi.fn(async (options) => {
        const sub = {
          unsubscribe: vi.fn(async () => undefined),
          pause: vi.fn(),
          resume: vi.fn(),
          getEpoch: () => options.epoch
        };
        options.onSubscription?.(sub);
        queueMicrotask(() => {
          options.onFrame({
            id: '1-0',
            type: 'terminal',
            epoch: options.epoch,
            payload: {
              status: 'completed',
              hasResultPayload: true
            }
          });
        });
        return sub;
      }),
      getResult: vi.fn(async (runId: string) => ({
        runId,
        epoch: 1,
        status: 'completed' as const,
        assistantResponses: [{ text: { content: 'ok' } }],
        newVariables: { pwd: { secret: cipher }, topic: 'hello' },
        durationSeconds: 0.1,
        stopped: false,
        flowResponses: []
      }))
    };

    await runAppChatCompletionsViaTransport({
      apiVersion: 'v2',
      req: completionCtx.req,
      res: completionCtx.res,
      transport: fakeTransport,
      variableConfig,
      preparedRound: {
        chatId: 'chat-json-1',
        responseChatItemId: 'resp-json-1',
        shouldPersistChatRound: false,
        shouldFinalizePreparedRound: false,
        generationToken: 'tok-1'
      } as Parameters<typeof runAppChatCompletionsViaTransport>[0]['preparedRound'],
      teamId: 'team-1',
      tmbId: 'tmb-1',
      uid: 'tmb-1',
      runningAppId: 'app-1',
      saveChatId: 'chat-json-1',
      finalResponseChatItemId: 'resp-json-1',
      stream: false,
      detail: true,
      showCite: false,
      showRunningStatus: false,
      responseAllData: false,
      canReadModerationRecords: false,
      workflowRetainDatasetCite: false,
      jsonRetainDatasetCite: false,
      authType: AuthUserTypeEnum.token,
      source: ChatSourceEnum.api,
      sourceName: 'API',
      isPlugin: false,
      workflowUserQuestion: {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'hi' } }]
      },
      newHistories: [],
      chatMessages: [],
      historyLimit: 6,
      maxFileAmount: 5,
      maxBytesPerFile: 1024,
      runtimeVariables: {},
      entryVariables: {},
      getStreamResponseContext: () => undefined,
      setStreamResponseContext: () => undefined,
      setLeaseHandedOff: () => undefined,
      markRoundFinalized: () => undefined,
      releaseGenerationLeaseOnce: async () => undefined
    });

    expect(completionJson?.newVariables).toEqual({
      pwd: { secret: SecretMaskedValue },
      topic: 'hello'
    });
    expect(JSON.stringify(completionJson)).not.toContain(cipher);
    expect(JSON.stringify(completionJson)).not.toContain('NON-STREAM-PWD');
    expect(ChatSourceTypeEnum.app).toBe('app');
  });
});
