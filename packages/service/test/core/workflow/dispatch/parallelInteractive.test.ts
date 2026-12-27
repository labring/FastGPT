import { describe, expect, it, vi } from 'vitest';
import { streamRedisCacheAdapter, type RedisLogicalKey } from '@fastgpt/dal/redis/adapter';
import * as redisRuntime from '@fastgpt/dal/redis/runtime';
import * as redisConnection from '@fastgpt/dal/redis/runtime/connection';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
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
import { mergeResumedAssistantValues } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { createAgentLoopCoreAssistantEventCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/assistantResponses/eventCollector';
import { stripInternalInteractiveFields } from '@fastgpt/service/core/chat/interactiveCard';
import { removeUnfinishedInteractiveHistories } from '@fastgpt/service/core/workflow/dispatch/utils';
import type { AIChatItemValueItemType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { attachClientInteractiveCard } from '@fastgpt/global/core/workflow/runtime/utils';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import type { AnsweringInterruptInput } from '@fastgpt/service/core/workflow/checkpoint/type';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import {
  getWorkflowContext,
  runWithContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import type { DispatchNodeResultType } from '@fastgpt/service/core/workflow/types/runtime';
import {
  createWorkflowHotInterruptController,
  probeWorkflowCommandSubscribers,
  WorkflowCommandMux,
  type WorkflowHotInterruptController
} from '@fastgpt/service/core/workflow/interrupt/hotChannel';
import { WorkflowEpochSupersededError } from '@fastgpt/service/core/workflow/transport/epochAuthority';
import * as workflowRunStateMod from '@fastgpt/dal/redis/workflow/runState';
import { createInMemoryHotInterruptController } from './testUtils/inMemoryHotInterrupt';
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

describe('Parallel interactive workflow cold resume', () => {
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
    expect(suspend!.clientCard.status).toBe('pending');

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

describe('Parallel interactive workflow hot/cold dual-mode engine', () => {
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

    const earlyPushReady = Promise.withResolvers<void>();
    const formAResumedSignal = Promise.withResolvers<void>();
    const hot = await createInMemoryHotInterruptController();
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
          res &&
          typeof res === 'object' &&
          DispatchNodeResponseKeyEnum.interactive in res &&
          res[DispatchNodeResponseKeyEnum.interactive]
        );
        if (!hasInteractive && !slowFinished) {
          formAResumedBeforeSlowFinished = true;
          formAResumedSignal.resolve();
        }
        return res;
      });

    const sseEvents: Array<{ event: SseResponseEventEnum; data: unknown }> = [];
    try {
      const runPromise = runGraph({
        nodes: slowBranchNodes,
        edges: slowBranchEdges,
        overrides: {
          hotInterruptController: hot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            sseEvents.push(payload);
            if (payload.event === SseResponseEventEnum.interactive) {
              earlyPushReady.resolve();
            }
          })
        }
      });

      await Promise.all([slowBranchStarted.promise, earlyPushReady.promise]);

      const activeEntries = hot.listActive();
      expect(activeEntries).toHaveLength(1);
      expect(activeEntries[0].sourceNodeId).toBe('formA');
      expect(slowFinished).toBe(false);

      // Early SSE card already pushed before Slow Branch B completed!
      const earlyInteractive = sseEvents.filter(
        (evt) => evt.event === SseResponseEventEnum.interactive
      );
      expect(earlyInteractive).toHaveLength(1);
      expect(
        (earlyInteractive[0].data as { interactive?: { status?: string } })?.interactive?.status
      ).toBe('pending');

      // Submit Form A hot answer while Slow Branch B is STILL running
      const submitRes = hot.submitAnswers([
        { interruptId: activeEntries[0].interruptId, payload: { city: 'Shenzhen' } }
      ]);
      expect(submitRes).toEqual({
        status: 'accepted',
        acceptedInterruptIds: [activeEntries[0].interruptId]
      });

      // Deterministic event signal: Form A executes concurrently BEFORE Slow Branch B finishes
      await formAResumedSignal.promise;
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
          (evt.data as { interactive?: { status?: string } })?.interactive?.status === 'submitted'
      );
      expect(submittedSse).toHaveLength(1);
      expect(hot.isSealed()).toBe(true);
    } finally {
      toolParamsSpy.mockRestore();
      formInputSpy.mockRestore();
    }
  });

  it('catches a late hot answer arriving right at tryBeginClosing fence instead of dropping it into cold pause', async () => {
    const { nodes, edges } = makeDiamondInteractiveGraph();
    const hot = await createInMemoryHotInterruptController();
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
    expect(hot.isSealed()).toBe(true);
  });

  it('buffers a late sibling hot answer arriving while its parent container is executing and preserves sibling sub-interrupts', async () => {
    const startNode = graphNode({
      id: 'start',
      name: 'Start',
      type: FlowNodeTypeEnum.workflowStart,
      isEntry: true,
      outputs: [NodeOutputKeyEnum.userChatInput]
    });
    const containerNode = graphNode({
      id: 'container1',
      name: 'Container',
      type: FlowNodeTypeEnum.toolParams,
      outputs: ['done']
    });
    const slowSibling = graphNode({
      id: 'slowSibling',
      name: 'Slow Sibling',
      type: FlowNodeTypeEnum.toolParams,
      outputs: ['done']
    });
    const nodes = [startNode, containerNode, slowSibling];
    const edges = [
      graphEdge({ source: 'start', target: 'container1' }),
      graphEdge({ source: 'start', target: 'slowSibling' })
    ];

    const subInt1 = {
      interruptId: 'sub-int-1',
      scopePath: 'root/container1/child/s1',
      priority: 1 as const,
      rootEntryNodeId: 'container1',
      sourceNodeId: 's1',
      nodeName: 'Sub 1',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Sub 1', userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    };
    const subInt2 = {
      interruptId: 'sub-int-2',
      scopePath: 'root/container1/child/s2',
      priority: 1 as const,
      rootEntryNodeId: 'container1',
      sourceNodeId: 's2',
      nodeName: 'Sub 2',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Sub 2', userSelectOptions: [{ key: 'b', value: 'B' }] }
      }
    };

    const bothActive = Promise.withResolvers<void>();
    const containerSecondCallStarted = Promise.withResolvers<void>();
    const containerSecondCallRelease = Promise.withResolvers<void>();
    const slowStarted = Promise.withResolvers<void>();
    const slowRelease = Promise.withResolvers<void>();
    const registeredIds = new Set<string>();
    const hot = await createInMemoryHotInterruptController({
      onRegisterActive: (entry) => {
        registeredIds.add(entry.interruptId);
        if (registeredIds.has('sub-int-1') && registeredIds.has('sub-int-2')) {
          bothActive.resolve();
        }
      }
    });

    let containerCalls = 0;
    const seenInitialPendingIds: string[][] = [];
    const seenAnsweredIds: string[][] = [];
    const origToolParams = callbackMap[FlowNodeTypeEnum.toolParams];
    const spy = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.toolParams)
      .mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowSibling') {
          slowStarted.resolve();
          await slowRelease.promise;
          return origToolParams(props);
        }
        if (props.node.nodeId === 'container1') {
          containerCalls += 1;
          const ctx = getWorkflowContext().checkpointContext;
          if (containerCalls === 1) {
            return {
              [DispatchNodeResponseKeyEnum.interactive]: {
                type: 'suspended',
                pendingInterrupts: [subInt1, subInt2]
              }
            } satisfies DispatchNodeResultType<Record<string, never>>;
          }
          if (containerCalls === 2) {
            seenInitialPendingIds.push(
              ctx?.initialPendingInterrupts.map((e) => e.interruptId) ?? []
            );
            seenAnsweredIds.push(Array.from(ctx?.answeringInterrupts.keys() ?? []));
            containerSecondCallStarted.resolve();
            await containerSecondCallRelease.promise;
            // 模拟容器完成 sub-int-1 后返回仍待回答的 sub-int-2
            return {
              [DispatchNodeResponseKeyEnum.interactive]: {
                type: 'suspended',
                pendingInterrupts: [subInt2]
              }
            } satisfies DispatchNodeResultType<Record<string, never>>;
          }
          if (containerCalls === 3) {
            seenInitialPendingIds.push(
              ctx?.initialPendingInterrupts.map((e) => e.interruptId) ?? []
            );
            seenAnsweredIds.push(Array.from(ctx?.answeringInterrupts.keys() ?? []));
            return origToolParams(props);
          }
        }
        return origToolParams(props);
      });

    try {
      const runPromise = runGraph({
        nodes,
        edges,
        overrides: {
          hotInterruptController: hot.controller
        }
      });

      await Promise.all([slowStarted.promise, bothActive.promise]);

      // 先热提交 sub-int-1，唤醒 container1 执行第 2 次
      expect(hot.submitAnswers([{ interruptId: 'sub-int-1', payload: 'A' }]).status).toBe(
        'accepted'
      );
      await containerSecondCallStarted.promise;

      // 在 container1 第 2 次执行期间热提交兄弟 sub-int-2（应被缓冲而非静默丢弃！）
      expect(hot.submitAnswers([{ interruptId: 'sub-int-2', payload: 'B' }]).status).toBe(
        'accepted'
      );

      // 放行 container1 第 2 次与 slowSibling，验证 container1 立即被第 3 次拉起并消费 sub-int-2
      containerSecondCallRelease.resolve();
      slowRelease.resolve();
      const res = await runPromise;

      expect(containerCalls).toBe(3);
      expect(seenInitialPendingIds[0]).toContain('sub-int-2');
      // 多波次热唤醒必须裁剪前波已消费与同根旧快照，防止 sub-int-1 / sub-int-2 僵尸复活
      expect(seenInitialPendingIds[1]).toEqual([]);
      expect(seenAnsweredIds[1]).toEqual(['sub-int-2']);
      expect(res.result.workflowSuspendResult).toBeUndefined();
      expect(hot.isSealed()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('retries tryBeginClosing until CLOSING when has_pending_cmds yields an unmatched answer', async () => {
    const { nodes, edges } = makeDiamondInteractiveGraph();
    const hot = await createInMemoryHotInterruptController();
    let closeCalls = 0;

    const fencedController: WorkflowHotInterruptController = {
      ...hot.controller,
      get enabled() {
        return hot.controller.enabled;
      },
      async tryBeginClosing() {
        closeCalls += 1;
        if (closeCalls === 1) {
          return {
            status: 'has_pending_cmds',
            answers: [{ interruptId: 'unknown-stale-id', payload: 'ignored' }]
          };
        }
        return hot.controller.tryBeginClosing();
      }
    };

    await runGraph({
      nodes: structuredClone(nodes),
      edges: structuredClone(edges),
      overrides: {
        hotInterruptController: fencedController
      }
    });

    expect(closeCalls).toBe(2);
    expect(hot.isSealed()).toBe(true);
  });

  it('delivers DB durable inbox answers even when Redis doorbell fails, aborts on initActiveRun/seal error, and deduplicates lost acks', async () => {
    const carryover: PendingInterruptEntry = {
      interruptId: 'int-carry-1',
      scopePath: 'root/formA',
      priority: 1,
      rootEntryNodeId: 'formA',
      sourceNodeId: 'formA',
      prompt: {
        type: 'userSelect',
        params: { description: 'Pick', userSelectOptions: [{ key: 'k', value: 'V' }] }
      }
    };
    const baseMeta = {
      teamId: '65f000000000000000000001',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '65f000000000000000000002',
      chatId: 'chat-db-hot',
      aiChatItemDataId: 'ai-1'
    };
    const makeRepo = (overrides: Record<string, unknown> = {}) => ({
      findActiveRunByChat: vi.fn(async () => null),
      initActiveRun: vi.fn(async () => undefined),
      registerActiveRunInterrupt: vi.fn(async () => true),
      ackQueuedAnswers: vi.fn(async () => 0),
      trySealActiveRun: vi.fn(async () => ({ status: 'sealed' as const })),
      clearActiveRun: vi.fn(async () => undefined),
      ...overrides
    });
    const okMux = { subscribe: vi.fn(async () => vi.fn(async () => undefined)) };

    // 1) initActiveRun 失败（含应答丢失场景）：立刻按 runId 清理并向上抛出，绝不静默退化无控运行
    const initFailRepo = makeRepo({
      initActiveRun: vi.fn(async () => {
        throw new Error('initActiveRun timeout');
      })
    });
    await expect(
      createWorkflowHotInterruptController({
        ...baseMeta,
        runId: 'run-init-fail',
        initialActiveEntries: [carryover],
        checkpointRepo: initFailRepo,
        mux: okMux
      })
    ).rejects.toThrow('initActiveRun timeout');
    expect(initFailRepo.clearActiveRun).toHaveBeenCalledWith({
      sourceType: baseMeta.sourceType,
      sourceId: baseMeta.sourceId,
      chatId: baseMeta.chatId,
      runId: 'run-init-fail'
    });

    // 2) Redis Pub/Sub 订阅失败时 WorkflowCommandMux 保留本地兜底定时器，结合 DB Durable Inbox 仍 100% 交付答卷
    const fallbackMux = new WorkflowCommandMux({
      redis: {
        createDynamicChannelSubscriber: () => ({
          subscribe: vi.fn(async () => {
            throw new Error('redis pubsub down');
          }),
          unsubscribe: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined)
        })
      },
      fallbackPollIntervalMs: 15
    });
    try {
      const queued = new Map<string, WorkflowInterruptAnswerItem>();
      let ackFailsOnce = true;
      const durableRepo = makeRepo({
        registerActiveRunInterrupt: vi.fn(async ({ entry }: { entry: PendingInterruptEntry }) => {
          if (entry.sourceNodeId === 'formA') {
            queued.set(entry.interruptId, {
              interruptId: entry.interruptId,
              payload: { city: 'Shenzhen' }
            });
          }
          return true;
        }),
        findActiveRunByChat: vi.fn(async () => ({
          runId: 'run-redis-down',
          activeInterrupts: [],
          consumedInterruptIds: [],
          queuedAnswers: Array.from(queued.values()).map((item) => ({
            ...item,
            submittedAt: new Date()
          }))
        })),
        ackQueuedAnswers: vi.fn(async ({ interruptIds }: { interruptIds: readonly string[] }) => {
          if (ackFailsOnce) {
            ackFailsOnce = false;
            throw new Error('transient ack network error');
          }
          interruptIds.forEach((id) => queued.delete(id));
          return interruptIds.length;
        }),
        trySealActiveRun: vi.fn(async () =>
          queued.size > 0
            ? { status: 'has_pending_answers' as const, answers: Array.from(queued.values()) }
            : { status: 'sealed' as const }
        )
      });

      const controller = await createWorkflowHotInterruptController({
        ...baseMeta,
        runId: 'run-redis-down',
        checkpointRepo: durableRepo,
        mux: fallbackMux
      });
      const { nodes, edges } = makeDiamondInteractiveGraph();
      const { result } = await runGraph({
        nodes: structuredClone(nodes),
        edges: structuredClone(edges),
        overrides: { hotInterruptController: controller }
      });
      expect(result.hotAnsweredInterrupts).toHaveLength(1);
      expect(result.hotAnsweredInterrupts?.[0]?.payload).toEqual({ city: 'Shenzhen' });
      expect(result.workflowSuspendResult?.pendingInterrupts.map((i) => i.sourceNodeId)).toEqual([
        'selectB'
      ]);
      expect(queued.size).toBe(0);
      await controller!.cleanup();
      // 已封口后 cleanup 不重复调用 clearActiveRun
      expect(durableRepo.clearActiveRun).not.toHaveBeenCalled();
    } finally {
      await fallbackMux.close();
    }

    // 3) 收口期 DB trySealActiveRun 失败时通过 fatalError 显式中止，且 cleanup 按 runId 清理未封口 activeRun
    const sealFailRepo = makeRepo({
      trySealActiveRun: vi.fn(async () => {
        throw new Error('mongo seal unavailable');
      })
    });
    const sealFailController = await createWorkflowHotInterruptController({
      ...baseMeta,
      runId: 'run-seal-fail',
      checkpointRepo: sealFailRepo,
      mux: okMux
    });
    const { nodes, edges } = makeDiamondInteractiveGraph();
    await expect(
      runGraph({
        nodes: structuredClone(nodes),
        edges: structuredClone(edges),
        overrides: { hotInterruptController: sealFailController }
      })
    ).rejects.toThrow('mongo seal unavailable');
    await sealFailController!.cleanup();
    expect(sealFailRepo.clearActiveRun).toHaveBeenCalledWith({
      sourceType: baseMeta.sourceType,
      sourceId: baseMeta.sourceId,
      chatId: baseMeta.chatId,
      runId: 'run-seal-fail'
    });

    // 4) 未实现热中断可选方法的方言仓储（如 OceanBase 冷态模式）自动返回 undefined 并平稳走冷暂停
    const coldOnlyController = await createWorkflowHotInterruptController({
      ...baseMeta,
      runId: 'run-cold-dialect',
      checkpointRepo: {},
      mux: okMux
    });
    expect(coldOnlyController).toBeUndefined();
    const coldOnlyRun = await runGraph({
      nodes: structuredClone(nodes),
      edges: structuredClone(edges),
      overrides: { hotInterruptController: coldOnlyController }
    });
    expect(
      coldOnlyRun.result.workflowSuspendResult?.pendingInterrupts.map((i) => i.sourceNodeId).sort()
    ).toEqual(['formA', 'selectB']);
  });

  it('does not leak sibling query payload into a structured form branch missing its own payload', async () => {
    const { nodes, edges } = makeDiamondInteractiveGraph();
    const firstRun = await runGraph({
      nodes: structuredClone(nodes),
      edges: structuredClone(edges)
    });
    const suspend = firstRun.result.workflowSuspendResult!;
    const formInterrupt = suspend.pendingInterrupts.find((item) => item.sourceNodeId === 'formA')!;
    const selectInterrupt = suspend.pendingInterrupts.find(
      (item) => item.sourceNodeId === 'selectB'
    )!;

    // 即使绕过入口校验在运行时缺省 formA 的 payload，结构化续跑也严禁回读共享 query 中的 city 值
    const secondGraph = cloneFreshGraph(nodes, edges);
    await runGraph({
      ...secondGraph,
      overrides: {
        variableContext: firstRun.variableState,
        query: [{ text: { content: JSON.stringify({ city: 'leaked-from-query' }) } }],
        checkpointContext: createWorkflowCheckpointContext({
          checkpoint: {
            scopes: JSON.parse(JSON.stringify(suspend.scopes)),
            pendingInterrupts: JSON.parse(JSON.stringify(suspend.pendingInterrupts))
          },
          answeringInterrupts: [
            { entry: selectInterrupt, payload: 'Approve', isStructuredAnswer: true },
            { entry: formInterrupt, isStructuredAnswer: true }
          ]
        })
      }
    });

    const joinValues = graphValues(secondGraph.nodes.find((n) => n.nodeId === 'joinD')!);
    expect(joinValues.decisionOut).toBe('Approve');
    expect(joinValues.cityOut).not.toBe('leaked-from-query');

    // attachClientInteractiveCard 禁止陈旧 pending 卡覆盖已处于 submitted/expired 终态的同 interruptId 卡片
    const values: AIChatItemValueItemType[] = [
      {
        interactive: {
          type: 'userSelect',
          interruptId: 'int-terminal',
          status: 'submitted',
          params: {
            description: 'Pick',
            userSelectOptions: [{ key: 'a', value: 'Approve' }],
            userSelectedVal: 'Approve'
          }
        }
      }
    ];
    attachClientInteractiveCard(values, {
      type: 'userSelect',
      interruptId: 'int-terminal',
      status: 'pending',
      params: {
        description: 'Pick',
        userSelectOptions: [{ key: 'a', value: 'Approve' }]
      }
    });
    expect(values[0].interactive?.status).toBe('submitted');
  });

  it('preserves hot-resumed root and nested-container branches on paymentPause without premature submitted SSE or priority=0 early push, and clears preExecutePaymentNodeIds on recovery', async () => {
    const { nodes } = makeDiamondInteractiveGraph();
    const slowBranchNodes: RuntimeNodeItemType[] = [
      nodes[0],
      nodes[1],
      nodes[2],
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
          graphReference({ key: 'decisionOut', from: ['selectB', NodeOutputKeyEnum.selectResult] }),
          graphReference({ key: 'summaryOut', from: ['slowB', 'summary'] })
        ],
        outputs: ['cityOut', 'decisionOut', 'summaryOut']
      })
    ];
    const slowBranchEdges: RuntimeEdgeItemType[] = [
      graphEdge({ source: 'start', target: 'formA' }),
      graphEdge({ source: 'start', target: 'selectB' }),
      graphEdge({ source: 'start', target: 'slowB' }),
      graphEdge({ source: 'formA', target: 'joinD' }),
      graphEdge({ source: 'selectB', target: 'joinD' }),
      graphEdge({ source: 'slowB', target: 'joinD' })
    ];
    const resumeRun = (
      prev: Awaited<ReturnType<typeof runGraph>>,
      answeringInterrupts: AnsweringInterruptInput[]
    ) => {
      const suspend = prev.result.workflowSuspendResult!;
      const nextGraph = cloneFreshGraph(slowBranchNodes, slowBranchEdges);
      return runGraph({
        ...nextGraph,
        overrides: {
          variableContext: prev.variableState,
          checkpointContext: createWorkflowCheckpointContext({
            checkpoint: {
              scopes: JSON.parse(JSON.stringify(suspend.scopes)),
              pendingInterrupts: JSON.parse(JSON.stringify(suspend.pendingInterrupts))
            },
            answeringInterrupts
          })
        }
      }).then((res) => ({ ...res, nextGraph }));
    };
    const isSubmittedInteractiveEvent = (evt: { event: SseResponseEventEnum; data: unknown }) =>
      evt.event === SseResponseEventEnum.interactive &&
      typeof evt.data === 'object' &&
      evt.data !== null &&
      'interactive' in evt.data &&
      (evt.data as { interactive?: { status?: string } }).interactive?.status === 'submitted';

    const hot = await createInMemoryHotInterruptController();
    const earlyPushReady = Promise.withResolvers<void>();
    const slowBranchStarted = Promise.withResolvers<void>();
    const slowBranchRelease = Promise.withResolvers<void>();
    let failNextBalanceCheck = false;
    const balanceHit = Promise.withResolvers<void>();
    let earlyPushCount = 0;

    const origToolParams = callbackMap[FlowNodeTypeEnum.toolParams];
    const toolParamsSpy = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.toolParams)
      .mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowB') {
          slowBranchStarted.resolve();
          await slowBranchRelease.promise;
        }
        return origToolParams(props);
      });
    const pointsSpy = vi.spyOn(teamLimit, 'checkTeamAIPoints').mockImplementation(async () => {
      if (failNextBalanceCheck) {
        failNextBalanceCheck = false;
        balanceHit.resolve();
        throw TeamErrEnum.aiPointsNotEnough;
      }
    });

    const sseEvents: Array<{ event: SseResponseEventEnum; data: unknown }> = [];
    try {
      // 1. 双卡早推后热提交 formA 命中根层 checkTeamBlance 欠费：SSE 仅推支付卡、持久化保留支付卡 + 原 ID 兄弟卡 selectB（不暴露重签 formA'、0 虚假 submitted），充值续跑后完成 joinD
      const run1Promise = runGraph({
        nodes: structuredClone(slowBranchNodes),
        edges: structuredClone(slowBranchEdges),
        overrides: {
          hotInterruptController: hot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            sseEvents.push(payload);
            if (payload.event === SseResponseEventEnum.interactive) {
              earlyPushCount += 1;
              if (earlyPushCount >= 2) earlyPushReady.resolve();
            }
          })
        }
      });

      await Promise.all([slowBranchStarted.promise, earlyPushReady.promise]);
      const earlyFormEntry = hot.listActive().find((e) => e.sourceNodeId === 'formA')!;
      const earlySiblingEntry = hot.listActive().find((e) => e.sourceNodeId === 'selectB')!;
      expect(earlyFormEntry).toBeDefined();
      expect(earlySiblingEntry).toBeDefined();

      failNextBalanceCheck = true;
      hot.submitAnswers([
        { interruptId: earlyFormEntry.interruptId, payload: { city: 'Hangzhou' } }
      ]);
      await balanceHit.promise;
      slowBranchRelease.resolve();
      const run1 = await run1Promise;

      expect(run1.result.hotAnsweredInterrupts ?? []).toHaveLength(0);
      expect(
        run1.result.assistantResponses.some((item) => item.interactive?.status === 'submitted')
      ).toBe(false);
      expect(sseEvents.some(isSubmittedInteractiveEvent)).toBe(false);

      const suspend1 = run1.result.workflowSuspendResult!;
      const paymentEntry = suspend1.pendingInterrupts.find((e) => e.prompt.type === 'paymentPause');
      const resignedFormEntry = suspend1.pendingInterrupts.find(
        (e) => e.sourceNodeId === 'formA' && e.prompt.type === 'userInput'
      );
      const preservedSiblingEntry = suspend1.pendingInterrupts.find(
        (e) => e.sourceNodeId === 'selectB' && e.prompt.type === 'userSelect'
      );
      expect(paymentEntry?.priority).toBe(0);
      expect(resignedFormEntry?.interruptId).not.toBe(earlyFormEntry.interruptId);
      expect(preservedSiblingEntry?.interruptId).toBe(earlySiblingEntry.interruptId);

      // 挂起收口 SSE 仅推支付卡（不推重签 formA'、不重推 selectB）；持久化卡片含支付卡 + 原 ID selectB（不含重签 formA' 或旧 formA）
      const sseInteractiveIds = sseEvents
        .filter((e) => e.event === SseResponseEventEnum.interactive)
        .map(
          (e) => (e.data as { interactive?: { interruptId?: string } }).interactive?.interruptId
        );
      expect(sseInteractiveIds.slice(2)).toEqual([paymentEntry!.interruptId]);
      const persistedInteractiveIds = run1.result.assistantResponses
        .map((item) => item.interactive?.interruptId)
        .filter((id): id is string => Boolean(id));
      expect(persistedInteractiveIds).toEqual([
        paymentEntry!.interruptId,
        earlySiblingEntry.interruptId
      ]);

      const run2 = await resumeRun(run1, [{ entry: paymentEntry!, payload: '' }]);
      expect(
        run2.result.workflowSuspendResult?.pendingInterrupts.map((e) => e.interruptId)
      ).toEqual([resignedFormEntry!.interruptId, earlySiblingEntry.interruptId]);

      const run3 = await resumeRun(run2, [
        {
          entry: run2.result.workflowSuspendResult!.pendingInterrupts[0],
          payload: { city: 'Hangzhou' }
        },
        {
          entry: run2.result.workflowSuspendResult!.pendingInterrupts[1],
          payload: 'Approve'
        }
      ]);
      expect(run3.result.workflowSuspendResult).toBeUndefined();
      expect(graphValues(run3.nextGraph.nodes.find((n) => n.nodeId === 'joinD')!)).toEqual({
        cityOut: 'Hangzhou',
        decisionOut: 'Approve',
        summaryOut: 'branch-b-done'
      });

      // 2. 嵌套容器场景：根层 checkTeamBlance 通过但容器内部命中欠费 -> 绝不提前发 submitted SSE，且 priority=0 阻止早推子卡；
      //    同时验证同节点曾命中根欠费后在同 run 被热唤醒完成时，preExecutePaymentNodeIds 被清理不合成幽灵 paymentPause。
      const nestedHot = await createInMemoryHotInterruptController();
      const nestedSse: Array<{ event: SseResponseEventEnum; data: unknown }> = [];
      const nestedEarlyReady = Promise.withResolvers<void>();
      const siblingGate = Promise.withResolvers<void>();
      const siblingStarted = Promise.withResolvers<void>();
      let containerPhase = 0;

      const nestedNodes: RuntimeNodeItemType[] = [
        graphNode({
          id: 'start',
          name: 'Start',
          type: FlowNodeTypeEnum.workflowStart,
          isEntry: true,
          outputs: [NodeOutputKeyEnum.userChatInput]
        }),
        graphNode({
          id: 'containerA',
          name: 'Nested Container',
          type: FlowNodeTypeEnum.toolParams,
          outputs: []
        }),
        graphNode({
          id: 'slowSibling',
          name: 'Slow Sibling',
          type: FlowNodeTypeEnum.toolParams,
          outputs: []
        })
      ];
      const nestedEdges: RuntimeEdgeItemType[] = [
        graphEdge({ source: 'start', target: 'containerA' }),
        graphEdge({ source: 'start', target: 'slowSibling' })
      ];

      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowSibling') {
          siblingStarted.resolve();
          await siblingGate.promise;
          return origToolParams(props);
        }
        if (props.node.nodeId === 'containerA') {
          containerPhase += 1;
          if (containerPhase === 1) {
            return {
              [DispatchNodeResponseKeyEnum.interactive]: {
                type: 'suspended',
                pendingInterrupts: [
                  {
                    interruptId: 'nested-child-1',
                    scopePath: 'root/containerA/childForm',
                    priority: 1,
                    rootEntryNodeId: 'containerA',
                    sourceNodeId: 'childForm',
                    prompt: { type: 'userInput', params: { description: 'Nested', inputForm: [] } }
                  }
                ]
              }
            };
          }
          // 第 2 次进入（热唤醒）：根层 checkTeamBlance 已通过，但容器内部命中欠费未调用 consumeLeafInterrupt
          return {
            [DispatchNodeResponseKeyEnum.interactive]: {
              type: 'suspended',
              pendingInterrupts: [
                {
                  interruptId: 'nested-pay-0',
                  scopePath: 'root/containerA',
                  priority: 0,
                  rootEntryNodeId: 'containerA',
                  sourceNodeId: 'childForm',
                  prompt: { type: 'paymentPause', params: { description: 'no points' } }
                },
                {
                  interruptId: 'nested-child-1-resigned',
                  scopePath: 'root/containerA/childForm',
                  priority: 1,
                  rootEntryNodeId: 'containerA',
                  sourceNodeId: 'childForm',
                  prompt: { type: 'userInput', params: { description: 'Nested', inputForm: [] } }
                }
              ]
            }
          };
        }
        return origToolParams(props);
      });

      const nestedRunPromise = runGraph({
        nodes: structuredClone(nestedNodes),
        edges: structuredClone(nestedEdges),
        overrides: {
          hotInterruptController: nestedHot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            nestedSse.push(payload);
            if (payload.event === SseResponseEventEnum.interactive) nestedEarlyReady.resolve();
          })
        }
      });

      await Promise.all([siblingStarted.promise, nestedEarlyReady.promise]);
      nestedHot.submitAnswers([{ interruptId: 'nested-child-1', payload: { city: 'Suzhou' } }]);
      await vi.waitFor(() => expect(containerPhase).toBe(2));
      siblingGate.resolve();
      const nestedRun = await nestedRunPromise;

      // 嵌套容器未消费热答卷：0 条 submitted SSE、0 条 hotAnsweredInterrupts，且 priority=0 阻止早推子卡 nested-child-1-resigned
      expect(nestedRun.result.hotAnsweredInterrupts ?? []).toHaveLength(0);
      expect(nestedSse.some(isSubmittedInteractiveEvent)).toBe(false);
      expect(
        nestedSse.some((evt) => JSON.stringify(evt.data).includes('nested-child-1-resigned'))
      ).toBe(false);
      expect(nestedHot.listActive().some((e) => e.interruptId === 'nested-child-1-resigned')).toBe(
        false
      );
      expect(
        nestedRun.result.workflowSuspendResult?.pendingInterrupts.map((e) => e.interruptId)
      ).toEqual(['nested-pay-0', 'nested-child-1-resigned']);

      // 3. preExecutePaymentNodeIds 清理：容器首条热卡触发根欠费暂停后，同 run 内余额恢复并由另一条在途热卡唤醒完成时，不合成幽灵 paymentPause
      const cleanHot = await createInMemoryHotInterruptController();
      const cleanEarlyReady = Promise.withResolvers<void>();
      const cleanGate = Promise.withResolvers<void>();
      const cleanStarted = Promise.withResolvers<void>();
      const cleanBalanceHit = Promise.withResolvers<void>();
      let cleanPhase = 0;
      let cleanEarlyCount = 0;

      pointsSpy.mockImplementation(async () => {
        if (failNextBalanceCheck) {
          failNextBalanceCheck = false;
          cleanBalanceHit.resolve();
          throw TeamErrEnum.aiPointsNotEnough;
        }
      });
      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowSibling') {
          cleanStarted.resolve();
          await cleanGate.promise;
          return origToolParams(props);
        }
        if (props.node.nodeId === 'containerA') {
          cleanPhase += 1;
          if (cleanPhase === 1) {
            return {
              [DispatchNodeResponseKeyEnum.interactive]: {
                type: 'suspended',
                pendingInterrupts: [
                  {
                    interruptId: 'clean-c1',
                    scopePath: 'root/containerA/c1',
                    priority: 1,
                    rootEntryNodeId: 'containerA',
                    sourceNodeId: 'c1',
                    prompt: { type: 'userInput', params: { description: 'C1', inputForm: [] } }
                  },
                  {
                    interruptId: 'clean-c2',
                    scopePath: 'root/containerA/c2',
                    priority: 1,
                    rootEntryNodeId: 'containerA',
                    sourceNodeId: 'c2',
                    prompt: { type: 'userInput', params: { description: 'C2', inputForm: [] } }
                  }
                ]
              }
            };
          }
          return origToolParams(props);
        }
        return origToolParams(props);
      });

      const cleanRunPromise = runGraph({
        nodes: structuredClone(nestedNodes),
        edges: structuredClone(nestedEdges),
        overrides: {
          hotInterruptController: cleanHot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            if (payload.event === SseResponseEventEnum.interactive) {
              cleanEarlyCount += 1;
              if (cleanEarlyCount >= 2) cleanEarlyReady.resolve();
            }
          })
        }
      });

      await Promise.all([cleanStarted.promise, cleanEarlyReady.promise]);
      failNextBalanceCheck = true;
      cleanHot.submitAnswers([{ interruptId: 'clean-c1', payload: { a: '1' } }]);
      await cleanBalanceHit.promise;
      // 充值恢复后同 run 内提交另一张兄弟卡 clean-c2 唤醒 containerA 完成
      cleanHot.submitAnswers([{ interruptId: 'clean-c2', payload: { b: '2' } }]);
      await vi.waitFor(() => expect(cleanPhase).toBe(2));
      cleanGate.resolve();
      const cleanRun = await cleanRunPromise;
      expect(cleanRun.result.workflowSuspendResult).toBeUndefined();

      // 4. 嵌套禁流子上下文消费热答卷仍经根流发射 submitted SSE，且队列 closed 后迟到消费静默不发 SSE
      const subStreamHot = await createInMemoryHotInterruptController();
      const subStreamSse: Array<{ event: SseResponseEventEnum; data: unknown }> = [];
      const subEarlyReady = Promise.withResolvers<void>();
      const subStarted = Promise.withResolvers<void>();
      const subGate = Promise.withResolvers<void>();
      let subPhase = 0;
      let capturedCheckpointCtx: ReturnType<typeof getWorkflowContext>['checkpointContext'];

      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowSibling') {
          subStarted.resolve();
          await subGate.promise;
          return origToolParams(props);
        }
        if (props.node.nodeId === 'containerA') {
          subPhase += 1;
          const wfCtx = getWorkflowContext();
          if (subPhase === 1) {
            return {
              [DispatchNodeResponseKeyEnum.interactive]: {
                type: 'suspended',
                pendingInterrupts: [
                  {
                    interruptId: 'sub-muted-1',
                    scopePath: 'root/containerA/leaf1',
                    priority: 1,
                    rootEntryNodeId: 'containerA',
                    sourceNodeId: 'leaf1',
                    prompt: { type: 'userInput', params: { description: 'Muted', inputForm: [] } }
                  },
                  {
                    interruptId: 'sub-late-2',
                    scopePath: 'root/containerA/leaf2',
                    priority: 1,
                    rootEntryNodeId: 'containerA',
                    sourceNodeId: 'leaf2',
                    prompt: { type: 'userInput', params: { description: 'Late', inputForm: [] } }
                  }
                ]
              }
            };
          }
          capturedCheckpointCtx = wfCtx.checkpointContext;
          // 模拟子 Agent/禁流子流程覆写内层 ALS workflowStreamResponse = undefined 后消费 leaf1
          runWithContext({ ...wfCtx, workflowStreamResponse: undefined }, () => {
            wfCtx.checkpointContext?.forkScope('leaf1').consumeLeafInterrupt('userInput', 'leaf1');
          });
          return origToolParams(props);
        }
        return origToolParams(props);
      });

      let subEarlyCount = 0;
      const subRunPromise = runGraph({
        nodes: structuredClone(nestedNodes),
        edges: structuredClone(nestedEdges),
        overrides: {
          hotInterruptController: subStreamHot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            subStreamSse.push(payload);
            if (payload.event === SseResponseEventEnum.interactive) {
              subEarlyCount += 1;
              if (subEarlyCount >= 2) subEarlyReady.resolve();
            }
          })
        }
      });

      await Promise.all([subStarted.promise, subEarlyReady.promise]);
      subStreamHot.submitAnswers([
        { interruptId: 'sub-muted-1', payload: { k: 'v1' } },
        { interruptId: 'sub-late-2', payload: { k: 'v2' } }
      ]);
      await vi.waitFor(() => expect(subPhase).toBe(2));
      subGate.resolve();
      const subRun = await subRunPromise;

      expect(subStreamSse.filter(isSubmittedInteractiveEvent)).toHaveLength(1);
      expect(subRun.result.hotAnsweredInterrupts).toHaveLength(1);

      // 队列已 closed 后迟到调用 consumeLeafInterrupt 必须静默拦截，不再补发 SSE 或污染 hotAnsweredInterrupts
      capturedCheckpointCtx?.forkScope('leaf2').consumeLeafInterrupt('userInput', 'leaf2');
      expect(subStreamSse.filter(isSubmittedInteractiveEvent)).toHaveLength(1);
      expect(subRun.result.hotAnsweredInterrupts).toHaveLength(1);

      // 5. 同轮热唤醒合并 toolResponses 回填首波 tools[]（含 response 与 subAgentRef）且不残留 hideInUI 孤立项；
      //    冷恢复首波 tools[] 不在内存时，未匹配 toolResponses 原样透传交由 updateInteractiveChat 合并
      const toolHot = await createInMemoryHotInterruptController();
      const toolEarlyReady = Promise.withResolvers<void>();
      const toolSiblingStarted = Promise.withResolvers<void>();
      const toolSiblingGate = Promise.withResolvers<void>();
      let toolPhase = 0;

      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowSibling') {
          toolSiblingStarted.resolve();
          await toolSiblingGate.promise;
          return origToolParams(props);
        }
        if (props.node.nodeId === 'containerA') {
          toolPhase += 1;
          if (toolPhase === 1) {
            return {
              [DispatchNodeResponseKeyEnum.assistantResponses]: [
                {
                  tools: [
                    {
                      id: 'tc-hot-1',
                      toolName: 'SubAppTool',
                      toolAvatar: '',
                      functionName: 'subApp',
                      params: '{"q":"hi"}',
                      response: ''
                    }
                  ]
                }
              ],
              [DispatchNodeResponseKeyEnum.interactive]: {
                type: 'suspended',
                pendingInterrupts: [
                  {
                    interruptId: 'tool-hot-int-1',
                    scopePath: 'root/containerA/leaf',
                    priority: 1,
                    rootEntryNodeId: 'containerA',
                    sourceNodeId: 'leaf',
                    parentToolCallId: 'tc-hot-1',
                    prompt: { type: 'userInput', params: { description: 'Sub', inputForm: [] } }
                  }
                ]
              }
            };
          }
          getWorkflowContext()
            .checkpointContext?.forkScope('leaf')
            .consumeLeafInterrupt('userInput', 'leaf');
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: [
              {
                hideInUI: true,
                toolResponses: [
                  {
                    id: 'tc-hot-1',
                    response: 'sub-tool-finished',
                    subAgentRef: { childNodeId: 'sub-1', name: 'SubAgent', avatar: '' }
                  }
                ]
              },
              { text: { content: 'Agent final reply' } }
            ]
          };
        }
        return origToolParams(props);
      });

      const toolHotRunPromise = runGraph({
        nodes: structuredClone(nestedNodes),
        edges: structuredClone(nestedEdges),
        overrides: {
          hotInterruptController: toolHot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            if (payload.event === SseResponseEventEnum.interactive) toolEarlyReady.resolve();
          })
        }
      });
      await Promise.all([toolSiblingStarted.promise, toolEarlyReady.promise]);
      toolHot.submitAnswers([{ interruptId: 'tool-hot-int-1', payload: { ok: true } }]);
      await vi.waitFor(() => expect(toolPhase).toBe(2));
      toolSiblingGate.resolve();
      const toolHotRun = await toolHotRunPromise;

      const mergedToolEntry = toolHotRun.result.assistantResponses.find((v) =>
        v.tools?.some((t) => t.id === 'tc-hot-1')
      );
      expect(mergedToolEntry?.tools?.[0]).toMatchObject({
        id: 'tc-hot-1',
        response: 'sub-tool-finished',
        subAgentRef: { childNodeId: 'sub-1', name: 'SubAgent', avatar: '' }
      });
      expect(toolHotRun.result.assistantResponses.some((v) => v.toolResponses?.length)).toBe(false);
      expect(
        toolHotRun.result.assistantResponses.some((v) => v.text?.content === 'Agent final reply')
      ).toBe(true);

      // 冷恢复场景：首波 tools[] 不在当前内存，二波未匹配 toolResponses 原样保留
      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowSibling') {
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: [{ text: { content: 'sibling-ok' } }]
          };
        }
        if (props.node.nodeId === 'containerA') {
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: [
              {
                hideInUI: true,
                toolResponses: [{ id: 'tc-cold-only', response: 'cold-tool-result' }]
              }
            ]
          };
        }
        return origToolParams(props);
      });
      const coldToolRun = await runGraph({
        nodes: structuredClone(nestedNodes),
        edges: structuredClone(nestedEdges)
      });
      expect(
        coldToolRun.result.assistantResponses.some((v) =>
          v.toolResponses?.some((r) => r.id === 'tc-cold-only' && r.response === 'cold-tool-result')
        )
      ).toBe(true);

      // 跨节点新步 tools[] 复用 call_0 时直接追加，绝不覆盖已完成兄弟工具
      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'slowSibling') {
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: [
              {
                tools: [
                  {
                    id: 'call_0',
                    toolName: 'Weather',
                    toolAvatar: '',
                    functionName: 'weather',
                    params: '{}',
                    response: 'Sunny'
                  }
                ]
              }
            ]
          };
        }
        if (props.node.nodeId === 'containerA') {
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: [
              {
                tools: [
                  {
                    id: 'call_0',
                    toolName: 'Stock',
                    toolAvatar: '',
                    functionName: 'stock',
                    params: '{}',
                    response: '$200'
                  }
                ]
              }
            ]
          };
        }
        return origToolParams(props);
      });
      const reusedCallIdRun = await runGraph({
        nodes: structuredClone(nestedNodes),
        edges: structuredClone(nestedEdges)
      });
      const call0Tools = reusedCallIdRun.result.assistantResponses
        .flatMap((v) => v.tools ?? [])
        .filter((t) => t.id === 'call_0')
        .map((t) => ({ name: t.functionName, response: t.response }))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(call0Tools).toEqual([
        { name: 'stock', response: '$200' },
        { name: 'weather', response: 'Sunny' }
      ]);
    } finally {
      toolParamsSpy.mockRestore();
      pointsSpy.mockRestore();
    }
  });

  it('preserves ownership on parallel call_0 out-of-order hot resume, dual agentAsk(call_0), and legacy carryover shell priority', async () => {
    const origToolParams = callbackMap[FlowNodeTypeEnum.toolParams];
    const toolParamsSpy = vi.spyOn(callbackMap, FlowNodeTypeEnum.toolParams);
    const baseNodes: RuntimeNodeItemType[] = [
      graphNode({
        id: 'start',
        name: 'Start',
        type: FlowNodeTypeEnum.workflowStart,
        isEntry: true,
        outputs: [NodeOutputKeyEnum.userChatInput]
      }),
      graphNode({
        id: 'branchA',
        name: 'Branch A',
        type: FlowNodeTypeEnum.toolParams,
        outputs: []
      }),
      graphNode({ id: 'branchB', name: 'Branch B', type: FlowNodeTypeEnum.toolParams, outputs: [] })
    ];
    const baseEdges: RuntimeEdgeItemType[] = [
      graphEdge({ source: 'start', target: 'branchA' }),
      graphEdge({ source: 'start', target: 'branchB' })
    ];

    try {
      // 1. 并行双 Agent 复用 call_0 + 乱序 [B, A] 热恢复：按 modelResponseId 精确回填
      const dualHot = await createInMemoryHotInterruptController();
      const holdGate = Promise.withResolvers<void>();
      const bothEarlyEmitted = Promise.withResolvers<void>();
      const emittedDualIds = new Set<string>();
      const branches = {
        branchA: {
          phase: 0,
          respId: 'resp-hot-a',
          intId: 'dual-int-a',
          label: 'A',
          result: 'result-from-A',
          ref: {
            subSessionId: '68ad85a7463006c963799b01',
            runSeq: 1,
            status: 'completed' as const
          },
          resumed: Promise.withResolvers<void>()
        },
        branchB: {
          phase: 0,
          respId: 'resp-hot-b',
          intId: 'dual-int-b',
          label: 'B',
          result: 'result-from-B',
          ref: {
            subSessionId: '68ad85a7463006c963799b02',
            runSeq: 1,
            status: 'completed' as const
          },
          resumed: Promise.withResolvers<void>()
        }
      };

      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'holdNode') {
          await holdGate.promise;
          return { [DispatchNodeResponseKeyEnum.assistantResponses]: [] };
        }
        const cfg = branches[props.node.nodeId as keyof typeof branches];
        if (!cfg) return origToolParams(props);
        cfg.phase += 1;
        const collector = createAgentLoopCoreAssistantEventCollector();
        const toolCall = {
          id: 'call_0',
          type: 'function' as const,
          function: { name: 'sub_tool', arguments: JSON.stringify({ branch: cfg.label }) }
        };
        if (cfg.phase === 1) {
          collector.emitEvent({
            type: 'llm_request_end',
            responseId: cfg.respId,
            requestId: `req-${cfg.respId}`,
            requestIndex: 1,
            modelName: 'Model',
            finishReason: 'tool_calls',
            toolCalls: [toolCall],
            seconds: 0
          });
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: collector.assistantResponses,
            [DispatchNodeResponseKeyEnum.interactive]: {
              type: 'suspended',
              pendingInterrupts: [
                {
                  interruptId: cfg.intId,
                  scopePath: `root/${props.node.nodeId}/leaf`,
                  priority: 1,
                  rootEntryNodeId: props.node.nodeId,
                  sourceNodeId: 'leaf',
                  parentToolCallId: 'call_0',
                  prompt: { type: 'userInput', params: { description: cfg.label, inputForm: [] } }
                }
              ]
            }
          };
        }
        getWorkflowContext()
          .checkpointContext?.forkScope('leaf')
          .consumeLeafInterrupt('userInput', 'leaf');
        collector.emitEvent({
          type: 'tool_run_end',
          resumed: true,
          modelResponseId: cfg.respId,
          call: toolCall,
          response: cfg.result,
          subAgentRef: cfg.ref,
          seconds: 0
        });
        cfg.resumed.resolve();
        return { [DispatchNodeResponseKeyEnum.assistantResponses]: collector.assistantResponses };
      });

      const dualHotPromise = runGraph({
        nodes: [
          ...structuredClone(baseNodes),
          graphNode({
            id: 'holdNode',
            name: 'Hold',
            type: FlowNodeTypeEnum.toolParams,
            outputs: []
          })
        ],
        edges: [...structuredClone(baseEdges), graphEdge({ source: 'start', target: 'holdNode' })],
        overrides: {
          hotInterruptController: dualHot.controller,
          workflowStreamResponse: vi.fn((payload) => {
            if (payload.event !== SseResponseEventEnum.interactive) return;
            const id =
              typeof payload.data === 'object' &&
              payload.data !== null &&
              'interactive' in payload.data
                ? (payload.data as { interactive?: { interruptId?: string } }).interactive
                    ?.interruptId
                : undefined;
            if (id) emittedDualIds.add(id);
            if (emittedDualIds.has('dual-int-a') && emittedDualIds.has('dual-int-b')) {
              bothEarlyEmitted.resolve();
            }
          })
        }
      });
      await bothEarlyEmitted.promise;
      dualHot.submitAnswers([{ interruptId: 'dual-int-b', payload: { ok: 'B' } }]);
      await branches.branchB.resumed.promise;
      dualHot.submitAnswers([{ interruptId: 'dual-int-a', payload: { ok: 'A' } }]);
      await branches.branchA.resumed.promise;
      holdGate.resolve();
      const dualHotRun = await dualHotPromise;

      expect(
        dualHotRun.result.assistantResponses.find((v) => v.modelResponseId === 'resp-hot-a')
          ?.tools?.[0]
      ).toMatchObject({
        id: 'call_0',
        response: 'result-from-A',
        subAgentRef: branches.branchA.ref
      });
      expect(
        dualHotRun.result.assistantResponses.find((v) => v.modelResponseId === 'resp-hot-b')
          ?.tools?.[0]
      ).toMatchObject({
        id: 'call_0',
        response: 'result-from-B',
        subAgentRef: branches.branchB.ref
      });

      // 2. 并行双直调 agentAsk(call_0) 保留各自 modelResponseId，且无 parentModelResponseId 的旧卡不抢占新卡壳
      const mkAskArgs = (question: string) =>
        JSON.stringify({
          reason: question,
          blockerType: 'user_choice',
          questions: [
            {
              question,
              options: [
                { summary: 'Y', value: 'yes' },
                { summary: 'N', value: 'no' }
              ]
            }
          ]
        });
      const emitAsk = (respId: string, question: string) => {
        const askArgs = mkAskArgs(question);
        const askPrompt = {
          type: 'agentAsk' as const,
          params: { toolCallId: 'call_0', arguments: askArgs }
        };
        const askCall = {
          id: 'call_0',
          type: 'function' as const,
          function: { name: 'ask_user', arguments: askArgs }
        };
        const collector = createAgentLoopCoreAssistantEventCollector();
        collector.emitEvent({
          type: 'llm_request_end',
          responseId: respId,
          requestId: `req-${respId}`,
          requestIndex: 1,
          modelName: 'Model',
          finishReason: 'tool_calls',
          toolCalls: [askCall],
          seconds: 0
        });
        collector.emitEvent({ type: 'tool_interactive', call: askCall, interactive: askPrompt });
        return { askPrompt, assistantResponses: collector.assistantResponses };
      };

      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId !== 'branchA' && props.node.nodeId !== 'branchB') {
          return origToolParams(props);
        }
        const isA = props.node.nodeId === 'branchA';
        const respId = isA ? 'resp-ask-a' : 'resp-ask-b';
        const { askPrompt, assistantResponses } = emitAsk(
          respId,
          isA ? 'Confirm A?' : 'Confirm B?'
        );
        return {
          [DispatchNodeResponseKeyEnum.assistantResponses]: assistantResponses,
          [DispatchNodeResponseKeyEnum.interactive]: {
            type: 'suspended',
            pendingInterrupts: [
              {
                interruptId: isA ? 'formal-ask-a' : 'formal-ask-b',
                scopePath: `root/${props.node.nodeId}`,
                priority: 1,
                rootEntryNodeId: props.node.nodeId,
                sourceNodeId: props.node.nodeId,
                parentModelResponseId: respId,
                prompt: askPrompt
              }
            ]
          }
        };
      });
      const dualAskRun = await runGraph({
        nodes: structuredClone(baseNodes),
        edges: structuredClone(baseEdges)
      });
      expect(
        dualAskRun.result.assistantResponses.find((v) => v.modelResponseId === 'resp-ask-a')
          ?.interactive
      ).toMatchObject({
        type: 'agentAsk',
        interruptId: 'formal-ask-a',
        parentModelResponseId: 'resp-ask-a',
        status: 'pending'
      });
      expect(
        dualAskRun.result.assistantResponses.find((v) => v.modelResponseId === 'resp-ask-b')
          ?.interactive
      ).toMatchObject({
        type: 'agentAsk',
        interruptId: 'formal-ask-b',
        parentModelResponseId: 'resp-ask-b',
        status: 'pending'
      });
      const [publicAi] = stripInternalInteractiveFields([
        { obj: ChatRoleEnum.AI, value: dualAskRun.result.assistantResponses }
      ]);
      expect(JSON.stringify(publicAi)).not.toContain('parentModelResponseId');

      // 3. 滚动升级旧卡（无 parentModelResponseId）排在队列前列时，新卡仍优先独占其 resp-fresh 壳，旧卡独立追加
      toolParamsSpy.mockImplementation(async (props) => {
        if (props.node.nodeId === 'branchA') {
          const legacyPrompt = {
            type: 'agentAsk' as const,
            params: { toolCallId: 'call_0', arguments: mkAskArgs('Legacy A?') }
          };
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: [],
            [DispatchNodeResponseKeyEnum.interactive]: {
              type: 'suspended',
              pendingInterrupts: [
                {
                  interruptId: 'legacy-carryover-ask',
                  scopePath: 'root/branchA',
                  priority: 1,
                  rootEntryNodeId: 'branchA',
                  sourceNodeId: 'branchA',
                  prompt: legacyPrompt
                }
              ]
            }
          };
        }
        if (props.node.nodeId === 'branchB') {
          const { askPrompt, assistantResponses } = emitAsk('resp-fresh-b', 'Fresh B?');
          return {
            [DispatchNodeResponseKeyEnum.assistantResponses]: assistantResponses,
            [DispatchNodeResponseKeyEnum.interactive]: {
              type: 'suspended',
              pendingInterrupts: [
                {
                  interruptId: 'fresh-ask-b',
                  scopePath: 'root/branchB',
                  priority: 1,
                  rootEntryNodeId: 'branchB',
                  sourceNodeId: 'branchB',
                  parentModelResponseId: 'resp-fresh-b',
                  prompt: askPrompt
                }
              ]
            }
          };
        }
        return origToolParams(props);
      });
      const mixedRun = await runGraph({
        nodes: structuredClone(baseNodes),
        edges: structuredClone(baseEdges)
      });
      expect(
        mixedRun.result.assistantResponses.find((v) => v.modelResponseId === 'resp-fresh-b')
          ?.interactive?.interruptId
      ).toBe('fresh-ask-b');
      expect(
        mixedRun.result.assistantResponses.some(
          (v) => !v.modelResponseId && v.interactive?.interruptId === 'legacy-carryover-ask'
        )
      ).toBe(true);
    } finally {
      toolParamsSpy.mockRestore();
    }
  });

  it('serializes 12-way concurrent early-push interrupt registrations without CAS drops and delegates activeRun cleanup to workerRunner on stop', async () => {
    let activeWriters = 0;
    let maxConcurrentWriters = 0;
    const registeredIds: string[] = [];

    const writeOrder: string[] = [];
    const markNonReplaySpy = vi.fn(async () => {
      writeOrder.push('markNonReplayable');
      return 'ok' as const;
    });
    const fakeRepo = {
      findActiveRunByChat: vi.fn(async () => null),
      initActiveRun: vi.fn(async () => undefined),
      registerActiveRunInterrupt: vi.fn(async ({ entry }: { entry: PendingInterruptEntry }) => {
        if (writeOrder.length < 2) writeOrder.push('registerActiveRunInterrupt');
        activeWriters += 1;
        maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters);
        await new Promise((r) => setTimeout(r, 2));
        registeredIds.push(entry.interruptId);
        activeWriters -= 1;
        return true;
      }),
      ackQueuedAnswers: vi.fn(async () => 0),
      trySealActiveRun: vi.fn(async () => ({ status: 'sealed' as const })),
      clearActiveRun: vi.fn(async () => undefined)
    };
    const fakeMux = {
      subscribe: vi.fn(async () => async () => undefined)
    };

    const controller = (await createWorkflowHotInterruptController({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      chatId: 'chat-12-way',
      teamId: '507f1f77bcf86cd799439012',
      runId: 'run-12-way',
      aiChatItemDataId: 'ai-12-way',
      checkpointRepo: fakeRepo,
      mux: fakeMux,
      markRunNonReplayable: markNonReplaySpy
    }))!;
    expect(controller).toBeDefined();
    expect(controller.hasTouchedActiveRun()).toBe(false);
    expect(markNonReplaySpy).not.toHaveBeenCalled();

    const entries = Array.from({ length: 12 }, (_, idx) => ({
      interruptId: `int-fanout-${idx}`,
      scopePath: `root/node-${idx}`,
      priority: 1 as const,
      rootEntryNodeId: `node-${idx}`,
      sourceNodeId: `node-${idx}`,
      prompt: {
        type: 'userSelect' as const,
        params: { description: `Pick ${idx}`, userSelectOptions: [{ key: 'y', value: 'Yes' }] }
      }
    }));

    const results = await Promise.all(
      entries.map((entry) => controller.registerActiveInterrupt(entry))
    );
    expect(results.every(Boolean)).toBe(true);
    expect(maxConcurrentWriters).toBe(1);
    expect(registeredIds).toHaveLength(12);
    expect(controller.hasTouchedActiveRun()).toBe(true);
    expect(markNonReplaySpy).toHaveBeenCalledTimes(1);
    expect(writeOrder).toEqual(['markNonReplayable', 'registerActiveRunInterrupt']);

    // 停流/取消中断时，queue.finally 仅停本地 Pub/Sub 监听，绝不直接清 DB activeRun（由 workerRunner 获终态权后统一清理）
    const stopListeningSpy = vi.spyOn(controller, 'stopListening');
    const cleanupSpy = vi.spyOn(controller, 'cleanup');
    const stopController = new AbortController();
    stopController.abort();
    const stopGraph = makeDiamondInteractiveGraph();
    await runGraph({
      nodes: structuredClone(stopGraph.nodes),
      edges: structuredClone(stopGraph.edges),
      overrides: {
        hotInterruptController: controller,
        stopSignal: stopController.signal
      }
    });
    expect(stopListeningSpy).toHaveBeenCalled();
    expect(cleanupSpy).not.toHaveBeenCalled();
    expect(fakeRepo.clearActiveRun).not.toHaveBeenCalled();

    // #5a 瞬态失败重试与 registerChain 栅栏：首次 clearActiveRun 失败不置 sealed=true，二次 cleanup() 仍重试并成功后幂等；
    // cleanup()/tryBeginClosing() 调 DB 前等待在途 registerActiveInterrupt 完成。
    const regStarted = Promise.withResolvers<void>();
    const regRelease = Promise.withResolvers<void>();
    const retryEvents: string[] = [];
    let clearAttempts = 0;
    const retryRepo = {
      findActiveRunByChat: vi.fn(async () => null),
      initActiveRun: vi.fn(async () => undefined),
      registerActiveRunInterrupt: vi.fn(async () => {
        retryEvents.push('register:start');
        regStarted.resolve();
        await regRelease.promise;
        retryEvents.push('register:end');
        return true;
      }),
      ackQueuedAnswers: vi.fn(async () => 0),
      trySealActiveRun: vi.fn(async () => ({ status: 'sealed' as const })),
      clearActiveRun: vi.fn(async () => {
        clearAttempts += 1;
        retryEvents.push(`clear:${clearAttempts}`);
        if (clearAttempts === 1) {
          throw new Error('transient DB timeout');
        }
      })
    };
    const retryController = (await createWorkflowHotInterruptController({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      chatId: 'chat-cleanup-retry',
      teamId: '507f1f77bcf86cd799439012',
      runId: 'run-cleanup-retry',
      aiChatItemDataId: 'ai-cleanup-retry',
      checkpointRepo: retryRepo,
      mux: fakeMux
    }))!;
    const inFlightReg = retryController.registerActiveInterrupt(entries[0]);
    await regStarted.promise;
    const firstCleanup = retryController.cleanup();
    await Promise.resolve();
    expect(retryRepo.clearActiveRun).not.toHaveBeenCalled();
    regRelease.resolve();
    await Promise.all([inFlightReg, firstCleanup]);
    expect(retryEvents).toEqual(['register:start', 'register:end', 'clear:1']);

    await retryController.cleanup();
    await retryController.cleanup();
    expect(retryRepo.clearActiveRun).toHaveBeenCalledTimes(2);
    expect(retryEvents).toEqual(['register:start', 'register:end', 'clear:1', 'clear:2']);

    // #6b: prepareChatRound 在本轮执行前把尾条 AI 的 query 卡片翻转为 submitted 时，
    // removeUnfinishedInteractiveHistories 仍完整裁掉这条刚恢复的交互链，防止污染下游 Agent C。
    const priorHistory: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'prior turn' } }] },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'prior answer' } }] }
    ];
    const submittedQueryChain: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'start dual ask' } }] },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'agentAsk',
              interruptId: 'int-ask-tail',
              status: 'submitted',
              params: {
                toolCallId: 'call_0',
                arguments: JSON.stringify({
                  reason: 'Confirm',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'Choose?',
                      options: [
                        { value: 'A', summary: 'A' },
                        { value: 'B', summary: 'B' }
                      ]
                    }
                  ]
                })
              }
            }
          }
        ]
      }
    ];
    expect(removeUnfinishedInteractiveHistories([...priorHistory, ...submittedQueryChain])).toEqual(
      priorHistory
    );
  });

  it('ignores probe frames, resubscribes after initial failure, and fails closed on non-positive probes', async () => {
    let deliver: ((m: string) => void) | undefined;
    let reconnect: (() => void) | undefined;
    let releaseLate!: () => void;
    const unsubscribe = vi.fn(async (_ch: RedisLogicalKey) => undefined);
    let msgCb: ((e: { channel: RedisLogicalKey; message: string }) => void) | undefined;
    const bindCh = async (ch: RedisLogicalKey) => {
      deliver = (message) => void msgCb?.({ channel: ch, message });
    };
    const subscribe = vi
      .fn(bindCh)
      .mockRejectedValueOnce(new Error('blip-1'))
      .mockImplementationOnce(bindCh)
      .mockRejectedValueOnce(new Error('blip-2'))
      .mockImplementationOnce(() => new Promise<void>((r) => (releaseLate = r)));
    const mux = new WorkflowCommandMux({
      redis: {
        createDynamicChannelSubscriber: ({ onMessage, onReconnect }) => {
          msgCb = (e) => void onMessage(e);
          reconnect = () => void onReconnect?.();
          return { subscribe, unsubscribe, close: vi.fn(async () => undefined) };
        }
      },
      fallbackPollIntervalMs: 0
    });
    const onWake = vi.fn();
    try {
      await mux.subscribe('run-probe-1', onWake);
      reconnect?.();
      await Promise.resolve();
      reconnect?.();
      onWake.mockClear();
      deliver?.('probe');
      const probeCalls = onWake.mock.calls.length;
      deliver?.('wake');
      expect([subscribe.mock.calls.length, probeCalls, onWake.mock.calls.length]).toEqual([
        2, 0, 1
      ]);

      const unsubLate = await mux.subscribe('run-late', vi.fn());
      reconnect?.();
      await unsubLate();
      unsubscribe.mockClear();
      releaseLate();
      await Promise.resolve();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      await mux.close();
    }
    const mkPub = () => vi.fn<() => Promise<number>>();
    const probe = async (publish: ReturnType<typeof mkPub>) => [
      await probeWorkflowCommandSubscribers({
        runId: 'run-probe-1',
        redis: { publish },
        retryDelayMs: 0
      }),
      publish.mock.calls.length
    ];
    expect(
      await Promise.all([
        probe(mkPub().mockResolvedValue(1)),
        probe(mkPub().mockResolvedValueOnce(0).mockResolvedValueOnce(1)),
        probe(mkPub().mockResolvedValue(0)),
        probe(mkPub().mockRejectedValue(new Error('down'))),
        probe(mkPub().mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('down')))
      ])
    ).toEqual([
      [true, 1],
      [true, 2],
      [false, 2],
      [false, 2],
      [false, 2]
    ]);
    const spies = [
      vi.spyOn(redisConnection, 'getConfiguredStreamRedisRuntime').mockReturnValue(undefined),
      vi.spyOn(redisRuntime, 'getConfiguredRedisRuntime').mockReturnValue(undefined),
      vi.spyOn(streamRedisCacheAdapter, 'publish')
    ] as const;
    try {
      expect(await probeWorkflowCommandSubscribers({ runId: 'run-probe-1', retryDelayMs: 0 })).toBe(
        false
      );
      expect([spies[1].mock.calls.length, spies[2].mock.calls.length]).toEqual([2, 0]);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it('fails closed on nonReplayable conflict/missing/error: throws WorkflowEpochSupersededError only on conflict, preserves ordinary errors for missing/Redis failure, and skips Redis when ownsRunState=false', async () => {
    const fakeMux = {
      subscribe: vi.fn(async () => async () => undefined)
    };
    const makeEntry = (interruptId: string): PendingInterruptEntry => ({
      interruptId,
      scopePath: 'root/a',
      priority: 1,
      rootEntryNodeId: 'a',
      sourceNodeId: 'a',
      prompt: {
        type: 'userSelect',
        params: { description: 'Pick', userSelectOptions: [{ key: 'y', value: 'Yes' }] }
      }
    });
    const makeRepo = () => ({
      findActiveRunByChat: vi.fn(async () => null),
      initActiveRun: vi.fn(async () => undefined),
      registerActiveRunInterrupt: vi.fn(async () => true),
      ackQueuedAnswers: vi.fn(async () => 0),
      trySealActiveRun: vi.fn(async () => ({ status: 'sealed' as const })),
      clearActiveRun: vi.fn(async () => undefined)
    });

    // 1a. initActiveRun 阶段 markNonReplayable 返回 conflict：抛 WorkflowEpochSupersededError，0 DB 写、0 clearActiveRun
    const conflictRepo = makeRepo();
    const conflictMark = vi.fn(async () => 'conflict' as const);
    await expect(
      createWorkflowHotInterruptController({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011',
        chatId: 'chat-fail-closed-init',
        teamId: '507f1f77bcf86cd799439012',
        runId: 'run-fail-closed-init',
        epoch: 1,
        ownsRunState: true,
        aiChatItemDataId: 'ai-fail-closed-init',
        initialActiveEntries: [makeEntry('int-init-1')],
        checkpointRepo: conflictRepo,
        mux: fakeMux,
        markRunNonReplayable: conflictMark
      })
    ).rejects.toBeInstanceOf(WorkflowEpochSupersededError);
    expect(conflictMark).toHaveBeenCalledWith('run-fail-closed-init', 1);
    expect(conflictRepo.initActiveRun).not.toHaveBeenCalled();
    expect(conflictRepo.clearActiveRun).not.toHaveBeenCalled();

    // 1b. initActiveRun 阶段 markNonReplayable 返回 missing 或 Redis 瞬态报错：0 DB 写，但严禁误抛 WorkflowEpochSupersededError
    for (const [label, markFn, expectedMsg] of [
      ['missing', vi.fn(async () => 'missing' as const), 'Workflow run state missing'],
      [
        'redis-err',
        vi.fn(async () => {
          throw new Error('redis ETIMEDOUT');
        }),
        'redis ETIMEDOUT'
      ]
    ] as const) {
      const repo = makeRepo();
      const caught = await createWorkflowHotInterruptController({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011',
        chatId: `chat-fail-${label}`,
        teamId: '507f1f77bcf86cd799439012',
        runId: `run-fail-${label}`,
        epoch: 1,
        ownsRunState: true,
        aiChatItemDataId: `ai-fail-${label}`,
        initialActiveEntries: [makeEntry('int-init-1')],
        checkpointRepo: repo,
        mux: fakeMux,
        markRunNonReplayable: markFn
      }).catch((err: unknown) => err);
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(WorkflowEpochSupersededError);
      expect((caught as Error).message).toContain(expectedMsg);
      expect(repo.initActiveRun).not.toHaveBeenCalled();
      expect(repo.clearActiveRun).not.toHaveBeenCalled();
    }

    // 2. registerActiveInterrupt 在 WorkflowQueue.run() 内被失权拦截：不吞错、不写 DB、不调 trySealActiveRun / clearActiveRun
    const regRepo = makeRepo();
    const staleMark = vi.fn(async () => 'conflict' as const);
    const staleController = (await createWorkflowHotInterruptController({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      chatId: 'chat-fail-closed-reg',
      teamId: '507f1f77bcf86cd799439012',
      runId: 'run-fail-closed-reg',
      epoch: 1,
      ownsRunState: true,
      aiChatItemDataId: 'ai-fail-closed-reg',
      checkpointRepo: regRepo,
      mux: fakeMux,
      markRunNonReplayable: staleMark
    }))!;
    const sealSpy = vi.spyOn(staleController, 'tryBeginClosing');
    const diamond = makeDiamondInteractiveGraph();
    await expect(
      runGraph({
        nodes: structuredClone(diamond.nodes),
        edges: structuredClone(diamond.edges),
        overrides: { hotInterruptController: staleController }
      })
    ).rejects.toBeInstanceOf(WorkflowEpochSupersededError);
    expect(staleMark).toHaveBeenCalledWith('run-fail-closed-reg', 1);
    expect(staleController.hasTouchedActiveRun()).toBe(false);
    expect(regRepo.registerActiveRunInterrupt).not.toHaveBeenCalled();
    expect(regRepo.trySealActiveRun).not.toHaveBeenCalled();
    expect(regRepo.clearActiveRun).not.toHaveBeenCalled();
    expect(sealSpy).not.toHaveBeenCalled();

    // 2b. 子节点/嵌套容器内抛出的 WorkflowEpochSupersededError 也必须被 isFatalRethrowError 原样上抛，严禁转为节点错误并进入 tryBeginClosing
    const nestedToolSpy = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.toolParams)
      .mockRejectedValueOnce(new WorkflowEpochSupersededError('run-nested-superseded', 1));
    const nestedSealSpy = vi.fn(async () => ({ status: 'closing' as const }));
    try {
      await expect(
        runGraph({
          nodes: [
            graphNode({
              id: 'start',
              name: 'Start',
              type: FlowNodeTypeEnum.workflowStart,
              isEntry: true,
              outputs: [NodeOutputKeyEnum.userChatInput]
            }),
            graphNode({
              id: 'nestedNode',
              name: 'Nested',
              type: FlowNodeTypeEnum.toolParams,
              outputs: []
            })
          ],
          edges: [graphEdge({ source: 'start', target: 'nestedNode' })],
          overrides: {
            hotInterruptController: {
              ...staleController,
              tryBeginClosing: nestedSealSpy
            }
          }
        })
      ).rejects.toBeInstanceOf(WorkflowEpochSupersededError);
      expect(nestedSealSpy).not.toHaveBeenCalled();
    } finally {
      nestedToolSpy.mockRestore();
    }

    // 3. ownsRunState=false（本地 fallback 无 wf:run 键）：跳过 Redis 标位但仍置 touchedActiveRun=true 并正常注册
    const redisMarkSpy = vi.spyOn(workflowRunStateMod, 'markWorkflowRunNonReplayable');
    try {
      const localRepo = makeRepo();
      const localController = (await createWorkflowHotInterruptController({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011',
        chatId: 'chat-local-no-runstate',
        teamId: '507f1f77bcf86cd799439012',
        runId: 'run-local-no-runstate',
        epoch: 1,
        ownsRunState: false,
        aiChatItemDataId: 'ai-local-no-runstate',
        checkpointRepo: localRepo,
        mux: fakeMux
      }))!;
      expect(await localController.registerActiveInterrupt(makeEntry('int-local-1'))).toBe(true);
      expect(redisMarkSpy).not.toHaveBeenCalled();
      expect(localController.hasTouchedActiveRun()).toBe(true);
      expect(localRepo.registerActiveRunInterrupt).toHaveBeenCalledTimes(1);
    } finally {
      redisMarkSpy.mockRestore();
    }
  });

  it('stops hotInterruptController listening immediately on stopSignal abort before slow branches drain', async () => {
    const abort = new AbortController();
    const slowStarted = Promise.withResolvers<void>();
    const slowGate = Promise.withResolvers<void>();
    let slowDone = false;
    const slowSpy = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.toolParams)
      .mockImplementationOnce(async () => {
        slowStarted.resolve();
        await slowGate.promise;
        slowDone = true;
        return {};
      });
    const { controller } = await createInMemoryHotInterruptController();
    const stopSpy = vi.spyOn(controller, 'stopListening');
    const startNode = makeDiamondInteractiveGraph().nodes[0];
    try {
      const runPromise = runGraph({
        nodes: [
          startNode,
          graphNode({ id: 'slow', name: 'Slow', type: FlowNodeTypeEnum.toolParams, outputs: [] })
        ],
        edges: [graphEdge({ source: 'start', target: 'slow' })],
        overrides: { stopSignal: abort.signal, hotInterruptController: controller }
      });
      await slowStarted.promise;
      expect(stopSpy).not.toHaveBeenCalled();
      abort.abort();
      await Promise.resolve();
      expect(slowDone).toBe(false);
      expect(stopSpy).toHaveBeenCalled();
      slowGate.resolve();
      await runPromise;
    } finally {
      slowGate.resolve();
      slowSpy.mockRestore();
    }
  });
});
