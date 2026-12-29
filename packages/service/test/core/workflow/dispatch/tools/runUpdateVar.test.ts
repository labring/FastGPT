import { hydrateWorkflowEditor } from '@fastgpt/workflow-core/src/editor/runtime';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { serializeWorkflowEditor } from '@fastgpt/global/common/workflow/editor/protocol';
import { createTestWorkflowDispatch } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, it, expect, vi } from 'vitest';
import { dispatchUpdateVariable as dispatchUpdateVariableWithoutContext } from '@fastgpt/service/core/workflow/dispatch/tools/runUpdateVar';
const dispatchUpdateVariable = createTestWorkflowDispatch(dispatchUpdateVariableWithoutContext);
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { TUpdateListItem } from '@fastgpt/global/core/workflow/template/system/variableUpdate/type';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import { WorkflowRunStateSnapshot } from '@fastgpt/service/core/workflow/dispatch/utils/containerRunState';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { decryptSecretValue } from '@fastgpt/service/common/secret/utils';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';

type AnyProps = Parameters<typeof dispatchUpdateVariable>[0];

type BuildOpts = {
  runtimeNodesMap?: Map<string, any>;
  workflowStreamResponse?: (payload: any) => void;
  isChildApp?: boolean;
  chatConfig?: any;
  externalWorkflowVariables?: Record<string, any>;
};

const createTestVariableState = (variables: Record<string, any>) => ({
  get: (key: string) => variables[key],
  getStoreValue: (key: string) => variables[key],
  getFileStoreValueByRuntimeUrl: () => undefined,
  toRuntimeRecord: () => ({ ...variables }),
  toStoreRecord: () => variables,
  clone: () => createTestVariableState({ ...variables }),
  set: async (key: string, value: unknown) => {
    variables[key] = value;
    return value;
  }
});

const buildProps = (
  variables: Record<string, any>,
  updateList: TUpdateListItem[],
  opts: BuildOpts = {}
): AnyProps => {
  const runtimeNodesMap = opts.runtimeNodesMap ?? new Map();
  return {
    timezone: 'Asia/Shanghai',
    uid: 'uid',
    chatId: 'chat-id',
    responseChatItemId: 'response-id',
    histories: [],
    query: [],
    stream: false,
    runningUserInfo: {
      username: 'tester',
      teamName: 'team',
      memberName: 'member',
      contact: '',
      teamId: 'team-id',
      tmbId: 'tmb-id'
    },
    node: {
      nodeId: 'updateVar',
      name: 'updateVar',
      flowNodeType: FlowNodeTypeEnum.variableUpdate,
      inputs: [],
      outputs: []
    },
    runtimeNodes: [],
    runtimeEdges: [],
    nodeSummary: createNodeSummary(),
    usagePush: vi.fn(),
    chatConfig: opts.chatConfig ?? {},
    params: { updateList },
    variableContext: createTestVariableState(variables),
    runtimeNodesMap,
    workflowStreamResponse: opts.workflowStreamResponse,
    externalProvider: { externalWorkflowVariables: opts.externalWorkflowVariables ?? {} },
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-id',
      teamId: 'team-id',
      tmbId: 'tmb-id',
      name: 'Test App',
      isChildApp: opts.isChildApp ?? true
    }
  };
};

const ref = (key: string) => [VARIABLE_NODE_ID, key] as [string, string];

it.each([undefined, null, ''])('手填字符串缺值 %s 时写入空串，保留引用结果', async (value) => {
  const variables = { text: 'old', source: null, copy: 'old' };
  await dispatchUpdateVariable(
    buildProps(variables, [
      {
        variable: ref('text'),
        renderType: FlowNodeInputTypeEnum.input,
        valueType: WorkflowIOValueTypeEnum.string,
        value: value === undefined ? undefined : ['', value]
      },
      {
        variable: ref('copy'),
        renderType: FlowNodeInputTypeEnum.reference,
        valueType: WorkflowIOValueTypeEnum.string,
        value: ref('source')
      }
    ])
  );
  expect(variables).toEqual({ text: '', source: null, copy: null });
});

it('手填系统字符串不带类型和值时，下一行立即读到空串', async () => {
  const props = buildProps({}, [
    { variable: ref('userId'), renderType: FlowNodeInputTypeEnum.input },
    { variable: ref('copy'), renderType: FlowNodeInputTypeEnum.reference, value: ref('userId') }
  ]);
  const variableContext = await WorkflowVariableState.create(props);
  expect(variableContext.get('userId')).toBe(props.uid);
  const result = await dispatchUpdateVariable({ ...props, variableContext });
  expect(result).toMatchObject({ responseData: { updateVarResult: ['', ''] } });
  expect(variableContext.get('userId')).toBe('');
  expect(variableContext.get('copy')).toBe('');
});

it('显式清空跳过残留操作数，下一行引用立即读取清空结果', async () => {
  const variables = { count: 5, other: 8, files: ['file'], text: 'old' };
  const result = await dispatchUpdateVariable(
    buildProps(variables, [
      {
        variable: ref('count'),
        renderType: FlowNodeInputTypeEnum.input,
        valueType: WorkflowIOValueTypeEnum.number,
        numberOperator: 'clear',
        value: ['', 42]
      },
      {
        variable: ref('copy'),
        renderType: FlowNodeInputTypeEnum.reference,
        valueType: WorkflowIOValueTypeEnum.number,
        value: ref('count')
      },
      {
        variable: ref('files'),
        renderType: FlowNodeInputTypeEnum.input,
        valueType: WorkflowIOValueTypeEnum.arrayString,
        arrayMode: 'clear'
      },
      {
        variable: ref('copyFiles'),
        renderType: FlowNodeInputTypeEnum.reference,
        valueType: WorkflowIOValueTypeEnum.arrayString,
        arrayMode: 'clear',
        value: ref('files')
      },
      {
        variable: ref('text'),
        renderType: FlowNodeInputTypeEnum.input,
        valueType: WorkflowIOValueTypeEnum.string,
        value: ['', '']
      },
      {
        variable: ref('copyText'),
        renderType: FlowNodeInputTypeEnum.reference,
        valueType: WorkflowIOValueTypeEnum.string,
        value: ref('text')
      },
      {
        variable: ref('copyOther'),
        renderType: FlowNodeInputTypeEnum.reference,
        valueType: WorkflowIOValueTypeEnum.number,
        numberOperator: 'clear',
        value: ref('other')
      }
    ])
  );
  expect(result).toMatchObject({
    responseData: { updateVarResult: [null, null, [], [], '', '', 8] }
  });
  expect(variables).toEqual({
    count: null,
    copy: null,
    files: [],
    copyFiles: [],
    text: '',
    copyText: '',
    other: 8,
    copyOther: 8
  });
});

describe('dispatchUpdateVariable — Number 公式', () => {
  it.each([
    ['+', 10, 3, 13],
    ['-', 10, 3, 7],
    ['*', 10, 3, 30],
    ['/', 10, 4, 2.5],
    ['=', 10, 3, 3]
  ] as const)('%s 运算：oldValue=%s input=%s 应为 %s', async (op, oldVal, input, expected) => {
    const variables = { counter: oldVal };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('counter'),
          value: ['', input],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input,
          numberOperator: op
        }
      ])
    );
    expect(variables.counter).toBe(expected);
  });

  it('除零：保持旧值', async () => {
    const variables = { counter: 10 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('counter'),
          value: ['', 0],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input,
          numberOperator: '/'
        }
      ])
    );
    expect(variables.counter).toBe(10);
  });

  it('缺省 numberOperator：按直接赋值（老数据兼容）', async () => {
    const variables = { counter: 10 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('counter'),
          value: ['', 99],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect(variables.counter).toBe(99);
  });
});

describe('dispatchUpdateVariable — Boolean', () => {
  it('true 模式', async () => {
    const variables = { flag: false };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('flag'),
          value: ['', ''],
          valueType: WorkflowIOValueTypeEnum.boolean,
          renderType: FlowNodeInputTypeEnum.input,
          booleanMode: 'true'
        }
      ])
    );
    expect(variables.flag).toBe(true);
  });

  it('false 模式', async () => {
    const variables = { flag: true };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('flag'),
          value: ['', ''],
          valueType: WorkflowIOValueTypeEnum.boolean,
          renderType: FlowNodeInputTypeEnum.input,
          booleanMode: 'false'
        }
      ])
    );
    expect(variables.flag).toBe(false);
  });

  it('negate：旧值为 true → false', async () => {
    const variables = { flag: true };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('flag'),
          value: ['', ''],
          valueType: WorkflowIOValueTypeEnum.boolean,
          renderType: FlowNodeInputTypeEnum.input,
          booleanMode: 'negate'
        }
      ])
    );
    expect(variables.flag).toBe(false);
  });

  it('negate：旧值非 boolean（字符串）按 !Boolean 处理', async () => {
    const variables = { flag: 'yes' as any };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('flag'),
          value: ['', ''],
          valueType: WorkflowIOValueTypeEnum.boolean,
          renderType: FlowNodeInputTypeEnum.input,
          booleanMode: 'negate'
        }
      ])
    );
    expect(variables.flag).toBe(false);
  });
});

describe('dispatchUpdateVariable — Store variables', () => {
  it.each([
    ['123456', '123456', '1***6'],
    [123456, '123456', '1***6'],
    [false, 'false', 'f***e'],
    [{ k: 'test' }, '{"k":"test"}', '{***}'],
    [['test'], '["test"]', '[***]']
  ] as const)(
    '密码引用 %j 时，运行值为文本，仅密文进入存储和推流',
    async (source, text, masked) => {
      const workflowStreamResponse = vi.fn();
      const variablesConfig = [
        {
          key: 'pwd',
          label: 'pwd',
          description: '',
          type: VariableInputEnum.password,
          valueType: WorkflowIOValueTypeEnum.string
        }
      ];
      const props = buildProps(
        {},
        [
          {
            variable: ref('pwd'),
            value: ref('source'),
            renderType: FlowNodeInputTypeEnum.reference
          }
        ],
        { isChildApp: false, workflowStreamResponse, chatConfig: { variables: variablesConfig } }
      );
      const variableContext = await WorkflowVariableState.create({
        ...props,
        variablesConfig,
        runtimeOnlyVariables: { source }
      });
      const result = await dispatchUpdateVariable({ ...props, variableContext });
      expect(result).toMatchObject({ responseData: { updateVarResult: [masked] } });
      expect(variableContext.get('pwd')).toBe(text);
      const stored = variableContext.toStoreRecord();
      expect(stored).toEqual({ pwd: { secret: expect.any(String) } });
      expect(decryptSecretValue(stored.pwd)).toBe(text);
      expect(workflowStreamResponse).toHaveBeenCalledWith({
        event: 'updateVariables',
        data: { pwd: { secret: SecretMaskedValue } }
      });
    }
  );

  it('容器子运行提交密码变量更新时，SSE updateVariables 仅推脱敏占位，父状态持久化保留真密文', async () => {
    const parentWriter = vi.fn();
    const variablesConfig = [
      {
        key: 'pwd',
        label: 'API Key',
        description: '',
        type: VariableInputEnum.password,
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];
    const props = buildProps(
      {},
      [
        {
          variable: ref('pwd'),
          value: ref('source'),
          renderType: FlowNodeInputTypeEnum.reference
        }
      ],
      { isChildApp: false, chatConfig: { variables: variablesConfig } }
    );
    const parentContext = await WorkflowVariableState.create({
      ...props,
      variablesConfig,
      runtimeOnlyVariables: { source: 'container-secret' }
    });
    const runState = new WorkflowRunStateSnapshot({
      variableContext: parentContext,
      workflowStreamResponse: parentWriter
    });

    await dispatchUpdateVariable({
      ...props,
      variableContext: runState.variableContext,
      workflowStreamResponse: runState.workflowStreamResponse
    });
    await runState.commit();

    expect(parentContext.get('pwd')).toBe('container-secret');
    const stored = parentContext.toStoreRecord();
    expect(decryptSecretValue(stored.pwd)).toBe('container-secret');
    expect(parentWriter).toHaveBeenCalledWith({
      event: 'updateVariables',
      data: { pwd: { secret: SecretMaskedValue } }
    });
  });
});

describe('dispatchUpdateVariable — Array', () => {
  it('append：旧值数组', async () => {
    const variables = { list: [1, 2] };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: ['', 3],
          valueType: WorkflowIOValueTypeEnum.arrayNumber,
          renderType: FlowNodeInputTypeEnum.input,
          arrayMode: 'append'
        }
      ])
    );
    expect(variables.list).toEqual([1, 2, 3]);
  });

  it('append：旧值非数组 → [newValue]', async () => {
    const variables = { list: null as any };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: ['', 'a'],
          valueType: WorkflowIOValueTypeEnum.arrayString,
          renderType: FlowNodeInputTypeEnum.input,
          arrayMode: 'append'
        }
      ])
    );
    expect(variables.list).toEqual(['a']);
  });

  it('append：字符串输入，元素类型为 number → 按 number 格式化', async () => {
    const variables = { list: [1] };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: ['', '42'], // 字符串输入
          valueType: WorkflowIOValueTypeEnum.arrayNumber,
          renderType: FlowNodeInputTypeEnum.input,
          arrayMode: 'append'
        }
      ])
    );
    expect(variables.list).toEqual([1, 42]);
  });

  it('clear：置为空数组', async () => {
    const variables = { list: [1, 2, 3] };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: undefined,
          valueType: WorkflowIOValueTypeEnum.arrayNumber,
          renderType: FlowNodeInputTypeEnum.input,
          arrayMode: 'clear'
        }
      ])
    );
    expect(variables.list).toEqual([]);
  });

  it('append：arrayBoolean 元素类型 → 按 boolean 格式化', async () => {
    const variables = { list: [true] };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: ['', false],
          valueType: WorkflowIOValueTypeEnum.arrayBoolean,
          renderType: FlowNodeInputTypeEnum.input,
          arrayMode: 'append'
        }
      ])
    );
    expect(variables.list).toEqual([true, false]);
  });

  it('append：arrayObject 元素类型 → 按 object 格式化', async () => {
    const variables = { list: [{ a: 1 }] };
    const obj = { b: 2 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: ['', obj],
          valueType: WorkflowIOValueTypeEnum.arrayObject,
          renderType: FlowNodeInputTypeEnum.input,
          arrayMode: 'append'
        }
      ])
    );
    expect(variables.list).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('append：arrayAny 元素类型 → 走 default 分支（any）', async () => {
    const variables = { list: [1] };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: ['', 'mixed'],
          valueType: WorkflowIOValueTypeEnum.arrayAny,
          renderType: FlowNodeInputTypeEnum.input,
          arrayMode: 'append'
        }
      ])
    );
    expect(variables.list).toEqual([1, 'mixed']);
  });

  it('equal：整数组替换（老数据兼容，arrayMode 缺省 === equal）', async () => {
    const variables = { list: [1, 2, 3] };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('list'),
          value: ['', [9, 8]],
          valueType: WorkflowIOValueTypeEnum.arrayNumber,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect(variables.list).toEqual([9, 8]);
  });
});

describe('dispatchUpdateVariable — reference 模式忽略新字段', () => {
  it('reference 模式下 numberOperator 被忽略', async () => {
    const variables = { src: 5, dst: 10 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('dst'),
          value: ref('src'), // reference
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.reference,
          numberOperator: '+' // 残留字段，应被忽略
        }
      ])
    );
    // 若未忽略则为 10+5=15；忽略后直接赋值为 5
    expect(variables.dst).toBe(5);
  });

  it('reference 模式下 arrayMode=append 被忽略（整数组直接替换，不嵌套）', async () => {
    const variables = { src: [9, 8], dst: [1, 2] };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('dst'),
          value: ref('src'),
          valueType: WorkflowIOValueTypeEnum.arrayNumber,
          renderType: FlowNodeInputTypeEnum.reference,
          arrayMode: 'append' // 残留字段，应被忽略
        }
      ])
    );
    // 若未忽略则为 [1,2,[9,8]]（嵌套）；忽略后直接赋值为 [9,8]
    expect(variables.dst).toEqual([9, 8]);
  });

  it('reference 模式下 booleanMode=negate 被忽略', async () => {
    const variables = { src: true, dst: false };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('dst'),
          value: ref('src'),
          valueType: WorkflowIOValueTypeEnum.boolean,
          renderType: FlowNodeInputTypeEnum.reference,
          booleanMode: 'negate'
        }
      ])
    );
    expect(variables.dst).toBe(true);
  });
});

describe('dispatchUpdateVariable — 老数据向前兼容（无新字段）', () => {
  it('Boolean 无 booleanMode：直接写入 value[1]（老数据语义）', async () => {
    const variables = { flag: false };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('flag'),
          value: ['', true],
          valueType: WorkflowIOValueTypeEnum.boolean,
          renderType: FlowNodeInputTypeEnum.input
          // 无 booleanMode
        }
      ])
    );
    expect(variables.flag).toBe(true);
  });

  it('String input：模板字符串走 replaceEditorVariable 替换（老路径未变）', async () => {
    const variables = { name: 'old', greeting: '' };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('greeting'),
          value: ['', 'hello {{name}}'],
          valueType: WorkflowIOValueTypeEnum.string,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect(variables.greeting).toContain('hello');
    // 实际替换由 replaceEditorVariable 决定，仅保证不抛错且结果为 string
    expect(typeof variables.greeting).toBe('string');
  });

  it('Object input：直接写入对象引用（老数据，无新字段）', async () => {
    const variables = { obj: { a: 1 } as any };
    const next = { b: 2 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('obj'),
          value: ['', next],
          valueType: WorkflowIOValueTypeEnum.object,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect(variables.obj).toEqual({ b: 2 });
  });

  it('reference 模式：跨节点读取另一个节点 output → 写入全局变量（老路径）', async () => {
    const srcNodeId = 'node-src';
    const runtimeNodesMap = new Map<string, any>([
      [srcNodeId, { outputs: [{ id: 'out', value: 42 }] }]
    ]);
    const variables = { dst: 0 };
    await dispatchUpdateVariable(
      buildProps(
        variables,
        [
          {
            variable: ref('dst'),
            value: [srcNodeId, 'out'],
            valueType: WorkflowIOValueTypeEnum.number,
            renderType: FlowNodeInputTypeEnum.reference
          }
        ],
        { runtimeNodesMap }
      )
    );
    expect(variables.dst).toBe(42);
  });

  it('valueType 缺省：valueTypeFormat 走默认路径，原值透传', async () => {
    const variables = { mixed: null as any };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('mixed'),
          value: ['', { x: 1 }],
          // 无 valueType，无新字段
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect(variables.mixed).toEqual({ x: 1 });
  });

  it('返回值结构：仅返回 updateVarResult，变量由 variableState 统一保存', async () => {
    const variables = { a: 0, b: 0 };
    const res = await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('a'),
          value: ['', 1],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input
        },
        {
          variable: ['unknown', 'x'] as [string, string], // 非法 → null
          value: ['', 9],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect((res as any).newVariables).toBeUndefined();
    expect((res as any).responseData?.updateVarResult).toEqual([1, null]);
    expect(variables.a).toBe(1);
  });
});

describe('dispatchUpdateVariable — 写回 runtime 节点输出', () => {
  it('varNodeId 非 VARIABLE_NODE_ID：写入对应节点 output.value', async () => {
    const nodeId = 'node-A';
    const runtimeNodesMap = new Map<string, any>([
      [
        nodeId,
        {
          outputs: [
            { id: 'out1', value: 1 },
            { id: 'out2', value: 'old' }
          ]
        }
      ]
    ]);

    await dispatchUpdateVariable(
      buildProps(
        {},
        [
          {
            variable: [nodeId, 'out2'] as [string, string],
            value: ['', 'new'],
            valueType: WorkflowIOValueTypeEnum.string,
            renderType: FlowNodeInputTypeEnum.input
          }
        ],
        { runtimeNodesMap }
      )
    );
    expect(runtimeNodesMap.get(nodeId).outputs[1].value).toBe('new');
    // 其它 output 不受影响
    expect(runtimeNodesMap.get(nodeId).outputs[0].value).toBe(1);
  });

  it('varNodeId 非 VARIABLE_NODE_ID：Number 公式读取 output.value 作为 oldValue', async () => {
    const nodeId = 'node-N';
    const runtimeNodesMap = new Map<string, any>([
      [nodeId, { outputs: [{ id: 'cnt', value: 7 }] }]
    ]);
    await dispatchUpdateVariable(
      buildProps(
        {},
        [
          {
            variable: [nodeId, 'cnt'] as [string, string],
            value: ['', 3],
            valueType: WorkflowIOValueTypeEnum.number,
            renderType: FlowNodeInputTypeEnum.input,
            numberOperator: '+'
          }
        ],
        { runtimeNodesMap }
      )
    );
    expect(runtimeNodesMap.get(nodeId).outputs[0].value).toBe(10);
  });
});

describe('dispatchUpdateVariable — 非法引用 / 缺省 key', () => {
  it('variable 非合法引用：跳过该条', async () => {
    const variables = { counter: 1 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ['unknown-node', 'foo'] as [string, string], // 不在 runtimeNodesMap 中且非 VARIABLE_NODE_ID
          value: ['', 99],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect(variables.counter).toBe(1);
  });

  it('varKey 缺失：跳过该条', async () => {
    const variables = { counter: 1 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: [VARIABLE_NODE_ID, ''] as [string, string],
          value: ['', 99],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );
    expect(variables.counter).toBe(1);
  });
});

describe('dispatchUpdateVariable — 流式回调', () => {
  it('isChildApp=false：调用 workflowStreamResponse 推送 updateVariables 事件', async () => {
    const spy = vi.fn();
    const variables = { counter: 0 };
    await dispatchUpdateVariable(
      buildProps(
        variables,
        [
          {
            variable: ref('counter'),
            value: ['', 5],
            valueType: WorkflowIOValueTypeEnum.number,
            renderType: FlowNodeInputTypeEnum.input,
            numberOperator: '='
          }
        ],
        { isChildApp: false, workflowStreamResponse: spy }
      )
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0];
    expect(payload.event).toBe('updateVariables');
    expect(payload.data).toBeDefined();
  });

  it('isChildApp=true：不触发 workflowStreamResponse', async () => {
    const spy = vi.fn();
    await dispatchUpdateVariable(
      buildProps(
        { counter: 0 },
        [
          {
            variable: ref('counter'),
            value: ['', 1],
            valueType: WorkflowIOValueTypeEnum.number,
            renderType: FlowNodeInputTypeEnum.input,
            numberOperator: '='
          }
        ],
        { isChildApp: true, workflowStreamResponse: spy }
      )
    );
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('dispatchUpdateVariable — 多条 update 的顺序语义', () => {
  it('后一条读到前一条写入的值', async () => {
    const variables = { counter: 0 };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('counter'),
          value: ['', 5],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input,
          numberOperator: '='
        },
        {
          variable: ref('counter'),
          value: ['', 3],
          valueType: WorkflowIOValueTypeEnum.number,
          renderType: FlowNodeInputTypeEnum.input,
          numberOperator: '+'
        }
      ])
    );
    // 第一条：counter = 5；第二条：5 + 3 = 8
    expect(variables.counter).toBe(8);
  });

  it('后一条模板输入读取到前一条更新后的全局变量', async () => {
    const variables = { source: 'old', target: '' };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('source'),
          value: ['', 'new'],
          valueType: WorkflowIOValueTypeEnum.string,
          renderType: FlowNodeInputTypeEnum.input
        },
        {
          variable: ref('target'),
          value: ['', '{{source}}'],
          valueType: WorkflowIOValueTypeEnum.string,
          renderType: FlowNodeInputTypeEnum.input
        }
      ])
    );

    expect(variables.target).toBe('new');
  });

  it('后一条 reference 读取到前一条更新后的全局变量', async () => {
    const variables = { source: 'old', target: '' };
    await dispatchUpdateVariable(
      buildProps(variables, [
        {
          variable: ref('source'),
          value: ['', 'new'],
          valueType: WorkflowIOValueTypeEnum.string,
          renderType: FlowNodeInputTypeEnum.input
        },
        {
          variable: ref('target'),
          value: ref('source'),
          valueType: WorkflowIOValueTypeEnum.string,
          renderType: FlowNodeInputTypeEnum.reference
        }
      ])
    );

    expect(variables.target).toBe('new');
  });
});

describe('legacy update', () => {
  it.each([
    { value: ['', '北京'], expected: '北京' },
    { value: ['start', 'userChatInput'], expected: '上海' }
  ])('sets city to $expected after saving and reopening', async ({ value, expected }) => {
    const graph = {
      nodes: [
        {
          nodeId: 'start',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          outputs: [{ key: 'userChatInput', valueType: 'string' }]
        },
        {
          nodeId: 'updateVar',
          flowNodeType: FlowNodeTypeEnum.variableUpdate,
          inputs: [
            {
              key: 'updateList',
              renderTypeList: ['hidden'],
              value: [{ variable: ref('city'), valueType: 'string', value }]
            }
          ]
        }
      ],
      edges: [
        {
          source: 'start',
          target: 'updateVar',
          sourceHandle: 'start-source-right',
          targetHandle: 'updateVar-target-left'
        }
      ],
      chatConfig: { variables: [{ key: 'city', type: 'input', valueType: 'string' }] }
    };
    const stored = migrateWorkflowToCurrent(serializeWorkflowEditor(hydrateWorkflowEditor(graph)));
    const reopened = hydrateWorkflowEditor(stored);
    const variables = { city: '杭州' };
    const runtimeNodesMap = new Map([
      [
        'start',
        { nodeId: 'start', outputs: [{ id: 'userChatInput', key: 'userChatInput', value: '上海' }] }
      ]
    ]);
    await dispatchUpdateVariable(
      buildProps(variables, reopened.getNode('updateVar')?.inputs[0].value, { runtimeNodesMap })
    );
    expect(variables.city).toBe(expected);
  });
});
