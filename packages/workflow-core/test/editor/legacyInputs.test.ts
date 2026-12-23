import { hydrateWorkflowEditor } from '../../src/editor/runtime';
import { validateWorkflowSnapshot } from '../../src/validation/document';
import { describe, it, expect } from 'vitest';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import {
  serializeWorkflowEditor,
  migrateStoreWorkflow
} from '@fastgpt/global/common/workflow/editor/protocol';
import { VARIABLE_NODE_ID } from '@fastgpt/global/core/workflow/constants';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { filterAgentGeneratedToolParams } from '@fastgpt/global/core/app/formEdit/utils';
import { compileToolRuntime, mergeToolRuntimeParams } from '@fastgpt/global/core/app/tool/runtime';
import { UserInputFormItemSchema } from '@fastgpt/global/core/workflow/template/system/interactive/type';

const edge = {
  source: 'start',
  target: 'target',
  sourceHandle: 'start-source-right',
  targetHandle: 'target-target-left'
};
const graph = (flowNodeType: string, input: Record<string, unknown>) => ({
  nodes: [
    {
      nodeId: 'start',
      flowNodeType: 'workflowStart',
      outputs: [{ key: 'userChatInput', valueType: 'string' }]
    },
    { nodeId: 'target', flowNodeType, inputs: [{ renderTypeList: ['hidden'], ...input }] }
  ],
  edges: [edge],
  chatConfig: { variables: [{ key: 'city', type: 'input', valueType: 'string' }] }
});

/** 两个入口分别读取旧图，保存再打开时不得丢失模式或更改端口。 */
const roundTrip = (data: Parameters<typeof migrateWorkflowToCurrent>[0]) => {
  const stored = migrateWorkflowToCurrent(structuredClone(data));
  const editor = migrateStoreWorkflow(structuredClone(data));
  expect(editor).toEqual(stored);
  expect(migrateStoreWorkflow(editor)).toEqual(editor);
  expect(migrateWorkflowToCurrent(stored)).toEqual(stored);
  const saved = serializeWorkflowEditor(hydrateWorkflowEditor(data));
  const opened = hydrateWorkflowEditor(migrateWorkflowToCurrent(saved));
  expect(opened.getNode('target')?.inputs).toEqual(stored.nodes[1].inputs);
  expect(serializeWorkflowEditor(opened).edges).toEqual(stored.edges);
  return stored;
};

describe('旧版 V2 工作流输入', () => {
  const history = {
    key: 'history',
    valueType: 'chatHistory',
    value: [VARIABLE_NODE_ID, 'histories'],
    renderTypeList: ['numberInput', 'reference']
  };

  it('普通子应用恢复系统历史引用，保留显式选择和旧下标', () => {
    for (const mode of [{}, { selectedType: 'reference' }, { selectedTypeIndex: 1 }]) {
      const stored = roundTrip(graph('appModule', { ...history, ...mode }));
      expect(stored.nodes[1].inputs[0]).toMatchObject({
        selectedType: 'reference',
        value: history.value
      });
    }
  });

  it('保留显式数字模式、未知控件和非系统历史输入的数字回退', () => {
    for (const override of [
      { selectedType: 'numberInput' },
      { selectedType: 'unknown-control' },
      { selectedType: null },
      { selectedTypeIndex: 0 },
      { renderTypeList: ['numberInput'] },
      { renderTypeList: ['unknown-control', 'numberInput', 'reference'] },
      { valueType: 'string' },
      { value: 0 },
      { value: null },
      { value: [VARIABLE_NODE_ID, 'city'] },
      { value: ['other', 'histories'] },
      { value: [...history.value, 'extra'] },
      { isToolParam: true },
      { defaultToAgentGenerated: true }
    ]) {
      const stored = roundTrip(graph('appModule', { ...history, ...override }));
      expect(stored.nodes[1].inputs[0].selectedType, JSON.stringify(override)).toBe('numberInput');
    }
  });

  it('跳过重复历史输入、工具调用和其他节点', () => {
    const duplicate = graph('appModule', history);
    duplicate.nodes[1].inputs?.push({ ...history });
    const tool = graph('appModule', history);
    tool.edges = [{ ...edge, targetHandle: 'selectedTools', sourceHandle: 'selectedTools' }];
    for (const data of [duplicate, tool, graph('chatNode', history)]) {
      for (const input of roundTrip(data).nodes[1].inputs) {
        expect(input.selectedType).toBe('numberInput');
      }
    }
  });

  it('优先按 chatConfig 判断 histories 同名变量，缺省时才读取旧引导配置', () => {
    const variables = [{ key: 'histories', label: 'history', type: 'input', valueType: 'string' }];
    const { nodes, edges } = graph('appModule', history);
    const guide = graph('userGuide', { key: 'variables', value: variables });
    const legacy = { nodes: [...nodes, { ...guide.nodes[1], nodeId: 'guide' }], edges };
    for (const data of [
      { nodes, edges, chatConfig: { variables } },
      legacy,
      { ...legacy, chatConfig: { variables: null } }
    ]) {
      expect(roundTrip(data).nodes[1].inputs[0].selectedType).toBe('numberInput');
    }
    const stored = roundTrip({ ...legacy, chatConfig: { variables: [] } });
    expect(stored.nodes[1].inputs[0].selectedType).toBe('reference');
  });

  const update = { variable: [VARIABLE_NODE_ID, 'city'], valueType: 'string' };
  const assignment = (value: unknown[]) => graph('variableUpdate', { key: 'updateList', value });

  it('只恢复已声明变量的非空手填文本和可见的同类型引用', () => {
    const manual = { ...update, value: ['', '北京'] };
    const reference = { ...update, value: ['start', 'userChatInput'] };
    const unchanged = [
      { ...manual, renderType: 'reference' },
      { ...reference, renderType: 'input' },
      { ...manual, variable: [VARIABLE_NODE_ID, 'missing'] },
      { ...manual, valueType: 'number' },
      { ...update },
      ...[null, ['', ''], [''], [], ['missing', 'text'], ['start', 'missing']].map((value) => ({
        ...update,
        value
      }))
    ];
    const legacy = assignment([manual, reference, ...unchanged]);
    const expected = [
      { ...manual, renderType: 'input' },
      { ...reference, renderType: 'reference' },
      ...unchanged
    ];
    const current = assignment(expected);
    const migrated = roundTrip(legacy);
    expect(migrated).toEqual(migrateWorkflowToCurrent(current));
    expect(migrated.nodes[1].inputs[0].value).toEqual(expected);
    expect(manual).not.toHaveProperty('renderType');
  });

  it('应用变量与系统变量重名时不推断赋值模式', () => {
    const variable = [VARIABLE_NODE_ID, 'histories'];
    const updates = [
      { ...update, variable, value: ['', '北京'] },
      { ...update, variable, value: ['start', 'userChatInput'] }
    ];
    const data = assignment(updates);
    data.chatConfig.variables[0].key = 'histories';
    const stored = roundTrip(data);
    const options = hydrateWorkflowEditor(stored).getReferenceOptions({ nodeId: 'target' });
    expect(options).toContainEqual(
      expect.objectContaining({ reference: variable, sourceType: 'chatHistory' })
    );
    expect(stored.nodes[1].inputs[0].value).toEqual(updates);
  });

  it('不推断断开、跨容器、输出失效或类型不符的引用', () => {
    const value = [{ ...update, value: ['start', 'userChatInput'] }];
    const data = assignment(value);
    for (const source of [
      { parentNodeId: 'other' },
      { outputs: [{ key: 'userChatInput', valueType: 'string', invalid: true }] },
      { outputs: [{ key: 'userChatInput', valueType: 'number' }] },
      { outputs: [{ key: 'userChatInput' }] },
      { outputs: [...(data.nodes[0].outputs ?? []), { key: 'userChatInput', valueType: 'string' }] }
    ]) {
      const { nodes } = migrateWorkflowToCurrent({
        ...data,
        nodes: [{ ...data.nodes[0], ...source }, data.nodes[1]]
      });
      expect(nodes[1].inputs[0].value).toEqual(value);
    }
    expect(migrateWorkflowToCurrent({ ...data, edges: [] }).nodes[1].inputs[0].value).toEqual(
      value
    );
  });

  it.each([
    { catchError: true, sourceHandle: 'start-source_catch-right', visible: true },
    { catchError: true, sourceHandle: 'start-source-right', visible: false },
    { catchError: false, sourceHandle: 'start-source_catch-right', visible: false },
    { catchError: undefined, sourceHandle: 'start-source-right', visible: true }
  ])(
    '按迁移后的异常路径恢复引用 ($catchError, $sourceHandle)',
    ({ catchError, sourceHandle, visible }) => {
      const reference = ['start', 'error'];
      const item = { ...update, value: reference };
      const data = assignment([item]);
      Object.assign(data.nodes[0], {
        flowNodeType: 'httpRequest468',
        catchError,
        outputs: [{ key: 'error', type: 'error', valueType: 'string' }]
      });
      data.edges = [{ ...edge, sourceHandle }];
      const stored = roundTrip(data);
      const editor = hydrateWorkflowEditor(stored);
      expect(
        editor
          .getReferenceOptions({ nodeId: 'target' })
          .some(({ reference }) => reference[0] === 'start' && reference[1] === 'error')
      ).toBe(visible);
      expect(stored.nodes[1].inputs[0].value).toEqual([
        visible ? { ...item, renderType: 'reference' } : item
      ]);
    }
  );

  it('首次载入就按 IF 的新出口判断上游可见性', () => {
    const item = { ...update, value: ['start', 'userChatInput'] };
    const data = assignment([item]);
    const branch = graph('ifElseNode', {
      key: 'ifElseList',
      value: [{ branchId: 'hit', condition: 'AND', list: [] }]
    }).nodes[1];
    data.nodes.push({ ...branch, nodeId: 'branch' });
    data.edges = [
      { ...edge, target: 'branch', targetHandle: 'branch-target-left' },
      { ...edge, source: 'branch', sourceHandle: 'branch-source-IF' }
    ];
    const stored = roundTrip(data);
    expect(stored.edges[1].sourceHandle).toBe('branch-source-hit');
    expect(stored.nodes[1].inputs[0].value).toEqual([{ ...item, renderType: 'reference' }]);
  });

  it('省略表单四个可选数值限制的空串、null 与 undefined，保留 0、合法数值及非法非空值', () => {
    const limitVariants: Array<
      Partial<Record<'maxLength' | 'minLength' | 'max' | 'min', unknown>>
    > = [
      { maxLength: '', minLength: '', max: '', min: '' },
      { maxLength: null, minLength: null, max: null, min: null },
      { maxLength: undefined, minLength: undefined, max: undefined, min: undefined },
      { maxLength: 0, minLength: 0, max: 0, min: 0 },
      { maxLength: 100, minLength: 1, min: -5, max: 10 },
      {}
    ];
    const fields = limitVariants.map((field, i) => ({
      key: 'name' + i,
      label: 'name',
      type: 'input',
      valueType: 'string',
      required: true,
      value: '用户值',
      ...field
    }));
    const form = (value: unknown[]) =>
      graph('formInput', { key: 'userInputForms', value, renderTypeList: ['custom'] });
    const data = form(fields);
    data.nodes[1].outputs = fields.map(({ key }) => ({ key, valueType: 'string' }));
    const stored = roundTrip(data);
    const forms = stored.nodes[1].inputs[0].value;
    const expected = fields.map((field, i) => {
      if (i > 2) return structuredClone(field);
      const { maxLength: _ml, minLength: _minl, max: _max, min: _min, ...rest } = field;
      return rest;
    });
    expect(forms).toStrictEqual(expected);
    if (!Array.isArray(forms)) throw new Error('expected userInputForms to be an array');
    for (const i of [0, 1, 2]) {
      for (const limitKey of ['maxLength', 'minLength', 'max', 'min']) {
        expect(Object.hasOwn(forms[i], limitKey)).toBe(false);
      }
    }
    expect(UserInputFormItemSchema.array().parse(forms)).toEqual(expected);
    expect(
      validateWorkflowSnapshot({
        nodes: stored.nodes.map((node) => ({ data: node })),
        edges: stored.edges,
        chatConfig: stored.chatConfig
      }).diagnostics
    ).toEqual([]);
    // 迁移不原地修改调用方传入的原始表单字段对象。
    expect(fields[0].maxLength).toBe('');
    expect(fields[1].maxLength).toBeNull();
    expect(Object.hasOwn(fields[2], 'maxLength')).toBe(true);

    // 旧版运行时会推导 valueType，迁移表单配置时不能提前补写。
    const untyped = form([{ type: 'numberInput', min: null }, null]);
    expect(migrateWorkflowToCurrent(untyped).nodes[1].inputs[0].value).toStrictEqual([
      { type: 'numberInput' },
      null
    ]);

    // 非法非空数值限制不被误删，仍由严格 schema 与工作流校验拦截。
    const invalidFields = [
      {
        key: 'bad',
        label: 'bad',
        type: 'numberInput',
        valueType: 'number',
        required: false,
        min: 'not-a-number'
      }
    ];
    const invalidGraph = form(invalidFields);
    invalidGraph.nodes[1].outputs = [{ key: 'bad', valueType: 'number' }];
    const migratedInvalid = migrateWorkflowToCurrent(invalidGraph);
    expect(migratedInvalid.nodes[1].inputs[0].value).toEqual(invalidFields);
    expect(
      UserInputFormItemSchema.array().safeParse(migratedInvalid.nodes[1].inputs[0].value).success
    ).toBe(false);
    expect(
      validateWorkflowSnapshot({
        nodes: migratedInvalid.nodes.map((node) => ({ data: node })),
        edges: migratedInvalid.edges,
        chatConfig: migratedInvalid.chatConfig
      }).diagnostics
    ).toContainEqual(
      expect.objectContaining({
        code: WorkflowDiagnosticCodeEnum.inputValueSchemaInvalid,
        nodeId: 'target',
        inputKey: 'userInputForms'
      })
    );
  });

  const count = {
    key: 'parallelRunMaxConcurrency',
    renderTypeList: ['numberInput'],
    valueType: 'number',
    canAgentGenerated: false,
    defaultValue: 5
  };
  it.each([
    ['parallelRunMaxConcurrency', '42', 42],
    ['parallelRunMaxRetryTimes', '0', 0],
    ['parallelRunMaxRetryTimes', '5', 5]
  ] as const)('恢复并行节点 %s 的整数 %s', (key, value, expected) => {
    const data = graph('parallelRun', { ...count, key, value });
    const stored = roundTrip(data);
    expect(stored).toEqual(
      migrateWorkflowToCurrent(graph('parallelRun', { ...count, key, value: expected }))
    );
    expect(stored.nodes[1].inputs[0]).toMatchObject({ value: expected, defaultValue: 5 });
  });
  it.each([{ selectedType: 'reference' }, { selectedTypeIndex: 2 }])(
    '重复迁移时不将回退模式当作手填确认 %o',
    (selection) => {
      const data = graph('parallelRun', { ...count, ...selection, value: '42' });
      expect(roundTrip(data).nodes[1].inputs[0].value).toBe('42');
    }
  );

  it('不转换含义不明确、越界或非手填的数字', () => {
    const inputs = [
      ...['0042', '9007199254740993', 'Infinity', 'false', '', '{{var}}', '0', '1.5'].map(
        (value) => ({ ...count, value })
      ),
      ...[
        { key: 'other' },
        { valueType: undefined },
        { renderTypeList: ['hidden'] },
        { max: 4 },
        { key: 'parallelRunMaxRetryTimes' }
      ].map((overrides) => ({ ...count, value: '42', ...overrides })),
      { ...count, renderTypeList: ['reference'], value: ['start', 'userChatInput'] }
    ];
    const data = graph('parallelRun', count);
    const { nodes } = migrateWorkflowToCurrent({
      ...data,
      nodes: [data.nodes[0], { ...data.nodes[1], inputs }]
    });
    expect(nodes[1].inputs.map((input) => input.value)).toEqual(inputs.map((input) => input.value));
  });

  const tool = (node: string, key: string, overrides: Record<string, unknown>) => {
    const data = graph(node, {
      key,
      renderTypeList: ['reference', 'textarea'],
      canAgentGenerated: true,
      defaultToAgentGenerated: true,
      toolDescription: 'query',
      ...overrides
    });
    data.nodes[0].flowNodeType = 'tools';
    data.edges = [{ ...edge, sourceHandle: 'selectedTools', targetHandle: 'selectedTools' }];
    return data;
  };

  it.each([
    { selectedType: null, isToolParam: 'true', defaultToAgentGenerated: undefined },
    { selectedType: 'unknown-control', defaultToAgentGenerated: 1 }
  ])('旧模式为 $selectedType 时，子应用工具重开后仍由 Agent 提供历史轮数', (options) => {
    const data = tool('appModule', history.key, { ...history, value: 6, ...options });
    const { inputs } = roundTrip(data).nodes[1];
    expect(inputs[0].selectedType).toBe('agentGenerated');
    const runtime = compileToolRuntime({ toolId: 'child', name: 'child', inputs });
    expect(runtime.agentGeneratedKeys).toContain('history');
    expect(mergeToolRuntimeParams({ ...runtime, aiParams: { history: 2 } })).toEqual({
      history: 2
    });
  });

  it.each([
    ['datasetSearchNode', 'userChatInput', 'datasetSearchInput'],
    ['contentExtract', 'content', 'content']
  ])('保留 %s 的 Agent 默认参数', (node, key, current) => {
    for (const options of [
      {},
      { selectedTypeIndex: 0 },
      { isToolParam: true, defaultToAgentGenerated: undefined }
    ]) {
      const data = tool(node, key, options);
      const { nodes, edges } = roundTrip(data);
      expect(edges).toEqual(data.edges);
      const { inputs } = nodes[1];
      expect(inputs[0]).toMatchObject({
        key: current,
        selectedType: 'agentGenerated',
        renderTypeList: ['agentGenerated', 'reference', 'textarea']
      });
      expect(filterAgentGeneratedToolParams({ inputs, params: { [current]: '上海' } })).toEqual({
        [current]: '上海'
      });
    }
  });
  it('不覆盖搜索词、引用、显式选择或禁用生成的配置', () => {
    for (const options of [
      { value: '北京' },
      { defaultValue: '北京' },
      { selectedType: 'textarea' },
      { canAgentGenerated: false },
      { defaultToAgentGenerated: false, isToolParam: true }
    ]) {
      const data = tool('datasetSearchNode', 'userChatInput', {
        renderTypeList: ['input', 'reference', 'textarea'],
        ...options
      });
      const input = roundTrip(data).nodes[1].inputs[0];
      expect(input.selectedType).toBe('input');
      expect(input.value).toBe(options.value);
      expect(input.defaultValue).toBe(options.defaultValue);
    }
    const empty = tool('datasetSearchNode', 'userChatInput', { value: [] });
    expect(roundTrip(empty).nodes[1].inputs[0]).toMatchObject({
      selectedType: 'agentGenerated',
      value: []
    });
    const reference = [VARIABLE_NODE_ID, 'city'];
    const data = tool('datasetSearchNode', 'userChatInput', { value: reference });
    expect(roundTrip(data).nodes[1].inputs[0]).toMatchObject({
      selectedType: 'reference',
      value: [reference]
    });
    const plain = tool('datasetSearchNode', 'userChatInput', {
      renderTypeList: ['input', 'reference']
    });
    plain.edges = [edge];
    expect(roundTrip(plain).nodes[1].inputs[0].selectedType).toBe('input');
  });

  it('保留重复连线、HTTP 不同方向及异常出口的顺序和数量', () => {
    const data = graph('answerNode', { key: 'answerText', value: 'ok' });
    Object.assign(data.nodes[0], { flowNodeType: 'httpRequest468', catchError: true });
    data.edges = [
      edge,
      { ...edge },
      { ...edge, sourceHandle: 'start-source-bottom' },
      { ...edge, sourceHandle: 'start-source_catch-right' }
    ];
    expect(roundTrip(data).edges).toEqual(data.edges);
  });
});
