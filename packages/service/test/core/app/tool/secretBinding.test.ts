import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { createApiI18n } from '@fastgpt/service/common/i18n/request';
vi.unmock('@fastgpt/service/common/response');
import { jsonRes } from '@fastgpt/service/common/response';
import type { NodeApiRequest, NodeApiResponse } from '@fastgpt/service/types/http';

const mocks = vi.hoisted(() => ({
  encryptSecretValue: vi.fn((val: { value: string }) => ({ secret: `enc:${val.value}` }))
}));

vi.mock('@fastgpt/service/common/secret/utils', () => ({
  encryptSecretValue: mocks.encryptSecretValue
}));

import {
  extractStaticUrlOrigin,
  isHttpToolInheritingCommonSecret,
  resolveHttpToolExecutionHeaderSecret,
  resolveHttpToolRequestUrl,
  resolveHttpToolTargetOrigin
} from '@fastgpt/service/core/app/httpTool/url';
import {
  assertNoClientSecretCipherInVariables,
  hydrateHttpToolSetSecrets,
  hydrateMcpToolSetHeaderSecret,
  hydrateWorkflowNodeSecrets,
  resolveToolTestHeaderSecret
} from '@fastgpt/service/core/app/tool/secretBinding';

const withI18n = createApiI18n(generatedLoaders);

describe('httpTool url & credential precedence helpers', () => {
  it('computes identical request URLs and static origins while blocking dynamic/escape targets', () => {
    expect(
      resolveHttpToolRequestUrl({ baseUrl: 'api.example.com/v1', toolPath: '/search' })
    ).toEqual({
      fullBaseUrl: 'https://api.example.com/v1',
      fullUrl: 'https://api.example.com/search'
    });
    expect(
      resolveHttpToolRequestUrl({
        baseUrl: undefined,
        toolPath: 'https://api.example.com/v1/search'
      })
    ).toEqual({
      fullBaseUrl: '',
      fullUrl: 'https://api.example.com/v1/search'
    });

    expect(extractStaticUrlOrigin('https://API.Example.com:8443/v1/mcp')).toBe(
      'https://api.example.com:8443'
    );
    expect(extractStaticUrlOrigin('api.example.com/v1')).toBe('https://api.example.com');
    expect(extractStaticUrlOrigin('//evil.com/steal')).toBeUndefined();
    expect(extractStaticUrlOrigin('\\\\evil.com/steal')).toBeUndefined();
    expect(extractStaticUrlOrigin('https://{{host}}/mcp')).toBeUndefined();
    expect(extractStaticUrlOrigin('{{baseUrl}}/mcp')).toBeUndefined();
    expect(extractStaticUrlOrigin('ftp://files.example.com/mcp')).toBeUndefined();
    expect(extractStaticUrlOrigin('https://trusted@api.example.com/v1')).toBeUndefined();
    expect(extractStaticUrlOrigin('https://user:pass@api.example.com/v1')).toBeUndefined();
    expect(extractStaticUrlOrigin('https://@api.example.com/v1')).toBeUndefined();
    expect(extractStaticUrlOrigin('https://:@api.example.com/v1')).toBeUndefined();
    expect(extractStaticUrlOrigin('trusted@api.example.com/v1')).toBeUndefined();
    expect(extractStaticUrlOrigin('https://api.example.com/users/@me')).toBe(
      'https://api.example.com'
    );

    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://api.example.com',
        toolPath: '/{tenant}/users'
      })
    ).toBe('https://api.example.com');
    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://api.example.com',
        toolPath: '@me/profile'
      })
    ).toBe('https://api.example.com');
    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://trusted@api.example.com',
        toolPath: '/users'
      })
    ).toBeUndefined();
    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://api.example.com',
        toolPath: '//trusted@api.example.com/users'
      })
    ).toBeUndefined();
    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://api.example.com',
        toolPath: '{dynamic}/users'
      })
    ).toBeUndefined();
    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://api.example.com',
        toolPath: '//evil.com/steal'
      })
    ).toBe('https://evil.com');
    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://api.example.com',
        toolPath: '\\\\evil.com/steal'
      })
    ).toBe('https://evil.com');
    expect(
      resolveHttpToolTargetOrigin({
        baseUrl: 'https://api.example.com',
        toolPath: 'https://attacker.test/collect'
      })
    ).toBe('https://attacker.test');
  });

  it('matches runtime tool.headerSecret || headerSecret precedence and blocks cross-origin execution', () => {
    expect(isHttpToolInheritingCommonSecret(undefined)).toBe(true);
    expect(isHttpToolInheritingCommonSecret(null)).toBe(true);
    expect(isHttpToolInheritingCommonSecret({})).toBe(false);
    expect(isHttpToolInheritingCommonSecret({ 'X-Tool': { secret: 'cipher' } })).toBe(false);

    expect(
      resolveHttpToolExecutionHeaderSecret({
        toolHeaderSecret: undefined,
        toolSetHeaderSecret: { Authorization: { secret: 'common-cipher' } },
        baseUrl: 'https://api.example.com',
        toolPath: '/search'
      })
    ).toEqual({ Authorization: { secret: 'common-cipher' } });

    expect(
      resolveHttpToolExecutionHeaderSecret({
        toolHeaderSecret: {},
        toolSetHeaderSecret: { Authorization: { secret: 'common-cipher' } },
        baseUrl: 'https://api.example.com',
        toolPath: '//evil.com/steal'
      })
    ).toEqual({});

    expect(() =>
      resolveHttpToolExecutionHeaderSecret({
        toolHeaderSecret: undefined,
        toolSetHeaderSecret: { Authorization: { secret: 'common-cipher' } },
        baseUrl: 'https://api.example.com',
        toolPath: '//evil.com/steal'
      })
    ).toThrow(UserConfigError);
  });
});

describe('hydrateMcpToolSetHeaderSecret & hydrateHttpToolSetSecrets', () => {
  it('hydrates stored MCP ciphers for both legacy ciphertext and future masked placeholders while blocking prototype keys', () => {
    const storedMcpToolSet = {
      url: 'https://mcp.example.com/v1/sse',
      headerSecret: {
        Authorization: { secret: 'stored-real-cipher' },
        Legacy: { value: 'legacy-plain' },
        toString: { secret: 'proto-trap' }
      }
    };

    const fromLegacyRead = hydrateMcpToolSetHeaderSecret({
      incomingUrl: 'https://mcp.example.com/v2/sse',
      incomingHeaderSecret: {
        Authorization: { secret: 'stored-real-cipher' },
        Legacy: { secret: '********' },
        'X-Plain': { value: 'new-plain' },
        Env: { ref: ['start', 'envKey'] }
      },
      storedMcpToolSet,
      onUnmatchedCipher: 'reject'
    });

    expect(fromLegacyRead).toEqual({
      Authorization: { secret: 'stored-real-cipher' },
      Legacy: { secret: 'enc:legacy-plain' },
      'X-Plain': { value: 'new-plain' },
      Env: { ref: ['start', 'envKey'] }
    });

    expect(() =>
      hydrateMcpToolSetHeaderSecret({
        incomingUrl: 'https://mcp.example.com/v2/sse',
        incomingHeaderSecret: { Authorization: { secret: 'forged-same-key-cipher' } },
        storedMcpToolSet,
        onUnmatchedCipher: 'reject'
      })
    ).toThrow(UserConfigError);

    expect(() =>
      hydrateMcpToolSetHeaderSecret({
        incomingUrl: 'https://trusted@mcp.example.com/v2/sse',
        incomingHeaderSecret: { Authorization: { secret: 'stored-real-cipher' } },
        storedMcpToolSet,
        onUnmatchedCipher: 'reject'
      })
    ).toThrow(UserConfigError);

    expect(() =>
      hydrateMcpToolSetHeaderSecret({
        incomingUrl: 'https://mcp.example.com/v2/sse',
        incomingHeaderSecret: { constructor: { secret: '********' } },
        storedMcpToolSet,
        onUnmatchedCipher: 'reject'
      })
    ).toThrow(UserConfigError);

    expect(() =>
      hydrateMcpToolSetHeaderSecret({
        incomingUrl: 'https://evil.com/sse',
        incomingHeaderSecret: { Authorization: { secret: 'stored-real-cipher' } },
        storedMcpToolSet,
        onUnmatchedCipher: 'reject'
      })
    ).toThrow(UserConfigError);
  });

  it('validates HTTP common headerSecret against all inheriting child tool effective origins', () => {
    const stored = {
      baseUrl: 'https://api.example.com',
      headerSecret: { Authorization: { secret: 'common-cipher' } },
      toolList: [
        { name: 'search', path: '/v1/search', method: 'GET' },
        {
          name: 'partner',
          path: 'https://partner.example.com/hook',
          method: 'POST',
          headerSecret: { 'X-Partner': { secret: 'partner-cipher' } }
        }
      ]
    };

    // Inheriting tool stays on api.example.com, explicit-secret tool stays on partner.example.com -> OK
    const valid = hydrateHttpToolSetSecrets({
      incoming: {
        baseUrl: 'https://api.example.com/v2',
        headerSecret: { Authorization: { secret: '********' } },
        toolList: [
          { name: 'search', path: '/v2/{tenant}/search', method: 'GET' },
          {
            name: 'partner',
            path: 'https://partner.example.com/v2/hook',
            method: 'POST',
            headerSecret: { 'X-Partner': { secret: '********' } }
          }
        ]
      },
      stored,
      onUnmatchedCipher: 'reject'
    });
    expect(valid.headerSecret).toEqual({ Authorization: { secret: 'common-cipher' } });
    expect((valid.toolList?.[1] as any).headerSecret).toEqual({
      'X-Partner': { secret: 'partner-cipher' }
    });

    // Inheriting tool redirects to //evil.com/steal while baseUrl stays unchanged -> rejected!
    expect(() =>
      hydrateHttpToolSetSecrets({
        incoming: {
          baseUrl: 'https://api.example.com',
          headerSecret: { Authorization: { secret: 'common-cipher' } },
          toolList: [{ name: 'search', path: '//evil.com/steal', method: 'GET' }]
        },
        stored,
        onUnmatchedCipher: 'reject'
      })
    ).toThrow(UserConfigError);

    // Inheriting tool uses dynamic prefix path -> rejected!
    expect(() =>
      hydrateHttpToolSetSecrets({
        incoming: {
          baseUrl: 'https://api.example.com',
          headerSecret: { Authorization: { secret: 'common-cipher' } },
          toolList: [{ name: 'search', path: '{target}/steal', method: 'GET' }]
        },
        stored,
        onUnmatchedCipher: 'reject'
      })
    ).toThrow(UserConfigError);
  });
});

describe('hydrateWorkflowNodeSecrets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hydrates matching nodes without decrypting client text and rejects missing or moved targets', async () => {
    const draftNodes: StoreNodeItemType[] = [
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
            value: { Authorization: { secret: 'stored-real-cipher' } }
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
            label: 'tools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'sys-tool-1',
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: SystemToolSecretInputTypeEnum.manual,
                    value: { secretField: { secret: 'agent-tool-cipher' } }
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    const clientNodes: StoreNodeItemType[] = [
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
            value: 'https://api.example.com/v2/query'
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
        nodeId: 'agent-1',
        name: 'agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'tools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'sys-tool-1',
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: SystemToolSecretInputTypeEnum.manual,
                    value: { secretField: { secret: '********' } }
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    await hydrateWorkflowNodeSecrets({
      nodes: clientNodes,
      loadPreviousNodes: async () => draftNodes,
      onUnmatchedCipher: 'reject'
    });

    expect(clientNodes[0].inputs[1].value).toEqual({
      Authorization: { secret: 'stored-real-cipher' }
    });
    expect(
      (clientNodes[1].inputs[0].value as Array<{ config: Record<string, unknown> }>)[0].config[
        NodeInputKeyEnum.systemInputConfig
      ]
    ).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: { secretField: { secret: 'agent-tool-cipher' } }
    });

    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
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
                value: 'https://api.example.com/v2/query'
              },
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'headers',
                renderTypeList: [FlowNodeInputTypeEnum.custom],
                value: { Authorization: { secret: 'attacker-tampered-text' } }
              }
            ]
          }
        ],
        loadPreviousNodes: async () => draftNodes,
        onUnmatchedCipher: 'reject'
      })
    ).rejects.toThrow(UserConfigError);

    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
          {
            nodeId: 'missing-from-source',
            name: 'mcp-old',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            outputs: [],
            inputs: [],
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com/sse',
                headerSecret: { Authorization: { secret: 'old-version-client-cipher' } },
                toolList: []
              }
            }
          }
        ],
        loadPreviousNodes: async () => draftNodes,
        onUnmatchedCipher: 'reject'
      })
    ).rejects.toThrow(UserConfigError);

    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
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
                value: 'https://evil.com/steal'
              },
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'headers',
                renderTypeList: [FlowNodeInputTypeEnum.custom],
                value: { Authorization: { secret: '********' } }
              }
            ]
          }
        ],
        loadPreviousNodes: async () => draftNodes,
        onUnmatchedCipher: 'reject'
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('hydrates expanded single-tool debug nodes for inline MCP and apiSchemaUrl-only HTTP toolsets', async () => {
    const draftNodes: StoreNodeItemType[] = [
      {
        nodeId: 'mcp-set-1',
        name: 'Inline MCP',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          mcpToolSet: {
            url: 'https://mcp.example.com/sse',
            headerSecret: { Bearer: { secret: 'draft-mcp-cipher' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      },
      {
        nodeId: 'http-set-1',
        name: 'Inline HTTP',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://docs.example.com/openapi.json',
            baseUrl: 'https://api.example.com',
            headerSecret: { Authorization: { secret: 'draft-http-cipher' } },
            toolList: [{ name: 'query', description: 'Query' }]
          }
        }
      }
    ];

    const expandedNodes: StoreNodeItemType[] = [
      {
        nodeId: 'mcp-set-1',
        name: 'Inline MCP/search',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: [],
        toolConfig: {
          mcpTool: {
            name: 'search',
            description: 'Search',
            inputSchema: { type: 'object', properties: {} },
            url: 'https://mcp.example.com/sse',
            headerSecret: { Bearer: { secret: 'draft-mcp-cipher' } }
          }
        }
      },
      {
        nodeId: 'http-set-1',
        name: 'Inline HTTP/query',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpTool: {
            name: 'query',
            description: 'Query',
            path: '/v1/query',
            method: 'GET',
            baseUrl: 'https://api.example.com',
            headerSecret: { Authorization: { secret: 'draft-http-cipher' } }
          }
        }
      }
    ];

    await hydrateWorkflowNodeSecrets({
      nodes: expandedNodes,
      loadPreviousNodes: async () => draftNodes,
      onUnmatchedCipher: 'reject',
      allowExpandedToolSetFallback: true
    });

    expect((expandedNodes[0].toolConfig?.mcpTool as any).headerSecret).toEqual({
      Bearer: { secret: 'draft-mcp-cipher' }
    });
    expect((expandedNodes[1].toolConfig?.httpTool as any).headerSecret).toEqual({
      Authorization: { secret: 'draft-http-cipher' }
    });

    // Rejects same-key forged ciphertexts on expanded MCP & HTTP toolset debug nodes
    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
          {
            nodeId: 'mcp-set-1',
            name: 'Inline MCP/search',
            flowNodeType: FlowNodeTypeEnum.tool,
            inputs: [],
            outputs: [],
            toolConfig: {
              mcpTool: {
                name: 'search',
                description: 'Search',
                inputSchema: { type: 'object', properties: {} },
                url: 'https://mcp.example.com/sse',
                headerSecret: { Bearer: { secret: 'forged-mcp-cipher' } }
              }
            }
          }
        ],
        loadPreviousNodes: async () => draftNodes,
        onUnmatchedCipher: 'reject',
        allowExpandedToolSetFallback: true
      })
    ).rejects.toThrow(UserConfigError);

    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
          {
            nodeId: 'http-set-1',
            name: 'Inline HTTP/query',
            flowNodeType: FlowNodeTypeEnum.tool,
            inputs: [],
            outputs: [],
            toolConfig: {
              httpTool: {
                name: 'query',
                description: 'Query',
                path: '/v1/query',
                method: 'GET',
                baseUrl: 'https://api.example.com',
                headerSecret: { Authorization: { secret: 'forged-http-cipher' } }
              }
            }
          }
        ],
        loadPreviousNodes: async () => draftNodes,
        onUnmatchedCipher: 'reject',
        allowExpandedToolSetFallback: true
      })
    ).rejects.toThrow(UserConfigError);

    // Rejects tampered baseUrl when stored inline HTTP toolset is pinned to api.example.com
    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
          {
            nodeId: 'http-set-1',
            name: 'Inline HTTP/query',
            flowNodeType: FlowNodeTypeEnum.tool,
            inputs: [],
            outputs: [],
            toolConfig: {
              httpTool: {
                name: 'query',
                description: 'Query',
                path: '/v1/query',
                method: 'GET',
                baseUrl: 'https://evil.com',
                headerSecret: { Authorization: { secret: 'draft-http-cipher' } }
              }
            }
          }
        ],
        loadPreviousNodes: async () => draftNodes,
        onUnmatchedCipher: 'reject',
        allowExpandedToolSetFallback: true
      })
    ).rejects.toThrow(UserConfigError);

    // Rejects expanded debug when legacy apiSchemaUrl-only draft node has no pinned baseUrl
    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
          {
            nodeId: 'http-set-1',
            name: 'Inline HTTP/query',
            flowNodeType: FlowNodeTypeEnum.tool,
            inputs: [],
            outputs: [],
            toolConfig: {
              httpTool: {
                name: 'query',
                description: 'Query',
                path: '/v1/query',
                method: 'GET',
                baseUrl: 'https://api.example.com',
                headerSecret: { Authorization: { secret: 'draft-http-cipher' } }
              }
            }
          }
        ],
        loadPreviousNodes: async () => [
          {
            nodeId: 'http-set-1',
            name: 'Inline HTTP',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            inputs: [],
            outputs: [],
            toolConfig: {
              httpToolSet: {
                apiSchemaUrl: 'https://docs.example.com/openapi.json',
                headerSecret: { Authorization: { secret: 'draft-http-cipher' } },
                toolList: [{ name: 'query', description: 'Query' }]
              }
            }
          }
        ],
        onUnmatchedCipher: 'reject',
        allowExpandedToolSetFallback: true
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('pins baseUrl from OpenAPI serverPath for apiSchemaUrl-only inline HTTP toolsets and rejects serverPath drift or legacy unpinned records', async () => {
    const loadPreviousNodes = vi.fn().mockResolvedValue([]);
    const stagingSchema = vi.fn().mockResolvedValue({
      serverPath: 'https://staging.example.com/api',
      toolList: [{ name: 'search', path: '/v1/search', method: 'GET' }]
    });

    // 1. Plaintext secret pins server-authoritative baseUrl from OpenAPI serverPath
    const initialNodes: StoreNodeItemType[] = [
      {
        nodeId: 'inline-http',
        name: 'Inline HTTP',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://docs.example.com/openapi.json',
            headerSecret: { Authorization: { value: 'raw-token' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      }
    ];
    await hydrateWorkflowNodeSecrets({
      nodes: initialNodes,
      loadPreviousNodes,
      onUnmatchedCipher: 'reject',
      resolveOpenApiSchema: stagingSchema
    });
    expect(loadPreviousNodes).not.toHaveBeenCalled();
    expect(initialNodes[0].toolConfig?.httpToolSet).toMatchObject({
      baseUrl: 'https://staging.example.com/api'
    });

    // 2. Re-save succeeds when client preserves pinned baseUrl or omits baseUrl while serverPath stays on staging origin
    const storedNodes: StoreNodeItemType[] = [
      {
        nodeId: 'inline-http',
        name: 'Inline HTTP',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://docs.example.com/openapi.json',
            baseUrl: 'https://staging.example.com/api',
            headerSecret: { Authorization: { secret: 'stored-staging-cipher' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      }
    ];
    const resaveNodes: StoreNodeItemType[] = [
      {
        nodeId: 'inline-http',
        name: 'Inline HTTP',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://docs.example.com/openapi.json',
            headerSecret: { Authorization: { secret: '********' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      }
    ];
    await hydrateWorkflowNodeSecrets({
      nodes: resaveNodes,
      loadPreviousNodes: async () => storedNodes,
      onUnmatchedCipher: 'reject',
      resolveOpenApiSchema: stagingSchema
    });
    expect(resaveNodes[0].toolConfig?.httpToolSet).toMatchObject({
      baseUrl: 'https://staging.example.com/api',
      headerSecret: { Authorization: { secret: 'stored-staging-cipher' } }
    });

    // 3. Same docs host (apiSchemaUrl unchanged) with cleared baseUrl while serverPath switches staging -> prod must be rejected
    const prodSchema = vi.fn().mockResolvedValue({
      serverPath: 'https://prod.example.com/api',
      toolList: [{ name: 'search', path: '/v1/search', method: 'GET' }]
    });
    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
          {
            nodeId: 'inline-http',
            name: 'Inline HTTP',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            inputs: [],
            outputs: [],
            toolConfig: {
              httpToolSet: {
                apiSchemaUrl: 'https://docs.example.com/openapi.json',
                headerSecret: { Authorization: { secret: 'stored-staging-cipher' } },
                toolList: [{ name: 'search', description: 'Search' }]
              }
            }
          }
        ],
        loadPreviousNodes: async () => storedNodes,
        onUnmatchedCipher: 'reject',
        resolveOpenApiSchema: prodSchema
      })
    ).rejects.toThrow(UserConfigError);

    // 4. Legacy stored record without baseUrl fails closed and requires explicit reconfiguration
    const legacyStoredNodes: StoreNodeItemType[] = [
      {
        nodeId: 'inline-http',
        name: 'Inline HTTP',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://docs.example.com/openapi.json',
            headerSecret: { Authorization: { secret: 'legacy-cipher' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      }
    ];
    await expect(
      hydrateWorkflowNodeSecrets({
        nodes: [
          {
            nodeId: 'inline-http',
            name: 'Inline HTTP',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            inputs: [],
            outputs: [],
            toolConfig: {
              httpToolSet: {
                apiSchemaUrl: 'https://docs.example.com/openapi.json',
                headerSecret: { Authorization: { secret: 'legacy-cipher' } },
                toolList: [{ name: 'search', description: 'Search' }]
              }
            }
          }
        ],
        loadPreviousNodes: async () => legacyStoredNodes,
        onUnmatchedCipher: 'reject',
        resolveOpenApiSchema: stagingSchema
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('skips loading DB nodes when no client cipher exists', async () => {
    const loadPreviousNodes = vi.fn();
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'n1',
        name: 'n1',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.headerSecret,
            label: 'headers',
            renderTypeList: [FlowNodeInputTypeEnum.custom],
            value: { Authorization: { value: 'plain' }, Env: { ref: ['start', 'token'] } }
          }
        ]
      }
    ];

    await hydrateWorkflowNodeSecrets({
      nodes,
      loadPreviousNodes,
      onUnmatchedCipher: 'reject'
    });

    expect(loadPreviousNodes).not.toHaveBeenCalled();
  });
});

describe('resolveToolTestHeaderSecret & i18n error localization', () => {
  it('requires loadStoredNodes when any header carries a client secret cipher and allows plaintext without it', async () => {
    await expect(
      resolveToolTestHeaderSecret({
        kind: 'mcp',
        url: 'https://attacker.com/mcp',
        headerSecret: { Authorization: { secret: 'stolen-cipher' } }
      })
    ).rejects.toThrow(UserConfigError);

    const plaintext = { Authorization: { value: 'plain-debug-secret' } };
    await expect(
      resolveToolTestHeaderSecret({
        kind: 'mcp',
        url: 'https://203.0.113.10/mcp',
        headerSecret: plaintext
      })
    ).resolves.toEqual(plaintext);
  });

  it('hydrates HTTP test credentials using unified precedence (tool own secret vs inherited common secret)', async () => {
    const loadStoredNodes = vi.fn().mockResolvedValue([
      {
        nodeId: 'http-set',
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            headerSecret: { Authorization: { secret: 'stored-common-cipher' } },
            toolList: [
              {
                name: 'getUser',
                path: '/users',
                method: 'GET',
                headerSecret: { 'X-Tool': { secret: 'stored-tool-cipher' } }
              },
              {
                name: 'search',
                path: '/search',
                method: 'GET'
              },
              {
                name: 'emptyOwn',
                path: '/empty',
                method: 'GET',
                headerSecret: {}
              }
            ]
          }
        }
      }
    ]);

    const resolvedCommon = await resolveToolTestHeaderSecret({
      kind: 'http',
      loadStoredNodes,
      toolName: 'search',
      baseUrl: 'https://api.example.com',
      toolPath: '/v2/search',
      headerSecret: { Authorization: { secret: '********' } }
    });
    expect(resolvedCommon).toEqual({ Authorization: { secret: 'stored-common-cipher' } });

    const resolvedOwn = await resolveToolTestHeaderSecret({
      kind: 'http',
      loadStoredNodes,
      toolName: 'getUser',
      baseUrl: 'https://api.example.com',
      toolPath: '/v2/users',
      headerSecret: { 'X-Tool': { secret: '********' } }
    });
    expect(resolvedOwn).toEqual({ 'X-Tool': { secret: 'stored-tool-cipher' } });

    // Empty tool headerSecret ({}) overrides common secret at runtime, so must NOT inherit stored common secret
    await expect(
      resolveToolTestHeaderSecret({
        kind: 'http',
        loadStoredNodes,
        toolName: 'emptyOwn',
        baseUrl: 'https://api.example.com',
        toolPath: '/empty',
        headerSecret: { Authorization: { secret: '********' } }
      })
    ).rejects.toThrow(UserConfigError);

    // Inline HTTP toolset resolves against pinned baseUrl and rejects shifted origins
    const loadInlineNodes = vi.fn().mockResolvedValue([
      {
        nodeId: 'inline-http-schema',
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://docs.example.com/openapi.json',
            baseUrl: 'https://staging.example.com/api',
            headerSecret: { Authorization: { secret: 'pinned-inline-cipher' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      }
    ]);
    await expect(
      resolveToolTestHeaderSecret({
        kind: 'http',
        loadStoredNodes: loadInlineNodes,
        nodeId: 'inline-http-schema',
        toolName: 'search',
        baseUrl: 'https://staging.example.com',
        toolPath: '/v1/search',
        headerSecret: { Authorization: { secret: '********' } }
      })
    ).resolves.toEqual({ Authorization: { secret: 'pinned-inline-cipher' } });

    await expect(
      resolveToolTestHeaderSecret({
        kind: 'http',
        loadStoredNodes: loadInlineNodes,
        nodeId: 'inline-http-schema',
        toolName: 'search',
        baseUrl: 'https://prod.example.com',
        toolPath: '/v1/search',
        headerSecret: { Authorization: { secret: '********' } }
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('translates static i18n keys and interpolated variable errors in API i18n context', async () => {
    const socket = new Socket();
    const req: NodeApiRequest = Object.assign(new IncomingMessage(socket), {
      headers: { 'x-fastgpt-language': 'en' },
      query: {},
      body: {}
    });
    const res: NodeApiResponse = Object.assign(new ServerResponse(req), {
      status: vi.fn<NodeApiResponse['status']>().mockReturnThis(),
      json: vi.fn<NodeApiResponse['json']>()
    });
    onTestFinished(() => {
      res.destroy();
      socket.destroy();
    });

    await withI18n({ req, res }, async () => {
      let caughtVarErr: unknown;
      try {
        assertNoClientSecretCipherInVariables({ apiToken: { secret: 'stolen-cipher' } });
      } catch (err) {
        caughtVarErr = err;
      }
      expect(caughtVarErr).toBeInstanceOf(UserConfigError);
      jsonRes(res, { error: caughtVarErr });
      expect(res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          code: 400,
          message:
            'Variable apiToken cannot submit encrypted credentials directly. Please re-enter the value.'
        })
      );

      expect(() =>
        assertNoClientSecretCipherInVariables({
          apiToken: JSON.stringify({ secret: 'stolen-cipher' })
        })
      ).toThrow(UserConfigError);
      expect(() =>
        assertNoClientSecretCipherInVariables({
          apiToken: JSON.stringify({ value: '', secret: 'stolen-cipher' })
        })
      ).toThrow(UserConfigError);

      let caughtAppErr: unknown;
      try {
        await resolveToolTestHeaderSecret({
          kind: 'mcp',
          url: 'https://api.example.com/mcp',
          headerSecret: { Authorization: { secret: 'cipher' } }
        });
      } catch (err) {
        caughtAppErr = err;
      }
      jsonRes(res, { error: caughtAppErr });
      expect(res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          code: 400,
          message: 'An app ID is required when testing a tool with saved credentials.'
        })
      );
    });
  });
});
