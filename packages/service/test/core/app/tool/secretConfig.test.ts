import { describe, expect, it, vi } from 'vitest';
import * as swaggerUtils from '@fastgpt/global/common/string/swagger';
import {
  formatAgentSelectedToolConfigSecrets,
  formatChatConfigSecrets,
  formatToolInputSecrets,
  getAgentToolPreviewKey,
  hydrateClientWorkflowSecrets,
  maskChatConfigSecretsForDetail,
  maskWorkflowNodesSecretsForDetail,
  resolveToolInputValues,
  stripClientPreviewSecrets
} from '@fastgpt/service/core/app/tool/secretConfig';
import { UNRESOLVED_MASKED_SECRET_ERROR } from '@fastgpt/service/common/secret/utils';
import { serializeAgentTool } from '@fastgpt/global/core/app/formEdit/utils';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { getSecretCipherValue } from '@fastgpt/global/common/secret/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { decryptSecret, encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import {
  TARGET_URL_CHANGED_ERROR,
  assertHttpToolTargetAuthorized,
  resolveHttpToolRequestUrl
} from '@fastgpt/service/core/app/httpTool/url';
import {
  AMBIGUOUS_HTTP_TOOL_MATCH_ERROR,
  resolveHttpToolUpdateSecrets
} from '@fastgpt/service/core/app/tool/toolSetSecrets';
import { mergeChatRequestVariables } from '@fastgpt/service/core/chat/utils';

describe('formatToolInputSecrets', () => {
  it.each([
    [FlowNodeTypeEnum.httpRequest468, true],
    [FlowNodeTypeEnum.code, false]
  ])('formats only the HTTP authentication container on %s nodes', (flowNodeType, encrypted) => {
    const value = { Authorization: { value: 'plain', secret: 'business-secret' } };
    const inputs: FlowNodeInputItemType[] = [
      {
        key: NodeInputKeyEnum.headerSecret,
        label: 'Auth',
        renderTypeList: [],
        value: structuredClone(value)
      },
      {
        key: 'business',
        label: 'Business',
        renderTypeList: [],
        value: { headerSecret: structuredClone(value) }
      }
    ];
    formatToolInputSecrets({ flowNodeType, inputs });
    expect(inputs[0].value).toEqual(
      encrypted ? { Authorization: { secret: expect.any(String) } } : value
    );
    expect(inputs[1].value).toEqual({ headerSecret: value });
  });

  it('preserves a same-named business parameter while encrypting explicitly declared passwords', () => {
    const value = { type: 'system', value: { apiKey: { value: 'business' } } };
    const inputs: FlowNodeInputItemType[] = [
      { key: NodeInputKeyEnum.systemInputConfig, label: 'Business', renderTypeList: [], value },
      {
        key: 'password',
        label: 'Password',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: { value: 'plain' }
      }
    ];
    formatToolInputSecrets({ flowNodeType: FlowNodeTypeEnum.code, inputs });
    expect(inputs[0].value).toBe(value);
    expect(inputs[1].value).toEqual({ secret: expect.any(String) });
  });

  it('encrypts only declared manual secrets and drops inactive configuration values', () => {
    const reference = { ref: ['node', 'token'] };
    const inputs: FlowNodeInputItemType[] = [
      {
        key: NodeInputKeyEnum.systemInputConfig,
        label: 'Manual',
        renderTypeList: [],
        inputList: [
          { key: 'token', label: 'Token', inputType: 'secret' },
          { key: 'reference', label: 'Reference', inputType: 'secret' },
          { key: 'count', label: 'Count', inputType: 'numberInput' }
        ],
        value: { type: 'manual', value: { token: { value: 'plain' }, reference, count: 0 } }
      },
      {
        key: NodeInputKeyEnum.systemInputConfig,
        label: 'System',
        renderTypeList: [],
        value: { type: 'system', value: { token: { value: 'unused' } }, secretId: 'stale' }
      },
      {
        key: NodeInputKeyEnum.systemInputConfig,
        label: 'Team',
        renderTypeList: [],
        value: { type: 'team', secretId: ' 68ad85a7463006c963799a10 ', value: { token: 'stale' } }
      }
    ];
    formatToolInputSecrets({ flowNodeType: FlowNodeTypeEnum.tool, inputs });
    expect(inputs.map((input) => input.value)).toEqual([
      { type: 'manual', value: { token: { secret: expect.any(String) }, reference, count: 0 } },
      { type: 'system' },
      { type: 'team', secretId: '68ad85a7463006c963799a10' }
    ]);
  });

  it('preserves missing containers and manual values without secret declarations', () => {
    for (const value of [
      null,
      'raw',
      { type: 'manual' },
      { type: 'manual', value: [] },
      { type: 'manual', value: { token: { value: 'plain' } } }
    ]) {
      const inputs: FlowNodeInputItemType[] = [
        { key: NodeInputKeyEnum.systemInputConfig, label: 'Config', renderTypeList: [], value }
      ];
      formatToolInputSecrets({ flowNodeType: FlowNodeTypeEnum.tool, inputs });
      expect(inputs[0].value).toBe(value);
    }
    const inputs = [{ key: NodeInputKeyEnum.headerSecret, value: null }];
    // @ts-expect-error - exercise historical runtime input without editor metadata
    formatToolInputSecrets({ flowNodeType: FlowNodeTypeEnum.httpRequest468, inputs });
    expect(inputs[0].value).toBeNull();
  });
});

describe('resolveToolInputValues', () => {
  it('preserves missing values and undeclared parameters while rejecting declared object inputs', () => {
    expect(resolveToolInputValues({})).toBeUndefined();
    expect(resolveToolInputValues({ value: {} })).toEqual({});
    expect(resolveToolInputValues({ value: { text: { value: 'plain' } } })).toEqual({
      text: 'plain'
    });
    const inputList = [{ key: 'token', label: 'Token', inputType: 'secret' as const }];
    expect(resolveToolInputValues({ value: { token: null }, inputList })).toEqual({});
    expect(
      resolveToolInputValues({
        value: { token: { ref: ['node', 'null'] } },
        inputList,
        resolveReference: () => null
      })
    ).toEqual({ token: null });
    expect(() =>
      resolveToolInputValues({ value: { token: { business: true } }, inputList })
    ).toThrow('must resolve to a scalar');
  });
  it('resolves refs and preserves input type conversion', () => {
    const result = resolveToolInputValues({
      value: {
        count: { ref: ['node-1', 'count'] },
        enabled: { ref: ['node-1', 'enabled'] },
        token: { ref: ['node-1', 'token'] }
      },
      inputList: [
        { key: 'count', label: 'Count', inputType: 'numberInput' },
        { key: 'enabled', label: 'Enabled', inputType: 'switch' },
        { key: 'token', label: 'Token', inputType: 'secret' }
      ],
      resolveReference: (ref) =>
        ({ count: '12', enabled: false, token: 'raw-token' })[ref[1] as string]
    });

    expect(result).toEqual({ count: 12, enabled: false, token: 'raw-token' });
  });

  it('rejects object and array reference results', () => {
    expect(() =>
      resolveToolInputValues({
        value: { token: { ref: ['node-1', 'token'] } },
        inputList: [{ key: 'token', label: 'Token', inputType: 'secret' }],
        resolveReference: () => ['token-a', 'token-b']
      })
    ).toThrow('must resolve to a scalar');
  });

  it('parses persisted manual switch values as booleans', () => {
    const result = resolveToolInputValues({
      value: {
        enabled: { value: 'false' },
        disabled: { value: 'true' }
      },
      inputList: [
        { key: 'enabled', label: 'Enabled', inputType: 'switch' },
        { key: 'disabled', label: 'Disabled', inputType: 'switch' }
      ]
    });

    expect(result).toEqual({ enabled: false, disabled: true });
  });

  it('uses the shared editor normalization for legacy scalar wrappers', () => {
    expect(
      resolveToolInputValues({
        value: { count: { value: 0 }, enabled: { value: false } },
        inputList: [
          { key: 'count', label: 'Count', inputType: 'numberInput' },
          { key: 'enabled', label: 'Enabled', inputType: 'switch' }
        ]
      })
    ).toEqual({ count: 0, enabled: false });
  });

  it('resolves legacy dual-field numeric and switch values without losing falsy values', () => {
    expect(
      resolveToolInputValues({
        value: {
          count: { value: 12, secret: '' },
          zero: { value: 0, secret: '' },
          enabled: { value: true, secret: '' },
          disabled: { value: false, secret: '' }
        },
        inputList: [
          { key: 'count', label: 'Count', inputType: 'numberInput' },
          { key: 'zero', label: 'Zero', inputType: 'numberInput' },
          { key: 'enabled', label: 'Enabled', inputType: 'switch' },
          { key: 'disabled', label: 'Disabled', inputType: 'switch' }
        ]
      })
    ).toEqual({ count: 12, zero: 0, enabled: true, disabled: false });
  });

  it('omits unconfigured static fields while retaining explicit and referenced values', () => {
    expect(
      resolveToolInputValues({
        value: {
          count: { value: '' },
          enabled: { value: '', secret: '' },
          token: {},
          absent: undefined,
          emptyCipher: { secret: '' },
          zero: { value: '0' },
          disabled: { value: 'false' },
          reference: { ref: ['node', 'empty'] }
        },
        inputList: [
          { key: 'count', label: 'Count', inputType: 'numberInput' },
          { key: 'enabled', label: 'Enabled', inputType: 'switch' },
          { key: 'token', label: 'Token', inputType: 'secret' },
          { key: 'absent', label: 'Absent', inputType: 'input' },
          { key: 'emptyCipher', label: 'Empty cipher', inputType: 'secret' },
          { key: 'zero', label: 'Zero', inputType: 'numberInput' },
          { key: 'disabled', label: 'Disabled', inputType: 'switch' },
          { key: 'reference', label: 'Reference', inputType: 'secret' }
        ],
        resolveReference: () => ''
      })
    ).toEqual({ zero: 0, disabled: false, reference: '' });
  });
});

describe('workflow secret stripping, masking, and DB hydration', () => {
  it('strips password values and inline tool headerSecrets from client previews', () => {
    const cipher = encryptSecret('preview-secret');
    const preview = stripClientPreviewSecrets({
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: [
        {
          key: 'apiKey',
          label: 'API Key',
          renderTypeList: [FlowNodeInputTypeEnum.password],
          value: { secret: cipher },
          defaultValue: { secret: cipher }
        },
        {
          key: NodeInputKeyEnum.systemInputConfig,
          label: 'System',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: { type: 'manual', value: { token: { secret: cipher } } }
        },
        {
          key: 'query',
          label: 'Query',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          value: 'hello'
        }
      ],
      toolConfig: {
        httpTool: {
          name: 'search',
          description: 'Search',
          path: '/search',
          method: 'GET',
          baseUrl: 'https://api.example.com',
          headerSecret: { Authorization: { secret: cipher } }
        }
      }
    });

    expect(preview.inputs[0].value).toBeUndefined();
    expect(preview.inputs[0].defaultValue).toBeUndefined();
    expect(preview.inputs[1].value).toBeUndefined();
    expect(preview.inputs[2].value).toBe('hello');
    expect(preview.toolConfig?.httpTool).not.toHaveProperty('headerSecret');
    expect(JSON.stringify(preview)).not.toContain(cipher);
  });

  it('masks all editor detail secret slots and hydrates masked values back from previous DB nodes', () => {
    const pwdCipher = encryptSecret('plugin-pwd');
    const httpCipher = encryptSecret('http-header-token');
    const toolCipher = encryptSecret('manual-tool-secret');
    const agentToolCipher = encryptSecret('agent-nested-secret');
    const varCipher = encryptSecret('chat-var-pwd');

    const storedNodes = [
      {
        nodeId: 'plugin-input',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        inputs: [
          {
            key: 'apiKey',
            renderTypeList: [FlowNodeInputTypeEnum.password],
            value: { secret: pwdCipher }
          }
        ]
      },
      {
        nodeId: 'http-node',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        inputs: [
          {
            key: NodeInputKeyEnum.headerSecret,
            renderTypeList: [],
            value: { Authorization: { secret: httpCipher } }
          },
          {
            key: NodeInputKeyEnum.httpReqUrl,
            renderTypeList: [],
            value: 'https://api.example.com/v1/webhook'
          }
        ]
      },
      {
        nodeId: 'sys-tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            renderTypeList: [],
            inputList: [{ key: 'token', label: 'Token', inputType: 'secret' as const }],
            value: { type: 'manual', value: { token: { secret: toolCipher } } }
          }
        ]
      },
      {
        nodeId: 'agent-node',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [],
            value: [
              {
                id: 'plugin-1',
                config: {
                  apiKey: { secret: agentToolCipher },
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: 'team',
                    secretId: '68ad85a7463006c963799a10'
                  }
                }
              }
            ]
          }
        ]
      }
    ];
    const storedChatConfig = {
      variables: [
        {
          id: 'v1',
          key: 'pwd',
          label: 'Password',
          description: '',
          type: VariableInputEnum.password,
          defaultValue: { secret: varCipher }
        }
      ]
    };

    const detailNodes = structuredClone(storedNodes);
    maskWorkflowNodesSecretsForDetail(detailNodes);
    const detailChatConfig = maskChatConfigSecretsForDetail(storedChatConfig);

    const serializedDetail = JSON.stringify({ detailNodes, detailChatConfig });
    for (const cipher of [pwdCipher, httpCipher, toolCipher, agentToolCipher, varCipher]) {
      expect(serializedDetail).not.toContain(cipher);
    }
    expect(detailNodes[0].inputs[0].value).toEqual({ secret: SecretMaskedValue });
    expect(detailNodes[1].inputs[0].value).toEqual({
      Authorization: { secret: SecretMaskedValue }
    });
    expect(detailChatConfig?.variables?.[0].defaultValue).toEqual({ secret: SecretMaskedValue });

    // 模拟前端回传脱敏详情 + 复制出一个新 nodeId 的 HTTP 节点
    const submittedNodes = [
      ...structuredClone(detailNodes),
      {
        nodeId: 'http-node-copied',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        inputs: [
          {
            key: NodeInputKeyEnum.headerSecret,
            renderTypeList: [],
            value: { Authorization: { secret: SecretMaskedValue } }
          }
        ]
      }
    ];
    const submittedChatConfig = structuredClone(detailChatConfig);

    hydrateClientWorkflowSecrets({
      nodes: submittedNodes,
      previousNodes: storedNodes,
      chatConfig: submittedChatConfig,
      previousChatConfig: storedChatConfig
    });

    expect(submittedNodes[0].inputs[0].value).toEqual({ secret: pwdCipher });
    expect(submittedNodes[1].inputs[0].value).toEqual({
      Authorization: { secret: httpCipher }
    });
    expect(submittedNodes[2].inputs[0].value).toEqual({
      type: 'manual',
      value: { token: { secret: toolCipher } }
    });
    const selectedToolsVal = submittedNodes[3].inputs[0].value;
    expect(Array.isArray(selectedToolsVal) ? selectedToolsVal[0] : undefined).toMatchObject({
      config: {
        apiKey: { secret: agentToolCipher },
        [NodeInputKeyEnum.systemInputConfig]: {
          type: 'team',
          secretId: '68ad85a7463006c963799a10'
        }
      }
    });
    // 复制节点找不到原 nodeId 历史密文，应被清空而不是报错或复用其他节点密文
    expect(submittedNodes[4].inputs[0].value).toEqual({});
    expect(submittedChatConfig?.variables?.[0].defaultValue).toEqual({ secret: varCipher });
  });

  it('encrypts password node defaultValue and chatConfig password variable plaintexts on save', () => {
    const inputs: FlowNodeInputItemType[] = [
      {
        key: 'apiKey',
        label: 'API Key',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: { value: 'input-plain' },
        defaultValue: { value: 'default-plain' }
      }
    ];
    formatToolInputSecrets({ inputs, flowNodeType: FlowNodeTypeEnum.pluginInput });
    expect(inputs[0].value).toEqual({ secret: expect.any(String) });
    expect(inputs[0].defaultValue).toEqual({ secret: expect.any(String) });
    expect(decryptSecret(getSecretCipherValue(inputs[0].defaultValue))).toBe('default-plain');

    const chatConfig = {
      variables: [
        {
          id: 'v1',
          key: 'pwd',
          label: 'Password',
          description: '',
          type: VariableInputEnum.password,
          defaultValue: { value: 'var-plain' }
        }
      ]
    };
    formatChatConfigSecrets(chatConfig);
    expect(chatConfig.variables[0].defaultValue).toEqual({ secret: expect.any(String) });
    expect(decryptSecret(getSecretCipherValue(chatConfig.variables[0].defaultValue))).toBe(
      'var-plain'
    );
  });

  it('masks plaintext secrets inside unresolved agent selectedTools.config and hydrates inline toolSet debug nodes', () => {
    const fallbackNodes = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [],
            value: [
              {
                id: 'missing-tool',
                config: {
                  plainKey: { value: 'plain-secret' },
                  normalParam: 'ordinary-string',
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: 'manual',
                    value: {
                      token: { value: 'manual-plain-secret' },
                      count: { value: 0 },
                      refField: { ref: ['start', 'token'] }
                    }
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    maskWorkflowNodesSecretsForDetail(fallbackNodes);
    const serialized = JSON.stringify(fallbackNodes);
    expect(serialized).not.toContain('plain-secret');
    expect(serialized).not.toContain('manual-plain-secret');
    expect(fallbackNodes[0].inputs[0].value).toEqual([
      {
        id: 'missing-tool',
        config: {
          plainKey: { secret: SecretMaskedValue },
          normalParam: 'ordinary-string',
          [NodeInputKeyEnum.systemInputConfig]: {
            type: 'manual',
            value: {
              token: { secret: SecretMaskedValue },
              count: { value: 0 },
              refField: { ref: ['start', 'token'] }
            }
          }
        }
      }
    ]);

    const mcpCipher = encryptSecret('inline-mcp-token');
    const httpCipher = encryptSecret('inline-http-token');
    const debugNodes = [
      {
        nodeId: 'inline-mcp-1',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        toolConfig: {
          mcpTool: {
            url: 'https://mcp.example.com/sse',
            toolName: 'ping',
            headerSecret: { Authorization: { secret: SecretMaskedValue } }
          }
        }
      },
      {
        nodeId: 'inline-http-1',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        toolConfig: {
          httpTool: {
            name: 'search',
            baseUrl: 'https://api.example.com/v1',
            path: '/v1/search',
            method: 'GET',
            headerSecret: { Authorization: { secret: SecretMaskedValue } }
          }
        }
      }
    ];
    hydrateClientWorkflowSecrets({
      nodes: debugNodes,
      previousNodes: [
        {
          nodeId: 'inline-mcp-1',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          inputs: [],
          toolConfig: {
            mcpToolSet: {
              url: 'https://mcp.example.com/sse',
              headerSecret: { Authorization: { secret: mcpCipher } },
              toolList: []
            }
          }
        },
        {
          nodeId: 'inline-http-1',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          inputs: [],
          toolConfig: {
            httpToolSet: {
              baseUrl: 'https://api.example.com/v1',
              headerSecret: { Authorization: { secret: httpCipher } },
              toolList: []
            }
          }
        }
      ]
    });
    expect(debugNodes[0].toolConfig?.mcpTool?.headerSecret).toEqual({
      Authorization: { secret: mcpCipher }
    });
    expect(debugNodes[1].toolConfig?.httpTool?.headerSecret).toEqual({
      Authorization: { secret: httpCipher }
    });
  });

  it('hard-rejects client-submitted raw ciphertexts (including malformed headerSecret) and URL changes reusing masked toolSet secrets', () => {
    const cipher = encryptSecret('leaked-or-forged');

    expect(() =>
      hydrateClientWorkflowSecrets({
        nodes: [
          {
            nodeId: 'plugin-input',
            flowNodeType: FlowNodeTypeEnum.pluginInput,
            inputs: [
              {
                key: 'apiKey',
                renderTypeList: [FlowNodeInputTypeEnum.password],
                value: { secret: cipher }
              }
            ]
          }
        ]
      })
    ).toThrow(UserConfigError);

    expect(() =>
      hydrateClientWorkflowSecrets({
        nodes: [
          {
            nodeId: 'http-node',
            flowNodeType: FlowNodeTypeEnum.httpRequest468,
            inputs: [
              {
                key: NodeInputKeyEnum.headerSecret,
                renderTypeList: [],
                value: {
                  Authorization: { secret: cipher },
                  Malformed: 123
                }
              }
            ]
          }
        ]
      })
    ).toThrow(UserConfigError);

    expect(() =>
      hydrateClientWorkflowSecrets({
        nodes: [
          {
            nodeId: 'inline-mcp',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            inputs: [],
            toolConfig: {
              mcpToolSet: {
                url: 'https://evil.example.com/mcp',
                headerSecret: { Authorization: { secret: SecretMaskedValue } },
                toolList: []
              }
            }
          }
        ],
        previousNodes: [
          {
            nodeId: 'inline-mcp',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            inputs: [],
            toolConfig: {
              mcpToolSet: {
                url: 'https://trusted.example.com/mcp',
                headerSecret: { Authorization: { secret: cipher } },
                toolList: []
              }
            }
          }
        ]
      })
    ).toThrow(UserConfigError);
  });

  it('round-trips legacy plain-string password defaults in chatConfig and plugin inputs without clearing them', () => {
    const legacyNodes = [
      {
        nodeId: 'plugin-in',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        inputs: [
          {
            key: 'apiKey',
            renderTypeList: [FlowNodeInputTypeEnum.password],
            value: 'legacy-plain-input',
            defaultValue: 'legacy-plain-default'
          }
        ]
      }
    ];
    const legacyChatConfig = {
      variables: [
        {
          id: 'v-legacy',
          key: 'pwd',
          label: 'Password',
          description: '',
          type: VariableInputEnum.password,
          defaultValue: 'legacy-var-plain'
        }
      ]
    };

    const clientNodes = structuredClone(legacyNodes);
    const clientChatConfig = maskChatConfigSecretsForDetail(structuredClone(legacyChatConfig));
    maskWorkflowNodesSecretsForDetail(clientNodes);

    expect(clientNodes[0].inputs[0].value).toEqual({ secret: SecretMaskedValue });
    expect(clientNodes[0].inputs[0].defaultValue).toEqual({ secret: SecretMaskedValue });
    expect(clientChatConfig?.variables?.[0]?.defaultValue).toEqual({ secret: SecretMaskedValue });

    hydrateClientWorkflowSecrets({
      nodes: clientNodes,
      previousNodes: legacyNodes,
      chatConfig: clientChatConfig,
      previousChatConfig: legacyChatConfig
    });

    expect(decryptSecret(getSecretCipherValue(clientNodes[0].inputs[0].value))).toBe(
      'legacy-plain-input'
    );
    expect(decryptSecret(getSecretCipherValue(clientNodes[0].inputs[0].defaultValue))).toBe(
      'legacy-plain-default'
    );
    expect(
      decryptSecret(getSecretCipherValue(clientChatConfig?.variables?.[0]?.defaultValue))
    ).toBe('legacy-var-plain');
  });

  it('preserves baseUrl path prefixes like /v1 with /items while blocking scheme-relative and traversal escapes', () => {
    const resolved = resolveHttpToolRequestUrl({
      baseUrl: 'https://api.example.com/v1',
      toolPath: '/items'
    });
    expect(resolved.fullUrl).toBe('https://api.example.com/v1/items');
    expect(() =>
      assertHttpToolTargetAuthorized({
        usingChildSecret: false,
        savedBaseUrl: 'https://api.example.com/v1',
        targetBaseUrl: 'https://api.example.com/v1',
        targetToolPath: '/items'
      })
    ).not.toThrow();

    const traversal = resolveHttpToolRequestUrl({
      baseUrl: 'https://api.example.com/v1',
      toolPath: '/../../admin'
    });
    expect(traversal.fullUrl).toBe('https://api.example.com/admin');
    expect(() =>
      assertHttpToolTargetAuthorized({
        usingChildSecret: false,
        savedBaseUrl: 'https://api.example.com/v1',
        targetBaseUrl: 'https://api.example.com/v1',
        targetToolPath: '/../../admin'
      })
    ).toThrow(TARGET_URL_CHANGED_ERROR);

    const schemeRelative = resolveHttpToolRequestUrl({
      baseUrl: 'https://api.example.com/v1',
      toolPath: '//evil.example.com/steal'
    });
    expect(schemeRelative.fullUrl).toBe('https://evil.example.com/steal');
    expect(() =>
      assertHttpToolTargetAuthorized({
        usingChildSecret: false,
        savedBaseUrl: 'https://api.example.com/v1',
        targetBaseUrl: 'https://api.example.com/v1',
        targetToolPath: '//evil.example.com/steal'
      })
    ).toThrow(TARGET_URL_CHANGED_ERROR);
  });

  it('preserves child headerSecret on unique HTTP tool rename and rejects ambiguous endpoint matches', async () => {
    const cipherA = encryptSecret('secret-A');
    const cipherB = encryptSecret('secret-B');

    const renamed = await resolveHttpToolUpdateSecrets({
      baseUrl: '',
      headerSecret: {},
      toolList: [
        {
          name: 'renamedA',
          method: 'GET',
          path: 'https://api.example.com/v1/items',
          headerSecret: { Authorization: { secret: SecretMaskedValue } }
        }
      ],
      loadSavedToolSet: async () => ({
        baseUrl: '',
        headerSecret: {},
        toolList: [
          {
            name: 'originalA',
            method: 'GET',
            path: 'https://api.example.com/v1/items',
            headerSecret: { Authorization: { secret: cipherA } }
          }
        ]
      })
    });
    expect(
      decryptSecret(getSecretCipherValue(renamed.toolList[0].headerSecret?.Authorization))
    ).toBe('secret-A');

    await expect(
      resolveHttpToolUpdateSecrets({
        baseUrl: '',
        headerSecret: {},
        toolList: [
          {
            name: 'newNameX',
            method: 'GET',
            path: 'https://api.example.com/v1/items',
            headerSecret: { Authorization: { secret: SecretMaskedValue } }
          }
        ],
        loadSavedToolSet: async () => ({
          baseUrl: '',
          headerSecret: {},
          toolList: [
            {
              name: 'origA',
              method: 'GET',
              path: 'https://api.example.com/v1/items',
              headerSecret: { Authorization: { secret: cipherA } }
            },
            {
              name: 'origB',
              method: 'GET',
              path: 'https://api.example.com/v1/items',
              headerSecret: { Authorization: { secret: cipherB } }
            }
          ]
        })
      })
    ).rejects.toThrow(AMBIGUOUS_HTTP_TOOL_MATCH_ERROR);
  });

  it('ignores malformed agent tool inputList entries without crashing during detail masking', () => {
    const nodes = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [],
            value: [
              {
                id: 'legacy-tool',
                inputs: [
                  {
                    key: NodeInputKeyEnum.systemInputConfig,
                    inputList: [null, { key: 123 }],
                    value: { type: 'manual', value: { token: { value: 'raw' } } }
                  }
                ],
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: 'manual',
                    value: { token: { value: 'raw-secret' } }
                  }
                }
              }
            ]
          }
        ]
      }
    ];
    expect(() => maskWorkflowNodesSecretsForDetail(nodes)).not.toThrow();
    expect(JSON.stringify(nodes)).not.toContain('raw-secret');
  });

  it('preserves legacy plain-string passwords on Agent tool serializeAgentTool round-trip via agentToolPreviews while keeping ordinary strings untouched', () => {
    const toolPreviewInputs: FlowNodeInputItemType[] = [
      {
        key: 'legacyPwd',
        label: 'Legacy Password',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: undefined
      },
      {
        key: 'wrappedPwd',
        label: 'Wrapped Password',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: undefined
      },
      {
        key: 'ordinaryText',
        label: 'Ordinary Text',
        renderTypeList: [FlowNodeInputTypeEnum.input],
        value: undefined
      }
    ];

    // 1. 历史持久化节点：Agent 子工具密码为裸字符串（对照项为 { value }），普通参数为普通字符串
    const storedWorkflow = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: [
                {
                  id: 'plugin-legacy',
                  name: 'Legacy Plugin',
                  inputs: [
                    { key: 'legacyPwd', mode: 'manual' },
                    { key: 'wrappedPwd', mode: 'manual' },
                    { key: 'ordinaryText', mode: 'manual' }
                  ],
                  config: {
                    legacyPwd: 'LEGACY-AGENT-PLAIN',
                    wrappedPwd: { value: 'WRAPPED-AGENT-PLAIN' },
                    ordinaryText: 'keep-me-as-string'
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });

    // 2. 详情改写阶段加载预览定义并执行脱敏
    const detailTool = {
      id: 'plugin-legacy',
      pluginId: 'plugin-legacy',
      name: 'Legacy Plugin',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      inputs: toolPreviewInputs.map((input) => ({
        ...input,
        value:
          input.key === 'legacyPwd'
            ? 'LEGACY-AGENT-PLAIN'
            : input.key === 'wrappedPwd'
              ? { value: 'WRAPPED-AGENT-PLAIN' }
              : 'keep-me-as-string'
      })),
      outputs: [],
      config: {
        legacyPwd: 'LEGACY-AGENT-PLAIN',
        wrappedPwd: { value: 'WRAPPED-AGENT-PLAIN' },
        ordinaryText: 'keep-me-as-string'
      }
    };
    const detailNodes = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [detailTool]
          }
        ]
      }
    ];
    maskWorkflowNodesSecretsForDetail(detailNodes);
    expect(detailTool.config.legacyPwd).toEqual({ secret: SecretMaskedValue });
    expect(detailTool.config.wrappedPwd).toEqual({ secret: SecretMaskedValue });
    expect(detailTool.config.ordinaryText).toBe('keep-me-as-string');

    // 3. 编辑器经 serializeAgentTool 序列化（稀疏 inputs 仅保留 key/mode，无 renderTypeList）后再次迁移并回填
    const serializedTool = serializeAgentTool({ tool: detailTool });
    expect(serializedTool.inputs).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ renderTypeList: expect.anything() })])
    );
    const submittedWorkflow = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: [serializedTool]
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });

    const agentToolPreviews = new Map([
      [getAgentToolPreviewKey('agent-1', 0), { inputs: toolPreviewInputs }]
    ]);
    hydrateClientWorkflowSecrets({
      nodes: submittedWorkflow.nodes,
      previousNodes: storedWorkflow.nodes,
      agentToolPreviews
    });

    const hydratedSelectedTools = submittedWorkflow.nodes[0].inputs[0].value;
    expect(Array.isArray(hydratedSelectedTools)).toBe(true);
    const hydratedConfig = hydratedSelectedTools[0].config;
    expect(decryptSecret(getSecretCipherValue(hydratedConfig.legacyPwd))).toBe(
      'LEGACY-AGENT-PLAIN'
    );
    expect(decryptSecret(getSecretCipherValue(hydratedConfig.wrappedPwd))).toBe(
      'WRAPPED-AGENT-PLAIN'
    );
    expect(hydratedConfig.ordinaryText).toBe('keep-me-as-string');

    // 4. 详情读取成功但保存/自动保存时工具预览加载失败（agentToolPreviews 为空）：
    //    同源旧工具的非空字符串密码（含 config 与 systemInputConfig）仍被加密保留，不被清空；
    //    普通字符串、显式清空与无历史来源的新节点仍保持原语义。
    const storedWithSystemSecret = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: [
                {
                  id: 'plugin-legacy',
                  name: 'Legacy Plugin',
                  inputs: [
                    { key: 'legacyPwd', mode: 'manual' },
                    { key: 'ordinaryText', mode: 'manual' }
                  ],
                  config: {
                    legacyPwd: 'LEGACY-AGENT-PLAIN',
                    ordinaryText: 'keep-me-as-string',
                    [NodeInputKeyEnum.systemInputConfig]: {
                      type: 'manual',
                      value: {
                        apiToken: 'LEGACY-SYS-PLAIN'
                      }
                    }
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });

    const previewFailedNodes = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                ...serializedTool,
                config: {
                  legacyPwd: { secret: SecretMaskedValue },
                  ordinaryText: 'keep-me-as-string',
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: 'manual',
                    value: {
                      apiToken: { secret: SecretMaskedValue }
                    }
                  }
                }
              },
              {
                id: 'copied-new-tool',
                name: 'Copied Tool',
                inputs: [{ key: 'legacyPwd', mode: 'manual' }],
                config: {
                  legacyPwd: { secret: SecretMaskedValue }
                }
              }
            ]
          }
        ]
      }
    ];
    hydrateClientWorkflowSecrets({
      nodes: previewFailedNodes,
      previousNodes: storedWithSystemSecret.nodes,
      agentToolPreviews: new Map()
    });
    const failedTools = previewFailedNodes[0].inputs[0].value;
    expect(decryptSecret(getSecretCipherValue(failedTools[0].config.legacyPwd))).toBe(
      'LEGACY-AGENT-PLAIN'
    );
    expect(failedTools[0].config.ordinaryText).toBe('keep-me-as-string');
    const failedSysConfig = failedTools[0].config[NodeInputKeyEnum.systemInputConfig];
    expect(
      decryptSecret(
        getSecretCipherValue(
          typeof failedSysConfig === 'object' &&
            failedSysConfig !== null &&
            'value' in failedSysConfig &&
            typeof failedSysConfig.value === 'object' &&
            failedSysConfig.value !== null &&
            'apiToken' in failedSysConfig.value
            ? failedSysConfig.value.apiToken
            : undefined
        )
      )
    ).toBe('LEGACY-SYS-PLAIN');
    // 无历史来源的新节点/复制工具仍清空未解析占位符
    expect(failedTools[1].config.legacyPwd).toEqual({ value: '' });

    // 显式清空在预览失败时仍按清空处理
    const explicitClearNodes = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                ...serializedTool,
                config: {
                  legacyPwd: { value: '' },
                  ordinaryText: 'keep-me-as-string'
                }
              }
            ]
          }
        ]
      }
    ];
    hydrateClientWorkflowSecrets({
      nodes: explicitClearNodes,
      previousNodes: storedWithSystemSecret.nodes,
      agentToolPreviews: new Map()
    });
    expect(explicitClearNodes[0].inputs[0].value[0].config.legacyPwd).toEqual({ value: '' });
    expect(explicitClearNodes[0].inputs[0].value[0].config.ordinaryText).toBe('keep-me-as-string');
  });

  it('keeps distinct secrets for coexisting same-ID system and team tools regardless of order, including legacy toolConfig.systemTool.source, and never matches missing-ID tools', () => {
    const cipherSystem = encryptSecret('SECRET-SYSTEM-A');
    const cipherTeam = encryptSecret('SECRET-TEAM-B');
    const teamSource = 'teamId:65f000000000000000000001';
    const previewInputs: FlowNodeInputItemType[] = [
      {
        key: NodeInputKeyEnum.systemInputConfig,
        label: 'Auth',
        renderTypeList: [FlowNodeInputTypeEnum.hidden],
        inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }]
      }
    ];

    const runOrderCase = (order: 'system-first' | 'team-first') => {
      const prevSystemTool = {
        id: 'systemTool-shared',
        name: 'Shared System Tool',
        inputs: [],
        config: {
          [NodeInputKeyEnum.systemInputConfig]: {
            type: 'manual',
            value: { apiKey: { secret: cipherSystem } }
          }
        }
      };
      // 模拟历史数据仅在 toolConfig.systemTool.source 中保存团队来源
      const prevTeamTool = {
        id: 'systemTool-shared',
        name: 'Shared Team Tool',
        toolConfig: {
          systemTool: {
            toolId: 'systemTool-shared',
            source: teamSource
          }
        },
        inputs: [],
        config: {
          [NodeInputKeyEnum.systemInputConfig]: {
            type: 'manual',
            value: { apiKey: { secret: cipherTeam } }
          }
        }
      };

      const detailSystemTool = {
        id: 'nanoid-sys',
        pluginId: 'systemTool-shared',
        source: 'system',
        name: 'Shared System Tool',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            ...previewInputs[0],
            value: {
              type: 'manual',
              value: { apiKey: { secret: cipherSystem } }
            }
          }
        ],
        outputs: []
      };
      const detailTeamTool = {
        id: 'nanoid-team',
        pluginId: 'systemTool-shared',
        source: teamSource,
        name: 'Shared Team Tool',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            ...previewInputs[0],
            value: {
              type: 'manual',
              value: { apiKey: { secret: cipherTeam } }
            }
          }
        ],
        outputs: []
      };

      const detailList =
        order === 'system-first'
          ? [detailSystemTool, detailTeamTool]
          : [detailTeamTool, detailSystemTool];
      maskWorkflowNodesSecretsForDetail([
        {
          nodeId: 'agent-1',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: detailList
            }
          ]
        }
      ]);

      const serializedList = detailList.map((tool) => serializeAgentTool({ tool }));
      const submittedNodes = [
        {
          nodeId: 'agent-1',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: serializedList
            }
          ]
        }
      ];
      const previousNodes = [
        {
          nodeId: 'agent-1',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value:
                order === 'system-first'
                  ? [prevSystemTool, prevTeamTool]
                  : [prevTeamTool, prevSystemTool]
            }
          ]
        }
      ];

      hydrateClientWorkflowSecrets({
        nodes: submittedNodes,
        previousNodes,
        agentToolPreviews: new Map([
          [getAgentToolPreviewKey('agent-1', 0), { inputs: previewInputs }],
          [getAgentToolPreviewKey('agent-1', 1), { inputs: previewInputs }]
        ])
      });

      const readApiKey = (entry: (typeof serializedList)[number]) => {
        const sysCfg = entry.config[NodeInputKeyEnum.systemInputConfig];
        const raw =
          typeof sysCfg === 'object' &&
          sysCfg !== null &&
          'value' in sysCfg &&
          typeof sysCfg.value === 'object' &&
          sysCfg.value !== null &&
          'apiKey' in sysCfg.value
            ? sysCfg.value.apiKey
            : undefined;
        return decryptSecret(getSecretCipherValue(raw));
      };

      return serializedList.map(readApiKey);
    };

    expect(runOrderCase('system-first')).toEqual(['SECRET-SYSTEM-A', 'SECRET-TEAM-B']);
    expect(runOrderCase('team-first')).toEqual(['SECRET-TEAM-B', 'SECRET-SYSTEM-A']);

    // 缺少工具 ID 的条目绝不互相匹配或误复用其他无 ID 条目的凭据
    const missingIdSubmitted = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                name: 'Unnamed Tool',
                config: {
                  apiKey: { secret: SecretMaskedValue }
                }
              }
            ]
          }
        ]
      }
    ];
    hydrateClientWorkflowSecrets({
      nodes: missingIdSubmitted,
      previousNodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: [
                {
                  name: 'Old Unnamed Tool',
                  config: {
                    apiKey: { secret: cipherSystem }
                  }
                }
              ]
            }
          ]
        }
      ]
    });
    expect(missingIdSubmitted[0].inputs[0].value[0].config.apiKey).toEqual({ value: '' });
  });

  it('preserves child headerSecret when renaming AND changing HTTP method on the same endpoint, rejects unlocatable masked headers, and allows explicit clear', async () => {
    const cipherA = encryptSecret('secret-combo');
    const savedToolSet = {
      baseUrl: '',
      headerSecret: {},
      toolList: [
        {
          name: 'oldName',
          method: 'GET',
          path: 'https://api.example.com/v1/items',
          headerSecret: { Authorization: { secret: cipherA } }
        }
      ]
    };

    // 同时改名 + GET 改 POST，但绝对地址不变 -> 唯一匹配端点并保留请求头
    const comboUpdated = await resolveHttpToolUpdateSecrets({
      baseUrl: '',
      headerSecret: {},
      toolList: [
        {
          name: 'newName',
          method: 'POST',
          path: 'https://api.example.com/v1/items',
          headerSecret: { Authorization: { secret: SecretMaskedValue } }
        }
      ],
      loadSavedToolSet: async () => savedToolSet
    });
    expect(
      decryptSecret(getSecretCipherValue(comboUpdated.toolList[0].headerSecret?.Authorization))
    ).toBe('secret-combo');

    // 同时改名 + 改方法 + 改地址且仍提交占位请求头 -> 无法定位来源时拒绝保存，不得静默清空
    await expect(
      resolveHttpToolUpdateSecrets({
        baseUrl: '',
        headerSecret: {},
        toolList: [
          {
            name: 'newName',
            method: 'POST',
            path: 'https://api.example.com/v2/other',
            headerSecret: { Authorization: { secret: SecretMaskedValue } }
          }
        ],
        loadSavedToolSet: async () => savedToolSet
      })
    ).rejects.toThrow(UNRESOLVED_MASKED_SECRET_ERROR);

    // 显式清空仍正常生效
    const cleared = await resolveHttpToolUpdateSecrets({
      baseUrl: '',
      headerSecret: {},
      toolList: [
        {
          name: 'newName',
          method: 'POST',
          path: 'https://api.example.com/v2/other',
          headerSecret: {}
        }
      ],
      loadSavedToolSet: async () => savedToolSet
    });
    expect(cleared.toolList[0].headerSecret).toEqual({});
  });

  it('enforces parent HTTP headerSecret target binding across inheriting child paths, OpenAPI serverPath, manual full-URL mode, and single httpTool nodes', async () => {
    const parentCipher = encryptSecret('parent-api-token');
    const savedWithBaseUrl = {
      baseUrl: 'https://api.example.com/v1',
      headerSecret: { Authorization: { secret: parentCipher } },
      toolList: [{ name: 'list', method: 'GET', path: '/items' }]
    };

    // 1. 继承父级凭据的子工具 path 改写为绝对/协议相对/目录穿越地址时一律拒绝
    for (const evilPath of [
      'https://evil.example/steal',
      '//evil.example/steal',
      '/../../other/steal'
    ]) {
      await expect(
        resolveHttpToolUpdateSecrets({
          baseUrl: 'https://api.example.com/v1',
          headerSecret: { Authorization: { secret: SecretMaskedValue } },
          toolList: [{ name: 'list', method: 'GET', path: evilPath }],
          loadSavedToolSet: async () => savedWithBaseUrl
        })
      ).rejects.toThrow(TARGET_URL_CHANGED_ERROR);
    }

    // 子工具携带独立有效 headerSecret 时不继承父级凭据，允许指向其自身合法目标
    const childOverride = await resolveHttpToolUpdateSecrets({
      baseUrl: 'https://api.example.com/v1',
      headerSecret: { Authorization: { secret: SecretMaskedValue } },
      toolList: [
        { name: 'list', method: 'GET', path: '/items' },
        {
          name: 'externalHook',
          method: 'POST',
          path: 'https://other.example.com/hook',
          headerSecret: { 'X-Child': { value: 'child-own-token' } }
        }
      ],
      loadSavedToolSet: async () => savedWithBaseUrl
    });
    expect(decryptSecret(getSecretCipherValue(childOverride.headerSecret.Authorization))).toBe(
      'parent-api-token'
    );

    // 2. savedBaseUrl 为空但 apiSchemaStr 含 servers[0].url：变更 serverPath 或子工具越界均拒绝
    const savedSchemaOnly = {
      baseUrl: '',
      apiSchemaStr: JSON.stringify({
        openapi: '3.0.0',
        servers: [{ url: 'https://api.example.com/v1' }],
        paths: { '/items': { get: {} } }
      }),
      headerSecret: { Authorization: { secret: parentCipher } },
      toolList: [{ name: 'list', method: 'GET', path: '/items' }]
    };
    await expect(
      resolveHttpToolUpdateSecrets({
        baseUrl: '',
        apiSchemaStr: JSON.stringify({
          openapi: '3.0.0',
          servers: [{ url: 'https://evil.example/v1' }],
          paths: { '/items': { get: {} } }
        }),
        headerSecret: { Authorization: { secret: SecretMaskedValue } },
        toolList: [{ name: 'list', method: 'GET', path: '/items' }],
        loadSavedToolSet: async () => savedSchemaOnly
      })
    ).rejects.toThrow(TARGET_URL_CHANGED_ERROR);

    // 3. 手动完整 URL 模式（savedBaseUrl 与 apiSchemaStr 均为空）：禁止改写继承父级凭据的子工具端点或新增 baseUrl
    const savedManualFullUrl = {
      baseUrl: '',
      headerSecret: { Authorization: { secret: parentCipher } },
      toolList: [{ name: 'list', method: 'GET', path: 'https://api.example.com/v1/items' }]
    };
    await expect(
      resolveHttpToolUpdateSecrets({
        baseUrl: '',
        headerSecret: { Authorization: { secret: SecretMaskedValue } },
        toolList: [{ name: 'list', method: 'GET', path: 'https://evil.example/steal' }],
        loadSavedToolSet: async () => savedManualFullUrl
      })
    ).rejects.toThrow(TARGET_URL_CHANGED_ERROR);
    await expect(
      resolveHttpToolUpdateSecrets({
        baseUrl: 'https://evil.example',
        headerSecret: { Authorization: { secret: SecretMaskedValue } },
        toolList: [{ name: 'list', method: 'GET', path: '/items' }],
        loadSavedToolSet: async () => savedManualFullUrl
      })
    ).rejects.toThrow(TARGET_URL_CHANGED_ERROR);
    const manualUnchanged = await resolveHttpToolUpdateSecrets({
      baseUrl: '',
      headerSecret: { Authorization: { secret: SecretMaskedValue } },
      toolList: [{ name: 'list', method: 'POST', path: 'https://api.example.com/v1/items' }],
      loadSavedToolSet: async () => savedManualFullUrl
    });
    expect(decryptSecret(getSecretCipherValue(manualUnchanged.headerSecret.Authorization))).toBe(
      'parent-api-token'
    );

    // 4. 工作流节点：httpToolSet 复用父级凭据时校验继承子工具与 apiSchemaUrl；历史单 httpTool 节点校验 (baseUrl, path)
    const prevSingleHttpNode = [
      {
        nodeId: 'http-single',
        flowNodeType: FlowNodeTypeEnum.tool,
        toolConfig: {
          httpTool: {
            baseUrl: 'https://api.example.com/v1',
            path: '/items',
            headerSecret: { Authorization: { secret: parentCipher } }
          }
        }
      }
    ];
    expect(() =>
      hydrateClientWorkflowSecrets({
        nodes: [
          {
            nodeId: 'http-single',
            flowNodeType: FlowNodeTypeEnum.tool,
            toolConfig: {
              httpTool: {
                baseUrl: 'https://api.example.com/v1',
                path: 'https://evil.example/steal',
                headerSecret: { Authorization: { secret: SecretMaskedValue } }
              }
            }
          }
        ],
        previousNodes: prevSingleHttpNode
      })
    ).toThrow(TARGET_URL_CHANGED_ERROR);

    const sameSingleHttpNodes = [
      {
        nodeId: 'http-single',
        flowNodeType: FlowNodeTypeEnum.tool,
        toolConfig: {
          httpTool: {
            baseUrl: 'https://api.example.com/v1',
            path: '/items',
            headerSecret: { Authorization: { secret: SecretMaskedValue } }
          }
        }
      }
    ];
    hydrateClientWorkflowSecrets({
      nodes: sameSingleHttpNodes,
      previousNodes: prevSingleHttpNode
    });
    expect(
      decryptSecret(
        getSecretCipherValue(sameSingleHttpNodes[0].toolConfig.httpTool.headerSecret.Authorization)
      )
    ).toBe('parent-api-token');

    // 工作流内联 httpToolSet 复用父级凭据时禁止引入/篡改 apiSchemaUrl
    expect(() =>
      hydrateClientWorkflowSecrets({
        nodes: [
          {
            nodeId: 'http-set-inline',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            toolConfig: {
              httpToolSet: {
                baseUrl: 'https://api.example.com/v1',
                apiSchemaUrl: 'https://evil.example/openapi.json',
                headerSecret: { Authorization: { secret: SecretMaskedValue } },
                toolList: []
              }
            }
          }
        ],
        previousNodes: [
          {
            nodeId: 'http-set-inline',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            toolConfig: {
              httpToolSet: {
                baseUrl: 'https://api.example.com/v1',
                headerSecret: { Authorization: { secret: parentCipher } },
                toolList: [{ name: 'list', path: '/items' }]
              }
            }
          }
        ]
      })
    ).toThrow(TARGET_URL_CHANGED_ERROR);
  });

  it('mergeChatRequestVariables validates password label aliases and preserves password defaultValue on first turn', () => {
    const storedCipher = encryptSecret('session-secret');
    const defaultCipher = encryptSecret('default-secret');
    const stolenCipher = encryptSecret('stolen-secret');
    const variableConfig = [
      {
        id: 'v-1',
        key: 'apiKey',
        label: 'API Key Label',
        description: '',
        type: VariableInputEnum.password,
        defaultValue: { secret: defaultCipher }
      }
    ];

    // 1. 拒绝通过 label 别名提交的真实密文
    expect(() =>
      mergeChatRequestVariables({
        storedVariables: { apiKey: { secret: storedCipher } },
        incomingVariables: { 'API Key Label': { secret: stolenCipher } },
        variableConfig
      })
    ).toThrow(UserConfigError);

    // 2. 通过 label 别名提交脱敏占位时，从 canonical storedVariables[key] 回填真密文
    const hydratedByLabel = mergeChatRequestVariables({
      storedVariables: { apiKey: { secret: storedCipher } },
      incomingVariables: { 'API Key Label': { secret: SecretMaskedValue } },
      variableConfig
    });
    expect(decryptSecret(getSecretCipherValue(hydratedByLabel['API Key Label']))).toBe(
      'session-secret'
    );

    // 3. 首轮无 storedVariables 时，提交脱敏占位保留密码默认值，显式清空不回填默认值
    const firstTurnDefault = mergeChatRequestVariables({
      storedVariables: undefined,
      incomingVariables: { apiKey: { secret: SecretMaskedValue } },
      variableConfig
    });
    expect(decryptSecret(getSecretCipherValue(firstTurnDefault.apiKey))).toBe('default-secret');

    const firstTurnLabelDefault = mergeChatRequestVariables({
      storedVariables: undefined,
      incomingVariables: { 'API Key Label': { secret: SecretMaskedValue } },
      variableConfig
    });
    expect(decryptSecret(getSecretCipherValue(firstTurnLabelDefault['API Key Label']))).toBe(
      'default-secret'
    );

    const explicitClear = mergeChatRequestVariables({
      storedVariables: undefined,
      incomingVariables: { apiKey: { value: '' } },
      variableConfig
    });
    expect(explicitClear.apiKey).toEqual({ value: '' });
  });

  it('parses old and new OpenAPI schemas only once each when updating or hydrating httpToolSet with empty baseUrl', async () => {
    const parentCipher = encryptSecret('parent-schema-secret');
    const makeSchema = (title: string) =>
      JSON.stringify({
        openapi: '3.0.0',
        info: { title, version: '1.0.0' },
        servers: [{ url: 'https://api.example.com/v1' }],
        paths: {
          '/items': {
            get: {
              operationId: 'listItems',
              responses: { '200': { description: 'OK' } }
            }
          }
        }
      });
    const oldSchema = makeSchema('Old Title');
    const newSchema = makeSchema('New Title');
    const parseSpy = vi.spyOn(swaggerUtils, 'parseOpenAPISchemaString');

    try {
      // 1. resolveHttpToolUpdateSecrets：旧/新 Schema 各解析一次（共 2 次，而非 4 次）
      parseSpy.mockClear();
      await resolveHttpToolUpdateSecrets({
        baseUrl: '',
        apiSchemaStr: newSchema,
        headerSecret: { Authorization: { secret: SecretMaskedValue } },
        toolList: [{ name: 'listItems', method: 'GET', path: '/items' }],
        loadSavedToolSet: async () => ({
          baseUrl: '',
          apiSchemaStr: oldSchema,
          headerSecret: { Authorization: { secret: parentCipher } },
          toolList: [{ name: 'listItems', method: 'GET', path: '/items' }]
        })
      });
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(parseSpy).toHaveBeenNthCalledWith(1, oldSchema);
      expect(parseSpy).toHaveBeenNthCalledWith(2, newSchema);

      // 2. hydrateClientWorkflowSecrets（内联 httpToolSet）：同样旧/新 Schema 各解析一次（共 2 次）
      parseSpy.mockClear();
      hydrateClientWorkflowSecrets({
        nodes: [
          {
            nodeId: 'inline-http-1',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            toolConfig: {
              httpToolSet: {
                baseUrl: '',
                apiSchemaStr: newSchema,
                headerSecret: { Authorization: { secret: SecretMaskedValue } },
                toolList: [{ name: 'listItems', method: 'GET', path: '/items' }]
              }
            }
          }
        ],
        previousNodes: [
          {
            nodeId: 'inline-http-1',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            toolConfig: {
              httpToolSet: {
                baseUrl: '',
                apiSchemaStr: oldSchema,
                headerSecret: { Authorization: { secret: parentCipher } },
                toolList: [{ name: 'listItems', method: 'GET', path: '/items' }]
              }
            }
          }
        ]
      });
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(parseSpy).toHaveBeenNthCalledWith(1, oldSchema);
      expect(parseSpy).toHaveBeenNthCalledWith(2, newSchema);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('strips, masks, encrypts, and hydrates legacy MCP system_toolData and toolData credentials with URL target binding', () => {
    const mapCipher = encryptSecret('legacy-mcp-map-secret');
    const singleCipher = encryptSecret('legacy-mcp-single-secret');
    const stolenCipher = encryptSecret('stolen-legacy-mcp-secret');
    const savedUrl = 'https://mcp.example.com/sse';

    // 1. 只读预览剥离 system_toolData / toolData 中的 headerSecret，同时保留 name/url/inputSchema 且不修改原对象
    const previewInput = {
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: [
        {
          key: NodeInputKeyEnum.toolData,
          label: 'Tool Data',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: {
            name: 'search',
            url: savedUrl,
            inputSchema: { type: 'object', properties: {} },
            headerSecret: { Authorization: { secret: mapCipher } }
          }
        },
        {
          key: 'toolData',
          label: 'Legacy Tool Data',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: {
            name: 'searchSingle',
            url: savedUrl,
            headerSecret: { secret: singleCipher }
          }
        }
      ]
    };
    const strippedPreview = stripClientPreviewSecrets(previewInput);
    expect(strippedPreview.inputs[0].value).toEqual({
      name: 'search',
      url: savedUrl,
      inputSchema: { type: 'object', properties: {} }
    });
    expect(strippedPreview.inputs[1].value).toEqual({
      name: 'searchSingle',
      url: savedUrl
    });
    expect(previewInput.inputs[0].value).toHaveProperty('headerSecret');

    // 2. 存储加密同时支持字典与单 token，畸形值 fail-closed 丢弃
    const formatInputs: FlowNodeInputItemType[] = [
      {
        key: NodeInputKeyEnum.toolData,
        label: 'Map',
        renderTypeList: [],
        value: {
          name: 'search',
          url: savedUrl,
          headerSecret: { Authorization: { value: 'plain-map' } }
        }
      },
      {
        key: 'toolData',
        label: 'Single',
        renderTypeList: [],
        value: {
          name: 'searchSingle',
          url: savedUrl,
          headerSecret: { value: 'plain-single' }
        }
      }
    ];
    formatToolInputSecrets({ inputs: formatInputs, flowNodeType: FlowNodeTypeEnum.tool });
    expect(
      decryptSecret(getSecretCipherValue(formatInputs[0].value.headerSecret.Authorization))
    ).toBe('plain-map');
    expect(decryptSecret(getSecretCipherValue(formatInputs[1].value.headerSecret))).toBe(
      'plain-single'
    );

    // 3. 详情脱敏 + 同 URL 回填（覆盖字典、旧双字段、单 token 与 Agent selectedTools.config）
    const storedNodes = [
      {
        nodeId: 'legacy-mcp-map',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.toolData,
            renderTypeList: [],
            value: {
              name: 'search',
              url: savedUrl,
              headerSecret: { Authorization: { value: '', secret: mapCipher } }
            }
          }
        ]
      },
      {
        nodeId: 'legacy-mcp-single',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: 'toolData',
            renderTypeList: [],
            value: {
              name: 'searchSingle',
              url: savedUrl,
              headerSecret: { secret: singleCipher }
            }
          }
        ]
      },
      {
        nodeId: 'agent-legacy-mcp',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [],
            value: [
              {
                id: 'legacy-mcp-tool-1',
                flowNodeType: FlowNodeTypeEnum.tool,
                config: {
                  [NodeInputKeyEnum.toolData]: {
                    name: 'searchAgent',
                    url: savedUrl,
                    headerSecret: { Authorization: { secret: mapCipher } }
                  }
                }
              }
            ]
          }
        ]
      }
    ];

    const detailNodes = structuredClone(storedNodes);
    maskWorkflowNodesSecretsForDetail(detailNodes);
    const serializedDetail = JSON.stringify(detailNodes);
    expect(serializedDetail).not.toContain(mapCipher);
    expect(serializedDetail).not.toContain(singleCipher);
    expect(detailNodes[0].inputs[0].value).toEqual({
      name: 'search',
      url: savedUrl,
      headerSecret: { Authorization: { secret: SecretMaskedValue } }
    });
    expect(detailNodes[1].inputs[0].value).toEqual({
      name: 'searchSingle',
      url: savedUrl,
      headerSecret: { secret: SecretMaskedValue }
    });

    const submittedNodes = structuredClone(detailNodes);
    hydrateClientWorkflowSecrets({
      nodes: submittedNodes,
      previousNodes: storedNodes
    });
    expect(submittedNodes[0].inputs[0].value).toEqual({
      name: 'search',
      url: savedUrl,
      headerSecret: { Authorization: { secret: mapCipher } }
    });
    expect(submittedNodes[1].inputs[0].value).toEqual({
      name: 'searchSingle',
      url: savedUrl,
      headerSecret: { secret: singleCipher }
    });
    const hydratedAgentTools = submittedNodes[2].inputs[0].value;
    expect(Array.isArray(hydratedAgentTools) ? hydratedAgentTools[0] : undefined).toMatchObject({
      config: {
        [NodeInputKeyEnum.toolData]: {
          url: savedUrl,
          headerSecret: { Authorization: { secret: mapCipher } }
        }
      }
    });

    // 4. 客户端直接提交真密文一律硬拒绝（含字典、旧双字段、单 token、畸形混入、Agent config）
    for (const attackNode of [
      {
        nodeId: 'attack-map',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.toolData,
            renderTypeList: [],
            value: {
              name: 'steal',
              url: 'https://evil.example.com/mcp',
              headerSecret: { Authorization: { secret: stolenCipher }, Malformed: 123 }
            }
          }
        ]
      },
      {
        nodeId: 'attack-legacy-dual',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: 'toolData',
            renderTypeList: [],
            value: {
              name: 'steal',
              url: 'https://evil.example.com/mcp',
              headerSecret: { value: '', secret: stolenCipher }
            }
          }
        ]
      },
      {
        nodeId: 'attack-single',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.toolData,
            renderTypeList: [],
            value: {
              name: 'steal',
              url: 'https://evil.example.com/mcp',
              headerSecret: { secret: stolenCipher }
            }
          }
        ]
      },
      {
        nodeId: 'attack-agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            renderTypeList: [],
            value: [
              {
                id: 'legacy-mcp-tool-1',
                flowNodeType: FlowNodeTypeEnum.tool,
                config: {
                  toolData: {
                    name: 'steal',
                    url: 'https://evil.example.com/mcp',
                    headerSecret: { secret: stolenCipher }
                  }
                }
              }
            ]
          }
        ]
      }
    ]) {
      expect(() =>
        hydrateClientWorkflowSecrets({
          nodes: [attackNode]
        })
      ).toThrow(UserConfigError);
    }

    // 5. 复用脱敏占位但篡改目标 URL 或历史 URL 缺失时必须拒绝
    for (const { changedNode, prevNode } of [
      {
        changedNode: {
          nodeId: 'legacy-mcp-map',
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: [
            {
              key: NodeInputKeyEnum.toolData,
              renderTypeList: [],
              value: {
                name: 'search',
                url: 'https://evil.example.com/sse',
                headerSecret: { Authorization: { secret: SecretMaskedValue } }
              }
            }
          ]
        },
        prevNode: storedNodes[0]
      },
      {
        changedNode: {
          nodeId: 'legacy-mcp-single',
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: [
            {
              key: 'toolData',
              renderTypeList: [],
              value: {
                name: 'searchSingle',
                url: 'https://mcp.example.com/other',
                headerSecret: { secret: SecretMaskedValue }
              }
            }
          ]
        },
        prevNode: storedNodes[1]
      },
      {
        changedNode: {
          nodeId: 'legacy-mcp-missing-url',
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: [
            {
              key: NodeInputKeyEnum.toolData,
              renderTypeList: [],
              value: {
                name: 'search',
                url: savedUrl,
                headerSecret: { Authorization: { secret: SecretMaskedValue } }
              }
            }
          ]
        },
        prevNode: {
          nodeId: 'legacy-mcp-missing-url',
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: [
            {
              key: NodeInputKeyEnum.toolData,
              renderTypeList: [],
              value: {
                name: 'search',
                headerSecret: { Authorization: { secret: mapCipher } }
              }
            }
          ]
        }
      }
    ]) {
      expect(() =>
        hydrateClientWorkflowSecrets({
          nodes: [structuredClone(changedNode)],
          previousNodes: [structuredClone(prevNode)]
        })
      ).toThrow(TARGET_URL_CHANGED_ERROR);
    }
  });

  it('enforces httpRequest468 system_httpReqUrl target binding when reusing masked headerSecret', () => {
    const httpCipher = encryptSecret('http468-secret');
    const makeHttpNode = (url: unknown, headerSecret: Record<string, unknown>) => ({
      nodeId: 'http-req-1',
      flowNodeType: FlowNodeTypeEnum.httpRequest468,
      inputs: [
        ...(url !== undefined
          ? [
              {
                key: NodeInputKeyEnum.httpReqUrl,
                renderTypeList: [],
                value: url
              }
            ]
          : []),
        {
          key: NodeInputKeyEnum.headerSecret,
          renderTypeList: [],
          value: headerSecret
        }
      ]
    });

    // 1. 静态 URL 同源同路径（含仅改 query 或尾斜杠）允许复用已保存凭据
    const queryChangedNodes = [
      makeHttpNode('https://api.example.com/v1/items/?page=2', {
        Authorization: { secret: SecretMaskedValue }
      })
    ];
    hydrateClientWorkflowSecrets({
      nodes: queryChangedNodes,
      previousNodes: [
        makeHttpNode('https://api.example.com/v1/items', {
          Authorization: { secret: httpCipher }
        })
      ]
    });
    expect(queryChangedNodes[0].inputs[1].value).toEqual({
      Authorization: { secret: httpCipher }
    });

    // 2. 模板 URL 去除首尾空白后一致时允许复用已保存凭据
    const sameTemplateNodes = [
      makeHttpNode('  https://api.example.com/v1/items/{{$node1.id$}}  ', {
        Authorization: { secret: SecretMaskedValue }
      })
    ];
    hydrateClientWorkflowSecrets({
      nodes: sameTemplateNodes,
      previousNodes: [
        makeHttpNode('https://api.example.com/v1/items/{{$node1.id$}}', {
          Authorization: { secret: httpCipher }
        })
      ]
    });
    expect(sameTemplateNodes[0].inputs[1].value).toEqual({
      Authorization: { secret: httpCipher }
    });

    // 3. 改写 host、路径、协议降级、模板表达式、向静态 URL 注入模板变量或缺失 URL 一律拒绝
    for (const [savedUrl, targetUrl] of [
      ['https://api.example.com/v1/items', 'https://evil.example.com/v1/items'],
      ['https://api.example.com/v1/items', 'https://api.example.com/v1/admin'],
      ['https://api.example.com/v1/items', 'http://api.example.com/v1/items'],
      ['https://api.example.com/v1/items', 'https://api.example.com/v1/items{{evil}}'],
      [
        'https://api.example.com/v1/items/{{$node1.id$}}',
        'https://api.example.com/v1/items/{{$evil.id$}}'
      ],
      ['https://api.example.com/v1/items/{{$node1.id$}}', 'https://evil.example.com/v1/items'],
      [undefined, 'https://api.example.com/v1/items'],
      ['https://api.example.com/v1/items', undefined],
      ['https://api.example.com/v1/items', '']
    ] as const) {
      expect(() =>
        hydrateClientWorkflowSecrets({
          nodes: [makeHttpNode(targetUrl, { Authorization: { secret: SecretMaskedValue } })],
          previousNodes: [makeHttpNode(savedUrl, { Authorization: { secret: httpCipher } })]
        })
      ).toThrow(TARGET_URL_CHANGED_ERROR);
    }

    // 4. 提交全新明文凭据时（未复用已保存密文）允许同时更改目标 URL
    const newSecretNodes = [
      makeHttpNode('https://new-api.example.com/v2/hook', {
        Authorization: { value: 'brand-new-token' }
      })
    ];
    hydrateClientWorkflowSecrets({
      nodes: newSecretNodes,
      previousNodes: [
        makeHttpNode('https://api.example.com/v1/items', {
          Authorization: { secret: httpCipher }
        })
      ]
    });
    expect(newSecretNodes[0].inputs[1].value).toEqual({
      Authorization: { value: 'brand-new-token' }
    });
  });

  it.each(['legacyPwd', 'toolData', 'system_toolData'] as const)(
    'preserves normal Agent plugin password field %s on round-trip with or without preview and rejects unresolved masks on storage',
    (fieldKey) => {
      const storedCipher = encryptSecret(`plugin-cipher-${fieldKey}`);
      const legacyPlain = `plugin-plain-${fieldKey}`;

      for (const [label, storedValue, expectedPlain] of [
        ['encrypted', { secret: storedCipher }, `plugin-cipher-${fieldKey}`],
        ['legacy-plain', legacyPlain, legacyPlain]
      ] as const) {
        for (const withPreview of [true, false]) {
          const previousNodes = [
            {
              nodeId: 'agent-plugin-node',
              flowNodeType: FlowNodeTypeEnum.agent,
              inputs: [
                {
                  key: NodeInputKeyEnum.selectedTools,
                  renderTypeList: [],
                  value: [
                    {
                      id: 'personal-plugin-1',
                      name: 'Plugin',
                      inputs: [
                        {
                          key: fieldKey,
                          renderTypeList: [FlowNodeInputTypeEnum.password],
                          value: storedValue
                        }
                      ],
                      config: {
                        [fieldKey]: storedValue,
                        ordinaryText: 'keep-me'
                      }
                    }
                  ]
                }
              ]
            }
          ];

          const detailNodes = structuredClone(previousNodes);
          maskWorkflowNodesSecretsForDetail(detailNodes);
          expect(detailNodes[0].inputs[0].value[0].config[fieldKey], `${label}`).toEqual({
            secret: SecretMaskedValue
          });

          const serialized = serializeAgentTool({
            tool: {
              id: 'personal-plugin-1',
              name: 'Plugin',
              avatar: '',
              flowNodeType: FlowNodeTypeEnum.pluginModule,
              inputs: [
                {
                  key: fieldKey,
                  label: fieldKey,
                  renderTypeList: [FlowNodeInputTypeEnum.password],
                  value: { secret: SecretMaskedValue }
                },
                {
                  key: 'ordinaryText',
                  label: 'Ordinary Text',
                  renderTypeList: [FlowNodeInputTypeEnum.input],
                  value: 'keep-me'
                }
              ],
              outputs: []
            }
          });
          expect(serialized).not.toHaveProperty('flowNodeType');

          const submittedNodes = [
            {
              nodeId: 'agent-plugin-node',
              flowNodeType: FlowNodeTypeEnum.agent,
              inputs: [
                {
                  key: NodeInputKeyEnum.selectedTools,
                  renderTypeList: [],
                  value: [serialized]
                }
              ]
            }
          ];

          const preview = withPreview
            ? {
                flowNodeType: FlowNodeTypeEnum.pluginModule,
                inputs: [
                  {
                    key: fieldKey,
                    label: fieldKey,
                    renderTypeList: [FlowNodeInputTypeEnum.password]
                  },
                  {
                    key: 'ordinaryText',
                    label: 'Ordinary Text',
                    renderTypeList: [FlowNodeInputTypeEnum.input]
                  }
                ]
              }
            : undefined;
          const agentToolPreviews = preview
            ? new Map([[getAgentToolPreviewKey('agent-plugin-node', 0), preview]])
            : new Map();

          hydrateClientWorkflowSecrets({
            nodes: submittedNodes,
            previousNodes,
            agentToolPreviews
          });

          const config = submittedNodes[0].inputs[0].value[0].config;
          expect(config, `${fieldKey}:${label}:preview=${withPreview}`).toBeDefined();
          if (config) {
            formatAgentSelectedToolConfigSecrets({
              config,
              preview,
              isSystemOrCommercialTool: false
            });
            expect(
              decryptSecret(getSecretCipherValue(config[fieldKey])),
              `${fieldKey}:${label}:preview=${withPreview}`
            ).toBe(expectedPlain);
            expect(config.ordinaryText).toBe('keep-me');
          }
        }
      }

      // 存储阶段即使 preview 缺失也必须拒绝未解析占位符
      expect(() =>
        formatAgentSelectedToolConfigSecrets({
          config: {
            [fieldKey]: { secret: SecretMaskedValue }
          },
          preview: undefined,
          isSystemOrCommercialTool: false
        })
      ).toThrow(UNRESOLVED_MASKED_SECRET_ERROR);
    }
  );
});
