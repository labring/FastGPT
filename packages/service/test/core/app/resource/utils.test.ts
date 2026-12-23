import { Types } from '@fastgpt/service/common/mongo';
import { describe, expect, it } from 'vitest';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { formatModels } from '@fastgpt/global/common/workflow/model/format';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { AIModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import {
  inspectAppResourcesWithToolModels,
  resolveAppResourcesByPermission
} from '@fastgpt/service/core/app/resource/service';
import {
  extractAppResources,
  mergeAppResources,
  resolveStoredAppResources,
  splitExtractedAppResources
} from '@fastgpt/service/core/app/resource/utils';

const createInput = (
  key: string,
  value: unknown,
  reference = false,
  options: {
    defaultValue?: unknown;
    renderTypeList?: FlowNodeInputTypeEnum[];
    selectedType?: FlowNodeInputTypeEnum;
  } = {}
): StoreNodeItemType['inputs'][number] => {
  const partial: Partial<StoreNodeItemType['inputs'][number]> = {
    key,
    label: key,
    value,
    ...(options.defaultValue !== undefined ? { defaultValue: options.defaultValue } : {}),
    renderTypeList:
      options.renderTypeList ??
      (reference ? [FlowNodeInputTypeEnum.reference] : [FlowNodeInputTypeEnum.input]),
    ...(options.selectedType ? { selectedType: options.selectedType } : {})
  };
  return partial as StoreNodeItemType['inputs'][number];
};

const createNode = ({
  flowNodeType = FlowNodeTypeEnum.workflowStart,
  pluginId,
  inputs = []
}: {
  flowNodeType?: FlowNodeTypeEnum;
  pluginId?: string;
  inputs?: StoreNodeItemType['inputs'];
}): StoreNodeItemType => {
  const partial: Partial<StoreNodeItemType> = {
    nodeId: `${flowNodeType}-node`,
    name: 'node',
    flowNodeType,
    pluginId,
    inputs,
    outputs: []
  };
  return partial as StoreNodeItemType;
};

describe('extractAppResources', () => {
  it.each([NodeInputKeyEnum.aiModel, NodeInputKeyEnum.aiModelId])(
    'excludes dynamic expressions after normalizing %s for publication',
    (modelKey) => {
      const nodes = [
        createNode({
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            createInput(modelKey, '{{selectedModel}}'),
            createInput(NodeInputKeyEnum.datasetParams, {
              datasets: [{ datasetId: 'dataset-id' }],
              usingReRank: true,
              rerankModelId: '{{rerankModelId}}',
              datasetSearchUsingExtensionQuery: true,
              datasetSearchExtensionModelId: '{{extensionModelId}}'
            })
          ]
        }),
        createNode({
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          inputs: [
            createInput(NodeInputKeyEnum.datasetSelectList, [{ datasetId: 'dataset-id' }]),
            createInput(NodeInputKeyEnum.datasetSearchUsingReRank, true),
            createInput(NodeInputKeyEnum.datasetSearchRerankModelId, '{{rerankModelId}}'),
            createInput(NodeInputKeyEnum.datasetSearchUsingExtensionQuery, true),
            createInput(NodeInputKeyEnum.datasetSearchExtensionModelId, '{{extensionModelId}}')
          ]
        }),
        createNode({
          flowNodeType: FlowNodeTypeEnum.chatNode,
          inputs: [createInput(NodeInputKeyEnum.aiModelId, 'static-model-id')]
        })
      ];
      const chatConfig = {
        questionGuide: { open: true, modelId: '{{guideModelId}}' },
        ttsConfig: { type: 'model' as const, modelId: '{{ttsModelId}}' }
      };

      expect(() =>
        formatModels({
          nodes,
          chatConfig,
          models: [{ modelId: 'static-model-id', model: 'static-model', type: ModelTypeEnum.llm }],
          modelReferencePolicy: 'validate'
        })
      ).not.toThrow();
      expect(nodes[0].inputs[0]).toMatchObject({
        key: NodeInputKeyEnum.aiModelId,
        value: '{{selectedModel}}'
      });
      expect(extractAppResources({ nodes, chatConfig })).toEqual([
        { type: 'dataset', id: 'dataset-id' },
        { type: 'model', id: 'static-model-id' }
      ]);
    }
  );

  it('ignores dataset model resources when no dataset is selected', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          inputs: [
            createInput(NodeInputKeyEnum.datasetSelectList, []),
            createInput(NodeInputKeyEnum.datasetSearchUsingReRank, true),
            createInput(NodeInputKeyEnum.datasetSearchRerankModelId, 'rerank-model-id'),
            createInput(NodeInputKeyEnum.datasetSearchUsingExtensionQuery, true),
            createInput(NodeInputKeyEnum.datasetSearchExtensionModelId, 'extension-model-id')
          ]
        }),
        createNode({
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            createInput(NodeInputKeyEnum.datasetParams, {
              datasets: [],
              [NodeInputKeyEnum.datasetSearchUsingReRank]: true,
              [NodeInputKeyEnum.datasetSearchRerankModelId]: 'nested-rerank-model-id',
              [NodeInputKeyEnum.datasetSearchUsingExtensionQuery]: true,
              [NodeInputKeyEnum.datasetSearchExtensionModelId]: 'nested-extension-model-id'
            })
          ]
        })
      ]
    });

    expect(resources.filter((resource) => resource.type === 'model')).toEqual([]);
  });

  it('normalizes personal, MCP and HTTP tools into parent resources', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.tool,
          pluginId: 'personal-tool-app'
        }),
        createNode({
          flowNodeType: FlowNodeTypeEnum.tool,
          pluginId: 'mcp-mcp-app/search'
        }),
        createNode({
          flowNodeType: FlowNodeTypeEnum.tool,
          pluginId: 'http-http-app/request'
        }),
        createNode({
          flowNodeType: FlowNodeTypeEnum.tool,
          pluginId: 'systemTool-search'
        })
      ]
    });

    expect(resources).toEqual([
      { type: 'tool', id: 'http-app', data: { toolNames: ['request'] } },
      { type: 'tool', id: 'mcp-app', data: { toolNames: ['search'] } },
      { type: 'tool', id: 'tool-app' }
    ]);
  });

  it('extracts agent, dataset, skill and model resources with stable deduplication', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.appModule,
          pluginId: 'agent-app'
        }),
        createNode({
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            createInput(NodeInputKeyEnum.datasetSelectList, [
              { datasetId: '65f000000000000000000001' },
              { datasetId: '65f000000000000000000001' }
            ]),
            createInput(NodeInputKeyEnum.skills, [{ skillId: 'skill-1' }]),
            createInput(NodeInputKeyEnum.aiModelId, 'llm-model-id'),
            createInput(NodeInputKeyEnum.datasetSearchUsingReRank, true),
            createInput(NodeInputKeyEnum.datasetSearchUsingExtensionQuery, true),
            createInput(NodeInputKeyEnum.datasetSearchRerankModelId, 'rerank-model-id'),
            createInput(NodeInputKeyEnum.datasetSearchExtensionModelId, 'extension-model-id'),
            createInput(NodeInputKeyEnum.datasetParams, {
              datasets: [{ datasetId: '65f000000000000000000002' }],
              [NodeInputKeyEnum.datasetSearchUsingReRank]: true,
              [NodeInputKeyEnum.datasetSearchRerankModelId]: 'nested-rerank-model-id',
              [NodeInputKeyEnum.datasetSearchUsingExtensionQuery]: true,
              [NodeInputKeyEnum.datasetSearchExtensionModelId]: 'nested-extension-model-id'
            })
          ]
        }),
        createNode({
          inputs: [
            createInput(NodeInputKeyEnum.skills, [{ skillId: 'skill-1' }]),
            // 外部节点可以声明同名参数，不能计入 FastGPT 系统模型资源。
            createInput(NodeInputKeyEnum.aiModelId, 'plugin-model-id')
          ]
        })
      ],
      chatConfig: {
        questionGuide: { open: true, modelId: 'guide-model-id' },
        ttsConfig: { type: 'model', modelId: 'tts-model-id' }
      } as any
    });

    expect(resources).toEqual([
      { type: 'agent', id: 'agent-app' },
      { type: 'dataset', id: '65f000000000000000000001' },
      { type: 'dataset', id: '65f000000000000000000002' },
      { type: 'model', id: 'extension-model-id' },
      { type: 'model', id: 'guide-model-id' },
      { type: 'model', id: 'llm-model-id' },
      { type: 'model', id: 'nested-extension-model-id' },
      { type: 'model', id: 'nested-rerank-model-id' },
      { type: 'model', id: 'rerank-model-id' },
      { type: 'model', id: 'tts-model-id' },
      { type: 'skill', id: 'skill-1' }
    ]);
  });

  it('does not record reference or disabled canonical model inputs', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            createInput(NodeInputKeyEnum.aiModelId, ['source', 'model'], true),
            createInput(NodeInputKeyEnum.datasetSearchUsingReRank, false),
            createInput(NodeInputKeyEnum.datasetSearchRerankModelId, 'disabled-rerank-model-id')
          ]
        })
      ]
    });

    expect(resources).toEqual([]);
  });

  it('extracts only selected custom LLM model inputs as model resources', () => {
    const selectorTypes = [FlowNodeInputTypeEnum.selectLLMModel];
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          inputs: [
            createInput('custom-model', 'team-model-id', false, {
              renderTypeList: selectorTypes,
              selectedType: FlowNodeInputTypeEnum.selectLLMModel
            }),
            createInput('default-model', undefined, false, {
              defaultValue: 'default-model-id',
              renderTypeList: selectorTypes,
              selectedType: FlowNodeInputTypeEnum.selectLLMModel
            }),
            createInput('dynamic-model', '{{selectedModel}}', false, {
              renderTypeList: selectorTypes,
              selectedType: FlowNodeInputTypeEnum.selectLLMModel
            }),
            createInput('other-mode', 'ignored-model-id', false, {
              renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel, FlowNodeInputTypeEnum.input],
              selectedType: FlowNodeInputTypeEnum.input
            }),
            createInput('referenced-model', ['source-node', 'model'], false, {
              renderTypeList: [
                FlowNodeInputTypeEnum.selectLLMModel,
                FlowNodeInputTypeEnum.reference
              ],
              selectedType: FlowNodeInputTypeEnum.reference
            })
          ]
        })
      ]
    });

    expect(resources).toEqual([
      { type: 'model', id: 'default-model-id' },
      { type: 'model', id: 'team-model-id' }
    ]);
  });

  it('extracts all static canonical model inputs on a node with duplicate modelId keys', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.chatNode,
          inputs: [
            createInput(NodeInputKeyEnum.aiModelId, 'static-model-1'),
            createInput(NodeInputKeyEnum.aiModelId, 'static-model-2'),
            createInput(NodeInputKeyEnum.aiModelId, ['source', 'model'], true)
          ]
        })
      ]
    });

    expect(resources).toEqual([
      { type: 'model', id: 'static-model-1' },
      { type: 'model', id: 'static-model-2' }
    ]);
  });

  it('ignores legacy model-name-only fields when canonical modelId is absent', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            createInput(NodeInputKeyEnum.aiModel, 'gpt-5'),
            createInput(NodeInputKeyEnum.datasetParams, {
              datasets: [{ datasetId: '65f000000000000000000001' }],
              [NodeInputKeyEnum.datasetSearchUsingReRank]: true,
              [NodeInputKeyEnum.datasetSearchRerankModel]: 'legacy-rerank',
              [NodeInputKeyEnum.datasetSearchUsingExtensionQuery]: true,
              [NodeInputKeyEnum.datasetSearchExtensionModel]: 'gpt-5'
            })
          ]
        })
      ],
      chatConfig: {
        questionGuide: { open: true, model: 'legacy-guide' } as any,
        ttsConfig: { type: 'model', model: 'legacy-tts' } as any
      } as any
    });

    expect(resources.filter((resource) => resource.type === 'model')).toEqual([]);
  });

  it('records selected workflow apps as tool resources', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            createInput(NodeInputKeyEnum.selectedTools, [
              {
                id: 'personal-workflow-tool',
                flowNodeType: FlowNodeTypeEnum.appModule
              },
              { id: 'personal-plugin-tool', flowNodeType: FlowNodeTypeEnum.pluginModule }
            ])
          ]
        })
      ]
    });

    expect(resources).toEqual([
      { type: 'tool', id: 'plugin-tool' },
      { type: 'tool', id: 'workflow-tool' }
    ]);
  });

  it('ignores reference mode datasets in resource extraction', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          inputs: [
            // 引用模式的输入（renderTypeList 包含 reference）
            createInput(NodeInputKeyEnum.datasetSelectList, ['VARIABLE_NODE_ID', 'dataSets'], true),
            createInput(NodeInputKeyEnum.datasetParams, {
              datasets: [{ datasetId: 'dataset-1' }, ['VARIABLE_NODE_ID', 'dataSets']]
            })
          ]
        })
      ]
    });

    expect(resources).toEqual([{ type: 'dataset', id: 'dataset-1' }]);
  });

  it('extracts explicit workflow selectDataset bindings without falling back to schema defaultValue', () => {
    const resources = extractAppResources({
      nodes: [
        createNode({
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: [
            createInput('explicitDatasets', [{ datasetId: 'dataset-explicit' }], false, {
              renderTypeList: [
                FlowNodeInputTypeEnum.selectDataset,
                FlowNodeInputTypeEnum.reference
              ],
              selectedType: FlowNodeInputTypeEnum.selectDataset
            }),
            createInput('defaultOnlyDatasets', undefined, false, {
              renderTypeList: [
                FlowNodeInputTypeEnum.selectDataset,
                FlowNodeInputTypeEnum.reference
              ],
              selectedType: FlowNodeInputTypeEnum.selectDataset,
              defaultValue: ['dataset-static-default']
            })
          ]
        })
      ]
    });

    expect(resources).toEqual([{ type: 'dataset', id: 'dataset-explicit' }]);
  });
});

describe('mergeAppResources', () => {
  it('deduplicates models by id and lets a whole toolset override child tools', () => {
    expect(
      mergeAppResources([
        { type: 'model', id: 'same-model' },
        { type: 'tool', id: 'toolset', data: { toolNames: ['b'] } },
        { type: 'model', id: 'same-model' },
        { type: 'tool', id: 'toolset' },
        { type: 'tool', id: 'toolset', data: { toolNames: ['a'] } },
        { type: 'tool', id: 'empty-names', data: { toolNames: [] } }
      ])
    ).toEqual([
      { type: 'model', id: 'same-model' },
      { type: 'tool', id: 'empty-names' },
      { type: 'tool', id: 'toolset' }
    ]);

    const toolHexId = '6b277e6c0c4d0f7bff04abcd';
    expect(
      mergeAppResources([
        { type: 'tool', id: toolHexId, data: { toolNames: ['a'] } },
        { type: 'tool', id: toolHexId.toUpperCase(), data: { toolNames: ['b'] } }
      ])
    ).toEqual([{ type: 'tool', id: toolHexId, data: { toolNames: ['a', 'b'] } }]);
    expect(
      mergeAppResources([
        { type: 'tool', id: toolHexId, data: { toolNames: ['a'] } },
        { type: 'tool', id: toolHexId.toUpperCase() }
      ])
    ).toEqual([{ type: 'tool', id: toolHexId }]);

    // 单条 uppercase tool 与不同顺序的 24-hex 非 tool 资源都应稳定输出规范小写 ID
    const datasetHexId = '6b277e6c0c4d0f7bff04def0';
    expect(
      mergeAppResources([{ type: 'tool', id: toolHexId.toUpperCase(), data: { toolNames: ['a'] } }])
    ).toEqual([{ type: 'tool', id: toolHexId, data: { toolNames: ['a'] } }]);
    expect(
      mergeAppResources([
        { type: 'dataset', id: datasetHexId.toUpperCase() },
        { type: 'dataset', id: datasetHexId }
      ])
    ).toEqual([{ type: 'dataset', id: datasetHexId }]);
    expect(
      mergeAppResources([
        { type: 'dataset', id: datasetHexId },
        { type: 'dataset', id: datasetHexId.toUpperCase() }
      ])
    ).toEqual([{ type: 'dataset', id: datasetHexId }]);
    expect(mergeAppResources([{ type: 'model', id: 'GPT-4o' }])).toEqual([
      { type: 'model', id: 'GPT-4o' }
    ]);
  });
});

describe('resolveStoredAppResources', () => {
  it('extracts from nodes and merges legacy skill refs when resources is missing', () => {
    expect(
      resolveStoredAppResources({
        nodes: [
          createNode({
            flowNodeType: FlowNodeTypeEnum.appModule,
            pluginId: 'agent-1'
          })
        ],
        resourceRefs: { skillIds: ['legacy-skill'] }
      })
    ).toEqual([
      { type: 'agent', id: 'agent-1' },
      { type: 'skill', id: 'legacy-skill' }
    ]);
  });

  it('keeps an empty array as an empty snapshot', () => {
    expect(
      resolveStoredAppResources({
        resources: [],
        nodes: [
          createNode({
            flowNodeType: FlowNodeTypeEnum.appModule,
            pluginId: 'agent-1'
          })
        ]
      })
    ).toEqual([]);
  });

  it('normalizes legacy child tool ids in a stored snapshot', () => {
    expect(
      resolveStoredAppResources({
        resources: [{ type: 'tool', id: 'mcp-mcp-app/search' }]
      })
    ).toEqual([{ type: 'tool', id: 'mcp-app', data: { toolNames: ['search'] } }]);
  });

  it('normalizes legacy model metadata to the common resource shape', () => {
    expect(
      resolveStoredAppResources({
        resources: [{ type: 'model', id: 'model-1', data: { modelType: 'llm' } }]
      })
    ).toEqual([{ type: 'model', id: 'model-1' }]);
  });

  it('normalizes uppercase 24-hex IDs in stored snapshots across all resource types', () => {
    const datasetHexId = '6b277e6c0c4d0f7bff04aa01';
    const toolHexId = '6b277e6c0c4d0f7bff04aa02';
    const modelHexId = '6b277e6c0c4d0f7bff04aa03';
    expect(
      resolveStoredAppResources({
        resources: [
          { type: 'dataset', id: datasetHexId.toUpperCase() },
          { type: 'tool', id: toolHexId.toUpperCase(), data: { toolNames: ['search'] } },
          { type: 'model', id: modelHexId.toUpperCase() }
        ]
      })
    ).toEqual([
      { type: 'dataset', id: datasetHexId },
      { type: 'model', id: modelHexId },
      { type: 'tool', id: toolHexId, data: { toolNames: ['search'] } }
    ]);
  });

  it('extracts BSON ObjectId model references and ignores whitespace-only model IDs', () => {
    const canonicalId = new Types.ObjectId('65f000000000000000000111');
    const selectorId = new Types.ObjectId('65f000000000000000000333');
    expect(
      extractAppResources({
        nodes: [
          {
            nodeId: 'chat-whitespace',
            name: 'Chat',
            flowNodeType: FlowNodeTypeEnum.chatNode,
            outputs: [],
            inputs: [
              {
                key: NodeInputKeyEnum.aiModelId,
                label: 'Model',
                renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
                value: '   '
              }
            ]
          },
          {
            nodeId: 'chat-bson-id',
            name: 'Chat BSON',
            flowNodeType: FlowNodeTypeEnum.chatNode,
            outputs: [],
            inputs: [
              {
                key: NodeInputKeyEnum.aiModelId,
                label: 'Model',
                renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
                value: canonicalId
              }
            ]
          },
          {
            nodeId: 'custom-bson-selector',
            name: 'Custom BSON',
            flowNodeType: FlowNodeTypeEnum.pluginInput,
            outputs: [],
            inputs: [
              {
                key: 'customModel',
                label: 'Custom',
                renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
                value: selectorId
              }
            ]
          }
        ]
      })
    ).toEqual([
      { type: 'model', id: canonicalId.toHexString() },
      { type: 'model', id: selectorId.toHexString() }
    ]);
  });
});

describe('splitExtractedAppResources', () => {
  it('does not treat toolNames as a permission delta', () => {
    const { kept, added } = splitExtractedAppResources({
      extracted: [{ type: 'tool', id: 'mcp-app', data: { toolNames: ['a', 'b'] } }],
      baseline: [{ type: 'tool', id: 'mcp-app', data: { toolNames: ['a'] } }]
    });
    expect(added).toEqual([]);
    expect(kept).toEqual([{ type: 'tool', id: 'mcp-app', data: { toolNames: ['a', 'b'] } }]);
  });

  it('splits newly added ACL resources from kept baseline resources', () => {
    const { kept, added } = splitExtractedAppResources({
      extracted: [
        { type: 'dataset', id: 'old-dataset' },
        { type: 'skill', id: 'new-skill' },
        { type: 'model', id: 'gpt' }
      ],
      baseline: [{ type: 'dataset', id: 'old-dataset' }]
    });
    expect(kept).toEqual([{ type: 'dataset', id: 'old-dataset' }]);
    expect(added).toEqual([
      { type: 'skill', id: 'new-skill' },
      { type: 'model', id: 'gpt' }
    ]);
  });

  it('preserves verified baseline model bindings during degraded debug draft save when baseline model IDs are uppercase', async () => {
    const teamId = new Types.ObjectId().toString();
    const tmbId = new Types.ObjectId().toString();
    const modelId = '507f1f77bcf86cd799439022';
    const handle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'system',
          modelId,
          model: 'system-summary-llm',
          name: 'System Summary LLM',
          provider: 'OpenAI',
          type: ModelTypeEnum.llm,
          isActive: true,
          config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
        })
      ],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'degraded-model-baseline-case'
    });

    const debugModelNodes = [
      createNode({
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          createInput(
            NodeInputKeyEnum.selectedTools,
            [
              {
                id: 'systemTool-kbSearch',
                name: 'KB Search',
                source: 'debug:tmbId:tmb-owner',
                config: {
                  summaryModel: modelId
                }
              }
            ],
            false,
            { renderTypeList: [FlowNodeInputTypeEnum.selectTool] }
          )
        ]
      })
    ];

    const foreignExtraction = await inspectAppResourcesWithToolModels({
      nodes: debugModelNodes,
      teamId,
      tmbId: 'tmb-attacker',
      modelHandle: handle
    });
    expect(foreignExtraction.unresolvedToolCandidates).toHaveLength(1);

    const preserved = await resolveAppResourcesByPermission({
      appId: 'app-degraded-model-baseline',
      extracted: foreignExtraction.resources,
      unresolvedToolCandidates: foreignExtraction.unresolvedToolCandidates,
      tmbId,
      teamId,
      modelHandle: handle,
      blockOnUnauthorized: false,
      draftVersion: {
        appId: 'app-degraded-model-baseline',
        nodes: debugModelNodes,
        resources: [{ type: 'model', id: modelId.toUpperCase() }]
      }
    });
    expect(preserved).toEqual([{ type: 'model', id: modelId }]);
  });
});
