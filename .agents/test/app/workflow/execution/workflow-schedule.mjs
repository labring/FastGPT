import assert from 'node:assert/strict';
import { success } from '../../../support/scenario.mjs';
import { workflowItemScenario } from './workflow-api.mjs';
import { fixtureNode, fixtureEdge, toDebugRuntimeGraph } from './workflow-fixtures.mjs';
import { workflowService } from './workflow-service.mjs';

const text = (id, value = id) =>
  fixtureNode({ kind: 'text', id, values: { system_textareaInput: value } });
const reply = (value = 'DONE') =>
  fixtureNode({ kind: 'answer', id: 'Reply', values: { text: value } });
const choose = (id, key = 'n', limit = 2) =>
  fixtureNode({
    kind: 'condition',
    id,
    values: {
      ifElseList: [
        {
          branchId: 'again',
          condition: 'AND',
          list: [
            {
              variable: ['VARIABLE_NODE_ID', key],
              condition: 'lessThan',
              value: String(limit),
              valueType: 'input'
            }
          ]
        }
      ]
    }
  });
const select = () =>
  fixtureNode({
    kind: 'select',
    id: 'Select',
    values: {
      description: '审批',
      userSelectOptions: [
        { key: 'back', value: '退回' },
        { key: 'pass', value: '通过' }
      ]
    }
  });
const count = (id, key, reset = false) =>
  fixtureNode({
    kind: 'update',
    id,
    values: {
      updateList: [
        {
          variable: ['VARIABLE_NODE_ID', key],
          value: ['', reset ? 0 : 1],
          valueType: 'number',
          renderType: 'input',
          ...(!reset && { numberOperator: '+' })
        }
      ]
    }
  });

/** 统一使用生产模板和端口，计数器默认从零开始。每次运行创建干净的图。 */
function topology(nodes, links) {
  return {
    nodes: [fixtureNode({ kind: 'start', id: 'Start' }), ...nodes].map((node, i) => ({
      ...node,
      position: { x: i * 300, y: 0 }
    })),
    edges: links.map(([source, target, handle]) => fixtureEdge({ source, target, handle })),
    chatConfig: {
      variables: ['n', 'inner'].map((key) => ({
        key,
        label: key,
        description: '',
        type: 'input',
        valueType: 'number',
        defaultValue: 0,
        required: false
      }))
    }
  };
}

/** 不依赖独立分支完成顺序，同时排除重复派发、遗漏节点和多余的 skip 详情。 */
function executions(rows, expected, label) {
  assert.deepEqual(rows.map((r) => r.nodeId).sort(), [...expected].sort(), label);
}

function infinite() {
  return topology(
    [text('A'), text('B'), reply()],
    [
      ['Start', 'A'],
      ['A', 'B'],
      ['B', 'A'],
      ['B', 'Reply']
    ]
  );
}

export const schedulingCases = {
  async C7(context) {
    const c = await workflowItemScenario(context);
    const s = await workflowService(context, c);
    const appId = await c.create('guards', await c.load('basic-dataflow'));
    // 用真实应用承载运行时图，便于精确注入 HTTP 请求不能指定的预算和残缺依赖。
    async function check(name, graph, control, expected, error) {
      const chatId = c.run + '-' + name;
      c.record('服务调度输入', { chatId, graph, control });
      const { flat, result, runtimeControl } = await s.run({ appId, graph, chatId, control });
      assert.equal(
        result.scheduleError?.message,
        error && 'common:api_error.workflow_' + error,
        name
      );
      executions(flat, expected, name);
      assert.equal(
        runtimeControl.budget.remainingSteps,
        control.maxRunTimes - expected.length,
        name
      );
      return result;
    }
    const branch = (limit, loop) =>
      topology(
        [choose('Check', 'n', limit), text('A'), text('B'), reply()],
        [
          ['Start', 'Check'],
          ['Check', 'A', 'again'],
          ['Check', 'Reply', 'ELSE'],
          ['A', 'B'],
          ['B', loop ? 'A' : 'Reply']
        ]
      );
    await check('skip-chain', branch(0, false), { maxRunTimes: 3 }, ['Start', 'Check', 'Reply']);
    await check('skip-cycle', branch(0, true), { maxRunTimes: 3 }, ['Start', 'Check', 'Reply']);
    await check(
      'activated-cycle',
      branch(1, true),
      { maxRunTimes: 3 },
      ['Start', 'Check'],
      'dead_loop'
    );
    await check('same-port', infinite(), { maxRunTimes: 5 }, [], 'dead_loop');
    await check(
      'all-return',
      topology(
        [choose('Check'), text('A'), text('B')],
        [
          ['Start', 'Check'],
          ['Check', 'A', 'again'],
          ['Check', 'B', 'ELSE'],
          ['A', 'Check'],
          ['B', 'Check']
        ]
      ),
      { maxRunTimes: 5 },
      [],
      'dead_loop'
    );
    await check(
      'conditional',
      topology(
        [choose('Check'), text('Body'), reply()],
        [
          ['Start', 'Check'],
          ['Check', 'Body', 'again'],
          ['Body', 'Check'],
          ['Check', 'Reply', 'ELSE']
        ]
      ),
      { maxRunTimes: 4 },
      ['Start', 'Check', 'Body', 'Check'],
      'step_limit'
    );
    const missing = await check(
      'blocked',
      topology(
        [text('Missing'), text('Join'), text('Isolated')],
        [
          ['Start', 'Join'],
          ['Missing', 'Join']
        ]
      ),
      { maxRunTimes: 3 },
      ['Start'],
      'blocked'
    );
    assert.deepEqual(missing.workflowRuntimeSummary.blocked, [
      { target: ['Join'], missing: ['Missing|Missing-source-right|Join|Join-target-left#0'] }
    ]);
    await check(
      'operations',
      topology([], []),
      { maxRunTimes: 1, remainingOperations: 1 },
      [],
      'operation_limit'
    );
    await check(
      'timeout',
      topology([], []),
      { maxRunTimes: 1, deadline: Date.now() - 1 },
      [],
      'timeout'
    );
    return '跳过链、整环跳过、激活拦截、两种必死环、条件环耗尽、缺边、操作上限与超时均核对实际派发和剩余步数。';
  },
  async C8(context) {
    const c = await workflowItemScenario(context);
    const graph = topology(
      [
        select(),
        text('Stock'),
        text('Notify', '通知:{{$Select.selectResult$}}'),
        text('Join', '汇合:{{$Notify.system_text$}}'),
        reply('发货:{{$Select.selectResult$}}')
      ],
      [
        ['Start', 'Select'],
        ['Start', 'Stock'],
        ['Select', 'Select', 'back'],
        ['Select', 'Notify', 'back'],
        ['Notify', 'Join'],
        ['Stock', 'Join'],
        ['Select', 'Reply', 'pass']
      ]
    );
    const appId = await c.create('approval', graph);
    const chatId = c.run + '-approval';
    const ids = [];
    for (const [round, question] of ['提交', '退回', '退回', '通过'].entries()) {
      const response = await c.complete(appId, { chatId, question, stream: true });
      success(response);
      const stored = await c.persisted(appId, chatId);
      const rows = stored.rows.map((row) => row.data);
      const notices = Math.min(round, 2);
      assert.deepEqual(
        rows.filter((row) => row.nodeId === 'Notify').map((row) => row.textOutput),
        Array(notices).fill('通知:退回')
      );
      for (const id of ['Start', 'Stock'])
        assert.equal(rows.filter((r) => r.nodeId === id).length, 1, id);
      const final = round === 3;
      for (const id of ['Join', 'Reply'])
        assert.equal(rows.filter((r) => r.nodeId === id).length, Number(final), id);
      const cards = stored.items
        .at(-1)
        .value.map((v) => v.interactive)
        .filter(Boolean);
      assert.deepEqual(
        cards.map((card) => card.status),
        [...Array(round).fill('submitted'), ...(!final ? ['pending'] : [])]
      );
      assert.ok(cards.every((card) => card.type === 'userSelect' && card.interruptId));
      if (!final) ids.push(cards.at(-1).interruptId);
      assert.deepEqual(
        cards.map((card) => card.interruptId),
        ids
      );
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(rows.filter((r) => r.nodeId === 'Select').length, round);
      if (!final) {
        assert.ok(!response.text.includes('发货'));
      } else {
        assert.equal(response.text.trim(), '发货:通过');
        assert.equal(rows.find((r) => r.nodeId === 'Join').textOutput, '汇合:');
      }
    }
    return '同一聊天连续退回两次后通过，通知逐轮执行，备货不重跑，发货和跨作用域汇合仅在最后执行一次。';
  },
  async C9(context) {
    const c = await workflowItemScenario(context);
    const graph = topology(
      [
        text('Edit'),
        select(),
        text('Notify', '通知:{{$Select.selectResult$}}'),
        reply('发货:{{$Select.selectResult$}}')
      ],
      [
        ['Start', 'Edit'],
        ['Edit', 'Select'],
        ['Select', 'Notify', 'back'],
        ['Notify', 'Edit'],
        ['Select', 'Reply', 'pass']
      ]
    );
    const appId = await c.create('cursor', graph);
    const { nodes, edges } = toDebugRuntimeGraph(graph);
    const debug = success(
      await c.request({
        route: '/api/core/workflow/debug',
        body: {
          appId,
          nodes: nodes.map((n) => ({ ...n, isEntry: n.nodeId === 'Select' })),
          edges,
          chatConfig: graph.chatConfig,
          variables: {},
          chatId: c.run + '-middle',
          query: []
        }
      })
    );
    assert.ok(debug.nodeResponses.Select.interactiveResponse);
    assert.equal(debug.nodeResponses.Edit.type, 'skip');
    assert.equal(debug.nodeResponses.Notify.type, 'skip');
    executions(
      Object.values(debug.nodeResponses).filter((r) => r.type === 'run'),
      ['Select'],
      '中段调试'
    );
    const s = await workflowService(context, c);
    const { createWorkflowCheckpointContext } = s.load(
      'packages/service/core/workflow/checkpoint/context.ts'
    );
    const run = (name, checkpoint, answer, current = graph) =>
      s.run({
        appId,
        graph: current,
        chatId: c.run + '-' + name,
        extra: {
          checkpointContext: createWorkflowCheckpointContext({ checkpoint }),
          query: [{ type: 'text', text: { content: answer } }]
        }
      });
    const first = await run('first', undefined, '提交');
    const snapshot = ({ scopes, pendingInterrupts }) =>
      JSON.parse(JSON.stringify({ scopes, pendingInterrupts }));
    const cursor = snapshot(first.result.workflowSuspendResult);
    assert.ok(cursor.scopes.root.dag.schedule);
    const changed = structuredClone(graph);
    changed.edges.pop();
    const rejected = await run('changed', snapshot(cursor), '退回', changed);
    assert.equal(
      rejected.result.scheduleError?.message,
      'common:api_error.workflow_checkpoint_plan'
    );
    executions(rejected.flat, [], '变图不得派发');
    const again = await run('again', snapshot(cursor), '退回');
    assert.equal(again.flat.find((row) => row.nodeId === 'Notify')?.textOutput, '通知:退回');
    const legacy = snapshot(cursor);
    delete legacy.scopes.root.dag.schedule;
    for (const [name, checkpoint] of [
      ['legacy', legacy],
      ['current', snapshot(again.result.workflowSuspendResult)]
    ]) {
      const done = await run(name, checkpoint, '通过');
      assert.equal(done.result.scheduleError, undefined);
      executions(done.flat, ['Select', 'Reply'], name);
      assert.equal(done.flat.find((row) => row.nodeId === 'Reply').textOutput, '发货:通过');
    }
    return '直接调试中段可出卡，变图恢复在执行前拒绝，原游标仍可恢复，回边和最终出口读到各自轮次的选择，旧断点不重跑上游。';
  },
  async C10(context) {
    const c = await workflowItemScenario(context);
    const outer = [count('Outer', 'n'), choose('OuterTest')];
    const inner = [count('Inner', 'inner'), choose('InnerTest', 'inner')];
    const end = reply('{{$VARIABLE_NODE_ID.n$}}/{{$VARIABLE_NODE_ID.inner$}}');
    const variants = [
      [
        'nested',
        topology(
          [...outer, ...inner, count('Reset', 'inner', true), end],
          [
            ['Start', 'Outer'],
            ['Outer', 'Reset'],
            ['Reset', 'Inner'],
            ['Inner', 'InnerTest'],
            ['InnerTest', 'Inner', 'again'],
            ['InnerTest', 'OuterTest', 'ELSE'],
            ['OuterTest', 'Outer', 'again'],
            ['OuterTest', 'Reply', 'ELSE']
          ]
        ),
        ['Outer', 'Reset', 'Inner', 'InnerTest', 'Inner', 'InnerTest', 'OuterTest']
      ],
      [
        'independent',
        topology(
          [...outer, ...inner, end],
          [
            ['Start', 'Outer'],
            ['Start', 'Inner'],
            ['Outer', 'OuterTest'],
            ['Inner', 'InnerTest'],
            ['InnerTest', 'Inner', 'again'],
            ['InnerTest', 'Reply', 'ELSE'],
            ['OuterTest', 'Outer', 'again'],
            ['OuterTest', 'Reply', 'ELSE']
          ]
        ),
        ['Outer', 'Inner', 'OuterTest', 'InnerTest']
      ],
      [
        'cross',
        topology(
          [outer[0], inner[0], choose('Both'), end],
          [
            ['Start', 'Outer'],
            ['Start', 'Inner'],
            ['Outer', 'Both'],
            ['Inner', 'Both'],
            ['Both', 'Outer', 'again'],
            ['Both', 'Inner', 'again'],
            ['Both', 'Reply', 'ELSE']
          ]
        ),
        ['Outer', 'Inner', 'Both']
      ]
    ];
    for (const [name, graph, round] of variants) {
      const appId = await c.create(name, graph);
      const chatId = c.run + '-' + name;
      const response = await c.complete(appId, { chatId, stream: true });
      success(response);
      const stored = await c.persisted(appId, chatId);
      const rows = stored.rows.map((row) => row.data);
      executions(rows, ['Start', ...round, ...round, 'Reply'], name);
      assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
      assert.equal(response.text.trim(), '2/2', name);
      const { n, inner } = stored.chats[0].variables;
      assert.deepEqual([n, inner], [2, 2]);
    }
    return '嵌套重置、两个独立循环汇合和双入口交叉回连均核对真实实例集合、最终变量与唯一出口。';
  },
  async C11(context) {
    const c = await workflowItemScenario(context);
    const appId = await c.create('translated-error', infinite());
    for (const version of ['v1', 'v2']) {
      for (const stream of [false, true]) {
        for (const locale of [null, 'zh-CN']) {
          const chatId = [c.run, version, stream, locale ?? 'default'].join('-');
          const response = await c.complete(appId, { chatId, version, stream, locale });
          const message =
            locale === 'zh-CN'
              ? '工作流存在死循环，请修改后重试'
              : 'The workflow contains an infinite loop. Fix it and try again.';
          assert.ok(response.error, chatId);
          assert.ok(!response.raw.includes('common:api_error.'));
          if (stream) {
            assert.equal(response.http, 200);
            assert.deepEqual(
              response.events.filter((e) => e.event === 'error').map((e) => e.data.message),
              [message]
            );
            assert.equal(response.done, false);
          } else {
            assert.equal(response.http, 200);
            assert.equal(response.json.error, message);
          }
          assert.equal((await c.persisted(appId, chatId)).rows.length, 0);
        }
      }
    }
    return 'v1/v2、流式/非流式及无语言 Cookie/中文八种组合均返回翻译后的死循环错误，未执行节点。';
  }
};
