import assert from 'node:assert/strict';
import { runNodeCase } from '../../../support/runtime.mjs';
import { success } from '../../../support/scenario.mjs';
import { workflowItemScenario } from './workflow-api.mjs';
import { fixtureEdge, fixtureNode, toDebugRuntimeGraph } from './workflow-fixtures.mjs';

// 关闭捕获时一并移除异常出口及其引用，保持正常出口和待测的失败路径。
function disableCatch(graph) {
  graph.nodes.find((node) => node.nodeId === 'Fail').catchError = false;
  graph.nodes = graph.nodes.filter((node) => node.nodeId !== 'Caught');
  graph.edges = graph.edges.filter((edge) => edge.target !== 'Caught');
}

// 容器数组输入是引用端口，通过内部变量传递原始数组，保留空数组和各类假值。
function bindContainerItems(graph, values) {
  const input = graph.nodes
    .find((node) => node.nodeId === 'Container')
    .inputs.find((input) => ['loopRunInputArray', 'loopInputArray'].includes(input.key));
  graph.chatConfig.variables.push({
    key: 'items',
    label: 'Items',
    description: '',
    type: 'internal',
    valueType: 'arrayAny',
    defaultValue: values ?? input.value
  });
  input.value = ['VARIABLE_NODE_ID', 'items'];
}

const handlers = {
  async C1(context) {
    const c = await workflowItemScenario(context);
    const appId = await c.create('protocols', await c.load('input-precedence'));
    for (const version of ['v1', 'v2'])
      for (const stream of [false, true])
        for (const falsy of [false, true]) {
          const chatId = `${c.run}-${version}-${stream}-${falsy}`;
          const result = await c.complete(appId, {
            chatId,
            version,
            stream,
            extra: { variables: falsy ? { n: 0, flag: false, text: '' } : {} }
          });
          success(result);
          assert.equal(
            result.text,
            falsy
              ? '\na=A0|b=B0|stamp=S0|n=0|flag=false|text='
              : '\na=A0|b=B0|stamp=S0|n=9|flag=true|text=seed'
          );
          const stored = await c.persisted(appId, chatId);
          assert.equal(stored.chats.length, 1);
          assert.equal(stored.items.filter((item) => item.obj === 'AI').length, 1);
          assert.equal(stored.chats[0].variables.n, falsy ? 0 : 9);
          assert.equal(stored.chats[0].variables.flag, !falsy);
          assert.equal(stored.chats[0].variables.text, falsy ? '' : 'seed');
        }
    const emptyId = await c.create('empty-input', await c.load('empty-input'));
    const empty = await c.complete(emptyId, { chatId: c.run + '-empty', question: '' });
    success(empty);
    assert.equal(empty.text, '\nEMPTY-OK');
    return 'v1/v2 × stream false/true × 默认/假值共 8 变体及空文本入口均真实完成；已逐项核对持久化。';
  },
  async C2(context) {
    const c = await workflowItemScenario(context);
    for (const mode of ['caught', 'uncaught', 'success']) {
      const graph = await c.load('error-routing');
      const source = graph.nodes.find((node) => node.nodeId === 'Fail');
      if (mode === 'success')
        source.inputs.find((input) => input.key === 'system_httpReqUrl').value =
          context.fixture.workflowRuntime.gateUrl + '/count';
      if (mode === 'uncaught') {
        disableCatch(graph);
        // 独立旁路成功不能覆盖另一条入边的失败，汇合和它的下游都不能执行。
        graph.nodes.push(
          ...['Side', 'Tail'].map((id) =>
            fixtureNode({ kind: 'text', id, values: { system_textareaInput: id } })
          )
        );
        graph.edges.push(
          fixtureEdge({ source: 'Start', target: 'Side' }),
          fixtureEdge({ source: 'Side', target: 'Normal' }),
          fixtureEdge({ source: 'Normal', target: 'Tail' })
        );
      }
      const appId = await c.create('error-' + mode, graph);
      const chatId = c.run + '-' + mode;
      const result = await c.complete(appId, { chatId, stream: true });
      const actual = result.events
        .filter((event) => event.event === 'flowNodeResponse')
        .map((event) => event.data.nodeId);
      c.record('错误路由实际节点集合', { mode, actual });
      assert.equal(actual.includes('Caught'), mode === 'caught');
      assert.equal(actual.includes('Normal'), mode === 'success');
      if (mode !== 'uncaught') success(result);
      const stored = await c.persisted(appId, chatId);
      assert.equal(stored.chats.length, 1);
      assert.equal(stored.chats[0].errorCount, mode === 'uncaught' ? 1 : 0);
      if (mode === 'uncaught') {
        assert.deepEqual(stored.rows.map((row) => row.data.nodeId).sort(), [
          'Fail',
          'Side',
          'Start'
        ]);
        assert.equal(stored.rows.find((row) => row.data.nodeId === 'Side').data.textOutput, 'Side');
        assert.ok(
          stored.rows.some((row) => row.data.nodeId === 'Fail' && row.data.errorText),
          '未捕获错误必须保留失败详情'
        );
      }
      assert.ok(!JSON.stringify(result.events).includes('node:internal'), '内部堆栈不得泄漏');
    }
    return '正常、已捕获 503、未捕获 503 的后继集合与持久化失败信号已逐项对照。';
  },
  async C3(context) {
    const c = await workflowItemScenario(context);
    for (const name of ['loop-container', 'parallel-container'])
      for (const empty of [false, true]) {
        const graph = await c.load(name);
        const values = empty ? [] : [0, false, ''];
        bindContainerItems(graph, values);
        const appId = await c.create(name + '-' + empty, graph);
        const chatId = c.run + '-' + name + '-' + empty;
        const result = await c.complete(appId, { chatId, stream: true });
        success(result);
        const responses = result.events
          .filter((event) => event.event === 'flowNodeResponse')
          .map((event) => event.data);
        const starts = responses.filter((response) => response.nodeId === 'BodyStart');
        const ends = responses.filter((response) => response.nodeId === 'BodyEnd');
        assert.equal(starts.length, values.length);
        assert.equal(ends.length, values.length);
        const ordered = (items) => [...items].sort((a, b) => a.parentId.localeCompare(b.parentId));
        assert.deepEqual(
          ordered(starts).map((item) => item.loopInputValue),
          values
        );
        assert.deepEqual(
          ordered(ends).map((item) => item.loopOutputValue),
          values
        );
        const container = responses.find((response) => response.nodeId === 'Container');
        if (name === 'parallel-container') {
          assert.deepEqual(container.parallelResult, values);
          assert.deepEqual(
            container.parallelRunDetail.map((item) => ({
              index: item.index,
              data: item.data,
              success: item.success
            })),
            values.map((data, index) => ({ index, data, success: true }))
          );
        } else assert.equal(container.loopRunIterations, values.length);
        assert.equal(
          (await c.persisted(appId, chatId)).chats[0].variables.a,
          empty ? 'A0' : 'body-complete'
        );
        c.record('容器参数与实际输入输出', { name, values, starts, ends, container });
      }
    const breakGraph = await c.load('loop-break');
    bindContainerItems(breakGraph);
    const breakId = await c.create('loop-break', breakGraph);
    const breaking = await c.complete(breakId, { chatId: c.run + '-break', stream: true });
    success(breaking);
    const breakResponses = breaking.events
      .filter((event) => event.event === 'flowNodeResponse')
      .map((event) => event.data);
    assert.equal(breakResponses.filter((response) => response.nodeId === 'BodyStart').length, 1);
    assert.equal(breakResponses.filter((response) => response.nodeId === 'Break').length, 1);
    assert.equal(
      breakResponses.find((response) => response.nodeId === 'Container').loopRunIterations,
      1
    );
    return '循环/并行空数组、假值数组及首次 break 共 5 个真实变体通过；已核对任务索引、body 次数、每项输入输出与父变量。';
  },
  async C4(context) {
    const c = await workflowItemScenario(context);
    const graph = await c.load('root-variables');
    const appId = await c.create('debug-stages', graph);
    let { nodes, edges } = toDebugRuntimeGraph(graph);
    let variables = {},
      usageId,
      debugCheckpoint;
    const stages = [];
    for (let index = 0; index < 6; index++) {
      const result = await c.request({
        route: '/api/core/workflow/debug',
        body: {
          appId,
          nodes,
          edges,
          variables,
          usageId,
          debugCheckpoint,
          chatConfig: graph.chatConfig,
          chatId: c.run + '-debug',
          query: [{ text: { content: c.run } }]
        }
      });
      const data = success(result);
      const ran = Object.values(data.nodeResponses)
        .filter((item) => item.type === 'run')
        .map((item) => item.nodeId);
      stages.push(ran);
      variables = data.newVariables;
      nodes = data.memoryNodes.map((node) => ({
        ...node,
        isEntry: data.entryNodeIds.includes(node.nodeId)
      }));
      edges = data.memoryEdges;
      usageId = data.usageId;
      debugCheckpoint = data.debugCheckpoint;
      if (data.entryNodeIds.length) assert.ok(debugCheckpoint?.schedule);
      if (data.entryNodeIds.length === 0) break;
    }
    c.record('Debug 实际阶段', { stages, variables });
    assert.deepEqual(stages, [['Start'], ['Update'], ['ReadVariables']]);
    assert.equal(variables.n, 0);
    assert.equal(variables.flag, false);
    assert.equal(variables.text, '');
    const stored = await c.persisted(appId, c.run + '-debug');
    assert.equal(stored.rows.length, 0);
    const containerGraph = await c.load('parallel-container');
    bindContainerItems(containerGraph);
    const containerId = await c.create('debug-child-stages', containerGraph);
    let state = {
      ...toDebugRuntimeGraph(containerGraph),
      variables: {}
    };
    const containerStages = [];
    for (let index = 0; index < 6; index++) {
      const data = success(
        await c.request({
          route: '/api/core/workflow/debug',
          body: {
            appId: containerId,
            ...state,
            chatConfig: containerGraph.chatConfig,
            chatId: c.run + '-debug-container',
            query: [{ text: { content: c.run } }]
          }
        })
      );
      const ran = Object.values(data.nodeResponses)
        .filter((item) => item.type === 'run')
        .map((item) => item.nodeId);
      containerStages.push({ ran, responses: data.nodeResponses });
      if (ran.includes('Container')) {
        assert.ok(!ran.includes('ReadVariables'), '父级后继不得在同一 Debug 阶段执行');
        assert.ok(
          data.nodeResponses.Container.response.childResponseCount > 0,
          '子图必须真实完成并产生详情'
        );
      }
      state = {
        nodes: data.memoryNodes.map((node) => ({
          ...node,
          isEntry: data.entryNodeIds.includes(node.nodeId)
        })),
        edges: data.memoryEdges,
        variables: data.newVariables,
        usageId: data.usageId,
        debugCheckpoint: data.debugCheckpoint
      };
      if (!data.entryNodeIds.length) break;
    }
    c.record('容器 Debug 阶段', containerStages);
    assert.deepEqual(
      containerStages.map((stage) =>
        stage.ran.filter((id) => ['Start', 'Container', 'ReadVariables'].includes(id))
      ),
      [['Start'], ['Container'], ['ReadVariables']]
    );
    assert.equal((await c.persisted(containerId, c.run + '-debug-container')).rows.length, 0);
    const published = await c.complete(appId, { chatId: c.run + '-after-debug', stream: true });
    success(published);
    assert.ok(
      (await c.persisted(appId, c.run + '-after-debug')).rows.length > 0,
      'Debug 不得关闭后续发布运行的 writer'
    );
    return '根图及子容器逐阶段 Debug、真实 memory 续跑、Debug 不落详情与后续发布运行正常落库均已核对。';
  },
  async C5(context) {
    const c = await workflowItemScenario(context);
    const graph = await c.load('stream-lifecycle');
    const appId = await c.create('concurrent-isolation', graph);
    const slow = c.run + '-slow',
      fast = c.run + '-fast';
    let slowResult;
    const pending = c
      .complete(appId, {
        chatId: slow,
        question: slow,
        stream: true,
        extra: { variables: { a: 'SLOW' } }
      })
      .then((value) => {
        slowResult = value;
        return value;
      });
    context.itemFinalizers.push(async () => {
      await c.release(slow);
      await pending.catch(() => undefined);
    });
    await c.poll(async () =>
      assert.ok(
        (await c.gateObservations()).some(
          (entry) => entry.path === '/wait' && entry.body.runId === slow
        )
      )
    );
    const fastPromise = c.complete(appId, {
      chatId: fast,
      question: fast,
      stream: true,
      extra: { variables: { a: 'FAST' } }
    });
    await c.poll(async () =>
      assert.ok(
        (await c.gateObservations()).some(
          (entry) => entry.path === '/wait' && entry.body.runId === fast
        )
      )
    );
    await c.release(fast);
    const doneFast = await fastPromise;
    success(doneFast);
    assert.equal(slowResult, undefined, '另一个会话必须仍在 gate');
    await c.release(slow);
    const doneSlow = await pending;
    success(doneSlow);
    assert.equal(doneFast.text, '\nPREFIX:' + fast + '\nTAIL:' + fast);
    assert.equal(doneSlow.text, '\nPREFIX:' + slow + '\nTAIL:' + slow);
    assert.equal((await c.persisted(appId, fast)).chats[0].variables.a, 'FAST');
    assert.equal((await c.persisted(appId, slow)).chats[0].variables.a, 'SLOW');
    const failing = await c.load('error-routing');
    disableCatch(failing);
    const recoveryId = await c.create('failure-recovery', failing);
    await c.complete(recoveryId, { chatId: c.run + '-failed', stream: true });
    assert.equal((await c.persisted(recoveryId, c.run + '-failed')).chats[0].errorCount, 1);
    const recoveryGraph = await c.load('input-precedence');
    success(
      await c.request({
        route: '/api/core/app/version/publish?appId=' + recoveryId,
        body: { ...recoveryGraph, isPublish: true, versionName: 'FG-TEST recovered' }
      })
    );
    const recovered = await c.complete(recoveryId, { chatId: c.run + '-recovered', stream: true });
    success(recovered);
    assert.equal(recovered.text, '\na=A0|b=B0|stamp=S0|n=9|flag=true|text=seed');
    assert.equal((await c.persisted(recoveryId, c.run + '-recovered')).chats[0].errorCount, 0);
    return '两个独立 chatId 交错完成且变量/输出不串用；同应用失败后新发布版本的新会话正常完成，无旧错误污染。';
  },
  async C6(context) {
    const c = await workflowItemScenario(context);
    const { workflowService } = await import('./workflow-service.mjs');
    const s = await workflowService(context, c);
    const graph = await c.load('root-variables');
    const appId = await c.create('runtime-budget', graph);
    for (const [budget, depth, expected] of [
      [0, 0, []],
      [1, 0, ['Start']],
      [3, 19, ['Start', 'Update', 'ReadVariables']],
      [3, 20, []]
    ]) {
      const run = await s.run({
        appId,
        graph,
        chatId: c.run + '-control-' + budget + '-' + depth,
        control: {
          maxRunTimes: budget,
          workflowDispatchDeep: depth
        }
      });
      assert.deepEqual(
        run.flat.map((row) => row.nodeId),
        expected
      );
      assert.equal(run.runtimeControl.workflowDispatchDeep, depth, '退出后恢复原深度');
      assert.equal(run.runtimeControl.budget.remainingSteps, budget - expected.length);
      assert.equal(
        run.result.scheduleError?.message,
        depth === 20
          ? 'common:api_error.workflow_depth_limit'
          : budget < 3
            ? 'common:api_error.workflow_step_limit'
            : undefined
      );
    }
    const child = {
      nodes: [
        fixtureNode({ kind: 'start', id: 'ChildStart' }),
        fixtureNode({ kind: 'answer', id: 'ChildAnswer', values: { text: 'SHARED-OK' } })
      ],
      edges: [fixtureEdge({ source: 'ChildStart', target: 'ChildAnswer' })],
      chatConfig: {}
    };
    const childId = await c.create('budget-child', child);
    const parent = await c.load('child-parent', { __CHILD_APP_ID__: childId });
    // 该场景需要观察子节点的真实事件；模板默认禁流仅适用于其他父子输出场景。
    parent.nodes
      .find((node) => node.nodeId === 'Child')
      .inputs.find((input) => input.key === 'system_forbid_stream').value = false;
    parent.nodes = parent.nodes.filter((node) => node.nodeId !== 'ParentReply');
    parent.nodes.push(fixtureNode({ kind: 'answer', id: 'FastSibling', values: { text: 'FAST' } }));
    parent.edges = [
      fixtureEdge({ source: 'Start', target: 'Child' }),
      fixtureEdge({ source: 'Start', target: 'FastSibling' })
    ];
    const parentId = await c.create('budget-shared', parent);
    for (const budget of [3, 5]) {
      const run = await s.run({
        appId: parentId,
        graph: parent,
        chatId: c.run + '-shared-' + budget,
        control: { maxRunTimes: budget }
      });
      const events = run.events.filter((event) => event.event === 'flowNodeResponse');
      const expected = ['Start', 'FastSibling', 'Child'];
      if (budget === 5) expected.push('ChildStart', 'ChildAnswer');
      assert.deepEqual(run.flat.map((row) => row.nodeId).sort(), expected.sort());
      assert.deepEqual(events.map((event) => event.data.nodeId).sort(), expected);
      assert.equal(run.runtimeControl.workflowDispatchDeep, 0);
      assert.equal(run.runtimeControl.budget.remainingSteps, 0);
      assert.equal(
        run.result.scheduleError?.message,
        budget === 3 ? 'common:api_error.workflow_step_limit' : undefined
      );
      if (budget === 5) {
        assert.equal(events.find((e) => e.data.nodeId === 'ChildStart').parentBudget, 1);
        assert.equal(events.find((e) => e.data.nodeId === 'ChildAnswer').parentBudget, 0);
      }
    }
    return '零步、一步、深度 20/21 和父子共享预算 3/5 均按真实执行集合、事件及剩余额度验证。';
  }
};

await runNodeCase('FG-APP-WORKFLOW-068', handlers);
