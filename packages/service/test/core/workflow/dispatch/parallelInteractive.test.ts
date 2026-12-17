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
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import {
  createInMemoryHotInterruptController,
  type WorkflowHotInterruptController
} from '@fastgpt/service/core/workflow/interrupt/hotChannel';
import { delay } from '@fastgpt/global/common/system/utils';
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

describe('Parallel interactive workflow hot/cold dual-mode engine (Commit 2)', () => {
  it('early-pushes Branch A interactive card and hot-resumes it concurrently while Branch B is still running to Join node D', async () => {
    const { nodes } = makeDiamondInteractiveGraph();
    // Replace selectB with a slow async node (simulating a long-running LLM branch running in parallel with Form A)
    const slowBranchNodes: RuntimeNodeItemType[] = [
      nodes[0],
      nodes[1],
      graphNode({
        id: 'slowB',
        name: 'Slow LLM Branch',
        type: FlowNodeTypeEnum.toolParams,
        params: { summary: 'branch-b-done' },
        outputs: ['summary']
      }),
      graphNode({
        id: 'joinD',
        name: 'Join Node',
        type: FlowNodeTypeEnum.toolParams,
        inputs: [
          graphReference({ key: 'cityOut', from: ['formA', 'city'] }),
          graphReference({ key: 'summaryOut', from: ['slowB', 'summary'] })
        ],
        outputs: ['cityOut', 'summaryOut']
      })
    ];
    const slowBranchEdges: RuntimeEdgeItemType[] = [
      graphEdge({ source: 'start', target: 'formA' }),
      graphEdge({ source: 'start', target: 'slowB' }),
      graphEdge({ source: 'formA', target: 'joinD' }),
      graphEdge({ source: 'slowB', target: 'joinD' })
    ];

    const hot = createInMemoryHotInterruptController();
    const slowBranchRelease = Promise.withResolvers<void>();
    const slowBranchStarted = Promise.withResolvers<void>();
    let formAResumedBeforeSlowFinished = false;
    let slowFinished = false;

    const origToolParams = callbackMap[FlowNodeTypeEnum.toolParams];
    const toolParamsSpy = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.toolParams)
      .mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowB') {
          slowBranchStarted.resolve();
          await slowBranchRelease.promise;
          slowFinished = true;
        }
        return origToolParams(props);
      });

    const origFormInput = callbackMap[FlowNodeTypeEnum.formInput];
    const formInputSpy = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.formInput)
      .mockImplementation(async (props) => {
        const res = await origFormInput(props);
        const hasInteractive = Boolean(
          res && typeof res === 'object' && 'interactive' in res && res.interactive
        );
        if (!hasInteractive && !slowFinished) {
          formAResumedBeforeSlowFinished = true;
        }
        return res;
      });

    const sseEvents: Array<{ event: SseResponseEventEnum; data: any }> = [];
    try {
      const runPromise = runGraph({
        nodes: slowBranchNodes,
        edges: slowBranchEdges,
        overrides: {
          hotInterruptController: hot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            sseEvents.push(payload);
          })
        }
      });

      await slowBranchStarted.promise;

      // Wait briefly for Form A to early-push while Slow Branch B is STILL blocked!
      for (let i = 0; i < 40 && hot.listActive().length === 0; i += 1) {
        await delay(5);
      }
      const activeEntries = hot.listActive();
      expect(activeEntries).toHaveLength(1);
      expect(activeEntries[0].sourceNodeId).toBe('formA');
      expect(slowFinished).toBe(false);

      // Early SSE card already pushed before Slow Branch B completed!
      const earlyInteractive = sseEvents.filter(
        (evt) => evt.event === SseResponseEventEnum.interactive
      );
      expect(earlyInteractive).toHaveLength(1);
      expect(earlyInteractive[0].data.interactive.status).toBe('pending');

      // Submit Form A hot answer while Slow Branch B is STILL running
      const submitRes = hot.submitAnswers([
        { interruptId: activeEntries[0].interruptId, payload: { city: 'Shenzhen' } }
      ]);
      expect(submitRes).toEqual({
        status: 'hot_accepted',
        acceptedInterruptIds: [activeEntries[0].interruptId]
      });

      // Wait briefly for Form A to execute concurrently before releasing Slow Branch B
      for (let i = 0; i < 40 && !formAResumedBeforeSlowFinished; i += 1) {
        await delay(5);
      }
      expect(formAResumedBeforeSlowFinished).toBe(true);

      // Now release Slow Branch B -> Join D executes in the SAME workflow run!
      slowBranchRelease.resolve();
      const runRes = await runPromise;

      expect(runRes.result.workflowSuspendResult).toBeUndefined();
      expect(runRes.result.hotAnsweredInterrupts).toHaveLength(1);
      expect(graphValues(slowBranchNodes.find((n) => n.nodeId === 'joinD')!)).toEqual({
        cityOut: 'Shenzhen',
        summaryOut: 'branch-b-done'
      });

      // Submitted receipt card is preserved in assistantResponses AND emitted via SSE
      const interactiveReceipts = runRes.result.assistantResponses
        .map((item) => item.interactive)
        .filter(Boolean);
      expect(interactiveReceipts).toHaveLength(1);
      expect(interactiveReceipts[0]?.status).toBe('submitted');

      const submittedSse = sseEvents.filter(
        (evt) =>
          evt.event === SseResponseEventEnum.interactive &&
          evt.data?.interactive?.status === 'submitted'
      );
      expect(submittedSse).toHaveLength(1);
      expect(hot.getState()).toBe('CLOSING');
    } finally {
      toolParamsSpy.mockRestore();
      formInputSpy.mockRestore();
    }
  });

  it('catches a late hot answer arriving right at tryBeginClosing fence instead of dropping it into cold pause', async () => {
    const { nodes, edges } = makeDiamondInteractiveGraph();
    const hot = createInMemoryHotInterruptController();
    let injectedLateAnswer = false;

    const fencedController: WorkflowHotInterruptController = {
      ...hot.controller,
      get enabled() {
        return hot.controller.enabled;
      },
      async tryBeginClosing() {
        // Simulate an answer arriving right after last node finishes and BEFORE tryBeginClosing locks CLOSING
        if (!injectedLateAnswer) {
          injectedLateAnswer = true;
          const formEntry = hot.listActive().find((e) => e.sourceNodeId === 'formA');
          if (formEntry) {
            hot.submitAnswers([
              { interruptId: formEntry.interruptId, payload: { city: 'Hangzhou' } }
            ]);
          }
        }
        return hot.controller.tryBeginClosing();
      }
    };

    const runNodes = structuredClone(nodes);
    const runRes = await runGraph({
      nodes: runNodes,
      edges: structuredClone(edges),
      overrides: {
        hotInterruptController: fencedController
      }
    });

    // Form A was caught by tryBeginClosing fence and completed in-run; only Select B remains suspended!
    expect(runRes.result.hotAnsweredInterrupts?.map((a) => a.entry.sourceNodeId)).toEqual([
      'formA'
    ]);
    expect(
      runRes.result.workflowSuspendResult?.pendingInterrupts.map((e) => e.sourceNodeId)
    ).toEqual(['selectB']);
    expect(hot.getState()).toBe('CLOSING');
  });
});
