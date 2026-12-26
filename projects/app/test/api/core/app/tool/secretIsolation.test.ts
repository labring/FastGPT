import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { getUser } from '@test/datas/users';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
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
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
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
    const storedPassword = storedVersion.nodes[0].inputs[0].value as { secret: string };
    expect(storedPassword.secret).toBeTruthy();
    expect(decryptSecret(storedPassword.secret)).toBe('TOP-SECRET-API-KEY');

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
    expect(previewText).not.toContain(storedPassword.secret);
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
    expect(JSON.stringify(chatInitRes.data)).not.toContain(storedPassword.secret);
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
    expect(JSON.stringify(outLinkInitRes.data)).not.toContain(storedPassword.secret);
    expect(JSON.stringify(outLinkInitRes.data)).not.toContain('TOP-SECRET-API-KEY');

    // 3. 即使攻击者通过其他渠道拿到密文，所有工具调试接口都必须硬拒绝解密客户端提交的真密文
    const rawCipherHeader = { Authorization: { secret: storedPassword.secret } };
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
});
