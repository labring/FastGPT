import { describe, expect, it } from 'vitest';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type {
  FlowNodeTemplateType,
  StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { useToolNodeList } from '@fastgpt/service/core/workflow/dispatch/ai/toolcall/hooks/useToolNodeList';

const createToolNode = (overrides: Record<string, any> = {}) =>
  ({
    nodeId: 'tool_1',
    name: 'Search',
    flowNodeType: FlowNodeTypeEnum.tool,
    avatar: 'tool-avatar',
    intro: 'Search intro',
    inputs: [],
    ...overrides
  }) as any;

describe('useToolNodeList', () => {
  it('keeps a required password tool configured by the ordinary reference selector', () => {
    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges: [
        { source: 'toolcall', target: 'tool_1', targetHandle: NodeOutputKeyEnum.selectedTools }
      ] as any,
      runtimeNodes: [
        createToolNode({
          inputs: [
            {
              key: 'apiKey',
              label: 'API key',
              valueType: 'string',
              required: true,
              renderTypeList: [FlowNodeInputTypeEnum.password, FlowNodeInputTypeEnum.reference],
              selectedType: FlowNodeInputTypeEnum.reference,
              value: [VARIABLE_NODE_ID, 'token']
            }
          ]
        })
      ]
    });
    expect(result.map((tool) => tool.nodeId)).toEqual(['tool_1']);
  });

  it('returns configured selected tool nodes and extracts params/schema', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        q: { type: 'string' }
      }
    };
    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges: [
        {
          source: 'toolcall',
          target: 'tool_1',
          targetHandle: NodeOutputKeyEnum.selectedTools
        },
        {
          source: 'toolcall',
          target: 'ignored_by_handle',
          targetHandle: NodeOutputKeyEnum.answerText
        },
        {
          source: 'other',
          target: 'ignored_by_source',
          targetHandle: NodeOutputKeyEnum.selectedTools
        }
      ] as any,
      runtimeNodes: [
        createToolNode({
          inputs: [
            {
              key: 'q',
              valueType: 'string',
              toolDescription: 'Query',
              required: true,
              selectedType: FlowNodeInputTypeEnum.agentGenerated,
              renderTypeList: [FlowNodeInputTypeEnum.agentGenerated]
            },
            {
              key: 'apiKey',
              valueType: 'string',
              toolDescription: 'Developer config',
              required: true,
              value: 'secret',
              renderTypeList: [FlowNodeInputTypeEnum.password]
            },
            {
              key: NodeInputKeyEnum.toolData,
              value: {
                inputSchema
              },
              renderTypeList: []
            }
          ]
        })
      ]
    });

    expect(result).toEqual([
      expect.objectContaining({
        nodeId: 'tool_1',
        name: 'Search',
        flowNodeType: FlowNodeTypeEnum.tool,
        avatar: 'tool-avatar',
        intro: 'Search intro',
        jsonSchema: inputSchema,
        inputs: expect.arrayContaining([
          expect.objectContaining({
            key: 'q',
            toolDescription: 'Query'
          })
        ])
      })
    ]);
  });

  it('filters missing and waiting-for-config tools', () => {
    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges: [
        {
          source: 'toolcall',
          target: 'missing',
          targetHandle: NodeOutputKeyEnum.selectedTools
        },
        {
          source: 'toolcall',
          target: 'waiting',
          targetHandle: NodeOutputKeyEnum.selectedTools
        },
        {
          source: 'toolcall',
          target: 'ready',
          targetHandle: NodeOutputKeyEnum.selectedTools
        }
      ] as any,
      runtimeNodes: [
        createToolNode({
          nodeId: 'waiting',
          inputs: [
            {
              key: 'apiKey',
              required: true,
              value: '',
              renderTypeList: [FlowNodeInputTypeEnum.input]
            }
          ]
        }),
        createToolNode({
          nodeId: 'ready',
          name: 'Ready tool',
          inputs: [
            {
              key: 'apiKey',
              required: true,
              value: 'secret',
              renderTypeList: [FlowNodeInputTypeEnum.password]
            }
          ]
        })
      ]
    });

    expect(result).toEqual([
      expect.objectContaining({
        nodeId: 'ready',
        name: 'Ready tool'
      })
    ]);
  });

  it('uses normalized selectedType from the runtime boundary', () => {
    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges: [
        {
          source: 'toolcall',
          target: 'tool_1',
          targetHandle: NodeOutputKeyEnum.selectedTools
        }
      ] as any,
      runtimeNodes: [
        createToolNode({
          inputs: [
            {
              key: 'query',
              valueType: 'string',
              required: true,
              isToolParam: true,
              renderTypeList: [
                FlowNodeInputTypeEnum.agentGenerated,
                FlowNodeInputTypeEnum.input,
                FlowNodeInputTypeEnum.reference
              ],
              selectedType: FlowNodeInputTypeEnum.agentGenerated
            }
          ]
        })
      ]
    });

    expect(result[0].inputs).toEqual([
      expect.objectContaining({
        key: 'query',
        selectedType: FlowNodeInputTypeEnum.agentGenerated,
        renderTypeList: [
          FlowNodeInputTypeEnum.agentGenerated,
          FlowNodeInputTypeEnum.input,
          FlowNodeInputTypeEnum.reference
        ]
      })
    ]);
  });

  it('reads normalized system tool input modes', () => {
    const runtimeNodes = [
      createToolNode({
        nodeId: 'mkJ7eY',
        toolConfig: {
          systemTool: {
            toolId: 'bocha'
          }
        },
        inputs: [
          {
            key: 'query',
            valueType: 'string',
            required: true,
            toolDescription: 'Search query',
            renderTypeList: [
              FlowNodeInputTypeEnum.agentGenerated,
              FlowNodeInputTypeEnum.input,
              FlowNodeInputTypeEnum.reference
            ],
            selectedType: FlowNodeInputTypeEnum.agentGenerated
          },
          {
            key: 'freshness',
            valueType: 'string',
            value: 'noLimit',
            renderTypeList: [FlowNodeInputTypeEnum.select, FlowNodeInputTypeEnum.reference],
            selectedType: FlowNodeInputTypeEnum.select
          }
        ]
      })
    ];
    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges: [
        {
          source: 'toolcall',
          target: 'mkJ7eY',
          targetHandle: NodeOutputKeyEnum.selectedTools
        }
      ] as any,
      runtimeNodes
    });

    expect(result[0].inputs).toEqual([
      expect.objectContaining({
        key: 'query',
        selectedType: FlowNodeInputTypeEnum.agentGenerated
      }),
      expect.objectContaining({
        key: 'freshness',
        value: 'noLimit',
        selectedType: FlowNodeInputTypeEnum.select
      })
    ]);
    expect(runtimeNodes[0].inputs).toEqual(result[0].inputs);
  });

  it('keeps existing jsonSchema when no toolData schema is provided', () => {
    const jsonSchema = {
      type: 'object',
      properties: {
        city: { type: 'string' }
      }
    };
    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges: [
        {
          source: 'toolcall',
          target: 'tool_1',
          targetHandle: NodeOutputKeyEnum.selectedTools
        }
      ] as any,
      runtimeNodes: [
        createToolNode({
          jsonSchema,
          inputs: [
            {
              key: 'toolData',
              value: {},
              renderTypeList: []
            }
          ]
        })
      ]
    });

    expect(result[0].jsonSchema).toBe(jsonSchema);
  });

  it('filters runtime tool nodes carrying incompatible markers without type assertions', () => {
    const createSelectedToolEdge = (target: string): RuntimeEdgeItemType => ({
      source: 'toolcall',
      sourceHandle: NodeOutputKeyEnum.selectedTools,
      target,
      targetHandle: NodeOutputKeyEnum.selectedTools,
      status: 'waiting'
    });
    const createTypedToolNode = (
      overrides: Partial<RuntimeNodeItemType> &
        Partial<Pick<FlowNodeTemplateType, 'compatible' | 'pluginData'>> & {
          nodeId: string;
        }
    ): RuntimeNodeItemType & Partial<Pick<FlowNodeTemplateType, 'compatible' | 'pluginData'>> => ({
      name: 'Search',
      flowNodeType: FlowNodeTypeEnum.tool,
      avatar: 'tool-avatar',
      intro: 'Search intro',
      inputs: [],
      outputs: [],
      ...overrides
    });

    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges: [
        createSelectedToolEdge('incompatible_top'),
        createSelectedToolEdge('incompatible_nested'),
        createSelectedToolEdge('compatible_tool')
      ],
      runtimeNodes: [
        createTypedToolNode({
          nodeId: 'incompatible_top',
          compatible: false
        }),
        createTypedToolNode({
          nodeId: 'incompatible_nested',
          pluginData: { compatible: false }
        }),
        createTypedToolNode({
          nodeId: 'compatible_tool',
          compatible: true
        })
      ]
    });

    expect(result.map((tool) => tool.nodeId)).toEqual(['compatible_tool']);
  });

  it('keeps projected store tool nodes because storeNodes2RuntimeNodes does not persist ephemeral compatibility state', () => {
    const storeNodes: StoreNodeItemType[] = [
      {
        nodeId: 'projected_tool',
        name: 'Projected System Tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        avatar: 'tool-avatar',
        intro: 'System tool projected from persisted workflow',
        pluginId: 'systemTool-future',
        toolConfig: {
          systemTool: {
            toolId: 'future'
          }
        },
        inputs: [],
        outputs: []
      }
    ];
    const runtimeEdges: RuntimeEdgeItemType[] = [
      {
        source: 'toolcall',
        sourceHandle: NodeOutputKeyEnum.selectedTools,
        target: 'projected_tool',
        targetHandle: NodeOutputKeyEnum.selectedTools,
        status: 'waiting'
      }
    ];

    const runtimeNodes = storeNodes2RuntimeNodes(storeNodes, []);
    const result = useToolNodeList({
      nodeId: 'toolcall',
      runtimeEdges,
      runtimeNodes
    });

    // 真实持久化节点投影不携带易过期的 compatible 字段，运行清单保留节点，由执行前 getSystemToolRuntime 负责版本拦截。
    expect(result.map((tool) => tool.nodeId)).toEqual(['projected_tool']);
  });
});
