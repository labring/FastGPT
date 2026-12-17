import { describe, expect, it, vi } from 'vitest';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { mergeResumedAssistantValues } from '@fastgpt/global/core/chat/adapt';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import type { AnsweringInterruptInput } from '@fastgpt/service/core/workflow/checkpoint/type';
import {
  graphEdge,
  graphNode,
  graphReference,
  graphValues,
  runGraph
} from './testUtils/workflowGraph';

const makeDiamondInteractiveGraph = () => {
  const nodes: RuntimeNodeItemType[] = [
    graphNode({
      id: 'start',
      name: 'Workflow Start',
      type: FlowNodeTypeEnum.workflowStart,
      isEntry: true,
      outputs: [NodeOutputKeyEnum.userChatInput]
    }),
    graphNode({
      id: 'formA',
      name: 'Branch A Form',
      type: FlowNodeTypeEnum.formInput,
      params: {
        [NodeInputKeyEnum.description]: 'Fill branch A',
        [NodeInputKeyEnum.userInputForms]: [
          {
            type: FlowNodeInputTypeEnum.input,
            key: 'city',
            label: 'City',
            required: true,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ]
      },
      outputs: [NodeOutputKeyEnum.formInputResult, 'city']
    }),
    graphNode({
      id: 'selectB',
      name: 'Branch B Select',
      type: FlowNodeTypeEnum.userSelect,
      params: {
        [NodeInputKeyEnum.description]: 'Pick branch B',
        [NodeInputKeyEnum.userSelectOptions]: [
          { key: 'opt_yes', value: 'Approve' },
          { key: 'opt_no', value: 'Reject' }
        ]
      },
      outputs: [NodeOutputKeyEnum.selectResult]
    }),
    graphNode({
      id: 'joinD',
      name: 'Join Node',
      type: FlowNodeTypeEnum.toolParams,
      inputs: [
        graphReference({ key: 'cityOut', from: ['formA', 'city'] }),
        graphReference({ key: 'decisionOut', from: ['selectB', NodeOutputKeyEnum.selectResult] })
      ],
      outputs: ['cityOut', 'decisionOut']
    })
  ];

  const edges: RuntimeEdgeItemType[] = [
    graphEdge({ source: 'start', target: 'formA' }),
    graphEdge({ source: 'start', target: 'selectB' }),
    graphEdge({ source: 'formA', target: 'joinD' }),
    graphEdge({ source: 'selectB', target: 'joinD', handle: 'opt_yes' })
  ];

  return { nodes, edges };
};

const cloneFreshGraph = (nodes: RuntimeNodeItemType[], edges: RuntimeEdgeItemType[]) => ({
  nodes: structuredClone(nodes).map((n) => ({ ...n, isEntry: false })),
  edges: structuredClone(edges).map((e) => ({ ...e, status: 'waiting' as const }))
});

describe('Parallel interactive workflow cold resume (Commit 1)', () => {
  it('suspends both parallel branches with nodeName metadata and resumes both concurrently to Join node D', async () => {
    const { nodes, edges } = makeDiamondInteractiveGraph();
    const sseEvents: Array<{ event: SseResponseEventEnum; data: unknown }> = [];
    const first = await runGraph({
      nodes: structuredClone(nodes),
      edges: structuredClone(edges),
      overrides: {
        workflowStreamResponse: vi.fn((payload) => {
          sseEvents.push(payload);
        })
      }
    });

    const suspend = first.result.workflowSuspendResult;
    expect(suspend).toBeDefined();
    expect(suspend!.pendingInterrupts).toHaveLength(2);
    expect(suspend!.clientCards).toHaveLength(2);

    const formInterrupt = suspend!.pendingInterrupts.find((e) => e.sourceNodeId === 'formA')!;
    const selectInterrupt = suspend!.pendingInterrupts.find((e) => e.sourceNodeId === 'selectB')!;
    expect(formInterrupt.nodeName).toBe('Branch A Form');
    expect(selectInterrupt.nodeName).toBe('Branch B Select');

    const interactiveSseEvents = sseEvents.filter(
      (evt) => evt.event === SseResponseEventEnum.interactive
    );
    expect(interactiveSseEvents).toHaveLength(2);

    const answeringInterrupts: AnsweringInterruptInput[] = [
      { entry: formInterrupt, payload: { city: 'Shanghai' } },
      { entry: selectInterrupt, payload: 'Approve' }
    ];
    const resumeCtx = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: JSON.parse(JSON.stringify(suspend!.scopes)),
        pendingInterrupts: JSON.parse(JSON.stringify(suspend!.pendingInterrupts))
      },
      answeringInterrupts
    });

    const secondGraph = cloneFreshGraph(nodes, edges);
    const second = await runGraph({
      ...secondGraph,
      overrides: {
        variableContext: first.variableState,
        checkpointContext: resumeCtx,
        // Intentionally empty query text: both nodes must consume their own answerPayload directly.
        query: [{ text: { content: '' } }]
      }
    });

    expect(second.result.workflowSuspendResult).toBeUndefined();
    expect(graphValues(secondGraph.nodes.find((n) => n.nodeId === 'joinD')!)).toEqual({
      cityOut: 'Shanghai',
      decisionOut: 'Approve'
    });
  });

  it('allows sequential partial cold resume (Branch A first, then Branch B) before converging at Join node D', async () => {
    const { nodes, edges } = makeDiamondInteractiveGraph();
    const first = await runGraph({
      nodes: structuredClone(nodes),
      edges: structuredClone(edges)
    });

    const suspend1 = first.result.workflowSuspendResult!;
    const formInterrupt = suspend1.pendingInterrupts.find((e) => e.sourceNodeId === 'formA')!;
    const selectInterrupt = suspend1.pendingInterrupts.find((e) => e.sourceNodeId === 'selectB')!;

    // Answer only Branch A first
    const secondGraph = cloneFreshGraph(nodes, edges);
    const second = await runGraph({
      ...secondGraph,
      overrides: {
        variableContext: first.variableState,
        checkpointContext: createWorkflowCheckpointContext({
          checkpoint: {
            scopes: JSON.parse(JSON.stringify(suspend1.scopes)),
            pendingInterrupts: JSON.parse(JSON.stringify(suspend1.pendingInterrupts))
          },
          answeringInterrupts: [{ entry: formInterrupt, payload: { city: 'Beijing' } }]
        }),
        query: [{ text: { content: '' } }]
      }
    });

    // Branch B should remain pending; Join D must not run yet
    expect(second.result.workflowSuspendResult).toBeDefined();
    expect(
      second.result.workflowSuspendResult!.pendingInterrupts.map((e) => e.interruptId)
    ).toEqual([selectInterrupt.interruptId]);
    expect(second.responses.some((r) => r.nodeId === 'joinD')).toBe(false);

    // Answer Branch B next -> Join D runs with both Branch A & B outputs
    const suspend2 = second.result.workflowSuspendResult!;
    const thirdGraph = cloneFreshGraph(nodes, edges);
    const third = await runGraph({
      ...thirdGraph,
      overrides: {
        variableContext: second.variableState,
        checkpointContext: createWorkflowCheckpointContext({
          checkpoint: {
            scopes: JSON.parse(JSON.stringify(suspend2.scopes)),
            pendingInterrupts: JSON.parse(JSON.stringify(suspend2.pendingInterrupts))
          },
          answeringInterrupts: [{ entry: suspend2.pendingInterrupts[0], payload: 'Approve' }]
        }),
        query: [{ text: { content: '' } }]
      }
    });

    expect(third.result.workflowSuspendResult).toBeUndefined();
    expect(graphValues(thirdGraph.nodes.find((n) => n.nodeId === 'joinD')!)).toEqual({
      cityOut: 'Beijing',
      decisionOut: 'Approve'
    });
  });

  it('dedupes interactive cards by interruptId in mergeResumedAssistantValues without downgrading submitted status', () => {
    const merged = mergeResumedAssistantValues({
      existing: [
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'int-1',
            status: 'submitted',
            nodeName: 'Branch A',
            params: {
              description: 'Pick A',
              userSelectOptions: [{ key: 'a', value: 'A' }],
              userSelectedVal: 'A'
            }
          }
        },
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'int-2',
            status: 'pending',
            nodeName: 'Branch B',
            params: {
              description: 'Pick B',
              userSelectOptions: [{ key: 'b', value: 'B' }]
            }
          }
        }
      ],
      incoming: [
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'int-1',
            status: 'pending',
            params: {
              description: 'Pick A',
              userSelectOptions: [{ key: 'a', value: 'A' }]
            }
          }
        },
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'int-2',
            status: 'pending',
            nodeName: 'Branch B',
            params: {
              description: 'Pick B',
              userSelectOptions: [{ key: 'b', value: 'B' }]
            }
          }
        },
        { text: { content: 'Done' } }
      ]
    });

    expect(merged).toHaveLength(3);
    expect(merged[0].interactive?.interruptId).toBe('int-1');
    expect(merged[0].interactive?.status).toBe('submitted');
    expect(merged[1].interactive?.interruptId).toBe('int-2');
    expect(merged[1].interactive?.status).toBe('pending');
    expect(merged[2].text?.content).toBe('Done');
  });
});
