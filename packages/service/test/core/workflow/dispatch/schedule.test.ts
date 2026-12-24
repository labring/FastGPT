import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { FlowNodeTypeEnum as Type } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowInteractiveResponseTypeSchema } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  rewriteNodeOutputByHistories,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  consumeWorkflowBudgetStep,
  getWorkflowContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { compileSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/plan';
import { WorkflowSchedule } from '@fastgpt/service/core/workflow/dispatch/schedule/signals';
import { MCPClient } from '@fastgpt/service/core/app/mcp';
import * as resources from '@fastgpt/service/core/workflow/resource/service';
import * as userTeam from '@fastgpt/service/support/user/team/utils';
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
const select = (extraOptions: { key: string; value: string }[] = []) =>
  graphNode({
    id: 'choice',
    type: Type.userSelect,
    outputs: ['selectResult'],
    params: {
      userSelectOptions: [
        { key: 'back', value: '退回' },
        { key: 'pass', value: '通过' },
        ...extraOptions
      ]
    }
  });
type Graph = Required<Pick<Parameters<typeof runGraph>[0], 'nodes' | 'edges'>>;
type Run = Awaited<ReturnType<typeof runGraph>>;

/** 与 4.18 聊天接口相同，经序列化和 Schema 解码再恢复。 */
const resume = (graph: Graph, run: Run, value: string) => {
  const lastInteractive = WorkflowInteractiveResponseTypeSchema.parse(
    JSON.parse(JSON.stringify(run.result.workflowInteractiveResponse))
  );
  return runGraph({
    nodes: rewriteNodeOutputByHistories(structuredClone(graph.nodes), lastInteractive).map((n) => ({
      ...n,
      isEntry: lastInteractive.entryNodeIds.includes(n.nodeId)
    })),
    edges: storeEdges2RuntimeEdges(graph.edges, lastInteractive),
    overrides: {
      query: [{ text: { content: value } }],
      lastInteractive,
      variableContext: run.variableState
    }
  });
};

const pendingIds = (result: Run['result']) => {
  const card = result.workflowInteractiveResponse!;
  return [...card.entryNodeIds, ...(card.pending ?? []).map((item) => item.nodeId)];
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
    expect(result.workflowInteractiveResponse).toBeUndefined();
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
    expect(pendingIds(run.result)).toHaveLength(1);
    return run.result.workflowInteractiveResponse!.interactiveId;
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

it.each(['替换入口', '删除连线', '替换节点类型', '新增选项出口'])(
  '挂起后%s，拒绝按已失效的控制结构派发答复',
  async (change) => {
    const graph = {
      nodes: [plain('start'), select(), plain('end')],
      edges: [link('start', 'choice'), link('choice', 'end', 'pass')]
    };
    const first = await runGraph(structuredClone(graph));
    if (change === '替换入口') {
      graph.nodes[0] = graphNode({ id: 'newStart', type: Type.toolParams, isEntry: true });
      graph.edges[0] = link('newStart', 'choice');
    }
    if (change === '删除连线') graph.edges.pop();
    if (change === '替换节点类型') graph.nodes[2] = graphNode({ id: 'end', type: Type.code });
    if (change === '新增选项出口') {
      graph.nodes[1] = select([{ key: 'later', value: '稍后处理' }]);
    }
    const { result, responses } = await resume(graph, first, '通过');
    expect(result.workflowRuntimeSummary.errorText).toBe(
      'common:api_error.workflow_checkpoint_plan'
    );
    expect(result.scheduleError).toBeInstanceOf(UserError);
    expect(result.scheduleError?.message).toBe('common:api_error.workflow_checkpoint_plan');
    expect(responses).toEqual([]);
  }
);

it.each(['旧签名', '无调度游标'])('遇到%s时提示重新运行，不执行旧卡或重放入口', async (format) => {
  const graph = {
    nodes: [plain('start'), select(), plain('end')],
    edges: [
      link('start', 'choice'),
      link('choice', 'choice', 'back'),
      link('choice', 'end', 'pass')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  const dag = first.result.workflowInteractiveResponse!;
  if (format === '旧签名') {
    // bea89817 的原始签名，避免用待测实现构造历史数据。
    dag.schedule!.graph = '5a332eb6a0ec857c483717195f48578e183f33fa0b8e2758ac877795aaf66d36';
  } else {
    delete dag.schedule;
  }
  const { result, responses } = await resume(graph, first, '通过');
  expect(result.scheduleError?.message).toBe('common:api_error.workflow_checkpoint_plan');
  expect(result.workflowInteractiveResponse).toBeUndefined();
  expect(responses).toEqual([]);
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

it('双人审批退回后同轮重审，发货只读取两人的最终选择', async () => {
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
  const retry = await resume(graph, partial, '退回');
  expect(pendingIds(retry.result)).toEqual(approvers);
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
});

it('直接单步调试可以从循环中段进入，旧调试断点不能当作新入口', async () => {
  const graph = {
    nodes: [plain('start'), plain('edit'), select(), plain('end')],
    edges: [
      link('start', 'edit'),
      link('edit', 'choice'),
      link('choice', 'edit', 'back'),
      link('choice', 'end', 'pass')
    ]
  };
  const debug = await runGraph({
    nodes: graph.nodes.map((node) => ({ ...node, isEntry: node.nodeId === 'choice' })),
    edges: graph.edges,
    overrides: { mode: 'debug' }
  });
  expect(debug.result.debugResponse.scheduleError).toBeUndefined();
  expect(debug.result.debugResponse.nodeResponses.choice.interactiveResponse).toBeDefined();
  const stale = await runGraph({
    nodes: debug.result.debugResponse.memoryNodes.map((n) => ({
      ...n,
      isEntry: n.nodeId === 'choice'
    })),
    edges: debug.result.debugResponse.memoryEdges,
    overrides: {
      mode: 'debug',
      lastInteractive: { ...debug.result.workflowInteractiveResponse!, schedule: undefined }
    }
  });
  expect(stale.result.debugResponse.scheduleError).toBe(
    'common:api_error.workflow_checkpoint_plan'
  );
  expect(stale.responses).toEqual([]);
});

it.each([false, true])(
  '同一轮两个回边来源只对各自的直接消费者可见，反序连线 %s',
  async (reverse) => {
    // 两个消费者共同触发两个生产者。第一轮各自回连，第二轮同时退出。
    const consumers = ['left', 'right'];
    const producers = ['a', 'b'];
    const calls = vi.spyOn(callbackMap, Type.toolParams);
    const seen = new Set<string>();
    vi.spyOn(callbackMap, Type.code).mockImplementation(async ({ node }) => {
      const id = node.nodeId;
      const again = !seen.has(id);
      seen.add(id);
      return {
        data: { value: id },
        responseData: {},
        skipHandleId: [id + '-source-' + (again ? 'exit' : 'back')]
      };
    });
    const nodes = [
      plain('start'),
      ...consumers.map((id) =>
        graphNode({
          id,
          type: Type.toolParams,
          inputs: producers.map((key) => graphReference({ key, from: [key, 'value'] })),
          outputs: producers
        })
      ),
      ...producers.map((id) => graphNode({ id, type: Type.code, outputs: ['value'] })),
      plain('end')
    ];
    const edges = consumers.flatMap((id, i) => [
      link('start', id),
      ...producers.map((target) => link(id, target)),
      link(producers[i], id, 'back'),
      link(producers[i], 'end', 'exit')
    ]);
    const { result, responses } = await runGraph({
      nodes,
      edges: reverse ? edges.reverse() : edges
    });
    expect(result.scheduleError).toBeUndefined();
    for (const [index, id] of consumers.entries()) {
      const runs = calls.mock.calls.filter(([props]) => props.node.nodeId === id);
      expect(runs).toHaveLength(2);
      for (const [i, key] of producers.entries()) {
        expect(runs[0][0].params[key]).toBeUndefined();
        expect(runs[1][0].params[key]).toBe(i === index ? key : undefined);
      }
    }
    expect(responses.filter((r) => r.nodeId === 'end')).toHaveLength(1);
  }
);

it('只有虚拟入口的菜单可以回连，未激活的孤立环不出卡也不阻塞收尾', async () => {
  const graph = {
    nodes: [{ ...select(), isEntry: true }, plain('end'), { ...select(), nodeId: 'unused' }],
    edges: [
      link('choice', 'choice', 'back'),
      link('choice', 'end', 'pass'),
      link('unused', 'unused', 'back')
    ]
  };
  const first = await runGraph(structuredClone(graph));
  const again = await resume(graph, first, '退回');
  for (const turn of [first, again]) {
    expect(pendingIds(turn.result)).toEqual(['choice']);
  }
  const done = await resume(graph, again, '通过');
  expect(done.result.scheduleError).toBeUndefined();
  expect(done.responses.map((r) => r.nodeId)).toEqual(['choice', 'end']);
  expect(done.result.workflowInteractiveResponse).toBeUndefined();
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
  const outputs = again.result.workflowInteractiveResponse!.nodeOutputs;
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
  const retry1 = await resume(graph, first, '退回');
  const retry2 = await resume(graph, retry1, '退回');
  const done = await resume(graph, retry2, '通过');
  const tickets = [first, retry1, retry2].map(
    (r) => r.result.workflowInteractiveResponse!.interactiveId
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
  expect(done.result.workflowInteractiveResponse).toBeUndefined();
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
  expect(pendingIds(result)).toEqual(['A', 'Z']);
  expect(result.workflowInteractiveResponse?.entryNodeIds).toEqual(['A']);
});

it.each([
  { route: '直接汇合', via: [], edges: [link('bad', 'join')] },
  {
    route: '经审批循环',
    via: [select()],
    edges: [link('bad', 'choice'), link('choice', 'choice', 'back'), link('choice', 'join', 'pass')]
  },
  {
    route: '经无条件闭环',
    via: [plain('choice')],
    edges: [link('bad', 'choice'), link('choice', 'choice'), link('choice', 'join')]
  }
])('上游失败$route，旁路独立完成，active 不能覆盖失败', async ({ via, edges }) => {
  vi.spyOn(callbackMap, Type.code).mockRejectedValue(new Error('fixture failure'));
  const { result, responses } = await runGraph({
    nodes: [
      plain('start'),
      graphNode({ id: 'bad', type: Type.code }),
      ...via,
      plain('side'),
      plain('join'),
      plain('end')
    ],
    edges: [
      link('start', 'bad'),
      link('start', 'side'),
      ...edges,
      link('side', 'join'),
      link('join', 'end')
    ]
  });
  expect(result.scheduleError).toBeUndefined();
  expect(result.workflowInteractiveResponse).toBeUndefined();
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
  expect(result.scheduleError?.message).toBe('common:api_error.workflow_blocked');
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
  expect(result.scheduleError?.message).toBe(
    remainingSteps === 2 ? 'common:api_error.workflow_step_limit' : undefined
  );
});

it('队列空闲时仅报告部分到达的汇合及缺失连线', async () => {
  const { result } = await runGraph({
    nodes: ['start', 'missing', 'join', 'isolated'].map(plain),
    edges: [link('start', 'join'), link('missing', 'join')]
  });
  expect(result.scheduleError).toBeInstanceOf(UserError);
  expect(result.scheduleError?.message).toBe('common:api_error.workflow_blocked');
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

it.each([
  { nodes: [plain('orphan')], error: 'missing_entry' },
  {
    nodes: [Type.workflowStart, Type.pluginInput].map((type, index) =>
      graphNode({ id: String(index), type, isEntry: true })
    ),
    error: 'duplicate_entry'
  }
])('正式运行在派发前拒绝无效入口 $error', async ({ nodes, error }) => {
  const { result, responses } = await runGraph({ nodes, edges: [] });
  expect(result.workflowRuntimeSummary.errorText).toBe('common:api_error.workflow_' + error);
  expect(responses).toEqual([]);
});

it('旧工作流可保留无关孤立节点，损坏的端点和循环父链在派发前拒绝', async () => {
  const nodes = [plain('start'), plain('unused')];
  const { result, responses } = await runGraph({ nodes: structuredClone(nodes), edges: [] });
  expect(result.scheduleError).toBeUndefined();
  expect(responses.map((r) => r.nodeId)).toEqual(['start']);
  await expect(runGraph({ nodes, edges: [link('start', 'missing')] })).rejects.toThrow(
    'missing node'
  );
  await expect(
    runGraph({ nodes: [{ ...plain('start'), parentNodeId: 'start' }], edges: [] })
  ).rejects.toThrow('Circular workflow parent');
});

it('单步调试从分支中段开始时，跳过依赖不全的汇合并返回当前节点结果', async () => {
  const { result, responses } = await runGraph({
    nodes: ['start', 'left', 'right', 'join', 'end'].map((id) => ({
      ...plain(id),
      isEntry: id === 'left'
    })),
    edges: [
      { ...link('start', 'left'), status: 'active' },
      link('start', 'right'),
      link('left', 'join'),
      link('right', 'join'),
      link('join', 'end')
    ],
    overrides: { mode: 'debug' }
  });

  const { debugResponse } = result;
  expect(debugResponse.scheduleError).toBeUndefined();
  expect(result.workflowRuntimeSummary.errorCount).toBe(0);
  expect(responses.map((r) => r.nodeId)).toEqual(['left']);
  expect(debugResponse.nodeResponses.left.type).toBe('run');
  expect(graphValues(debugResponse.memoryNodes.find((n) => n.nodeId === 'left')!).value).toBe(
    'left'
  );
  expect(debugResponse.entryNodeIds).toEqual([]);
  expect(debugResponse.schedule).toBeUndefined();
});

it('单步调试没有选中入口时，不派发孤立节点或生成游标', async () => {
  const { result, responses } = await runGraph({
    nodes: [plain('orphan')],
    edges: [],
    overrides: { mode: 'debug' }
  });
  expect(result.scheduleError).toBeUndefined();
  expect(result.debugResponse.entryNodeIds).toEqual([]);
  expect(result.debugResponse.schedule).toBeUndefined();
  expect(responses).toEqual([]);
});

it('单步调试遇到确定性闭环，返回可展示的错误并清空下一步和游标', async () => {
  const { result, responses } = await runGraph({
    nodes: [plain('start'), plain('loop')],
    edges: [link('start', 'loop'), link('loop', 'loop')],
    overrides: { mode: 'debug' }
  });
  expect(result.debugResponse).toMatchObject({
    scheduleError: 'common:api_error.workflow_dead_loop',
    entryNodeIds: [],
    nodeResponses: {}
  });
  expect(result.debugResponse.schedule).toBeUndefined();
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

it('审批断点内同一条边重复保存相同信号，答复只消费一次', async () => {
  const graph = {
    nodes: [plain('start'), select(), plain('end')],
    edges: [link('start', 'choice'), link('choice', 'end', 'pass')]
  };
  const first = await runGraph(structuredClone(graph));
  const { signals } = first.result.workflowInteractiveResponse!.schedule!.frames[0];
  signals.push(signals[0]);
  const { result, responses } = await resume(graph, first, '通过');
  expect(result.scheduleError).toBeUndefined();
  expect(responses.map((r) => r.nodeId)).toEqual(['choice', 'end']);
});

it.each(['checkpoint_node', 'checkpoint_edge', 'checkpoint_plan', 'signal_conflict'])(
  '审批恢复时拒绝异常断点 %s，不重放入口或执行后续节点',
  async (error) => {
    const graph = {
      nodes: [plain('start'), select(), plain('end')],
      edges: [link('start', 'choice'), link('choice', 'end', 'pass')]
    };
    const first = await runGraph(structuredClone(graph));
    const cursor = first.result.workflowInteractiveResponse!.schedule!;
    const root = cursor.frames[0];
    const [edgeId] = root.signals[0];
    if (error === 'checkpoint_node') root.done.push('missing');
    if (error === 'checkpoint_edge') root.signals.push(['missing', 'active']);
    if (error === 'checkpoint_plan') cursor.frames = [];
    if (error === 'signal_conflict') root.signals.push([edgeId, 'skipped']);

    const { result, responses } = await resume(graph, first, '通过');
    expect(result.scheduleError?.message).toBe('common:api_error.workflow_' + error);
    if (error === 'signal_conflict') expect(result.scheduleError).toMatchObject({ edgeId });
    expect(responses).toEqual([]);
    expect(result.workflowInteractiveResponse).toBeUndefined();
  }
);

it('重复启动同一个调度实例被拒绝，原入口仍只派发一次', () => {
  const entries = ['start'];
  const plan = compileSchedule({ entries, nodes: [plain('start')], edges: [] });
  const schedule = new WorkflowSchedule(entries, { remainingSteps: 1 }, () => undefined);
  schedule.start(plan);
  expect(() => schedule.start(plan)).toThrow('common:api_error.workflow_already_started');
  expect(schedule.next()?.cell.id).toBe('start');
  expect(schedule.next()).toBeUndefined();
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

const toolSet = () =>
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
  });
const toolLink = () => ({
  ...link('call', 'mcp-set'),
  sourceHandle: 'selectedTools',
  targetHandle: 'selectedTools'
});

it.each(['停止后返回', '队列结束后返回'])(
  'MCP 发现期间停止，%s 不再调用工具或下游',
  async (phase) => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(MCPClient.prototype, 'getTools').mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return [
        { name: 'search', description: 'Search', inputSchema: { type: 'object', properties: {} } }
      ];
    });
    const call = vi.spyOn(callbackMap, Type.toolCall).mockResolvedValue({});
    const after = vi.spyOn(callbackMap, Type.toolParams);
    const late = phase === '队列结束后返回';
    const work = runGraph({
      nodes: [
        graphNode({ id: 'call', type: Type.toolCall, isEntry: true }),
        toolSet(),
        plain('end')
      ],
      edges: [toolLink(), link('call', 'end')],
      overrides: {
        stopSignal: controller.signal,
        runtimeControl: { leafStopGraceMs: late ? 0 : 1000 }
      }
    });
    await started.promise;
    controller.abort();
    if (!late) release.resolve();
    const { result, responses } = await work;
    const count = responses.length;
    if (late) release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(result.scheduleError).toBeUndefined();
    expect(result.workflowInteractiveResponse).toBeUndefined();
    if (late) expect(responses).toMatchObject([{ nodeId: 'call', finishReason: 'close' }]);
    expect(responses).toHaveLength(count);
    expect(call).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  }
);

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
    toolSet(),
    plain('end')
  ];
  const edges = [
    link('start', 'compute'),
    link('compute', 'decision'),
    link('decision', 'compute', 'back'),
    link('decision', 'end', 'done'),
    link('start', 'delay'),
    link('delay', 'call'),
    toolLink()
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

it('工作流工具等待用户选择时不放行父图，恢复后仅执行一次工具输出和下游', async () => {
  vi.spyOn(userTeam, 'getUserChatInfo').mockResolvedValue({
    timezone: 'Asia/Shanghai',
    externalProvider: { openaiAccount: undefined, externalWorkflowVariables: undefined }
  });
  const loadTool = vi.fn().mockResolvedValue({
    appData: { _id: 'childapp', name: '子工具', teamId: 'team', tmbId: 'member' },
    childVersion: {
      nodes: [
        graphNode({ id: 'input', type: Type.pluginInput }),
        select(),
        graphNode({
          id: 'output',
          type: Type.pluginOutput,
          inputs: [graphReference({ key: 'decision', from: ['choice', 'selectResult'] })]
        })
      ],
      edges: [link('input', 'choice'), link('choice', 'output', 'pass')],
      chatConfig: { variables: [] }
    },
    resourceContext: {}
  });
  vi.spyOn(resources, 'loadChildWorkflowWithResource').mockImplementation(loadTool);
  const start = vi.spyOn(callbackMap, Type.pluginInput);
  const finish = vi.spyOn(callbackMap, Type.pluginOutput);
  const downstream = vi.spyOn(callbackMap, Type.toolParams);
  const graph = {
    nodes: [
      graphNode({
        id: 'tool',
        type: Type.pluginModule,
        pluginId: 'childapp',
        isEntry: true,
        outputs: ['decision']
      }),
      graphNode({
        id: 'end',
        type: Type.toolParams,
        inputs: [graphReference({ key: 'decision', from: ['tool', 'decision'] })]
      })
    ],
    edges: [link('tool', 'end')]
  };
  const paused = await runGraph(structuredClone(graph));
  expect(paused.result.workflowInteractiveResponse?.type).toBe('childrenInteractive');
  expect(downstream).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
  const done = await resume(graph, paused, '通过');
  expect(done.result.workflowInteractiveResponse).toBeUndefined();
  expect(done.result.workflowRuntimeSummary.errorCount).toBe(0);
  expect(start).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledTimes(1);
  expect(downstream).toHaveBeenCalledTimes(1);
  expect(downstream.mock.calls[0][0].params.decision).toBe('通过');
});

it('旧数组循环连续挂起，恢复后保留已完成轮次和本轮交互前的输出', async () => {
  const graph = {
    nodes: [
      graphNode({
        id: 'box',
        type: Type.loop,
        isEntry: true,
        params: { childrenNodeIdList: ['in', 'choice', 'out'], loopInputArray: [0, 2] },
        outputs: ['loopArray']
      }),
      graphNode({
        id: 'in',
        type: Type.nestedStart,
        params: { loopStartInput: null, loopStartIndex: 0, loopRunMode: 'array' },
        outputs: ['loopStartInput']
      }),
      select(),
      graphNode({
        id: 'out',
        type: Type.nestedEnd,
        inputs: [graphReference({ key: 'loopEndInput', from: ['in', 'loopStartInput'] })]
      }),
      graphNode({
        id: 'end',
        type: Type.toolParams,
        inputs: [graphReference({ key: 'result', from: ['box', 'loopArray'] })]
      })
    ],
    edges: [link('in', 'choice'), link('choice', 'out', 'pass'), link('box', 'end')]
  };
  const downstream = vi.spyOn(callbackMap, Type.toolParams);
  const first = await runGraph(structuredClone(graph));
  const second = await resume(graph, first, '通过');
  expect(second.result.workflowInteractiveResponse).toMatchObject({
    type: 'loopInteractive',
    params: { currentIndex: 1, loopResult: [0] }
  });
  expect(downstream).not.toHaveBeenCalled();
  const result = await resume(graph, second, '通过');
  expect(result.result.workflowInteractiveResponse).toBeUndefined();
  expect(downstream).toHaveBeenCalledTimes(1);
  expect(downstream.mock.calls[0][0].params.result).toEqual([0, 2]);
});
