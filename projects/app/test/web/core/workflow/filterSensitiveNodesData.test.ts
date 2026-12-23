import { describe, expect, it } from 'vitest';
import { isToolInputValueConfigured } from '@fastgpt/global/core/app/formEdit/utils';
import { NodeInputKeyEnum, VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { VariableItemTypeSchema } from '@fastgpt/global/core/app/variable/type';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { filterSensitiveChatConfig, filterSensitiveNodesData } from '@/web/core/workflow/utils';

const headerSecret = { Authorization: { value: 'token', secret: 'encrypted-token' } };

describe('filterSensitiveChatConfig', () => {
  it('keeps password declarations and explicit references without exporting static defaults', () => {
    const makePassword = (key: string, defaultValue: unknown) =>
      VariableItemTypeSchema.parse({
        key,
        label: key,
        description: '',
        type: VariableInputEnum.password,
        defaultValue
      });
    const ref = { ref: ['source-node', 'field'] };
    const ordinary = { ...makePassword('text', 'ordinary default'), type: VariableInputEnum.input };
    const staticDefaults = [
      makePassword('plain', 'synthetic password'),
      makePassword('encrypted', { secret: 'synthetic encrypted password' }),
      makePassword('ambiguous', { ...ref, value: 'synthetic mixed password' }),
      makePassword('array', ['synthetic login', 'synthetic array password'])
    ];
    const referenced = makePassword('reference', ref);
    const legacyReferenced = makePassword('legacy-reference', JSON.stringify(ref));
    const chatConfig = {
      variables: [...staticDefaults, referenced, legacyReferenced, ordinary]
    };
    const original = structuredClone(chatConfig);

    expect(JSON.parse(JSON.stringify(filterSensitiveChatConfig(chatConfig)))).toEqual({
      variables: [
        ...staticDefaults.map(({ defaultValue: _defaultValue, ...definition }) => definition),
        referenced,
        { ...legacyReferenced, defaultValue: ref },
        ordinary
      ]
    });
    expect(chatConfig).toEqual(original);
  });
});

describe('filterSensitiveNodesData', () => {
  it('filters known tool credentials without changing URLs or ordinary values', () => {
    const nodes = [
      {
        flowNodeType: FlowNodeTypeEnum.toolSet,
        toolConfig: {
          mcpTool: { url: 'https://mcp.example/tools', headerSecret },
          httpTool: { url: 'https://http.example/tool', headerSecret },
          mcpToolSet: {
            url: 'https://mcp.example/tools',
            headerSecret,
            toolList: [{ name: 'search', headerSecret }]
          },
          httpToolSet: {
            apiSchemaUrl: 'https://http.example/openapi.json',
            baseUrl: 'https://http.example',
            headerSecret,
            toolList: [{ name: 'search', headerSecret }]
          }
        },
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            value: [{ toolConfig: { mcpTool: { url: 'https://mcp.example/tool', headerSecret } } }]
          },
          { key: 'ordinaryInput', value: { headerSecret: 'ordinary-value' } }
        ],
        outputs: []
      }
    ] as any;

    const filteredNodes = filterSensitiveNodesData(nodes);
    const filteredNode = filteredNodes[0];

    expect(filteredNode.toolConfig).toMatchObject({
      mcpTool: { url: 'https://mcp.example/tools' },
      httpTool: { url: 'https://http.example/tool' },
      mcpToolSet: {
        url: 'https://mcp.example/tools',
        toolList: [{ name: 'search' }]
      },
      httpToolSet: {
        apiSchemaUrl: 'https://http.example/openapi.json',
        baseUrl: 'https://http.example',
        toolList: [{ name: 'search' }]
      }
    });
    expect(filteredNode.toolConfig.mcpTool).not.toHaveProperty('headerSecret');
    expect(filteredNode.toolConfig.httpTool).not.toHaveProperty('headerSecret');
    expect(filteredNode.toolConfig.mcpToolSet).not.toHaveProperty('headerSecret');
    expect(filteredNode.toolConfig.mcpToolSet.toolList[0]).not.toHaveProperty('headerSecret');
    expect(filteredNode.toolConfig.httpToolSet).not.toHaveProperty('headerSecret');
    expect(filteredNode.toolConfig.httpToolSet.toolList[0]).not.toHaveProperty('headerSecret');
    expect(filteredNode.inputs[0].value[0].toolConfig.mcpTool).toEqual({
      url: 'https://mcp.example/tool'
    });
    expect(filteredNode.inputs[1].value).toEqual({ headerSecret: 'ordinary-value' });
    expect(nodes[0].toolConfig.mcpTool).toHaveProperty('headerSecret');
  });

  it('filters HTTP and password input credentials while preserving refs and ordinary values', () => {
    const nodes = [
      {
        nodeId: 'http',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        inputs: [
          {
            key: NodeInputKeyEnum.headerSecret,
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: {
              Authorization: { value: 'plain-token' },
              'X-Encrypted': { secret: 'cipher-token' },
              'X-Reference': { ref: ['start', 'token'] }
            }
          },
          {
            key: 'password',
            renderTypeList: [FlowNodeInputTypeEnum.password],
            value: { secret: 'password-cipher' }
          },
          {
            key: 'passwordRef',
            renderTypeList: [FlowNodeInputTypeEnum.password],
            selectedType: FlowNodeInputTypeEnum.reference,
            value: { ref: ['start', 'password'] }
          },
          {
            key: 'passwordTuple',
            renderTypeList: [FlowNodeInputTypeEnum.password, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.reference,
            value: ['start', 'password']
          },
          {
            key: 'ordinary',
            renderTypeList: [FlowNodeInputTypeEnum.input],
            value: { value: 'ordinary-value' }
          }
        ],
        outputs: []
      }
    ] as any;

    const filtered = filterSensitiveNodesData(nodes);

    expect(filtered[0].inputs).toEqual([
      {
        key: NodeInputKeyEnum.headerSecret,
        renderTypeList: [FlowNodeInputTypeEnum.hidden],
        value: {
          'X-Reference': { ref: ['start', 'token'] }
        }
      },
      {
        key: 'password',
        renderTypeList: [FlowNodeInputTypeEnum.password]
      },
      {
        key: 'passwordRef',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        selectedType: FlowNodeInputTypeEnum.reference,
        value: { ref: ['start', 'password'] }
      },
      {
        key: 'passwordTuple',
        renderTypeList: [FlowNodeInputTypeEnum.password, FlowNodeInputTypeEnum.reference],
        selectedType: FlowNodeInputTypeEnum.reference,
        value: ['start', 'password']
      },
      {
        key: 'ordinary',
        renderTypeList: [FlowNodeInputTypeEnum.input],
        value: { value: 'ordinary-value' }
      }
    ]);
    expect(JSON.stringify(filtered)).not.toContain('plain-token');
    expect(JSON.stringify(filtered)).not.toContain('cipher-token');
    expect(JSON.stringify(filtered)).not.toContain('password-cipher');
    expect(nodes[0].inputs[0].value.Authorization).toEqual({ value: 'plain-token' });
  });

  it('resets system input config when it has no secret refs', () => {
    const nodes = [
      {
        nodeId: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            inputList: [
              { key: 'token', label: 'Token', inputType: 'secret' },
              { key: 'count', label: 'Count', inputType: 'numberInput' }
            ],
            value: {
              type: 'manual',
              value: {
                token: { value: 'plain-token' }
              }
            }
          }
        ],
        outputs: []
      }
    ] as any;

    const filtered = filterSensitiveNodesData(nodes);

    expect(filtered[0].inputs[0].value).toEqual({
      type: 'manual',
      value: {}
    });
    expect(isToolInputValueConfigured({ input: filtered[0].inputs[0] })).toBe(false);
    expect(JSON.stringify(filtered)).not.toContain('plain-token');
    expect(nodes[0].inputs[0].value.value.token).toEqual({ value: 'plain-token' });
  });

  it('clears system input values when the template has no secret inputs', () => {
    const nodes = [
      {
        nodeId: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            inputList: [{ key: 'apiKey', label: 'API key', inputType: 'input' }],
            value: { type: 'manual', value: { apiKey: { value: 'plain-token' } } }
          }
        ],
        outputs: []
      }
    ] as any;

    const filtered = filterSensitiveNodesData(nodes);

    expect(filtered[0].inputs[0].value).toEqual({ type: 'manual', value: {} });
    expect(JSON.stringify(filtered)).not.toContain('plain-token');
  });

  it('preserves same-named business inputs on non-system nodes', () => {
    const nodes = [
      {
        nodeId: 'code',
        flowNodeType: FlowNodeTypeEnum.code,
        inputs: [
          { key: NodeInputKeyEnum.headerSecret, value: 'ordinary-business-value' },
          { key: 'ordinaryRef', value: ['start', 'chatId'] },
          {
            key: NodeInputKeyEnum.systemInputConfig,
            value: { type: 'manual', value: { token: { value: 'ordinary-token' } } },
            inputList: [{ key: 'token', label: 'Token', inputType: 'secret' }]
          }
        ],
        outputs: []
      }
    ] as any;

    expect(filterSensitiveNodesData(nodes)[0].inputs).toEqual(nodes[0].inputs);
  });

  it('keeps a fully configured system input configured before export', () => {
    const input = {
      key: NodeInputKeyEnum.systemInputConfig,
      label: '',
      valueType: 'any',
      selectedType: FlowNodeInputTypeEnum.hidden,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      value: {
        type: 'manual',
        value: {
          smtpHost: { value: '23' },
          smtpPort: { value: '12313' },
          SSL: { value: true },
          smtpUser: { ref: ['448745', 'userChatInput'] },
          smtpPass: { secret: 'cipher' }
        }
      },
      inputList: [
        { key: 'smtpHost', inputType: 'input' },
        { key: 'smtpPort', inputType: 'input' },
        { key: 'SSL', inputType: 'switch' },
        { key: 'smtpUser', inputType: 'input' },
        { key: 'smtpPass', inputType: 'secret' }
      ]
    } as any;

    expect(isToolInputValueConfigured({ input })).toBe(true);
  });

  it('preserves only system input secret refs', () => {
    const nodes = [
      {
        nodeId: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            renderTypeList: [FlowNodeInputTypeEnum.custom],
            inputList: [
              { key: 'token', label: 'Token', inputType: 'secret' },
              { key: 'count', label: 'Count', inputType: 'numberInput' }
            ],
            value: {
              type: 'manual',
              value: {
                token: { ref: ['start', 'token'] },
                count: { value: 1 }
              }
            }
          }
        ],
        outputs: []
      }
    ] as any;

    const filtered = filterSensitiveNodesData(nodes);

    expect(filtered[0].inputs[0].value).toEqual({
      type: 'manual',
      value: {
        token: { ref: ['start', 'token'] }
      }
    });
    expect(isToolInputValueConfigured({ input: filtered[0].inputs[0] })).toBe(true);
  });

  it('treats a valid system input reference as configured', () => {
    const nodes = [
      {
        nodeId: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            inputList: [{ key: 'token', label: 'Token', inputType: 'secret' }],
            value: {
              type: 'manual',
              value: { token: { ref: ['start', 'token'] } }
            }
          }
        ],
        outputs: []
      }
    ] as any;

    const filtered = filterSensitiveNodesData(nodes);

    expect(filtered[0].inputs[0].value).toEqual({
      type: 'manual',
      value: { token: { ref: ['start', 'token'] } }
    });
    expect(isToolInputValueConfigured({ input: filtered[0].inputs[0] })).toBe(true);
  });

  it('keeps system input config without a value shape unchanged', () => {
    const value = { type: 'system' };
    const nodes = [
      {
        nodeId: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            inputList: [{ key: 'token', label: 'Token', inputType: 'secret' }],
            value
          }
        ],
        outputs: []
      }
    ] as any;

    expect(filterSensitiveNodesData(nodes)[0].inputs[0].value).toEqual(value);
  });

  it('clears agent bindings and strips V2 and legacy prompt references on export', () => {
    const nodes = [
      {
        nodeId: 'agent-1',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            value: [{ id: 'tool-1', name: 'Tool 1', source: 'team:t1' }]
          },
          {
            key: NodeInputKeyEnum.skills,
            value: [{ skillId: 'skill-1', name: 'Skill 1', source: 'team' }]
          },
          {
            key: NodeInputKeyEnum.datasetSelectList,
            value: [{ datasetId: 'ds-1' }]
          },
          {
            key: NodeInputKeyEnum.datasetParams,
            value: { datasets: [{ datasetId: 'ds-1' }], limit: 500 }
          },
          {
            key: NodeInputKeyEnum.aiSystemPrompt,
            value:
              '先用 {{@plugin:team:t1:calc@}} 与 {{@legacy-skill@}}，保留 {{$start.q$}} 和 {{{{@literal@}}}}'
          }
        ],
        outputs: []
      }
    ] as any;

    const filtered = filterSensitiveNodesData(nodes);
    const inputMap = new Map(filtered[0].inputs.map((item: any) => [item.key, item.value]));

    expect(inputMap.get(NodeInputKeyEnum.selectedTools)).toEqual([]);
    expect(inputMap.get(NodeInputKeyEnum.skills)).toEqual([]);
    expect(inputMap.get(NodeInputKeyEnum.datasetSelectList)).toEqual([]);
    expect(inputMap.get(NodeInputKeyEnum.datasetParams)).toEqual({ datasets: [], limit: 500 });
    expect(inputMap.get(NodeInputKeyEnum.aiSystemPrompt)).toBe(
      '先用  与 ，保留 {{$start.q$}} 和 {{{{@literal@}}}}'
    );
  });

  it('resets team system_input_config to explicit unconfigured state on export', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'tool-1',
        name: 'Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        position: { x: 0, y: 0 },
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: 'Secret',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: {
              type: 'team',
              secretId: '68ad85a7463006c963799a10'
            }
          }
        ],
        outputs: []
      }
    ];

    const filtered = filterSensitiveNodesData(nodes);
    expect(filtered[0].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {}
    });
    expect(isToolInputValueConfigured({ input: filtered[0].inputs[0] })).toBe(false);
  });

  it('keeps only valid { ref } entries and drops ref objects with extra or secret fields', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'tool-ref-extra',
        name: 'Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        position: { x: 0, y: 0 },
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: 'Secret',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            inputList: [
              { key: 'validKey', label: 'Valid Key', inputType: 'secret', required: true },
              { key: 'extraKey', label: 'Extra Key', inputType: 'secret', required: true },
              { key: 'mixedKey', label: 'Mixed Key', inputType: 'secret', required: true }
            ],
            value: {
              type: 'manual',
              value: {
                validKey: {
                  ref: ['start', 'validKey']
                },
                extraKey: {
                  ref: ['start', 'extraKey'],
                  extraField: 'should-not-leak'
                },
                mixedKey: {
                  ref: ['start', 'mixedKey'],
                  secret: 'cipher-should-not-leak',
                  value: 'plain-should-not-leak'
                }
              }
            }
          }
        ],
        outputs: []
      }
    ];

    const filtered = filterSensitiveNodesData(nodes);
    expect(filtered[0].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {
        validKey: {
          ref: ['start', 'validKey']
        }
      }
    });
    expect(JSON.stringify(filtered)).not.toContain('should-not-leak');
  });
});
