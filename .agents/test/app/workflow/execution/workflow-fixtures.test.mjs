import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildWorkflowFixtures,
  toDebugRuntimeGraph,
  validateFixture
} from './workflow-fixtures.mjs';

test('Agent 工具夹具遵循当前选择工具的结构，同时保留变量引用格式', () => {
  const graph = buildWorkflowFixtures()['agent-child'];
  const agent = graph.nodes.find((node) => node.nodeId === 'Agent');
  const tools = agent.inputs.find((input) => input.key === 'agent_selectedTools');

  assert.doesNotThrow(() => validateFixture(graph));
  for (const value of [[{ toolId: 'child' }], [{ id: 'child' }], [{ id: 1, config: {} }]]) {
    tools.value = value;
    assert.throws(() => validateFixture(graph));
  }
  tools.value = ['VARIABLE_NODE_ID', 'tools'];
  assert.doesNotThrow(() => validateFixture(graph));
});

test('toDebugRuntimeGraph 将夹具图转换为带入口标记和运行状态的调试节点与边', () => {
  const graph = buildWorkflowFixtures()['root-variables'];
  const runtime = toDebugRuntimeGraph(graph);

  assert.equal(runtime.nodes.length, graph.nodes.length);
  assert.equal(runtime.edges.length, graph.edges.length);
  assert.equal(runtime.nodes.find((node) => node.nodeId === 'Start')?.isEntry, true);
  assert.ok(runtime.edges.every((edge) => edge.status === 'waiting'));
});
