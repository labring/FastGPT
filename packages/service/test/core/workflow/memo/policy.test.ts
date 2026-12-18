import { describe, expect, it } from 'vitest';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  buildDeterministicNodeResponseId,
  buildDeterministicSubagentSessionId,
  buildRunNodeResponseIdPrefix,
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

    // A=18, B1=4, B2=8 (1 readonly + 2 streamable + 3 external_write + 2 stateful_loop), S=6, C=2
    expect(counts.A).toBe(18);
    expect(counts.B1).toBe(4);
    expect(counts.B2_readonly).toBe(1);
    expect(counts.B2_streamable).toBe(2);
    expect(counts.B2_external_write).toBe(3);
    expect(counts.B2_stateful_loop).toBe(2);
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
    expect(shouldMemoizeNode(FlowNodeTypeEnum.code)).toBe(true);
    expect(shouldMemoizeNode(FlowNodeTypeEnum.httpRequest468)).toBe(true);

    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.httpRequest468)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.code)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.tool)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.agent)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.toolCall)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.datasetSearchNode)).toBe(false);
    expect(shouldTrackInFlightNonIdempotentWrite(FlowNodeTypeEnum.readFiles)).toBe(false);

    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.datasetSearchNode)).toBe(true);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.readFiles)).toBe(true);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.httpRequest468)).toBe(false);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.code)).toBe(false);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.tool)).toBe(false);
    expect(canRecomputeOnInputDigestDrift(FlowNodeTypeEnum.agent)).toBe(false);

    // <=4.10 存量 systemTool-* 型 pluginModule 直调 dispatchRunTool，按 B2_external_write 纳入双闸门与备忘
    const legacySystemToolNode = {
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      pluginId: 'systemTool-dalle3'
    };
    expect(shouldMemoizeNode(legacySystemToolNode)).toBe(true);
    expect(shouldTrackInFlightNonIdempotentWrite(legacySystemToolNode)).toBe(true);
    expect(canRecomputeOnInputDigestDrift(legacySystemToolNode)).toBe(false);
    // 正常商业/个人工作流插件仍按 S 类编排容器处理
    expect(
      shouldMemoizeNode({
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: 'commercial-workflow-1'
      })
    ).toBe(false);
  });

  it('computes canonical SHA-256 inputDigest invariant to key order and registered S3 URLs while preserving business url fields', () => {
    const urlMap = new Map<string, string>([
      ['https://s3.example/doc.pdf?X-Amz-Signature=sig-epoch-1', 'chat:chat/app1/u1/doc.pdf'],
      ['https://s3.example/doc.pdf?X-Amz-Signature=sig-epoch-2', 'chat:chat/app1/u1/doc.pdf']
    ]);
    const normalizeString = (raw: string) => urlMap.get(raw) ?? raw;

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
      },
      normalizeString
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
      },
      normalizeString
    });
    const digestDrifted = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.readFiles,
      nodeId: 'node-read',
      params: {
        a: 999,
        b: 2,
        files: [{ key: 'chat/app1/u1/doc.pdf', name: 'doc.pdf' }]
      },
      normalizeString
    });

    expect(digestA).toHaveLength(64);
    expect(digestA).toBe(digestB);
    expect(digestDrifted).not.toBe(digestA);

    // 裸预签名文件 URL 字符串（如 workflowStart userFiles / fileUrlList）经 normalizeString 还原稳定身份后跨代摘要一致
    const rawUrlDigest1 = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.readFiles,
      nodeId: 'node-read',
      params: { fileUrlList: ['https://s3.example/doc.pdf?X-Amz-Signature=sig-epoch-1'] },
      normalizeString
    });
    const rawUrlDigest2 = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.readFiles,
      nodeId: 'node-read',
      params: { fileUrlList: ['https://s3.example/doc.pdf?X-Amz-Signature=sig-epoch-2'] },
      normalizeString
    });
    expect(rawUrlDigest1).toBe(rawUrlDigest2);

    // 普通业务对象同时含 key 与 url 时绝不丢弃 url，目标 URL 变更必须产生不同摘要
    const bizUrlA = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.httpRequest468,
      nodeId: 'node-http',
      params: { payload: { key: 'product', url: 'https://api.example/v1/orders' } },
      normalizeString
    });
    const bizUrlB = computeNodeInputDigest({
      flowNodeType: FlowNodeTypeEnum.httpRequest468,
      nodeId: 'node-http',
      params: { payload: { key: 'product', url: 'https://api.example/v2/orders' } },
      normalizeString
    });
    expect(bizUrlA).not.toBe(bizUrlB);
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
    expect(nr1.startsWith(buildRunNodeResponseIdPrefix('run-1'))).toBe(true);
    expect(nrOther.startsWith(buildRunNodeResponseIdPrefix('run-1'))).toBe(false);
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
