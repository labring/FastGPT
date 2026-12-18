import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FlowNodeTypeEnum as Type } from '@fastgpt/global/core/workflow/node/constant';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { ScopeCheckpointSchema } from '@fastgpt/global/core/workflow/checkpoint/type';
import { getWorkflowContext } from '@fastgpt/service/core/workflow/dispatch/context';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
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
  '无条件回连即使同时外发也在首个回调前拒绝，判断器所有选项均回连 %s',
  async (branch) => {
    const calls = vi.spyOn(callbackMap, Type.toolParams);
    const nodes = branch
      ? [plain('start'), select(), plain('log')]
      : [plain('start'), plain('choice'), plain('log')];
    const edges = branch
      ? [
          link('start', 'choice'),
          link('choice', 'choice', 'back'),
          link('choice', 'choice', 'pass'),
          link('choice', 'log', 'back')
        ]
      : [link('start', 'choice'), link('choice', 'choice'), link('choice', 'log')];
    const { result } = await runGraph({ nodes, edges });
    expect(result.workflowRuntimeSummary.errorText).toBe('common:api_error.workflow_dead_loop');
    expect(result.scheduleError?.message).toBe('common:api_error.workflow_dead_loop');
    expect(result.workflowSuspendResult).toBeUndefined();
    expect(calls).not.toHaveBeenCalled();
  }
);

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

it('队列空闲时仅报告部分到达的汇合及缺失连线', async () => {
  const { result } = await runGraph({
    nodes: ['start', 'missing', 'join', 'isolated'].map(plain),
    edges: [link('start', 'join'), link('missing', 'join')]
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

it('额度查询未响应时，超时仍能终止，返回后不会补发节点', async () => {
  vi.useFakeTimers();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  vi.mocked(teamLimit.checkTeamAIPoints).mockImplementationOnce(async () => {
    started.resolve();
    await gate.promise;
  });
  const callback = vi.spyOn(callbackMap, Type.toolParams);
  const work = runGraph({
    nodes: [plain('start')],
    edges: [],
    overrides: { runtimeControl: { budget: { remainingSteps: 1, deadline: Date.now() + 50 } } }
  });
  await started.promise;
  await vi.advanceTimersByTimeAsync(51);
  const { result } = await work;
  expect(result.workflowRuntimeSummary.errorText).toBe('common:api_error.workflow_timeout');
  gate.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(callback).not.toHaveBeenCalled();
});

it('超时中止尚未返回的叶子，迟到结果不再激活下游', async () => {
  vi.useFakeTimers();
  const gate = Promise.withResolvers<{ data: { value: string } }>();
  const started = Promise.withResolvers<void>();
  const callback = vi.spyOn(callbackMap, Type.toolParams).mockImplementation(() => {
    started.resolve();
    return gate.promise;
  });
  const work = runGraph({
    nodes: [plain('start'), plain('end')],
    edges: [link('start', 'end')],
    overrides: {
      runtimeControl: {
        leafStopGraceMs: 10,
        budget: { remainingSteps: 10, deadline: Date.now() + 50 }
      }
    }
  });
  await started.promise;
  await vi.advanceTimersByTimeAsync(61);
  const { result } = await work;
  expect(result.workflowRuntimeSummary.errorText).toBe('common:api_error.workflow_timeout');
  gate.resolve({ data: { value: 'late' } });
  await vi.advanceTimersByTimeAsync(1);
  expect(callback).toHaveBeenCalledTimes(1);
  expect(graphValues(result.debugResponse.memoryNodes[0]).value).toBeUndefined();
});

it.each(['left', 'right'])('并发写变量只合并变化的键，最后提交 %s', async (later) => {
  const gate = Promise.withResolvers<void>();
  vi.spyOn(callbackMap, Type.variableUpdate).mockImplementation(async ({ node }) => {
    const { variableContext } = getWorkflowContext();
    await variableContext.set('shared', node.nodeId);
    await variableContext.set(node.nodeId, true);
    if (node.nodeId === later) await gate.promise;
    else setImmediate(() => gate.resolve());
    return {};
  });
  const { variableState } = await runGraph({
    nodes: [
      plain('start'),
      ...['left', 'right'].map((id) => graphNode({ id, type: Type.variableUpdate }))
    ],
    edges: [link('start', 'left'), link('start', 'right')]
  });
  expect(variableState.toRuntimeRecord()).toMatchObject({ shared: later, left: true, right: true });
});
