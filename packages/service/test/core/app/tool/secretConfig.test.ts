import { describe, expect, it } from 'vitest';
import {
  formatChatConfigSecrets,
  formatToolInputSecrets,
  hydrateClientWorkflowSecrets,
  maskChatConfigSecretsForDetail,
  maskWorkflowNodesSecretsForDetail,
  resolveToolInputValues,
  stripClientPreviewSecrets
} from '@fastgpt/service/core/app/tool/secretConfig';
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
});
