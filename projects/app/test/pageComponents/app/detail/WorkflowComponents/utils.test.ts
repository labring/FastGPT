import { createWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import type { TFunction } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import {
  filterExportModules,
  getEditorVariables
} from '@/pageComponents/app/detail/WorkflowComponents/utils';
import { uiWorkflow2StoreWorkflow } from '@/web/core/workflow/editor/codec';
import { getWorkflowReferenceDisplayLabels } from '@/web/core/workflow/editor/WorkflowFieldScope';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { CodeNode } from '@fastgpt/global/core/workflow/template/system/sandbox';
import { WorkflowStart } from '@fastgpt/global/core/workflow/template/system/workflowStart';
import { TextEditorNode } from '@fastgpt/global/core/workflow/template/system/textEditor';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { filterSensitiveNodesData, storeNode2FlowNode } from '@/web/core/workflow/utils';
import { ChatTestPropsSchema } from '@fastgpt/global/openapi/core/chat/completion/api';

const canvasNodes = (
  nodes: { data: Omit<FlowNodeItemType, 'id'>; position: { x: number; y: number } }[]
) =>
  nodes.map(({ data, position }) => ({
    id: data.nodeId,
    data: { ...data, id: data.nodeId },
    position
  }));

const parseChatTestWorkflow = (nodes: any[]) =>
  ChatTestPropsSchema.safeParse({
    messages: [],
    nodes,
    edges: [],
    chatConfig: {},
    appId: '68ad85a7463006c963799a05',
    appName: 'Test app',
    chatId: 'chat-1'
  });

describe('WorkflowComponents utils', () => {
  describe('uiWorkflow2StoreWorkflow', () => {
    it.each([
      {
        flowNodeType: FlowNodeTypeEnum.tool,
        version: '1.2.3',
        versionLabel: '1.2.3',
        isLatestVersion: true
      },
      {
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        version: 'published-version-id',
        versionLabel: 'Initial release',
        isLatestVersion: false
      },
      {
        flowNodeType: FlowNodeTypeEnum.toolSet,
        version: '',
        versionLabel: undefined,
        isLatestVersion: true
      }
    ])(
      'preserves $flowNodeType version metadata through sanitized JSON export and import',
      ({ flowNodeType, ...versionMetadata }) => {
        const t = ((key: string) => key) as any;
        const node = storeNode2FlowNode({
          item: {
            nodeId: 'tool-node',
            name: 'Tool',
            flowNodeType,
            pluginId: 'systemTool-search',
            ...versionMetadata,
            inputs: [],
            outputs: []
          },
          t
        });
        const workflow = uiWorkflow2StoreWorkflow({ nodes: [node], edges: [] });
        const exportedConfig = JSON.parse(
          JSON.stringify({
            ...workflow,
            nodes: filterSensitiveNodesData(workflow.nodes),
            chatConfig: {}
          })
        );
        const importedWorkflow = migrateWorkflowToCurrent(exportedConfig);
        const restoredNode = storeNode2FlowNode({ item: importedWorkflow.nodes[0], t });

        expect({
          version: restoredNode.data.version,
          versionLabel: restoredNode.data.versionLabel,
          isLatestVersion: restoredNode.data.isLatestVersion
        }).toEqual(versionMetadata);
      }
    );

    it('should convert UI workflow to store workflow', () => {
      const mockHandleList = [{ getAttribute: () => 'source1' }, { getAttribute: () => 'target1' }];

      const mockQuerySelector = vi.fn().mockReturnValue({
        querySelectorAll: () => mockHandleList
      });

      global.document = {
        querySelector: mockQuerySelector
      } as any;

      const nodes = canvasNodes([
        {
          data: {
            nodeId: '1',
            parentNodeId: 'parent1',
            name: 'Node 1',
            intro: 'Intro 1',
            avatar: 'avatar1',
            flowNodeType: FlowNodeTypeEnum.textEditor,
            metadataLocale: 'zh-CN' as const,
            showStatus: true,
            version: '1',
            inputs: [],
            outputs: [],
            isFolded: false,
            pluginId: 'plugin1',
            toolConfig: {},
            catchError: false
          },
          position: { x: 100, y: 100 }
        },
        {
          data: {
            nodeId: '2',
            name: 'Node 2',
            intro: 'Intro 2',
            avatar: 'avatar2',
            flowNodeType: FlowNodeTypeEnum.textEditor,
            showStatus: true,
            inputs: [],
            outputs: []
          },
          position: { x: 300, y: 100 }
        }
      ]);

      const edges = [
        {
          id: 'edge-1',
          source: '1',
          target: '2',
          sourceHandle: 'source1',
          targetHandle: 'target1'
        }
      ];

      const result = uiWorkflow2StoreWorkflow({ nodes, edges });

      expect(result.nodes[0]).toMatchObject({
        nodeId: '1',
        parentNodeId: 'parent1',
        name: 'Node 1',
        intro: 'Intro 1',
        avatar: 'avatar1',
        flowNodeType: FlowNodeTypeEnum.textEditor,
        metadataLocale: 'zh-CN',
        position: { x: 100, y: 100 }
      });

      expect(result.edges).toHaveLength(1);
      expect(result.edges[0]).toMatchObject({
        source: '1',
        target: '2',
        sourceHandle: 'source1',
        targetHandle: 'target1'
      });
    });

    it('preserves expanded and stored Agent tools without requiring display-only metadata', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'agent',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: '',
                renderTypeList: [],
                value: [
                  {
                    id: 'search',
                    pluginId: 'search',
                    name: 'Search',
                    avatar: 'icon/search',
                    flowNodeType: FlowNodeTypeEnum.tool,
                    intro: '',
                    templateType: 'personalTool',
                    version: '1.0.0',
                    metadataLocale: 'zh-CN',
                    inputs: []
                  },
                  {
                    id: 'deleted-tool',
                    pluginId: 'deleted-tool',
                    name: 'Deleted Tool',
                    avatar: 'icon/deleted',
                    flowNodeType: FlowNodeTypeEnum.tool,
                    intro: '',
                    templateType: 'personalTool',
                    version: '1.0.0',
                    inputs: [],
                    rawInputs: [{ key: 'query', mode: 'agentGenerated' }],
                    config: { apiKey: 'secret-val' },
                    outputs: [],
                    pluginData: { error: 'tool_missing' }
                  },
                  {
                    id: 'imported-sparse-tool',
                    name: 'Imported Sparse Tool',
                    avatar: 'icon/sparse',
                    version: '1.0.0',
                    inputs: [{ key: 'topic', mode: 'manual' }],
                    config: { topic: 'ai' }
                  }
                ]
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({ nodes, edges: [] });

      expect(result.nodes[0].inputs[0].value).toEqual([
        expect.objectContaining({
          id: 'search',
          name: 'Search',
          avatar: 'icon/search',
          metadataLocale: 'zh-CN'
        }),
        expect.objectContaining({
          id: 'deleted-tool',
          name: 'Deleted Tool',
          avatar: 'icon/deleted',
          inputs: [{ key: 'query', mode: 'agentGenerated' }],
          config: { apiKey: 'secret-val' }
        }),
        expect.objectContaining({
          id: 'imported-sparse-tool',
          name: 'Imported Sparse Tool',
          avatar: 'icon/sparse',
          inputs: [{ key: 'topic', mode: 'manual' }],
          config: { topic: 'ai' }
        })
      ]);
    });

    it('normalizes full NodeIO Agent tools without requiring flowNodeType', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'agent',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: '',
                renderTypeList: [],
                value: [
                  {
                    id: 'systemTool-delay',
                    name: 'Delay',
                    version: '1.0',
                    inputs: [
                      {
                        key: 'ms',
                        renderTypeList: [
                          FlowNodeInputTypeEnum.agentGenerated,
                          FlowNodeInputTypeEnum.numberInput
                        ],
                        selectedType: FlowNodeInputTypeEnum.numberInput,
                        value: 1000
                      }
                    ],
                    config: {}
                  }
                ]
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const value = uiWorkflow2StoreWorkflow({ nodes, edges: [] }).nodes[0].inputs[0].value as any;

      expect(value[0]).toMatchObject({
        id: 'systemTool-delay',
        inputs: [{ key: 'ms', mode: 'manual' }],
        config: { ms: 1000 }
      });
      expect(value[0]).not.toHaveProperty('flowNodeType');
    });

    it('keeps empty-input Agent tools valid for chat test requests', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'agent',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: '',
                renderTypeList: [],
                value: [
                  {
                    id: 'search',
                    pluginId: 'search',
                    name: 'Search',
                    avatar: 'icon/search',
                    flowNodeType: FlowNodeTypeEnum.tool,
                    intro: '',
                    templateType: 'personalTool',
                    version: '1.0.0',
                    metadataLocale: 'zh-CN',
                    inputs: []
                  }
                ]
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const storedNode = uiWorkflow2StoreWorkflow({ nodes, edges: [] }).nodes[0];
      const value = storedNode.inputs[0].value as any;

      expect(value[0].config).toEqual({});
      expect(parseChatTestWorkflow([storedNode]).success).toBe(true);
    });

    it('prefers current NodeIO values over stale tool config when saving', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'agent',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: '',
                renderTypeList: [],
                value: [
                  {
                    id: 'search',
                    pluginId: 'search',
                    name: 'Search',
                    avatar: 'icon/search',
                    flowNodeType: FlowNodeTypeEnum.tool,
                    intro: '',
                    templateType: 'personalTool',
                    version: '1.0.0',
                    inputs: [
                      {
                        key: 'query',
                        renderTypeList: [FlowNodeInputTypeEnum.input],
                        selectedType: FlowNodeInputTypeEnum.input,
                        value: 'edited'
                      }
                    ],
                    config: { query: 'old' },
                    outputs: []
                  }
                ]
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const value = uiWorkflow2StoreWorkflow({ nodes, edges: [] }).nodes[0].inputs[0].value as any;

      expect(value[0].inputs).toEqual([{ key: 'query', mode: 'manual' }]);
      expect(value[0].config).toEqual({ query: 'edited' });
    });

    it('keeps the missing-inputs Agent tool marker unchanged', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'agent',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: '',
                renderTypeList: [],
                value: [
                  {
                    id: 'legacy-tool',
                    config: { query: 'saved' }
                  }
                ]
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const value = uiWorkflow2StoreWorkflow({ nodes, edges: [] }).nodes[0].inputs[0].value as any;

      expect(value).toEqual([{ id: 'legacy-tool', config: { query: 'saved' } }]);
    });

    it('should keep valid edges when ReactFlow handles have not mounted yet', () => {
      const mockQuerySelector = vi.fn().mockReturnValue({
        querySelectorAll: () => []
      });

      global.document = {
        querySelector: mockQuerySelector
      } as any;

      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'sourceNode',
            name: 'Source',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.chatNode,
            showStatus: true,
            inputs: [],
            outputs: [],
            isFolded: false
          },
          position: { x: 0, y: 0 }
        },
        {
          data: {
            nodeId: 'targetNode',
            name: 'Target',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            showStatus: true,
            inputs: [],
            outputs: []
          },
          position: { x: 300, y: 0 }
        }
      ]);

      const edges = [
        {
          id: 'edge-1',
          source: 'sourceNode',
          target: 'targetNode',
          sourceHandle: 'sourceNode-source-right',
          targetHandle: 'targetNode-target-left'
        }
      ];

      const result = uiWorkflow2StoreWorkflow({ nodes, edges });

      expect(result.edges).toEqual([
        {
          source: 'sourceNode',
          target: 'targetNode',
          sourceHandle: 'sourceNode-source-right',
          targetHandle: 'targetNode-target-left'
        }
      ]);
    });

    it('should filter malformed edges that cannot be restored', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'sourceNode',
            name: 'Source',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.chatNode,
            showStatus: true,
            inputs: [],
            outputs: []
          },
          position: { x: 0, y: 0 }
        },
        {
          data: {
            nodeId: 'targetNode',
            name: 'Target',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            showStatus: true,
            inputs: [],
            outputs: []
          },
          position: { x: 300, y: 0 }
        }
      ]);

      const edges = [
        {
          id: 'edge-1',
          source: 'sourceNode',
          target: 'targetNode',
          sourceHandle: '',
          targetHandle: 'targetNode-target-left'
        },
        {
          id: 'edge-2',
          source: 'sourceNode',
          target: 'missingNode',
          sourceHandle: 'sourceNode-source-right',
          targetHandle: 'missingNode-target-left'
        },
        {
          id: 'edge-3',
          source: 'sourceNode',
          target: 'targetNode',
          sourceHandle: 'sourceNode-source-right',
          targetHandle: 'targetNode-target-left'
        }
      ];

      const result = uiWorkflow2StoreWorkflow({ nodes, edges });

      expect(result.edges).toEqual([
        {
          source: 'sourceNode',
          target: 'targetNode',
          sourceHandle: 'sourceNode-source-right',
          targetHandle: 'targetNode-target-left'
        }
      ]);
    });

    it('should keep selected skill snapshot for later server-side save formatting', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'agentNode',
            name: 'Agent',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.agent,
            showStatus: true,
            inputs: [
              {
                key: NodeInputKeyEnum.skills,
                label: 'Skills',
                renderTypeList: [FlowNodeInputTypeEnum.hidden],
                value: [
                  {
                    skillId: 'skill-1',
                    name: 'Deleted Skill',
                    description: '',
                    isDeleted: true
                  },
                  {
                    skillId: 'skill-2',
                    name: 'Normal Skill',
                    description: ''
                  }
                ]
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({ nodes, edges: [] });

      expect(result.nodes[0].inputs[0].value).toEqual([
        {
          skillId: 'skill-1',
          name: 'Deleted Skill',
          description: '',
          isDeleted: true
        },
        {
          skillId: 'skill-2',
          name: 'Normal Skill',
          description: ''
        }
      ]);
    });

    it('should keep dataset reference value when saving workflow', () => {
      const referenceValue = ['sourceNode', 'datasets'];
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'sourceNode',
            name: 'Source',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            showStatus: true,
            inputs: [],
            outputs: [
              {
                id: 'datasets',
                key: 'datasets',
                label: 'Datasets',
                type: FlowNodeOutputTypeEnum.static,
                valueType: WorkflowIOValueTypeEnum.arrayObject
              }
            ]
          },
          position: { x: 0, y: 0 }
        },
        {
          data: {
            nodeId: 'datasetNode',
            name: 'Dataset Search',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
            showStatus: true,
            inputs: [
              {
                key: NodeInputKeyEnum.datasetSelectList,
                label: '',
                renderTypeList: [
                  FlowNodeInputTypeEnum.selectDataset,
                  FlowNodeInputTypeEnum.reference
                ],
                selectedType: FlowNodeInputTypeEnum.reference,
                valueType: WorkflowIOValueTypeEnum.arrayObject,
                value: referenceValue
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({
        nodes,
        edges: [
          {
            id: 'edge-1',
            source: 'sourceNode',
            target: 'datasetNode',
            sourceHandle: 'sourceNode-source-right',
            targetHandle: 'datasetNode-target-left'
          }
        ]
      });

      expect(result.nodes[1].inputs[0].value).toEqual(referenceValue);
    });

    it('should keep unselectable reference values when saving workflow', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'sourceNode',
            name: 'Source',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            showStatus: true,
            inputs: [],
            outputs: [
              {
                id: 'text',
                key: 'text',
                label: 'Text',
                type: FlowNodeOutputTypeEnum.static,
                valueType: WorkflowIOValueTypeEnum.string
              },
              {
                id: 'files',
                key: 'files',
                label: 'Files',
                type: FlowNodeOutputTypeEnum.static,
                valueType: WorkflowIOValueTypeEnum.arrayString
              },
              {
                id: 'count',
                key: 'count',
                label: 'Count',
                type: FlowNodeOutputTypeEnum.static,
                valueType: WorkflowIOValueTypeEnum.number
              }
            ]
          },
          position: { x: 0, y: 0 }
        },
        {
          data: {
            nodeId: 'targetNode',
            name: 'Target',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.chatNode,
            showStatus: true,
            inputs: [
              {
                key: 'validSingleReference',
                label: '',
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                valueType: WorkflowIOValueTypeEnum.string,
                value: ['sourceNode', 'text']
              },
              {
                key: 'invalidSingleReference',
                label: '',
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                valueType: WorkflowIOValueTypeEnum.string,
                value: ['missingNode', 'text']
              },
              {
                key: 'multipleReferences',
                label: '',
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                valueType: WorkflowIOValueTypeEnum.arrayString,
                value: [
                  ['sourceNode', 'files'],
                  ['sourceNode', 'count'],
                  ['missingNode', 'files']
                ]
              },
              {
                key: 'textareaValue',
                label: '',
                renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.textarea],
                selectedType: FlowNodeInputTypeEnum.textarea,
                valueType: WorkflowIOValueTypeEnum.string,
                value: '{{missingNode.text}}'
              }
            ],
            outputs: []
          },
          position: { x: 300, y: 0 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({
        nodes,
        edges: [
          {
            id: 'edge-1',
            source: 'sourceNode',
            target: 'targetNode',
            sourceHandle: 'sourceNode-source-right',
            targetHandle: 'targetNode-target-left'
          }
        ]
      });
      const storedInputs = result.nodes[1].inputs;

      expect(storedInputs.find((input) => input.key === 'validSingleReference')?.value).toEqual([
        'sourceNode',
        'text'
      ]);
      // 失效引用原样持久化：抹掉它会让 Reference Snapshots 失去 consumer，
      // 重开后连“这里曾引用过什么”都无从展示。
      expect(storedInputs.find((input) => input.key === 'invalidSingleReference')?.value).toEqual([
        'missingNode',
        'text'
      ]);
      expect(storedInputs.find((input) => input.key === 'multipleReferences')?.value).toEqual([
        ['sourceNode', 'files'],
        ['sourceNode', 'count'],
        ['missingNode', 'files']
      ]);
      expect(storedInputs.find((input) => input.key === 'textareaValue')?.value).toBe(
        '{{missingNode.text}}'
      );
    });

    it('should keep loop custom output references to child nodes', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'loopNode',
            name: 'Loop',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.loopRun,
            showStatus: true,
            inputs: [
              {
                key: 'customOutput',
                label: 'Custom output',
                canEdit: true,
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                valueType: WorkflowIOValueTypeEnum.string,
                value: ['childNode', 'result']
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        },
        {
          data: {
            nodeId: 'childNode',
            parentNodeId: 'loopNode',
            name: 'Child',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.chatNode,
            showStatus: true,
            inputs: [],
            outputs: [
              {
                id: 'result',
                key: 'result',
                label: 'Result',
                type: FlowNodeOutputTypeEnum.static,
                valueType: WorkflowIOValueTypeEnum.string
              }
            ]
          },
          position: { x: 100, y: 100 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({ nodes, edges: [] });

      expect(result.nodes[0].inputs[0].value).toEqual(['childNode', 'result']);
    });

    it('should keep code node custom input references to its own tool params', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'codeNode',
            name: 'Code',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.code,
            showStatus: true,
            inputs: [
              {
                key: 'arg1',
                label: 'arg1',
                canEdit: true,
                defaultToAgentGenerated: true,
                renderTypeList: [FlowNodeInputTypeEnum.addInputParam],
                valueType: WorkflowIOValueTypeEnum.string
              },
              {
                key: 'customInput',
                label: 'customInput',
                canEdit: true,
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                valueType: WorkflowIOValueTypeEnum.any,
                value: ['codeNode', 'arg1']
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({ nodes, edges: [] });

      expect(result.nodes[0].inputs.find((input) => input.key === 'customInput')?.value).toEqual([
        'codeNode',
        'arg1'
      ]);
    });

    it('should preserve a canonical input selection when saving workflow', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'toolNode',
            name: 'Tool',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.toolCall,
            showStatus: true,
            inputs: [
              {
                key: 'query',
                label: '',
                renderTypeList: [FlowNodeInputTypeEnum.input],
                selectedType: FlowNodeInputTypeEnum.input,
                value: 'test'
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({ nodes, edges: [] });

      expect(result.nodes[0].inputs[0].selectedType).toBe(FlowNodeInputTypeEnum.input);
    });

    it('should keep selected dataset snapshot for later server-side save formatting', () => {
      const nodes = canvasNodes([
        {
          data: {
            nodeId: 'datasetNode',
            name: 'Dataset Search',
            intro: '',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
            showStatus: true,
            inputs: [
              {
                key: NodeInputKeyEnum.datasetSelectList,
                label: '',
                renderTypeList: [
                  FlowNodeInputTypeEnum.selectDataset,
                  FlowNodeInputTypeEnum.reference
                ],
                selectedType: FlowNodeInputTypeEnum.selectDataset,
                value: [
                  {
                    datasetId: 'dataset-1',
                    avatar: 'avatar.png',
                    name: 'Deleted Dataset',
                    vectorModel: {
                      model: 'text-embedding'
                    },
                    isDeleted: true
                  }
                ]
              }
            ],
            outputs: []
          },
          position: { x: 0, y: 0 }
        }
      ]);

      const result = uiWorkflow2StoreWorkflow({ nodes, edges: [] });

      expect(result.nodes[0].inputs[0].value).toEqual([
        {
          datasetId: 'dataset-1',
          avatar: 'avatar.png',
          name: 'Deleted Dataset',
          vectorModel: {
            model: 'text-embedding'
          },
          isDeleted: true
        }
      ]);
    });
  });

  describe('filterExportModules', () => {
    it('should filter dataset search node values', () => {
      const modules = [
        {
          nodeId: 'node',
          name: 'Node',
          outputs: [],
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: 'Datasets',
              renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
              value: ['dataset1']
            }
          ]
        }
      ];

      const result = filterExportModules(modules);
      const parsed = JSON.parse(result);

      expect(parsed[0].inputs[0].value).toEqual([]);
    });

    it('should not modify non-dataset nodes', () => {
      const modules = [
        {
          nodeId: 'node',
          name: 'Node',
          outputs: [],
          flowNodeType: FlowNodeTypeEnum.textEditor,
          inputs: [
            {
              key: 'someKey',
              label: 'Input',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              value: ['value1']
            }
          ]
        }
      ];

      const result = filterExportModules(modules);
      const parsed = JSON.parse(result);

      expect(parsed[0].inputs[0].value).toEqual(['value1']);
    });

    it('should filter skills, tools, datasets and prompt mentions for Agent nodes', () => {
      const nodes = [
        {
          nodeId: 'agent',
          name: 'Agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          position: { x: 0, y: 0 },
          inputs: [
            {
              key: NodeInputKeyEnum.skills,
              label: '',
              renderTypeList: [],
              value: [{ skillId: 'skill-1', name: 'Skill 1' }]
            },
            {
              key: NodeInputKeyEnum.selectedTools,
              label: '',
              renderTypeList: [],
              value: [{ id: 'tool-1', name: 'Tool 1' }]
            },
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: '',
              renderTypeList: [],
              value: [{ datasetId: 'dataset-1' }]
            },
            {
              key: NodeInputKeyEnum.datasetParams,
              label: '',
              renderTypeList: [],
              value: {
                datasets: [{ datasetId: 'dataset-1' }],
                similarity: 0.4
              }
            },
            {
              key: NodeInputKeyEnum.aiSystemPrompt,
              label: '',
              renderTypeList: [],
              value: '请结合 {{@dataset-1@}} 和 {{@skill-1@}} 回答 {{$start.userChatInput$}}'
            }
          ],
          outputs: []
        }
      ] as any;

      const filtered = filterSensitiveNodesData(nodes);
      const inputMap = new Map(filtered[0].inputs.map((item: any) => [item.key, item.value]));

      expect(inputMap.get(NodeInputKeyEnum.skills)).toEqual([]);
      expect(inputMap.get(NodeInputKeyEnum.selectedTools)).toEqual([]);
      expect(inputMap.get(NodeInputKeyEnum.datasetSelectList)).toEqual([]);
      expect(inputMap.get(NodeInputKeyEnum.datasetParams)).toEqual({
        datasets: [],
        similarity: 0.4
      });
      expect(inputMap.get(NodeInputKeyEnum.aiSystemPrompt)).toBe(
        '请结合  和  回答 {{$start.userChatInput$}}'
      );

      const referenceNodes = [
        {
          nodeId: 'agent-ref',
          flowNodeType: FlowNodeTypeEnum.agent,
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: '',
              renderTypeList: [
                FlowNodeInputTypeEnum.selectDataset,
                FlowNodeInputTypeEnum.reference
              ],
              selectedType: FlowNodeInputTypeEnum.reference,
              value: ['upstream_node', 'datasets_out']
            }
          ],
          outputs: []
        }
      ] as any;
      const filteredRef = filterSensitiveNodesData(referenceNodes);
      expect(filteredRef[0].inputs[0].value).toEqual(['upstream_node', 'datasets_out']);
    });
  });
  describe('getEditorVariables', () => {
    it('should return variables for node', () => {
      const nodeId = 'node1';
      const nodeList: FlowNodeItemType[] = [
        {
          id: 'node1',
          nodeId: 'node1',
          flowNodeType: FlowNodeTypeEnum.textEditor,
          name: 'Node 1',
          avatar: 'avatar1',
          inputs: [
            {
              key: 'input1',
              label: 'Input 1',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              canEdit: true
            }
          ],
          outputs: []
        }
      ];
      const t = ((key: string) => key) as TFunction;

      const result = getEditorVariables({
        nodeId,
        getNodeById: (nodeId) => nodeList.find((node) => node.nodeId === nodeId),
        chatConfig: {},
        t,
        getSourceNodeIds: () => []
      });

      expect(result[0]).toEqual({
        key: 'input1',
        label: 'Input 1',
        parent: {
          id: 'node1',
          label: 'Node 1',
          avatar: 'avatar1'
        }
      });
    });

    it('should return empty array when node not found', () => {
      const result = getEditorVariables({
        nodeId: 'nonexistent',
        getNodeById: () => undefined,
        chatConfig: {},
        t: ((key: string) => key) as TFunction,
        getSourceNodeIds: () => []
      });

      expect(result).toEqual([]);
    });

    it('restores a deleted template output label with a legacy output ID', () => {
      const output = { ...TextEditorNode.outputs[0], id: 'legacy-result' };
      const field = { nodeId: 'answer', fieldKey: NodeInputKeyEnum.answerText };
      const runtime = createWorkflowEditor({
        nodes: [
          { ...TextEditorNode, nodeId: 'source', name: 'Source', outputs: [output] },
          {
            nodeId: field.nodeId,
            name: 'Answer',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            inputs: [
              {
                key: field.fieldKey,
                label: 'Answer',
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                value: ['source', output.id]
              }
            ],
            outputs: []
          }
        ],
        edges: [
          {
            source: 'source',
            target: field.nodeId,
            sourceHandle: 'source-source-right',
            targetHandle: 'answer-target-left'
          }
        ],
        chatConfig: {}
      });
      const t = (key: string) => (key === output.label ? '拼接结果' : key);
      expect(runtime.getReferenceOptions(field)).toContainEqual(
        expect.objectContaining({ reference: ['source', output.id], localizeOutputLabel: true })
      );

      expect(runtime.getWorkflowActions().removeNodes(['source']).ok).toBe(true);
      const saved = migrateWorkflowToCurrent(JSON.parse(JSON.stringify(runtime.getWorkflowData())));
      expect(saved.referenceSnapshots).toEqual([
        expect.objectContaining({
          reference: ['source', output.id],
          outputLabel: output.label,
          localizeOutputLabel: true
        })
      ]);
      const restored = createWorkflowEditor(saved);
      const label = (editor: typeof restored) =>
        getWorkflowReferenceDisplayLabels(editor.getField(field)?.references, t)?.[0]?.outputLabel;
      expect(label(restored)).toBe('拼接结果');

      const literal = createWorkflowEditor({
        ...saved,
        referenceSnapshots: [{ reference: ['source', output.id], outputLabel: output.label }]
      });
      expect(label(literal)).toBe(output.label);
    });

    it('should preserve custom labels while translating system variable labels', () => {
      const nodeList = [
        {
          id: 'node1',
          nodeId: 'node1',
          flowNodeType: FlowNodeTypeEnum.textEditor,
          name: 'Node 1',
          inputs: [],
          outputs: []
        }
      ] as FlowNodeItemType[];

      const result = getEditorVariables({
        nodeId: 'node1',
        getNodeById: (nodeId) => nodeList.find((node) => node.nodeId === nodeId),
        chatConfig: {
          variables: [
            { key: 'name', label: 'name', description: '', type: VariableInputEnum.input }
          ]
        },
        t: ((key: string) =>
          ({
            name: '名称',
            'workflow:use_user_id': '用户 ID'
          })[key] || key) as TFunction,
        getSourceNodeIds: () => []
      });

      expect(result.find((item) => item.key === 'name')?.label).toBe('name');
      expect(result.find((item) => item.key === 'userId')?.label).toBe('用户 ID');
    });

    it('localizes built-in output labels and preserves custom labels in live and historical references', () => {
      const codeOutputId = 'arg123';
      const customLabel = 'common:Delete';
      const userQuestionLabel = 'common:core.module.input.label.user question';
      const chatConfig = {
        variables: [
          { key: 'topic', label: customLabel, description: '', type: VariableInputEnum.input }
        ]
      };
      const field = { nodeId: 'answer', fieldKey: NodeInputKeyEnum.answerText };
      const t = ((key: string) =>
        ({ [userQuestionLabel]: '用户问题', [customLabel]: '删除' })[key] ?? key) as TFunction;
      const runtime = createWorkflowEditor({
        nodes: [
          { ...WorkflowStart, nodeId: 'start', name: '流程开始' },
          {
            ...CodeNode,
            nodeId: 'code',
            name: 'Code',
            outputs: [
              ...CodeNode.outputs,
              {
                id: codeOutputId,
                key: customLabel,
                label: customLabel,
                type: FlowNodeOutputTypeEnum.dynamic
              }
            ]
          },
          {
            nodeId: field.nodeId,
            name: 'Answer',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            inputs: [
              {
                key: field.fieldKey,
                label: 'Answer',
                renderTypeList: [FlowNodeInputTypeEnum.textarea],
                value: `{{$start.${NodeOutputKeyEnum.userChatInput}$}} {{$code.${codeOutputId}$}} {{$${VARIABLE_NODE_ID}.topic$}}`
              }
            ],
            outputs: []
          }
        ],
        edges: [
          {
            source: 'start',
            target: 'code',
            sourceHandle: 'start-source-right',
            targetHandle: 'code-target-left'
          },
          {
            source: 'code',
            target: field.nodeId,
            sourceHandle: 'code-source-right',
            targetHandle: 'answer-target-left'
          }
        ],
        chatConfig
      });

      const variables = getEditorVariables({
        nodeId: field.nodeId,
        getNodeById: (nodeId) => (nodeId ? runtime.getNode(nodeId) : undefined),
        chatConfig,
        t,
        getSourceNodeIds: (nodeId) => runtime.getGraphQueries().getSourceNodeIds({ nodeId })
      });
      expect(variables.find(({ key }) => key === NodeOutputKeyEnum.userChatInput)?.label).toBe(
        '用户问题'
      );
      expect(variables.find(({ key }) => key === codeOutputId)?.label).toBe(customLabel);
      expect(variables.find(({ key }) => key === 'topic')?.label).toBe(customLabel);

      expect(
        runtime.dispatch([
          { type: 'removeNodes', nodeIds: ['code'] },
          { type: 'updateChatConfig', chatConfig: { variables: [] } }
        ]).ok
      ).toBe(true);
      const references = runtime.getField(field)?.references;
      expect(getWorkflowReferenceDisplayLabels(references, t)).toMatchObject([
        { code: 'unreachable_reference', outputLabel: '用户问题' },
        { code: 'invalid_reference', outputLabel: customLabel },
        { code: 'invalid_reference', outputLabel: customLabel }
      ]);
      expect(references?.[0].outputLabel).toBe(userQuestionLabel);
    });
  });
});
