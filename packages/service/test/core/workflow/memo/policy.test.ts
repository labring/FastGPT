import { describe, expect, it } from 'vitest';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  buildDeterministicNodeResponseId,
  buildDeterministicSubagentSessionId,
  buildStepMemoKey,
  buildWorkflowIdempotencyKey,
  injectIdempotencyHeaderIfAbsent,
  isContainerForwardingMemoNode,
  isVisibleWorkflowSseEvent,
  isVisibleWorkflowStreamSseItem,
  shouldAttachHttpIdempotencyKey,
  shouldMemoizeNode,
  SKIP_MEMO_NODE_TYPES,
  WORKFLOW_IDEMPOTENCY_KEY_HEADER
} from '@fastgpt/service/core/workflow/memo/policy';

describe('workflow step memo exhaustive policy table, idempotency headers, and deterministic IDs', () => {
  it('exhaustively classifies all 38 FlowNodeTypeEnum values into memoize (12), container (6), and skip (20), plus legacy systemTool-* exception', () => {
    const allTypes = Object.values(FlowNodeTypeEnum);
    expect(allTypes).toHaveLength(38);

    const skipped = allTypes.filter((type) => SKIP_MEMO_NODE_TYPES.has(type));
    const memoized = allTypes.filter((type) => !SKIP_MEMO_NODE_TYPES.has(type));
    const containers = allTypes.filter((type) => isContainerForwardingMemoNode(type));
    const nonContainerSkipped = skipped.filter((type) => !isContainerForwardingMemoNode(type));

    // 26 个跳过备忘（18 个纯内存/内存副作用 + 6 个编排容器 + 2 个交互门控）
    expect(skipped).toHaveLength(26);
    expect(containers.sort()).toEqual(
      [
        FlowNodeTypeEnum.appModule,
        FlowNodeTypeEnum.loop,
        FlowNodeTypeEnum.loopRun,
        FlowNodeTypeEnum.parallelRun,
        FlowNodeTypeEnum.pluginModule,
        FlowNodeTypeEnum.runApp
      ].sort()
    );
    expect(nonContainerSkipped).toHaveLength(20);
    // 12 个纳入节点备忘（昂贵计算/流式输出/外部调用/有状态循环）
    expect(memoized.sort()).toEqual(
      [
        FlowNodeTypeEnum.agent,
        FlowNodeTypeEnum.answerNode,
        FlowNodeTypeEnum.chatNode,
        FlowNodeTypeEnum.classifyQuestion,
        FlowNodeTypeEnum.code,
        FlowNodeTypeEnum.contentExtract,
        FlowNodeTypeEnum.datasetSearchNode,
        FlowNodeTypeEnum.httpRequest468,
        FlowNodeTypeEnum.queryExtension,
        FlowNodeTypeEnum.readFiles,
        FlowNodeTypeEnum.tool,
        FlowNodeTypeEnum.toolCall
      ].sort()
    );

    // 确认 shouldMemoizeNode 与 SKIP_MEMO_NODE_TYPES 完全互补，且 memoize 节点绝非容器转发节点
    for (const type of allTypes) {
      expect(shouldMemoizeNode(type)).toBe(!SKIP_MEMO_NODE_TYPES.has(type));
      if (shouldMemoizeNode(type)) {
        expect(isContainerForwardingMemoNode(type)).toBe(false);
      }
    }

    // 关键分类行为校验
    expect(shouldMemoizeNode(FlowNodeTypeEnum.variableUpdate)).toBe(false);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.ifElseNode)).toBe(false);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.loopRun)).toBe(false);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.userSelect)).toBe(false);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.formInput)).toBe(false);

    expect(shouldMemoizeNode(FlowNodeTypeEnum.datasetSearchNode)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.classifyQuestion)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.chatNode)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.answerNode)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.readFiles)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.code)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.httpRequest468)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.agent)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.toolCall)).toBe(true);

    expect(shouldAttachHttpIdempotencyKey(FlowNodeTypeEnum.httpRequest468)).toBe(true);
    expect(shouldAttachHttpIdempotencyKey(FlowNodeTypeEnum.tool)).toBe(true);
    expect(shouldAttachHttpIdempotencyKey(FlowNodeTypeEnum.code)).toBe(false);
    expect(shouldAttachHttpIdempotencyKey(FlowNodeTypeEnum.agent)).toBe(false);
    expect(shouldAttachHttpIdempotencyKey(FlowNodeTypeEnum.toolCall)).toBe(false);
    expect(shouldAttachHttpIdempotencyKey(FlowNodeTypeEnum.datasetSearchNode)).toBe(false);
    expect(shouldAttachHttpIdempotencyKey(FlowNodeTypeEnum.readFiles)).toBe(false);

    // <=4.10 存量 systemTool-* 型 pluginModule 直调 dispatchRunTool，纳入备忘与幂等键注入且不走容器转发
    const legacySystemToolNode = {
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      pluginId: 'systemTool-dalle3'
    };
    expect(shouldMemoizeNode(legacySystemToolNode)).toBe(true);
    expect(isContainerForwardingMemoNode(legacySystemToolNode)).toBe(false);
    expect(shouldAttachHttpIdempotencyKey(legacySystemToolNode)).toBe(true);
    // 正常商业/个人工作流插件仍按编排容器跳过外层黑盒备忘并走容器转发
    const workflowPluginNode = {
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      pluginId: 'commercial-workflow-1'
    };
    expect(shouldMemoizeNode(workflowPluginNode)).toBe(false);
    expect(isContainerForwardingMemoNode(workflowPluginNode)).toBe(true);
    expect(shouldAttachHttpIdempotencyKey(workflowPluginNode)).toBe(false);
  });

  it('builds deterministic idempotency keys and injects header only when absent (case-insensitive)', () => {
    const key = buildWorkflowIdempotencyKey({ runId: 'run-1', memoKey: 'root::http-1::0' });
    expect(key).toBe('run-1:root::http-1::0');
    expect(WORKFLOW_IDEMPOTENCY_KEY_HEADER).toBe('X-FastGPT-Idempotency-Key');

    expect(injectIdempotencyHeaderIfAbsent({ Authorization: 'Bearer tok' }, key)).toEqual({
      Authorization: 'Bearer tok',
      'X-FastGPT-Idempotency-Key': key
    });

    // 用户已显式传入不同大小写形式时绝不覆盖
    const userHeaders = { 'x-fastgpt-idempotency-key': 'user-custom-key' };
    expect(injectIdempotencyHeaderIfAbsent(userHeaders, key)).toBe(userHeaders);
    expect(injectIdempotencyHeaderIfAbsent({ A: '1' }, undefined)).toEqual({ A: '1' });
  });

  it('builds deterministic memo keys, nodeResponseIds, and valid 24-hex subagent session IDs', () => {
    const memoKey = buildStepMemoKey({
      scopePath: 'root/loop1/iter%3A1',
      nodeId: 'nodeA',
      activationIdx: 0
    });
    expect(memoKey).toBe('root/loop1/iter%3A1::nodeA::0');

    const nr1 = buildDeterministicNodeResponseId({ runId: 'run-1', memoKey });
    const nr2 = buildDeterministicNodeResponseId({ runId: 'run-1', memoKey });
    const nrOther = buildDeterministicNodeResponseId({ runId: 'run-2', memoKey });
    expect(nr1).toBe(nr2);
    expect(nr1).toMatch(/^nr_[0-9a-f]{8}_[0-9a-f]{16}$/);
    expect(nrOther).not.toBe(nr1);

    const subId1 = buildDeterministicSubagentSessionId({
      runId: 'run-1',
      memoKey,
      callId: 'call-1'
    });
    const subId2 = buildDeterministicSubagentSessionId({
      runId: 'run-1',
      memoKey,
      callId: 'call-1'
    });
    expect(subId1).toBe(subId2);
    expect(EntityIdStringSchema.safeParse(subId1).success).toBe(true);
  });

  it('accurately separates visible stream frames from control/status SSE items', () => {
    expect(
      isVisibleWorkflowStreamSseItem({
        event: SseResponseEventEnum.flowNodeStatus,
        data: JSON.stringify({ status: 'running', name: 'Search' })
      })
    ).toBe(false);
    expect(
      isVisibleWorkflowStreamSseItem({
        event: SseResponseEventEnum.flowNodeResponse,
        data: JSON.stringify({ id: 'nr_1' })
      })
    ).toBe(false);
    expect(
      isVisibleWorkflowStreamSseItem({ event: SseResponseEventEnum.answer, data: '[DONE]' })
    ).toBe(false);
    expect(
      isVisibleWorkflowStreamSseItem({
        event: SseResponseEventEnum.answer,
        data: JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })
      })
    ).toBe(false);

    expect(
      isVisibleWorkflowStreamSseItem({
        event: SseResponseEventEnum.answer,
        data: JSON.stringify({ choices: [{ delta: { content: '你好' }, finish_reason: null }] })
      })
    ).toBe(true);
    expect(
      isVisibleWorkflowStreamSseItem({
        event: SseResponseEventEnum.answer,
        data: JSON.stringify({
          choices: [{ delta: { reasoning_content: '思考中' }, finish_reason: null }]
        })
      })
    ).toBe(true);
    expect(
      isVisibleWorkflowStreamSseItem({
        event: SseResponseEventEnum.toolCall,
        data: JSON.stringify({ tool: { id: 't1' } })
      })
    ).toBe(true);

    expect(isVisibleWorkflowSseEvent(workflowSseEvent.flowNodeStatus('Search'))).toBe(false);
    expect(isVisibleWorkflowSseEvent(workflowSseEvent.streamReset({ epoch: 2 }))).toBe(false);
    expect(
      isVisibleWorkflowStreamSseItem({
        event: SseResponseEventEnum.streamReset,
        data: JSON.stringify({ epoch: 2, reason: 'stall' })
      })
    ).toBe(false);
    expect(isVisibleWorkflowSseEvent(workflowSseEvent.answerStop())).toBe(false);
    expect(isVisibleWorkflowSseEvent(workflowSseEvent.answerDelta('hello'))).toBe(true);
    expect(isVisibleWorkflowSseEvent(workflowSseEvent.reasoningDelta('think'))).toBe(true);
  });
});
