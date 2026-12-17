import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { workflowRunGateStore } from '@fastgpt/dal/redis/workflow/runGate';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { runWorkflow as runWorkflowWithoutContext } from '@fastgpt/service/core/workflow/dispatch';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import {
  buildDeterministicNodeResponseId,
  buildDeterministicSubagentSessionId,
  buildStepMemoKey
} from '@fastgpt/service/core/workflow/memo/policy';
import { resolveSubAgentSessionForRun } from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app/session';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import { createTestWorkflowDispatch } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { createEdge, createNode } from '../utils';

const runWorkflow = createTestWorkflowDispatch(runWorkflowWithoutContext, { newWorkflow: true });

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

describe('WorkflowQueue Phase 2 step memo replay, drift safety, and deterministic response IDs', () => {
  const originalCallbacks = new Map<FlowNodeTypeEnum, (...args: any[]) => unknown>();
  const runIdsToClean: string[] = [];

  const mockCallback = (type: FlowNodeTypeEnum, fn: (...args: any[]) => unknown) => {
    if (!originalCallbacks.has(type)) {
      originalCallbacks.set(type, callbackMap[type]);
    }
    callbackMap[type] = fn;
  };

  beforeEach(() => {
    vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    for (const [type, fn] of originalCallbacks.entries()) {
      callbackMap[type] = fn;
    }
    originalCallbacks.clear();
    for (const runId of runIdsToClean.splice(0)) {
      await workflowRunGateStore.deleteGate(runId).catch(() => undefined);
    }
    vi.restoreAllMocks();
  });

  it('recomputes A-class nodes, short-circuits B1 & completed httpRequest468 on epoch 2 without upstream/SSE/billing duplication, and deduplicates chat_item_responses', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const chatId = `chat-memo-${createEntityId()}`;
    const responseChatItemId = `resp-${createEntityId()}`;
    const runId = `run-memo-${createEntityId()}`;
    runIdsToClean.push(runId);

    await workflowRunGateStore.initGate({ runId, epoch: 1 });

    let classifyCalls = 0;
    let httpCalls = 0;
    let httpInFlightDuringCall = 0;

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
      const gateDuringCall = await workflowRunGateStore.getGate(runId);
      httpInFlightDuringCall = gateDuringCall?.inFlightWriteCount ?? -1;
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

    const tmbId = createEntityId();
    const baseRunProps = {
      chatId,
      responseChatItemId,
      uid: tmbId,
      timezone: 'Asia/Shanghai',
      externalProvider: {
        openaiAccount: undefined,
        externalWorkflowVariables: {}
      },
      histories: [],
      query: [],
      stream: false,
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        name: 'Memo Test App',
        teamId,
        tmbId
      },
      runningUserInfo: { tmbId, teamId } as any
    };

    // ==================== Epoch 1：正常跑完并写备忘 ====================
    const epoch1MemoCtx = new WorkflowStepMemoContext({
      runId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      responseChatItemId,
      canPersistMemos: true,
      trackRedisGate: true
    });
    const sink1 = createWorkflowEntryNodeResponseSink({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      chatItemDataId: responseChatItemId,
      nodeResponseWriteConfig: { persistToDb: true, retainInMemory: true },
      apiVersion: 'v2'
    });
    const sseEpoch1: unknown[] = [];
    const graph1 = buildGraph();
    const res1 = await runWorkflow({
      ...baseRunProps,
      runtimeNodes: graph1.runtimeNodes,
      runtimeEdges: graph1.runtimeEdges,
      stepMemoContext: epoch1MemoCtx,
      nodeResponseSink: sink1,
      workflowStreamResponse: (ev) => sseEpoch1.push(ev)
    });
    await sink1.close();

    expect(classifyCalls).toBe(1);
    expect(httpCalls).toBe(1);
    // httpRequest468 执行中必须置位 inFlightWriteCount=1，成功落完备忘后必须清回 0
    expect(httpInFlightDuringCall).toBe(1);
    const gateAfterEpoch1 = await workflowRunGateStore.getGate(runId);
    expect(gateAfterEpoch1?.inFlightWriteCount).toBe(0);

    // 校验 usage dedupeKey 格式，且 A 类 textEditor 未落备忘，B1 + httpRequest468 落 2 条备忘
    expect(res1.flowUsages).toHaveLength(2);
    expect(res1.flowUsages[0]?.dedupeKey).toBe(`${runId}:1:root:n-classify:0:0`);
    expect(res1.flowUsages[1]?.dedupeKey).toBe(`${runId}:1:root:n-http:0:0`);

    const storedMemos = await injectRepo(ChatStepMemoRepoToken).findByRunId({ runId });
    expect(storedMemos.map((m) => m.memoKey).sort()).toEqual([
      buildStepMemoKey({ scopePath: 'root', nodeId: 'n-classify', activationIdx: 0 }),
      buildStepMemoKey({ scopePath: 'root', nodeId: 'n-http', activationIdx: 0 })
    ]);

    const rowsAfterEpoch1 = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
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
    expect(rowsAfterEpoch1.map((r) => r.data?.id)).toContain(expectedClassifyRespId);
    expect(rowsAfterEpoch1.map((r) => r.data?.id)).toContain(expectedHttpRespId);
    const countAfterEpoch1 = rowsAfterEpoch1.length;

    // ==================== Epoch 2：备忘预加载短路，0 次上游重调、0 重复 SSE、0 重扣费、0 重复详情行 ====================
    await workflowRunGateStore.claimTakeoverEpoch({ runId, targetEpoch: 2 });
    const epoch2MemoCtx = new WorkflowStepMemoContext({
      runId,
      epoch: 2,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      responseChatItemId,
      canPersistMemos: true,
      trackRedisGate: true
    });
    await epoch2MemoCtx.preload();

    const sink2 = createWorkflowEntryNodeResponseSink({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      chatItemDataId: responseChatItemId,
      nodeResponseWriteConfig: { persistToDb: true, retainInMemory: true },
      skipPersistResponseIds: epoch2MemoCtx.alreadyPersistedResponseIds,
      apiVersion: 'v2'
    });
    const sseEpoch2: unknown[] = [];
    const graph2 = buildGraph();
    const res2 = await runWorkflow({
      ...baseRunProps,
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
    // 备忘命中不产生新计费明细
    expect(res2.flowUsages).toHaveLength(0);
    // 输出结果完全恢复到节点 outputs
    expect(graph2.runtimeNodes[1]?.outputs[0]?.value).toBe('classified:buy-item');
    expect(graph2.runtimeNodes[2]?.outputs[0]?.value).toBe('posted:order-payload');
    // 备忘命中节点（n-classify、n-http）不重发 flowNodeResponse SSE；仅 A 类原地重算节点仍正常执行
    const emittedResponseNodeIds = sseEpoch2
      .filter((e: any) => e?.event === 'flowNodeResponse')
      .map((e: any) => e?.data?.nodeId);
    expect(emittedResponseNodeIds).not.toContain('n-classify');
    expect(emittedResponseNodeIds).not.toContain('n-http');
    // chat_item_responses 无重复行追加
    const rowsAfterEpoch2 = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      chatItemDataIds: [responseChatItemId],
      mode: 'full'
    });
    expect(rowsAfterEpoch2).toHaveLength(countAfterEpoch1);
    // 内存 retainInMemory 仍保留完整响应供 detail=true 返回
    expect(sink2.getFlatNodeResponses().map((r) => r.id)).toContain(expectedClassifyRespId);
    expect(sink2.getFlatNodeResponses().map((r) => r.id)).toContain(expectedHttpRespId);
  });

  it('recomputes B1 on inputDigest drift, but fails closed on httpRequest468 inputDigest drift without replaying external side effect', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sourceId = createEntityId();
    const chatId = `chat-drift-${createEntityId()}`;
    const responseChatItemId = `resp-${createEntityId()}`;
    const runId = `run-drift-${createEntityId()}`;
    runIdsToClean.push(runId);

    const baseRunProps = {
      chatId,
      responseChatItemId,
      uid: tmbId,
      timezone: 'Asia/Shanghai',
      externalProvider: {
        openaiAccount: undefined,
        externalWorkflowVariables: {}
      },
      histories: [],
      query: [],
      stream: false,
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        name: 'Drift Test App',
        teamId,
        tmbId
      },
      runningUserInfo: { tmbId, teamId } as any
    };

    await workflowRunGateStore.initGate({ runId, epoch: 1 });

    let classifyCalls = 0;
    let httpCalls = 0;
    mockCallback(FlowNodeTypeEnum.classifyQuestion, async (props: any) => {
      classifyCalls += 1;
      return {
        data: { [NodeOutputKeyEnum.text]: `v${classifyCalls}:${props.params.userChatInput}` },
        [DispatchNodeResponseKeyEnum.nodeResponse]: { cqResult: props.params.userChatInput }
      };
    });
    mockCallback(FlowNodeTypeEnum.httpRequest468, async (props: any) => {
      httpCalls += 1;
      return {
        data: { [NodeOutputKeyEnum.text]: `sent:${props.params.userChatInput}` },
        [DispatchNodeResponseKeyEnum.nodeResponse]: { httpRawResponse: 'ok' }
      };
    });

    // Epoch 1：写入 classify + httpRequest468 备忘
    const ctx1 = new WorkflowStepMemoContext({
      runId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      responseChatItemId,
      canPersistMemos: true,
      trackRedisGate: true
    });
    const nClassify1 = makeMemoizableLeafNode({
      nodeId: 'n-classify',
      type: FlowNodeTypeEnum.classifyQuestion,
      inputVal: 'input-A',
      isEntry: true
    });
    const nHttp1 = makeMemoizableLeafNode({
      nodeId: 'n-http',
      type: FlowNodeTypeEnum.httpRequest468,
      inputVal: 'payload-A'
    });
    await runWorkflow({
      ...baseRunProps,
      runtimeNodes: [nClassify1, nHttp1],
      runtimeEdges: [createEdge({ source: 'n-classify', target: 'n-http' })],
      stepMemoContext: ctx1
    });
    expect(classifyCalls).toBe(1);
    expect(httpCalls).toBe(1);

    // Epoch 2：两者入参均发生漂移
    // - classifyQuestion（B1）自动失效重算（classifyCalls -> 2）
    // - httpRequest468（B2_external_write）fail-closed 拦截（httpCalls 保持 1，绝不盲目重放）
    await workflowRunGateStore.claimTakeoverEpoch({ runId, targetEpoch: 2 });
    const ctx2 = new WorkflowStepMemoContext({
      runId,
      epoch: 2,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      responseChatItemId,
      canPersistMemos: true,
      trackRedisGate: true
    });
    await ctx2.preload();

    const nClassify2 = makeMemoizableLeafNode({
      nodeId: 'n-classify',
      type: FlowNodeTypeEnum.classifyQuestion,
      inputVal: 'input-DRIFTED',
      isEntry: true
    });
    const nHttp2 = makeMemoizableLeafNode({
      nodeId: 'n-http',
      type: FlowNodeTypeEnum.httpRequest468,
      inputVal: 'payload-DRIFTED'
    });
    const res2 = await runWorkflow({
      ...baseRunProps,
      runtimeNodes: [nClassify2, nHttp2],
      runtimeEdges: [createEdge({ source: 'n-classify', target: 'n-http' })],
      stepMemoContext: ctx2
    });

    expect(classifyCalls).toBe(2);
    expect(nClassify2.outputs[0]?.value).toBe('v2:input-DRIFTED');
    expect(httpCalls).toBe(1);
    expect(res2.workflowRuntimeSummary.errorCount).toBeGreaterThanOrEqual(1);
    expect(res2.workflowRuntimeSummary.errorText).toContain('input digest drifted');
  });

  it('derives deterministic subSessionId preventing duplicate chat_subagent_items across epochs', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const targetAppId = createEntityId();
    const chatId = `chat-sub-${createEntityId()}`;
    const responseChatItemId = `resp-${createEntityId()}`;
    const runId = `run-sub-${createEntityId()}`;

    const deterministicId1 = buildDeterministicSubagentSessionId({
      runId,
      memoKey: 'root/n-agent::subagent',
      callId: 'call-1'
    });
    const deterministicId2 = buildDeterministicSubagentSessionId({
      runId,
      memoKey: 'root/n-agent::subagent',
      callId: 'call-1'
    });
    expect(deterministicId1).toBe(deterministicId2);

    const scope = {
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      responseChatItemId
    };
    const resolved1 = await resolveSubAgentSessionForRun({
      scope,
      targetAppId,
      deterministicSubSessionId: deterministicId1
    });
    const resolved2 = await resolveSubAgentSessionForRun({
      scope,
      targetAppId,
      deterministicSubSessionId: deterministicId2
    });
    expect(resolved1.ok && resolved1.subSessionId).toBe(deterministicId1);
    expect(resolved2.ok && resolved2.subSessionId).toBe(deterministicId1);

    // 写入一条子 Agent 运行记录后，同 subSessionId + runSeq=1 的跨代重复写入命中唯一索引冲突
    const repo = injectRepo(ChatSubagentItemRepoToken);
    await repo.insertRun({
      run: {
        teamId,
        subSessionId: deterministicId1,
        targetAppId,
        rootSourceType: ChatSourceTypeEnum.app,
        rootSourceId: sourceId,
        rootChatId: chatId,
        rootChatItemDataId: responseChatItemId,
        runSeq: 1,
        status: 'completed',
        input: [{ text: { content: 'sub prompt' } }],
        steps: [{ text: { content: 'sub answer' } }]
      }
    });
    await expect(
      repo.insertRun({
        run: {
          teamId,
          subSessionId: deterministicId2,
          targetAppId,
          rootSourceType: ChatSourceTypeEnum.app,
          rootSourceId: sourceId,
          rootChatId: chatId,
          rootChatItemDataId: responseChatItemId,
          runSeq: 1,
          status: 'completed',
          input: [{ text: { content: 'sub prompt' } }],
          steps: [{ text: { content: 'sub answer' } }]
        }
      })
    ).rejects.toThrow();

    const persisted = await repo.findRunsBySubSession({
      teamId,
      rootSourceType: ChatSourceTypeEnum.app,
      rootSourceId: sourceId,
      rootChatId: chatId,
      subSessionId: deterministicId1
    });
    expect(persisted).toHaveLength(1);
  });
});
