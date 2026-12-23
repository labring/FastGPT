import { describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import { buildAgentExportWorkflow } from '@/pageComponents/app/detail/Edit/ChatAgent/export';

vi.mock('@/pageComponents/app/detail/Edit/SimpleApp/utils', () => ({
  form2AppWorkflow: vi.fn((data) => ({
    nodes: [
      {
        flowNodeType: 'workflowStart',
        formData: data
      }
    ],
    edges: [],
    chatConfig: data.chatConfig
  }))
}));

const {
  normalizeSimpleImportForm,
  parseAppImportConfig,
  parseDashboardImportConfig,
  parseWorkflowImportConfig,
  resolveImportAppType,
  resolveTemplateCreateWorkflow,
  isDashboardImportAppTypeAllowed
} = await import('@/pageComponents/dashboard/agent/utils/appTemplateParse');

const t = (key: string) => key;

const createSimpleConfig = (extra: Record<string, unknown> = {}) => ({
  aiSettings: {
    model: 'gpt-4o',
    isResponseAnswerText: true,
    maxHistories: 6
  },
  dataset: {
    datasets: [],
    similarity: 0.4,
    limit: 3000,
    searchMode: DatasetSearchModeEnum.embedding,
    usingReRank: true,
    rerankModel: '',
    rerankWeight: 0.5,
    datasetSearchUsingExtensionQuery: true,
    datasetSearchExtensionBg: ''
  },
  selectedTools: [],
  selectedAgentSkills: [],
  chatConfig: {},
  ...extra
});

const createWorkflowNode = (flowNodeType: string, nodeId = flowNodeType) => ({
  nodeId,
  name: flowNodeType,
  flowNodeType,
  inputs: [],
  outputs: []
});

const createAgentV2Config = (inputs: FlowNodeInputItemType[] = []) => {
  const { nodes, edges, chatConfig } = buildAgentExportWorkflow({
    appForm: getDefaultAppForm(),
    filterSensitiveInfo: false,
    t
  });
  const [start, agent] = nodes;
  return {
    type: AppTypeEnum.chatAgent,
    chatConfig,
    edges,
    nodes: [
      start,
      {
        ...agent,
        inputs: [
          ...agent.inputs.filter((item) => !inputs.some(({ key }) => key === item.key)),
          ...inputs
        ]
      }
    ]
  };
};

describe('normalizeSimpleImportForm', () => {
  it('should fill missing simple form arrays and default fields', () => {
    const result = normalizeSimpleImportForm({
      aiSettings: {
        model: 'gpt-4o',
        isResponseAnswerText: true,
        maxHistories: 3
      },
      dataset: {
        datasets: []
      },
      chatConfig: {}
    });

    expect(result.selectedTools).toEqual([]);
    expect(result.selectedAgentSkills).toEqual([]);
    expect(result.dataset.limit).toBe(3000);
    expect(result.dataset.searchMode).toBe(DatasetSearchModeEnum.embedding);
  });

  it('normalizes unknown aiChatReasoningEffort to undefined while preserving valid levels and null', () => {
    const valid = normalizeSimpleImportForm(
      createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatReasoningEffort: 'high'
        }
      })
    );
    expect(valid.aiSettings.aiChatReasoningEffort).toBe('high');

    const explicitDefault = normalizeSimpleImportForm(
      createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatReasoningEffort: null
        }
      })
    );
    expect(explicitDefault.aiSettings.aiChatReasoningEffort).toBeNull();

    const unknown = normalizeSimpleImportForm(
      createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatReasoningEffort: 'max'
        }
      })
    );
    expect(unknown.aiSettings.aiChatReasoningEffort).toBeUndefined();
    expect(unknown.aiSettings).not.toHaveProperty('rawAiChatReasoningEffort');

    const forgedInternalField = normalizeSimpleImportForm(
      createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          rawAiChatReasoningEffort: 123,
          rawQuoteInputs: [{ key: 'quotePrompt', value: 'forged' }]
        }
      })
    );
    expect(forgedInternalField.aiSettings).not.toHaveProperty('rawQuoteInputs');
    expect(forgedInternalField.aiSettings.aiChatReasoningEffort).toBeUndefined();
    expect(forgedInternalField.aiSettings).not.toHaveProperty('rawAiChatReasoningEffort');
  });

  it('strips forged rawAiChatReasoningEffort on external dashboard simple JSON import', async () => {
    const imported = await parseDashboardImportConfig({
      config: createSimpleConfig({
        type: AppTypeEnum.simple,
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          rawAiChatReasoningEffort: 123
        }
      }),
      scene: 'agent',
      t
    });

    expect(imported.workflow.nodes[0]).toMatchObject({
      formData: {
        aiSettings: {
          model: 'gpt-4o'
        }
      }
    });
    expect(imported.workflow.nodes[0]).not.toMatchObject({
      formData: {
        aiSettings: {
          aiChatReasoningEffort: expect.anything()
        }
      }
    });
    expect(imported.workflow.nodes[0]).not.toMatchObject({
      formData: {
        aiSettings: {
          rawAiChatReasoningEffort: expect.anything()
        }
      }
    });
  });

  it('allows simple template creation when template contains future unknown or explicit null reasoningEffort', () => {
    const unknownWorkflow = resolveTemplateCreateWorkflow({
      type: AppTypeEnum.simple,
      workflow: createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatReasoningEffort: 'max'
        }
      }),
      t
    });

    expect(unknownWorkflow).toMatchObject({
      nodes: [
        {
          flowNodeType: 'workflowStart',
          formData: {
            aiSettings: {
              model: 'gpt-4o',
              aiChatReasoningEffort: undefined
            }
          }
        }
      ]
    });

    const explicitNullWorkflow = resolveTemplateCreateWorkflow({
      type: AppTypeEnum.simple,
      workflow: createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatReasoningEffort: null
        }
      }),
      t
    });

    expect(explicitNullWorkflow).toMatchObject({
      nodes: [
        {
          flowNodeType: 'workflowStart',
          formData: {
            aiSettings: {
              model: 'gpt-4o',
              aiChatReasoningEffort: null
            }
          }
        }
      ]
    });
  });

  it('preserves legacy tool input fields for server migration', () => {
    const result = normalizeSimpleImportForm(
      createSimpleConfig({
        selectedTools: [
          {
            inputs: [
              {
                key: 'query',
                label: 'Query',
                renderTypeList: ['input', 'reference'],
                selectedTypeIndex: 1,
                isToolParam: true
              }
            ]
          }
        ]
      })
    );

    expect((result.selectedTools[0] as any).inputs[0]).toMatchObject({
      selectedTypeIndex: 1,
      isToolParam: true
    });
  });

  it('preserves valid aiChatQuoteRole and strips invalid or missing values during normalization', () => {
    const validSystem = normalizeSimpleImportForm(
      createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatQuoteRole: 'system'
        }
      })
    );
    expect(validSystem.aiSettings.aiChatQuoteRole).toBe('system');

    const omitted = normalizeSimpleImportForm(createSimpleConfig());
    expect(omitted.aiSettings.aiChatQuoteRole).toBeUndefined();

    const invalidEmpty = normalizeSimpleImportForm(
      createSimpleConfig({
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatQuoteRole: ''
        }
      })
    );
    expect(invalidEmpty.aiSettings.aiChatQuoteRole).toBeUndefined();
  });
});

describe('resolveImportAppType', () => {
  it('should prefer supported top-level type from new JSON', () => {
    expect(
      resolveImportAppType({
        type: AppTypeEnum.workflow,
        nodes: [{ flowNodeType: 'pluginInput' }]
      })
    ).toBe(AppTypeEnum.workflow);
  });

  it('recognizes chatAgent only with an explicit type and rejects unknown explicit types', () => {
    const { type, ...graph } = createAgentV2Config();
    expect(resolveImportAppType({ ...graph, type })).toBe(AppTypeEnum.chatAgent);
    expect(resolveImportAppType(graph)).toBe(AppTypeEnum.workflow);
    expect(resolveImportAppType({ type: 'workflow' })).toBe('');
  });

  it('should support legacy workflowTool type alias', () => {
    expect(resolveImportAppType({ type: 'workflowTool' })).toBe(AppTypeEnum.workflowTool);
  });

  it('should fall back to old JSON structure detection when type is missing', () => {
    expect(resolveImportAppType(createSimpleConfig())).toBe(AppTypeEnum.simple);
    expect(
      resolveImportAppType({
        nodes: [{ flowNodeType: 'workflowStart' }],
        edges: []
      })
    ).toBe(AppTypeEnum.workflow);
    expect(
      resolveImportAppType({
        nodes: [{ flowNodeType: 'pluginInput' }],
        edges: []
      })
    ).toBe(AppTypeEnum.workflowTool);
  });

  it('should prefer plugin input in tool scene for old mixed workflow JSON', () => {
    const config = {
      nodes: [{ flowNodeType: 'workflowStart' }, { flowNodeType: 'pluginInput' }],
      edges: []
    };

    expect(resolveImportAppType(config, 'tool')).toBe(AppTypeEnum.workflowTool);
    expect(resolveImportAppType(config, 'agent')).toBe(AppTypeEnum.workflow);
  });

  it('should return empty type for malformed node list items', () => {
    expect(
      resolveImportAppType({
        nodes: [null]
      })
    ).toBe('');
  });
});

describe('parseDashboardImportConfig', () => {
  it('should parse simple JSON in agent dashboard and ignore import meta', async () => {
    const result = await parseDashboardImportConfig({
      config: createSimpleConfig({
        type: AppTypeEnum.simple,
        name: 'Simple app',
        intro: 'Simple intro',
        selectedTools: [
          {
            inputs: [
              {
                key: 'query',
                label: 'Query',
                renderTypeList: ['input', 'reference'],
                selectedTypeIndex: 1,
                isToolParam: true
              }
            ]
          }
        ]
      }),
      scene: 'agent',
      t
    });

    expect(result.appType).toBe(AppTypeEnum.simple);
    expect(result.workflow.nodes[0].flowNodeType).toBe('workflowStart');
    expect((result.workflow.nodes[0] as any).formData).not.toHaveProperty('type');
    expect((result.workflow.nodes[0] as any).formData).not.toHaveProperty('name');
    expect((result.workflow.nodes[0] as any).formData).not.toHaveProperty('intro');
    expect((result.workflow.nodes[0] as any).formData.selectedTools[0].inputs[0]).toMatchObject({
      selectedTypeIndex: 1,
      isToolParam: true
    });
  });

  it.each(['', 'invalid', null])(
    'rejects simple JSON import with invalid aiChatQuoteRole (%s)',
    async (invalidRole) => {
      await expect(
        parseDashboardImportConfig({
          config: createSimpleConfig({
            type: AppTypeEnum.simple,
            aiSettings: {
              model: 'gpt-4o',
              isResponseAnswerText: true,
              maxHistories: 6,
              aiChatQuoteRole: invalidRole
            }
          }),
          scene: 'agent',
          t
        })
      ).rejects.toThrow('app:type_not_recognized');
    }
  );

  it('preserves valid aiChatQuoteRole and accepts missing role in simple JSON import', async () => {
    const withSystem = await parseDashboardImportConfig({
      config: createSimpleConfig({
        type: AppTypeEnum.simple,
        aiSettings: {
          model: 'gpt-4o',
          isResponseAnswerText: true,
          maxHistories: 6,
          aiChatQuoteRole: 'system'
        }
      }),
      scene: 'agent',
      t
    });
    expect((withSystem.workflow.nodes[0] as any).formData.aiSettings.aiChatQuoteRole).toBe(
      'system'
    );

    const withoutRole = await parseDashboardImportConfig({
      config: createSimpleConfig(),
      scene: 'agent',
      t
    });
    expect(withoutRole.appType).toBe(AppTypeEnum.simple);
    expect(
      (withoutRole.workflow.nodes[0] as any).formData.aiSettings.aiChatQuoteRole
    ).toBeUndefined();
  });

  it('drops dangling edges while retaining valid edges and reference snapshots', async () => {
    const nodes = [createWorkflowNode('workflowStart', 'a'), createWorkflowNode('answerNode', 'b')];
    const edge = { source: 'a', sourceHandle: 'a-out', target: 'b', targetHandle: 'b-in' };
    const referenceSnapshots = [
      {
        reference: ['deleted-node', 'output'] as [string, string],
        sourceLabel: 'Deleted node'
      }
    ];
    const result = await parseDashboardImportConfig({
      config: {
        type: AppTypeEnum.workflow,
        name: 'Workflow',
        intro: 'Workflow intro',
        nodes,
        edges: [edge, { ...edge, target: 'removed-target' }, { ...edge, source: 'removed-source' }],
        chatConfig: { welcomeText: 'hello' },
        referenceSnapshots
      },
      scene: 'agent',
      t
    });

    expect(result).toEqual({
      appType: AppTypeEnum.workflow,
      workflow: {
        nodes,
        edges: [edge],
        chatConfig: { welcomeText: 'hello' },
        referenceSnapshots
      }
    });
  });

  it('should repair an imported cross-environment modelId by model name', async () => {
    const result = await parseDashboardImportConfig({
      config: {
        type: AppTypeEnum.workflow,
        nodes: [
          createWorkflowNode('workflowStart'),
          {
            ...createWorkflowNode('chatNode', 'chat'),
            inputs: [
              {
                key: NodeInputKeyEnum.aiModelId,
                value: 'source-environment-model-id',
                renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
              },
              {
                key: NodeInputKeyEnum.aiModel,
                value: 'gpt-4o',
                renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
              }
            ]
          }
        ],
        edges: []
      },
      scene: 'agent',
      t,
      models: [
        { modelId: 'target-environment-model-id', model: 'gpt-4o', type: ModelTypeEnum.llm }
      ],
      modelCatalogLoaded: true
    });

    expect(result.workflow.nodes[1].inputs).toEqual([
      expect.objectContaining({
        key: NodeInputKeyEnum.aiModelId,
        value: 'target-environment-model-id'
      })
    ]);
  });

  it('should clear unresolved imported values and preserve the modelId input', async () => {
    const result = await parseDashboardImportConfig({
      config: {
        type: AppTypeEnum.workflow,
        nodes: [
          createWorkflowNode('workflowStart'),
          {
            ...createWorkflowNode('chatNode', 'chat'),
            inputs: [
              {
                key: NodeInputKeyEnum.aiModelId,
                value: 'invalid-id',
                renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
              },
              {
                key: NodeInputKeyEnum.aiModel,
                value: 'invalid-model',
                renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
              }
            ]
          }
        ],
        edges: []
      },
      scene: 'agent',
      t,
      models: [
        { modelId: 'available-model-id', model: 'available-model', type: ModelTypeEnum.llm }
      ],
      modelCatalogLoaded: true
    });

    expect(result.workflow.nodes[1].inputs).toHaveLength(1);
    expect(result.workflow.nodes[1].inputs[0]).toMatchObject({
      key: NodeInputKeyEnum.aiModelId
    });
    expect(result.workflow.nodes[1].inputs[0]).toHaveProperty('value', undefined);
  });

  it('should preserve legacy workflow fields for create API migration', async () => {
    const legacyStartNode = {
      ...createWorkflowNode('workflowStart'),
      inputs: [{ key: 'query', llmModelType: 'chat' }]
    };
    const legacySystemNode = createWorkflowNode('userGuide');

    const result = await parseDashboardImportConfig({
      config: {
        type: AppTypeEnum.workflow,
        nodes: [legacyStartNode, legacySystemNode],
        edges: [],
        chatConfig: { _id: 'legacy-chat-config' }
      },
      scene: 'agent',
      t
    });

    expect(result.workflow.nodes).toEqual([legacyStartNode, legacySystemNode]);
    expect(result.workflow.chatConfig).toEqual({ _id: 'legacy-chat-config' });
  });

  it('should parse workflow tool JSON in tool dashboard', async () => {
    const result = await parseDashboardImportConfig({
      config: {
        type: AppTypeEnum.workflowTool,
        nodes: [createWorkflowNode('pluginInput')],
        edges: []
      },
      scene: 'tool',
      t
    });

    expect(result.appType).toBe(AppTypeEnum.workflowTool);
  });

  it('should parse legacy workflowTool alias JSON in tool dashboard', async () => {
    const result = await parseDashboardImportConfig({
      config: {
        type: 'workflowTool',
        nodes: [createWorkflowNode('pluginInput')],
        edges: []
      },
      scene: 'tool',
      t
    });

    expect(result.appType).toBe(AppTypeEnum.workflowTool);
  });

  it('should parse old mixed workflow JSON as workflow tool in tool dashboard', async () => {
    const result = await parseDashboardImportConfig({
      config: {
        nodes: [createWorkflowNode('workflowStart'), createWorkflowNode('pluginInput')],
        edges: []
      },
      scene: 'tool',
      t
    });

    expect(result.appType).toBe(AppTypeEnum.workflowTool);
  });

  it('should reject workflow tool JSON in agent dashboard', async () => {
    await expect(
      parseDashboardImportConfig({
        config: {
          type: AppTypeEnum.workflowTool,
          nodes: [{ flowNodeType: 'pluginInput' }],
          edges: []
        },
        scene: 'agent',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });

  it('should reject simple and workflow JSON in tool dashboard', async () => {
    await expect(
      parseDashboardImportConfig({
        config: createSimpleConfig({
          type: AppTypeEnum.simple
        }),
        scene: 'tool',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');

    await expect(
      parseDashboardImportConfig({
        config: {
          type: AppTypeEnum.workflow,
          nodes: [createWorkflowNode('workflowStart')],
          edges: []
        },
        scene: 'tool',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });

  it('rejects unknown typed JSON with the existing error text', async () => {
    await expect(
      parseDashboardImportConfig({
        config: { type: 'workflow' },
        scene: 'agent',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });

  it('should reject top-level type and structure mismatch', async () => {
    await expect(
      parseDashboardImportConfig({
        config: {
          type: AppTypeEnum.workflow,
          nodes: [createWorkflowNode('pluginInput')],
          edges: []
        },
        scene: 'agent',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');

    await expect(
      parseDashboardImportConfig({
        config: {
          type: AppTypeEnum.simple,
          nodes: [createWorkflowNode('workflowStart')],
          edges: []
        },
        scene: 'agent',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });

  it('should reject malformed old workflow JSON safely', async () => {
    await expect(
      parseDashboardImportConfig({
        config: {
          nodes: {}
        },
        scene: 'agent',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });
});

describe('Agent V2 JSON import', () => {
  const config = createAgentV2Config();
  const [startNode, agentNode] = config.nodes;
  const [edge] = config.edges;
  const answerNode = createWorkflowNode('answerNode', 'after-agent');

  it('migrates and imports the graph and matches system models by name across environments', async () => {
    const input = createAgentV2Config([
      {
        key: NodeInputKeyEnum.aiModelId,
        label: 'Model',
        value: 'source-model-id',
        renderTypeList: [FlowNodeInputTypeEnum.settingLLMModel]
      },
      {
        key: NodeInputKeyEnum.aiModel,
        label: 'Model',
        value: 'gpt-4o',
        renderTypeList: [FlowNodeInputTypeEnum.settingLLMModel]
      },
      {
        key: NodeInputKeyEnum.selectedTools,
        label: '',
        value: [
          {
            id: 'systemTool-search',
            inputs: [{ key: 'query', mode: 'manual' }],
            config: { query: 'test' }
          }
        ],
        renderTypeList: [FlowNodeInputTypeEnum.hidden]
      }
    ]);
    const result = await parseDashboardImportConfig({
      config: { ...input, nodes: input.nodes.toReversed() },
      scene: 'agent',
      t,
      models: [{ modelId: 'target-model-id', model: 'gpt-4o', type: ModelTypeEnum.llm }],
      modelCatalogLoaded: true
    });

    expect(result.appType).toBe(AppTypeEnum.chatAgent);
    expect(result.workflow.edges).toEqual([edge]);
    expect(result.workflow.chatConfig).toMatchObject({});
    expect(result.workflow.nodes[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: NodeInputKeyEnum.aiModelId, value: 'target-model-id' }),
        expect.objectContaining({
          key: NodeInputKeyEnum.selectedTools,
          value: [
            {
              id: 'systemTool-search',
              inputs: [{ key: 'query', mode: 'manual' }],
              config: { query: 'test' }
            }
          ]
        })
      ])
    );
  });

  it.each([
    { name: 'missing Agent node', change: { nodes: [startNode] } },
    {
      name: 'missing Start node',
      change: { nodes: [agentNode, answerNode] }
    },
    { name: 'an extra node', change: { nodes: [...config.nodes, answerNode] } },
    { name: 'no edges', change: { edges: [] } },
    { name: 'an extra edge', change: { edges: [edge, { ...edge, source: agentNode.nodeId }] } },
    {
      name: 'a reversed edge',
      change: { edges: [{ ...edge, source: agentNode.nodeId, target: startNode.nodeId }] }
    },
    {
      name: 'a tool connection instead of an execution edge',
      change: { edges: [{ ...edge, targetHandle: NodeOutputKeyEnum.selectedTools }] }
    },
    {
      name: 'the Start error outlet instead of the normal execution edge',
      change: {
        edges: [
          {
            ...edge,
            sourceHandle: getHandleId({
              nodeId: startNode.nodeId,
              type: 'source_catch',
              key: 'right'
            })
          }
        ]
      }
    },
    {
      name: 'no Agent question input',
      change: {
        nodes: [
          startNode,
          {
            ...agentNode,
            inputs: agentNode.inputs.filter(({ key }) => key !== NodeInputKeyEnum.userChatInput)
          }
        ]
      }
    },
    {
      name: 'a question reference to a different output',
      change: {
        nodes: [
          startNode,
          {
            ...agentNode,
            inputs: agentNode.inputs.map((input) =>
              input.key === NodeInputKeyEnum.userChatInput
                ? { ...input, value: [startNode.nodeId, 'missing'] }
                : input
            )
          }
        ]
      }
    },
    {
      name: 'no Start question output',
      change: {
        nodes: [
          {
            ...startNode,
            outputs: startNode.outputs.filter(({ id }) => id !== NodeOutputKeyEnum.userChatInput)
          },
          agentNode
        ]
      }
    },
    {
      name: 'duplicate node IDs',
      change: {
        nodes: [startNode, { ...agentNode, nodeId: startNode.nodeId }],
        edges: [{ ...edge, target: startNode.nodeId }]
      }
    }
  ])('rejects an Agent V2 graph with $name', async ({ change }) => {
    await expect(
      parseDashboardImportConfig({ config: { ...config, ...change }, scene: 'agent', t })
    ).rejects.toThrow('app:type_not_recognized');
  });

  it('rejects a valid V2 graph in the tool list and workflow details', async () => {
    await expect(parseDashboardImportConfig({ config, scene: 'tool', t })).rejects.toThrow(
      'app:type_not_recognized'
    );
    await expect(parseWorkflowImportConfig({ config, t })).rejects.toThrow(
      'app:type_not_recognized'
    );
    await expect(
      parseWorkflowImportConfig({ config, appType: AppTypeEnum.workflowTool, t })
    ).rejects.toThrow('app:type_not_recognized');
  });

  it.each([{ value: { id: 'tool-object' } }, { value: ['start-id', 'output-id'] }])(
    'rejects selectedTools without a tool array (%j)',
    async ({ value }) => {
      await expect(
        parseDashboardImportConfig({
          config: createAgentV2Config([
            {
              key: NodeInputKeyEnum.selectedTools,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value
            }
          ]),
          scene: 'agent',
          t
        })
      ).rejects.toThrow('app:type_not_recognized');
    }
  );

  it.each([
    { key: NodeInputKeyEnum.sandboxEntrypoint, value: 123 },
    { key: NodeInputKeyEnum.datasetParams, value: { datasets: 'not-an-array' } }
  ])('rejects $key when it cannot be restored in the V2 editor', async ({ key, value }) => {
    await expect(
      parseDashboardImportConfig({
        config: createAgentV2Config([
          { key, value, label: '', renderTypeList: [FlowNodeInputTypeEnum.hidden] }
        ]),
        scene: 'agent',
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });

  it.each([
    {
      key: NodeInputKeyEnum.selectedTools,
      value: [{ id: 'systemTool-debug', source: 'debug:tmbId:local', config: {} }]
    },
    { key: NodeInputKeyEnum.aiSystemPrompt, value: 'Use {{@plugin:debug:local:search@}}' }
  ])('blocks debug tool references in $key before creation', async ({ key, value }) => {
    await expect(
      parseDashboardImportConfig({
        config: createAgentV2Config([
          { key, value, label: '', renderTypeList: [FlowNodeInputTypeEnum.hidden] }
        ]),
        scene: 'agent',
        t
      })
    ).rejects.toThrow('app:publish_remove_debug_tool_tip');
  });
});

describe('isDashboardImportAppTypeAllowed', () => {
  it('should match app type with dashboard scene', () => {
    expect(isDashboardImportAppTypeAllowed({ appType: AppTypeEnum.simple, scene: 'agent' })).toBe(
      true
    );
    expect(isDashboardImportAppTypeAllowed({ appType: AppTypeEnum.workflow, scene: 'agent' })).toBe(
      true
    );
    expect(
      isDashboardImportAppTypeAllowed({ appType: AppTypeEnum.workflowTool, scene: 'agent' })
    ).toBe(false);
    expect(isDashboardImportAppTypeAllowed({ appType: AppTypeEnum.simple, scene: 'tool' })).toBe(
      false
    );
    expect(isDashboardImportAppTypeAllowed({ appType: AppTypeEnum.workflow, scene: 'tool' })).toBe(
      false
    );
    expect(
      isDashboardImportAppTypeAllowed({ appType: AppTypeEnum.workflowTool, scene: 'tool' })
    ).toBe(true);
  });
});

describe('parseAppImportConfig', () => {
  it('should reject model normalization before the model catalog is loaded', async () => {
    await expect(
      parseAppImportConfig({
        config: {
          type: AppTypeEnum.workflow,
          nodes: [createWorkflowNode('workflowStart')],
          edges: []
        },
        t,
        models: [],
        modelCatalogLoaded: false
      })
    ).rejects.toThrow('common:model_catalog_load_failed');
  });

  it('should accept an empty catalog after it has been loaded successfully', async () => {
    const modelInputs = [
      {
        key: NodeInputKeyEnum.aiModelId,
        value: 'source-model-id',
        renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
      },
      {
        key: NodeInputKeyEnum.aiModel,
        value: 'source-model',
        renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
      }
    ];
    const result = await parseAppImportConfig({
      config: {
        type: AppTypeEnum.workflow,
        nodes: [
          createWorkflowNode('workflowStart'),
          { ...createWorkflowNode('chatNode'), inputs: modelInputs }
        ],
        edges: []
      },
      t,
      models: [],
      modelCatalogLoaded: true
    });

    expect(result.workflow.nodes[1].inputs).toEqual(modelInputs);
  });

  it('should parse through the shared import entry with caller constraints', async () => {
    const result = await parseAppImportConfig({
      config: {
        type: 'workflowTool',
        nodes: [createWorkflowNode('pluginInput')],
        edges: []
      },
      resolveScene: 'tool',
      expectedAppType: AppTypeEnum.workflowTool,
      t
    });

    expect(result.appType).toBe(AppTypeEnum.workflowTool);
    expect(result.workflow.nodes).toEqual([createWorkflowNode('pluginInput')]);
  });

  it('should reject mismatched app type in the shared import entry', async () => {
    await expect(
      parseAppImportConfig({
        config: {
          type: AppTypeEnum.workflow,
          nodes: [createWorkflowNode('workflowStart')],
          edges: []
        },
        resolveScene: 'agent',
        expectedAppType: AppTypeEnum.workflowTool,
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });
});

describe('parseWorkflowImportConfig', () => {
  it.each([
    { policy: undefined, expected: undefined },
    { policy: 'fallback' as const, expected: 'configured-default' },
    { policy: 'preserve' as const, expected: 'missing-model' },
    { policy: 'validate' as const, expected: 'reject' }
  ])(
    'keeps ordinary imports and explicit $policy model policy separate',
    async ({ policy, expected }) => {
      const result = parseWorkflowImportConfig({
        config: {
          type: AppTypeEnum.workflow,
          nodes: [
            createWorkflowNode('workflowStart'),
            {
              ...createWorkflowNode('chatNode', 'chat'),
              inputs: [
                {
                  key: NodeInputKeyEnum.aiModelId,
                  value: 'missing-model',
                  renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
                }
              ]
            }
          ],
          edges: []
        },
        t,
        models: [
          { modelId: 'first-model', model: 'first', type: ModelTypeEnum.llm },
          { modelId: 'configured-default', model: 'default', type: ModelTypeEnum.llm }
        ],
        modelCatalogLoaded: true,
        defaultModelIds: { [ModelTypeEnum.llm]: 'configured-default' },
        modelReferencePolicy: policy
      });
      if (expected === 'reject') {
        await expect(result).rejects.toThrow('Model model is unavailable');
        return;
      }
      const workflow = await result;
      expect(workflow.nodes[1].inputs).toEqual([
        expect.objectContaining({ key: NodeInputKeyEnum.aiModelId, value: expected })
      ]);
    }
  );

  it('should parse workflow JSON and ignore app meta in workflow detail import', async () => {
    const result = await parseWorkflowImportConfig({
      config: {
        type: AppTypeEnum.workflow,
        name: 'Workflow name',
        intro: 'Workflow intro',
        nodes: [createWorkflowNode('workflowStart')],
        edges: [{ source: 'a', sourceHandle: 'a-out', target: 'b', targetHandle: 'b-in' }],
        chatConfig: { welcomeText: 'hello' }
      },
      t
    });

    expect(result).toEqual({
      nodes: [createWorkflowNode('workflowStart')],
      edges: [{ source: 'a', sourceHandle: 'a-out', target: 'b', targetHandle: 'b-in' }],
      chatConfig: {
        welcomeText: 'hello',
        welcomeConfig: { welcomeText: 'hello' },
        questionGuide: undefined
      },
      referenceSnapshots: []
    });
  });

  it('should parse workflow tool JSON in workflow tool detail import', async () => {
    const result = await parseWorkflowImportConfig({
      config: {
        type: AppTypeEnum.workflowTool,
        name: 'Tool name',
        intro: 'Tool intro',
        nodes: [createWorkflowNode('pluginInput'), createWorkflowNode('pluginOutput')],
        edges: [],
        chatConfig: { welcomeText: 'plugin hello' }
      },
      appType: AppTypeEnum.workflowTool,
      t
    });

    expect(result).toEqual({
      nodes: [createWorkflowNode('pluginInput'), createWorkflowNode('pluginOutput')],
      edges: [],
      chatConfig: {
        welcomeText: 'plugin hello',
        welcomeConfig: { welcomeText: 'plugin hello' },
        questionGuide: undefined
      },
      referenceSnapshots: []
    });
  });

  it('should reject mismatched JSON in workflow detail import', async () => {
    await expect(
      parseWorkflowImportConfig({
        config: {
          type: AppTypeEnum.workflowTool,
          nodes: [createWorkflowNode('pluginInput')],
          edges: []
        },
        t
      })
    ).rejects.toThrow('app:type_not_recognized');

    await expect(
      parseWorkflowImportConfig({
        config: {
          type: AppTypeEnum.workflow,
          nodes: [createWorkflowNode('workflowStart')],
          edges: []
        },
        appType: AppTypeEnum.workflowTool,
        t
      })
    ).rejects.toThrow('app:type_not_recognized');

    await expect(
      parseWorkflowImportConfig({
        config: createSimpleConfig({
          type: AppTypeEnum.simple
        }),
        t
      })
    ).rejects.toThrow('app:type_not_recognized');
  });
});

it('仅按导入包的源版本恢复旧空引用，导入后移除版本提示', async () => {
  const row = {
    variable: ['start', 'text'],
    renderType: 'reference',
    valueType: 'string',
    value: ['', '']
  };
  const config = {
    nodes: [
      {
        ...createWorkflowNode('workflowStart', 'start'),
        outputs: [{ id: 'text', key: 'text', type: 'static', label: 'Text', valueType: 'string' }]
      },
      {
        ...createWorkflowNode('variableUpdate'),
        inputs: [{ key: 'updateList', label: '', renderTypeList: ['hidden'], value: [row] }]
      }
    ],
    edges: []
  };
  for (const sourceVersion of [undefined, '4.14.6', '4.15.0', 'unknown']) {
    const imported = await parseWorkflowImportConfig({ config: { ...config, sourceVersion }, t });
    expect(imported).not.toHaveProperty('sourceVersion');
    expect(imported.nodes[1].inputs[0].value).toEqual([
      { ...row, renderType: sourceVersion === '4.14.6' ? 'input' : 'reference' }
    ]);
  }
});
