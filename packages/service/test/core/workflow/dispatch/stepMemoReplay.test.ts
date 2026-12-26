import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import {
  ChatStepMemoCorruptedError,
  type ChatStepMemoRepository
} from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { MCPClient } from '@fastgpt/service/core/app/mcp';
import {
  composeNodeResponseDetail,
  WorkflowNodeResponseWriter
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { runWorkflow as runWorkflowWithoutContext } from '@fastgpt/service/core/workflow/dispatch';
import { dispatchSubAgentTool } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app';
import * as childRunApp from '@fastgpt/service/core/workflow/dispatch/child/runApp';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { getWorkflowContext } from '@fastgpt/service/core/workflow/dispatch/context';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import * as workflowResourceService from '@fastgpt/service/core/workflow/resource/service';
import {
  buildDeterministicNodeResponseId,
  buildDeterministicSubagentSessionId,
  buildStepMemoKey,
  buildWorkflowIdempotencyKey,
  WORKFLOW_IDEMPOTENCY_KEY_HEADER
} from '@fastgpt/service/core/workflow/memo/policy';
import type { WorkflowDispatchProps } from '@fastgpt/service/core/workflow/types/runtime';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import * as teamUtils from '@fastgpt/service/support/user/team/utils';
import * as usageSubmit from '@fastgpt/service/support/wallet/usage/submit';
import {
  getPluginClient,
  withPluginClientIdempotencyKey
} from '@fastgpt/service/thirdProvider/fastgptPlugin';
import { createTestWorkflowDispatch } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { createEdge, createNode } from '../utils';

const runWorkflow = createTestWorkflowDispatch(runWorkflowWithoutContext, { newWorkflow: true });

const makeRunningUserInfo = ({
  tmbId,
  teamId
}: {
  tmbId: string;
  teamId: string;
}): WorkflowDispatchProps['runningUserInfo'] => ({
  tmbId,
  teamId,
  teamName: 'Memo Team',
  username: 'memo-tester',
  memberName: 'Memo Tester',
  contact: ''
});

const makeTextNode = (nodeId: string, text: string): RuntimeNodeItemType => ({
  ...createNode(nodeId, FlowNodeTypeEnum.textEditor),
  isEntry: true,
  inputs: [
    {
      key: NodeInputKeyEnum.textareaInput,
      label: '',
      renderTypeList: [FlowNodeInputTypeEnum.textarea],
      valueType: WorkflowIOValueTypeEnum.string,
      value: text
    }
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.text,
      key: NodeOutputKeyEnum.text,
      type: FlowNodeOutputTypeEnum.static,
      valueType: WorkflowIOValueTypeEnum.string,
      value: undefined
    }
  ]
});

const makeMemoizableLeafNode = ({
  nodeId,
  type,
  inputVal,
  isEntry = false,
  catchError = false
}: {
  nodeId: string;
  type: FlowNodeTypeEnum;
  inputVal: string;
  isEntry?: boolean;
  catchError?: boolean;
}): RuntimeNodeItemType => ({
  ...createNode(nodeId, type),
  isEntry,
  catchError,
  inputs: [
    {
      key: NodeInputKeyEnum.userChatInput,
      label: '',
      renderTypeList: [FlowNodeInputTypeEnum.input],
      valueType: WorkflowIOValueTypeEnum.string,
      value: inputVal
    }
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.text,
      key: NodeOutputKeyEnum.text,
      type: FlowNodeOutputTypeEnum.static,
      valueType: WorkflowIOValueTypeEnum.string,
      value: undefined
    }
  ]
});

const makeChildResource = (p: {
  id: string;
  name: string;
  type: AppTypeEnum;
  teamId: string;
  tmbId: string;
  nodes?: RuntimeNodeItemType[];
  edges?: ReturnType<typeof createEdge>[];
}) => ({
  appData: {
    _id: p.id,
    parentId: null,
    name: p.name,
    intro: '',
    type: p.type,
    teamId: p.teamId,
    tmbId: p.tmbId,
    updateTime: new Date()
  },
  childVersion: {
    nodes: p.nodes ?? [],
    edges: p.edges ?? [],
    chatConfig: { variables: [] },
    referenceSnapshots: [],
    resources: []
  },
  resourceContext: createWorkflowResourceContext({ resources: [], teamId: p.teamId })
});

const makeNestedGraph = (
  kind: 'loopRun' | 'parallelRun',
  leafType: FlowNodeTypeEnum,
  retryTimes = 0,
  catchError = false
) => {
  const [boxId, startId, leafId] = [`${kind}-box`, `${kind}-s`, `${kind}-c`];
  const isLoop = kind === 'loopRun';
  const hin = (key: NodeInputKeyEnum, value: unknown) => ({
    key,
    valueType: WorkflowIOValueTypeEnum.any,
    label: key,
    renderTypeList: [FlowNodeInputTypeEnum.hidden],
    value
  });
  const inputs = isLoop
    ? [
        hin(NodeInputKeyEnum.loopRunMode, LoopRunModeEnum.array),
        hin(NodeInputKeyEnum.loopRunInputArray, ['a']),
        hin(NodeInputKeyEnum.childrenNodeIdList, [startId, leafId])
      ]
    : [
        hin(NodeInputKeyEnum.nestedInputArray, ['a']),
        hin(NodeInputKeyEnum.childrenNodeIdList, [startId, leafId]),
        hin(NodeInputKeyEnum.parallelRunMaxRetryTimes, retryTimes)
      ];
  const boxType = isLoop ? FlowNodeTypeEnum.loopRun : FlowNodeTypeEnum.parallelRun;
  const startType = isLoop ? FlowNodeTypeEnum.loopRunStart : FlowNodeTypeEnum.nestedStart;
  const leaf = makeMemoizableLeafNode({ nodeId: leafId, type: leafType, inputVal: 'x' });
  return {
    runtimeNodes: [
      { ...createNode(boxId, boxType), isEntry: true, catchError, inputs, outputs: [] },
      { ...createNode(startId, startType), parentNodeId: boxId },
      { ...leaf, parentNodeId: boxId }
    ],
    runtimeEdges: [createEdge({ source: startId, target: leafId })]
  };
};

const createRunFixture = ({
  prefix,
  appName,
  stream = false,
  usageId
}: {
  prefix: string;
  appName: string;
  stream?: boolean;
  usageId?: string;
}) => {
  const teamId = createEntityId();
  const tmbId = createEntityId();
  const sourceId = createEntityId();
  const chatId = `chat-${prefix}-${createEntityId()}`;
  const responseChatItemId = `resp-${createEntityId()}`;
  const runId = `run-${prefix}-${createEntityId()}`;

  const baseProps = {
    chatId,
    responseChatItemId,
    ...(usageId ? { usageId } : {}),
    uid: tmbId,
    timezone: 'Asia/Shanghai',
    externalProvider: {
      openaiAccount: undefined,
      externalWorkflowVariables: {}
    },
    histories: [],
    query: [],
    stream,
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      name: appName,
      teamId,
      tmbId
    },
    runningUserInfo: makeRunningUserInfo({ tmbId, teamId })
  };

  const makeStepMemoCtx = ({
    epoch,
    runId: overrideRunId = runId,
    replayVisibleOutputOnMemoHit,
    onVisibleStreamStateChange,
    repo
  }: {
    epoch: number;
    runId?: string;
    replayVisibleOutputOnMemoHit?: boolean;
    onVisibleStreamStateChange?: (inFlightVisible: boolean) => Promise<void> | void;
    repo?: ChatStepMemoRepository;
  }) =>
    new WorkflowStepMemoContext({
      runId: overrideRunId,
      epoch,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      responseChatItemId,
      canPersistMemos: true,
      replayVisibleOutputOnMemoHit,
      onVisibleStreamStateChange,
      repo
    });

  const makeResponseSink = (runEpoch: number) =>
    createWorkflowEntryNodeResponseSink({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      chatItemDataId: responseChatItemId,
      nodeResponseWriteConfig: { persistToDb: true, retainInMemory: true },
      runId,
      runEpoch,
      apiVersion: 'v2'
    });

  const runLeaf = async (
    nodeId: string,
    type: FlowNodeTypeEnum,
    extra: Partial<Parameters<typeof runWorkflow>[0]> = {},
    inputVal = 'in'
  ) => {
    const node = makeMemoizableLeafNode({ nodeId, type, inputVal, isEntry: true });
    await runWorkflow({ ...baseProps, runtimeNodes: [node], runtimeEdges: [], ...extra });
    return node;
  };

  return {
    teamId,
    tmbId,
    sourceId,
    chatId,
    responseChatItemId,
    runId,
    baseProps,
    makeStepMemoCtx,
    makeResponseSink,
    runLeaf
  };
};

describe('WorkflowQueue Phase 2 simplified step memo replay, flush-before-memo billing, and runEpoch response replacement', () => {
  const originalCallbacks = new Map<FlowNodeTypeEnum, (...args: any[]) => unknown>();

  const mockCallback = (type: FlowNodeTypeEnum, fn: (...args: any[]) => unknown) => {
    if (!originalCallbacks.has(type)) {
      originalCallbacks.set(type, callbackMap[type]);
    }
    callbackMap[type] = fn;
  };

  beforeEach(() => {
    vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const [type, fn] of originalCallbacks.entries()) {
      callbackMap[type] = fn;
    }
    originalCallbacks.clear();
    vi.restoreAllMocks();
  });

  it('recomputes skipped control nodes, flushes usage before saveMemo, short-circuits memoized nodes on epoch 2 with 0 duplicate billing/SSE/DB rows, and strips (runId, runEpoch) at display exit', async () => {
    const {
      sourceId,
      chatId,
      responseChatItemId,
      runId,
      baseProps,
      makeStepMemoCtx,
      makeResponseSink
    } = createRunFixture({
      prefix: 'memo',
      appName: 'Memo Test App',
      usageId: createEntityId()
    });

    let classifyCalls = 0;
    let httpCalls = 0;
    let observedHttpIdempotencyKey: string | undefined;

    mockCallback(FlowNodeTypeEnum.classifyQuestion, async (props: any) => {
      classifyCalls += 1;
      props.usagePush([{ moduleName: 'classify', totalPoints: 10, inputTokens: 100 }]);
      return {
        data: { [NodeOutputKeyEnum.text]: `classified:${props.params.userChatInput}` },
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          totalPoints: 10,
          inputTokens: 100,
          cqResult: 'order'
        }
      };
    });
    mockCallback(FlowNodeTypeEnum.httpRequest468, async (props: any) => {
      httpCalls += 1;
      observedHttpIdempotencyKey = getWorkflowContext()?.nodeIdempotencyKey;
      props.usagePush([{ moduleName: 'http-post', totalPoints: 5 }]);
      return {
        data: { [NodeOutputKeyEnum.text]: `posted:${props.params.userChatInput}` },
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          totalPoints: 5,
          httpRawResponse: { ok: true, orderId: 'ord-42' }
        }
      };
    });

    const buildGraph = () => {
      const nText = makeTextNode('n-text', 'seed');
      const nClassify = makeMemoizableLeafNode({
        nodeId: 'n-classify',
        type: FlowNodeTypeEnum.classifyQuestion,
        inputVal: 'buy-item'
      });
      const nHttp = makeMemoizableLeafNode({
        nodeId: 'n-http',
        type: FlowNodeTypeEnum.httpRequest468,
        inputVal: 'order-payload'
      });
      return {
        runtimeNodes: [nText, nClassify, nHttp],
        runtimeEdges: [
          createEdge({ source: 'n-text', target: 'n-classify' }),
          createEdge({ source: 'n-classify', target: 'n-http' })
        ]
      };
    };

    // ==================== Epoch 1：落备忘前自动 flushUsage 与 nodeResponseSink.flush() ====================
    let resolvedUsageFlushes = 0;
    const submitUsageSpy = vi.spyOn(usageSubmit, 'submitUsage').mockImplementation(async () => {
      // 模拟异步入队/写库延迟，验证 saveMemo 前必须严格 await flushUsage 完成
      await new Promise((resolve) => setTimeout(resolve, 15));
      resolvedUsageFlushes += 1;
    });
    const usageCountBeforeEachMemoSave: number[] = [];
    const origSaveMemo = WorkflowStepMemoContext.prototype.saveMemo;
    const saveMemoSpy = vi
      .spyOn(WorkflowStepMemoContext.prototype, 'saveMemo')
      .mockImplementation(async function (this: WorkflowStepMemoContext, args) {
        usageCountBeforeEachMemoSave.push(resolvedUsageFlushes);
        return origSaveMemo.call(this, args);
      });

    const epoch1MemoCtx = makeStepMemoCtx({ epoch: 1 });
    const sink1 = makeResponseSink(1);
    const sseEpoch1: unknown[] = [];
    const graph1 = buildGraph();
    const res1 = await runWorkflow({
      ...baseProps,
      runtimeNodes: graph1.runtimeNodes,
      runtimeEdges: graph1.runtimeEdges,
      stepMemoContext: epoch1MemoCtx,
      nodeResponseSink: sink1,
      workflowStreamResponse: (ev) => sseEpoch1.push(ev)
    });
    await sink1.close();
    saveMemoSpy.mockRestore();

    expect(classifyCalls).toBe(1);
    expect(httpCalls).toBe(1);
    // 严格先 flushUsage 后 saveMemo：第 1 次落备忘前已刷盘 1 条 usage_items，第 2 次落备忘前已刷盘 2 条
    expect(usageCountBeforeEachMemoSave).toEqual([1, 2]);
    expect(observedHttpIdempotencyKey).toBe(
      buildWorkflowIdempotencyKey({
        runId,
        memoKey: buildStepMemoKey({ scopePath: 'root', nodeId: 'n-http', activationIdx: 0 })
      })
    );
    expect(res1.flowUsages).toHaveLength(2);
    expect(res1.workflowRuntimeSummary.totalPoints).toBe(15);

    const storedMemos = await injectRepo(ChatStepMemoRepoToken).findByRunId({ runId });
    expect(storedMemos.map((m) => m.memoKey).sort()).toEqual([
      buildStepMemoKey({ scopePath: 'root', nodeId: 'n-classify', activationIdx: 0 }),
      buildStepMemoKey({ scopePath: 'root', nodeId: 'n-http', activationIdx: 0 })
    ]);

    // ==================== Epoch 2：严格按 (runId, memoKey) 命中短路，0 上游重调、0 重复计费、读时按 (runId, runEpoch) 去重替换 ====================
    const epoch2MemoCtx = makeStepMemoCtx({ epoch: 2, replayVisibleOutputOnMemoHit: false });
    await epoch2MemoCtx.preload();

    const sink2 = makeResponseSink(2);
    const sseEpoch2: unknown[] = [];
    const graph2 = buildGraph();
    const res2 = await runWorkflow({
      ...baseProps,
      runtimeNodes: graph2.runtimeNodes,
      runtimeEdges: graph2.runtimeEdges,
      stepMemoContext: epoch2MemoCtx,
      nodeResponseSink: sink2,
      workflowStreamResponse: (ev) => sseEpoch2.push(ev)
    });
    await sink2.close();

    // 上游 B1 与 HTTP POST 均 0 次重复调用
    expect(classifyCalls).toBe(1);
    expect(httpCalls).toBe(1);
    // 备忘命中不再调用 usagePush，submitUsage 仍保持 epoch 1 的 2 次不翻倍；同时 workflowRuntimeSummary 仍保留全轮 15 pts 供外链/API Key 汇总
    expect(res2.flowUsages).toEqual([]);
    expect(res2.workflowRuntimeSummary.totalPoints).toBe(15);
    expect(submitUsageSpy).toHaveBeenCalledTimes(2);
    submitUsageSpy.mockRestore();

    // 输出结果完全恢复到节点 outputs
    expect(graph2.runtimeNodes[1]?.outputs[0]?.value).toBe('classified:buy-item');
    expect(graph2.runtimeNodes[2]?.outputs[0]?.value).toBe('posted:order-payload');

    // 备忘命中节点（n-classify、n-http）在非 streamReset 续跑时不重发 flowNodeResponse SSE
    const emittedResponseNodeIds = sseEpoch2
      .filter((e: any) => e?.event === SseResponseEventEnum.flowNodeResponse)
      .map((e: any) => e?.data?.nodeId);
    expect(emittedResponseNodeIds).not.toContain('n-classify');
    expect(emittedResponseNodeIds).not.toContain('n-http');

    // chat_item_responses 经 composeNodeResponseDetail 按 (runId, runEpoch) 读时替换：无重复卡片，且对外展示已剥离 runId/runEpoch
    const rowsAfterEpoch2 = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      chatItemDataIds: [responseChatItemId],
      mode: 'full'
    });
    const expectedClassifyRespId = buildDeterministicNodeResponseId({
      runId,
      memoKey: buildStepMemoKey({ scopePath: 'root', nodeId: 'n-classify', activationIdx: 0 })
    });
    const expectedHttpRespId = buildDeterministicNodeResponseId({
      runId,
      memoKey: buildStepMemoKey({ scopePath: 'root', nodeId: 'n-http', activationIdx: 0 })
    });
    const composed = composeNodeResponseDetail(rowsAfterEpoch2);
    expect(composed.map((r) => r.id)).toContain(expectedClassifyRespId);
    expect(composed.map((r) => r.id)).toContain(expectedHttpRespId);
    expect(composed.filter((r) => r.nodeId === 'n-text')).toHaveLength(1);
    for (const item of composed) {
      expect('runId' in item).toBe(false);
      expect('runEpoch' in item).toBe(false);
    }
  });

  it('propagates stepExecutionIdentity into agent -> dispatchSubAgentTool (even with stepMemoContext cleared) for deterministic subSessionId creation and epoch>1 runSeq===1 idempotent conflict skip', async () => {
    const {
      teamId,
      tmbId,
      sourceId,
      chatId,
      responseChatItemId,
      runId,
      baseProps,
      makeStepMemoCtx,
      runLeaf
    } = createRunFixture({ prefix: 'agent-sub-chain', appName: 'Parent Agent App' });
    const childAppId = createEntityId();
    const callId = 'call-subagent-1';
    const expectedMemoKey = buildStepMemoKey({
      scopePath: 'root',
      nodeId: 'n-agent-real',
      activationIdx: 0
    });
    const expectedSubId = buildDeterministicSubagentSessionId({
      runId,
      memoKey: `${expectedMemoKey}::subagent`,
      callId
    });
    const makeChildResult = (): Awaited<ReturnType<typeof childRunApp.executeChildWorkflow>> => ({
      flowUsages: [],
      debugResponse: { memoryEdges: [], memoryNodes: [], entryNodeIds: [], nodeResponses: {} },
      newVariables: {},
      runTimes: 1,
      assistantResponses: [{ text: { content: 'sub-agent final answer' } }],
      system_memories: {},
      durationSeconds: 0.01,
      customFeedbacks: [],
      toolResponse: 'sub-agent final answer',
      workflowRuntimeSummary: createWorkflowRuntimeSummary(),
      runtimeSummary: createWorkflowRuntimeSummary(),
      childRunningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: childAppId,
        teamId,
        tmbId,
        name: 'Child Researcher',
        isChildApp: true
      },
      isSuspended: false,
      isStopping: false,
      isResumingChild: false,
      childQuery: [{ text: { content: 'research market' } }],
      childHistories: []
    });

    vi.spyOn(workflowResourceService, 'loadChildWorkflowWithResource').mockResolvedValue(
      makeChildResource({
        id: childAppId,
        name: 'Child Researcher',
        type: AppTypeEnum.chatAgent,
        teamId,
        tmbId
      })
    );
    const executeChildSpy = vi
      .spyOn(childRunApp, 'executeChildWorkflow')
      .mockImplementation(async () => makeChildResult());

    const observed: Array<Record<string, unknown>> = [];
    const runAgentWithSubCall = async (epoch: number, resumeAgentId?: string) => {
      mockCallback(FlowNodeTypeEnum.agent, async (props: any) => {
        const ctx = getWorkflowContext();
        const subRes = await dispatchSubAgentTool({
          callId,
          app: { id: childAppId, name: 'Child Researcher' },
          userChatInput: 'research market',
          customAppVariables: {},
          ...(resumeAgentId ? { resumeAgentId } : {}),
          ...baseProps,
          nodeResponseParentId: props.nodeResponseParentId
        });
        observed.push({
          stepMemoContext: ctx.stepMemoContext,
          stepExecutionIdentity: ctx.stepExecutionIdentity,
          subSessionId: subRes.subAgentRef?.subSessionId,
          settleResult: await subRes.settleAfterModeration?.(true)
        });
        return {
          rawError: new Error('crash-before-memo'),
          error: { message: 'crash-before-memo' }
        };
      });
      const stepMemoContext = makeStepMemoCtx({ epoch });
      if (epoch > 1) await stepMemoContext.preload();
      await runLeaf('n-agent-real', FlowNodeTypeEnum.agent, {
        runtimeControl: { persistSubagent: true },
        stepMemoContext
      });
    };

    const subagentRepo = injectRepo(ChatSubagentItemRepoToken);
    const countSubRuns = async () =>
      (
        await subagentRepo.findRunsBySubSession({
          teamId,
          rootSourceType: ChatSourceTypeEnum.app,
          rootSourceId: sourceId,
          rootChatId: chatId,
          subSessionId: expectedSubId
        })
      ).length;

    // 1. E1：stepMemoContext 清空但 stepExecutionIdentity 透传，落盘确定性 subSessionId (runSeq=1)
    await runAgentWithSubCall(1);
    expect(observed[0]).toEqual({
      stepMemoContext: undefined,
      stepExecutionIdentity: { runId, epoch: 1, memoKey: expectedMemoKey },
      subSessionId: expectedSubId,
      settleResult: undefined
    });
    expect(await countSubRuns()).toBe(1);

    // 2. E1 同代冲突不可幂等跳过；3. E2 跨代（epoch > 1 && runSeq === 1）幂等跳过且不重复落行
    await runAgentWithSubCall(1);
    expect(observed[1]).toMatchObject({
      subSessionId: expectedSubId,
      settleResult: { errorMessage: expect.stringContaining('[Sub-agent busy]') }
    });
    await runAgentWithSubCall(2);
    expect(observed[2]).toEqual({
      stepMemoContext: undefined,
      stepExecutionIdentity: { runId, epoch: 2, memoKey: expectedMemoKey },
      subSessionId: expectedSubId,
      settleResult: undefined
    });
    expect(await countSubRuns()).toBe(1);

    // 4. E2 下 resumeAgentId 续跑（runSeq === 2）真实并发冲突不可跳过 -> [Sub-agent busy]
    executeChildSpy.mockImplementationOnce(async () => {
      await subagentRepo.insertRun({
        run: {
          teamId,
          subSessionId: expectedSubId,
          targetAppId: childAppId,
          rootSourceType: ChatSourceTypeEnum.app,
          rootSourceId: sourceId,
          rootChatId: chatId,
          rootChatItemDataId: responseChatItemId,
          runSeq: 2,
          status: 'completed',
          input: [{ text: { content: 'concurrent turn' } }],
          steps: [{ text: { content: 'concurrent answer' } }]
        }
      });
      return makeChildResult();
    });
    await runAgentWithSubCall(2, expectedSubId);
    expect(observed[3]).toMatchObject({
      subSessionId: expectedSubId,
      settleResult: { errorMessage: expect.stringContaining('[Sub-agent busy]') }
    });
  });

  it('isolates stepMemoContext and nodeIdempotencyKey from agent child contexts, and propagates X-FastGPT-Idempotency-Key safely across fastgptPlugin and MCPClient', async () => {
    const { tmbId, sourceId, chatId, baseProps, makeStepMemoCtx } = createRunFixture({
      prefix: 'iso',
      appName: 'Isolation App'
    });

    // 验证 agent 节点不继承外层 stepMemoContext（防止无 inputDigest 时内循环误复用旧动态子工具备忘），且不注入 nodeIdempotencyKey
    let agentObservedKey: string | undefined = 'sentinel';
    let childObservedKey: string | undefined = 'sentinel';
    let agentObservedStepMemo: unknown = 'sentinel';
    mockCallback(FlowNodeTypeEnum.agent, async () => {
      const ctx = getWorkflowContext();
      agentObservedKey = ctx?.nodeIdempotencyKey;
      childObservedKey = ctx?.getChildContext({}).nodeIdempotencyKey;
      agentObservedStepMemo = ctx?.stepMemoContext;
      return { data: { [NodeOutputKeyEnum.text]: 'agent-done' } };
    });
    const agentRunId = `run-agent-iso-${createEntityId()}`;
    await runWorkflow({
      ...baseProps,
      runtimeNodes: [
        makeMemoizableLeafNode({
          nodeId: 'n-agent',
          type: FlowNodeTypeEnum.agent,
          inputVal: 'hello',
          isEntry: true
        })
      ],
      runtimeEdges: [],
      stepMemoContext: makeStepMemoCtx({ runId: agentRunId, epoch: 1 })
    });
    expect(agentObservedKey).toBeUndefined();
    expect(childObservedKey).toBeUndefined();
    expect(agentObservedStepMemo).toBeUndefined();

    // 验证真实 fastgptPlugin localizedFetch 边界：自动透传 X-FastGPT-Idempotency-Key、不泄漏到上下文外
    const capturedPluginHeaders: Array<string | null> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      capturedPluginHeaders.push(new Headers(init?.headers).get(WORKFLOW_IDEMPOTENCY_KEY_HEADER));
      return new Response('event: answer\ndata: {"output":{"ok":true}}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    });
    try {
      const client = getPluginClient();
      const baseToolReq = {
        pluginId: 'systemTool-search',
        version: '1.0.0',
        source: 'system' as const,
        input: { q: 'hi' },
        secrets: {},
        systemVar: {
          app: { id: sourceId, name: 'Test' },
          chat: { chatId, uid: tmbId },
          invokeToken: '',
          time: ''
        }
      };
      await withPluginClientIdempotencyKey('run-sys:root::tool::0', () =>
        client.runToolStream(baseToolReq)
      );
      await client.runToolStream(baseToolReq);
      expect(capturedPluginHeaders).toEqual(['run-sys:root::tool::0', null]);
    } finally {
      fetchSpy.mockRestore();
    }

    // 验证真实 MCPClient + createMcpSafeFetch HTTP 边界：单次 toolCall 透传幂等头、不泄漏到复用连接下次调用、不覆盖显式头
    const observedMcpHeaders: Array<{
      method?: string;
      auth?: string | string[];
      idempotency?: string | string[];
    }> = [];
    const mcpHttpServer = await new Promise<http.Server>((resolve) => {
      const server = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
        observedMcpHeaders.push({
          method: parsedBody?.method,
          auth: req.headers.authorization,
          idempotency: req.headers['x-fastgpt-idempotency-key']
        });
        const mcpServer = new Server(
          { name: 'idem-mcp-server', version: '1.0.0' },
          { capabilities: { tools: {} } }
        );
        mcpServer.setRequestHandler(CallToolRequestSchema, async () => ({
          content: [{ type: 'text', text: 'ok' }]
        }));
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        await transport.close();
        await mcpServer.close();
      });
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
    const addr = mcpHttpServer.address();
    const mcpPort = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      for (const k of [
        'http_proxy',
        'HTTPS_PROXY',
        'https_proxy',
        'ALL_PROXY',
        'all_proxy',
        'npm_config_http_proxy',
        'npm_config_https_proxy',
        'npm_config_proxy'
      ]) {
        vi.stubEnv(k, '');
      }
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${mcpPort}`);
      vi.stubEnv('NO_PROXY', '');
      vi.stubEnv('no_proxy', '');

      const reusedClient = new MCPClient({
        url: 'http://idem-mcp.example.test/mcp',
        headers: { Authorization: 'Bearer secret-token' }
      });
      await reusedClient.toolCall({
        toolName: 'createOrder',
        params: { id: 1 },
        closeConnection: false,
        idempotencyKey: 'run-42:root::mcp::0'
      });
      await reusedClient.toolCall({
        toolName: 'createOrder',
        params: { id: 2 },
        closeConnection: true
      });
      const explicitClient = new MCPClient({
        url: 'http://idem-mcp.example.test/mcp',
        headers: { 'x-fastgpt-idempotency-key': 'user-custom-key' }
      });
      await explicitClient.toolCall({
        toolName: 'createOrder',
        params: { id: 3 },
        closeConnection: true,
        idempotencyKey: 'run-42:root::mcp::1'
      });

      expect(observedMcpHeaders.filter((h) => h.method === 'tools/call')).toEqual([
        { method: 'tools/call', auth: 'Bearer secret-token', idempotency: 'run-42:root::mcp::0' },
        { method: 'tools/call', auth: 'Bearer secret-token', idempotency: undefined },
        { method: 'tools/call', auth: undefined, idempotency: 'user-custom-key' }
      ]);
      expect(
        observedMcpHeaders
          .filter((h) => h.method === 'initialize')
          .every((h) => h.idempotency === undefined || h.idempotency === 'user-custom-key')
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve, reject) => {
        mcpHttpServer.closeAllConnections?.();
        mcpHttpServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('memoizes code nodes across epochs and fails safely on invalid memo payloads or corrupted DB rows', async () => {
    const { teamId, sourceId, chatId, makeStepMemoCtx, runLeaf } = createRunFixture({
      prefix: 'guards',
      appName: 'Guards App'
    });

    // 1. code 节点正常落备忘并在 epoch 2 按 (runId, memoKey) 短路复用
    const codeRunId = `run-code-memo-${createEntityId()}`;
    let codeCalls = 0;
    mockCallback(FlowNodeTypeEnum.code, async () => {
      codeCalls += 1;
      return {
        data: { [NodeOutputKeyEnum.text]: `code-${codeCalls}` },
        [DispatchNodeResponseKeyEnum.nodeResponse]: { codeLog: 'posted' }
      };
    });
    await runLeaf(
      'n-code',
      FlowNodeTypeEnum.code,
      { stepMemoContext: makeStepMemoCtx({ runId: codeRunId, epoch: 1 }) },
      'payload-v1'
    );
    expect(codeCalls).toBe(1);

    const codeCtx2 = makeStepMemoCtx({ runId: codeRunId, epoch: 2 });
    await codeCtx2.preload();
    const codeNode2 = await runLeaf(
      'n-code',
      FlowNodeTypeEnum.code,
      { stepMemoContext: codeCtx2 },
      'payload-v1'
    );
    expect(codeCalls).toBe(1);
    expect(codeNode2.outputs[0]?.value).toBe('code-1');

    // 2. 非法载荷 schema 校验失败时安全 miss；损坏数据库文档行 preload 直接抛出 ChatStepMemoCorruptedError
    const invalidPayloadRunId = `run-invalid-payload-${createEntityId()}`;
    const corruptRowRunId = `run-corrupt-row-${createEntityId()}`;
    const memoKey = buildStepMemoKey({
      scopePath: 'root',
      nodeId: 'n-corrupt',
      activationIdx: 0
    });
    await injectRepo(ChatStepMemoRepoToken).upsertByRunAndKey({
      data: {
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId,
        runId: invalidPayloadRunId,
        epoch: 1,
        memoKey,
        outputPayload: { skipHandleId: 'not-an-array' }
      }
    });
    const invalidCtx = makeStepMemoCtx({ runId: invalidPayloadRunId, epoch: 2 });
    await invalidCtx.preload();
    expect(invalidCtx.lookupMemo({ memoKey })).toEqual({ status: 'miss' });

    await connectionMongo.connection.collection('chat_step_memos').insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(teamId),
      sourceType: ChatSourceTypeEnum.app,
      sourceId: new Types.ObjectId(sourceId),
      chatId,
      runId: corruptRowRunId,
      epoch: 0,
      memoKey,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000)
    });
    await expect(
      makeStepMemoCtx({ runId: corruptRowRunId, epoch: 2 }).preload()
    ).rejects.toBeInstanceOf(ChatStepMemoCorruptedError);
    await connectionMongo.connection
      .collection('chat_step_memos')
      .deleteMany({ runId: corruptRowRunId });
  });

  it('tracks inFlightVisibleStream (true->false after saveMemo) and replays preloaded chat_item_responses via emitOnly ONLY when replayVisibleOutputOnMemoHit is enabled', async () => {
    const { sourceId, chatId, responseChatItemId, baseProps, makeStepMemoCtx, makeResponseSink } =
      createRunFixture({
        prefix: 'stream-memo',
        appName: 'Stream Memo App',
        stream: true
      });

    let chatNodeCalls = 0;
    mockCallback(FlowNodeTypeEnum.chatNode, async () => {
      chatNodeCalls += 1;
      getWorkflowContext()?.workflowStreamResponse?.(workflowSseEvent.reasoningDelta('逐步推导'));
      getWorkflowContext()?.workflowStreamResponse?.(
        workflowSseEvent.answerDelta('已过审回答正文')
      );
      return {
        data: { [NodeOutputKeyEnum.text]: '已过审回答正文' },
        [DispatchNodeResponseKeyEnum.reasoningText]: '逐步推导',
        [DispatchNodeResponseKeyEnum.answerText]: '已过审回答正文',
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          totalPoints: 8,
          model: 'gpt-4o-mini'
        }
      };
    });

    const makeChatGraph = () => [
      makeMemoizableLeafNode({
        nodeId: 'n-chat-stream',
        type: FlowNodeTypeEnum.chatNode,
        inputVal: 'summarize',
        isEntry: true
      })
    ];

    // Epoch 1：chatNode 吐流前置位 inFlightVisibleStream=true，落备忘后清回 false
    const visibleTransitions: boolean[] = [];
    const ctx1 = makeStepMemoCtx({
      epoch: 1,
      onVisibleStreamStateChange: (inFlight) => {
        visibleTransitions.push(inFlight);
      }
    });
    const sink1 = makeResponseSink(1);
    await runWorkflow({
      ...baseProps,
      runtimeNodes: makeChatGraph(),
      runtimeEdges: [],
      stepMemoContext: ctx1,
      nodeResponseSink: sink1,
      workflowStreamResponse: () => undefined
    });
    await sink1.close();
    expect(chatNodeCalls).toBe(1);
    expect(visibleTransitions).toEqual([true, false]);

    // Epoch 2 (streamReset 模式)：短路命中备忘、不重调模型、从 chat_item_responses 预加载并通过 emitOnly 回放卡片（DB 零新增行）
    const ctx2Replay = makeStepMemoCtx({ epoch: 2, replayVisibleOutputOnMemoHit: true });
    await ctx2Replay.preload();
    const sink2 = makeResponseSink(2);
    const replayedEvents: Array<{ event: string; data: any }> = [];
    await runWorkflow({
      ...baseProps,
      runtimeNodes: makeChatGraph(),
      runtimeEdges: [],
      stepMemoContext: ctx2Replay,
      nodeResponseSink: sink2,
      workflowStreamResponse: (ev) => replayedEvents.push(ev as { event: string; data: any })
    });
    await sink2.close();

    expect(chatNodeCalls).toBe(1);
    const replayedDeltas = replayedEvents
      .filter(
        (e) =>
          e.event === SseResponseEventEnum.answer || e.event === SseResponseEventEnum.fastAnswer
      )
      .map((e) => ({
        event: e.event,
        reasoning: e.data?.choices?.[0]?.delta?.reasoning_content,
        content: e.data?.choices?.[0]?.delta?.content
      }));
    expect(replayedDeltas).toEqual([
      { event: SseResponseEventEnum.answer, reasoning: '逐步推导', content: undefined },
      { event: SseResponseEventEnum.fastAnswer, reasoning: undefined, content: '已过审回答正文' }
    ]);
    expect(
      replayedEvents.some(
        (e) =>
          e.event === SseResponseEventEnum.flowNodeResponse &&
          e.data?.nodeId === 'n-chat-stream' &&
          e.data?.model === 'gpt-4o-mini'
      )
    ).toBe(true);

    const dbRows = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      chatItemDataIds: [responseChatItemId],
      mode: 'full'
    });
    expect(dbRows).toHaveLength(1);

    // Epoch 2 (非 streamReset 场景 2)：静默短路，绝不重复向旧流追加文本或 flowNodeResponse
    const ctx2Silent = makeStepMemoCtx({ epoch: 2, replayVisibleOutputOnMemoHit: false });
    await ctx2Silent.preload();
    const silentEvents: Array<{ event: string; data: any }> = [];
    await runWorkflow({
      ...baseProps,
      runtimeNodes: makeChatGraph(),
      runtimeEdges: [],
      stepMemoContext: ctx2Silent,
      workflowStreamResponse: (ev) => silentEvents.push(ev as { event: string; data: any })
    });
    expect(chatNodeCalls).toBe(1);
    expect(
      silentEvents.filter(
        (e) =>
          e.event === SseResponseEventEnum.answer || e.event === SseResponseEventEnum.fastAnswer
      )
    ).toHaveLength(0);
    expect(
      silentEvents.filter((e) => e.event === SseResponseEventEnum.flowNodeResponse)
    ).toHaveLength(0);

    // 容器转发（loopRun / parallelRun）仅由叶子登记 1 次：完成态 1/1 清位，叶子中途失败 1/0 保留脏位
    const runNested = async (kind: 'loopRun' | 'parallelRun', failLeaf: boolean) => {
      mockCallback(FlowNodeTypeEnum.chatNode, async () => {
        getWorkflowContext()?.workflowStreamResponse?.(workflowSseEvent.answerDelta('Hello'));
        return failLeaf
          ? { rawError: new Error('mid-crash'), error: { message: 'mid-crash' } }
          : {
              data: { [NodeOutputKeyEnum.text]: 'Hello' },
              [DispatchNodeResponseKeyEnum.answerText]: 'Hello'
            };
      });
      const graph = makeNestedGraph(kind, FlowNodeTypeEnum.chatNode);
      const transitions: boolean[] = [];
      const ctx = makeStepMemoCtx({
        runId: `run-${kind}-${failLeaf}-${createEntityId()}`,
        epoch: 1,
        onVisibleStreamStateChange: (v) => {
          transitions.push(v);
        }
      });
      const beginSpy = vi.spyOn(WorkflowStepMemoContext.prototype, 'beginInFlightVisibleStream');
      const endSpy = vi.spyOn(WorkflowStepMemoContext.prototype, 'endInFlightVisibleStream');
      try {
        await runWorkflow({
          ...baseProps,
          ...graph,
          stepMemoContext: ctx,
          workflowStreamResponse: () => undefined
        });
        return { transitions, begin: beginSpy.mock.calls.length, end: endSpy.mock.calls.length };
      } finally {
        beginSpy.mockRestore();
        endSpy.mockRestore();
      }
    };
    expect(await runNested('loopRun', false)).toEqual({
      transitions: [true, false],
      begin: 1,
      end: 1
    });
    expect(await runNested('parallelRun', false)).toEqual({
      transitions: [true, false],
      begin: 1,
      end: 1
    });
    expect(await runNested('loopRun', true)).toEqual({ transitions: [true], begin: 1, end: 0 });
  });

  it('penetrates DAL I3 DbTransactionOutcomeUnknownError (6225), degrades detail flush without dropping business memo, and keeps inFlightVisibleStream dirty on stale saveMemo', async () => {
    const {
      teamId,
      tmbId,
      sourceId,
      chatId,
      responseChatItemId,
      baseProps,
      makeStepMemoCtx,
      runLeaf
    } = createRunFixture({
      prefix: 'guard-edges',
      appName: 'Guard Edges App',
      stream: true,
      usageId: createEntityId()
    });
    const memoRepo = injectRepo(ChatStepMemoRepoToken);
    const makeFailingWriter = (batchSize: number, err: unknown) =>
      new WorkflowNodeResponseWriter({
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId,
        chatItemDataId: responseChatItemId,
        batchSize,
        repo: { createMany: vi.fn().mockRejectedValue(err) }
      });

    // 1. saveMemo / nodeResponseSink.flush / flushUsage / appModule / parallelRun(retry=1) / rawError+catchError 6225 均原样穿透
    let httpCalls = 0;
    mockCallback(FlowNodeTypeEnum.httpRequest468, async (props: any) => {
      httpCalls += 1;
      props.usagePush([{ moduleName: 'http-6225', totalPoints: 3 }]);
      return {
        data: { [NodeOutputKeyEnum.text]: 'done' },
        [DispatchNodeResponseKeyEnum.nodeResponse]: { totalPoints: 3 }
      };
    });
    const make6225MemoCtx = (err: unknown) =>
      makeStepMemoCtx({
        runId: `run-6225-${createEntityId()}`,
        epoch: 1,
        repo: {
          findByRunId: vi.fn().mockResolvedValue([]),
          upsertByRunAndKey: vi.fn().mockRejectedValue(err),
          deleteBySource: vi.fn().mockResolvedValue(0)
        }
      });
    const expect6225 = async (
      nodeId: string,
      label: string,
      makeOpts: (
        err: DbTransactionOutcomeUnknownError
      ) => Partial<Parameters<typeof runWorkflow>[0]> & { cleanup?: () => void }
    ) => {
      const cause = Object.assign(new Error(`OB 6225 on ${label}`), { errno: 6225 });
      const err = new DbTransactionOutcomeUnknownError(cause);
      const { cleanup, runtimeNodes, ...opts } = makeOpts(err);
      try {
        const exec = runtimeNodes
          ? runWorkflow({ ...baseProps, runtimeNodes, runtimeEdges: [], ...opts })
          : runLeaf(nodeId, FlowNodeTypeEnum.httpRequest468, opts, label);
        const caught = await exec.catch((e: unknown) => e);
        expect(caught).toBe(err);
        expect(caught instanceof DbTransactionOutcomeUnknownError && caught.cause).toBe(cause);
      } finally {
        cleanup?.();
      }
    };
    await expect6225('n-http-a', 'memo', (err) => ({ stepMemoContext: make6225MemoCtx(err) }));
    await expect6225('n-http-b', 'nodeResponse flush', (err) => ({
      stepMemoContext: makeStepMemoCtx({ runId: `run-6225-resp-${createEntityId()}`, epoch: 1 }),
      nodeResponseSink: createWorkflowEntryNodeResponseSink({
        writer: makeFailingWriter(10, err),
        apiVersion: 'v2'
      })
    }));
    await expect6225('n-http-c', 'usage flush', (err) => {
      const spy = vi.spyOn(usageSubmit, 'submitUsage').mockRejectedValueOnce(err);
      return {
        stepMemoContext: makeStepMemoCtx({ runId: `run-6225-usage-${createEntityId()}`, epoch: 1 }),
        cleanup: () => spy.mockRestore()
      };
    });

    // CE1: appModule -> HTTP -> saveMemo(6225); CE2: parallelRun(retry=1) -> HTTP -> saveMemo(6225) (0 retry); rawError+catchError
    const [childAppId, http] = [createEntityId(), FlowNodeTypeEnum.httpRequest468];
    const externalProvider = { openaiAccount: undefined, externalWorkflowVariables: {} };
    vi.spyOn(teamUtils, 'getUserChatInfo').mockResolvedValue({
      timezone: 'Asia/Shanghai',
      externalProvider
    });
    const childHttp = makeMemoizableLeafNode({ nodeId: 'ch', type: http, inputVal: 'go' });
    const childRes = makeChildResource({
      id: childAppId,
      name: 'Child',
      type: AppTypeEnum.workflow,
      teamId,
      tmbId,
      nodes: [createNode('cs', FlowNodeTypeEnum.workflowStart), childHttp],
      edges: [createEdge({ source: 'cs', target: 'ch' })]
    });
    vi.spyOn(workflowResourceService, 'loadChildWorkflowWithResource').mockResolvedValueOnce(
      childRes
    );
    const mkEntry = (nodeId: string, type: FlowNodeTypeEnum) =>
      makeMemoizableLeafNode({ nodeId, type, inputVal: 'go', isEntry: true, catchError: true });
    httpCalls = 0;
    const appNode = { ...mkEntry('n-app', FlowNodeTypeEnum.appModule), pluginId: childAppId };
    await expect6225('n-app', 'appModule', (err) => ({
      runtimeNodes: [appNode],
      stepMemoContext: make6225MemoCtx(err)
    }));
    expect(httpCalls).toBe(1);
    httpCalls = 0;
    const prGraph = makeNestedGraph('parallelRun', http, 1, true);
    await expect6225('pr', 'parallelRun', (err) => ({
      ...prGraph,
      stepMemoContext: make6225MemoCtx(err)
    }));
    expect(httpCalls).toBe(1);
    const rawNode = mkEntry('n-raw', http);
    await expect6225('n-raw', 'rawError', (err) => {
      const error = { [NodeOutputKeyEnum.errorText]: 'wrapped' };
      mockCallback(http, async () => ({ rawError: err, error }));
      return { runtimeNodes: [rawNode] };
    });

    // 2. 详情 flush 失败（batchSize=10 显式 flush 与 batchSize=1 publish 内自动 flush）：仍保存业务备忘且 nodeResponseId=undefined
    for (const batchSize of [10, 1]) {
      const runId = `run-detail-fail-b${batchSize}-${createEntityId()}`;
      let httpExecCount = 0;
      mockCallback(FlowNodeTypeEnum.httpRequest468, async () => {
        httpExecCount += 1;
        return {
          data: { [NodeOutputKeyEnum.text]: `charge-once-${httpExecCount}` },
          [DispatchNodeResponseKeyEnum.nodeResponse]: { httpRawResponse: { charged: true } }
        };
      });
      const failingWriter = makeFailingWriter(
        batchSize,
        new Error('transient detail write failure')
      );
      const failingSink = createWorkflowEntryNodeResponseSink({
        writer: failingWriter,
        apiVersion: 'v2'
      });
      await runLeaf(
        'n-http-charge',
        FlowNodeTypeEnum.httpRequest468,
        { stepMemoContext: makeStepMemoCtx({ runId, epoch: 1 }), nodeResponseSink: failingSink },
        'charge'
      );
      await failingSink.close();
      expect(httpExecCount).toBe(1);
      expect(failingWriter.getFailedFlushCount()).toBeGreaterThan(0);
      const [saved] = await memoRepo.findByRunId({ runId });
      expect(saved.outputPayload).toMatchObject({
        data: { [NodeOutputKeyEnum.text]: 'charge-once-1' }
      });
      expect(saved.nodeResponseId).toBeUndefined();

      const replayCtx = makeStepMemoCtx({ runId, epoch: 2 });
      await replayCtx.preload();
      const replayNode = await runLeaf(
        'n-http-charge',
        FlowNodeTypeEnum.httpRequest468,
        { stepMemoContext: replayCtx },
        'charge'
      );
      expect(httpExecCount).toBe(1);
      expect(replayNode.outputs[0]?.value).toBe('charge-once-1');
    }

    // 3. E2 已落盘时，迟到 E1 流式节点命中 stale 返回 false：不调用 endInFlightVisibleStream() 且保留 E2 文档
    const staleRunId = `run-stale-stream-${createEntityId()}`;
    const staleMemoKey = buildStepMemoKey({
      scopePath: 'root',
      nodeId: 'n-chat-stale',
      activationIdx: 0
    });
    const e2Write = await memoRepo.upsertByRunAndKey({
      data: {
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId,
        runId: staleRunId,
        epoch: 2,
        memoKey: staleMemoKey,
        outputPayload: { data: { [NodeOutputKeyEnum.text]: 'authoritative-e2' } },
        nodeResponseId: 'nr_e2_keep'
      }
    });
    expect(e2Write.status).toBe('saved');

    mockCallback(FlowNodeTypeEnum.chatNode, async () => {
      getWorkflowContext()?.workflowStreamResponse?.(workflowSseEvent.answerDelta('stale-e1-text'));
      return {
        data: { [NodeOutputKeyEnum.text]: 'stale-e1-text' },
        [DispatchNodeResponseKeyEnum.answerText]: 'stale-e1-text'
      };
    });
    const staleTransitions: boolean[] = [];
    const endSpy = vi.spyOn(WorkflowStepMemoContext.prototype, 'endInFlightVisibleStream');
    try {
      await runLeaf(
        'n-chat-stale',
        FlowNodeTypeEnum.chatNode,
        {
          stepMemoContext: makeStepMemoCtx({
            runId: staleRunId,
            epoch: 1,
            onVisibleStreamStateChange: (v) => {
              staleTransitions.push(v);
            }
          }),
          workflowStreamResponse: () => undefined
        },
        'hello'
      );
      expect(staleTransitions).toEqual([true]);
      expect(endSpy).not.toHaveBeenCalled();
    } finally {
      endSpy.mockRestore();
    }
    expect(await memoRepo.findByRunId({ runId: staleRunId })).toMatchObject([
      {
        epoch: 2,
        outputPayload: { data: { [NodeOutputKeyEnum.text]: 'authoritative-e2' } },
        nodeResponseId: 'nr_e2_keep'
      }
    ]);
  });
});
