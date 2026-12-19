import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { FlowNodeTypeEnum as Type } from '@fastgpt/global/core/workflow/node/constant';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import {
  DebugCheckpointSchema,
  ScopeCheckpointSchema
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { getScheduleFailure } from '@fastgpt/service/core/workflow/transport/workerRunner';
import {
  consumeWorkflowBudgetStep,
  getWorkflowContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { compileSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/plan';
import { WorkflowSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/signals';
import { MCPClient } from '@fastgpt/service/core/app/mcp';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import {
  graphNode,
  graphEdge,
  graphReference,
  graphValues,
  runGraph
} from './testUtils/workflowGraph';

beforeEach(() => {
  vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const plain = (id: string) =>
  graphNode({
    id,
    type: Type.toolParams,
    isEntry: id === 'start',
    params: { value: id },
    outputs: ['value']
  });
const link = (source: string, target: string, handle?: string) =>
  graphEdge({ source, target, handle });
const select = () =>
  graphNode({
    id: 'choice',
    type: Type.userSelect,
    outputs: ['selectResult'],
    params: {
      userSelectOptions: [
        { key: 'back', value: '退回' },
        { key: 'pass', value: '通过' }
      ]
    }
  });
type Graph = Required<Pick<Parameters<typeof runGraph>[0], 'nodes' | 'edges'>>;
type Run = Awaited<ReturnType<typeof runGraph>>;

/** 在真实请求边界上往返断点，恢复时不重新标记入口。 */
const resume = (graph: Graph, run: Run, value: string) => {
  const { scopes, pendingInterrupts } = run.result.workflowSuspendResult!;
  const checkpoint = {
    scopes: Object.fromEntries(
      Object.entries(scopes).map(([key, state]) => [
        key,
        ScopeCheckpointSchema.parse(JSON.parse(JSON.stringify(state)))
      ])
    ),
    pendingInterrupts
  };
  return runGraph({
    nodes: structuredClone(graph.nodes).map((n) => ({ ...n, isEntry: false })),
    edges: structuredClone(graph.edges),
    overrides: {
      query: [{ text: { content: value } }],
      checkpointContext: createWorkflowCheckpointContext({ checkpoint }),
      variableContext: run.variableState
    }
  });
};

it.each([false, true])(
  '自动节点无条件回连或判断器所有选项均回连，即使外发也在首个回调前拒绝 %s',
  async (branch) => {
    const calls = vi.spyOn(callbackMap, Type.toolParams);
    const nodes = branch
      ? [
          plain('start'),
          graphNode({
            id: 'choice',
            type: Type.ifElseNode,
            params: { ifElseList: [{ branchId: 'hit', condition: 'AND', list: [] }] }
          }),
          plain('log')
        ]
      : [plain('start'), plain('choice'), plain('log')];
    const edges = branch
      ? [
          link('start', 'choice'),
          link('choice', 'choice', 'hit'),
          link('choice', 'choice', 'ELSE'),
          link('choice', 'log', 'hit')
        ]
      : [link('start', 'choice'), link('choice', 'choice'), link('choice', 'log')];
    const { result } = await runGraph({ nodes, edges });
    expect(result.workflowRuntimeSummary.errorText).toBe('common:api_error.workflow_dead_loop');
    expect(result.scheduleError?.message).toBe('common:api_error.workflow_dead_loop');
    expect(result.workflowSuspendResult).toBeUndefined();
    expect(calls).not.toHaveBeenCalled();
  }
);

it('所有选项回到菜单时每轮等待新答复，按选择只回复一次', async () => {
  const graph = {
    nodes: [
      plain('start'),
      select(),
      ...['a', 'b'].map((id) => graphNode({ id, type: Type.answerNode, params: { text: id } }))
    ],
    edges: [
      link('start', 'choice'),
      link('choice', 'a', 'back'),
      link('choice', 'b', 'pass'),
      link('a', 'choice'),
      link('b', 'choice')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  expect(first.result.scheduleError).toBeUndefined();
  const second = await resume(graph, first, '退回');
  const third = await resume(graph, second, '通过');
  expect(second.responses.map((r) => r.nodeId)).toEqual(['choice', 'a']);
  expect(third.responses.map((r) => r.nodeId)).toEqual(['choice', 'b']);
  const tickets = [first, second, third].map((run) => {
    const pending = run.result.workflowSuspendResult!.pendingInterrupts;
    expect(pending).toHaveLength(1);
    return pending[0].interruptId;
  });
  expect(new Set(tickets).size).toBe(3);
});

it.each(['name', 'catchError'])(
  '只改 %s 可按节点 ID 恢复，失败按当前捕获配置路由',
  async (change) => {
    const graph = {
      nodes: [
        plain('start'),
        select(),
        graphNode({ id: 'op', type: Type.code, catchError: change === 'name' }),
        plain('caught'),
        plain('ok')
      ],
      edges: [
        link('start', 'choice'),
        link('choice', 'op', 'pass'),
        link('op', 'ok'),
        graphEdge({ source: 'op', target: 'caught', error: true })
      ]
    };
    const first = await runGraph(structuredClone(graph));
    if (change === 'name') {
      for (const node of graph.nodes) node.name = '同名';
    } else {
      graph.nodes.find((node) => node.nodeId === 'op')!.catchError = true;
    }
    vi.spyOn(callbackMap, Type.code).mockRejectedValue(new Error('captured'));
    const done = await resume(graph, first, '通过');
    expect(done.result.scheduleError).toBeUndefined();
    expect(done.responses.map((r) => r.nodeId)).toEqual(['choice', 'op', 'caught']);
  }
);

it('旧签名断点恢复后再次挂起时换用新签名', async () => {
  const graph = {
    nodes: [plain('start'), select(), plain('end')],
    edges: [
      link('start', 'choice'),
      link('choice', 'choice', 'back'),
      link('choice', 'end', 'pass')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  const cursor = first.result.workflowSuspendResult!.scopes.root.dag!.schedule!;
  // bea89817 的原始签名，避免用待测实现构造历史数据。
  cursor.graph = '5a332eb6a0ec857c483717195f48578e183f33fa0b8e2758ac877795aaf66d36';
  const again = await resume(graph, first, '退回');
  expect(again.result.workflowSuspendResult!.scopes.root.dag!.schedule!.graph).not.toBe(
    cursor.graph
  );
  graph.nodes[1].name = '再次确认';
  const done = await resume(graph, again, '通过');
  expect(done.responses.map((r) => r.nodeId)).toEqual(['choice', 'end']);
});

it.each(['通过', '退回'])('仅在实际激活可跳过的闭环时拦截 %s', async (value) => {
  const graph = {
    nodes: [plain('start'), select(), plain('cycle'), plain('end')],
    edges: [
      link('start', 'choice'),
      link('choice', 'cycle', 'back'),
      link('cycle', 'cycle'),
      link('cycle', 'end'),
      link('choice', 'end', 'pass')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  const { result, responses } = await resume(graph, first, value);
  expect(Boolean(result.scheduleError)).toBe(value === '退回');
  expect(result.workflowRuntimeSummary.errorText).toBe(
    value === '退回' ? 'common:api_error.workflow_dead_loop' : undefined
  );
  expect(responses.map((r) => r.nodeId)).toEqual(value === '通过' ? ['choice', 'end'] : ['choice']);
});

it.each([2, 3])('同一出口激活旁路和闭环时先拦截，旁路不抢占步长 %i', async (remainingSteps) => {
  const budget = { remainingSteps };
  const { result, responses } = await runGraph({
    nodes: [
      plain('start'),
      graphNode({
        id: 'check',
        type: Type.ifElseNode,
        params: {
          ifElseList: [
            {
              branchId: 'hit',
              condition: 'AND',
              list: [
                {
                  variable: ['start', 'value'],
                  condition: 'equalTo',
                  value: 'start',
                  valueType: 'input'
                }
              ]
            }
          ]
        }
      }),
      plain('notice'),
      plain('cycle')
    ],
    edges: [
      link('start', 'check'),
      link('check', 'notice', 'hit'),
      link('check', 'cycle', 'hit'),
      link('cycle', 'cycle')
    ],
    overrides: { runtimeControl: { budget } }
  });
  expect(result.scheduleError?.message).toBe('common:api_error.workflow_dead_loop');
  expect(budget.remainingSteps).toBe(remainingSteps - 2);
  expect(responses.map((r) => r.nodeId)).toEqual(['start', 'check']);
});

it('旧版已投递的循环出口留到本轮结束，恢复后汇合恰好一次', async () => {
  // c370fec0f6 的 Queue 在选择出卡时已发送 edit → join。新断点删去 schedule 无法模拟这个状态。
  const checkpoint = DebugCheckpointSchema.parse({
    pendingInterrupts: [
      {
        interruptId: 'approval',
        scopePath: 'root/choice',
        priority: 1,
        rootEntryNodeId: 'choice',
        sourceNodeId: 'choice',
        prompt: {
          type: 'userSelect',
          params: {
            description: '',
            userSelectOptions: [
              { key: 'back', value: '退回' },
              { key: 'pass', value: '通过' }
            ]
          }
        }
      }
    ],
    scopes: {
      root: {
        dag: {
          pausedNodes: {
            choice: {
              entryMode: 'mid_node',
              consumedIncomingEdges: {
                'edit|edit-source-right|choice|choice-target-left': 'active'
              },
              nodeResponseId: 'editResponse'
            }
          },
          edgeStates: { 'edit|edit-source-right|join|join-target-left': 'active' },
          nodeOutputs: [
            { nodeId: 'start', key: 'value', value: 'start' },
            { nodeId: 'edit', key: 'value', value: 'edit' }
          ],
          skipNodeQueue: []
        }
      }
    }
  });
  const { result, responses } = await runGraph({
    nodes: [plain('start'), plain('edit'), select(), plain('join')].map((n) => ({
      ...n,
      isEntry: false
    })),
    edges: [
      link('start', 'edit'),
      link('edit', 'choice'),
      link('choice', 'edit', 'back'),
      link('choice', 'join', 'pass'),
      link('edit', 'join')
    ],
    overrides: {
      query: [{ text: { content: '通过' } }],
      checkpointContext: createWorkflowCheckpointContext({ checkpoint })
    }
  });
  expect(result.scheduleError).toBeUndefined();
  expect(responses.map((r) => r.nodeId)).toEqual(['choice', 'join']);
});

it.each([false, true])(
  '双人审批退回后同轮重审，发货只读取两人的最终选择，旧断点 %s',
  async (legacy) => {
    const approvers = ['A', 'B'];
    const graph = {
      nodes: [
        plain('start'),
        plain('edit'),
        ...approvers.map((nodeId) => ({ ...select(), nodeId, name: nodeId })),
        graphNode({
          id: 'ship',
          type: Type.toolParams,
          inputs: approvers.map((key) => graphReference({ key, from: [key, 'selectResult'] })),
          outputs: approvers
        })
      ],
      edges: [
        link('start', 'edit'),
        ...approvers.flatMap((id) => [
          link('edit', id),
          link(id, 'edit', 'back'),
          link(id, 'ship', 'pass')
        ])
      ]
    };
    const first = await runGraph(structuredClone(graph));
    const partial = await resume(graph, first, '通过');
    if (legacy) {
      // c370fec0f6 在 A 通过、B 待答时已向外投递 A 的出口，并挂起 edit 的跳过传播。
      const dag = partial.result.workflowSuspendResult!.scopes.root.dag!;
      delete dag.schedule;
      dag.edgeStates = {
        'A|A-source-back|edit|edit-target-left': 'skipped',
        'A|A-source-pass|ship|ship-target-left': 'active'
      };
      dag.skipNodeQueue = [{ id: 'edit', skippedNodeIdList: ['A'] }];
    }
    const retry = await resume(graph, partial, '退回');
    expect(
      retry.result.workflowSuspendResult?.pendingInterrupts.map((p) => p.sourceNodeId)
    ).toEqual(approvers);
    const approved = await resume(graph, retry, '通过');
    const done = await resume(graph, approved, '通过');
    expect(done.result.scheduleError).toBeUndefined();
    expect(
      [partial, retry, approved, done]
        .flatMap((run) => run.responses)
        .filter((r) => r.nodeId === 'ship')
    ).toHaveLength(1);
    expect(
      graphValues(done.result.debugResponse.memoryNodes.find((n) => n.nodeId === 'ship')!)
    ).toEqual({ A: '通过', B: '通过' });
  }
);

it('旧断点和直接单步调试可以从循环中段进入，不重跑已消费的入口', async () => {
  const graph = {
    nodes: [plain('start'), plain('edit'), select(), plain('end')],
    edges: [
      link('start', 'edit'),
      link('edit', 'choice'),
      link('choice', 'edit', 'back'),
      link('choice', 'end', 'pass')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  for (const scope of Object.values(first.result.workflowSuspendResult!.scopes)) {
    if (scope.dag) delete scope.dag.schedule;
  }
  const done = await resume(graph, first, '通过');
  expect(done.responses.map((r) => r.nodeId)).toEqual(['choice', 'end']);
  const debug = await runGraph({
    nodes: graph.nodes.map((node) => ({ ...node, isEntry: node.nodeId === 'choice' })),
    edges: graph.edges,
    overrides: { mode: 'debug' }
  });
  expect(debug.result.debugResponse.scheduleError).toBeUndefined();
  expect(debug.result.debugResponse.nodeResponses.choice.interactiveResponse).toBeDefined();
});

it('回边直接消费者读取本次选择，最终出口只读取最后一轮', async () => {
  const graph = {
    nodes: [
      plain('start'),
      plain('edit'),
      select(),
      graphNode({
        id: 'notify',
        type: Type.toolParams,
        inputs: [graphReference({ key: 'answer', from: ['choice', 'selectResult'] })],
        outputs: ['answer']
      }),
      graphNode({
        id: 'end',
        type: Type.toolParams,
        inputs: [graphReference({ key: 'final', from: ['choice', 'selectResult'] })],
        outputs: ['final']
      })
    ],
    edges: [
      link('start', 'edit'),
      link('edit', 'choice'),
      link('choice', 'notify', 'back'),
      link('notify', 'edit'),
      link('choice', 'end', 'pass')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  const again = await resume(graph, first, '退回');
  const outputs = Object.values(again.result.workflowSuspendResult!.scopes).flatMap(
    (s) => s.dag?.nodeOutputs ?? []
  );
  expect(outputs).toContainEqual({ nodeId: 'notify', key: 'answer', value: '退回' });
  const done = await resume(graph, again, '通过');
  expect(done.responses.map((r) => r.nodeId)).toEqual(['choice', 'end']);
  expect(
    graphValues(done.result.debugResponse.memoryNodes.find((n) => n.nodeId === 'end')!).final
  ).toBe('通过');
});

it('同口回连与通知逐轮执行，父层只汇合末轮且不读取上一轮通知值', async () => {
  const graph = {
    nodes: [
      plain('start'),
      select(),
      plain('notify'),
      plain('stock'),
      plain('ship'),
      graphNode({
        id: 'join',
        type: Type.toolParams,
        inputs: [graphReference({ key: 'last', from: ['notify', 'value'] })],
        outputs: ['last']
      })
    ],
    edges: [
      link('start', 'choice'),
      link('start', 'stock'),
      link('choice', 'choice', 'back'),
      link('choice', 'notify', 'back'),
      link('notify', 'join'),
      link('stock', 'join'),
      link('choice', 'ship', 'pass')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  const choiceCalls = vi.spyOn(callbackMap, Type.userSelect);
  const changed = structuredClone(graph);
  changed.edges.pop();
  const mismatch = await resume(changed, first, '退回');
  expect(mismatch.result.workflowRuntimeSummary.errorText).toBe(
    'common:api_error.workflow_checkpoint_plan'
  );
  expect(getScheduleFailure(mismatch.result, 'reply')).toMatchObject({
    status: 'error',
    error: { message: 'common:api_error.workflow_checkpoint_plan', isUserError: true }
  });
  expect(mismatch.responses).toEqual([]);
  const retry1 = await resume(graph, first, '退回');
  const retry2 = await resume(graph, retry1, '退回');
  const done = await resume(graph, retry2, '通过');
  const tickets = [first, retry1, retry2].map(
    (r) => r.result.workflowInteractiveResponse!.interruptId
  );
  expect(new Set(tickets).size).toBe(3);
  expect(choiceCalls).toHaveBeenCalledTimes(5); // 两次答复后重新出卡，最后一次答复完成。
  expect(tickets.every(Boolean)).toBe(true);
  for (const r of [retry1, retry2])
    expect(r.responses.map((e) => e.nodeId)).toEqual(['choice', 'notify']);
  expect(done.responses.map((e) => e.nodeId).sort()).toEqual(['choice', 'join', 'ship']);
  expect(
    graphValues(done.result.debugResponse.memoryNodes.find((n) => n.nodeId === 'join')!).last
  ).toBeUndefined();
  expect(done.result.workflowSuspendResult).toBeUndefined();
});

it.each([
  ['Z', 'A'],
  ['A', 'Z']
])('并行入口顺序为 %s、%s 时，首卡与断点待答顺序一致', async (first, second) => {
  const { result } = await runGraph({
    nodes: [
      plain('start'),
      ...[first, second].map((nodeId) => ({ ...select(), nodeId, name: nodeId }))
    ],
    edges: [link('start', first), link('start', second)]
  });
  const pending = result.workflowSuspendResult!.pendingInterrupts;
  expect(pending.map((p) => p.sourceNodeId)).toEqual(['A', 'Z']);
  expect(result.workflowInteractiveResponse?.interruptId).toBe(pending[0].interruptId);
});

it('失败向依赖后继传播，旁路独立完成，active 不能覆盖失败', async () => {
  vi.spyOn(callbackMap, Type.code).mockRejectedValue(new Error('fixture failure'));
  const { result, responses } = await runGraph({
    nodes: [
      plain('start'),
      graphNode({ id: 'bad', type: Type.code }),
      plain('side'),
      plain('join'),
      plain('end')
    ],
    edges: [
      link('start', 'bad'),
      link('start', 'side'),
      link('bad', 'join'),
      link('side', 'join'),
      link('join', 'end')
    ]
  });
  expect(result.workflowRuntimeSummary.errorText).toBe('fixture failure');
  expect(responses.map((r) => r.nodeId).sort()).toEqual(['bad', 'side', 'start']);
});

it('节点失败不掩盖独立汇合缺边，仍保留原始失败节点详情', async () => {
  vi.spyOn(callbackMap, Type.code).mockRejectedValue(new Error('side failure'));
  const { result, responses } = await runGraph({
    nodes: [
      plain('start'),
      plain('missing'),
      plain('join'),
      graphNode({ id: 'bad', type: Type.code })
    ],
    edges: [link('start', 'bad'), link('start', 'join'), link('missing', 'join')]
  });
  expect(responses.find((r) => r.nodeId === 'bad')?.errorText).toBe('side failure');
  expect(result.workflowRuntimeSummary.blocked).toHaveLength(1);
  expect(getScheduleFailure(result, 'reply')?.error.message).toBe(
    'common:api_error.workflow_blocked'
  );
});

it.each([2, 3])('工具内部申请共享步骤，拒绝时才发送调度错误，预算 %i', async (remainingSteps) => {
  const model = vi.fn();
  vi.spyOn(callbackMap, Type.toolCall).mockImplementation(async () => {
    if (consumeWorkflowBudgetStep(getWorkflowContext().runtimeControl)) model();
    return {};
  });
  const { result } = await runGraph({
    nodes: [plain('start'), graphNode({ id: 'tool', type: Type.toolCall })],
    edges: [link('start', 'tool')],
    overrides: { runtimeControl: { budget: { remainingSteps } } }
  });
  expect(model).toHaveBeenCalledTimes(remainingSteps - 2);
  expect(getScheduleFailure(result, 'reply')?.error.message).toBe(
    remainingSteps === 2 ? 'common:api_error.workflow_step_limit' : undefined
  );
});

it('队列空闲时仅报告部分到达的汇合及缺失连线', async () => {
  const { result } = await runGraph({
    nodes: ['start', 'missing', 'join', 'isolated'].map(plain),
    edges: [link('start', 'join'), link('missing', 'join')]
  });
  expect(getScheduleFailure(result, 'reply')).toMatchObject({
    status: 'error',
    error: { message: 'common:api_error.workflow_blocked', isUserError: true }
  });
  expect(result.workflowRuntimeSummary.blocked).toEqual([
    { target: ['join'], missing: ['missing|missing-source-right|join|join-target-left#0'] }
  ]);
});

it.each([true, false])('零剩余步长允许跳过，独立操作上限仍有效 %s', async (limited) => {
  const budget = { remainingSteps: 1, remainingOperations: limited ? 3 : 4 };
  vi.spyOn(callbackMap, Type.toolParams).mockResolvedValue({
    skipHandleId: ['start-source-right']
  });
  const { result } = await runGraph({
    nodes: [plain('start'), plain('skip')],
    edges: [link('start', 'skip')],
    overrides: { runtimeControl: { budget } }
  });
  expect(budget.remainingSteps).toBe(0);
  expect(budget.remainingOperations).toBe(0);
  expect(result.workflowRuntimeSummary.errorText).toBe(
    limited ? 'common:api_error.workflow_operation_limit' : undefined
  );
});

it('调度额度仅够注入入口信号时，不扣未派发节点的业务步数', async () => {
  const budget = { remainingSteps: 1, remainingOperations: 1 };
  const { result, responses } = await runGraph({
    nodes: [plain('start')],
    edges: [],
    overrides: { runtimeControl: { budget } }
  });
  expect(result.workflowRuntimeSummary.errorText).toBe('common:api_error.workflow_operation_limit');
  expect(budget.remainingSteps).toBe(1);
  expect(responses).toEqual([]);
});

it('额度查询未响应时仍能手动停止，返回后不会补发节点', async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  vi.mocked(teamLimit.checkTeamAIPoints).mockImplementationOnce(async () => {
    started.resolve();
    await gate.promise;
  });
  const callback = vi.spyOn(callbackMap, Type.toolParams);
  const work = runGraph({
    nodes: [plain('start')],
    overrides: { stopSignal: controller.signal }
  });
  await started.promise;
  controller.abort();
  const { result } = await work;
  expect(result.scheduleError).toBeUndefined();
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  expect(callback).not.toHaveBeenCalled();
});

it.each([
  { count: 1, delay: 31000 },
  { count: 2, delay: 20000 }
])('串行 $count 个模型各等待 $delay 毫秒后仍能派发下游', async ({ count, delay }) => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const model = vi.spyOn(callbackMap, Type.chatNode).mockImplementation(async () => {
    started.resolve();
    await new Promise((resolve) => setTimeout(resolve, delay));
    return { data: { answerText: '完成' }, responseData: {} };
  });
  const nodes = [
    graphNode({ id: 'start', type: Type.workflowStart, isEntry: true }),
    ...Array.from({ length: count }, (_, i) =>
      graphNode({ id: 'model' + i, type: Type.chatNode, outputs: ['answerText'] })
    ),
    graphNode({
      id: 'end',
      type: Type.toolParams,
      inputs: [graphReference({ key: 'value', from: ['model' + (count - 1), 'answerText'] })],
      outputs: ['value']
    })
  ];
  const work = runGraph({
    nodes,
    edges: nodes.slice(1).map((node, i) => link(nodes[i].nodeId, node.nodeId))
  });
  await started.promise;
  await vi.advanceTimersByTimeAsync(count * delay);
  const { result, responses } = await work;
  expect(result.scheduleError).toBeUndefined();
  expect(result.workflowRuntimeSummary.errorCount).toBe(0);
  expect(model).toHaveBeenCalledTimes(count);
  expect(responses.map((r) => r.nodeId)).toEqual(nodes.map((node) => node.nodeId));
  expect(graphValues(result.debugResponse.memoryNodes.find((n) => n.nodeId === 'end')!).value).toBe(
    '完成'
  );
});

it.each([
  { later: 'left', failLeft: false },
  { later: 'right', failLeft: false },
  { later: 'left', failLeft: true },
  { later: 'right', failLeft: true }
])(
  '并行写入只提交成功的局部变更，最后完成 $later，左支失败 $failLeft',
  async ({ later, failLeft }) => {
    const gate = Promise.withResolvers<void>();
    vi.spyOn(callbackMap, Type.variableUpdate).mockImplementation(async ({ node }) => {
      const { variableContext } = getWorkflowContext();
      await variableContext.set('shared', node.nodeId);
      await variableContext.set(node.nodeId, true);
      if (node.nodeId === later) await gate.promise;
      else setImmediate(() => gate.resolve());
      if (failLeft && node.nodeId === 'left') throw new Error('rollback');
      return {};
    });
    const { result, variableState } = await runGraph({
      nodes: [
        plain('start'),
        ...['left', 'right'].map((id) => graphNode({ id, type: Type.variableUpdate }))
      ],
      edges: [link('start', 'left'), link('start', 'right')]
    });
    const values = variableState.toRuntimeRecord();
    if (failLeft) {
      expect(result.workflowRuntimeSummary.errorText).toBe('rollback');
      expect(values).toMatchObject({ shared: 'right', right: true });
      expect(values).not.toHaveProperty('left');
    } else expect(values).toMatchObject({ shared: later, left: true, right: true });
  }
);

it.each([
  { caught: true, reverse: true },
  { caught: true, reverse: false },
  { caught: false, reverse: true },
  { caught: false, reverse: false }
])(
  '循环失败后捕获重试 $caught，反向排列连线 $reverse，旁路只运行一次',
  async ({ caught, reverse }) => {
    const op = vi
      .spyOn(callbackMap, Type.code)
      .mockRejectedValueOnce(new Error('retry'))
      .mockResolvedValue({ responseData: {} });
    const edges = [
      link('start', 'op'),
      graphEdge({ source: 'op', target: 'op', error: caught }),
      link('op', 'join'),
      link('start', 'side'),
      link('side', 'join')
    ];
    const { result, responses } = await runGraph({
      nodes: [
        plain('start'),
        graphNode({ id: 'op', type: Type.code, catchError: caught }),
        plain('side'),
        plain('join')
      ],
      edges: reverse ? edges.reverse() : edges
    });
    expect(result.scheduleError).toBeUndefined();
    expect(op).toHaveBeenCalledTimes(caught ? 2 : 1);
    if (!caught) expect(result.workflowRuntimeSummary.errorText).toBe('retry');
    expect(responses.map((r) => r.nodeId).sort()).toEqual(
      caught ? ['join', 'op', 'op', 'side', 'start'] : ['op', 'side', 'start']
    );
  }
);

it.each([
  { ids: ['start', 'start'], entries: ['start'], error: 'duplicate_entry' },
  { ids: ['start'], entries: ['start', 'start'], error: 'duplicate_entry' },
  { ids: ['start'], entries: ['missing'], error: 'missing_entry' }
])('编译拒绝节点 $ids 和入口 $entries 的无效组合', ({ ids, entries, error }) => {
  expect(() => compileSchedule({ nodes: ids.map(plain), entries, edges: [] })).toThrow(
    'common:api_error.workflow_' + error
  );
});

it.each(['checkpoint_node', 'checkpoint_edge', 'signal_conflict'])('拒绝异常断点 %s', (error) => {
  const entries = ['start'];
  const plan = compileSchedule({ entries, nodes: [plain('start')], edges: [] });
  const make = () =>
    new WorkflowSchedule(
      entries,
      { remainingSteps: 10, remainingOperations: 100 },
      () => undefined
    );
  const schedule = make();
  schedule.start(plan);
  const cursor = schedule.snapshot();
  const root = cursor.frames[0];
  if (error === 'checkpoint_node') root.done.push('missing');
  else root.signals.push([error === 'checkpoint_edge' ? 'missing' : root.signals[0][0], 'skipped']);
  expect(() => make().start(plan, cursor)).toThrow('common:api_error.workflow_' + error);
});

it.each([128, 129])('逐层切断双向链形成 %i 层嵌套，最多允许 128 层', (n) => {
  const ids = Array.from({ length: n }, (_, i) => 'n' + i);
  const graph = {
    entries: ['start'],
    nodes: [plain('start'), ...ids.map((id) => graphNode({ id, type: Type.code }))],
    edges: [
      link('start', 'n0'),
      ...ids.slice(1).flatMap((id, i) => [link(ids[i], id), link(id, ids[i])]),
      link(ids.at(-1)!, ids.at(-1)!)
    ]
  };
  if (n === 128) expect(() => compileSchedule(graph)).not.toThrow();
  else expect(() => compileSchedule(graph)).toThrow('workflow_loop_depth_limit');
});

it('1024 条跳过路径与活跃分支汇合只消耗两步', async () => {
  const items = Array.from({ length: 1024 }, (_, i) => 'skip' + i);
  const budget = { remainingSteps: 2, remainingOperations: 10000 };
  vi.spyOn(callbackMap, Type.code).mockResolvedValue({
    responseData: {},
    skipHandleId: ['pick-source-no']
  });
  const { result, responses } = await runGraph({
    nodes: [
      graphNode({ id: 'pick', isEntry: true, type: Type.code }),
      ...items.map(plain),
      plain('end')
    ],
    edges: [
      link('pick', 'end', 'yes'),
      ...items.flatMap((id) => [link('pick', id, 'no'), link(id, 'end')])
    ],
    overrides: { runtimeControl: { budget } }
  });
  expect(result.scheduleError).toBeUndefined();
  expect(responses.map((r) => r.nodeId)).toEqual(['pick', 'end']);
  expect(budget.remainingSteps).toBe(0);
});

it('24 条支路最多同时执行 10 个节点，全部完成后只汇合一次', async () => {
  const items = Array.from({ length: 24 }, (_, i) => 'n' + i);
  let pending = 0,
    peak = 0;
  vi.spyOn(callbackMap, Type.code).mockImplementation(async () => {
    peak = Math.max(++pending, peak);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending--;
    return { responseData: {} };
  });
  const { result, responses } = await runGraph({
    nodes: [plain('start'), ...items.map((id) => graphNode({ id, type: Type.code })), plain('end')],
    edges: items.flatMap((id) => [link('start', id), link(id, 'end')])
  });
  expect(result.scheduleError).toBeUndefined();
  expect(peak).toBe(10);
  expect(responses.map((r) => r.nodeId).sort()).toEqual(['start', 'end', ...items].sort());
  expect(responses.at(-1)?.nodeId).toBe('end');
});

it('并行展开 MCP 工具时看不到另一循环未提交的中间值', async () => {
  const discovery = vi
    .spyOn(MCPClient.prototype, 'getTools')
    .mockResolvedValue([
      { name: 'search', description: 'Search', inputSchema: { type: 'object', properties: {} } }
    ]);
  const wait = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  vi.spyOn(callbackMap, Type.code).mockImplementation(async ({ node }) => {
    if (node.nodeId === 'compute') return { data: { value: 'internal' }, responseData: {} };
    if (node.nodeId === 'delay') {
      await wait.promise;
      return { responseData: {} };
    }
    wait.resolve();
    await release.promise;
    return { skipHandleId: ['decision-source-back'], responseData: {} };
  });
  const tool = vi.spyOn(callbackMap, Type.toolCall).mockImplementation(async () => {
    release.resolve();
    return { responseData: {} };
  });
  const nodes = [
    plain('start'),
    ...['compute', 'decision', 'delay'].map((id) =>
      graphNode({ id, type: Type.code, outputs: ['value'] })
    ),
    graphNode({ id: 'call', type: Type.toolCall }),
    graphNode({
      id: 'mcp-set',
      type: Type.toolSet,
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          headerSecret: {},
          toolList: [{ name: 'search', description: 'Search' }]
        }
      }
    }),
    plain('end')
  ];
  const edges = [
    link('start', 'compute'),
    link('compute', 'decision'),
    link('decision', 'compute', 'back'),
    link('decision', 'end', 'done'),
    link('start', 'delay'),
    link('delay', 'call'),
    { ...link('call', 'mcp-set'), sourceHandle: 'selectedTools', targetHandle: 'selectedTools' }
  ];
  const { result, responses } = await runGraph({ nodes, edges });
  expect(result.scheduleError).toBeUndefined();
  expect(discovery).toHaveBeenCalledOnce();
  expect(tool).toHaveBeenCalledOnce();
  const { runtimeNodesMap, runtimeNodes } = tool.mock.calls[0][0];
  expect(runtimeNodesMap.get('compute')!.outputs[0].value).toBeUndefined();
  expect(
    runtimeNodes.find((n: RuntimeNodeItemType) => n.nodeId === 'compute')!.outputs[0].value
  ).toBeUndefined();
  expect(
    [...runtimeNodesMap.values()].some(
      (n) =>
        n.toolConfig?.mcpTool &&
        'name' in n.toolConfig.mcpTool &&
        n.toolConfig.mcpTool.name === 'search'
    )
  ).toBe(true);
  expect(responses.map((r) => r.nodeId).sort()).toEqual([
    'call',
    'compute',
    'decision',
    'delay',
    'end',
    'start'
  ]);
});
