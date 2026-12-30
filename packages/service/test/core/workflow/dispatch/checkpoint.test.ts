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
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { chats2GPTMessages, mergeResumedAssistantValues } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatCompletionToolMessageParam } from '@fastgpt/global/core/ai/llm/type';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { WorkflowSuspendResult } from '@fastgpt/service/core/workflow/checkpoint/type';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { dispatchLoopStart } from '@fastgpt/service/core/workflow/dispatch/loop/runLoopStart';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { dispatchPlugin as dispatchAgentPluginWithoutContext } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app';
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

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({ createLLMResponse: mocks.llm }));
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
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => {
  const orig =
    await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>();
  const wrapHandle = async () => ({
    ...(await orig.getSystemModelHandle()),
    getModelData: mocks.getLLMModelData,
    getLLMModelData: mocks.getLLMModelData
  });
  return { ...orig, getSystemModelHandle: wrapHandle, getTeamModelHandle: wrapHandle };
});
vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils', () => ({
  getAgentRuntimeTools: mocks.getAgentRuntimeTools
}));
vi.mock('@fastgpt/service/core/workflow/resource/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/resource/service')>()),
  loadChildWorkflowWithResource: mocks.loadChildWorkflowWithResource
}));
vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({ getSystemToolWorkflowRuntime: mocks.getSystemToolWorkflowRuntime })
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

const dispatchAgentPlugin = createTestWorkflowDispatch(dispatchAgentPluginWithoutContext);

const buildResumeContext = (
  suspendResult: WorkflowSuspendResult,
  interruptIndex: number | null = 0
) => {
  const scopes = JSON.parse(JSON.stringify(suspendResult.scopes));
  const pendingInterrupts = JSON.parse(JSON.stringify(suspendResult.pendingInterrupts));
  return createWorkflowCheckpointContext({
    checkpoint: { scopes, pendingInterrupts },
    answeringInterrupt: interruptIndex === null ? null : pendingInterrupts[interruptIndex]
  });
};

const cloneFreshGraph = (nodes: RuntimeNodeItemType[], edges: RuntimeEdgeItemType[]) => ({
  nodes: structuredClone(nodes).map((n) => ({ ...n, isEntry: false })),
  edges: structuredClone(edges).map((e) => ({ ...e, status: 'waiting' as const }))
});

const resumeGraph = (
  nodes: RuntimeNodeItemType[],
  edges: RuntimeEdgeItemType[],
  prev: Awaited<ReturnType<typeof runGraph>>,
  queryText: string,
  opts: {
    interruptIndex?: number;
    histories?: ChatItemMiniType[];
    runtimeControl?: { persistSubagent?: boolean };
  } = {}
) => {
  const fresh = cloneFreshGraph(nodes, edges);
  const checkpointContext = buildResumeContext(
    prev.result.workflowSuspendResult!,
    opts.interruptIndex ?? 0
  );
  return runGraph({
    ...fresh,
    overrides: {
      variableContext: prev.variableState,
      checkpointContext,
      query: [{ text: { content: queryText } }],
      ...(opts.histories ? { histories: opts.histories } : {}),
      ...(opts.runtimeControl ? { runtimeControl: opts.runtimeControl } : {})
    }
  }).then((res) => ({ ...res, fresh, checkpointContext }));
};

const makeWorkflowStart = (id: string, { isEntry = false, withInput = false } = {}) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.workflowStart,
    isEntry,
    ...(withInput ? { outputs: [NodeOutputKeyEnum.userChatInput] } : {})
  });

const makeToolParamsNode = (
  id: string,
  {
    params,
    refs,
    outputs,
    isEntry = false
  }: {
    params?: Record<string, any>;
    refs?: Record<string, [string, string]>;
    outputs?: string[];
    isEntry?: boolean;
  } = {}
) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.toolParams,
    isEntry,
    ...(params ? { params } : {}),
    ...(refs
      ? { inputs: Object.entries(refs).map(([key, from]) => graphReference({ key, from })) }
      : {}),
    outputs: outputs ?? [...Object.keys(params ?? {}), ...Object.keys(refs ?? {})]
  });

const makeLoopRunNode = ({
  id = 'loop1',
  items,
  children,
  output,
  isEntry = false
}: {
  id?: string;
  items: string[];
  children: string[];
  output?: { key: string; from: [string, string] };
  isEntry?: boolean;
}) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.loopRun,
    isEntry,
    params: {
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: items,
      [NodeInputKeyEnum.childrenNodeIdList]: children
    },
    ...(output
      ? {
          inputs: [
            {
              key: output.key,
              label: output.key,
              canEdit: true,
              value: output.from,
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              valueType: WorkflowIOValueTypeEnum.string
            }
          ],
          outputs: [
            {
              id: output.key,
              key: output.key,
              label: output.key,
              type: FlowNodeOutputTypeEnum.dynamic,
              valueType: WorkflowIOValueTypeEnum.string
            }
          ]
        }
      : {})
  });

const makeCommercialPluginRuntime = ({
  id,
  name,
  inputKey,
  outputKey,
  withSelect = false,
  currentCost = 0,
  hasTokenFee
}: {
  id: string;
  name: string;
  inputKey: string;
  outputKey: string;
  withSelect?: boolean;
  currentCost?: number;
  hasTokenFee?: boolean;
}) => ({
  id,
  name,
  avatar: '',
  nodes: [
    graphNode({
      id: 'pInput',
      type: FlowNodeTypeEnum.pluginInput,
      inputs: [
        {
          key: inputKey,
          label: inputKey,
          renderTypeList: [FlowNodeInputTypeEnum.input],
          valueType: WorkflowIOValueTypeEnum.string
        }
      ],
      outputs: [inputKey]
    }),
    ...(withSelect ? [makeSelectNode('pSelect', [['ok', 'Confirm']])] : []),
    graphNode({
      id: 'pOutput',
      type: FlowNodeTypeEnum.pluginOutput,
      inputs: [
        {
          key: outputKey,
          label: outputKey,
          isToolOutput: true,
          value: withSelect ? ['pSelect', NodeOutputKeyEnum.selectResult] : ['pInput', inputKey],
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          valueType: WorkflowIOValueTypeEnum.string
        }
      ]
    })
  ],
  edges: withSelect
    ? [
        graphEdge({ source: 'pInput', target: 'pSelect' }),
        graphEdge({ source: 'pSelect', target: 'pOutput', handle: 'ok' })
      ]
    : [graphEdge({ source: 'pInput', target: 'pOutput' })],
  chatConfig: { variables: [] },
  currentCost,
  ...(hasTokenFee !== undefined ? { hasTokenFee } : {})
});

const runDebugStep = (
  prev: Awaited<ReturnType<typeof runGraph>>,
  {
    interruptIndex = 0,
    query = [],
    debugResumeNodeIds
  }: {
    interruptIndex?: number | null;
    query?: Array<{ text: { content: string } }>;
    debugResumeNodeIds?: string[];
  } = {}
) => {
  const { debugResponse, workflowSuspendResult } = prev.result;
  const resumeIds =
    debugResumeNodeIds ??
    Object.entries(debugResponse.nodeResponses)
      .filter(([, item]) => Boolean(item.interactiveResponse))
      .map(([nodeId]) => nodeId);
  return runGraph({
    nodes: debugResponse.memoryNodes.map((n) => ({
      ...n,
      isEntry: debugResponse.entryNodeIds.includes(n.nodeId)
    })),
    edges: debugResponse.memoryEdges,
    overrides: {
      mode: 'debug',
      debugSchedule: debugResponse.schedule,
      variableContext: prev.variableState,
      ...(workflowSuspendResult
        ? {
            checkpointContext: buildResumeContext(workflowSuspendResult, interruptIndex),
            debugResumeNodeIds: resumeIds
          }
        : {}),
      query
    }
  });
};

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

const makeSelectNode = (id: string, options: Array<[string, string]>) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.userSelect,
    params: {
      [NodeInputKeyEnum.userSelectOptions]: options.map(([key, value]) => ({ key, value }))
    },
    outputs: [NodeOutputKeyEnum.selectResult]
  });

const makeFormNode = (id: string, fieldKey?: string) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.formInput,
    params: {
      [NodeInputKeyEnum.userInputForms]: fieldKey
        ? [
            {
              key: fieldKey,
              label: fieldKey,
              type: FlowNodeInputTypeEnum.input,
              valueType: WorkflowIOValueTypeEnum.string,
              required: true
            }
          ]
        : []
    },
    outputs: [fieldKey ?? 'comment', NodeOutputKeyEnum.formInputResult]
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
  childVersion: { nodes, edges, chatConfig: { variables: [] }, resources: [] },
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

const makeAskArgs = (question: string, options: string[]) => ({
  reason: 'Need clarification',
  blockerType: 'user_choice',
  questions: [{ question, options: options.map((value) => ({ summary: value, value })) }]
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
      parameters: { type: 'object', properties: { userChatInput: { type: 'string' } } }
    }
  }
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

  it('旧循环从暂停节点恢复，保留前轮结果且不重复执行开始节点', async () => {
    // 首轮生成旧格式断点，第二轮开始时模拟子节点产生记忆增量。
    vi.spyOn(callbackMap, FlowNodeTypeEnum.nestedStart)
      .mockImplementationOnce(dispatchLoopStart)
      .mockImplementationOnce(async (props) => ({
        ...(await dispatchLoopStart(props)),
        [DispatchNodeResponseKeyEnum.memories]: { step: 'second' }
      }));
    const nodes = [
      graphNode({
        id: 'loop',
        type: FlowNodeTypeEnum.loop,
        isEntry: true,
        params: {
          [NodeInputKeyEnum.nestedInputArray]: ['first', 'second'],
          [NodeInputKeyEnum.childrenNodeIdList]: ['start', 'select', 'end']
        },
        outputs: [NodeOutputKeyEnum.nestedArrayResult]
      }),
      graphNode({
        id: 'start',
        type: FlowNodeTypeEnum.nestedStart,
        params: { [NodeInputKeyEnum.nestedStartInput]: undefined },
        outputs: [NodeOutputKeyEnum.nestedStartInput]
      }),
      makeSelectNode('select', [['go', 'GO']]),
      graphNode({
        id: 'end',
        type: FlowNodeTypeEnum.nestedEnd,
        inputs: [
          graphReference({
            key: NodeInputKeyEnum.nestedEndInput,
            from: ['start', NodeOutputKeyEnum.nestedStartInput]
          })
        ]
      })
    ];
    const edges = [
      graphEdge({ source: 'start', target: 'select' }),
      graphEdge({ source: 'select', target: 'end', handle: 'go' })
    ];
    const first = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    expect(first.result.workflowSuspendResult?.scopes['root/loop']?.nodeState).toEqual({
      currentIndex: 0,
      loopResult: []
    });
    const second = await resumeGraph(nodes, edges, first, 'GO');
    expect(second.result.workflowSuspendResult?.scopes['root/loop']?.nodeState).toMatchObject({
      currentIndex: 1,
      loopResult: ['first'],
      loopMemories: { step: 'second' }
    });
    const done = await resumeGraph(nodes, edges, second, 'GO');
    expect(done.result.workflowSuspendResult).toBeUndefined();
    expect(done.checkpointContext.snapshotScopes()).toEqual({});
    expect(done.result[DispatchNodeResponseKeyEnum.memories]).toEqual({ step: 'second' });
    expect(graphValues(done.fresh.nodes[0])[NodeOutputKeyEnum.nestedArrayResult]).toEqual([
      'first',
      'second'
    ]);
    expect(
      [...first.responses, ...second.responses, ...done.responses].filter(
        (r) => r.nodeId === 'start'
      )
    ).toHaveLength(2);
  });

  it('supports 3-layer LoopRun(2 iters) -> AppModule -> UserSelect with 1x nodeOutputs, mid_node paymentPause recovery, and scope cleanup', async () => {
    mocks.loadChildWorkflowWithResource.mockResolvedValue(
      makeChildAppPayload(
        'nested-child-app',
        [
          makeWorkflowStart('childStart', { withInput: true }),
          makeSelectNode('childSelect', [
            ['a', 'ChoiceA'],
            ['b', 'ChoiceB']
          ]),
          makeAnswerNode(
            'childAns',
            '{{$childStart.userChatInput$}}:{{$childSelect.selectResult$}}'
          )
        ],
        [
          graphEdge({ source: 'childStart', target: 'childSelect' }),
          graphEdge({ source: 'childSelect', target: 'childAns', handle: 'a' }),
          graphEdge({ source: 'childSelect', target: 'childAns', handle: 'b' })
        ]
      )
    );

    const nodes = [
      makeToolParamsNode('outerNode', { params: { greeting: 'hello-outer' }, isEntry: true }),
      makeLoopRunNode({
        items: ['item1', 'item2'],
        children: ['loopStart', 'appNode'],
        output: { key: 'lastChildAnswer', from: ['appNode', NodeOutputKeyEnum.answerText] }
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
      makeToolParamsNode('finalNode', {
        refs: { fromOuter: ['outerNode', 'greeting'], fromLoop: ['loop1', 'lastChildAnswer'] }
      })
    ];
    const edges = [
      graphEdge({ source: 'outerNode', target: 'loop1' }),
      graphEdge({ source: 'loopStart', target: 'appNode' }),
      graphEdge({ source: 'loop1', target: 'finalNode' })
    ];

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts[0].scopePath).toBe(
      'root/loop1/body/appNode/child/childSelect'
    );
    expect(suspend1.scopes.root?.dag?.nodeOutputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeId: 'outerNode', key: 'greeting', value: 'hello-outer' })
      ])
    );
    expect(
      suspend1.scopes['root/loop1/body']?.dag?.nodeOutputs.some((i) => i.nodeId === 'outerNode')
    ).toBe(false);

    // Turn 2: answer iter 1 -> iter 2 pauses fresh without re-running outerNode
    const turn2 = await resumeGraph(nodes, edges, turn1, 'ChoiceA');
    expect(turn2.result.workflowSuspendResult?.scopes['root/loop1']?.nodeState).toMatchObject({
      iteration: 2
    });
    expect(turn2.responses.some((r) => r.nodeId === 'outerNode')).toBe(false);

    // Turn 2b: 提交第 2 轮选择时命中欠费 -> 保留 loop1 mid_node 游标、第 2 轮迭代位置与原中断
    const childLoadsBeforePay = mocks.loadChildWorkflowWithResource.mock.calls.length;
    mocks.checkTeamAIPoints.mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);
    const turn2Pay = await resumeGraph(nodes, edges, turn2, 'ChoiceB');
    const suspend2Pay = turn2Pay.result.workflowSuspendResult!;
    expect(suspend2Pay.pendingInterrupts.map((i) => i.prompt.type)).toEqual([
      'paymentPause',
      'userSelect'
    ]);
    expect(suspend2Pay.scopes.root?.dag?.pausedNodes.loop1?.entryMode).toBe('mid_node');
    expect(suspend2Pay.scopes['root/loop1']?.nodeState).toMatchObject({ iteration: 2 });
    expect(mocks.loadChildWorkflowWithResource).toHaveBeenCalledTimes(childLoadsBeforePay);

    // Turn 2c: 充值后点继续运行 -> 接回第 2 轮 UserSelect，不重跑 outerNode 或第 1 轮子应用
    mocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const turn2Recover = await resumeGraph(nodes, edges, turn2Pay, 'continue');
    expect(turn2Recover.result.workflowSuspendResult?.pendingInterrupts).toHaveLength(1);
    expect(turn2Recover.result.workflowSuspendResult?.pendingInterrupts[0]).toMatchObject({
      scopePath: 'root/loop1/body/appNode/child/childSelect',
      prompt: expect.objectContaining({ type: 'userSelect' })
    });
    expect(
      turn2Recover.result.workflowSuspendResult?.scopes['root/loop1']?.nodeState
    ).toMatchObject({ iteration: 2 });
    expect(turn2Recover.responses.some((r) => r.nodeId === 'outerNode')).toBe(false);
    expect(mocks.loadChildWorkflowWithResource).toHaveBeenCalledTimes(childLoadsBeforePay);

    // Turn 3: 回答第 2 轮 -> 仅新增 1 次子应用续跑，finalNode 汇总结果且作用域全清
    const turn3 = await resumeGraph(nodes, edges, turn2Recover, 'ChoiceB');
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(mocks.loadChildWorkflowWithResource).toHaveBeenCalledTimes(childLoadsBeforePay + 1);
    expect(graphValues(turn3.fresh.nodes.find((n) => n.nodeId === 'finalNode')!)).toEqual({
      fromOuter: 'hello-outer',
      fromLoop: '\nitem2:ChoiceB'
    });
    expect(turn3.checkpointContext.snapshotScopes()).toEqual({});
  });

  it('preserves LoopRun pause-1 node outputs across a second pause in the same iteration', async () => {
    const nodes = [
      makeLoopRunNode({
        items: ['alpha'],
        children: ['loopStart', 'node1', 'select1', 'node2', 'form2', 'combine'],
        output: { key: 'combined', from: ['combine', 'summary'] },
        isEntry: true
      }),
      makeLoopStart(),
      makeToolParamsNode('node1', {
        refs: { fromStart: ['loopStart', NodeOutputKeyEnum.currentItem] }
      }),
      makeSelectNode('select1', [['go', 'GO']]),
      makeToolParamsNode('node2', {
        refs: { picked: ['select1', NodeOutputKeyEnum.selectResult] }
      }),
      makeFormNode('form2', 'note'),
      makeToolParamsNode('combine', {
        refs: {
          part1: ['node1', 'fromStart'],
          part2: ['node2', 'picked'],
          part3: ['form2', 'note']
        },
        outputs: ['part1', 'part2', 'part3', 'summary']
      }),
      makeToolParamsNode('endNode', { refs: { val: ['loop1', 'combined'] } })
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
    const turn2 = await resumeGraph(nodes, edges, turn1, 'GO');
    expect(turn2.result.workflowInteractiveResponse?.type).toBe('userInput');
    const turn3 = await resumeGraph(nodes, edges, turn2, JSON.stringify({ note: 'FINAL' }));
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(node1Runs).toHaveBeenCalledTimes(1);
    expect(graphValues(turn3.fresh.nodes.find((n) => n.nodeId === 'endNode')!)).toEqual({
      val: 'alpha|GO|FINAL'
    });
  });

  it('prevents infinite consumption when a cyclic graph re-enters the same userSelect nodeId', async () => {
    const nodes = [
      makeWorkflowStart('start', { isEntry: true }),
      makeSelectNode('selectLoop', [
        ['again', 'again'],
        ['done', 'done']
      ]),
      makeToolParamsNode('finish', {
        refs: { finalChoice: ['selectLoop', NodeOutputKeyEnum.selectResult] }
      })
    ];
    const edges = [
      graphEdge({ source: 'start', target: 'selectLoop' }),
      graphEdge({ source: 'selectLoop', target: 'selectLoop', handle: 'again' }),
      graphEdge({ source: 'selectLoop', target: 'finish', handle: 'done' })
    ];

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const turn2 = await resumeGraph(nodes, edges, turn1, 'again');
    expect(turn2.result.workflowSuspendResult?.pendingInterrupts).toHaveLength(1);
    expect(turn2.responses.some((r) => r.nodeId === 'finish')).toBe(false);

    const turn3 = await resumeGraph(nodes, edges, turn2, 'done');
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(graphValues(turn3.fresh.nodes.find((n) => n.nodeId === 'finish')!)).toEqual({
      finalChoice: 'done'
    });
  });

  it('handles parallel UserSelect + FormInput converging at Join with frozen skipNodeQueue and stripped histories', async () => {
    const nodes = [
      makeWorkflowStart('start', { isEntry: true }),
      makeSelectNode('selectA', [
        ['yes', 'YES'],
        ['no', 'NO']
      ]),
      makeFormNode('formB'),
      makeToolParamsNode('joinJ', {
        refs: {
          fromA: ['selectA', NodeOutputKeyEnum.selectResult],
          fromB: ['formB', 'comment']
        }
      }),
      makeToolParamsNode('skippedOnNo', { outputs: [] })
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
      if (props.node.nodeId === 'joinJ')
        observedJoinHistories.push(structuredClone(props.histories));
      return origToolParams(props);
    });

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts.map((i) => i.sourceNodeId).sort()).toEqual([
      'formB',
      'selectA'
    ]);
    expect(turn1.result.workflowInteractiveResponse?.status).toBe('pending');

    const selectIdx = suspend1.pendingInterrupts.findIndex((i) => i.sourceNodeId === 'selectA');
    const turn2 = await resumeGraph(nodes, edges, turn1, 'YES', { interruptIndex: selectIdx });
    expect(
      turn2.result.workflowSuspendResult?.pendingInterrupts.map((i) => i.sourceNodeId)
    ).toEqual(['formB']);
    expect(
      turn2.result.workflowSuspendResult?.scopes.root?.dag?.skipNodeQueue?.some(
        (i) => i.id === 'skippedOnNo'
      )
    ).toBe(true);

    const completedHistory: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'old q' } }] },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'old a' } }] }
    ];
    const turn3 = await resumeGraph(nodes, edges, turn2, JSON.stringify({ comment: 'Approved' }), {
      histories: [
        ...completedHistory,
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'trigger' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [{ interactive: turn2.result.workflowInteractiveResponse! }]
        }
      ]
    });
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(turn3.responses.filter((r) => r.nodeId === 'joinJ')).toHaveLength(1);
    expect(observedJoinHistories).toEqual([completedHistory]);
    expect(graphValues(turn3.fresh.nodes.find((n) => n.nodeId === 'joinJ')!)).toEqual({
      fromA: 'YES',
      fromB: 'Approved'
    });
    expect(turn3.checkpointContext.snapshotScopes()).toEqual({});
  });

  it.each(['canvas', 'agent'] as const)(
    'pauses and resumes commercial plugin (%s) without !pluginOutput error and charges fixed fee once',
    async (caller) => {
      mocks.getSystemToolWorkflowRuntime.mockResolvedValue(
        makeCommercialPluginRuntime({
          id: 'commercial-plugin',
          name: 'Commercial Plugin',
          inputKey: 'topic',
          outputKey: 'result',
          withSelect: true,
          currentCost: 10,
          hasTokenFee: true
        })
      );

      const origInput = callbackMap[FlowNodeTypeEnum.pluginInput];
      const origOutput = callbackMap[FlowNodeTypeEnum.pluginOutput];
      vi.spyOn(callbackMap, FlowNodeTypeEnum.pluginInput).mockImplementation(async (props) => {
        props.usagePush([{ moduleName: 'in', totalPoints: 3 }]);
        return origInput(props);
      });
      vi.spyOn(callbackMap, FlowNodeTypeEnum.pluginOutput).mockImplementation(async (props) => {
        props.usagePush([{ moduleName: 'out', totalPoints: 2 }]);
        return origOutput(props);
      });

      const sum = (usages: Array<{ totalPoints?: number }>) =>
        usages.reduce((s, u) => s + (u.totalPoints ?? 0), 0);

      if (caller === 'canvas') {
        const nodes = [
          graphNode({
            id: 'pluginNode',
            type: FlowNodeTypeEnum.pluginModule,
            isEntry: true,
            pluginId: 'commercial-plugin',
            params: { topic: 'FastGPT' },
            outputs: ['result']
          })
        ];
        const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: [] });
        expect(turn1.result.workflowSuspendResult?.pendingInterrupts).toHaveLength(1);
        expect(turn1.responses.some((r) => r.error || r.errorText)).toBe(false);
        expect(sum(turn1.result.flowUsages)).toBe(3);

        const turn2 = await resumeGraph(nodes, [], turn1, 'Confirm');
        expect(turn2.result.workflowSuspendResult).toBeUndefined();
        expect(turn2.responses.some((r) => r.error || r.errorText)).toBe(false);
        expect(graphValues(turn2.fresh.nodes[0]).result).toBe('Confirm');
        expect(sum(turn2.result.flowUsages)).toBe(12);
        expect(turn2.checkpointContext.snapshotScopes()).toEqual({});
      } else {
        const pauseCtx = createWorkflowCheckpointContext();
        const base = {
          runningAppInfo: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'parent-app',
            name: 'P',
            teamId: '654a4107c32f3bf5f998452f',
            tmbId: '65ab7007462ada7dbb899948'
          },
          runningUserInfo: {
            username: 'u',
            teamName: 't',
            memberName: 'm',
            contact: '',
            teamId: '654a4107c32f3bf5f998452f',
            tmbId: '65ab7007462ada7dbb899948',
            hasVerifiedMember: true
          },
          timezone: 'Asia/Shanghai',
          uid: 'u1',
          chatId: 'c1',
          responseChatItemId: 'r1',
          histories: [],
          app: { id: 'assoc-app', name: 'P', systemToolId: 'commercial-plugin' },
          customAppVariables: { topic: 'FastGPT' },
          userChatInput: '',
          maxRunTimes: 20,
          workflowDispatchDeep: 0
        };
        const turn1 = await dispatchAgentPlugin({
          ...base,
          variableContext: createTestVariableContext(),
          checkpointContext: pauseCtx
        } as any);
        expect(turn1.errorMessage).toBeUndefined();
        expect(turn1.interactive).toHaveLength(1);
        expect(sum(turn1.usages ?? [])).toBe(3);

        const resumeCtx = buildResumeContext({
          scopes: pauseCtx.snapshotScopes(),
          pendingInterrupts: turn1.interactive!,
          clientCard: {} as any
        });
        const turn2 = await dispatchAgentPlugin({
          ...base,
          query: [{ text: { content: 'Confirm' } }],
          variableContext: createTestVariableContext(),
          checkpointContext: resumeCtx
        } as any);
        expect(turn2.errorMessage).toBeUndefined();
        expect(turn2.interactive).toBeUndefined();
        expect(sum(turn2.usages ?? [])).toBe(12);
        expect(resumeCtx.snapshotScopes()).toEqual({});
      }
    }
  );

  it('supports debug mode nested LoopRun, shared paymentPause interruptId, and parallel branch carryover', async () => {
    const loopNodes = [
      makeLoopRunNode({ items: ['one'], children: ['loopStart', 'loopSelect'], isEntry: true }),
      makeLoopStart(),
      makeSelectNode('loopSelect', [['k1', 'V1']])
    ];
    const loopEdges = [graphEdge({ source: 'loopStart', target: 'loopSelect' })];

    // 1. 调试欠费暂停：节点卡与合并后的 debugCheckpoint.pendingInterrupts 共用同一 interruptId
    mocks.checkTeamAIPoints.mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);
    const payTurn = await runGraph({
      nodes: structuredClone(loopNodes),
      edges: structuredClone(loopEdges),
      overrides: { mode: 'debug' }
    });
    const payInterruptId = payTurn.result.workflowSuspendResult?.pendingInterrupts[0]?.interruptId;
    expect(payInterruptId).toBeTruthy();
    expect(payTurn.result.debugResponse.nodeResponses.loop1.interactiveResponse).toMatchObject({
      type: 'paymentPause',
      interruptId: payInterruptId,
      status: 'pending'
    });
    mocks.checkTeamAIPoints.mockResolvedValue(undefined);

    // 2. 嵌套 LoopRun 调试往返
    const sseEvents: Array<{ event?: string }> = [];
    const loopTurn1 = await runGraph({
      nodes: structuredClone(loopNodes),
      edges: structuredClone(loopEdges),
      overrides: { mode: 'debug', workflowStreamResponse: (e) => sseEvents.push(e) }
    });
    expect(loopTurn1.result.debugResponse.entryNodeIds).toEqual(['loop1']);
    expect(loopTurn1.result.debugResponse.nodeResponses.loop1.interactiveResponse).toMatchObject({
      type: 'userSelect',
      status: 'pending'
    });
    expect(loopTurn1.result.workflowSuspendResult?.scopes.root?.dag).toBeUndefined();
    expect(sseEvents.some((e) => e.event === SseResponseEventEnum.interactive)).toBe(true);

    const loopTurn2 = await runDebugStep(loopTurn1, { query: [{ text: { content: 'V1' } }] });
    expect(loopTurn2.result.workflowSuspendResult).toBeUndefined();
    expect(loopTurn2.result.debugResponse.entryNodeIds).toEqual([]);
    expect(loopTurn2.responses.find((r) => r.nodeId === 'loop1')).toMatchObject({
      loopRunIterations: 1
    });

    // 3. 并行交互分支单步调试（userSelect + Agent ask_user）：仅恢复被回答分支，未回答分支完整 carryover
    mockCreateLLMResponseQueue(mocks.llm, [
      toolCall({
        id: 'dbg_ask_1',
        name: 'ask_user',
        args: makeAskArgs('Pick agent opt?', ['AgentOpt', 'Other'])
      }),
      ({ body }) =>
        text({ content: `AgentGot:${body.messages.find((m: any) => m.role === 'tool')?.content}` })
    ]);
    const parallelNodes = [
      makeWorkflowStart('dbgStart', { isEntry: true }),
      makeSelectNode('probeSel', [['o1', 'Opt1']]),
      makeAgentNode({ id: 'probeAgent', isEntry: false }),
      makeToolParamsNode('probeSelAns', {
        refs: { picked: ['probeSel', NodeOutputKeyEnum.selectResult] }
      })
    ];
    const parallelEdges = [
      graphEdge({ source: 'dbgStart', target: 'probeSel' }),
      graphEdge({ source: 'dbgStart', target: 'probeAgent' }),
      graphEdge({ source: 'probeSel', target: 'probeSelAns', handle: 'o1' })
    ];

    const step0 = await runGraph({
      nodes: structuredClone(parallelNodes),
      edges: structuredClone(parallelEdges),
      overrides: { mode: 'debug' }
    });
    const step1 = await runDebugStep(step0);
    const suspend1 = step1.result.workflowSuspendResult!;
    expect(step1.result.debugResponse.entryNodeIds.sort()).toEqual(['probeAgent', 'probeSel']);
    expect(mocks.llm).toHaveBeenCalledTimes(1);

    // 仅提交 probeSel -> probeAgent 不执行（LLM 仍为 1 次），其卡片、中断与作用域完整保留
    const selIdx = suspend1.pendingInterrupts.findIndex((i) => i.sourceNodeId === 'probeSel');
    const step2 = await runDebugStep(step1, {
      interruptIndex: selIdx,
      query: [{ text: { content: 'Opt1' } }]
    });
    expect(mocks.llm).toHaveBeenCalledTimes(1);
    expect(step2.result.debugResponse.entryNodeIds.sort()).toEqual(['probeAgent', 'probeSelAns']);
    expect(step2.result.debugResponse.nodeResponses.probeAgent.interactiveResponse).toMatchObject({
      type: 'agentAsk',
      status: 'pending'
    });
    expect(
      step2.result.workflowSuspendResult?.pendingInterrupts.map((i) => i.sourceNodeId)
    ).toEqual(['probeAgent']);
    expect(step2.result.workflowSuspendResult?.scopes['root/probeAgent']).toBeDefined();

    // 点击非交互节点「下一步」（answeringInterrupt=null, query=[]）：推进 probeSelAns，仍不触发 probeAgent
    const step2Next = await runDebugStep(step2, { interruptIndex: null, query: [] });
    expect(mocks.llm).toHaveBeenCalledTimes(1);
    expect(
      graphValues(
        step2Next.result.debugResponse.memoryNodes.find((n) => n.nodeId === 'probeSelAns')!
      )
    ).toEqual({ picked: 'Opt1' });
    expect(step2Next.result.debugResponse.entryNodeIds).toEqual(['probeAgent']);

    // 最后提交 probeAgent -> 收到 AgentOpt 而非 Opt1，LLM 第 2 次调用并收敛完成
    const step3 = await runDebugStep(step2Next, {
      interruptIndex: 0,
      query: [{ text: { content: JSON.stringify({ answers: ['AgentOpt'] }) } }]
    });
    expect(mocks.llm).toHaveBeenCalledTimes(2);
    expect(step3.result.workflowSuspendResult).toBeUndefined();
    expect(step3.result.debugResponse.entryNodeIds).toEqual([]);
    expect(
      graphValues(step3.result.debugResponse.memoryNodes.find((n) => n.nodeId === 'probeAgent')!)[
        NodeOutputKeyEnum.answerText
      ]
    ).toContain('回答：AgentOpt');
  });

  it('queues parallel paused SubApp tools (FormInput + UserSelect) in fastAgent without premature LLM call', async () => {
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
              makeWorkflowStart('form_start', { withInput: true }),
              makeFormNode('subForm', 'detail'),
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
              makeWorkflowStart('sel_start', { withInput: true }),
              makeSelectNode('subSelect', [['k', 'Opt2']]),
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
        requestId: 'req_parallel',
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
        const res = (id: string) =>
          String(
            body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id)?.content ??
              ''
          ).trim();
        return text({ content: `Merged: ${res('call_p1')} + ${res('call_p2')}` });
      }
    ]);

    const nodes = [
      makeAgentNode({
        selectedTools: [
          { id: 'app_form', config: {} },
          { id: 'app_select', config: {} }
        ]
      }),
      makeToolParamsNode('after_agent', {
        refs: { reply: ['agent_node', NodeOutputKeyEnum.answerText] }
      })
    ];
    const edges = [graphEdge({ source: 'agent_node', target: 'after_agent' })];

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    expect(
      turn1.result.workflowSuspendResult?.pendingInterrupts.map((i) => i.parentToolCallId)
    ).toEqual(['call_p1', 'call_p2']);
    expect(mocks.llm).toHaveBeenCalledTimes(1);

    const turn2 = await resumeGraph(nodes, edges, turn1, JSON.stringify({ detail: 'Blueprints' }));
    expect(
      turn2.result.workflowSuspendResult?.pendingInterrupts.map((i) => i.parentToolCallId)
    ).toEqual(['call_p2']);
    expect(mocks.llm).toHaveBeenCalledTimes(1);
    expect(toolStartRuns).toHaveLength(2);

    const turn3 = await resumeGraph(nodes, edges, turn2, 'Opt2');
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(mocks.llm).toHaveBeenCalledTimes(2);
    expect(graphValues(turn3.fresh.nodes.find((n) => n.nodeId === 'after_agent')!)).toEqual({
      reply: 'Merged: Form=Blueprints + Sel=Opt2'
    });
    expect(turn3.checkpointContext.snapshotScopes()).toEqual({});
  });

  it('persists chatAgent sub-agent run and backfills toolResponses + subAgentRef across formInput suspend/resume', async () => {
    const subAppId = '67e0d5535c02d1d5cdede722';
    const subCol = connectionMongo.connection.collection('chat_subagent_items');
    await subCol.deleteMany({ rootChatId: 'workflow-chat' });

    mocks.getAgentRuntimeTools.mockResolvedValue([
      { ...makeSubAppToolMeta(subAppId, 'Budget SubAgent'), supportsResumeAgentId: true }
    ]);
    mocks.loadChildWorkflowWithResource.mockImplementation(async () => {
      const payload = makeChildAppPayload(
        subAppId,
        [
          makeWorkflowStart('sub_start', { isEntry: true, withInput: true }),
          makeFormNode('sub_form', 'budget'),
          makeAnswerNode(
            'sub_ans',
            'Approved={{$sub_form.budget$}} for {{$sub_start.userChatInput$}}'
          )
        ],
        [
          graphEdge({ source: 'sub_start', target: 'sub_form' }),
          graphEdge({ source: 'sub_form', target: 'sub_ans' })
        ]
      );
      return { ...payload, appData: { ...payload.appData, type: AppTypeEnum.chatAgent } };
    });

    let secondTurnToolContent = '';
    mockCreateLLMResponseQueue(mocks.llm, [
      toolCall({ id: 'call_sub_e2e', name: subAppId, args: { userChatInput: 'Q4 plan' } }),
      ({ body }) => {
        secondTurnToolContent = String(body.messages.find((m) => m.role === 'tool')?.content ?? '');
        return text({ content: 'Parent final reply' });
      }
    ]);

    const nodes = [makeAgentNode({ selectedTools: [{ id: subAppId, config: {} }] })];
    const turn1 = await runGraph({
      nodes: structuredClone(nodes),
      edges: [],
      overrides: { runtimeControl: { persistSubagent: true } }
    });
    expect(turn1.result.workflowSuspendResult?.pendingInterrupts[0]).toMatchObject({
      parentToolCallId: 'call_sub_e2e',
      sourceNodeId: 'sub_form'
    });
    expect(await subCol.countDocuments({ rootChatId: 'workflow-chat' })).toBe(0);

    const turn2 = await resumeGraph(nodes, [], turn1, JSON.stringify({ budget: '$50k' }), {
      histories: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Start task' } }] },
        { obj: ChatRoleEnum.AI, value: turn1.result.assistantResponses }
      ],
      runtimeControl: { persistSubagent: true }
    });
    expect(turn2.result.workflowSuspendResult).toBeUndefined();

    const rawDocs = await subCol.find({ rootChatId: 'workflow-chat' }).toArray();
    expect(rawDocs).toHaveLength(1);
    expect(rawDocs[0]).toMatchObject({
      runSeq: 1,
      status: 'completed',
      rootChatItemDataId: 'workflow-response',
      input: [{ text: { content: 'Q4 plan' } }]
    });
    expect(rawDocs[0]).not.toHaveProperty('parentRunSeq');
    expect(rawDocs[0]?.createdAt).toBeInstanceOf(Date);
    const subSessionId = String(rawDocs[0].subSessionId);

    const expectedAnswer = '\nApproved=$50k for Q4 plan';
    const expectedRef = { subSessionId, runSeq: 1, status: 'completed' as const };
    expect(
      turn2.result.assistantResponses
        .flatMap((v) => v.toolResponses ?? [])
        .find((r) => r.id === 'call_sub_e2e')
    ).toEqual({
      id: 'call_sub_e2e',
      functionName: subAppId,
      response: expectedAnswer,
      subAgentRef: expectedRef
    });

    const merged = mergeResumedAssistantValues({
      existing: turn1.result.assistantResponses,
      incoming: turn2.result.assistantResponses
    });
    expect(merged.some((item) => item.toolResponses?.length)).toBe(false);
    expect(merged.flatMap((v) => v.tools ?? []).find((t) => t.id === 'call_sub_e2e')).toMatchObject(
      {
        id: 'call_sub_e2e',
        response: expectedAnswer,
        subAgentRef: expectedRef
      }
    );
    const replayedTool = chats2GPTMessages({
      messages: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Start task' } }] },
        { obj: ChatRoleEnum.AI, value: merged }
      ],
      reserveTool: true,
      reserveId: false
    }).find((m): m is ChatCompletionToolMessageParam => m.role === 'tool');
    expect(replayedTool).toMatchObject({
      tool_call_id: 'call_sub_e2e',
      content: secondTurnToolContent
    });
  });

  it('末端 Agent 轻量断点恢复到新增的审批循环，答复只消费一次且不重跑开始节点', async () => {
    mockCreateLLMResponseQueue(mocks.llm, [
      toolCall({ id: 'format', name: 'ask_user', args: makeAskArgs('Format?', ['MD', 'JSON']) }),
      ({ body }) => text({ content: String(body.messages.find((m) => m.role === 'tool')?.content) })
    ]);
    const nodes = [
      makeWorkflowStart('start', { isEntry: true, withInput: true }),
      makeAgentNode({ id: 'writer', isEntry: false })
    ];
    const edges = [graphEdge({ source: 'start', target: 'writer' })];
    const first = await runGraph({
      ...structuredClone({ nodes, edges }),
      overrides: { query: [{ text: { content: 'go' } }] }
    });
    expect(first.result.workflowSuspendResult?.pendingInterrupts[0].prompt.type).toBe('agentAsk');
    expect(first.result.workflowSuspendResult?.scopes.root?.dag).toBeUndefined();

    // 旧版只有 Agent 票据。重新发布后从该票据进入循环，下一次挂起应已保存正常调度游标。
    nodes.push(
      makeSelectNode('review', [
        ['again', '修改'],
        ['pass', '通过']
      ]),
      makeAnswerNode('end', '已通过')
    );
    edges.push(
      graphEdge({ source: 'writer', target: 'review' }),
      graphEdge({ source: 'review', target: 'writer', handle: 'again' }),
      graphEdge({ source: 'review', target: 'end', handle: 'pass' })
    );
    const review = await resumeGraph(nodes, edges, first, JSON.stringify({ answers: ['JSON'] }));
    expect(review.result.scheduleError).toBeUndefined();
    expect(
      review.result.workflowSuspendResult?.pendingInterrupts.map((entry) => entry.sourceNodeId)
    ).toEqual(['review']);
    expect(review.result.workflowSuspendResult?.scopes.root.dag?.schedule).toBeDefined();
    expect(review.responses.some((r) => r.nodeId === 'start')).toBe(false);
    // 审批未结束时输出只保存在游标，不能提前泄露给父图。
    expect(
      graphValues(review.fresh.nodes.find((n) => n.nodeId === 'writer')!).answerText
    ).toBeUndefined();
    expect(review.result.workflowSuspendResult?.scopes.root.dag?.nodeOutputs).toContainEqual(
      expect.objectContaining({
        nodeId: 'writer',
        key: NodeOutputKeyEnum.answerText,
        value: expect.stringContaining('回答：JSON')
      })
    );
    const done = await resumeGraph(nodes, edges, review, '通过');
    expect(done.responses.map((r) => r.nodeId)).toEqual(['review', 'end']);
    expect(graphValues(done.fresh.nodes.find((n) => n.nodeId === 'writer')!).answerText).toContain(
      '回答：JSON'
    );
    expect(done.result.workflowSuspendResult).toBeUndefined();
    expect(mocks.llm).toHaveBeenCalledTimes(2);
  });

  it('omits root.dag for workflowStart -> terminal Agent agentAsk, but preserves root.dag when upstream nodes ran', async () => {
    mockCreateLLMResponseQueue(mocks.llm, [
      toolCall({
        id: 'call_simple',
        name: 'ask_user',
        args: makeAskArgs('Format?', ['MD', 'JSON'])
      }),
      ({ body }) =>
        text({ content: `Chosen: ${body.messages.find((m: any) => m.role === 'tool')?.content}` })
    ]);
    const simpleNodes = [
      makeWorkflowStart('wfStartOnly', { isEntry: true, withInput: true }),
      makeAgentNode({ id: 'simple_agent', isEntry: false })
    ];
    const simpleEdges = [graphEdge({ source: 'wfStartOnly', target: 'simple_agent' })];

    const s1 = await runGraph({
      nodes: structuredClone(simpleNodes),
      edges: structuredClone(simpleEdges),
      overrides: { query: [{ text: { content: 'hi' } }] }
    });
    expect(s1.result.workflowSuspendResult?.scopes.root?.dag).toBeUndefined();
    const s2 = await resumeGraph(
      simpleNodes,
      simpleEdges,
      s1,
      JSON.stringify({ answers: ['JSON'] })
    );
    expect(s2.result.workflowSuspendResult).toBeUndefined();
    expect(
      graphValues(s2.fresh.nodes.find((n) => n.nodeId === 'simple_agent')!)[
        NodeOutputKeyEnum.answerText
      ]
    ).toContain('回答：JSON');
    expect(s2.checkpointContext.snapshotScopes()).toEqual({});

    const seenSys: string[] = [];
    const cap =
      (resp: any) =>
      ({ body }: any) => {
        seenSys.push(String(body.messages.find((m: any) => m.role === 'system')?.content ?? ''));
        return resp;
      };
    mockCreateLLMResponseQueue(mocks.llm, [
      cap(toolCall({ id: 'up1', name: 'ask_user', args: makeAskArgs('S1?', ['Yes', 'No']) })),
      cap(toolCall({ id: 'up2', name: 'ask_user', args: makeAskArgs('S2?', ['Go', 'Stop']) })),
      cap(text({ content: 'All confirmed' }))
    ]);
    const upNodes = [
      makeWorkflowStart('wfStart', { isEntry: true, withInput: true }),
      makeToolParamsNode('upstreamFetch', { params: { secret: 'UPSTREAM_TOKEN_42' } }),
      makeAgentNode({
        id: 'terminal_agent',
        isEntry: false,
        systemPrompt: 'Ctx: {{$upstreamFetch.secret$}}'
      })
    ];
    const upEdges = [
      graphEdge({ source: 'wfStart', target: 'upstreamFetch' }),
      graphEdge({ source: 'upstreamFetch', target: 'terminal_agent' })
    ];

    const u1 = await runGraph({
      nodes: structuredClone(upNodes),
      edges: structuredClone(upEdges),
      overrides: { query: [{ text: { content: 'go' } }] }
    });
    expect(u1.result.workflowSuspendResult?.scopes.root?.dag?.nodeOutputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeId: 'upstreamFetch', value: 'UPSTREAM_TOKEN_42' })
      ])
    );
    const u2 = await resumeGraph(upNodes, upEdges, u1, JSON.stringify({ answers: ['Yes'] }));
    expect(u2.result.workflowSuspendResult?.scopes.root?.dag?.nodeOutputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeId: 'upstreamFetch', value: 'UPSTREAM_TOKEN_42' })
      ])
    );
    const u3 = await resumeGraph(upNodes, upEdges, u2, JSON.stringify({ answers: ['Go'] }));
    expect(u3.result.workflowSuspendResult).toBeUndefined();
    expect(seenSys).toHaveLength(3);
    expect(seenSys.every((s) => s.includes('UPSTREAM_TOKEN_42'))).toBe(true);
  });

  it('merges dual-node paymentPause (priority=0) over parallel agentAsk (priority=1), strips provisional card, and resumes all cleanly', async () => {
    mockCreateLLMResponseQueue(mocks.llm, [
      toolCall({
        id: 'call_p_ask',
        name: 'ask_user',
        args: makeAskArgs('Mode?', ['Fast', 'Safe'])
      }),
      ({ body }) =>
        text({ content: `Done:${body.messages.find((m: any) => m.role === 'tool')?.content}` })
    ]);
    // start OK -> paidA / paidB 欠费暂停合并为 1 条 priority=0 中断 -> parallelAgent 正常进入并触发 agentAsk(priority=1)
    mocks.checkTeamAIPoints
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough)
      .mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough)
      .mockResolvedValue(undefined);

    const nodes = [
      makeWorkflowStart('start', { isEntry: true }),
      makeToolParamsNode('paidA', { params: { a: 'A_OK' } }),
      makeToolParamsNode('paidB', { params: { b: 'B_OK' } }),
      makeAgentNode({ id: 'parallelAgent', isEntry: false }),
      makeToolParamsNode('join', {
        refs: {
          a: ['paidA', 'a'],
          b: ['paidB', 'b'],
          agentOut: ['parallelAgent', NodeOutputKeyEnum.answerText]
        }
      })
    ];
    const edges = [
      graphEdge({ source: 'start', target: 'paidA' }),
      graphEdge({ source: 'start', target: 'paidB' }),
      graphEdge({ source: 'start', target: 'parallelAgent' }),
      graphEdge({ source: 'paidA', target: 'join' }),
      graphEdge({ source: 'paidB', target: 'join' }),
      graphEdge({ source: 'parallelAgent', target: 'join' })
    ];

    const turn1 = await runGraph({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const suspend1 = turn1.result.workflowSuspendResult!;
    expect(suspend1.pendingInterrupts.map((i) => i.prompt.type)).toEqual([
      'paymentPause',
      'agentAsk'
    ]);
    expect(turn1.result.assistantResponses.filter((v) => v.interactive)).toHaveLength(1);
    expect(turn1.result.assistantResponses.find((v) => v.interactive)?.interactive?.type).toBe(
      'paymentPause'
    );

    mocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const turn2 = await resumeGraph(nodes, edges, turn1, 'continue');
    expect(turn2.result.workflowSuspendResult?.pendingInterrupts.map((i) => i.prompt.type)).toEqual(
      ['agentAsk']
    );

    const turn3 = await resumeGraph(nodes, edges, turn2, JSON.stringify({ answers: ['Safe'] }));
    expect(turn3.result.workflowSuspendResult).toBeUndefined();
    expect(graphValues(turn3.fresh.nodes.find((n) => n.nodeId === 'join')!)).toEqual({
      a: 'A_OK',
      b: 'B_OK',
      agentOut: expect.stringContaining('回答：Safe')
    });
    expect(turn3.checkpointContext.snapshotScopes()).toEqual({});
  });

  it.each(['agent', 'appModule', 'pluginModule'] as const)(
    'resumes pre_execute paymentPause cleanly for %s without history leakage, input overwrite, or stacked paymentPause',
    async (target) => {
      if (target === 'agent') {
        const observedHistories: ChatItemMiniType[][] = [];
        mockCreateLLMResponseQueue(mocks.llm, [
          ({ body }) => text({ content: `N=${body.messages.length}` })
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
        expect(turn1.result.workflowSuspendResult?.pendingInterrupts[0].prompt.type).toBe(
          'paymentPause'
        );
        expect(mocks.llm).not.toHaveBeenCalled();

        mocks.checkTeamAIPoints.mockResolvedValue(undefined);
        const completedPair: ChatItemMiniType[] = [
          { obj: ChatRoleEnum.Human, value: [{ text: { content: 'prev q' } }] },
          { obj: ChatRoleEnum.AI, value: [{ text: { content: 'prev a' } }] }
        ];
        const turn2 = await resumeGraph(nodes, [], turn1, 'continue', {
          histories: [
            ...completedPair,
            { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Real prompt' } }] },
            {
              obj: ChatRoleEnum.AI,
              value: [{ interactive: turn1.result.workflowInteractiveResponse! }]
            }
          ]
        });
        expect(turn2.result.workflowSuspendResult).toBeUndefined();
        expect(observedHistories).toEqual([completedPair]);
        return;
      }

      if (target === 'appModule') {
        mocks.loadChildWorkflowWithResource.mockResolvedValue(
          makeChildAppPayload(
            'paid-child-app',
            [
              makeWorkflowStart('cStart', { withInput: true }),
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
        expect(turn1.result.workflowSuspendResult?.pendingInterrupts[0]).toMatchObject({
          priority: 0,
          scopePath: 'root/parentApp/child'
        });

        // 仍未充值时再次点继续：沿用已有子层 paymentPause，绝不叠加第二条欠费卡
        mocks.checkTeamAIPoints.mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);
        const turnStillUnpaid = await resumeGraph(nodes, [], turn1, 'continue');
        expect(turnStillUnpaid.result.workflowSuspendResult?.pendingInterrupts).toHaveLength(1);
        expect(turnStillUnpaid.result.workflowSuspendResult?.pendingInterrupts[0].scopePath).toBe(
          'root/parentApp/child'
        );

        mocks.checkTeamAIPoints.mockResolvedValue(undefined);
        const turn2 = await resumeGraph(nodes, [], turnStillUnpaid, 'continue');
        expect(turn2.result.workflowSuspendResult).toBeUndefined();
        expect(graphValues(turn2.fresh.nodes[0])[NodeOutputKeyEnum.answerText]).toBe(
          '\nChildGot=ORIGINAL_SECRET_QUERY'
        );
        return;
      }

      mocks.getSystemToolWorkflowRuntime.mockResolvedValue(
        makeCommercialPluginRuntime({
          id: 'commercial-paid-plugin',
          name: 'Paid Plugin',
          inputKey: 'keyword',
          outputKey: 'echo',
          currentCost: 0
        })
      );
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
      expect(turn1.result.workflowSuspendResult?.pendingInterrupts[0]).toMatchObject({
        priority: 0,
        scopePath: 'root/parentPlugin/child'
      });

      mocks.checkTeamAIPoints.mockResolvedValue(undefined);
      const turn2 = await resumeGraph(nodes, [], turn1, 'continue');
      expect(turn2.result.workflowSuspendResult).toBeUndefined();
      expect(graphValues(turn2.fresh.nodes[0]).echo).toBe('ORIGINAL_PLUGIN_PARAM');
    }
  );
});
