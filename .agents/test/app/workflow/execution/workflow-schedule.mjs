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
const select = (id = 'Select') =>
  fixtureNode({
    kind: 'select',
    id,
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

/** 通过聊天接口逐张提交队首卡。每轮核对用户可见的卡片和持久化的待答队列。 */
async function runConversation(c, appId, name, turns) {
  const chatId = c.run + '-' + name;
  const ids = [];
  const history = [];
  let pending = [];
  for (const [index, [question, expected]] of turns.entries()) {
    const response = await c.complete(appId, {
      chatId,
      question,
      stream: true,
      extra: index ? { interruptId: pending[0].interruptId } : {}
    });
    success(response);
    const stored = await c.persisted(appId, chatId);
    const checkpoint = await c.db.collection('chat_checkpoints').findOne(
      {
        teamId: new c.ObjectId(c.fixture.teamId),
        sourceType: 'app',
        sourceId: new c.ObjectId(appId),
        chatId
      },
      { projection: { pendingInterrupts: 1 } }
    );
    const queue = checkpoint?.pendingInterrupts ?? [];
    assert.ok(queue.every((entry) => entry.interruptId));
    assert.equal(new Set(queue.map((entry) => entry.interruptId)).size, queue.length);
    c.record('本轮待答队列', { index, queue });
    assert.deepEqual(
      queue.map((entry) => entry.sourceNodeId),
      expected
    );
    for (const sibling of pending.slice(1)) {
      assert.ok(
        queue.some(
          (entry) =>
            entry.interruptId === sibling.interruptId && entry.sourceNodeId === sibling.sourceNodeId
        ),
        '未回答的卡应保留原票据'
      );
    }
    const cards = stored.items
      .at(-1)
      .value.map((v) => v.interactive)
      .filter(Boolean);
    if (expected.length) ids.push(queue[0].interruptId);
    assert.deepEqual(
      cards.map((card) => card.interruptId),
      ids
    );
    assert.deepEqual(
      cards.map((card) => card.status),
      [...Array(index).fill('submitted'), ...(expected.length ? ['pending'] : [])]
    );
    assert.equal(new Set(ids).size, ids.length);
    const rows = stored.rows.map((row) => row.data);
    history.push(rows);
    if (index === turns.length - 1) {
      assert.equal(checkpoint, null, '完成后应删除断点');
      return { rows, history, chat: stored.chats[0], answer: response.text.trim() };
    }
    assert.ok(!rows.some((row) => row.nodeId === 'Reply'), '仍有待答卡时不能执行最终回复');
    pending = queue;
  }
}

/** 按每轮持久化快照核对累计输出，避免依赖同一轮并发节点的落库顺序。 */
function textsByTurn(history, id) {
  return history.map((rows) =>
    rows
      .filter((row) => row.nodeId === id)
      .map((row) => row.textOutput)
      .sort()
  );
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
    const activated = branch(1, true);
    // 把同一出口的通知边放在闭环前，避免按连线顺序先派发通知、消耗最后一步。
    activated.nodes.push(text('Notice'));
    activated.edges.unshift(fixtureEdge({ source: 'Check', target: 'Notice', handle: 'again' }));
    await check('activated-cycle', activated, { maxRunTimes: 3 }, ['Start', 'Check'], 'dead_loop');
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
    return '跳过链、整环跳过、激活拦截、两种必死环、条件环耗尽、缺边、操作上限均核对实际派发和剩余步数。';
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
      if (round === 1 || round === 2) {
        const node = graph.nodes.find((n) => n.nodeId === 'Notify');
        if (round === 1) node.name = '退回提醒';
        else node.catchError = true;
        success(
          await c.request({
            route: '/api/core/app/version/publish?appId=' + appId,
            body: { ...graph, isPublish: true, versionName: 'FG-TEST approval ' + round }
          })
        );
        const app = await c.db.collection('apps').findOne({ _id: new c.ObjectId(appId) });
        const published = await c.db.collection('app_versions').findOne({
          _id: app.publishedVersionId,
          appId: app._id
        });
        const actual = published.nodes.find((n) => n.nodeId === node.nodeId);
        assert.equal(actual.name, node.name);
        assert.equal(Boolean(actual.catchError), round === 2);
        c.record('挂起期间重新发布', {
          version: published._id,
          name: actual.name,
          catchError: actual.catchError
        });
      }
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

    // 在独立会话挂起旧卡后，增加一个未连线的出口。新消息与重试旧卡的行为必须区分。
    const staleId = chatId + '-changed';
    const send = (question, interruptId) =>
      c.complete(appId, {
        chatId: staleId,
        question,
        stream: true,
        locale: 'zh-CN',
        extra: interruptId ? { interruptId } : {}
      });
    success(await send('提交'));
    const before = await c.persisted(appId, staleId);
    const card = before.items.at(-1).value.find((v) => v.interactive).interactive;
    assert.ok(card.interruptId);
    const options = graph.nodes
      .find((n) => n.nodeId === 'Select')
      .inputs.find((input) => input.key === 'userSelectOptions');
    options.value.push({ key: 'later', value: '稍后处理' });
    success(
      await c.request({
        route: '/api/core/app/version/publish?appId=' + appId,
        body: { ...graph, isPublish: true, versionName: 'FG-TEST approval changed' }
      })
    );
    const rejected = await send('通过', card.interruptId);
    assert.equal(rejected.done, false);
    assert.deepEqual(
      rejected.events.filter((e) => e.event === 'error').map((e) => e.data.message),
      ['工作流断点已发生变化，请重新运行']
    );
    const failed = await c.persisted(appId, staleId);
    assert.equal(
      failed.items.at(-1).value.find((v) => v.interactive).interactive.status,
      'submitted'
    );
    assert.equal(failed.rows.length, before.rows.length);
    assert.equal(
      await c.db.collection('chat_checkpoints').countDocuments({
        teamId: new c.ObjectId(c.fixture.teamId),
        sourceType: 'app',
        sourceId: new c.ObjectId(appId),
        chatId: staleId
      }),
      0
    );
    success(await send('重新提交'));
    const restarted = await c.persisted(appId, staleId);
    const next = restarted.items.at(-1).value.find((v) => v.interactive).interactive;
    assert.equal(next.status, 'pending');
    assert.notEqual(next.interruptId, card.interruptId);
    assert.equal(restarted.rows.filter((row) => row.data.nodeId === 'Start').length, 2);
    return '改名和切换错误捕获均可恢复。新增出口后旧卡报错，断点已清理，收到新消息才重新出卡。';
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
    const legacy = snapshot(cursor);
    delete legacy.scopes.root.dag.schedule;
    for (const [name, checkpoint, version] of [
      ['changed', snapshot(cursor), changed],
      ['legacy', legacy, graph]
    ]) {
      const rejected = await run(name, checkpoint, '退回', version);
      assert.equal(
        rejected.result.scheduleError?.message,
        'common:api_error.workflow_checkpoint_plan'
      );
      assert.equal(rejected.result.workflowSuspendResult, undefined);
      executions(rejected.flat, [], name);
    }
    const again = await run('again', snapshot(cursor), '退回');
    assert.equal(again.flat.find((row) => row.nodeId === 'Notify')?.textOutput, '通知:退回');
    const done = await run('current', snapshot(again.result.workflowSuspendResult), '通过');
    assert.equal(done.result.scheduleError, undefined);
    executions(done.flat, ['Select', 'Reply'], 'current');
    assert.equal(done.flat.find((row) => row.nodeId === 'Reply').textOutput, '发货:通过');
    // 两个选项都回到选择节点。每次答复只能激活对应分支并产生一张新卡。
    const menu = topology(
      [select(), text('Notify'), reply()],
      [
        ['Start', 'Select'],
        ['Select', 'Notify', 'back'],
        ['Select', 'Reply', 'pass'],
        ['Notify', 'Select'],
        ['Reply', 'Select']
      ]
    );
    const tickets = new Set();
    let previous;
    for (const [i, value] of ['提交', '退回', '通过'].entries()) {
      const turn = await run('menu-' + i, previous, value, menu);
      assert.equal(turn.result.scheduleError, undefined);
      previous = snapshot(turn.result.workflowSuspendResult);
      assert.equal(previous.pendingInterrupts.length, 1);
      const card = previous.pendingInterrupts[0];
      assert.equal(card.sourceNodeId, 'Select');
      assert.ok(card.interruptId);
      tickets.add(card.interruptId);
      executions(turn.flat, i ? ['Select', i === 1 ? 'Notify' : 'Reply'] : ['Start'], '返回菜单');
    }
    assert.equal(tickets.size, 3);
    return '中段调试出卡，变图与旧断点均拒绝且零执行，当前断点按轮恢复。全回连菜单两次答复各执行一个分支，三张卡票据不同。';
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
    const graph = infinite();
    const valid = {
      ...graph,
      edges: graph.edges.filter((e) => e.target !== 'A' || e.source !== 'B')
    };
    const appId = await c.create('translated-error', valid);
    const appQuery = { _id: new c.ObjectId(appId), teamId: new c.ObjectId(c.fixture.teamId) };
    const app = await c.db.collection('apps').findOne(appQuery);
    assert.ok(app?.publishedVersionId);
    const rejected = await c.request({
      route: '/api/core/app/version/publish?appId=' + appId,
      body: { ...graph, isPublish: true }
    });
    assert.equal(rejected.http, 400);
    assert.equal(rejected.json?.code, 400);
    const latest = await c.db.collection('apps').findOne(appQuery);
    assert.equal(String(latest.publishedVersionId), String(app.publishedVersionId));
    // 新发布已拒绝闭环。仅在本轮刚创建并登记清理的测试版本补回回边，复现存量版本。
    const seeded = await c.db
      .collection('app_versions')
      .updateOne(
        { _id: app.publishedVersionId, appId: app._id, isPublish: true },
        { $set: { edges: graph.edges } }
      );
    assert.equal(seeded.modifiedCount, 1);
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
  },
  async C12(context) {
    const c = await workflowItemScenario(context);
    const graph = topology(
      [
        text('Edit'),
        select('Legal'),
        select('Risk'),
        text('Notify'),
        reply('发货:{{$Legal.selectResult$}}/{{$Risk.selectResult$}}')
      ],
      [
        ['Start', 'Edit'],
        ['Edit', 'Legal'],
        ['Edit', 'Risk'],
        ['Legal', 'Edit', 'back'],
        ['Risk', 'Edit', 'back'],
        ['Risk', 'Notify', 'back'],
        ['Legal', 'Reply', 'pass'],
        ['Risk', 'Reply', 'pass']
      ]
    );
    const appId = await c.create('joint-approval', graph);
    const { rows, history, answer } = await runConversation(c, appId, 'joint-approval', [
      ['提交', ['Legal', 'Risk']],
      ['通过', ['Risk']],
      ['退回', ['Legal', 'Risk']],
      ['通过', ['Risk']],
      ['通过', []]
    ]);
    executions(
      rows,
      ['Start', 'Edit', 'Legal', 'Risk', 'Notify', 'Edit', 'Legal', 'Risk', 'Reply'],
      '两轮会签'
    );
    assert.deepEqual(textsByTurn(history, 'Notify'), [[], [], ['Notify'], ['Notify'], ['Notify']]);
    assert.equal(answer, '发货:通过/通过');
    return '会签一方退回后双方重审，未答票据跨请求保留，通知和最终发货各一次。';
  },
  async C13(context) {
    const c = await workflowItemScenario(context);
    const form = fixtureNode({
      kind: 'form',
      id: 'Form',
      values: {
        userInputForms: [
          { key: 'ref', label: '批次', type: 'input', valueType: 'string', required: true }
        ]
      }
    });
    form.outputs.push({
      id: 'ref',
      key: 'ref',
      label: '批次',
      type: 'static',
      valueType: 'string'
    });
    const graph = topology(
      [
        choose('Route', 'n', 1),
        form,
        text('Normalize', '{{$Form.ref$}}'),
        text('Check', '核验{{$Normalize.system_text$}}'),
        text('Archive', '归档{{$Normalize.system_text$}}'),
        select(),
        count('Reject', 'n', true),
        count('Accept', 'n'),
        reply('归档完成:{{$VARIABLE_NODE_ID.n$}}')
      ],
      [
        ['Start', 'Route'],
        ['Route', 'Form', 'again'],
        ['Form', 'Normalize'],
        ['Normalize', 'Archive'],
        ['Normalize', 'Check'],
        ['Check', 'Select'],
        ['Select', 'Reject', 'back'],
        ['Select', 'Accept', 'pass'],
        ['Reject', 'Route'],
        ['Accept', 'Route'],
        ['Route', 'Reply', 'ELSE']
      ]
    );
    const appId = await c.create('resubmit', graph);
    const { rows, history, chat, answer } = await runConversation(c, appId, 'resubmit', [
      ['提交', ['Form']],
      [JSON.stringify({ ref: 'A' }), ['Select']],
      ['退回', ['Form']],
      [JSON.stringify({ ref: 'B' }), ['Select']],
      ['通过', []]
    ]);
    const round = ['Route', 'Form', 'Normalize', 'Archive', 'Check', 'Select'];
    executions(
      rows,
      ['Start', ...round, 'Reject', ...round, 'Accept', 'Route', 'Reply'],
      '补件复核'
    );
    for (const [nodeId, prefix] of [
      ['Archive', '归档'],
      ['Check', '核验']
    ]) {
      const first = [prefix + 'A'];
      const both = [...first, prefix + 'B'];
      assert.deepEqual(textsByTurn(history, nodeId), [[], first, first, both, both]);
    }
    assert.equal(chat.variables.n, 1);
    assert.equal(answer, '归档完成:1');
    return '两次表单分别进入核验和归档，退回后再次收集，最终按更新后的变量退出。';
  },
  async C14(context) {
    const c = await workflowItemScenario(context);
    const child = topology(
      [
        select(),
        fixtureNode({
          kind: 'answer',
          id: 'Receipt',
          values: { text: '已审{{$Start.userChatInput$}}' }
        })
      ],
      [
        ['Start', 'Select'],
        ['Select', 'Select', 'back'],
        ['Select', 'Receipt', 'pass']
      ]
    );
    const childId = await c.create('line-approval', child);
    const graph = topology(
      [
        fixtureNode({
          kind: 'loop',
          id: 'Batch',
          values: {
            loopRunInputArray: ['VARIABLE_NODE_ID', 'lines'],
            childrenNodeIdList: ['Line', 'Apply']
          }
        }),
        fixtureNode({ kind: 'loopStart', id: 'Line', extra: { parentNodeId: 'Batch' } }),
        fixtureNode({
          kind: 'app',
          id: 'Apply',
          values: { userChatInput: '{{$Line.currentItem$}}', system_forbid_stream: true },
          extra: { parentNodeId: 'Batch', pluginId: childId }
        }),
        reply('批次完成')
      ],
      [
        ['Start', 'Batch'],
        ['Line', 'Apply'],
        ['Batch', 'Reply']
      ]
    );
    graph.chatConfig.variables.push({
      key: 'lines',
      label: 'Lines',
      valueType: 'arrayString',
      type: 'internal',
      defaultValue: ['A', 'B']
    });
    const appId = await c.create('batch-approval', graph);
    const { rows, history, answer } = await runConversation(c, appId, 'batch-approval', [
      ['提交', ['Select']],
      ['退回', ['Select']],
      ['通过', ['Select']],
      ['通过', []]
    ]);
    assert.deepEqual(textsByTurn(history, 'Receipt'), [[], [], ['已审A'], ['已审A', '已审B']]);
    for (const [id, n] of [
      ['Line', 2],
      ['Select', 3],
      ['Reply', 1]
    ])
      assert.equal(rows.filter((r) => r.nodeId === id).length, n, id);
    assert.equal(answer, '批次完成');
    return '循环中逐项调用子应用，首项退回不跳项，次项使用新卡，父图最终只回复一次。';
  }
};
