import { describe, expect, it } from 'vitest';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  buildDeterministicNodeResponseId,
  buildDeterministicSubagentSessionId,
  buildStepMemoKey,
  canRecomputeOnInputDigestDrift,
  computeNodeInputDigest,
  isVisibleWorkflowSseEvent,
  isVisibleWorkflowStreamSseItem,
  NODE_MEMO_CATEGORY_MAP,
  shouldMemoizeNode,
  shouldTrackInFlightNonIdempotentWrite
} from '@fastgpt/service/core/workflow/memo/policy';

describe('workflow step memo policy & canonical inputDigest', () => {
  it('exhaustively classifies all 38 FlowNodeTypeEnum values matching design §2.2', () => {
    const allTypes = Object.values(FlowNodeTypeEnum);
    expect(allTypes).toHaveLength(38);
    expect(Object.keys(NODE_MEMO_CATEGORY_MAP).sort()).toEqual([...allTypes].sort());

    const counts = allTypes.reduce<Record<string, number>>((acc, type) => {
      const cat = NODE_MEMO_CATEGORY_MAP[type];
      acc[cat] = (acc[cat] ?? 0) + 1;
      return acc;
    }, {});

    // A=18, B1=4, B2=8 (2 readonly + 2 streamable + 2 external_write + 2 stateful_loop), S=6, C=2
    expect(counts.A).toBe(18);
    expect(counts.B1).toBe(4);
    expect(
      (counts.B2_readonly ?? 0) +
        (counts.B2_streamable ?? 0) +
        (counts.B2_external_write ?? 0) +
        (counts.B2_stateful_loop ?? 0)
    ).toBe(8);
    expect(counts.S).toBe(6);
    expect(counts.C).toBe(2);

    // 关键分类行为校验
    expect(shouldMemoizeNode(FlowNodeTypeEnum.variableUpdate)).toBe(false);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.ifElseNode)).toBe(false);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.loopRun)).toBe(false);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.userSelect)).toBe(false);

    expect(shouldMemoizeNode(FlowNodeTypeEnum.datasetSearchNode)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.classifyQuestion)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.readFiles)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.httpRequest468)).toBe(true);

    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.httpRequest468)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.tool)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.agent)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.toolCall)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.datasetSearchNode)).toBe(false);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.readFiles)).toBe(false);

    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.datasetSearchNode)).toBe(true);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.readFiles)).toBe(true);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.httpRequest468)).toBe(false);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.tool)).toBe(false);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.agent)).toBe(false);
  });

  it('computes canonical SHA-256 inputDigest invariant to key order and rotated signed S3 URLs', () => {
    const digestA = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.readFiles,
      nodeId: 'node-read',
      params: {
        b: 2,
        a: 1,
        files: [
          {
            key: 'chat/app1/u1/doc.pdf',
            name: 'doc.pdf',
            url: 'https://s3.example/doc.pdf?X-Amz-Signature=sig-epoch-1'
          }
        ]
      }
    });
    const digestB = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.readFiles,
      nodeId: 'node-read',
      params: {
        a: 1,
        files: [
          {
            name: 'doc.pdf',
            key: 'chat/app1/u1/doc.pdf',
            url: 'https://s3.example/doc.pdf?X-Amz-Signature=sig-epoch-2'
          }
        ],
        b: 2,
        ignored: undefined
      }
    });
    const digestDrifted = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.readFiles,
      nodeId: 'node-read',
      params: {
        a: 999,
        b: 2,
        files: [{ key: 'chat/app1/u1/doc.pdf', name: 'doc.pdf' }]
      }
    });

    expect(digestA).toHaveLength(64);
    expect(digestA).toBe(digestB);
    expect(digestDrifted).not.toBe(digestA);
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
    expect(nr1).toMatch(/^nr_[0-9a-f]{24}$/);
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
    expect(isVisibleWorkflowSseEvent(workflowSseEvent.answerStop())).toBe(false);
    expect(isVisibleWorkflowSseEvent(workflowSseEvent.answerDelta('hello'))).toBe(true);
    expect(isVisibleWorkflowSseEvent(workflowSseEvent.reasoningDelta('think'))).toBe(true);
  });
});
