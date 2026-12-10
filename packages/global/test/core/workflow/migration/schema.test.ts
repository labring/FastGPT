import { describe, expect, it } from 'vitest';
import {
  CanonicalFlowNodeInputItemSchema,
  LegacyFlowNodeInputItemSchema
} from '@fastgpt/global/core/workflow/migration';
import {
  isLegacyV1Workflow,
  migrateWorkflowToCurrent
} from '@fastgpt/global/common/workflow/migration';
import { normalizeAgentToolInputs } from '@fastgpt/global/core/workflow/migration/agentToolInput';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { AppChatConfigTypeSchema } from '@fastgpt/global/core/app/type';

const inputWithLegacyIndex = {
  key: 'query',
  label: 'Query',
  renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
  selectedTypeIndex: 1
};

describe('workflow input schema boundaries', () => {
  it('keeps legacy questionGuide booleans outside the canonical app schema', () => {
    expect(AppChatConfigTypeSchema.safeParse({ questionGuide: true }).success).toBe(false);
  });

  it('accepts the historical index only through the Legacy schema', () => {
    expect(LegacyFlowNodeInputItemSchema.parse(inputWithLegacyIndex)).toMatchObject({
      selectedTypeIndex: 1
    });
    expect(CanonicalFlowNodeInputItemSchema.parse(inputWithLegacyIndex)).not.toHaveProperty(
      'selectedTypeIndex'
    );
  });

  it('keeps current selectedType in canonical data', () => {
    const input = CanonicalFlowNodeInputItemSchema.parse({
      key: 'query',
      label: 'Query',
      renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.reference
    });

    expect(input.selectedType).toBe(FlowNodeInputTypeEnum.reference);
    expect(input).not.toHaveProperty('selectedTypeIndex');
  });
});

describe('legacy ToolSet migration', () => {
  it.each(['mcpToolSet', 'httpToolSet'] as const)(
    'projects a legacy external %s snapshot to its referenced summary',
    (toolSetKey) => {
      const result = migrateWorkflowToCurrent({
        nodes: [
          {
            nodeId: 'external-tool-set',
            flowNodeType: 'toolSet',
            pluginId: 'external-tool-set-id',
            name: 'External ToolSet',
            inputs: [],
            outputs: [],
            toolConfig: {
              [toolSetKey]: {
                ...(toolSetKey === 'mcpToolSet'
                  ? { url: 'https://mcp.example.com' }
                  : { baseUrl: 'https://api.example.com' }),
                headerSecret: { Authorization: { value: 'secret', secret: '' } },
                toolList: [{ name: 'search', description: 'Search' }]
              }
            }
          }
        ],
        edges: []
      });

      expect(result.nodes[0].toolConfig?.[toolSetKey]).toEqual({
        toolId: 'external-tool-set-id',
        toolList: [{ name: 'search', description: 'Search' }]
      });
    }
  );

  it('keeps node-local HTTP source config and tool summaries', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'inline-tool-set',
          flowNodeType: 'toolSet',
          name: 'Inline ToolSet',
          inputs: [],
          outputs: [],
          toolConfig: {
            httpToolSet: {
              apiSchemaUrl: 'https://api.example.com/openapi.json',
              toolList: [{ name: 'search', description: 'Search' }]
            }
          }
        }
      ],
      edges: []
    });

    expect(result.nodes[0].toolConfig?.httpToolSet).toEqual({
      apiSchemaUrl: 'https://api.example.com/openapi.json',
      toolList: [{ name: 'search', description: 'Search' }]
    });
  });

  it('preserves a full inline HTTP App runtime config and tool schemas', () => {
    const httpToolSet = {
      baseUrl: 'https://http.example.com',
      apiSchemaStr: '{"openapi":"3.0.0"}',
      customHeaders: '{}',
      headerSecret: { Authorization: { value: 'secret' } },
      toolList: [
        {
          name: 'search',
          description: 'Search',
          path: '/search',
          method: 'POST',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query']
          }
        }
      ]
    };
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'http-app-root',
          flowNodeType: 'toolSet',
          name: 'HTTP App',
          inputs: [],
          outputs: [],
          toolConfig: { httpToolSet }
        }
      ],
      edges: []
    });

    expect(result.nodes[0].toolConfig?.httpToolSet).toEqual(httpToolSet);
  });

  it('preserves a full inline MCP App runtime config and tool schemas', () => {
    const mcpToolSet = {
      url: 'https://mcp.example.com',
      headerSecret: { Authorization: { value: 'secret' } },
      toolList: [
        {
          name: 'search',
          description: 'Search',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query']
          }
        }
      ]
    };
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'mcp-app-root',
          flowNodeType: 'toolSet',
          name: 'MCP App',
          inputs: [],
          outputs: [],
          toolConfig: { mcpToolSet }
        }
      ],
      edges: []
    });

    // 运行期节点必须显式携带 authMode（schema 默认值不能用来区分 headers/oauth）。
    expect(result.nodes[0].toolConfig?.mcpToolSet).toEqual({
      ...mcpToolSet,
      authMode: 'headers'
    });
  });

  it('strips a historical empty MCP toolId before strict runtime validation', () => {
    const mcpToolSet = {
      toolId: '',
      url: 'https://mcp.example.com',
      headerSecret: { Authorization: { value: 'secret' } },
      toolList: [
        {
          name: 'search',
          description: 'Search',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
        }
      ]
    };
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'mcp-app-root',
          flowNodeType: 'toolSet',
          name: 'MCP App',
          inputs: [],
          outputs: [],
          toolConfig: { mcpToolSet }
        }
      ],
      edges: []
    });

    expect(result.nodes[0].toolConfig?.mcpToolSet).toEqual({
      url: mcpToolSet.url,
      headerSecret: mcpToolSet.headerSecret,
      toolList: mcpToolSet.toolList,
      authMode: 'headers'
    });
  });

  it('rejects an incomplete inline MCP App runtime config', () => {
    expect(() =>
      migrateWorkflowToCurrent({
        nodes: [
          {
            nodeId: 'mcp-app-root',
            flowNodeType: 'toolSet',
            name: 'MCP App',
            inputs: [],
            outputs: [],
            toolConfig: {
              mcpToolSet: {
                toolList: [{ name: 'search', description: 'Search' }]
              }
            }
          }
        ],
        edges: []
      })
    ).toThrow();
  });

  it('rejects an invalid inline HTTP App runtime config', () => {
    expect(() =>
      migrateWorkflowToCurrent({
        nodes: [
          {
            nodeId: 'inline-tool-set',
            flowNodeType: 'toolSet',
            name: 'Inline ToolSet',
            inputs: [],
            outputs: [],
            toolConfig: {
              httpToolSet: {
                apiSchemaStr: '{"openapi":"3.0.0"}',
                toolList: [
                  {
                    name: 'search',
                    description: 'Search',
                    path: '/search',
                    inputSchema: { type: 'object' }
                  }
                ]
              }
            }
          }
        ],
        edges: []
      })
    ).toThrow();
  });

  it('rejects a toolset configuring both protocols', () => {
    expect(() =>
      migrateWorkflowToCurrent({
        nodes: [
          {
            nodeId: 'dual-tool-set',
            flowNodeType: 'toolSet',
            name: 'Dual ToolSet',
            inputs: [],
            outputs: [],
            toolConfig: {
              mcpToolSet: { toolId: 'mcp-tool-set', toolList: [] },
              httpToolSet: { toolId: 'http-tool-set', toolList: [] }
            }
          }
        ],
        edges: []
      })
    ).toThrow();
  });
});

describe('workflow migration boundary', () => {
  it('preserves typed system tool values through canonical migration', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'tool',
          name: 'Tool',
          flowNodeType: 'tool',
          outputs: [],
          inputs: [
            {
              key: NodeInputKeyEnum.systemInputConfig,
              label: 'Config',
              renderTypeList: [],
              inputList: [
                { key: 'count', label: 'Count', inputType: 'numberInput', value: { value: 0 } },
                { key: 'enabled', label: 'Enabled', inputType: 'switch', value: { value: false } },
                { key: 'optional', label: 'Optional', inputType: 'numberInput' }
              ],
              value: {
                type: 'manual',
                value: {
                  count: { value: '12' },
                  enabled: { value: 'false' },
                  optional: { value: '' }
                }
              }
            }
          ]
        }
      ]
    });
    expect(result.nodes[0].inputs[0]).toMatchObject({
      inputList: [{ value: { value: 0 } }, { value: { value: false } }, { key: 'optional' }],
      value: { value: { count: { value: 12 }, enabled: { value: false } } }
    });
    expect(result.nodes[0].inputs[0].value.value).not.toHaveProperty('optional');
    expect(migrateWorkflowToCurrent(result)).toEqual(result);
  });

  it('preserves ordinary business JSON containing credential-shaped fields', () => {
    const value = {
      headerSecret: { Authorization: { value: 'business-value', secret: 'business-secret' } },
      payload: { value: 'also-business', secret: 'keep' },
      empty: {},
      omitted: { value: undefined, secret: undefined }
    };
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'code',
          flowNodeType: 'code',
          name: 'Code',
          inputs: [
            {
              key: 'payload',
              label: 'Payload',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              selectedType: FlowNodeInputTypeEnum.JSONEditor,
              valueType: WorkflowIOValueTypeEnum.object,
              value
            }
          ],
          outputs: []
        }
      ]
    });
    expect(result.nodes[0].inputs[0].value).toEqual(value);
    expect(migrateWorkflowToCurrent(result)).toEqual(result);
  });

  it.each(['mcpToolSet', 'httpToolSet'] as const)(
    'normalizes historical empty %s credentials before canonical validation',
    (toolSetKey) => {
      const result = migrateWorkflowToCurrent({
        nodes: [
          {
            nodeId: 'tool-set',
            name: 'Tool set',
            flowNodeType: 'toolSet',
            inputs: [],
            outputs: [],
            toolConfig: {
              [toolSetKey]: {
                ...(toolSetKey === 'mcpToolSet'
                  ? { url: 'https://example.com/mcp' }
                  : { baseUrl: 'https://example.com' }),
                toolList: [],
                headerSecret: {
                  Authorization: {},
                  'X-Omitted': { value: undefined, secret: undefined }
                }
              }
            }
          }
        ],
        edges: [],
        chatConfig: {}
      });
      expect(result.nodes[0].toolConfig).toMatchObject({
        [toolSetKey]: {
          headerSecret: {
            Authorization: { value: '' },
            'X-Omitted': { value: '' }
          }
        }
      });
      expect(migrateWorkflowToCurrent(result)).toEqual(result);
    }
  );

  it('migrates secrets in legacy MCP tool-set values after structure conversion', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'mcp-tool-set',
          flowNodeType: 'toolSet',
          pluginId: 'mcp-tool-set',
          name: 'MCP tool set',
          inputs: [
            {
              key: 'legacy-tool-set',
              label: 'Legacy tool set',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              value: {
                url: 'https://example.com/mcp',
                headerSecret: {
                  Authorization: { value: '', secret: 'parent-cipher' }
                },
                toolList: [
                  {
                    name: 'search',
                    description: 'Search',
                    inputSchema: { type: 'object', properties: {} }
                  }
                ]
              }
            }
          ],
          outputs: []
        }
      ]
    });

    expect(result.nodes[0].toolConfig).toMatchObject({
      mcpToolSet: {
        headerSecret: { Authorization: { secret: 'parent-cipher' } },
        toolList: [{ name: 'search' }]
      }
    });
  });

  it.each(['legacyDatasetTagFilter', 'unknownInputType', 123, null])(
    'cleans invalid selected types before schema validation: %j',
    (selectedType) => {
      const input = {
        key: 'collectionFilterMatch',
        label: 'Filter',
        selectedType,
        renderTypeList: ['legacyDatasetTagFilter', FlowNodeInputTypeEnum.reference],
        value: { tags: ['legacy'] }
      };
      const source = {
        nodes: [
          {
            nodeId: 'dataset-search',
            flowNodeType: 'datasetSearchNode',
            name: 'Dataset search',
            inputs: [input],
            outputs: []
          }
        ]
      };
      const snapshot = structuredClone(source);
      const result = migrateWorkflowToCurrent(source);

      expect(result.nodes[0].inputs[0]).toMatchObject({
        key: input.key,
        selectedType: FlowNodeInputTypeEnum.reference,
        value: input.value
      });
      expect(result.nodes[0].inputs[0].renderTypeList).not.toContain('legacyDatasetTagFilter');
      expect(source).toEqual(snapshot);
      expect(migrateWorkflowToCurrent(result)).toEqual(result);
    }
  );

  it('maps the legacy default field and keeps an explicit current default', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'plugin-input',
          flowNodeType: 'pluginInput',
          name: 'Plugin input',
          inputs: [
            {
              key: 'legacy',
              label: 'Legacy',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              isToolParam: true
            },
            {
              key: 'current',
              label: 'Current',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              defaultToAgentGenerated: false,
              isToolParam: true
            }
          ],
          outputs: []
        }
      ]
    });

    expect(result.nodes[0].inputs).toMatchObject([
      { key: 'legacy', defaultToAgentGenerated: true },
      { key: 'current', defaultToAgentGenerated: false }
    ]);
    expect(result.nodes[0].inputs[0]).not.toHaveProperty('isToolParam');
    expect(result.nodes[0].inputs[1]).not.toHaveProperty('isToolParam');
  });

  it('adds reference support to existing password inputs without changing their mode or value', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'plugin-input',
          flowNodeType: 'pluginInput',
          name: 'Plugin input',
          inputs: [
            {
              key: 'apiKey',
              label: 'API key',
              renderTypeList: [FlowNodeInputTypeEnum.password],
              selectedType: FlowNodeInputTypeEnum.password,
              value: { secret: 'ciphertext' }
            }
          ],
          outputs: []
        }
      ]
    });

    expect(result.nodes[0].inputs[0]).toMatchObject({
      renderTypeList: [FlowNodeInputTypeEnum.password, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.password,
      value: { secret: 'ciphertext' }
    });
    expect(migrateWorkflowToCurrent(result)).toEqual(result);
  });

  it('keeps node and input descriptions', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'chat-1',
          flowNodeType: 'chatNode',
          name: 'Chat',
          intro: 'Node intro',
          inputs: [
            {
              key: 'query',
              label: 'Query',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              toolDescription: 'Input description'
            }
          ],
          outputs: []
        }
      ]
    });

    expect(result.nodes[0]).toMatchObject({ intro: 'Node intro' });
    expect(result.nodes[0].inputs[0].toolDescription).toBe('Input description');
  });

  it('keeps legacy file inputs manual', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'plugin-input',
          flowNodeType: 'pluginInput',
          name: 'Plugin input',
          inputs: [
            {
              key: 'files',
              label: 'Files',
              renderTypeList: [FlowNodeInputTypeEnum.fileSelect, FlowNodeInputTypeEnum.reference],
              toolDescription: 'Legacy file input',
              isToolParam: true
            }
          ],
          outputs: []
        },
        {
          nodeId: 'http-tool',
          flowNodeType: 'httpRequest468',
          name: 'HTTP tool',
          inputs: [
            {
              key: 'files',
              label: 'Files',
              canEdit: true,
              toolDescription: 'Legacy file input',
              isToolParam: true,
              renderTypeList: [FlowNodeInputTypeEnum.fileSelect, FlowNodeInputTypeEnum.reference]
            }
          ],
          outputs: []
        }
      ]
    });

    expect(result.nodes.map((node) => node.inputs[0])).toEqual([
      expect.objectContaining({
        defaultToAgentGenerated: false,
        selectedType: FlowNodeInputTypeEnum.fileSelect
      }),
      expect.objectContaining({
        defaultToAgentGenerated: false,
        selectedType: FlowNodeInputTypeEnum.fileSelect
      })
    ]);
  });

  it('rejects V1 nodes before V2 schema parsing', async () => {
    expect(() =>
      migrateWorkflowToCurrent({
        nodes: [
          {
            moduleId: 'start-1',
            flowType: 'questionInput',
            name: 'Ignored',
            inputs: [],
            outputs: [
              {
                key: 'userChatInput',
                type: 'source',
                targets: [{ moduleId: 'answer-1', key: 'text' }]
              }
            ]
          },
          {
            moduleId: 'answer-1',
            flowType: 'answerNode',
            inputs: [{ key: 'text', type: 'target' }],
            outputs: []
          }
        ],
        edges: []
      })
    ).toThrow();
  });

  it('repairs deterministic V2 structural defects before schema parsing', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: null,
          flowNodeType: 'lafModule',
          name: null,
          version: 481,
          inputs: [
            {
              key: null,
              label: null,
              renderTypeList: ['FlowNodeInputTypeEnum.reference', 'removedType'],
              valueType: 'WorkflowIOValueTypeEnum.string',
              description: null
            }
          ],
          outputs: [{ key: null, id: null, label: null, type: 'removedType', valueType: 'bad' }]
        }
      ],
      edges: [{ source: 'legacy-0', target: 'next' }],
      chatConfig: { questionGuide: true }
    });

    expect(result).toMatchObject({
      nodes: [
        {
          nodeId: 'legacy-0',
          name: 'lafModule',
          flowNodeType: 'emptyNode',
          version: '481',
          inputs: [
            expect.objectContaining({
              key: 'inputs_0',
              label: 'inputs_0',
              renderTypeList: expect.arrayContaining([FlowNodeInputTypeEnum.reference]),
              valueType: 'string'
            })
          ],
          outputs: [
            expect.objectContaining({
              key: 'outputs_0',
              id: 'outputs_0',
              type: 'static',
              valueType: 'any'
            })
          ]
        }
      ],
      edges: [],
      chatConfig: { questionGuide: { open: true } }
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', []],
    ['invalid', ['removedType']]
  ])('falls back to reference for %s render types', async (_case, renderTypeList) => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'node-1',
          flowNodeType: 'pluginInput',
          name: 'Start',
          inputs: [
            {
              key: 'query',
              label: 'Query',
              ...(renderTypeList === undefined ? {} : { renderTypeList })
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect(result.nodes[0].inputs[0]).toMatchObject({
      renderTypeList: [FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.reference
    });
  });

  it('removes React Flow node ids from legacy persisted nodes', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          id: 'react-flow-node-id',
          nodeId: 'node-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [],
          outputs: []
        }
      ]
    } as any);

    expect(result.nodes[0]).not.toHaveProperty('id');
    expect(result.nodes[0].nodeId).toBe('node-1');
  });

  it('removes deprecated model input metadata and Mongo chat config ids', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'legacy-node',
          flowNodeType: 'removedNodeType',
          name: 'Legacy node',
          inputs: [
            {
              key: 'model',
              label: 'Model',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              llmModelType: 'chat'
            }
          ],
          outputs: []
        }
      ],
      chatConfig: {
        _id: 'legacy-mongo-subdocument-id'
      }
    });

    expect(result.nodes[0].flowNodeType).toBe('emptyNode');
    expect(result.nodes[0].inputs[0]).not.toHaveProperty('llmModelType');
    expect(result.chatConfig).not.toHaveProperty('_id');
  });

  it('maps empty variable value types and falls back to any for unknown variable types', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [],
      chatConfig: {
        variables: [
          {
            key: 'query',
            label: 'Query',
            description: '',
            type: VariableInputEnum.textarea,
            valueType: null
          },
          {
            key: 'count',
            label: 'Count',
            description: '',
            type: VariableInputEnum.numberInput
          },
          {
            key: 'unknown',
            label: 'Unknown',
            description: '',
            type: 'removed-input-type'
          }
        ]
      }
    });

    expect(result.chatConfig.variables).toMatchObject([
      { type: VariableInputEnum.textarea, valueType: WorkflowIOValueTypeEnum.string },
      { type: VariableInputEnum.numberInput, valueType: WorkflowIOValueTypeEnum.number },
      { type: VariableInputEnum.input, valueType: WorkflowIOValueTypeEnum.any }
    ]);
  });

  it('adds an empty config to available Agent tools missing config', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [{ id: 'tool-1', inputs: [{ key: 'query', mode: 'manual' }] }]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect((result.nodes[0].inputs[0].value as any)[0]).toMatchObject({ config: {} });
  });

  it('migrates legacy Agent tool config values into input modes', async () => {
    const config = {
      text: 'value',
      zero: 0,
      falseValue: false,
      trueValue: true,
      array: ['value'],
      object: { value: 'value' },
      emptyText: '',
      emptyArray: [],
      emptyObject: {},
      nullValue: null,
      undefinedValue: undefined
    };
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [{ id: 'tool-1', config }]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    const tool = (result.nodes[0].inputs[0].value as any)[0];

    expect(tool.inputs).toEqual([
      { key: 'text', mode: 'manual' },
      { key: 'zero', mode: 'manual' },
      { key: 'falseValue', mode: 'manual' },
      { key: 'trueValue', mode: 'manual' },
      { key: 'array', mode: 'manual' },
      { key: 'object', mode: 'manual' },
      { key: 'emptyText', mode: 'agentGenerated' },
      { key: 'emptyArray', mode: 'agentGenerated' },
      { key: 'emptyObject', mode: 'agentGenerated' },
      { key: 'nullValue', mode: 'agentGenerated' },
      { key: 'undefinedValue', mode: 'agentGenerated' }
    ]);
    expect(tool.config).toEqual(config);
  });

  it('keeps explicit Agent tool input modes unchanged', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'tool-1',
                  inputs: [
                    { key: 'manualValue', mode: 'manual' },
                    { key: 'generatedValue', mode: 'agentGenerated' }
                  ],
                  config: {
                    manualValue: '',
                    generatedValue: 'saved value'
                  }
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect((result.nodes[0].inputs[0].value as any)[0]).toMatchObject({
      inputs: [
        { key: 'manualValue', mode: 'manual' },
        { key: 'generatedValue', mode: 'agentGenerated' }
      ],
      config: {
        manualValue: '',
        generatedValue: 'saved value'
      }
    });
  });

  it('normalizes registered tool, plugin, and variable storage defects', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'tool-set',
          flowNodeType: 'toolSet',
          name: 'Tool Set',
          inputs: [
            {
              key: 'system_input_config',
              label: 'Config',
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              inputList: [
                { key: 'secret', label: 'Secret', inputType: 'secret', value: 'raw-secret' }
              ]
            }
          ],
          outputs: [],
          pluginData: { status: 1, name: null },
          toolConfig: {
            systemToolSet: {
              toolId: 'system-tools',
              toolList: [{ key: 'search' }, { name: 'read' }]
            },
            httpToolSet: { toolList: [], customHeaders: false }
          }
        }
      ],
      chatConfig: {
        variables: [
          {
            key: 'topic',
            label: 'Topic',
            type: 'string',
            maxLength: -1,
            enums: '[{"value":"a"}]'
          }
        ]
      }
    });

    const node = result.nodes[0];
    expect(node.pluginData).toMatchObject({ status: 'Normal' });
    expect(node.pluginData).not.toHaveProperty('name');
    expect(node.toolConfig?.systemToolSet?.toolList).toEqual([
      expect.objectContaining({ toolId: 'search', name: 'search', description: '' }),
      expect.objectContaining({ toolId: 'read', name: 'read', description: '' })
    ]);
    expect(node.toolConfig?.httpToolSet).not.toHaveProperty('customHeaders');
    expect(node.inputs[0].inputList?.[0]).toMatchObject({ value: { value: 'raw-secret' } });
    expect(result.chatConfig.variables).toEqual([
      expect.objectContaining({
        type: 'input',
        description: '',
        enums: [{ value: 'a', label: 'a' }]
      })
    ]);
    expect(result.chatConfig.variables?.[0]).not.toHaveProperty('maxLength');
  });

  it('accepts only migration-private system and plugin config node values', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'legacy-system',
          flowNodeType: 'userGuide',
          name: 'System config',
          inputs: [
            {
              key: NodeInputKeyEnum.welcomeText,
              label: 'Welcome',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: 'Legacy welcome'
            }
          ],
          outputs: []
        },
        {
          nodeId: 'legacy-plugin',
          flowNodeType: 'pluginConfig',
          name: 'Plugin config',
          inputs: [
            {
              key: NodeInputKeyEnum.instruction,
              label: 'Instruction',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: 'Legacy instruction'
            }
          ],
          outputs: []
        }
      ],
      edges: [
        {
          source: 'legacy-system',
          sourceHandle: 'legacy-system-source-right',
          target: 'legacy-plugin',
          targetHandle: 'legacy-plugin-target-left'
        }
      ]
    });

    expect(result).toMatchObject({
      nodes: [],
      edges: [],
      chatConfig: {
        welcomeText: 'Legacy welcome',
        instruction: 'Legacy instruction'
      }
    });
  });

  it('moves every legacy system setting once while preserving explicit current values', async () => {
    const nodes = [
      {
        nodeId: 'legacy-system',
        flowNodeType: 'userGuide',
        name: 'System config',
        inputs: [
          [NodeInputKeyEnum.welcomeText, 'Legacy welcome'],
          [NodeInputKeyEnum.welcomeQuestions, ['Legacy question']],
          [NodeInputKeyEnum.variables, [{ key: 'legacy', label: 'Legacy', type: 'input' }]],
          [NodeInputKeyEnum.questionGuide, true],
          [NodeInputKeyEnum.tts, { type: 'web' }],
          [NodeInputKeyEnum.whisper, { open: true, autoSend: true, autoTTSResponse: false }],
          [
            NodeInputKeyEnum.scheduleTrigger,
            { cronString: '0 0 * * *', timezone: 'UTC', defaultPrompt: 'Run' }
          ],
          [NodeInputKeyEnum.chatInputGuide, { open: true, customUrl: 'https://example.com' }],
          [NodeInputKeyEnum.autoExecute, { open: true, defaultPrompt: 'Run automatically' }],
          [NodeInputKeyEnum.entryPoints, [{ id: 'knowledge', name: 'Knowledge Q&A' }]],
          [NodeInputKeyEnum.instruction, 'Legacy instruction']
        ].map(([key, value]) => ({
          key,
          label: key,
          value,
          renderTypeList: [FlowNodeInputTypeEnum.hidden]
        })),
        outputs: []
      }
    ];
    const chatConfig = {
      welcomeConfig: { welcomeText: '', welcomeQuestions: [] },
      variables: [],
      questionGuide: { open: false },
      instruction: ''
    };

    const first = await migrateWorkflowToCurrent({ nodes, chatConfig });

    expect(first).toMatchObject({
      nodes: [],
      chatConfig: {
        welcomeText: '',
        welcomeConfig: { welcomeText: '', welcomeQuestions: [] },
        variables: [],
        questionGuide: { open: false },
        ttsConfig: { type: 'web' },
        whisperConfig: { open: true, autoSend: true, autoTTSResponse: false },
        scheduledTriggerConfig: { cronString: '0 0 * * *', timezone: 'UTC', defaultPrompt: 'Run' },
        chatInputGuide: { open: true, customUrl: 'https://example.com' },
        autoExecute: { open: true, defaultPrompt: 'Run automatically' },
        entryPoints: [{ id: 'knowledge', name: 'Knowledge Q&A' }],
        instruction: ''
      }
    });
    expect(await migrateWorkflowToCurrent(first)).toEqual(first);
    expect(nodes[0].flowNodeType).toBe('userGuide');
    expect(chatConfig).toEqual({
      welcomeConfig: { welcomeText: '', welcomeQuestions: [] },
      variables: [],
      questionGuide: { open: false },
      instruction: ''
    });
  });

  it('derives selectedType and drops the legacy index', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'node-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [inputWithLegacyIndex],
          outputs: []
        }
      ]
    } as any);
    const [input] = result.nodes[0].inputs;
    expect(input.selectedType).toBe(FlowNodeInputTypeEnum.reference);
    expect(input).not.toHaveProperty('selectedTypeIndex');
  });

  it('adds reference fallback to agent-capable legacy inputs', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'node-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [{ key: 'query', label: 'Query', selectedTypeIndex: 0 }],
          outputs: []
        }
      ]
    } as any);
    const [input] = result.nodes[0].inputs;
    expect(input.renderTypeList).toEqual([
      FlowNodeInputTypeEnum.agentGenerated,
      FlowNodeInputTypeEnum.reference
    ]);
    expect(input.selectedType).toBe(FlowNodeInputTypeEnum.reference);
    expect(input).not.toHaveProperty('selectedTypeIndex');
  });

  it('keeps explicit selectedType and falsy values', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'node-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [
            {
              ...inputWithLegacyIndex,
              selectedType: FlowNodeInputTypeEnum.input,
              value: false,
              valueDesc: '',
              selectedTypeIndex: 1
            }
          ],
          outputs: []
        }
      ]
    } as any);
    const [input] = result.nodes[0].inputs;
    expect(input.selectedType).toBe(FlowNodeInputTypeEnum.input);
    expect(input.value).toBe(false);
    expect(input.valueDesc).toBe('');
  });

  it('drops historical null input fields before schema parsing', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'tool-set',
          flowNodeType: 'toolSet',
          name: 'Tool Set',
          inputs: [
            {
              key: 'system_input_config',
              label: 'Config',
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              selectedType: null,
              inputList: [
                {
                  key: 'secret',
                  label: 'Secret',
                  inputType: 'secret',
                  value: null
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    const input = result.nodes[0].inputs[0];
    expect(input.selectedType).toBe(FlowNodeInputTypeEnum.reference);
    expect(input.inputList?.[0]).not.toHaveProperty('value');
  });

  it('trusts canonical Agent tool key and mode values', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'tool-1',
                  inputs: [
                    { key: 'query', mode: 'agentGenerated' },
                    { key: 'fixed', mode: 'manual' }
                  ],
                  config: { fixed: 'saved value' }
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect((result.nodes[0].inputs[0].value as any)[0]).toEqual({
      id: 'tool-1',
      inputs: [
        { key: 'query', mode: 'agentGenerated' },
        { key: 'fixed', mode: 'manual' }
      ],
      config: { fixed: 'saved value' }
    });
  });

  it('normalizes full NodeIO tool input snapshots into canonical key/mode', async () => {
    // fork 前端会把 getPreviewNode 的完整 NodeIO 快照写进 agent_selectedTools.value，
    // migration 边界必须把它投影成 { key, mode }，并把固定值搬进 config。
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'tool-1',
                  pluginId: 'tool-1',
                  name: 'Nested chat agent',
                  flowNodeType: 'appModule',
                  inputs: [
                    {
                      key: NodeInputKeyEnum.forbidStream,
                      label: 'Forbid stream',
                      renderTypeList: [FlowNodeInputTypeEnum.switch],
                      valueType: WorkflowIOValueTypeEnum.boolean,
                      selectedType: FlowNodeInputTypeEnum.switch,
                      canAgentGenerated: false,
                      value: false
                    },
                    {
                      key: NodeInputKeyEnum.userChatInput,
                      label: 'User question',
                      renderTypeList: [
                        FlowNodeInputTypeEnum.agentGenerated,
                        FlowNodeInputTypeEnum.reference,
                        FlowNodeInputTypeEnum.textarea
                      ],
                      valueType: WorkflowIOValueTypeEnum.string,
                      selectedType: FlowNodeInputTypeEnum.agentGenerated,
                      defaultToAgentGenerated: true,
                      toolDescription: 'user question',
                      required: true
                    }
                  ],
                  config: {}
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect((result.nodes[0].inputs[0].value as any)[0]).toEqual({
      id: 'tool-1',
      name: 'Nested chat agent',
      inputs: [
        { key: NodeInputKeyEnum.forbidStream, mode: 'manual' },
        { key: NodeInputKeyEnum.userChatInput, mode: 'agentGenerated' }
      ],
      // 固定值从 input.value 搬进 config，NodeIO 其余字段全部丢弃。
      config: { [NodeInputKeyEnum.forbidStream]: false }
    });
  });

  it('moves fixed NodeIO values into config and keeps canonical data idempotent', async () => {
    const legacyWorkflow = {
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'tool-1',
                  inputs: [
                    {
                      key: 'query',
                      renderTypeList: [FlowNodeInputTypeEnum.input],
                      selectedType: FlowNodeInputTypeEnum.input,
                      valueType: WorkflowIOValueTypeEnum.string,
                      value: 'fixed value'
                    },
                    {
                      key: 'dynamic',
                      renderTypeList: [
                        FlowNodeInputTypeEnum.agentGenerated,
                        FlowNodeInputTypeEnum.textarea
                      ],
                      selectedType: FlowNodeInputTypeEnum.agentGenerated,
                      valueType: WorkflowIOValueTypeEnum.string
                    }
                  ],
                  // 已有 config 优先，不被 NodeIO 的同名字段覆盖。
                  config: { query: 'saved config value' }
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    };

    const first = await migrateWorkflowToCurrent(legacyWorkflow as any);
    expect((first.nodes[0].inputs[0].value as any)[0]).toEqual({
      id: 'tool-1',
      inputs: [
        { key: 'query', mode: 'manual' },
        { key: 'dynamic', mode: 'agentGenerated' }
      ],
      config: { query: 'saved config value' }
    });

    // 幂等：canonical 再跑一遍结果不变。
    const second = await migrateWorkflowToCurrent(first as any);
    expect(second).toEqual(first);
    expect(migrateWorkflowToCurrent(second as any)).toEqual(second);
  });

  it('repairs invalid NodeIO mode strings instead of rejecting the workflow', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'tool-1',
                  inputs: [
                    // 脏 mode：旧前端把 selectedType 原样写进 mode。
                    {
                      key: 'query',
                      mode: FlowNodeInputTypeEnum.input,
                      renderTypeList: [
                        FlowNodeInputTypeEnum.agentGenerated,
                        FlowNodeInputTypeEnum.input
                      ],
                      selectedType: FlowNodeInputTypeEnum.input,
                      value: 'hello'
                    },
                    {
                      key: 'userChatInput',
                      mode: 0,
                      renderTypeList: [
                        FlowNodeInputTypeEnum.agentGenerated,
                        FlowNodeInputTypeEnum.textarea
                      ],
                      selectedType: FlowNodeInputTypeEnum.agentGenerated
                    }
                  ],
                  config: {}
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect((result.nodes[0].inputs[0].value as any)[0]).toEqual({
      id: 'tool-1',
      inputs: [
        { key: 'query', mode: 'manual' },
        { key: 'userChatInput', mode: 'agentGenerated' }
      ],
      config: { query: 'hello' }
    });
  });

  it('restores legacy toolDescription defaults for tool nodes', async () => {
    const [input] = (
      await migrateWorkflowToCurrent({
        nodes: [
          {
            nodeId: 'tool-1',
            flowNodeType: 'pluginModule',
            pluginId: 'commercial-test-tool',
            name: 'Tool',
            inputs: [
              {
                key: 'query',
                label: 'Query',
                toolDescription: 'Query from user',
                renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
                selectedTypeIndex: 0
              }
            ],
            outputs: []
          }
        ],
        edges: [
          {
            source: 'agent-1',
            target: 'tool-1',
            sourceHandle: '',
            targetHandle: 'selectedTools'
          }
        ]
      } as any)
    ).nodes[0].inputs;

    expect(input).toMatchObject({
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.input,
        FlowNodeInputTypeEnum.reference
      ]
    });
  });

  it('restores legacy HTTP tool input default mode', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'http-tool',
          flowNodeType: 'httpRequest468',
          name: 'HTTP tool',
          inputs: [
            {
              key: 'query',
              label: 'Query',
              canEdit: true,
              toolDescription: 'Query from user',
              renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
            }
          ],
          outputs: []
        }
      ]
    } as any);
    const [input] = result.nodes[0].inputs;

    expect(input.defaultToAgentGenerated).toBe(true);
  });

  it('migrates every 4.15 tool parameter to Agent generation', async () => {
    const [agentGeneratedInput, referenceInput] = (
      await migrateWorkflowToCurrent({
        nodes: [
          {
            nodeId: 'tool-params',
            flowNodeType: 'toolParams',
            name: 'Custom tool variables',
            inputs: [
              {
                valueType: WorkflowIOValueTypeEnum.string,
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                key: 'aaa',
                label: 'aaa',
                toolDescription: 'aaaaa',
                required: true,
                canEdit: true,
                customInputConfig: {
                  selectValueTypeList: [WorkflowIOValueTypeEnum.string],
                  showDescription: true
                },
                enum: ''
              },
              {
                valueType: WorkflowIOValueTypeEnum.string,
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                selectedType: FlowNodeInputTypeEnum.reference,
                value: ['source-node', 'output'],
                key: 'reference',
                label: 'reference',
                toolDescription: 'Linked value',
                required: true,
                canEdit: true,
                customInputConfig: {
                  selectValueTypeList: [WorkflowIOValueTypeEnum.string],
                  showDescription: true
                }
              }
            ],
            outputs: []
          }
        ]
      } as any)
    ).nodes[0].inputs;

    expect(agentGeneratedInput).toMatchObject({
      defaultToAgentGenerated: true,
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      renderTypeList: [FlowNodeInputTypeEnum.agentGenerated, FlowNodeInputTypeEnum.reference]
    });
    expect(referenceInput).toMatchObject({
      defaultToAgentGenerated: true,
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    });
  });

  it('moves a legacy MCP ToolSet input into toolConfig', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'tool-set-1',
          flowNodeType: 'toolSet',
          pluginId: 'mcp-app-1',
          name: 'MCP tools',
          inputs: [
            {
              key: 'toolSetConfig',
              label: 'Tool set config',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: {
                url: 'https://mcp.example.com',
                toolList: [
                  {
                    name: 'search',
                    description: 'Search documents'
                  }
                ]
              }
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect(result.nodes[0]).toMatchObject({
      inputs: [],
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          toolList: [{ name: 'search', description: 'Search documents' }]
        }
      }
    });
  });

  it('moves legacy if/else edge handles to stable branch ids', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'if-1',
          flowNodeType: 'ifElseNode',
          name: 'Condition',
          inputs: [
            {
              key: NodeInputKeyEnum.ifElseList,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: [
                { branchId: 'branch-a', condition: 'AND', list: [] },
                { condition: 'AND', list: [] }
              ]
            }
          ],
          outputs: []
        },
        {
          nodeId: 'next-1',
          flowNodeType: 'workflowStart',
          name: 'Next',
          inputs: [],
          outputs: []
        }
      ],
      edges: [
        {
          source: 'if-1',
          sourceHandle: 'if-1-source-IF',
          target: 'next-1',
          targetHandle: 'next-1-target-left'
        }
      ]
    } as any);

    const ifElseList = result.nodes[0].inputs[0].value as any[];
    expect(ifElseList.map(({ branchId }) => branchId)).toEqual(['branch-a', 'ELSE IF 1']);
    expect(result.edges[0].sourceHandle).toBe('if-1-source-branch-a');
  });

  it('adds canonical catchError and an error edge for legacy code nodes', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'code-1',
          flowNodeType: 'code',
          name: 'Code',
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'next-1',
          flowNodeType: 'workflowStart',
          name: 'Next',
          inputs: [],
          outputs: []
        }
      ],
      edges: [
        {
          source: 'code-1',
          sourceHandle: 'code-1-source-right',
          target: 'next-1',
          targetHandle: 'next-1-target-left'
        }
      ]
    } as any);

    expect(result.nodes[0].catchError).toBe(true);
    expect(result.edges).toContainEqual(
      expect.objectContaining({ sourceHandle: 'code-1-source_catch-right' })
    );
  });

  it('keeps existing normal and catch edges unchanged for current catchError nodes', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'code-1',
          flowNodeType: 'code',
          name: 'Code',
          catchError: true,
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'normal-1',
          flowNodeType: 'workflowStart',
          name: 'Normal',
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'error-1',
          flowNodeType: 'workflowStart',
          name: 'Error',
          inputs: [],
          outputs: []
        }
      ],
      edges: [
        {
          source: 'code-1',
          sourceHandle: 'code-1-source-right',
          target: 'normal-1',
          targetHandle: 'normal-1-target-left'
        },
        {
          source: 'code-1',
          sourceHandle: 'code-1-source_catch-right',
          target: 'error-1',
          targetHandle: 'error-1-target-left'
        }
      ]
    } as any);

    expect(result.edges).toHaveLength(2);
    expect(result.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceHandle: 'code-1-source-right',
          target: 'normal-1'
        }),
        expect.objectContaining({
          sourceHandle: 'code-1-source_catch-right',
          target: 'error-1'
        })
      ])
    );
  });

  it('keeps canonical config and removes historical recovery fields', async () => {
    const result = await migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'tool-1',
                  config: {},
                  legacyRecoveryFlag: true,
                  legacyRecoveryInputs: [{ key: 'query', mode: 'manual' }],
                  inputs: [{ key: 'query', mode: 'manual' }]
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    } as any);
    const tool = (result.nodes[0].inputs[0].value as any)[0];

    expect(tool).toMatchObject({ id: 'tool-1', inputs: [{ key: 'query', mode: 'manual' }] });
    expect(tool).not.toHaveProperty('legacyRecoveryFlag');
    expect(tool).not.toHaveProperty('legacyRecoveryInputs');
  });

  it('is idempotent for workflow data', async () => {
    const input = {
      nodes: [
        {
          nodeId: 'node-1',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [inputWithLegacyIndex],
          outputs: []
        }
      ],
      edges: []
    } as any;
    const first = await migrateWorkflowToCurrent(input);
    expect(await migrateWorkflowToCurrent(first as any)).toEqual(first);
  });

  it('does not change an already canonical Agent resource selection', async () => {
    const input = {
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool, FlowNodeInputTypeEnum.reference],
              selectedType: FlowNodeInputTypeEnum.reference,
              value: ['source-node', 'tools']
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {}
    };

    // canonical 会补上根级 referenceSnapshots 默认值，其余字段保持不变
    expect(await migrateWorkflowToCurrent(input as any)).toEqual({
      ...input,
      referenceSnapshots: []
    });
  });

  it('preserves name and avatar on selectedTools during canonical migration', async () => {
    const input = {
      nodes: [
        {
          nodeId: 'agent-1',
          flowNodeType: 'agent',
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Selected tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              selectedType: FlowNodeInputTypeEnum.selectTool,
              value: [
                {
                  id: 'tool-1',
                  name: 'My Tool Name',
                  avatar: 'core/workflow/template/tool',
                  config: {},
                  inputs: []
                }
              ]
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {}
    };

    const result = await migrateWorkflowToCurrent(input as any);
    const selectedToolsValue = (result.nodes[0].inputs[0] as any).value;
    expect(selectedToolsValue[0].name).toBe('My Tool Name');
    expect(selectedToolsValue[0].avatar).toBe('core/workflow/template/tool');
  });

  it('migrates legacy secret pairs before canonical workflow validation', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'start',
          flowNodeType: 'workflowStart',
          name: 'Start',
          inputs: [
            {
              key: NodeInputKeyEnum.systemInputConfig,
              label: 'Config',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              inputList: [
                {
                  key: 'plain',
                  label: 'Plain',
                  inputType: 'secret',
                  value: { value: 'plain', secret: 'legacy-cipher' }
                },
                {
                  key: 'cipher',
                  label: 'Cipher',
                  inputType: 'secret',
                  value: { value: '', secret: 'cipher' }
                },
                {
                  key: 'ref',
                  label: 'Reference',
                  inputType: 'secret',
                  value: { ref: ['node-1', 'token'] }
                }
              ]
            }
          ],
          outputs: []
        }
      ]
    } as any);

    expect(result.nodes[0].inputs[0].inputList).toEqual([
      expect.objectContaining({ value: { value: 'plain' } }),
      expect.objectContaining({ value: { secret: 'cipher' } }),
      expect.objectContaining({ value: { ref: ['node-1', 'token'] } })
    ]);
    expect(migrateWorkflowToCurrent(result as any)).toEqual(result);
  });

  describe('isLegacyV1Workflow', () => {
    it('identifies V1 workflow when node has moduleId and no valid nodeId', () => {
      expect(isLegacyV1Workflow([{ moduleId: 'userGuide', flowType: 'userGuide' }])).toBe(true);
    });

    it('does not identify V2 workflow as V1 when node has valid nodeId even if moduleId exists', () => {
      expect(
        isLegacyV1Workflow([{ nodeId: 'node-1', moduleId: 'userGuide', flowNodeType: 'userGuide' }])
      ).toBe(false);
    });

    it('does not identify damaged V2 node without moduleId as V1 to avoid false deletions', () => {
      expect(isLegacyV1Workflow([{ flowNodeType: 'chatNode', name: 'Damaged V2 Node' }])).toBe(
        false
      );
    });

    it('does not identify standard V2 workflow as V1', () => {
      expect(
        isLegacyV1Workflow([
          { nodeId: 'node-1', flowNodeType: 'chatNode' },
          { nodeId: 'node-2', flowNodeType: 'datasetSearchNode' }
        ])
      ).toBe(false);
    });
  });

  describe('normalizeAgentToolInputs', () => {
    const explicitTypes = [FlowNodeInputTypeEnum.agentGenerated, FlowNodeInputTypeEnum.input];

    it('keeps an explicit manual selection when config already holds the saved value', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [
          { key: 'query', renderTypeList: explicitTypes, selectedType: FlowNodeInputTypeEnum.input }
        ],
        rawConfig: { query: 'saved value' }
      });

      expect(result.inputs).toEqual([{ key: 'query', mode: 'manual' }]);
      expect(result.config).toEqual({ query: 'saved value' });
    });

    it('keeps an explicit manual selection with an empty value and carries it into config', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [
          {
            key: 'query',
            renderTypeList: explicitTypes,
            selectedType: FlowNodeInputTypeEnum.input,
            value: ''
          }
        ],
        rawConfig: {}
      });

      expect(result.inputs).toEqual([{ key: 'query', mode: 'manual' }]);
      expect(result.config).toEqual({ query: '' });
    });

    it('treats an explicit agentGenerated selection as model generated', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [
          {
            key: 'query',
            renderTypeList: explicitTypes,
            selectedType: FlowNodeInputTypeEnum.agentGenerated,
            value: 'ignored for mode'
          }
        ],
        rawConfig: {}
      });

      expect(result.inputs).toEqual([{ key: 'query', mode: 'agentGenerated' }]);
      expect(result.config).toEqual({});
    });

    it('falls back to the saved config only when the snapshot has no source type', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [{ key: 'query' }],
        rawConfig: { query: 'from config' }
      });

      expect(result.inputs).toEqual([{ key: 'query', mode: 'manual' }]);
      expect(result.config).toEqual({ query: 'from config' });
    });

    it('narrows unknown NodeIO fields instead of trusting dirty values', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [
          {
            key: 'query',
            mode: 'bogus',
            renderTypeList: ['not-a-type', FlowNodeInputTypeEnum.input],
            selectedType: 'nope'
          }
        ],
        rawConfig: {}
      });

      expect(result.inputs).toEqual([{ key: 'query', mode: 'manual' }]);
    });

    it('is idempotent for canonical input', () => {
      const first = normalizeAgentToolInputs({
        rawInputs: [{ key: 'query', mode: 'manual' }],
        rawConfig: { query: '' }
      });
      const second = normalizeAgentToolInputs({ rawInputs: first.inputs, rawConfig: first.config });

      expect(second).toEqual(first);
    });
  });

  describe('normalizeAgentToolInputs null config fallback', () => {
    it('falls back to the legacy input value when config[key] is null', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [{ key: 'query', value: 'saved fixed value' }],
        rawConfig: { query: null }
      });

      expect(result.inputs).toEqual([{ key: 'query', mode: 'manual' }]);
      expect(result.config).toEqual({ query: 'saved fixed value' });
    });

    it('keeps the empty-config baseline for the same input', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [{ key: 'query', value: 'saved fixed value' }],
        rawConfig: {}
      });

      expect(result.inputs).toEqual([{ key: 'query', mode: 'manual' }]);
      expect(result.config).toEqual({ query: 'saved fixed value' });
    });
  });

  describe('normalizeAgentToolInputs own-property semantics', () => {
    it('carries a fixed value for a param named toString even though Object.prototype has one', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [{ key: 'toString', value: 'saved fixed value' }],
        rawConfig: {}
      });

      expect(result.inputs).toEqual([{ key: 'toString', mode: 'manual' }]);
      expect(Object.hasOwn(result.config, 'toString')).toBe(true);
      expect(result.config.toString).toBe('saved fixed value');
    });

    it('does not treat the inherited toString as a saved config value', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [{ key: 'toString' }],
        rawConfig: {}
      });

      // 没有来源信息、也没有自有配置值 => 视为模型生成，而不是“已配置”。
      expect(result.inputs).toEqual([{ key: 'toString', mode: 'agentGenerated' }]);
    });

    it('keeps an explicitly stored own toString value untouched', () => {
      const result = normalizeAgentToolInputs({
        rawInputs: [{ key: 'toString', value: 'legacy value' }],
        rawConfig: { toString: 'saved fixed value' }
      });

      expect(result.config.toString).toBe('saved fixed value');
    });
  });
});
