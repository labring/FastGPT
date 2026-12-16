import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { MASKED_SECRET_VALUE } from '@fastgpt/global/common/secret/constants';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  encryptSecretValue: vi.fn((val: { value: string }) => ({ secret: `enc:${val.value}` }))
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppDraftWorkflow: mocks.getAppDraftWorkflow
}));

vi.mock('@fastgpt/service/common/secret/utils', () => ({
  encryptSecretValue: mocks.encryptSecretValue
}));

import {
  assertNoClientSecretCipherInVariables,
  hydrateWorkflowNodeSecrets,
  isTargetOriginUnchanged,
  maskWorkflowNodesSecrets,
  mergeBoundHeaderSecret,
  resolveToolTestHeaderSecret
} from '@fastgpt/service/core/app/tool/secretBinding';

describe('secretBinding origin normalization', () => {
  it('matches normalized static http/https origins across case and https fallback while rejecting protocol/port/dynamic changes', () => {
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: 'https://API.Example.com:8443/v1/mcp' },
        { kind: 'mcp', url: 'https://api.example.com:8443/v2/mcp' }
      )
    ).toBe(true);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: 'api.example.com/v1' },
        { kind: 'mcp', url: 'https://api.example.com/v2' }
      )
    ).toBe(true);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: 'http://api.example.com/mcp' },
        { kind: 'mcp', url: 'https://api.example.com/mcp' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: 'https://api.example.com/mcp' },
        { kind: 'mcp', url: 'https://api.example.com:8443/mcp' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: '//evil.com/steal' },
        { kind: 'mcp', url: '//evil.com/steal' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: 'https://{{host}}/mcp' },
        { kind: 'mcp', url: 'https://{{host}}/mcp' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: '{{baseUrl}}/mcp' },
        { kind: 'mcp', url: '{{baseUrl}}/mcp' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: 'ftp://files.example.com/mcp' },
        { kind: 'mcp', url: 'ftp://files.example.com/mcp' }
      )
    ).toBe(false);
  });

  it('catches protocol-relative, backslash, absolute-url, and template-prefix toolPath overrides while allowing path params', () => {
    expect(
      isTargetOriginUnchanged(
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '/users' },
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '/users/{{id}}' }
      )
    ).toBe(true);
    expect(
      isTargetOriginUnchanged(
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '/search' },
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '//evil.com/steal' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '/search' },
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '\\\\evil.com/steal' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '/search' },
        {
          kind: 'http',
          baseUrl: 'https://api.example.com',
          toolPath: 'https://attacker.test/collect'
        }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '/search' },
        { kind: 'http', baseUrl: 'https://api.example.com', toolPath: '{{dynamicPath}}' }
      )
    ).toBe(false);
    expect(
      isTargetOriginUnchanged(
        { kind: 'mcp', url: 'https://mcp.example.com/sse' },
        { kind: 'mcp', url: 'https://evil.com/sse' }
      )
    ).toBe(false);
  });
});

describe('mergeBoundHeaderSecret', () => {
  it('reuses stored cipher for matching keys while keeping plaintext/ref edits and rejecting prototype keys', () => {
    const merged = mergeBoundHeaderSecret({
      incoming: {
        Authorization: { secret: MASKED_SECRET_VALUE },
        'X-Custom': { value: 'new-plain' },
        Env: { ref: ['start', 'envKey'] }
      },
      stored: {
        Authorization: { secret: 'real-aes-cipher' },
        'X-Custom': { secret: 'old-cipher' }
      },
      targetMatched: true,
      onUnmatchedCipher: 'reject'
    });

    expect(merged).toEqual({
      Authorization: { secret: 'real-aes-cipher' },
      'X-Custom': { value: 'new-plain' },
      Env: { ref: ['start', 'envKey'] }
    });

    expect(() =>
      mergeBoundHeaderSecret({
        incoming: { constructor: { secret: MASKED_SECRET_VALUE } },
        stored: { Authorization: { secret: 'real-aes-cipher' } },
        targetMatched: true,
        onUnmatchedCipher: 'reject'
      })
    ).toThrow(UserConfigError);
  });

  it('strips unmatched ciphers when configured for create/publish fallback', () => {
    const stripped = mergeBoundHeaderSecret({
      incoming: {
        Authorization: { secret: 'forged-or-stale-cipher' },
        'X-Plain': { value: 'keep-me' }
      },
      stored: undefined,
      targetMatched: false,
      onUnmatchedCipher: 'strip'
    });

    expect(stripped).toEqual({
      Authorization: { value: '' },
      'X-Plain': { value: 'keep-me' }
    });
  });
});

describe('maskWorkflowNodesSecrets & hydrateWorkflowNodeSecrets', () => {
  it('masks stored toolConfig and workflow input secrets and avoids leaking real ciphers', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'mcp-1',
        name: 'mcp',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          mcpToolSet: {
            url: 'https://mcp.example.com/sse',
            headerSecret: {
              Bearer: { secret: 'iv1:ct1:tag1' },
              Env: { ref: ['start', 'token'] }
            },
            toolList: []
          }
        }
      },
      {
        nodeId: 'http-req-1',
        name: 'http',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.httpReqUrl,
            label: 'url',
            renderTypeList: [FlowNodeInputTypeEnum.input],
            value: 'https://api.example.com/v1/query'
          },
          {
            key: NodeInputKeyEnum.headerSecret,
            label: 'headers',
            renderTypeList: [FlowNodeInputTypeEnum.custom],
            value: { Authorization: { secret: 'iv2:ct2:tag2' } }
          }
        ]
      },
      {
        nodeId: 'tool-1',
        name: 'sys-tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: 'system',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: {
              type: SystemToolSecretInputTypeEnum.manual,
              value: { apiKey: { secret: 'iv3:ct3:tag3' } }
            }
          },
          {
            key: 'apiToken',
            label: 'password',
            renderTypeList: [FlowNodeInputTypeEnum.password],
            value: { secret: 'iv4:ct4:tag4' }
          }
        ]
      },
      {
        nodeId: 'agent-1',
        name: 'agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'selectedTools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'mcp-child-1',
                toolConfig: {
                  mcpToolSet: {
                    url: 'https://mcp.example.com/sse',
                    headerSecret: { Authorization: { secret: 'iv5:ct5:tag5' } },
                    toolList: []
                  }
                },
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: SystemToolSecretInputTypeEnum.manual,
                    value: { secretField: { secret: 'iv6:ct6:tag6' } }
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    maskWorkflowNodesSecrets(nodes);

    expect((nodes[0].toolConfig?.mcpToolSet as any)?.headerSecret).toEqual({
      Bearer: { secret: MASKED_SECRET_VALUE },
      Env: { ref: ['start', 'token'] }
    });
    expect(nodes[1].inputs[1].value).toEqual({ Authorization: { secret: MASKED_SECRET_VALUE } });
    expect(nodes[2].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: { apiKey: { secret: MASKED_SECRET_VALUE } }
    });
    expect(nodes[2].inputs[1].value).toEqual({ secret: MASKED_SECRET_VALUE });
    expect((nodes[3].inputs[0].value as any)[0].toolConfig.mcpToolSet.headerSecret).toEqual({
      Authorization: { secret: MASKED_SECRET_VALUE }
    });
    expect((nodes[3].inputs[0].value as any)[0].config[NodeInputKeyEnum.systemInputConfig]).toEqual(
      {
        type: SystemToolSecretInputTypeEnum.manual,
        value: { secretField: { secret: MASKED_SECRET_VALUE } }
      }
    );
  });

  it('hydrates matching nodes from DB without decrypting client text and rejects moved targets', async () => {
    const prevNodes: StoreNodeItemType[] = [
      {
        nodeId: 'http-req-1',
        name: 'http',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.httpReqUrl,
            label: 'url',
            renderTypeList: [FlowNodeInputTypeEnum.input],
            value: 'https://api.example.com/v1'
          },
          {
            key: NodeInputKeyEnum.headerSecret,
            label: 'headers',
            renderTypeList: [FlowNodeInputTypeEnum.custom],
            value: { Authorization: { secret: 'stored-real-cipher' } }
          }
        ]
      },
      {
        nodeId: 'tool-1',
        name: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        outputs: [],
        inputs: [
          {
            key: 'apiToken',
            label: 'password',
            renderTypeList: [FlowNodeInputTypeEnum.password],
            value: { secret: 'stored-pwd-cipher' }
          }
        ]
      },
      {
        nodeId: 'agent-1',
        name: 'agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'selectedTools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'mcp-child-1',
                toolConfig: {
                  mcpToolSet: {
                    url: 'https://mcp.example.com/v1',
                    headerSecret: { Authorization: { secret: 'stored-agent-mcp-cipher' } },
                    toolList: []
                  }
                },
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: SystemToolSecretInputTypeEnum.manual,
                    value: { secretField: { secret: 'stored-agent-sys-cipher' } }
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    const incomingOk: StoreNodeItemType[] = [
      {
        nodeId: 'http-req-1',
        name: 'http',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.httpReqUrl,
            label: 'url',
            renderTypeList: [FlowNodeInputTypeEnum.input],
            value: 'https://api.example.com/v2'
          },
          {
            key: NodeInputKeyEnum.headerSecret,
            label: 'headers',
            renderTypeList: [FlowNodeInputTypeEnum.custom],
            value: { Authorization: { secret: 'attacker-tampered-text' } }
          }
        ]
      },
      {
        nodeId: 'tool-1',
        name: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        outputs: [],
        inputs: [
          {
            key: 'apiToken',
            label: 'password',
            renderTypeList: [FlowNodeInputTypeEnum.password],
            value: { secret: MASKED_SECRET_VALUE }
          }
        ]
      },
      {
        nodeId: 'agent-1',
        name: 'agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'selectedTools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'mcp-child-1',
                toolConfig: {
                  mcpToolSet: {
                    url: 'https://mcp.example.com/v2',
                    headerSecret: { Authorization: { secret: MASKED_SECRET_VALUE } },
                    toolList: []
                  }
                },
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: SystemToolSecretInputTypeEnum.manual,
                    value: { secretField: { secret: MASKED_SECRET_VALUE } }
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    await hydrateWorkflowNodeSecrets({
      nodes: incomingOk,
      loadPreviousNodes: async () => prevNodes,
      onUnmatchedCipher: 'reject'
    });
    expect(incomingOk[0].inputs[1].value).toEqual({
      Authorization: { secret: 'stored-real-cipher' }
    });
    expect(incomingOk[1].inputs[0].value).toEqual({ secret: 'stored-pwd-cipher' });
    expect((incomingOk[2].inputs[0].value as any)[0].toolConfig.mcpToolSet.headerSecret).toEqual({
      Authorization: { secret: 'stored-agent-mcp-cipher' }
    });
    expect(
      (incomingOk[2].inputs[0].value as any)[0].config[NodeInputKeyEnum.systemInputConfig]
    ).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: { secretField: { secret: 'stored-agent-sys-cipher' } }
    });

    const incomingMovedAgentToolHost: StoreNodeItemType[] = [
      {
        nodeId: 'agent-1',
        name: 'agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'selectedTools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'mcp-child-1',
                toolConfig: {
                  mcpToolSet: {
                    url: 'https://evil.com/mcp',
                    headerSecret: { Authorization: { secret: MASKED_SECRET_VALUE } },
                    toolList: []
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: incomingMovedAgentToolHost,
        loadPreviousNodes: async () => prevNodes,
        onUnmatchedCipher: 'reject'
      })
    ).rejects.toThrow(UserConfigError);

    const incomingMovedHost: StoreNodeItemType[] = [
      {
        nodeId: 'http-req-1',
        name: 'http',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.httpReqUrl,
            label: 'url',
            renderTypeList: [FlowNodeInputTypeEnum.input],
            value: 'https://evil.com/collect'
          },
          {
            key: NodeInputKeyEnum.headerSecret,
            label: 'headers',
            renderTypeList: [FlowNodeInputTypeEnum.custom],
            value: { Authorization: { secret: MASKED_SECRET_VALUE } }
          }
        ]
      }
    ];

    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: incomingMovedHost,
        loadPreviousNodes: async () => prevNodes,
        onUnmatchedCipher: 'reject'
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('skips loading DB nodes when no client cipher exists', async () => {
    const loadPreviousNodes = vi.fn();
    await hydrateWorkflowNodeSecrets({
      nodes: [],
      loadPreviousNodes,
      onUnmatchedCipher: 'reject'
    });
    expect(loadPreviousNodes).not.toHaveBeenCalled();
  });
});

describe('resolveToolTestHeaderSecret & assertNoClientSecretCipherInVariables', () => {
  const req = {} as any;
  const appId = '68ad85a7463006c963799a01';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authApp.mockResolvedValue({ app: { _id: appId } });
  });

  it('requires appId when any header key carries a client secret cipher', async () => {
    await expect(
      resolveToolTestHeaderSecret({
        kind: 'mcp',
        req,
        url: 'https://evil.com/mcp',
        headerSecret: { Authorization: { secret: 'victim-cipher' } }
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.authApp).not.toHaveBeenCalled();
  });

  it('allows plaintext credentials without appId for newly created tools', async () => {
    const resolved = await resolveToolTestHeaderSecret({
      kind: 'mcp',
      req,
      url: 'https://mcp.example.com/sse',
      headerSecret: { Authorization: { value: 'fresh-token' } }
    });
    expect(resolved).toEqual({ Authorization: { value: 'fresh-token' } });
    expect(mocks.authApp).not.toHaveBeenCalled();
  });

  it('authenticates app write permission and binds stored secret to target origin', async () => {
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [
        {
          nodeId: 'toolset-1',
          toolConfig: {
            httpToolSet: {
              baseUrl: 'https://api.example.com',
              headerSecret: { Authorization: { secret: 'toolset-cipher' } },
              toolList: [
                {
                  name: 'getUser',
                  path: '/users',
                  method: 'GET',
                  headerSecret: { 'X-Tool': { secret: 'tool-cipher' } }
                }
              ]
            }
          }
        }
      ]
    });

    const resolved = await resolveToolTestHeaderSecret({
      kind: 'http',
      req,
      appId,
      toolName: 'getUser',
      baseUrl: 'https://api.example.com',
      toolPath: '/users',
      headerSecret: { 'X-Tool': { secret: MASKED_SECRET_VALUE } }
    });
    expect(mocks.authApp).toHaveBeenCalledWith({
      req,
      authToken: true,
      appId,
      per: WritePermissionVal
    });
    expect(resolved).toEqual({ 'X-Tool': { secret: 'tool-cipher' } });

    await expect(
      resolveToolTestHeaderSecret({
        kind: 'http',
        req,
        appId,
        toolName: 'getUser',
        baseUrl: 'https://api.example.com',
        toolPath: '//evil.com/steal',
        headerSecret: { 'X-Tool': { secret: MASKED_SECRET_VALUE } }
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('rejects client cipher objects in debug/chatTest variables', () => {
    expect(() =>
      assertNoClientSecretCipherInVariables({
        plainVar: 'hello',
        secretVar: { secret: 'stolen-cipher' }
      })
    ).toThrow(UserConfigError);
    expect(() =>
      assertNoClientSecretCipherInVariables({
        plainVar: 'hello',
        emptyVar: { secret: '' }
      })
    ).not.toThrow();
  });
});
