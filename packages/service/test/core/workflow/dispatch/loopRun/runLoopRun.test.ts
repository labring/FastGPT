import {
  createTestWorkflowDispatch,
  captureTestWorkflowContext,
  getCapturedTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createContainerVariableProbe } from '../utils/containerVariableProbe';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { WorkflowVariableStateLike } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { DispatchFlowResponse } from '@fastgpt/service/core/workflow/dispatch/type';
import {
  createNodeSummary,
  createWorkflowRuntimeSummary,
  summarizeRuntimeNodeResponses
} from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { createEdge, createNode } from '../../utils';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';

const makeLoopBodyInterrupt = (nodeId = 'userSelectNode'): PendingInterruptEntry => ({
  interruptId: `int_${nodeId}`,
  scopePath: 'root/body',
  rootEntryNodeId: 'loopNode',
  sourceNodeId: nodeId,
  priority: 1,
  prompt: {
    type: 'userSelect',
    params: { description: 'Choose', userSelectOptions: [] }
  }
});

const makeLoopResumeCheckpointContext = (nodeState: Record<string, unknown>) => {
  const interrupt = makeLoopBodyInterrupt();
  return createWorkflowCheckpointContext({
    checkpoint: {
      scopes: {
        root: { nodeState }
      },
      pendingInterrupts: [interrupt]
    },
    answeringInterrupt: interrupt
  });
};

const runWorkflowMock = vi.fn();

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: (args: any) => runWorkflowMock(captureTestWorkflowContext(args))
}));

// Import after mocks so runLoopRun pulls the mocked modules.
import { dispatchLoopRun as dispatchLoopRunWithoutContext } from '@fastgpt/service/core/workflow/dispatch/loopRun/runLoopRun';
import { createTestWorkflowFileContext, runWithTestWorkflowContext } from '../context/fixtures';

const dispatchLoopRun = createTestWorkflowDispatch(dispatchLoopRunWithoutContext);

// ─── helpers ──────────────────────────────────────────────────────────────────

const createNodeResponseSinkMock = () => ({
  publish: vi.fn(async (inputs: Array<{ response: ChatHistoryItemResType; parentId?: string }>) =>
    inputs.map(({ response, parentId }) => ({
      ...response,
      ...(parentId && !response.parentId ? { parentId } : {})
    }))
  )
});

const makeInput = (
  override: Partial<FlowNodeInputItemType> & { key: string }
): FlowNodeInputItemType =>
  ({
    renderTypeList: [],
    valueType: 'any' as any,
    label: '',
    ...override
  }) as FlowNodeInputItemType;

const makeLoopRunNode = (
  customOutputs: { key: string; ref: [string, string]; valueType?: string }[] = []
): RuntimeNodeItemType => ({
  nodeId: 'loopRun1',
  name: 'LoopRun',
  avatar: '',
  flowNodeType: FlowNodeTypeEnum.loopRun,
  showStatus: true,
  isEntry: true,
  catchError: false,
  inputs: [
    makeInput({ key: NodeInputKeyEnum.loopRunMode, value: LoopRunModeEnum.array }),
    makeInput({ key: NodeInputKeyEnum.loopRunInputArray, value: [] }),
    makeInput({ key: NodeInputKeyEnum.childrenNodeIdList, value: ['startNode', 'chatNode'] }),
    ...customOutputs.map((c) =>
      makeInput({
        key: c.key,
        canEdit: true,
        value: c.ref,
        valueType: (c.valueType ?? 'string') as any
      })
    )
  ],
  outputs: customOutputs.map((c) => ({
    id: c.key,
    key: c.key,
    label: c.key,
    type: FlowNodeOutputTypeEnum.dynamic,
    valueType: (c.valueType ?? 'string') as any
  }))
});

const makeRuntimeNodes = (
  childNodeValue?: any,
  opts: { withBreak?: boolean } = {}
): RuntimeNodeItemType[] => {
  const nodes: RuntimeNodeItemType[] = [
    makeLoopRunNode(),
    {
      nodeId: 'startNode',
      name: 'LoopRunStart',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.loopRunStart,
      showStatus: false,
      isEntry: false,
      inputs: [
        makeInput({ key: NodeInputKeyEnum.loopRunMode, value: LoopRunModeEnum.array }),
        makeInput({ key: NodeInputKeyEnum.nestedStartInput, value: undefined }),
        makeInput({ key: NodeInputKeyEnum.nestedStartIndex, value: undefined })
      ],
      outputs: []
    },
    {
      nodeId: 'chatNode',
      name: 'Chat',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.chatNode,
      showStatus: true,
      isEntry: false,
      inputs: [],
      outputs: [
        {
          id: 'answer',
          key: 'answer',
          label: '',
          type: 'static' as any,
          valueType: 'string' as any,
          value: childNodeValue
        }
      ]
    }
  ];
  if (opts.withBreak) {
    nodes.push({
      nodeId: 'breakNode',
      name: 'LoopRunBreak',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.loopRunBreak,
      showStatus: false,
      isEntry: false,
      inputs: [],
      outputs: []
    });
  }
  return nodes;
};

const makeDispatchFlowResponse = (
  overrides: Partial<DispatchFlowResponse> & { nodeResponses?: ChatHistoryItemResType[] } = {}
): DispatchFlowResponse => {
  const { nodeResponses = [], ...rest } = overrides;
  return {
    flowUsages: [],
    debugResponse: { memoryEdges: [], memoryNodes: [], entryNodeIds: [], nodeResponses: {} },
    workflowInteractiveResponse: undefined,
    [DispatchNodeResponseKeyEnum.toolResponse]: null,
    [DispatchNodeResponseKeyEnum.assistantResponses]: [],
    [DispatchNodeResponseKeyEnum.runTimes]: 1,
    [DispatchNodeResponseKeyEnum.newVariables]: {},
    workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, nodeResponses),
    durationSeconds: 0,
    ...rest
  } as DispatchFlowResponse;
};

const makeResponseItem = (nodeId: string, override: Partial<ChatHistoryItemResType> = {}) =>
  ({
    nodeId,
    moduleType: FlowNodeTypeEnum.chatNode,
    moduleName: nodeId,
    ...override
  }) as ChatHistoryItemResType;

const makeVariableState = (variables: Record<string, unknown> = {}): WorkflowVariableStateLike =>
  ({
    get: (key: string) => variables[key],
    set: async (key: string, value: unknown) => {
      variables[key] = value;
      return value;
    },
    getStoreValue: (key: string) => variables[key],
    getFileStoreValueByRuntimeUrl: () => undefined,
    toRuntimeRecord: () => variables,
    toStoreRecord: () => variables,
    clone: () => makeVariableState({ ...variables })
  }) satisfies WorkflowVariableStateLike;

const makeProps = (
  params: any,
  opts: { withBreak?: boolean; childrenNodeIdList?: string[] } = {}
) => {
  const runtimeNodes = makeRuntimeNodes('from-chat', { withBreak: opts.withBreak });
  const node = runtimeNodes[0];
  // Keep childrenNodeIdList in sync with whether a break node exists
  const defaultChildren = opts.withBreak
    ? ['startNode', 'chatNode', 'breakNode']
    : ['startNode', 'chatNode'];
  const finalParams = {
    ...params,
    [NodeInputKeyEnum.childrenNodeIdList]:
      opts.childrenNodeIdList ?? params[NodeInputKeyEnum.childrenNodeIdList] ?? defaultChildren
  };
  return {
    params: finalParams,
    node,
    runtimeNodes,
    runtimeNodesMap: new Map(runtimeNodes.map((n) => [n.nodeId, n])),
    runtimeEdges: [],
    variableContext: makeVariableState(),
    usagePush: vi.fn(),
    nodeSummary: createNodeSummary()
  } as any;
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('runLoopRun (integration with mocked runWorkflow)', () => {
  beforeEach(() => {
    runWorkflowMock.mockReset();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    // 缩小实例配置中的迭代上限，保留溢出边界覆盖并避免依赖已退役的 ENV。
    Object.assign(global.systemInstanceConfig.performance.workflow, {
      maxLoopTimes: 5,
      parallelMaxConcurrency: 5
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('从 WorkflowContext 读取停止检查，不执行后续循环', async () => {
    let stopping = false;
    const checkIsStopping = vi.fn(() => stopping);
    const fileContext = await createTestWorkflowFileContext();
    runWorkflowMock.mockImplementation(async () => {
      stopping = true;
      return makeDispatchFlowResponse();
    });
    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b']
    });

    await runWithTestWorkflowContext({ checkIsStopping, mcpClientMemory: {}, fileContext }, () =>
      dispatchLoopRunWithoutContext(props)
    );

    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect(checkIsStopping).toHaveReturnedWith(true);
    expect(props).not.toHaveProperty('checkIsStopping');
  });

  it.each([
    [FlowNodeTypeEnum.classifyQuestion, 'removed', undefined],
    [FlowNodeTypeEnum.classifyQuestion, 'kept', 'previous result'],
    [FlowNodeTypeEnum.ifElseNode, 'removed', undefined],
    [FlowNodeTypeEnum.ifElseNode, 'kept', 'previous result'],
    [FlowNodeTypeEnum.ifElseNode, 'ELSE IF 1', 'previous result'],
    [FlowNodeTypeEnum.ifElseNode, 'ELSE', 'previous result']
  ] as const)(
    'captures LoopRun outputs from %s via %s in a restored graph',
    async (type, branch, value) => {
      const props = makeProps({
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['first']
      });
      const node = makeLoopRunNode([{ key: 'result', ref: ['source', 'result'] }]);
      node.inputs.at(-1)!.renderTypeList = [FlowNodeInputTypeEnum.reference];
      props.node = props.runtimeNodes[0] = node;

      const source = createNode('source', type);
      source.inputs = [
        type === FlowNodeTypeEnum.ifElseNode
          ? makeInput({
              key: NodeInputKeyEnum.ifElseList,
              value: [
                { branchId: 'kept', condition: 'AND', list: [] },
                { condition: 'AND', list: [] }
              ]
            })
          : makeInput({ key: NodeInputKeyEnum.agents, value: [{ key: 'kept', value: 'Kept' }] })
      ];
      source.outputs = [
        {
          id: 'result',
          key: 'result',
          type: FlowNodeOutputTypeEnum.static,
          value: 'previous result'
        }
      ];
      props.runtimeNodes.push(source);
      props.runtimeNodesMap.set(source.nodeId, source);
      props.runtimeNodesMap.set(node.nodeId, node);
      props.runtimeEdges = [
        createEdge({
          source: 'source',
          target: node.nodeId,
          status: 'active',
          sourceHandle: `source-source-${branch}`
        })
      ];
      props.checkpointContext = makeLoopResumeCheckpointContext({
        iteration: 1,
        loopHistory: []
      });
      runWorkflowMock.mockResolvedValue(makeDispatchFlowResponse());

      const result = await dispatchLoopRun(props);

      expect(result.data).toStrictEqual({ result: value });
    }
  );

  it('array mode 数组正常跑完 → loopHistory 全 success, data 含最后一轮快照', async () => {
    // Each iteration returns a clean response that writes a new value to chatNode
    runWorkflowMock.mockImplementation((args: any) => {
      // Simulate chatNode producing an output for this iteration
      const chatNode = args.runtimeNodes.find((n: any) => n.nodeId === 'chatNode');
      if (chatNode)
        chatNode.outputs[0].value = `v-${
          args.runtimeNodes
            .find((n: any) => n.nodeId === 'startNode')
            ?.inputs.find((i: any) => i.key === NodeInputKeyEnum.nestedStartInput)?.value
        }`;
      const nodeResponses = [makeResponseItem('startNode'), makeResponseItem('chatNode')];
      return Promise.resolve(
        makeDispatchFlowResponse({
          workflowRuntimeSummary: {
            ...createWorkflowRuntimeSummary(),
            ...summarizeRuntimeNodeResponses(undefined, nodeResponses),
            llmInputTokens: 5,
            llmOutputTokens: 2
          },
          nodeResponses
        })
      );
    });

    const customOutputs = [{ key: 'answer', ref: ['chatNode', 'answer'] as [string, string] }];
    const runtimeNodes = makeRuntimeNodes();
    const node = makeLoopRunNode(customOutputs);
    runtimeNodes[0] = node;
    const props = {
      params: {
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      },
      node,
      runtimeNodes,
      runtimeNodesMap: new Map(runtimeNodes.map((n) => [n.nodeId, n])),
      runtimeEdges: [],
      variableContext: makeVariableState(),
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary()
    } as any;

    const result: any = await dispatchLoopRun(props);

    expect(runWorkflowMock).toHaveBeenCalledTimes(3);
    expect(props.nodeSummary).toMatchObject({
      llmInputTokens: 15,
      llmOutputTokens: 6
    });
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.loopRunIterations).toBe(3);
    expect(nodeResponse.loopRunHistory).toHaveLength(3);
    expect(nodeResponse.loopRunHistory.every((h: any) => h.success)).toBe(true);
    // Last snapshot exposed on data
    expect(result.data.answer).toBe('v-c');
    expect(result.error).toBeUndefined();
  });

  it('子运行返回的 newVariables 不再透出到 loopRun 节点结果', async () => {
    runWorkflowMock.mockImplementation((args: any) => {
      void getCapturedTestWorkflowContext(args).variableContext.set('runtimeOnly', 'runtime-value');
      return Promise.resolve(
        makeDispatchFlowResponse({
          [DispatchNodeResponseKeyEnum.newVariables]: {
            runtimeOnly: { secret: 'encrypted-store-value' }
          }
        })
      );
    });

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['a']
    });

    const result: any = await dispatchLoopRun(props);

    expect(result[DispatchNodeResponseKeyEnum.newVariables]).toBeUndefined();
  });

  it('每轮成功结束后把 clone 中的全局变量提交回父状态，下一轮可读取上一轮更新', async () => {
    const parentVariableState = makeVariableState({ count: 0 });
    const originalSet = parentVariableState.set;
    parentVariableState.set = vi.fn((key: string, value: unknown) => originalSet(key, value));
    let iteration = 0;

    runWorkflowMock.mockImplementation(async (args: any) => {
      iteration++;
      expect(getCapturedTestWorkflowContext(args).variableContext).not.toBe(parentVariableState);
      if (iteration === 1) {
        expect(getCapturedTestWorkflowContext(args).variableContext.get('count')).toBe(0);
        await getCapturedTestWorkflowContext(args).variableContext.set('count', 1);
      } else {
        expect(getCapturedTestWorkflowContext(args).variableContext.get('count')).toBe(1);
        await getCapturedTestWorkflowContext(args).variableContext.set('count', 2);
      }

      return makeDispatchFlowResponse({
        nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
      });
    });

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['first', 'second']
    });
    props.variableContext = parentVariableState;

    await dispatchLoopRun(props);

    expect(parentVariableState.get('count')).toBe(2);
    expect(parentVariableState.set).toHaveBeenCalledWith('count', 1);
    expect(parentVariableState.set).toHaveBeenCalledWith('count', 2);
  });

  it('循环体内变量更新外部节点输出后，每轮成功结束会同步到父运行态', async () => {
    let iteration = 0;

    runWorkflowMock.mockImplementation((args: any) => {
      iteration++;
      if (iteration === 2) {
        const parentExternalNode = props.runtimeNodes.find(
          (node: RuntimeNodeItemType) => node.nodeId === 'externalText'
        );
        expect(parentExternalNode?.outputs[0].value).toBe('first');
      }

      const currentItem = args.runtimeNodes
        .find((node: any) => node.nodeId === 'startNode')
        ?.inputs.find((input: any) => input.key === NodeInputKeyEnum.nestedStartInput)?.value;
      const externalNode = args.runtimeNodes.find((node: any) => node.nodeId === 'externalText');
      const chatNode = args.runtimeNodes.find((node: any) => node.nodeId === 'chatNode');

      externalNode.outputs[0].value = currentItem;
      chatNode.outputs[0].value = `child-${currentItem}`;
      if (unchangedExternalNode) {
        unchangedExternalNode.outputs[0].value = 'changed-by-sibling';
      }

      return Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [
            makeResponseItem('startNode'),
            makeResponseItem('chatNode'),
            makeResponseItem('variableUpdateNode')
          ]
        })
      );
    });

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['first', 'second']
    });
    props.params[NodeInputKeyEnum.childrenNodeIdList] = [
      'startNode',
      'chatNode',
      'variableUpdateNode'
    ];
    props.runtimeNodes.push({
      nodeId: 'externalText',
      name: 'External Text',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.textEditor,
      showStatus: false,
      isEntry: false,
      catchError: false,
      inputs: [],
      outputs: [
        {
          id: 'text',
          key: 'text',
          label: 'text',
          type: FlowNodeOutputTypeEnum.static,
          valueType: 'string' as any,
          value: 'before-loop'
        }
      ]
    });
    props.runtimeNodes.push({
      nodeId: 'unchangedExternal',
      name: 'Unchanged External',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.textEditor,
      showStatus: false,
      isEntry: false,
      catchError: false,
      inputs: [],
      outputs: [
        {
          id: 'text',
          key: 'text',
          label: 'text',
          type: FlowNodeOutputTypeEnum.static,
          valueType: 'string' as any,
          value: 'before-loop'
        }
      ]
    });
    const unchangedExternalNode = props.runtimeNodes.find(
      (node: RuntimeNodeItemType) => node.nodeId === 'unchangedExternal'
    );
    props.runtimeNodes.push({
      nodeId: 'variableUpdateNode',
      name: 'Variable Update',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.variableUpdate,
      showStatus: false,
      isEntry: false,
      catchError: false,
      inputs: [],
      outputs: []
    });
    props.runtimeNodesMap = new Map(
      props.runtimeNodes.map((node: RuntimeNodeItemType) => [node.nodeId, node])
    );

    await dispatchLoopRun(props);

    const externalNode = props.runtimeNodes.find(
      (node: RuntimeNodeItemType) => node.nodeId === 'externalText'
    );
    const childNode = props.runtimeNodes.find(
      (node: RuntimeNodeItemType) => node.nodeId === 'chatNode'
    );

    expect(externalNode?.outputs[0].value).toBe('second');
    expect(unchangedExternalNode?.outputs[0].value).toBe('changed-by-sibling');
    expect(childNode?.outputs[0].value).toBe('from-chat');
  });

  it('失败轮不会把 clone 中的全局变量和外部节点 output 提交回父状态', async () => {
    const parentVariableState = makeVariableState({ count: 0 });

    const probe = createContainerVariableProbe(parentVariableState);
    runWorkflowMock.mockImplementation(async (args: any) => {
      const externalNode = args.runtimeNodes.find((node: any) => node.nodeId === 'externalText');
      externalNode.outputs[0].value = 'failed-update';
      await probe.writeCount(args, 1);
      expect(getCapturedTestWorkflowContext(args).variableContext.get('count')).toBe(1);

      return makeDispatchFlowResponse({
        nodeResponses: [makeResponseItem('startNode', { error: 'boom' })]
      });
    });

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['first']
    });
    props.variableContext = parentVariableState;
    props.runningAppInfo = { isChildApp: false };
    props.workflowStreamResponse = probe.writer;
    props.params[NodeInputKeyEnum.childrenNodeIdList] = [
      'startNode',
      'chatNode',
      'variableUpdateNode'
    ];
    props.runtimeNodes.push({
      nodeId: 'externalText',
      name: 'External Text',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.textEditor,
      showStatus: false,
      isEntry: false,
      catchError: false,
      inputs: [],
      outputs: [
        {
          id: 'text',
          key: 'text',
          label: 'text',
          type: FlowNodeOutputTypeEnum.static,
          valueType: 'string' as any,
          value: 'before-loop'
        }
      ]
    });
    props.runtimeNodes.push({
      nodeId: 'variableUpdateNode',
      name: 'Variable Update',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.variableUpdate,
      showStatus: false,
      isEntry: false,
      catchError: false,
      inputs: [],
      outputs: []
    });

    await dispatchLoopRun(props);

    const externalNode = props.runtimeNodes.find(
      (node: RuntimeNodeItemType) => node.nodeId === 'externalText'
    );
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect(externalNode?.outputs[0].value).toBe('before-loop');
    expect(parentVariableState.get('count')).toBe(0);
    expect(probe.updates).toEqual([]);
  });

  it('array mode 第 2 轮节点出错 → 本轮 success:false, 失败轮快照对未跑节点返回 undefined', async () => {
    let iter = 0;
    runWorkflowMock.mockImplementation((args: any) => {
      iter++;
      const chatNode = args.runtimeNodes.find((n: any) => n.nodeId === 'chatNode');
      if (iter === 1) {
        chatNode.outputs[0].value = 'v1';
        return Promise.resolve(
          makeDispatchFlowResponse({
            nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
          })
        );
      }
      // iter === 2: chatNode 未跑到（startNode 先出错了）
      return Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode', { error: 'boom' })]
        })
      );
    });

    const customOutputs = [{ key: 'answer', ref: ['chatNode', 'answer'] as [string, string] }];
    const runtimeNodes = makeRuntimeNodes();
    const node = makeLoopRunNode(customOutputs);
    runtimeNodes[0] = node;
    const props = {
      params: {
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      },
      node,
      runtimeNodes,
      runtimeNodesMap: new Map(runtimeNodes.map((n) => [n.nodeId, n])),
      runtimeEdges: [],
      variableContext: makeVariableState(),
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary()
    } as any;

    const result: any = await dispatchLoopRun(props);

    expect(runWorkflowMock).toHaveBeenCalledTimes(2);
    const history = result[DispatchNodeResponseKeyEnum.nodeResponse].loopRunHistory;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ iteration: 1, success: true });
    expect(history[1]).toMatchObject({ iteration: 2, success: false, error: 'boom' });
    // Failure iteration: chatNode didn't finish → `answer` filtered to undefined
    expect(history[1].customOutputs.answer).toBeUndefined();
    // Error surfaces through standard node error protocol
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe('boom');
    expect(result.data.answer).toBeUndefined();
  });

  it('array mode loopRunBreak 命中 → 后续迭代不再执行', async () => {
    let iter = 0;
    runWorkflowMock.mockImplementation(() => {
      iter++;
      const nodeResponses = [makeResponseItem('startNode'), makeResponseItem('chatNode')];
      if (iter === 2) {
        nodeResponses.push(
          makeResponseItem('breakNode', { moduleType: FlowNodeTypeEnum.loopRunBreak })
        );
      }
      return Promise.resolve(makeDispatchFlowResponse({ nodeResponses }));
    });

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c', 'd'],
      [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
    });

    const result: any = await dispatchLoopRun(props);

    expect(runWorkflowMock).toHaveBeenCalledTimes(2);
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse].loopRunIterations).toBe(2);
  });

  it('conditional mode - loopRunBreak 第 3 轮命中 → 正常退出', async () => {
    let iter = 0;
    runWorkflowMock.mockImplementation(() => {
      iter++;
      const nodeResponses = [makeResponseItem('startNode'), makeResponseItem('chatNode')];
      if (iter === 3) {
        nodeResponses.push(
          makeResponseItem('breakNode', { moduleType: FlowNodeTypeEnum.loopRunBreak })
        );
      }
      return Promise.resolve(makeDispatchFlowResponse({ nodeResponses }));
    });

    const props = makeProps(
      { [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.conditional },
      { withBreak: true }
    );

    const result: any = await dispatchLoopRun(props);

    expect(iter).toBe(3);
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse].loopRunIterations).toBe(3);
  });

  it('conditional mode - 子节点 catchError=false 出错 → 当轮 break, 后续迭代不执行', async () => {
    // 子流程通过顶层 error 透传原始异常，nodeResponse 仅保留展示文本。
    let iter = 0;
    runWorkflowMock.mockImplementation(() => {
      iter++;
      if (iter === 2) {
        return Promise.resolve(
          makeDispatchFlowResponse({
            nodeResponses: [
              makeResponseItem('startNode'),
              makeResponseItem('codeNode', { error: '111' })
            ]
          })
        );
      }
      return Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode'), makeResponseItem('codeNode')]
        })
      );
    });

    const props = makeProps(
      { [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.conditional },
      { withBreak: true }
    );

    const result: any = await dispatchLoopRun(props);
    expect(iter).toBe(2);
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.loopRunIterations).toBe(2);
    expect(nodeResponse.loopRunHistory[1]).toMatchObject({
      iteration: 2,
      success: false,
      error: '111'
    });
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe('111');
  });

  it('publishes only display text on the failed iteration wrapper', async () => {
    const nodeResponseSink = createNodeResponseSinkMock();
    runWorkflowMock.mockResolvedValue(
      makeDispatchFlowResponse({
        nodeResponses: [makeResponseItem('startNode', { error: 'Invalid MCP URL' })],
        workflowRuntimeSummary: {
          ...createWorkflowRuntimeSummary(),
          errorCount: 1,
          errorText: 'Invalid MCP URL'
        }
      })
    );
    const props: any = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['first']
    });
    props.nodeResponseSink = nodeResponseSink;

    await dispatchLoopRun(props);

    const publishedResponses = nodeResponseSink.publish.mock.calls.flatMap(
      ([items]: [{ response: any }[]]) => items.map((item) => item.response)
    );
    expect(publishedResponses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          errorText: 'Invalid MCP URL'
        })
      ])
    );
  });

  it('stops on a current child business failure without reconstructing an exception', async () => {
    runWorkflowMock.mockResolvedValue(
      makeDispatchFlowResponse({
        nodeResponses: [makeResponseItem('startNode', { error: 'database unavailable' })],
        workflowRuntimeSummary: {
          ...createWorkflowRuntimeSummary(),
          errorText: 'database unavailable',
          errorCount: 2
        }
      })
    );

    const result: any = await dispatchLoopRun(
      makeProps({
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['first', 'second']
      })
    );

    expect(Object.hasOwn(result, 'rawError')).toBe(false);
    expect(result.error?.system_error_text).toBe('database unavailable');
    expect(result.responseData.loopRunHistory).toMatchObject([
      { iteration: 1, success: false, error: 'database unavailable' }
    ]);
    expect(runWorkflowMock).toHaveBeenCalledOnce();
  });

  it('conditional mode - 无 break 节点 → precheck 返回 errorText 并不执行任何迭代', async () => {
    const props = makeProps({ [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.conditional });
    const result: any = await dispatchLoopRun(props);
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(
      'workflow:loop_run_conditional_requires_break'
    );
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.errorText).toBe('workflow:loop_run_conditional_requires_break');
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });

  it('conditional mode - 有 break 节点但运行中从未命中 → 超过 max → 返回 error 并保留 loopHistory', async () => {
    runWorkflowMock.mockImplementation(() =>
      Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
        })
      )
    );

    const props = makeProps(
      { [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.conditional },
      { withBreak: true }
    );

    const result: any = await dispatchLoopRun(props);
    // 触发 5 次预算后兜底，loopHistory 保留已跑完的每一轮以便排查
    expect(runWorkflowMock).toHaveBeenCalledTimes(5);
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(
      'workflow:loop_run_max_iterations_exceeded'
    );
    expect(result.rawError).toBeInstanceOf(Error);
    expect(result.rawError.message).toBe(result.error?.[NodeOutputKeyEnum.errorText]);
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.loopRunIterations).toBe(5);
    expect(nodeResponse.loopRunHistory).toHaveLength(5);
    expect(nodeResponse.loopRunHistory.every((h: any) => h.success)).toBe(true);
  });

  it('interactive 响应 → 返回 suspended 状态、写入 checkpoint nodeState 与本轮 wrapper, 不 push 失败 history', async () => {
    const childInterrupt = makeLoopBodyInterrupt('userSelectNode');
    runWorkflowMock.mockImplementation(() =>
      Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode')],
          workflowSuspendResult: {
            scopes: {},
            pendingInterrupts: [childInterrupt],
            clientCard: {
              ...childInterrupt.prompt,
              interruptId: childInterrupt.interruptId,
              status: 'pending'
            }
          }
        })
      )
    );

    const checkpointContext = createWorkflowCheckpointContext();
    const nodeResponseSink = createNodeResponseSinkMock();
    const props = {
      ...makeProps({
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      }),
      checkpointContext,
      nodeResponseSink,
      nodeResponseParentId: 'loop-parent-response'
    };

    const result: any = await dispatchLoopRun(props);
    const interactive = result[DispatchNodeResponseKeyEnum.interactive];
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(interactive).toEqual({
      type: 'suspended',
      pendingInterrupts: [childInterrupt]
    });
    expect(checkpointContext.snapshotScopes().root?.nodeState).toMatchObject({
      iteration: 1,
      loopHistory: []
    });
    expect(nodeResponse.loopRunHistory).toEqual([]);
    expect(nodeResponse.loopRunDetail).toBeUndefined();
    expect(nodeResponse.childResponseCount).toBe(2);
    expect(nodeResponse.childTotalPoints).toBeUndefined();
    expect(nodeResponseSink.publish).toHaveBeenCalledTimes(1);
    expect(nodeResponseSink.publish.mock.calls[0][0][0].response).toMatchObject({
      id: 'loop-parent-response:iter:1',
      parentId: 'loop-parent-response',
      childResponseCount: 1
    });
  });

  it.each([false, true])(
    'resume error state is independent from pre-interrupt errors: current failure=%s',
    async (failsNow) => {
      const error = new Error('current system failure');
      runWorkflowMock.mockResolvedValueOnce(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('chatNode', failsNow ? { error: error.message } : {})]
        })
      );
      const props = makeProps({
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      });
      props.checkpointContext = makeLoopResumeCheckpointContext({
        loopHistory: [],
        iteration: 1,
        pendingIterationSummary: {
          ...createWorkflowRuntimeSummary(),
          finishedNodeIds: ['startNode'],
          errorText: 'previous round failure',
          errorCount: 1,
          llmInputTokens: 10
        }
      });
      const result = await dispatchLoopRun(props);
      const history = result.responseData?.loopRunHistory;
      expect(history?.[0].success).toBe(!failsNow);
      expect(history?.[0].error).toBe(failsNow ? error.message : undefined);
      expect(Object.hasOwn(result, 'rawError')).toBe(false);
      expect(result.error?.system_error_text).toBe(failsNow ? error.message : undefined);
    }
  );

  it.each(['same', 'other order', 'wrong row', 'invalid signature', 'old checkpoint'])(
    'only reuses the pending charge for the same iteration (%s)',
    async (mode) => {
      const usageId = '68ad85a7463006c963799a06';
      const props = makeProps({
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      });
      const checkpointContext = createWorkflowCheckpointContext();
      const interrupt = makeLoopBodyInterrupt();
      const first = { moduleName: 'call', modelId: 'A', totalPoints: 1, totalTokens: 10 };
      const next = { ...first, modelId: 'B', totalTokens: 15 };
      runWorkflowMock
        .mockResolvedValueOnce(
          makeDispatchFlowResponse({
            flowUsages: [first],
            workflowSuspendResult: {
              scopes: {},
              pendingInterrupts: [interrupt],
              clientCard: {
                ...interrupt.prompt,
                interruptId: interrupt.interruptId,
                status: 'pending'
              }
            }
          })
        )
        .mockResolvedValue(makeDispatchFlowResponse({ flowUsages: [next] }));
      await dispatchLoopRun({ ...props, usageId, checkpointContext });
      const state = JSON.parse(JSON.stringify(checkpointContext.snapshotScopes().root?.nodeState));
      const otherRow = '68ad85a7463006c963799a08';
      if (mode === 'wrong row') state.pendingUsage.summaryId = otherRow;
      if (mode === 'invalid signature') state.pendingUsage.signature = 'invalid';
      if (mode === 'old checkpoint') delete state.pendingUsage;
      await dispatchLoopRun({
        ...props,
        usageId: mode === 'other order' ? '68ad85a7463006c963799a07' : usageId,
        checkpointContext: makeLoopResumeCheckpointContext(state)
      });
      expect(props.usagePush).toHaveBeenCalledTimes(3);
      const [[[before]], [[after]], [[second]]] = props.usagePush.mock.calls;
      expect(before.summaryId).toBeDefined();
      expect(before).toMatchObject({ modelId: 'A', totalTokens: 10 });
      expect(after).toMatchObject({ modelId: 'B', totalTokens: 15 });
      expect(before.summaryId === after.summaryId).toBe(mode === 'same');
      expect(after.summaryId).not.toBe(otherRow);
      expect(second.summaryId).not.toBe(after.summaryId);
    }
  );

  it('checkpoint 恢复 → 从中断轮次续跑, 保留已累积 loopHistory', async () => {
    // Resume at iteration 2 (0-based index 1). Prior history has 1 success entry.
    // The mocked runWorkflow returns success with break for iteration 2.
    runWorkflowMock.mockImplementationOnce(() =>
      Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [
            makeResponseItem('startNode'),
            makeResponseItem('chatNode'),
            makeResponseItem('breakNode', { moduleType: FlowNodeTypeEnum.loopRunBreak })
          ]
        })
      )
    );

    const priorHistory = [{ iteration: 1, customOutputs: {}, success: true }];
    const runtimeNodes = makeRuntimeNodes();
    const node = runtimeNodes[0];
    const props = {
      params: {
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      },
      node,
      runtimeNodes,
      runtimeNodesMap: new Map(runtimeNodes.map((n) => [n.nodeId, n])),
      runtimeEdges: [],
      variableContext: makeVariableState(),
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary(),
      checkpointContext: makeLoopResumeCheckpointContext({
        loopHistory: priorHistory,
        iteration: 2
      })
    } as any;

    const result: any = await dispatchLoopRun(props);

    // Only one runWorkflow call: iteration 2 — then break terminates.
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    const history = result[DispatchNodeResponseKeyEnum.nodeResponse].loopRunHistory;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ iteration: 1, success: true });
    expect(history[1]).toMatchObject({ iteration: 2, success: true });
  });

  it('checkpoint 恢复 → 完成时只写入恢复后的 wrapper 增量统计', async () => {
    const nodeResponseSink = createNodeResponseSinkMock();
    runWorkflowMock.mockImplementationOnce(() =>
      Promise.resolve(
        makeDispatchFlowResponse({
          workflowRuntimeSummary: {
            ...createWorkflowRuntimeSummary(),
            childResponseCount: 2,
            totalPoints: 5,
            llmInputTokens: 7,
            llmOutputTokens: 3
          },
          nodeResponses: [
            makeResponseItem('userSelectNode', { totalPoints: 2 }),
            makeResponseItem('chatNode', { totalPoints: 3 })
          ],
          flowUsages: [
            {
              moduleName: 'resume',
              totalPoints: 5
            }
          ] as any
        })
      )
    );

    const preInterruptSummary = summarizeRuntimeNodeResponses(undefined, [
      makeResponseItem('startNode', { totalPoints: 1 })
    ]);
    preInterruptSummary.llmInputTokens = 100;
    preInterruptSummary.llmOutputTokens = 50;
    const runtimeNodes = makeRuntimeNodes();
    const node = runtimeNodes[0];
    const props = {
      params: {
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'userSelectNode', 'chatNode']
      },
      node,
      runtimeNodes,
      runtimeNodesMap: new Map(runtimeNodes.map((n) => [n.nodeId, n])),
      runtimeEdges: [],
      variableContext: makeVariableState(),
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary(),
      checkpointContext: makeLoopResumeCheckpointContext({
        loopHistory: [],
        iteration: 1,
        pendingIterationSummary: preInterruptSummary
      }),
      nodeResponseSink,
      nodeResponseParentId: 'loop-parent-response'
    } as any;

    const result: any = await dispatchLoopRun(props);
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];

    expect(props.nodeSummary).toMatchObject({
      llmInputTokens: 7,
      llmOutputTokens: 3
    });
    expect(nodeResponse.totalPoints).toBeUndefined();
    expect(props.nodeSummary.totalPoints).toBe(5);
    expect(nodeResponse.childTotalPoints).toBeUndefined();
    expect(nodeResponse.childResponseCount).toBe(3);
    expect(nodeResponseSink.publish).toHaveBeenCalledTimes(1);
    expect(nodeResponseSink.publish.mock.calls[0][0][0].response).toMatchObject({
      id: 'loop-parent-response:iter:1',
      childResponseCount: 2
    });
    expect(nodeResponseSink.publish.mock.calls[0][0][0].response.totalPoints).toBeUndefined();
  });

  it('checkpoint 恢复后续跑多轮 → 恢复轮隔离 startNode.isEntry，后续轮不再进入恢复路径且重设入口', async () => {
    const onResumeFlags: boolean[] = [];
    const startEntryPerCall: boolean[] = [];
    runWorkflowMock.mockImplementation((args: any) => {
      onResumeFlags.push(
        Boolean(getCapturedTestWorkflowContext(args).checkpointContext?.isOnResumePath())
      );
      const startNode = args.runtimeNodes.find((n: any) => n.nodeId === 'startNode');
      startEntryPerCall.push(!!startNode?.isEntry);
      return Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
        })
      );
    });

    const priorHistory = [{ iteration: 1, customOutputs: {}, success: true }];
    const runtimeNodes = makeRuntimeNodes();
    const node = runtimeNodes[0];
    const props = {
      params: {
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      },
      node,
      runtimeNodes,
      runtimeNodesMap: new Map(runtimeNodes.map((n) => [n.nodeId, n])),
      runtimeEdges: [],
      variableContext: makeVariableState(),
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary(),
      checkpointContext: makeLoopResumeCheckpointContext({
        loopHistory: priorHistory,
        iteration: 2
      })
    } as any;

    await dispatchLoopRun(props);

    expect(runWorkflowMock).toHaveBeenCalledTimes(2);
    expect(onResumeFlags).toEqual([true, false]);
    expect(startEntryPerCall).toEqual([false, true]);

    const nextCall = runWorkflowMock.mock.calls[1][0];
    expect(nextCall.runtimeEdges).toEqual([]);
  });

  it('array mode 输入非数组 → precheck 返回 errorText', async () => {
    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: 'not-array' as any,
      [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
    });
    const result: any = await dispatchLoopRun(props);
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe('workflow:loop_run_input_not_array');
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });

  it('array mode 数组长度超上限 → precheck 返回 errorText', async () => {
    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: new Array(100).fill('x'),
      [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
    });
    const result: any = await dispatchLoopRun(props);
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(
      'workflow:loop_run_max_iterations_exceeded'
    );
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });

  it('成功轮：未跑完的节点引用在快照里过滤为 undefined（避免跨迭代 stale value）', async () => {
    // Iteration 1: both startNode & chatNode run. Iteration 2: chatNode skipped
    // (e.g. if-else branch). Snapshot for iteration 2 must not leak iteration-1 value.
    let iter = 0;
    runWorkflowMock.mockImplementation((args: any) => {
      iter++;
      const chatNode = args.runtimeNodes.find((n: any) => n.nodeId === 'chatNode');
      if (iter === 1) {
        if (chatNode) chatNode.outputs[0].value = 'stale-from-iter-1';
        return Promise.resolve(
          makeDispatchFlowResponse({
            nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
          })
        );
      }
      // iter === 2: chatNode skipped, but outputs.value still holds 'stale-from-iter-1'
      return Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode')]
        })
      );
    });

    const customOutputs = [{ key: 'answer', ref: ['chatNode', 'answer'] as [string, string] }];
    const runtimeNodes = makeRuntimeNodes();
    const node = makeLoopRunNode(customOutputs);
    runtimeNodes[0] = node;
    const props = {
      params: {
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      },
      node,
      runtimeNodes,
      runtimeNodesMap: new Map(runtimeNodes.map((n) => [n.nodeId, n])),
      runtimeEdges: [],
      variableContext: makeVariableState(),
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary()
    } as any;

    const result: any = await dispatchLoopRun(props);
    const history = result[DispatchNodeResponseKeyEnum.nodeResponse].loopRunHistory;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ iteration: 1, success: true });
    expect(history[0].customOutputs.answer).toBe('stale-from-iter-1');
    expect(history[1]).toMatchObject({ iteration: 2, success: true });
    // chatNode didn't run this iteration → ref filtered to undefined, not leaked.
    expect(history[1].customOutputs.answer).toBeUndefined();
  });

  it('无 writer 时父响应只保留每轮轻量 child 统计，不内嵌 loopRunDetail', async () => {
    runWorkflowMock.mockImplementation(() =>
      Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
        })
      )
    );

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b'],
      [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
    });

    const result: any = await dispatchLoopRun(props);
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.loopRunDetail).toBeUndefined();
    expect(nodeResponse.childResponseCount).toBe(6);
    expect(nodeResponse.childTotalPoints).toBeUndefined();
    expect(nodeResponse.loopRunHistory).toHaveLength(2);
  });

  it('共用 nodeResponseSink 时发布每轮包装节点，父响应只保留轻量统计', async () => {
    const nodeResponseSink = createNodeResponseSinkMock();
    runWorkflowMock.mockImplementation(() =>
      Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [
            makeResponseItem('startNode', { totalPoints: 1 }),
            makeResponseItem('chatNode', { totalPoints: 2 })
          ],
          flowUsages: [{ moduleName: 'loop', totalPoints: 3 }] as any
        })
      )
    );

    const props = {
      ...makeProps({
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      }),
      nodeResponseSink,
      nodeResponseParentId: 'loop-parent-response'
    };

    const result: any = await dispatchLoopRun(props);
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];

    expect(runWorkflowMock.mock.calls[0][0].nodeResponseParentId).toBe(
      'loop-parent-response:iter:1'
    );
    expect(nodeResponseSink.publish).toHaveBeenCalledTimes(1);
    expect(nodeResponseSink.publish.mock.calls[0][0][0].response.parentId).toBe(
      'loop-parent-response'
    );
    expect(nodeResponseSink.publish.mock.calls[0][0][0].response).toMatchObject({
      id: 'loop-parent-response:iter:1',
      childResponseCount: 2
    });
    expect(nodeResponseSink.publish.mock.calls[0][0][0].response).not.toHaveProperty(
      'childTotalPoints'
    );
    expect(nodeResponseSink.publish.mock.calls[0][0][0].response.childrenResponses).toBeUndefined();
    expect(nodeResponse.loopRunDetail).toBeUndefined();
    expect(nodeResponse.totalPoints).toBeUndefined();
    expect(props.nodeSummary.totalPoints).toBe(3);
    expect(nodeResponse.childTotalPoints).toBeUndefined();
  });

  it('每轮包装节点独立计时，不累加子节点 runningTime', async () => {
    vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(2400);
    const nodeResponseSink = createNodeResponseSinkMock();
    runWorkflowMock.mockResolvedValue(
      makeDispatchFlowResponse({
        nodeResponses: [
          makeResponseItem('startNode', { runningTime: 5 }),
          makeResponseItem('chatNode', { runningTime: 6 })
        ]
      })
    );

    await dispatchLoopRun({
      ...makeProps({
        [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: ['a'],
        [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
      }),
      nodeResponseSink,
      nodeResponseParentId: 'loop-parent-response'
    });

    expect(nodeResponseSink.publish.mock.calls[0][0][0].response.runningTime).toBe(1.4);
  });

  it('失败轮不内嵌 loopRunDetail，父响应保留错误和 child 统计', async () => {
    let iter = 0;
    runWorkflowMock.mockImplementation(() => {
      iter++;
      if (iter === 2) {
        return Promise.resolve(
          makeDispatchFlowResponse({
            nodeResponses: [
              makeResponseItem('startNode'),
              makeResponseItem('chatNode', { error: 'kaboom' })
            ]
          })
        );
      }
      return Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
        })
      );
    });

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c'],
      [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
    });

    const result: any = await dispatchLoopRun(props);
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.loopRunDetail).toBeUndefined();
    expect(nodeResponse.errorText).toBe('kaboom');
    expect(nodeResponse.childResponseCount).toBe(6);
    expect(nodeResponse.loopRunHistory).toHaveLength(2);
    expect(nodeResponse.loopRunHistory[1]).toMatchObject({
      iteration: 2,
      success: false,
      error: 'kaboom'
    });
  });

  it('array mode 数组长度 === max → 跑满且不报超限（回归：== max 不算超限）', async () => {
    runWorkflowMock.mockImplementation(() =>
      Promise.resolve(
        makeDispatchFlowResponse({
          nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
        })
      )
    );

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c', 'd', 'e'],
      [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
    });

    const result: any = await dispatchLoopRun(props);
    expect(runWorkflowMock).toHaveBeenCalledTimes(5);
    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse.loopRunIterations).toBe(5);
    expect(nodeResponse.loopRunHistory.every((h: any) => h.success)).toBe(true);
    expect(result.error).toBeUndefined();
    expect(nodeResponse.errorText).toBeUndefined();
  });

  it('每轮成功迭代将 system_memories 累积到下一轮，失败轮不提交，最终透出累积 delta', async () => {
    let iter = 0;
    const seenMemoriesPerIter: unknown[] = [];

    runWorkflowMock.mockImplementation((args: any) => {
      iter++;
      const key = getCapturedTestWorkflowContext(args).memoryContext.getNodeMemoryKey({
        runningAppInfo: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app_1' },
        nodeId: 'extract1'
      });
      seenMemoriesPerIter.push(
        getCapturedTestWorkflowContext(args).memoryContext.readNodeMemory({
          runningAppInfo: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app_1' },
          nodeId: 'extract1'
        })
      );

      if (iter === 1) {
        return Promise.resolve(
          makeDispatchFlowResponse({
            [DispatchNodeResponseKeyEnum.memories]: {
              [key]: { step: 1 }
            },
            nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
          })
        );
      }

      if (iter === 2) {
        return Promise.resolve(
          makeDispatchFlowResponse({
            [DispatchNodeResponseKeyEnum.memories]: {
              [key]: { step: 2 }
            },
            nodeResponses: [makeResponseItem('startNode'), makeResponseItem('chatNode')]
          })
        );
      }

      // iter === 3 fails: its memory write must be discarded
      return Promise.resolve(
        makeDispatchFlowResponse({
          [DispatchNodeResponseKeyEnum.memories]: {
            [key]: { step: 999 }
          },
          nodeResponses: [makeResponseItem('startNode', { error: 'boom' })]
        })
      );
    });

    const props = makeProps({
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.loopRunInputArray]: ['a', 'b', 'c'],
      [NodeInputKeyEnum.childrenNodeIdList]: ['startNode', 'chatNode']
    });

    const result: any = await dispatchLoopRun(props);

    expect(seenMemoriesPerIter).toEqual([undefined, { step: 1 }, { step: 2 }]);
    expect(result[DispatchNodeResponseKeyEnum.memories]).toEqual({
      'app:app_1:extract1': { step: 2 }
    });
  });
});
