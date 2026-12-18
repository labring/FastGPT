import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { ChatStepMemoCorruptedError } from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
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
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { WorkflowDispatchProps } from '@fastgpt/service/core/workflow/types/runtime';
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
import { buildUsageItemDedupeKey } from '@fastgpt/service/support/wallet/usage/controller';
import { pushSubWorkflowUsage } from '@fastgpt/service/core/workflow/dispatch/utils';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import {
  createTestVariableContext,
  createTestWorkflowDispatch,
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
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
      await workflowRunGateStore
        .deleteGateIfEpochMatches({ runId, expectedEpoch: 1 })
        .catch(() => undefined);
      await workflowRunGateStore
        .deleteGateIfEpochMatches({ runId, expectedEpoch: 2 })
        .catch(() => undefined);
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
      runningUserInfo: makeRunningUserInfo({ tmbId, teamId })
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

    // ==================== Epoch 2：备忘预加载短路，0 次上游重调、0 重复 SSE、0 重复落账、0 重复详情行 ====================
    const usageId = createEntityId();
    const usageItemRepo = injectRepo(UsageItemRepoToken);
    const epoch1Inserted = await usageItemRepo.createMany({
      items: res1.flowUsages.map((u) => ({
        teamId,
        usageId,
        name: u.moduleName,
        amount: u.totalPoints ?? 0,
        dedupeKey: u.dedupeKey
      }))
    });
    expect(epoch1Inserted).toHaveLength(2);

    await workflowRunGateStore.claimTakeoverEpoch({
      runId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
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
    // 备忘命中回放原始 epoch=1 确定性 dedupeKey 计费明细（供容器子队列补漏与外链额度归集），经 usage_items 唯一索引保 0 重复扣费
    expect(res2.flowUsages).toHaveLength(2);
    expect(res2.flowUsages.map((u) => u.dedupeKey)).toEqual([
      `${runId}:1:root:n-classify:0:0`,
      `${runId}:1:root:n-http:0:0`
    ]);
    const epoch2Inserted = await usageItemRepo.createMany({
      items: res2.flowUsages.map((u) => ({
        teamId,
        usageId,
        name: u.moduleName,
        amount: u.totalPoints ?? 0,
        dedupeKey: u.dedupeKey
      }))
    });
    expect(epoch2Inserted).toHaveLength(0);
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
      runningUserInfo: makeRunningUserInfo({ tmbId, teamId })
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
    await workflowRunGateStore.claimTakeoverEpoch({
      runId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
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

  it('detects httpRequest468 template variable drift in system_httpJsonBody and fails closed when enterNonIdempotentWrite Redis gate errors', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sourceId = createEntityId();
    const chatId = `chat-http-tpl-${createEntityId()}`;
    const responseChatItemId = `resp-${createEntityId()}`;
    const runId = `run-http-tpl-${createEntityId()}`;
    runIdsToClean.push(runId);

    const makeHttpTemplateNode = (): RuntimeNodeItemType => ({
      ...createNode('n-http-tpl', FlowNodeTypeEnum.httpRequest468),
      isEntry: true,
      inputs: [
        {
          key: NodeInputKeyEnum.httpMethod,
          label: 'Method',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          valueType: WorkflowIOValueTypeEnum.string,
          value: 'POST'
        },
        {
          key: NodeInputKeyEnum.httpReqUrl,
          label: 'URL',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          valueType: WorkflowIOValueTypeEnum.string,
          value: 'https://api.example.com/orders'
        },
        {
          key: NodeInputKeyEnum.httpJsonBody,
          label: 'Body',
          renderTypeList: [FlowNodeInputTypeEnum.textarea],
          valueType: WorkflowIOValueTypeEnum.string,
          value: '{"orderId":"{{orderId}}"}'
        }
      ],
      outputs: [
        {
          id: 'out-text',
          key: NodeOutputKeyEnum.text,
          label: 'Out',
          type: FlowNodeOutputTypeEnum.static,
          valueType: WorkflowIOValueTypeEnum.string
        }
      ]
    });

    const baseProps = {
      chatId,
      responseChatItemId,
      uid: tmbId,
      timezone: 'Asia/Shanghai',
      externalProvider: { openaiAccount: undefined, externalWorkflowVariables: {} },
      histories: [],
      query: [],
      stream: false,
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        name: 'HTTP Template Drift App',
        teamId,
        tmbId
      },
      runningUserInfo: makeRunningUserInfo({ tmbId, teamId })
    };

    let httpCalls = 0;
    mockCallback(FlowNodeTypeEnum.httpRequest468, async () => {
      httpCalls += 1;
      return {
        data: { [NodeOutputKeyEnum.text]: `posted-${httpCalls}` },
        [DispatchNodeResponseKeyEnum.nodeResponse]: { httpRawResponse: 'ok' }
      };
    });

    await workflowRunGateStore.initGate({ runId, epoch: 1 });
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
    await runWorkflow({
      ...baseProps,
      variableContext: createTestVariableContext({ orderId: 'ORD-100' }),
      runtimeNodes: [makeHttpTemplateNode()],
      runtimeEdges: [],
      stepMemoContext: ctx1
    });
    expect(httpCalls).toBe(1);

    // Epoch 2: 节点静态字段完全相同，但模板引用的全局变量 orderId 漂移 → 必须触发 drift_abort 且不重放外部请求
    await workflowRunGateStore.claimTakeoverEpoch({
      runId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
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
    const driftRes = await runWorkflow({
      ...baseProps,
      variableContext: createTestVariableContext({ orderId: 'ORD-200' }),
      runtimeNodes: [makeHttpTemplateNode()],
      runtimeEdges: [],
      stepMemoContext: ctx2
    });
    expect(httpCalls).toBe(1);
    expect(driftRes.workflowRuntimeSummary.errorText).toContain('input digest drifted');

    // 主 Redis 在 enterNonIdempotentWrite 时失败 → 必须 fail-closed 中止，绝不调用 httpRequest468 回调
    const gateFailRunId = `run-http-gate-fail-${createEntityId()}`;
    runIdsToClean.push(gateFailRunId);
    const enterSpy = vi
      .spyOn(workflowRunGateStore, 'enterNonIdempotentWrite')
      .mockRejectedValueOnce(new Error('redis down'));
    try {
      const ctxFail = new WorkflowStepMemoContext({
        runId: gateFailRunId,
        epoch: 1,
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId,
        responseChatItemId,
        canPersistMemos: true,
        trackRedisGate: true
      });
      const failRes = await runWorkflow({
        ...baseProps,
        variableContext: createTestVariableContext({ orderId: 'ORD-300' }),
        runtimeNodes: [makeHttpTemplateNode()],
        runtimeEdges: [],
        stepMemoContext: ctxFail
      });
      expect(httpCalls).toBe(1);
      expect(failRes.workflowRuntimeSummary.errorCount).toBeGreaterThanOrEqual(1);
    } finally {
      enterSpy.mockRestore();
    }
  });

  it('preserves leaf dedupeKeys across parallelRun retries and mid-container shutdown handoff without under-charging or double-charging', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const chatId = `chat-container-usage-${createEntityId()}`;
    const responseChatItemId = `resp-${createEntityId()}`;
    const runId = `run-container-usage-${createEntityId()}`;
    const usageId = createEntityId();
    const usageItemRepo = injectRepo(UsageItemRepoToken);

    const pushAndInsert = async ({
      epoch,
      iteration,
      attempt,
      flowUsages
    }: {
      epoch: number;
      iteration: number;
      attempt?: number;
      flowUsages: Array<{ moduleName: string; totalPoints: number; dedupeKey?: string }>;
    }) => {
      const ctx = new WorkflowStepMemoContext({
        runId,
        epoch,
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId,
        responseChatItemId,
        canPersistMemos: false,
        trackRedisGate: false
      }).forkScope('parallelNode');
      const fileContext = await createTestWorkflowFileContext();
      const pushed: Array<{ moduleName: string; totalPoints?: number; dedupeKey?: string }> = [];
      runWithTestWorkflowContext(
        {
          fileContext,
          checkIsStopping: () => false,
          mcpClientMemory: {},
          stepMemoContext: ctx
        },
        () => {
          pushSubWorkflowUsage({
            usagePush: (items) => pushed.push(...items),
            response: {
              flowUsages,
              assistantResponses: [],
              newVariables: {},
              durationSeconds: 0.1,
              flatNodeResponses: [],
              debugResponse: {
                memoryEdges: [],
                memoryNodes: [],
                entryNodeIds: [],
                nodeResponses: {}
              },
              [DispatchNodeResponseKeyEnum.toolResponse]: undefined,
              [DispatchNodeResponseKeyEnum.runTimes]: 1,
              workflowRuntimeSummary: createWorkflowRuntimeSummary()
            },
            name: 'Parallel',
            iteration,
            attempt
          });
        }
      );
      if (pushed.length === 0) return [];
      return usageItemRepo.createMany({
        items: pushed.map((u) => ({
          teamId,
          usageId,
          name: u.moduleName,
          amount: u.totalPoints ?? 0,
          dedupeKey: u.dedupeKey
        }))
      });
    };

    // 1. 单代 parallelRun 重试：attempt=0 报错前消耗 0 积分（空流不占键）与 attempt=1 重试消耗 100 积分绝不碰撞
    const att0Empty = await pushAndInsert({ epoch: 1, iteration: 0, attempt: 0, flowUsages: [] });
    expect(att0Empty).toHaveLength(0);
    const att1Charged = await pushAndInsert({
      epoch: 1,
      iteration: 0,
      attempt: 1,
      flowUsages: [{ moduleName: 'Retry LLM', totalPoints: 100 }]
    });
    expect(att1Charged).toHaveLength(1);
    expect(att1Charged[0]?.amount).toBe(100);

    // 2. 容器半途优雅停机交接：epoch=1 完成 leaf1(10 pts) 后停机，epoch=2 备忘回放 leaf1(原 key 去重) + 新跑 leaf2(30 pts) 精确入账 30 pts
    const leaf1Key = buildUsageItemDedupeKey({
      runId,
      epoch: 1,
      scopePath: 'root/parallelNode/task:1',
      nodeId: 'n-leaf-1',
      activationIdx: 0,
      itemIdx: 0
    });
    const leaf2Key = buildUsageItemDedupeKey({
      runId,
      epoch: 2,
      scopePath: 'root/parallelNode/task:1',
      nodeId: 'n-leaf-2',
      activationIdx: 0,
      itemIdx: 0
    });
    const e1Inserted = await pushAndInsert({
      epoch: 1,
      iteration: 1,
      flowUsages: [{ moduleName: 'Leaf 1', totalPoints: 10, dedupeKey: leaf1Key }]
    });
    expect(e1Inserted.map((i) => i.amount)).toEqual([10]);

    const e2Inserted = await pushAndInsert({
      epoch: 2,
      iteration: 1,
      flowUsages: [
        { moduleName: 'Leaf 1', totalPoints: 10, dedupeKey: leaf1Key },
        { moduleName: 'Leaf 2', totalPoints: 30, dedupeKey: leaf2Key }
      ]
    });
    expect(e2Inserted.map((i) => i.amount)).toEqual([30]);
  });

  it('guards code node as external write, routes httpRequest468 pre-resolve errors into catchError once, and fails closed on corrupted memo rows/payloads', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sourceId = createEntityId();
    const chatId = `chat-r1-guards-${createEntityId()}`;
    const responseChatItemId = `resp-${createEntityId()}`;
    const baseProps = {
      chatId,
      responseChatItemId,
      uid: tmbId,
      timezone: 'Asia/Shanghai',
      externalProvider: { openaiAccount: undefined, externalWorkflowVariables: {} },
      histories: [],
      query: [],
      stream: false,
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        name: 'R1 Guards',
        teamId,
        tmbId
      },
      runningUserInfo: makeRunningUserInfo({ tmbId, teamId })
    };
    const makeCtx = (runId: string, epoch: number, trackRedisGate = true) =>
      new WorkflowStepMemoContext({
        runId,
        epoch,
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        chatId,
        responseChatItemId,
        canPersistMemos: true,
        trackRedisGate
      });

    // 1. code 节点：按 B2_external_write 维护在途写闸门，同入参跨代短路，入参漂移 fail-closed 不重放
    const codeRunId = `run-code-write-${createEntityId()}`;
    runIdsToClean.push(codeRunId);
    await workflowRunGateStore.initGate({ runId: codeRunId, epoch: 1 });
    let codeCalls = 0;
    let inFlightObservedDuringCode = 0;
    mockCallback(FlowNodeTypeEnum.code, async () => {
      codeCalls += 1;
      inFlightObservedDuringCode =
        (await workflowRunGateStore.getGate(codeRunId))?.inFlightWriteCount ?? 0;
      return {
        data: { [NodeOutputKeyEnum.text]: `code-${codeCalls}` },
        [DispatchNodeResponseKeyEnum.nodeResponse]: { codeLog: 'posted' }
      };
    });
    const codeNode = makeMemoizableLeafNode({
      nodeId: 'n-code',
      type: FlowNodeTypeEnum.code,
      inputVal: 'payload-v1',
      isEntry: true
    });
    await runWorkflow({
      ...baseProps,
      runtimeNodes: [codeNode],
      runtimeEdges: [],
      stepMemoContext: makeCtx(codeRunId, 1)
    });
    expect([
      codeCalls,
      inFlightObservedDuringCode,
      (await workflowRunGateStore.getGate(codeRunId))?.inFlightWriteCount
    ]).toEqual([1, 1, 0]);

    await workflowRunGateStore.claimTakeoverEpoch({
      runId: codeRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    const codeCtx2 = makeCtx(codeRunId, 2);
    await codeCtx2.preload();
    const codeDriftRes = await runWorkflow({
      ...baseProps,
      runtimeNodes: [
        makeMemoizableLeafNode({
          nodeId: 'n-code',
          type: FlowNodeTypeEnum.code,
          inputVal: 'payload-v2-drifted',
          isEntry: true
        })
      ],
      runtimeEdges: [],
      stepMemoContext: codeCtx2
    });
    expect(codeCalls).toBe(1);
    expect(codeDriftRes.workflowRuntimeSummary.errorText).toContain('input digest drifted');

    // 2. httpRequest468 预解析抛错（缺失密钥引用）进入节点统一 catchError 分支一次，零外发且不污染在途写闸门
    const httpErrRunId = `run-http-preresolve-${createEntityId()}`;
    runIdsToClean.push(httpErrRunId);
    await workflowRunGateStore.initGate({ runId: httpErrRunId, epoch: 1 });
    let httpCalls = 0;
    let catchBranchCalls = 0;
    mockCallback(FlowNodeTypeEnum.httpRequest468, async () => {
      httpCalls += 1;
      return { data: { [NodeOutputKeyEnum.text]: 'unexpected' } };
    });
    mockCallback(FlowNodeTypeEnum.textEditor, async () => {
      catchBranchCalls += 1;
      return { data: { [NodeOutputKeyEnum.text]: 'caught-once' } };
    });
    const badHttpNode: RuntimeNodeItemType = {
      ...createNode('n-http-bad-secret', FlowNodeTypeEnum.httpRequest468),
      isEntry: true,
      catchError: true,
      inputs: [
        {
          key: NodeInputKeyEnum.httpMethod,
          label: 'Method',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          valueType: WorkflowIOValueTypeEnum.string,
          value: 'POST'
        },
        {
          key: NodeInputKeyEnum.httpReqUrl,
          label: 'URL',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          valueType: WorkflowIOValueTypeEnum.string,
          value: 'https://api.example.com/secret'
        },
        {
          key: NodeInputKeyEnum.headerSecret,
          label: 'Secret',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          valueType: WorkflowIOValueTypeEnum.any,
          value: { Authorization: { ref: ['VARIABLE_NODE_ID', 'missingSecretVar'] } }
        }
      ],
      outputs: [
        {
          id: 'out-err',
          key: NodeOutputKeyEnum.errorText,
          label: 'Err',
          type: FlowNodeOutputTypeEnum.error,
          valueType: WorkflowIOValueTypeEnum.string
        }
      ]
    };
    const catchEdge = createEdge({
      source: 'n-http-bad-secret',
      target: 'n-catch',
      sourceHandle: getHandleId({ nodeId: 'n-http-bad-secret', type: 'source_catch', key: 'right' })
    });
    await runWorkflow({
      ...baseProps,
      runtimeNodes: [badHttpNode, { ...makeTextNode('n-catch', 'fallback'), isEntry: false }],
      runtimeEdges: [catchEdge],
      stepMemoContext: makeCtx(httpErrRunId, 1)
    });
    expect([
      httpCalls,
      catchBranchCalls,
      (await workflowRunGateStore.getGate(httpErrRunId))?.inFlightWriteCount
    ]).toEqual([0, 1, 0]);

    // 3. 损坏的备忘载荷（缺必填字段 / 缺 dedupeKey / 空串 dedupeKey）均被 StepMemoPayloadSchema 拦截，绝不回放无键用量；损坏文档行 preload 直接抛错
    const corruptRunId = `run-corrupt-payload-${createEntityId()}`;
    const corruptRowRunId = `run-corrupt-row-${createEntityId()}`;
    runIdsToClean.push(corruptRunId, corruptRowRunId);
    const memoKey = buildStepMemoKey({
      scopePath: 'root',
      nodeId: 'n-http-corrupt',
      activationIdx: 0
    });
    const memoRepo = injectRepo(ChatStepMemoRepoToken);
    for (const badUsages of [
      [{}],
      [{ totalPoints: 5, moduleName: 'tool' }],
      [{ totalPoints: 5, moduleName: 'tool', dedupeKey: '' }]
    ]) {
      await memoRepo.upsertByRunAndKey({
        data: {
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId,
          chatId,
          runId: corruptRunId,
          epoch: 1,
          memoKey,
          inputDigest: 'fixed-digest',
          outputPayload: { usages: badUsages }
        }
      });
      const corruptCtx = makeCtx(corruptRunId, 2, false);
      await corruptCtx.preload();
      const [httpLookup, b1Lookup] = await Promise.all([
        corruptCtx.lookupMemo({
          memoKey,
          inputDigest: 'fixed-digest',
          flowNodeType: FlowNodeTypeEnum.httpRequest468
        }),
        corruptCtx.lookupMemo({
          memoKey,
          inputDigest: 'fixed-digest',
          flowNodeType: FlowNodeTypeEnum.classifyQuestion
        })
      ]);
      expect([httpLookup.status, b1Lookup.status]).toEqual(['drift_abort', 'miss']);
    }

    await connectionMongo.connection.collection('chat_step_memos').insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(teamId),
      sourceType: ChatSourceTypeEnum.app,
      sourceId: new Types.ObjectId(sourceId),
      chatId,
      runId: corruptRowRunId,
      epoch: 0,
      memoKey,
      inputDigest: '',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000)
    });
    await expect(makeCtx(corruptRowRunId, 2, false).preload()).rejects.toBeInstanceOf(
      ChatStepMemoCorruptedError
    );
    await connectionMongo.connection
      .collection('chat_step_memos')
      .deleteMany({ runId: corruptRowRunId });
  });
});
