import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { WorkflowSuspendResult } from '@fastgpt/service/core/workflow/checkpoint/type';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { dispatchRunPlugin as dispatchRunPluginWithoutContext } from '@fastgpt/service/core/workflow/dispatch/plugin/run';
import { dispatchPlugin as dispatchAgentPluginWithoutContext } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { createTestVariableContext, createTestWorkflowDispatch } from './context/fixtures';
import {
  graphEdge,
  graphNode,
  graphReference,
  graphValues,
  runGraph
} from './testUtils/workflowGraph';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { mockCreateLLMResponseQueue, text, toolCall } from '../../ai/llm/agentLoop/_mocks/llmQueue';

const mocks = vi.hoisted(() => ({
  llm: vi.fn(),
  compress: vi.fn(),
  getLLMModelData: vi.fn(),
  getAgentRuntimeTools: vi.fn(),
  loadChildWorkflowWithResource: vi.fn(),
  getSystemToolWorkflowRuntime: vi.fn(),
  checkTeamAIPoints: vi.fn(),
  getUserChatInfo: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: mocks.llm
}));

vi.mock('@fastgpt/service/core/ai/llm/compress', () => ({
  compressRequestMessages: mocks.compress,
  compressToolResponse: async ({ response }: { response: string }) => ({ compressed: response })
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: async () => 100
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: () => ({ totalPoints: 0 })
}));

vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: vi.fn(async () => ({ handle: {}, models: [] })),
  getAuthorizedModelIds: vi.fn(async () => new Set())
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  getSystemModelHandle: async () => ({
    ...(await (
      await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()
    ).getSystemModelHandle()),
    getModelData: mocks.getLLMModelData,
    getLLMModelData: mocks.getLLMModelData
  }),
  getTeamModelHandle: async () => ({
    ...(await (
      await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()
    ).getSystemModelHandle()),
    getModelData: mocks.getLLMModelData,
    getLLMModelData: mocks.getLLMModelData
  })
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils', () => ({
  getAgentRuntimeTools: mocks.getAgentRuntimeTools
}));

vi.mock('@fastgpt/service/core/workflow/resource/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/resource/service')>()),
  loadChildWorkflowWithResource: mocks.loadChildWorkflowWithResource
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolWorkflowRuntime: mocks.getSystemToolWorkflowRuntime
    })
  }
}));

vi.mock('@fastgpt/service/support/permission/teamLimit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/permission/teamLimit')>()),
  checkTeamAIPoints: mocks.checkTeamAIPoints
}));

vi.mock('@fastgpt/service/support/user/team/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/team/utils')>()),
  getUserChatInfo: mocks.getUserChatInfo
}));

const dispatchRunPlugin = createTestWorkflowDispatch(dispatchRunPluginWithoutContext);
const dispatchAgentPlugin = createTestWorkflowDispatch(dispatchAgentPluginWithoutContext);

const buildResumeContext = (suspendResult: WorkflowSuspendResult, interruptIndex = 0) => {
  const scopes = JSON.parse(JSON.stringify(suspendResult.scopes));
  const pendingInterrupts = JSON.parse(JSON.stringify(suspendResult.pendingInterrupts));
  return createWorkflowCheckpointContext({
    checkpoint: { scopes, pendingInterrupts },
    answeringInterrupt: pendingInterrupts[interruptIndex]
  });
};

const cloneFreshGraph = (nodes: RuntimeNodeItemType[], edges: RuntimeEdgeItemType[]) => ({
  nodes: structuredClone(nodes).map((node) => ({ ...node, isEntry: false })),
  edges: structuredClone(edges).map((edge) => ({ ...edge, status: 'waiting' as const }))
});

const makeAnswerNode = (id: string, template: string) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.answerNode,
    inputs: [
      {
        key: NodeInputKeyEnum.answerText,
        label: 'text',
        value: template,
        renderTypeList: [FlowNodeInputTypeEnum.textarea],
        selectedType: FlowNodeInputTypeEnum.textarea,
        valueType: WorkflowIOValueTypeEnum.string
      }
    ]
  });

const makeLoopStart = (id = 'loopStart') =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.loopRunStart,
    params: {
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.nestedStartInput]: undefined,
      [NodeInputKeyEnum.nestedStartIndex]: undefined
    },
    outputs: [NodeOutputKeyEnum.currentItem, NodeOutputKeyEnum.currentIndex]
  });

const makeChildAppPayload = (
  id: string,
  nodes: RuntimeNodeItemType[],
  edges: RuntimeEdgeItemType[]
) => ({
  appData: {
    _id: id,
    name: id,
    avatar: '',
    teamId: '654a4107c32f3bf5f998452f',
    tmbId: '65ab7007462ada7dbb899948'
  },
  childVersion: {
    nodes,
    edges,
    chatConfig: { variables: [] },
    resources: []
  },
  resourceContext: { isRoot: false, resourceMap: new Map() }
});

const makeAgentNode = ({
  id = 'agent_node',
  isEntry = true,
  selectedTools = [],
  userChatInput = 'Start task',
  systemPrompt = 'You are a test agent.'
}: {
  id?: string;
  isEntry?: boolean;
  selectedTools?: unknown[];
  userChatInput?: string;
  systemPrompt?: string;
} = {}) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.agent,
    isEntry,
    params: {
      [NodeInputKeyEnum.aiModelId]: '68ad85a7463006c963799a41',
      systemPrompt,
      userChatInput,
      agent_selectedTools: selectedTools,
      skills: [],
      useAgentSandbox: false,
      aiChatReasoning: false,
      isResponseAnswerText: true
    },
    outputs: [NodeOutputKeyEnum.answerText]
  });

const makeSubAppToolMeta = (id: string, name: string) => ({
  type: 'workflow' as const,
  id,
  name,
  avatar: '',
  params: {},
  agentGeneratedInputKeys: ['userChatInput'],
  requestSchema: {
    type: 'function' as const,
    function: {
      name: id,
      description: name,
      parameters: {
        type: 'object',
        properties: { userChatInput: { type: 'string' } }
      }
    }
  }
});

const makeAskArgs = (question: string, options: string[]) => ({
  reason: 'Need clarification',
  blockerType: 'user_choice',
  questions: [
    {
      question,
      options: options.map((value) => ({ summary: value, value }))
    }
  ]
});

describe('WorkflowCheckpoint runtime integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    mocks.compress.mockImplementation(async ({ messages }) => ({ messages }));
    mocks.checkTeamAIPoints.mockResolvedValue(undefined);
    mocks.getUserChatInfo.mockResolvedValue({ externalProvider: {} });
    mocks.getAgentRuntimeTools.mockResolvedValue([]);
    mocks.getLLMModelData.mockImplementation(({ modelId, model }: any) => ({
      modelId: modelId ?? '68ad85a7463006c963799a41',
      model: model ?? 'gpt-5',
      name: model ?? 'gpt-5',
      config: {
        maxContext: 128000,
        maxResponse: 4096,
        quoteMaxToken: 30000,
        functionCall: true,
        toolChoice: true,
        reasoning: false
      }
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supports 3-layer nesting Root -> LoopRun(2 iters) -> AppModule -> UserSelect with 1x incremental nodeOutputs and scope cleanup', async () => {
    mocks.loadChildWorkflowWithResource.mockResolvedValue(
      makeChildAppPayload(
        'nested-child-app',
        [
          graphNode({
            id: 'childStart',
            type: FlowNodeTypeEnum.workflowStart,
            outputs: [NodeOutputKeyEnum.userChatInput]
          }),
          graphNode({
            id: 'childSelect',
            type: FlowNodeTypeEnum.userSelect,
            params: {
              [NodeInputKeyEnum.description]: 'Pick child option',
              [NodeInputKeyEnum.userSelectOptions]: [
                { key: 'optA', value: 'ChoiceA' },
                { key: 'optB', value: 'ChoiceB' }
              ]
            },
            outputs: [NodeOutputKeyEnum.selectResult]
          }),
          makeAnswerNode(
            'childAnswer',
            '{{$childStart.userChatInput$}}:{{$childSelect.selectResult$}}'
          )
        ],
        [
          graphEdge({ source: 'childStart', target: 'childSelect' }),
          graphEdge({ source: 'childSelect', target: 'childAnswer', handle: 'optA' }),
          graphEdge({ source: 'childSelect', target: 'childAnswer', handle: 'optB' })
        ]
      )
    );

    const nodes = [
      graphNode({
        id: 'outerNode',
        type: FlowNodeTypeEnum.toolParams,
        params: { greeting: 'hello-outer' },
        outputs: ['greeting'],
        isEntry: true
      }),
      graphNode({
        id: 'loop1',
        type: FlowNodeTypeEnum.loopRun,
        params: {
          [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
          [NodeInputKeyEnum.loopRunInputArray]: ['item1', 'item2'],
          [NodeInputKeyEnum.childrenNodeIdList]: ['loopStart', 'appNode']
        },
        inputs: [
          {
            key: 'lastChildAnswer',
            label: 'lastChildAnswer',
            canEdit: true,
            value: ['appNode', NodeOutputKeyEnum.answerText],
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            valueType: WorkflowIOValueTypeEnum.string
          }
        ],
        outputs: [
          {
            id: 'lastChildAnswer',
            key: 'lastChildAnswer',
            label: 'lastChildAnswer',
            type: FlowNodeOutputTypeEnum.dynamic,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ]
      }),
      makeLoopStart(),
      graphNode({
        id: 'appNode',
        type: FlowNodeTypeEnum.appModule,
        pluginId: 'nested-child-app',
        inputs: [
          graphReference({
            key: NodeInputKeyEnum.userChatInput,
            from: ['loopStart', NodeOutputKeyEnum.currentItem]
          })
        ],
        outputs: [NodeOutputKeyEnum.answerText, NodeOutputKeyEnum.history]
      }),
      graphNode({
        id: 'finalNode',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'fromOuter', from: ['outerNode', 'greeting'] }),
          graphReference({ key: 'fromLoop', from: ['loop1', 'lastChildAnswer'] })
        ],
        outputs: ['fromOuter', 'fromLoop']
      })
    ];
    const edges = [
      graphEdge({ source: 'outerNode', target: 'loop1' }),
      graphEdge({ source: 'loopStart', target: 'appNode' }),
      graphEdge({ source: 'loop1', target: 'finalNode' })
    ];

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts).toHaveLength(1);
    expect(suspend1.pendingInterrupts[0].scopePath).toBe(
      'root/loop1/body/appNode/child/childSelect'
    );
    expect(turn1.result.workflowInteractiveResponse).toMatchObject({
      type: 'userSelect',
      sourceNodeId: 'childSelect',
      status: 'pending'
    });
    // 1x incremental nodeOutputs: outerNode lives only in root.dag, not duplicated in inner scopes.
    expect(suspend1.scopes.root?.dag?.nodeOutputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeId: 'outerNode', key: 'greeting', value: 'hello-outer' })
      ])
    );
    expect(
      suspend1.scopes['root/loop1/body']?.dag?.nodeOutputs.some((i) => i.nodeId === 'outerNode')
    ).toBe(false);

    // Turn 2: answer iter 1 -> iter 2 must pause fresh (not re-consume ChoiceA) and not re-run outerNode.
    const turn2 = await runGraph({
      ...cloneFreshGraph(nodes, edges),
      overrides: {
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(suspend1),
        query: [{ text: { content: 'ChoiceA' } }]
      }
    });
    const suspend2 = turn2.result.workflowSuspendResult!;
    expect(suspend2.pendingInterrupts).toHaveLength(1);
    expect(suspend2.scopes['root/loop1']?.nodeState).toMatchObject({ iteration: 2 });
    expect(turn2.responses.some((r) => r.nodeId === 'outerNode')).toBe(false);

    // Turn 3: answer iter 2 -> finalNode receives both outer and loop outputs; scopes fully cleared.
    const fresh3 = cloneFreshGraph(nodes, edges);
    const resumeCtx3 = buildResumeContext(suspend2);
    const turn3 = await runGraph({
      ...fresh3,
      overrides: {
        variableContext: turn2.variableState,
        checkpointContext: resumeCtx3,
        query: [{ text: { content: 'ChoiceB' } }]
      }
    });
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(turn3.result.workflowRuntimeSummary.errorCount).toBe(0);
    expect(graphValues(fresh3.nodes.find((n) => n.nodeId === 'finalNode')!)).toEqual({
      fromOuter: 'hello-outer',
      fromLoop: '\nitem2:ChoiceB'
    });
    expect(resumeCtx3.snapshotScopes()).toEqual({});
  });

  it('preserves LoopRun pause-1 node outputs across a second pause in the same iteration', async () => {
    const nodes = [
      graphNode({
        id: 'loop1',
        type: FlowNodeTypeEnum.loopRun,
        isEntry: true,
        params: {
          [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
          [NodeInputKeyEnum.loopRunInputArray]: ['alpha'],
          [NodeInputKeyEnum.childrenNodeIdList]: [
            'loopStart',
            'node1',
            'select1',
            'node2',
            'form2',
            'combine'
          ]
        },
        inputs: [
          {
            key: 'combined',
            label: 'combined',
            canEdit: true,
            value: ['combine', 'summary'],
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            valueType: WorkflowIOValueTypeEnum.string
          }
        ],
        outputs: [
          {
            id: 'combined',
            key: 'combined',
            label: 'combined',
            type: FlowNodeOutputTypeEnum.dynamic,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ]
      }),
      makeLoopStart(),
      graphNode({
        id: 'node1',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'fromStart', from: ['loopStart', NodeOutputKeyEnum.currentItem] })
        ],
        outputs: ['fromStart']
      }),
      graphNode({
        id: 'select1',
        type: FlowNodeTypeEnum.userSelect,
        params: { [NodeInputKeyEnum.userSelectOptions]: [{ key: 'go', value: 'GO' }] },
        outputs: [NodeOutputKeyEnum.selectResult]
      }),
      graphNode({
        id: 'node2',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'picked', from: ['select1', NodeOutputKeyEnum.selectResult] })
        ],
        outputs: ['picked']
      }),
      graphNode({
        id: 'form2',
        type: FlowNodeTypeEnum.formInput,
        params: {
          userInputForms: [
            {
              key: 'note',
              label: 'note',
              type: FlowNodeInputTypeEnum.input,
              valueType: WorkflowIOValueTypeEnum.string,
              required: true
            }
          ]
        },
        outputs: ['note', NodeOutputKeyEnum.formInputResult]
      }),
      graphNode({
        id: 'combine',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'part1', from: ['node1', 'fromStart'] }),
          graphReference({ key: 'part2', from: ['node2', 'picked'] }),
          graphReference({ key: 'part3', from: ['form2', 'note'] })
        ],
        outputs: ['part1', 'part2', 'part3', 'summary']
      }),
      graphNode({
        id: 'endNode',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [graphReference({ key: 'val', from: ['loop1', 'combined'] })],
        outputs: ['val']
      })
    ];
    const edges = [
      graphEdge({ source: 'loopStart', target: 'node1' }),
      graphEdge({ source: 'node1', target: 'select1' }),
      graphEdge({ source: 'select1', target: 'node2', handle: 'go' }),
      graphEdge({ source: 'node2', target: 'form2' }),
      graphEdge({ source: 'form2', target: 'combine' }),
      graphEdge({ source: 'loop1', target: 'endNode' })
    ];

    const origToolParams = callbackMap[FlowNodeTypeEnum.toolParams];
    const node1Runs = vi.fn();
    vi.spyOn(callbackMap, FlowNodeTypeEnum.toolParams).mockImplementation(async (props) => {
      if (props.node.nodeId === 'node1') node1Runs();
      if (props.node.nodeId === 'combine') {
        const summary = `${props.params.part1}|${props.params.part2}|${props.params.part3}`;
        return {
          data: { ...props.params, summary },
          [DispatchNodeResponseKeyEnum.nodeResponse]: {
            toolParamsResult: { ...props.params, summary }
          }
        };
      }
      return origToolParams(props);
    });

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    expect(turn1.result.workflowInteractiveResponse?.type).toBe('userSelect');

    const turn2 = await runGraph({
      ...cloneFreshGraph(nodes, edges),
      overrides: {
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(turn1.result.workflowSuspendResult!),
        query: [{ text: { content: 'GO' } }]
      }
    });
    expect(turn2.result.workflowInteractiveResponse?.type).toBe('userInput');

    const fresh3 = cloneFreshGraph(nodes, edges);
    const turn3 = await runGraph({
      ...fresh3,
      overrides: {
        variableContext: turn2.variableState,
        checkpointContext: buildResumeContext(turn2.result.workflowSuspendResult!),
        query: [{ text: { content: JSON.stringify({ note: 'FINAL' }) } }]
      }
    });
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(node1Runs).toHaveBeenCalledTimes(1);
    expect(graphValues(fresh3.nodes.find((n) => n.nodeId === 'endNode')!)).toEqual({
      val: 'alpha|GO|FINAL'
    });
  });

  it('prevents infinite consumption when a cyclic graph re-enters the same userSelect nodeId', async () => {
    const nodes = [
      graphNode({ id: 'start', type: FlowNodeTypeEnum.workflowStart, isEntry: true }),
      graphNode({
        id: 'selectLoop',
        type: FlowNodeTypeEnum.userSelect,
        params: {
          [NodeInputKeyEnum.userSelectOptions]: [
            { key: 'again', value: 'again' },
            { key: 'done', value: 'done' }
          ]
        },
        outputs: [NodeOutputKeyEnum.selectResult]
      }),
      graphNode({
        id: 'finish',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({
            key: 'finalChoice',
            from: ['selectLoop', NodeOutputKeyEnum.selectResult]
          })
        ],
        outputs: ['finalChoice']
      })
    ];
    const edges = [
      graphEdge({ source: 'start', target: 'selectLoop' }),
      graphEdge({ source: 'selectLoop', target: 'selectLoop', handle: 'again' }),
      graphEdge({ source: 'selectLoop', target: 'finish', handle: 'done' })
    ];

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const turn2 = await runGraph({
      ...cloneFreshGraph(nodes, edges),
      overrides: {
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(turn1.result.workflowSuspendResult!),
        query: [{ text: { content: 'again' } }]
      }
    });
    expect(turn2.result.workflowSuspendResult?.pendingInterrupts).toHaveLength(1);
    expect(turn2.result.workflowInteractiveResponse?.sourceNodeId).toBe('selectLoop');
    expect(turn2.responses.some((r) => r.nodeId === 'finish')).toBe(false);

    const fresh3 = cloneFreshGraph(nodes, edges);
    const turn3 = await runGraph({
      ...fresh3,
      overrides: {
        variableContext: turn2.variableState,
        checkpointContext: buildResumeContext(turn2.result.workflowSuspendResult!),
        query: [{ text: { content: 'done' } }]
      }
    });
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(graphValues(fresh3.nodes.find((n) => n.nodeId === 'finish')!)).toEqual({
      finalChoice: 'done'
    });
  });

  it('handles parallel UserSelect + FormInput converging at Join with frozen skipNodeQueue and stripped unfinished histories', async () => {
    const nodes = [
      graphNode({ id: 'start', type: FlowNodeTypeEnum.workflowStart, isEntry: true }),
      graphNode({
        id: 'selectA',
        type: FlowNodeTypeEnum.userSelect,
        params: {
          [NodeInputKeyEnum.userSelectOptions]: [
            { key: 'yes', value: 'YES' },
            { key: 'no', value: 'NO' }
          ]
        },
        outputs: [NodeOutputKeyEnum.selectResult]
      }),
      graphNode({
        id: 'formB',
        type: FlowNodeTypeEnum.formInput,
        params: { userInputForms: [] },
        outputs: ['comment', NodeOutputKeyEnum.formInputResult]
      }),
      graphNode({
        id: 'joinJ',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'fromA', from: ['selectA', NodeOutputKeyEnum.selectResult] }),
          graphReference({ key: 'fromB', from: ['formB', 'comment'] })
        ],
        outputs: ['fromA', 'fromB']
      }),
      graphNode({ id: 'skippedOnNo', type: FlowNodeTypeEnum.toolParams, outputs: [] })
    ];
    const edges = [
      graphEdge({ source: 'start', target: 'selectA' }),
      graphEdge({ source: 'start', target: 'formB' }),
      graphEdge({ source: 'selectA', target: 'joinJ', handle: 'yes' }),
      graphEdge({ source: 'selectA', target: 'skippedOnNo', handle: 'no' }),
      graphEdge({ source: 'formB', target: 'joinJ' })
    ];

    const observedJoinHistories: ChatItemMiniType[][] = [];
    const origToolParams = callbackMap[FlowNodeTypeEnum.toolParams];
    vi.spyOn(callbackMap, FlowNodeTypeEnum.toolParams).mockImplementation(async (props) => {
      if (props.node.nodeId === 'joinJ') {
        observedJoinHistories.push(structuredClone(props.histories));
      }
      return origToolParams(props);
    });

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts.map((i) => i.sourceNodeId).sort()).toEqual([
      'formB',
      'selectA'
    ]);
    expect(turn1.result.workflowInteractiveResponse?.pendingInterruptCount).toBe(2);
    expect(turn1.responses.some((r) => r.nodeId === 'joinJ')).toBe(false);

    // Turn 2: answer selectA -> formB carried over, joinJ waits, skippedOnNo frozen in skipNodeQueue.
    const selectIdx = suspend1.pendingInterrupts.findIndex((i) => i.sourceNodeId === 'selectA');
    const turn2 = await runGraph({
      ...cloneFreshGraph(nodes, edges),
      overrides: {
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(suspend1, selectIdx),
        query: [{ text: { content: 'YES' } }]
      }
    });
    const suspend2 = turn2.result.workflowSuspendResult!;
    expect(suspend2.pendingInterrupts).toHaveLength(1);
    expect(suspend2.pendingInterrupts[0].sourceNodeId).toBe('formB');
    expect(turn2.responses.some((r) => r.nodeId === 'joinJ')).toBe(false);
    expect(suspend2.scopes.root?.dag?.skipNodeQueue?.some((i) => i.id === 'skippedOnNo')).toBe(
      true
    );

    // Turn 3: answer formB with unfinished interactive history -> stripped before joinJ runs once.
    const completedHistory: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'old q' } }] },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'old a' } }] }
    ];
    const fresh3 = cloneFreshGraph(nodes, edges);
    const resumeCtx3 = buildResumeContext(suspend2, 0);
    const turn3 = await runGraph({
      ...fresh3,
      overrides: {
        variableContext: turn2.variableState,
        checkpointContext: resumeCtx3,
        histories: [
          ...completedHistory,
          { obj: ChatRoleEnum.Human, value: [{ text: { content: 'trigger' } }] },
          {
            obj: ChatRoleEnum.AI,
            value: [{ interactive: turn2.result.workflowInteractiveResponse! }]
          }
        ],
        query: [{ text: { content: JSON.stringify({ comment: 'Approved' }) } }]
      }
    });
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(turn3.responses.some((r) => r.nodeId === 'selectA')).toBe(false);
    expect(turn3.responses.filter((r) => r.nodeId === 'joinJ')).toHaveLength(1);
    expect(observedJoinHistories).toEqual([completedHistory]);
    expect(graphValues(fresh3.nodes.find((n) => n.nodeId === 'joinJ')!)).toEqual({
      fromA: 'YES',
      fromB: 'Approved'
    });
    expect(resumeCtx3.snapshotScopes()).toEqual({});
  });

  it.each(['canvas', 'agent'] as const)(
    'pauses and resumes commercial plugin (%s) without false !pluginOutput error and charges fixed fee once on completion',
    async (caller) => {
      mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
        id: 'commercial-plugin',
        name: 'Commercial Plugin',
        avatar: '',
        nodes: [
          graphNode({
            id: 'pInput',
            type: FlowNodeTypeEnum.pluginInput,
            inputs: [
              {
                key: 'topic',
                label: 'topic',
                renderTypeList: [FlowNodeInputTypeEnum.input],
                valueType: WorkflowIOValueTypeEnum.string
              }
            ],
            outputs: ['topic']
          }),
          graphNode({
            id: 'pSelect',
            type: FlowNodeTypeEnum.userSelect,
            params: { [NodeInputKeyEnum.userSelectOptions]: [{ key: 'ok', value: 'Confirm' }] },
            outputs: [NodeOutputKeyEnum.selectResult]
          }),
          graphNode({
            id: 'pOutput',
            type: FlowNodeTypeEnum.pluginOutput,
            inputs: [
              {
                key: 'result',
                label: 'result',
                isToolOutput: true,
                value: ['pSelect', NodeOutputKeyEnum.selectResult],
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                valueType: WorkflowIOValueTypeEnum.string
              }
            ]
          })
        ],
        edges: [
          graphEdge({ source: 'pInput', target: 'pSelect' }),
          graphEdge({ source: 'pSelect', target: 'pOutput', handle: 'ok' })
        ],
        chatConfig: { variables: [] },
        currentCost: 10,
        hasTokenFee: true
      });

      const origInput = callbackMap[FlowNodeTypeEnum.pluginInput];
      const origOutput = callbackMap[FlowNodeTypeEnum.pluginOutput];
      vi.spyOn(callbackMap, FlowNodeTypeEnum.pluginInput).mockImplementation(async (props) => {
        props.usagePush([{ moduleName: 'pInput token', totalPoints: 3 }]);
        return origInput(props);
      });
      vi.spyOn(callbackMap, FlowNodeTypeEnum.pluginOutput).mockImplementation(async (props) => {
        props.usagePush([{ moduleName: 'pOutput token', totalPoints: 2 }]);
        return origOutput(props);
      });

      const sharedBase = {
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'parent-app',
          name: 'Parent',
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948'
        },
        runningUserInfo: {
          username: 'u',
          teamName: 't',
          memberName: 'm',
          contact: '',
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948'
        },
        timezone: 'Asia/Shanghai',
        uid: 'u1',
        chatId: 'c1',
        responseChatItemId: 'r1',
        histories: []
      };
      const pauseCtx = createWorkflowCheckpointContext();
      const sumPoints = (usages: Array<{ totalPoints?: number }>) =>
        usages.reduce((s, u) => s + (u.totalPoints ?? 0), 0);

      if (caller === 'canvas') {
        const turn1Usages: Array<{ totalPoints?: number }> = [];
        const turn2Usages: Array<{ totalPoints?: number }> = [];
        const node = {
          nodeId: 'pluginNode',
          name: 'Commercial Plugin',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: 'commercial-plugin',
          inputs: [],
          outputs: []
        };
        const turn1 = await dispatchRunPlugin({
          ...sharedBase,
          node,
          query: [],
          params: { topic: 'FastGPT' },
          variableContext: createTestVariableContext(),
          checkpointContext: pauseCtx,
          usagePush: (u: any[]) => turn1Usages.push(...u),
          runtimeNodes: [],
          runtimeNodesMap: new Map(),
          runtimeEdges: [],
          nodeSummary: createNodeSummary()
        } as any);
        expect(turn1.error).toBeUndefined();
        const suspend = turn1[DispatchNodeResponseKeyEnum.interactive] as any;
        expect(suspend).toMatchObject({ type: 'suspended' });
        expect(sumPoints(turn1Usages)).toBe(3);

        const resumeCtx = buildResumeContext({
          scopes: pauseCtx.snapshotScopes(),
          pendingInterrupts: suspend.pendingInterrupts,
          clientCard: {} as any
        });
        const turn2 = await dispatchRunPlugin({
          ...sharedBase,
          node,
          query: [{ text: { content: 'Confirm' } }],
          params: { topic: 'FastGPT' },
          variableContext: createTestVariableContext(),
          checkpointContext: resumeCtx,
          usagePush: (u: any[]) => turn2Usages.push(...u),
          runtimeNodes: [],
          runtimeNodesMap: new Map(),
          runtimeEdges: [],
          nodeSummary: createNodeSummary()
        } as any);
        expect(turn2.error).toBeUndefined();
        expect(turn2[DispatchNodeResponseKeyEnum.interactive]).toBeUndefined();
        expect(turn2.data).toMatchObject({ result: 'Confirm' });
        expect(sumPoints(turn2Usages)).toBe(12);
        expect(resumeCtx.snapshotScopes()).toEqual({});
      } else {
        const app = {
          id: 'associated-app',
          name: 'Commercial Plugin',
          systemToolId: 'commercial-plugin'
        };
        const turn1 = await dispatchAgentPlugin({
          ...sharedBase,
          app,
          customAppVariables: { topic: 'FastGPT' },
          userChatInput: '',
          variableContext: createTestVariableContext(),
          checkpointContext: pauseCtx,
          maxRunTimes: 20,
          workflowDispatchDeep: 0
        } as any);
        expect(turn1.errorMessage).toBeUndefined();
        expect(turn1.interactive).toHaveLength(1);
        expect(sumPoints(turn1.usages ?? [])).toBe(3);

        const resumeCtx = buildResumeContext({
          scopes: pauseCtx.snapshotScopes(),
          pendingInterrupts: turn1.interactive!,
          clientCard: {} as any
        });
        const turn2 = await dispatchAgentPlugin({
          ...sharedBase,
          app,
          customAppVariables: { topic: 'FastGPT' },
          userChatInput: '',
          query: [{ text: { content: 'Confirm' } }],
          variableContext: createTestVariableContext(),
          checkpointContext: resumeCtx,
          maxRunTimes: 20,
          workflowDispatchDeep: 0
        } as any);
        expect(turn2.errorMessage).toBeUndefined();
        expect(turn2.interactive).toBeUndefined();
        expect(sumPoints(turn2.usages ?? [])).toBe(12);
        expect(resumeCtx.snapshotScopes()).toEqual({});
      }
    }
  );

  it('supports debug mode nested LoopRun debugCheckpoint roundtrip with flat ClientInteractiveCard', async () => {
    const nodes = [
      graphNode({
        id: 'loop1',
        type: FlowNodeTypeEnum.loopRun,
        isEntry: true,
        params: {
          [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
          [NodeInputKeyEnum.loopRunInputArray]: ['one'],
          [NodeInputKeyEnum.childrenNodeIdList]: ['loopStart', 'loopSelect']
        },
        inputs: [
          {
            key: 'picked',
            label: 'picked',
            canEdit: true,
            value: ['loopSelect', NodeOutputKeyEnum.selectResult],
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            valueType: WorkflowIOValueTypeEnum.string
          }
        ],
        outputs: [
          {
            id: 'picked',
            key: 'picked',
            label: 'picked',
            type: FlowNodeOutputTypeEnum.dynamic,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ]
      }),
      makeLoopStart(),
      graphNode({
        id: 'loopSelect',
        type: FlowNodeTypeEnum.userSelect,
        params: { [NodeInputKeyEnum.userSelectOptions]: [{ key: 'k1', value: 'V1' }] },
        outputs: [NodeOutputKeyEnum.selectResult]
      })
    ];
    const edges = [graphEdge({ source: 'loopStart', target: 'loopSelect' })];
    const sseEvents: Array<{ event?: string }> = [];

    const turn1 = await runGraph({
      nodes: structuredClone(nodes),
      edges: structuredClone(edges),
      overrides: {
        mode: 'debug',
        workflowStreamResponse: (event) => sseEvents.push(event)
      }
    });
    expect(turn1.result.debugResponse.entryNodeIds).toEqual(['loop1']);
    expect(turn1.result.debugResponse.nodeResponses.loop1.interactiveResponse).toMatchObject({
      type: 'userSelect',
      sourceNodeId: 'loopSelect',
      status: 'pending'
    });
    expect(turn1.result.workflowSuspendResult?.scopes.root?.dag).toBeUndefined();
    expect(turn1.result.workflowSuspendResult?.scopes['root/loop1']).toBeDefined();
    expect(sseEvents.some((e) => e.event === SseResponseEventEnum.interactive)).toBe(true);

    const turn2 = await runGraph({
      nodes: turn1.result.debugResponse.memoryNodes.map((n) => ({
        ...n,
        isEntry: turn1.result.debugResponse.entryNodeIds.includes(n.nodeId)
      })),
      edges: turn1.result.debugResponse.memoryEdges,
      overrides: {
        mode: 'debug',
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(turn1.result.workflowSuspendResult!),
        debugResumeNodeIds: ['loop1'],
        query: [{ text: { content: 'V1' } }]
      }
    });
    expect(turn2.result.workflowSuspendResult).toBeUndefined();
    expect(turn2.result.debugResponse.entryNodeIds).toEqual([]);
    expect(turn2.result.debugResponse.nodeResponses.loop1.type).toBe('run');
    expect(turn2.responses.find((r) => r.nodeId === 'loop1')).toMatchObject({
      loopRunIterations: 1
    });
  });

  it('queues parallel paused SubApp tools (FormInput + UserSelect) in fastAgent batch without premature LLM call and cleans up scopes', async () => {
    const toolStartRuns: string[] = [];
    const origStart = callbackMap[FlowNodeTypeEnum.workflowStart];
    vi.spyOn(callbackMap, FlowNodeTypeEnum.workflowStart).mockImplementation(async (props) => {
      toolStartRuns.push(props.node.nodeId);
      return origStart(props);
    });

    mocks.getAgentRuntimeTools.mockResolvedValue([
      makeSubAppToolMeta('app_form', 'Form Tool'),
      makeSubAppToolMeta('app_select', 'Select Tool')
    ]);
    mocks.loadChildWorkflowWithResource.mockImplementation(async ({ appId }: { appId: string }) =>
      appId === 'app_form'
        ? makeChildAppPayload(
            'app_form',
            [
              graphNode({
                id: 'form_start',
                type: FlowNodeTypeEnum.workflowStart,
                outputs: [NodeOutputKeyEnum.userChatInput]
              }),
              graphNode({
                id: 'subForm',
                type: FlowNodeTypeEnum.formInput,
                params: {
                  [NodeInputKeyEnum.description]: 'Provide detail',
                  [NodeInputKeyEnum.userInputForms]: [
                    {
                      key: 'detail',
                      label: 'detail',
                      type: FlowNodeInputTypeEnum.input,
                      valueType: WorkflowIOValueTypeEnum.string,
                      required: true
                    }
                  ]
                },
                outputs: ['detail', NodeOutputKeyEnum.formInputResult]
              }),
              makeAnswerNode('form_ans', 'Form={{$subForm.detail$}}')
            ],
            [
              graphEdge({ source: 'form_start', target: 'subForm' }),
              graphEdge({ source: 'subForm', target: 'form_ans' })
            ]
          )
        : makeChildAppPayload(
            'app_select',
            [
              graphNode({
                id: 'sel_start',
                type: FlowNodeTypeEnum.workflowStart,
                outputs: [NodeOutputKeyEnum.userChatInput]
              }),
              graphNode({
                id: 'subSelect',
                type: FlowNodeTypeEnum.userSelect,
                params: { [NodeInputKeyEnum.userSelectOptions]: [{ key: 'k', value: 'Opt2' }] },
                outputs: [NodeOutputKeyEnum.selectResult]
              }),
              makeAnswerNode('sel_ans', 'Sel={{$subSelect.selectResult$}}')
            ],
            [
              graphEdge({ source: 'sel_start', target: 'subSelect' }),
              graphEdge({ source: 'subSelect', target: 'sel_ans', handle: 'k' })
            ]
          )
    );

    mockCreateLLMResponseQueue(mocks.llm, [
      {
        requestId: 'req_parallel_tools',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'call_p1',
            type: 'function',
            function: { name: 'app_form', arguments: '{"userChatInput":"run1"}' }
          },
          {
            id: 'call_p2',
            type: 'function',
            function: { name: 'app_select', arguments: '{"userChatInput":"run2"}' }
          }
        ]
      },
      ({ body }) => {
        const res1 = String(
          body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_p1')
            ?.content ?? ''
        ).trim();
        const res2 = String(
          body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_p2')
            ?.content ?? ''
        ).trim();
        return text({ content: `Merged: ${res1} + ${res2}` });
      }
    ]);

    const nodes = [
      makeAgentNode({
        selectedTools: [
          { id: 'app_form', config: {} },
          { id: 'app_select', config: {} }
        ]
      }),
      graphNode({
        id: 'after_agent',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'reply', from: ['agent_node', NodeOutputKeyEnum.answerText] })
        ],
        outputs: ['reply']
      })
    ];
    const edges = [graphEdge({ source: 'agent_node', target: 'after_agent' })];

    // Turn 1: both parallel SubApp tools pause -> 2 pendingInterrupts in toolCalls order.
    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts).toHaveLength(2);
    expect(suspend1.pendingInterrupts[0]).toMatchObject({
      parentToolCallId: 'call_p1',
      sourceNodeId: 'subForm',
      scopePath: 'root/agent_node/call_p1/child/subForm',
      prompt: expect.objectContaining({ type: 'userInput' })
    });
    expect(suspend1.pendingInterrupts[1]).toMatchObject({
      parentToolCallId: 'call_p2',
      sourceNodeId: 'subSelect',
      scopePath: 'root/agent_node/call_p2/child/subSelect',
      prompt: expect.objectContaining({ type: 'userSelect' })
    });
    expect(mocks.llm).toHaveBeenCalledTimes(1);
    expect(toolStartRuns.sort()).toEqual(['form_start', 'sel_start']);

    // Turn 2: answer call_p1 -> fills result WITHOUT calling LLM prematurely or re-running app_select.
    const turn2 = await runGraph({
      ...cloneFreshGraph(nodes, edges),
      overrides: {
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(suspend1, 0),
        query: [{ text: { content: JSON.stringify({ detail: 'Blueprints' }) } }]
      }
    });
    const suspend2 = turn2.result.workflowSuspendResult!;
    expect(suspend2.pendingInterrupts).toHaveLength(1);
    expect(suspend2.pendingInterrupts[0].parentToolCallId).toBe('call_p2');
    expect(mocks.llm).toHaveBeenCalledTimes(1);
    expect(toolStartRuns).toHaveLength(2);

    // Turn 3: answer call_p2 -> LLM runs 2nd time with both results -> downstream receives merged reply.
    const fresh3 = cloneFreshGraph(nodes, edges);
    const resumeCtx3 = buildResumeContext(suspend2, 0);
    const turn3 = await runGraph({
      ...fresh3,
      overrides: {
        variableContext: turn2.variableState,
        checkpointContext: resumeCtx3,
        query: [{ text: { content: 'Opt2' } }]
      }
    });
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(mocks.llm).toHaveBeenCalledTimes(2);
    expect(graphValues(fresh3.nodes.find((n) => n.nodeId === 'after_agent')!)).toEqual({
      reply: 'Merged: Form=Blueprints + Sel=Opt2'
    });
    expect(resumeCtx3.snapshotScopes()).toEqual({});
  });

  it('omits root.dag for workflowStart -> terminal Agent agentAsk, but preserves root.dag when non-workflowStart upstream nodes ran', async () => {
    // 1) Lightweight path: workflowStart -> simpleAgent omits root.dag and resumes via rootEntryNodeId.
    mockCreateLLMResponseQueue(mocks.llm, [
      toolCall({
        id: 'call_simple_ask',
        name: 'ask_user',
        args: makeAskArgs('Which format?', ['Markdown', 'JSON'])
      }),
      ({ body }) => {
        const askTool = body.messages.find(
          (m: any) => m.role === 'tool' && m.tool_call_id === 'call_simple_ask'
        );
        return text({ content: `Chosen: ${askTool?.content}` });
      }
    ]);
    const simpleNodes = [
      graphNode({
        id: 'wfStartOnly',
        type: FlowNodeTypeEnum.workflowStart,
        isEntry: true,
        outputs: [NodeOutputKeyEnum.userChatInput]
      }),
      makeAgentNode({ id: 'simple_agent', isEntry: false })
    ];
    const simpleEdges = [graphEdge({ source: 'wfStartOnly', target: 'simple_agent' })];

    const simpleTurn1 = await runGraph({
      nodes: structuredClone(simpleNodes),
      edges: structuredClone(simpleEdges),
      overrides: { query: [{ text: { content: 'hi' } }] }
    });
    const simpleSuspend = simpleTurn1.result.workflowSuspendResult!;
    expect(simpleSuspend.pendingInterrupts[0]).toMatchObject({
      rootEntryNodeId: 'simple_agent',
      continuationMode: 'query',
      prompt: expect.objectContaining({ type: 'agentAsk' })
    });
    expect(simpleSuspend.scopes.root?.dag).toBeUndefined();

    const freshSimple2 = cloneFreshGraph(simpleNodes, simpleEdges);
    const simpleResumeCtx = buildResumeContext(simpleSuspend);
    const simpleTurn2 = await runGraph({
      ...freshSimple2,
      overrides: {
        variableContext: simpleTurn1.variableState,
        checkpointContext: simpleResumeCtx,
        query: [{ text: { content: JSON.stringify({ answers: ['JSON'] }) } }]
      }
    });
    expect(simpleTurn2.result.workflowSuspendResult).toBeUndefined();
    expect(
      graphValues(freshSimple2.nodes.find((n) => n.nodeId === 'simple_agent')!)[
        NodeOutputKeyEnum.answerText
      ]
    ).toContain('回答：JSON');
    expect(simpleResumeCtx.snapshotScopes()).toEqual({});

    // 2) Non-workflowStart upstream node: root.dag MUST be persisted across consecutive agentAsk pauses.
    const observedSystemPrompts: string[] = [];
    mockCreateLLMResponseQueue(mocks.llm, [
      ({ body }) => {
        observedSystemPrompts.push(
          String(body.messages.find((m: any) => m.role === 'system')?.content ?? '')
        );
        return toolCall({
          id: 'call_up_ask_1',
          name: 'ask_user',
          args: makeAskArgs('Step 1?', ['Yes', 'No'])
        });
      },
      ({ body }) => {
        observedSystemPrompts.push(
          String(body.messages.find((m: any) => m.role === 'system')?.content ?? '')
        );
        return toolCall({
          id: 'call_up_ask_2',
          name: 'ask_user',
          args: makeAskArgs('Step 2?', ['Go', 'Stop'])
        });
      },
      ({ body }) => {
        observedSystemPrompts.push(
          String(body.messages.find((m: any) => m.role === 'system')?.content ?? '')
        );
        return text({ content: 'All confirmed' });
      }
    ]);
    const upstreamNodes = [
      graphNode({
        id: 'wfStart',
        type: FlowNodeTypeEnum.workflowStart,
        isEntry: true,
        outputs: [NodeOutputKeyEnum.userChatInput]
      }),
      graphNode({
        id: 'upstreamFetch',
        type: FlowNodeTypeEnum.toolParams,
        params: { secret: 'UPSTREAM_TOKEN_42' },
        outputs: ['secret']
      }),
      makeAgentNode({
        id: 'terminal_agent',
        isEntry: false,
        systemPrompt: 'Upstream context: {{$upstreamFetch.secret$}}'
      })
    ];
    const upstreamEdges = [
      graphEdge({ source: 'wfStart', target: 'upstreamFetch' }),
      graphEdge({ source: 'upstreamFetch', target: 'terminal_agent' })
    ];

    const upTurn1 = await runGraph({
      nodes: structuredClone(upstreamNodes),
      edges: structuredClone(upstreamEdges),
      overrides: { query: [{ text: { content: 'go' } }] }
    });
    const upSuspend1 = upTurn1.result.workflowSuspendResult!;
    expect(upSuspend1.scopes.root?.dag?.nodeOutputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'upstreamFetch',
          key: 'secret',
          value: 'UPSTREAM_TOKEN_42'
        })
      ])
    );

    const upTurn2 = await runGraph({
      ...cloneFreshGraph(upstreamNodes, upstreamEdges),
      overrides: {
        variableContext: upTurn1.variableState,
        checkpointContext: buildResumeContext(upSuspend1),
        query: [{ text: { content: JSON.stringify({ answers: ['Yes'] }) } }]
      }
    });
    const upSuspend2 = upTurn2.result.workflowSuspendResult!;
    expect(upSuspend2.scopes.root?.dag?.nodeOutputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'upstreamFetch',
          key: 'secret',
          value: 'UPSTREAM_TOKEN_42'
        })
      ])
    );

    const upTurn3 = await runGraph({
      ...cloneFreshGraph(upstreamNodes, upstreamEdges),
      overrides: {
        variableContext: upTurn2.variableState,
        checkpointContext: buildResumeContext(upSuspend2),
        query: [{ text: { content: JSON.stringify({ answers: ['Go'] }) } }]
      }
    });
    expect(upTurn3.result.workflowSuspendResult).toBeUndefined();
    expect(observedSystemPrompts).toHaveLength(3);
    for (const prompt of observedSystemPrompts) {
      expect(prompt).toContain('UPSTREAM_TOKEN_42');
    }
  });

  it('merges same-layer dual-node paymentPause into one priority-0 entry and resumes both nodes together', async () => {
    mocks.checkTeamAIPoints
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough)
      .mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);

    const nodes = [
      graphNode({ id: 'start', type: FlowNodeTypeEnum.workflowStart, isEntry: true }),
      graphNode({
        id: 'branchA',
        type: FlowNodeTypeEnum.toolParams,
        params: { a: 'A_OK' },
        outputs: ['a']
      }),
      graphNode({
        id: 'branchB',
        type: FlowNodeTypeEnum.toolParams,
        params: { b: 'B_OK' },
        outputs: ['b']
      }),
      graphNode({
        id: 'join',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'a', from: ['branchA', 'a'] }),
          graphReference({ key: 'b', from: ['branchB', 'b'] })
        ],
        outputs: ['a', 'b']
      })
    ];
    const edges = [
      graphEdge({ source: 'start', target: 'branchA' }),
      graphEdge({ source: 'start', target: 'branchB' }),
      graphEdge({ source: 'branchA', target: 'join' }),
      graphEdge({ source: 'branchB', target: 'join' })
    ];

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts).toHaveLength(1);
    expect(suspend1.pendingInterrupts[0]).toMatchObject({
      priority: 0,
      scopePath: 'root',
      prompt: expect.objectContaining({ type: 'paymentPause' })
    });
    expect(Object.keys(suspend1.scopes.root?.dag?.pausedNodes ?? {}).sort()).toEqual([
      'branchA',
      'branchB'
    ]);

    mocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const fresh2 = cloneFreshGraph(nodes, edges);
    const turn2 = await runGraph({
      ...fresh2,
      overrides: {
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(suspend1),
        query: [{ text: { content: 'continue' } }]
      }
    });
    expect(turn2.result.workflowSuspendResult).toBeUndefined();
    expect(graphValues(fresh2.nodes.find((n) => n.nodeId === 'join')!)).toEqual({
      a: 'A_OK',
      b: 'B_OK'
    });
  });

  it('prioritizes paymentPause (priority=0) over parallel agentAsk (priority=1), strips unpresented provisional card, and carries over cleanly', async () => {
    mockCreateLLMResponseQueue(mocks.llm, [
      toolCall({
        id: 'call_parallel_ask',
        name: 'ask_user',
        args: makeAskArgs('Pick mode?', ['Fast', 'Safe'])
      }),
      ({ body }) => {
        const askTool = body.messages.find(
          (m: any) => m.role === 'tool' && m.tool_call_id === 'call_parallel_ask'
        );
        return text({ content: `AgentDone:${askTool?.content}` });
      }
    ]);

    let checks = 0;
    mocks.checkTeamAIPoints.mockImplementation(async () => {
      checks++;
      if (checks === 2) throw TeamErrEnum.aiPointsNotEnough;
    });

    const nodes = [
      graphNode({ id: 'start', type: FlowNodeTypeEnum.workflowStart, isEntry: true }),
      graphNode({
        id: 'paidBranch',
        type: FlowNodeTypeEnum.toolParams,
        params: { paid: 'PAID_OK' },
        outputs: ['paid']
      }),
      makeAgentNode({ id: 'agentBranch', isEntry: false, userChatInput: 'Run agent branch' }),
      graphNode({
        id: 'join',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'paid', from: ['paidBranch', 'paid'] }),
          graphReference({ key: 'agentOut', from: ['agentBranch', NodeOutputKeyEnum.answerText] })
        ],
        outputs: ['paid', 'agentOut']
      })
    ];
    const edges = [
      graphEdge({ source: 'start', target: 'paidBranch' }),
      graphEdge({ source: 'start', target: 'agentBranch' }),
      graphEdge({ source: 'paidBranch', target: 'join' }),
      graphEdge({ source: 'agentBranch', target: 'join' })
    ];

    // Turn 1: paymentPause wins head -> only 1 pending interactive card in assistantResponses, no leaked agentAsk.
    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts.map((i) => [i.priority, i.prompt.type])).toEqual([
      [0, 'paymentPause'],
      [1, 'agentAsk']
    ]);
    const turn1Cards = turn1.result.assistantResponses.filter((v) => v.interactive);
    expect(turn1Cards).toHaveLength(1);
    expect(turn1Cards[0].interactive).toMatchObject({
      type: 'paymentPause',
      interruptId: suspend1.pendingInterrupts[0].interruptId,
      pendingInterruptCount: 2,
      status: 'pending'
    });
    // Shallow-copy stripping must not mutate Agent's saved checkpoint transcript.
    const savedTranscript = (suspend1.scopes['root/agentBranch']?.nodeState as any)?.transcript;
    expect(
      savedTranscript?.some((m: any) =>
        m.value?.some((v: any) => v.interactive?.type === 'agentAsk')
      )
    ).toBe(true);

    // Turn 2: answer paymentPause -> paidBranch finishes, agentAsk promoted as single pending card.
    mocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const turn2 = await runGraph({
      ...cloneFreshGraph(nodes, edges),
      overrides: {
        variableContext: turn1.variableState,
        checkpointContext: buildResumeContext(suspend1, 0),
        query: [{ text: { content: 'continue' } }]
      }
    });
    const suspend2 = turn2.result.workflowSuspendResult!;
    expect(suspend2.pendingInterrupts).toHaveLength(1);
    expect(suspend2.pendingInterrupts[0].prompt.type).toBe('agentAsk');
    const turn2Cards = turn2.result.assistantResponses.filter((v) => v.interactive);
    expect(turn2Cards).toHaveLength(1);
    expect(turn2Cards[0].interactive).toMatchObject({
      type: 'agentAsk',
      interruptId: suspend2.pendingInterrupts[0].interruptId,
      status: 'pending'
    });

    // Turn 3: answer agentAsk -> join receives both branch outputs and scopes clear.
    const fresh3 = cloneFreshGraph(nodes, edges);
    const resumeCtx3 = buildResumeContext(suspend2, 0);
    const turn3 = await runGraph({
      ...fresh3,
      overrides: {
        variableContext: turn2.variableState,
        checkpointContext: resumeCtx3,
        query: [{ text: { content: JSON.stringify({ answers: ['Safe'] }) } }]
      }
    });
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(graphValues(fresh3.nodes.find((n) => n.nodeId === 'join')!)).toEqual({
      paid: 'PAID_OK',
      agentOut: expect.stringContaining('回答：Safe')
    });
    expect(resumeCtx3.snapshotScopes()).toEqual({});
  });

  it.each(['agent', 'appModule', 'pluginModule'] as const)(
    'resumes pre_execute paymentPause cleanly for %s without history leakage or "continue" input overwrite',
    async (target) => {
      if (target === 'agent') {
        const observedHistories: ChatItemMiniType[][] = [];
        mockCreateLLMResponseQueue(mocks.llm, [
          ({ body }) => text({ content: `MessagesCount=${body.messages.length}` })
        ]);
        const origAgent = callbackMap[FlowNodeTypeEnum.agent];
        vi.spyOn(callbackMap, FlowNodeTypeEnum.agent).mockImplementation(async (props) => {
          observedHistories.push(structuredClone(props.histories));
          return origAgent(props);
        });
        mocks.checkTeamAIPoints.mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);

        const nodes = [
          makeAgentNode({ id: 'agent_paid', isEntry: true, userChatInput: 'Real prompt' })
        ];
        const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: [] });
        const suspend1 = turn1.result.workflowSuspendResult!;
        expect(suspend1.pendingInterrupts[0].prompt.type).toBe('paymentPause');
        expect(mocks.llm).not.toHaveBeenCalled();

        mocks.checkTeamAIPoints.mockResolvedValue(undefined);
        const completedPair: ChatItemMiniType[] = [
          { obj: ChatRoleEnum.Human, value: [{ text: { content: 'prev q' } }] },
          { obj: ChatRoleEnum.AI, value: [{ text: { content: 'prev a' } }] }
        ];
        const fresh2 = cloneFreshGraph(nodes, []);
        const turn2 = await runGraph({
          ...fresh2,
          overrides: {
            variableContext: turn1.variableState,
            checkpointContext: buildResumeContext(suspend1),
            histories: [
              ...completedPair,
              { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Real prompt' } }] },
              {
                obj: ChatRoleEnum.AI,
                value: [{ interactive: turn1.result.workflowInteractiveResponse! }]
              }
            ],
            query: [{ text: { content: 'continue' } }]
          }
        });
        expect(turn2.result.workflowSuspendResult).toBeUndefined();
        expect(mocks.llm).toHaveBeenCalledTimes(1);
        expect(observedHistories).toEqual([completedPair]);
        return;
      }

      if (target === 'appModule') {
        mocks.loadChildWorkflowWithResource.mockResolvedValue(
          makeChildAppPayload(
            'paid-child-app',
            [
              graphNode({
                id: 'cStart',
                type: FlowNodeTypeEnum.workflowStart,
                outputs: [NodeOutputKeyEnum.userChatInput]
              }),
              makeAnswerNode('cAnswer', 'ChildGot={{$cStart.userChatInput$}}')
            ],
            [graphEdge({ source: 'cStart', target: 'cAnswer' })]
          )
        );
        mocks.checkTeamAIPoints
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);

        const nodes = [
          graphNode({
            id: 'parentApp',
            type: FlowNodeTypeEnum.appModule,
            isEntry: true,
            pluginId: 'paid-child-app',
            params: { [NodeInputKeyEnum.userChatInput]: 'ORIGINAL_SECRET_QUERY' },
            outputs: [NodeOutputKeyEnum.answerText]
          })
        ];
        const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: [] });
        const suspend1 = turn1.result.workflowSuspendResult!;
        expect(suspend1.pendingInterrupts[0]).toMatchObject({
          priority: 0,
          scopePath: 'root/parentApp/child',
          prompt: expect.objectContaining({ type: 'paymentPause' })
        });

        mocks.checkTeamAIPoints.mockResolvedValue(undefined);
        const fresh2 = cloneFreshGraph(nodes, []);
        const turn2 = await runGraph({
          ...fresh2,
          overrides: {
            variableContext: turn1.variableState,
            checkpointContext: buildResumeContext(suspend1),
            query: [{ text: { content: 'continue' } }]
          }
        });
        expect(turn2.result.workflowSuspendResult).toBeUndefined();
        expect(graphValues(fresh2.nodes[0])[NodeOutputKeyEnum.answerText]).toBe(
          '\nChildGot=ORIGINAL_SECRET_QUERY'
        );
        return;
      }

      mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
        id: 'commercial-paid-plugin',
        name: 'Paid Plugin',
        avatar: '',
        nodes: [
          graphNode({
            id: 'pStart',
            type: FlowNodeTypeEnum.pluginInput,
            inputs: [
              {
                key: 'keyword',
                label: 'keyword',
                renderTypeList: [FlowNodeInputTypeEnum.input],
                valueType: WorkflowIOValueTypeEnum.string
              }
            ],
            outputs: ['keyword']
          }),
          graphNode({
            id: 'pOut',
            type: FlowNodeTypeEnum.pluginOutput,
            inputs: [
              {
                key: 'echo',
                label: 'echo',
                isToolOutput: true,
                value: ['pStart', 'keyword'],
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                valueType: WorkflowIOValueTypeEnum.string
              }
            ]
          })
        ],
        edges: [graphEdge({ source: 'pStart', target: 'pOut' })],
        chatConfig: { variables: [] },
        currentCost: 0
      });
      mocks.checkTeamAIPoints
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);

      const nodes = [
        graphNode({
          id: 'parentPlugin',
          type: FlowNodeTypeEnum.pluginModule,
          isEntry: true,
          pluginId: 'commercial-paid-plugin',
          params: { keyword: 'ORIGINAL_PLUGIN_PARAM' },
          outputs: ['echo']
        })
      ];
      const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: [] });
      const suspend1 = turn1.result.workflowSuspendResult!;
      expect(suspend1.pendingInterrupts[0]).toMatchObject({
        priority: 0,
        scopePath: 'root/parentPlugin/child',
        prompt: expect.objectContaining({ type: 'paymentPause' })
      });

      mocks.checkTeamAIPoints.mockResolvedValue(undefined);
      const fresh2 = cloneFreshGraph(nodes, []);
      const turn2 = await runGraph({
        ...fresh2,
        overrides: {
          variableContext: turn1.variableState,
          checkpointContext: buildResumeContext(suspend1),
          query: [{ text: { content: 'continue' } }]
        }
      });
      expect(turn2.result.workflowSuspendResult).toBeUndefined();
      expect(graphValues(fresh2.nodes[0]).echo).toBe('ORIGINAL_PLUGIN_PARAM');
    }
  );
});
