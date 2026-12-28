import { describe, expect, it } from 'vitest';
import {
  isAgentAskInteractive,
  isAskInteractive,
  getMaxHistoryLimitFromNodes,
  valueTypeFormat,
  storeEdges2RuntimeEdges,
  getWorkflowEntryNodeIds,
  filterWorkflowEdges,
  formatVariableValByType,
  textAdaptGptResponse,
  attachClientInteractiveCard
} from '@fastgpt/global/core/workflow/runtime/utils';
import {
  encodeEdgeStateKey,
  encodeScopeSegment
} from '@fastgpt/global/core/workflow/checkpoint/utils';
import {
  getReferenceVariableValue as baseGetReferenceVariableValue,
  storeNodes2RuntimeNodes
} from '@fastgpt/global/common/workflow/runtime';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type {
  ClientInteractiveCard,
  PersistedInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type {
  RuntimeEdgeItemType,
  StoreEdgeItemType
} from '@fastgpt/global/core/workflow/type/edge';
import type { ReferenceValueType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';

const getReferenceVariableValue = ({
  variables = {},
  ...props
}: Omit<Parameters<typeof baseGetReferenceVariableValue>[0], 'variables'> & {
  variables?: Record<string, unknown>;
}) =>
  baseGetReferenceVariableValue({
    ...props,
    variables
  });

describe('isAskInteractive', () => {
  it.each([
    { interactive: { type: 'agentAsk' }, expected: true },
    { interactive: { type: 'workflowBuilderPreview' }, expected: true },
    { interactive: { type: 'userSelect' }, expected: false },
    { interactive: { type: 'userInput' }, expected: false },
    { interactive: { type: 'agentPlanAskQuery' }, expected: false },
    { interactive: undefined, expected: false },
    { interactive: null, expected: false }
  ])('classifies the current Ask interaction: $interactive', ({ interactive, expected }) => {
    expect(isAskInteractive(interactive)).toBe(expected);
  });
});

describe('isAgentAskInteractive', () => {
  it.each([
    { interactive: { type: 'agentAsk' }, expected: true },
    { interactive: { type: 'workflowBuilderPreview' }, expected: false },
    { interactive: { type: 'userSelect' }, expected: false },
    { interactive: undefined, expected: false },
    { interactive: null, expected: false }
  ])('classifies the current interaction: $interactive', ({ interactive, expected }) => {
    expect(isAgentAskInteractive(interactive)).toBe(expected);
  });
});

describe('getMaxHistoryLimitFromNodes', () => {
  it.each([FlowNodeTypeEnum.agent, FlowNodeTypeEnum.toolCall])(
    'uses continuous recovery history for %s',
    (flowNodeType) => {
      expect(
        getMaxHistoryLimitFromNodes([
          {
            nodeId: 'agent',
            name: 'Agent',
            flowNodeType,
            inputs: [],
            outputs: [],
            position: { x: 0, y: 0 }
          }
        ])
      ).toBe(0);
    }
  );

  it('should return default limit 20 when no history inputs', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [],
        position: { x: 0, y: 0 }
      }
    ];
    expect(getMaxHistoryLimitFromNodes(nodes)).toBe(20);
  });

  it('should return double of max history value', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [{ key: NodeInputKeyEnum.history, label: '', renderTypeList: [], value: 15 }],
        outputs: [],
        position: { x: 0, y: 0 }
      }
    ];
    expect(getMaxHistoryLimitFromNodes(nodes)).toBe(30);
  });

  it('should handle historyMaxAmount key', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [
          { key: NodeInputKeyEnum.historyMaxAmount, label: '', renderTypeList: [], value: 25 }
        ],
        outputs: [],
        position: { x: 0, y: 0 }
      }
    ];
    expect(getMaxHistoryLimitFromNodes(nodes)).toBe(50);
  });

  it('should return max value from multiple nodes', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'node1',
        name: 'test1',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [{ key: NodeInputKeyEnum.history, label: '', renderTypeList: [], value: 5 }],
        outputs: [],
        position: { x: 0, y: 0 }
      },
      {
        nodeId: 'node2',
        name: 'test2',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [
          { key: NodeInputKeyEnum.historyMaxAmount, label: '', renderTypeList: [], value: 30 }
        ],
        outputs: [],
        position: { x: 0, y: 0 }
      }
    ];
    expect(getMaxHistoryLimitFromNodes(nodes)).toBe(60);
  });

  it('should ignore non-number values', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [
          { key: NodeInputKeyEnum.history, label: '', renderTypeList: [], value: 'invalid' }
        ],
        outputs: [],
        position: { x: 0, y: 0 }
      }
    ];
    expect(getMaxHistoryLimitFromNodes(nodes)).toBe(20);
  });
});

describe('valueTypeFormat', () => {
  it('should return undefined/null as is', () => {
    expect(valueTypeFormat({ value: undefined, valueType: WorkflowIOValueTypeEnum.string })).toBe(
      undefined
    );
    expect(valueTypeFormat({ value: null, valueType: WorkflowIOValueTypeEnum.string })).toBe(null);
  });

  it('should return value as is when no valueType or any type', () => {
    expect(valueTypeFormat({ value: 'test' })).toBe('test');
    expect(valueTypeFormat({ value: 'test', valueType: WorkflowIOValueTypeEnum.any })).toBe('test');
  });

  it('should preserve secret wrappers only for explicit secret inputs', () => {
    const secretVal = { secret: 'cipher' };
    expect(valueTypeFormat({ value: secretVal, valueType: WorkflowIOValueTypeEnum.string })).toBe(
      '{"secret":"cipher"}'
    );
    expect(
      valueTypeFormat({
        value: secretVal,
        valueType: WorkflowIOValueTypeEnum.string,
        isSecretInput: true
      })
    ).toEqual(secretVal);
    expect(
      valueTypeFormat({
        value: { value: 'plain' },
        valueType: WorkflowIOValueTypeEnum.string,
        isSecretInput: true
      })
    ).toEqual({
      value: 'plain'
    });
  });

  it('should return value when already matches target type', () => {
    expect(valueTypeFormat({ value: 'hello', valueType: WorkflowIOValueTypeEnum.string })).toBe(
      'hello'
    );
    expect(valueTypeFormat({ value: 123, valueType: WorkflowIOValueTypeEnum.number })).toBe(123);
    expect(valueTypeFormat({ value: true, valueType: WorkflowIOValueTypeEnum.boolean })).toBe(true);
    expect(
      valueTypeFormat({ value: [1, 2], valueType: WorkflowIOValueTypeEnum.arrayNumber })
    ).toEqual([1, 2]);
    expect(valueTypeFormat({ value: { a: 1 }, valueType: WorkflowIOValueTypeEnum.object })).toEqual(
      { a: 1 }
    );
  });

  it('should handle chatHistory type', () => {
    expect(
      valueTypeFormat({
        value: [{ obj: 'Human', value: 'hi' }],
        valueType: WorkflowIOValueTypeEnum.chatHistory
      })
    ).toEqual([{ obj: 'Human', value: 'hi' }]);
    expect(valueTypeFormat({ value: 5, valueType: WorkflowIOValueTypeEnum.chatHistory })).toBe(5);
  });

  it('should convert to string type', () => {
    expect(valueTypeFormat({ value: 123, valueType: WorkflowIOValueTypeEnum.string })).toBe('123');
    expect(valueTypeFormat({ value: { a: 1 }, valueType: WorkflowIOValueTypeEnum.string })).toBe(
      '{"a":1}'
    );
    expect(
      valueTypeFormat({ value: { value: 'hello' }, valueType: WorkflowIOValueTypeEnum.string })
    ).toBe('{"value":"hello"}');
    expect(
      valueTypeFormat({
        value: { value: 1, other: 'data' },
        valueType: WorkflowIOValueTypeEnum.string
      })
    ).toBe('{"value":1,"other":"data"}');
    expect(valueTypeFormat({ value: true, valueType: WorkflowIOValueTypeEnum.string })).toBe(
      'true'
    );
  });

  it('should convert to number type', () => {
    expect(valueTypeFormat({ value: '123', valueType: WorkflowIOValueTypeEnum.number })).toBe(123);
    expect(valueTypeFormat({ value: '', valueType: WorkflowIOValueTypeEnum.number })).toBe(null);
    expect(valueTypeFormat({ value: '3.14', valueType: WorkflowIOValueTypeEnum.number })).toBe(
      3.14
    );
  });

  it('should convert to boolean type with native Boolean semantics', () => {
    expect(valueTypeFormat({ value: 'true', valueType: WorkflowIOValueTypeEnum.boolean })).toBe(
      true
    );
    expect(valueTypeFormat({ value: 'TRUE', valueType: WorkflowIOValueTypeEnum.boolean })).toBe(
      true
    );
    // JS 原生 Boolean：非空字符串（含 'false'）均为 true
    expect(valueTypeFormat({ value: 'false', valueType: WorkflowIOValueTypeEnum.boolean })).toBe(
      true
    );
    expect(valueTypeFormat({ value: 'FALSE', valueType: WorkflowIOValueTypeEnum.boolean })).toBe(
      true
    );
    expect(valueTypeFormat({ value: '', valueType: WorkflowIOValueTypeEnum.boolean })).toBe(false);
    expect(valueTypeFormat({ value: 1, valueType: WorkflowIOValueTypeEnum.boolean })).toBe(true);
    expect(valueTypeFormat({ value: 0, valueType: WorkflowIOValueTypeEnum.boolean })).toBe(false);
  });

  it('should convert string to object type', () => {
    expect(
      valueTypeFormat({ value: '{"a":1}', valueType: WorkflowIOValueTypeEnum.object })
    ).toEqual({ a: 1 });
    expect(
      valueTypeFormat({ value: '  {"b":2}  ', valueType: WorkflowIOValueTypeEnum.object })
    ).toEqual({ b: 2 });
    expect(
      valueTypeFormat({ value: 'invalid', valueType: WorkflowIOValueTypeEnum.object })
    ).toEqual({});
    expect(valueTypeFormat({ value: 'true', valueType: WorkflowIOValueTypeEnum.object })).toEqual(
      {}
    );
    expect(valueTypeFormat({ value: 'false', valueType: WorkflowIOValueTypeEnum.object })).toEqual(
      {}
    );
  });

  it('should convert to array type', () => {
    expect(
      valueTypeFormat({ value: '[1,2,3]', valueType: WorkflowIOValueTypeEnum.arrayNumber })
    ).toEqual([1, 2, 3]);
    expect(
      valueTypeFormat({ value: '["a","b"]', valueType: WorkflowIOValueTypeEnum.arrayString })
    ).toEqual(['a', 'b']);
    expect(
      valueTypeFormat({ value: 'single', valueType: WorkflowIOValueTypeEnum.arrayString })
    ).toEqual(['single']);
    expect(
      valueTypeFormat({ value: 'invalid{', valueType: WorkflowIOValueTypeEnum.arrayString })
    ).toEqual(['invalid{']);
  });

  it('should wrap a single JSON object string into a one-item array for array types', () => {
    // 与 'single' → ['single'] 一致：数组类型收到的非数组值包成单元素数组，
    // 不能把对象原样交给期望数组的节点（如循环、并行执行）
    expect(
      valueTypeFormat({ value: '{"name":"a"}', valueType: WorkflowIOValueTypeEnum.arrayObject })
    ).toEqual([{ name: 'a' }]);
    expect(
      valueTypeFormat({ value: ' {"id": 1} ', valueType: WorkflowIOValueTypeEnum.arrayAny })
    ).toEqual([{ id: 1 }]);
    expect(
      valueTypeFormat({ value: '[{"name":"a"}]', valueType: WorkflowIOValueTypeEnum.arrayObject })
    ).toEqual([{ name: 'a' }]);
  });

  it('should handle special types (datasetQuote, selectDataset, selectApp)', () => {
    expect(
      valueTypeFormat({ value: '[{"id":"1"}]', valueType: WorkflowIOValueTypeEnum.datasetQuote })
    ).toEqual([{ id: '1' }]);
    expect(
      valueTypeFormat({ value: 'invalid', valueType: WorkflowIOValueTypeEnum.datasetQuote })
    ).toEqual([]);
    expect(
      valueTypeFormat({
        value: '[{"datasetId":"1"}]',
        valueType: WorkflowIOValueTypeEnum.selectDataset
      })
    ).toEqual([{ datasetId: '1' }]);
    expect(
      valueTypeFormat({ value: 'invalid', valueType: WorkflowIOValueTypeEnum.selectDataset })
    ).toEqual([]);
    expect(
      valueTypeFormat({ value: '{"appId":"1"}', valueType: WorkflowIOValueTypeEnum.selectApp })
    ).toEqual({
      appId: '1'
    });
    expect(
      valueTypeFormat({ value: 'invalid', valueType: WorkflowIOValueTypeEnum.selectApp })
    ).toEqual([]);
  });

  it('should handle chatHistory conversion from string', () => {
    expect(
      valueTypeFormat({
        value: '[{"obj":"Human","value":"hi"}]',
        valueType: WorkflowIOValueTypeEnum.chatHistory
      })
    ).toEqual([{ obj: 'Human', value: 'hi' }]);
    expect(
      valueTypeFormat({ value: 'invalid', valueType: WorkflowIOValueTypeEnum.chatHistory })
    ).toEqual([]);
  });

  // value 为字符串
  const strTestList = [
    {
      value: 'a',
      type: WorkflowIOValueTypeEnum.string,
      result: 'a'
    },
    {
      value: 'a',
      type: WorkflowIOValueTypeEnum.number,
      result: Number('a')
    },
    {
      value: 'a',
      type: WorkflowIOValueTypeEnum.boolean,
      result: true
    },
    {
      value: 'true',
      type: WorkflowIOValueTypeEnum.boolean,
      result: true
    },
    {
      value: 'false',
      type: WorkflowIOValueTypeEnum.boolean,
      result: true
    },
    {
      value: 'false',
      type: WorkflowIOValueTypeEnum.arrayNumber,
      result: ['false']
    },
    {
      value: 'false',
      type: WorkflowIOValueTypeEnum.arrayString,
      result: ['false']
    },
    {
      value: 'false',
      type: WorkflowIOValueTypeEnum.object,
      result: {}
    },
    {
      value: 'false',
      type: WorkflowIOValueTypeEnum.selectApp,
      result: []
    },
    {
      value: 'false',
      type: WorkflowIOValueTypeEnum.selectDataset,
      result: []
    },
    {
      value: 'saf',
      type: WorkflowIOValueTypeEnum.selectDataset,
      result: []
    },
    {
      value: '[]',
      type: WorkflowIOValueTypeEnum.selectDataset,
      result: []
    },
    {
      value: '{"a":1}',
      type: WorkflowIOValueTypeEnum.object,
      result: { a: 1 }
    },
    {
      value: '[{"a":1}]',
      type: WorkflowIOValueTypeEnum.arrayAny,
      result: [{ a: 1 }]
    },
    {
      value: '["111"]',
      type: WorkflowIOValueTypeEnum.arrayString,
      result: ['111']
    }
  ];
  strTestList.forEach((item, index) => {
    it(`String test ${index}`, () => {
      expect(valueTypeFormat({ value: item.value, valueType: item.type })).toEqual(item.result);
    });
  });

  // value 为 number
  const numTestList = [
    {
      value: 1,
      type: WorkflowIOValueTypeEnum.string,
      result: '1'
    },
    {
      value: 1,
      type: WorkflowIOValueTypeEnum.number,
      result: 1
    },
    {
      value: 1,
      type: WorkflowIOValueTypeEnum.boolean,
      result: true
    },
    {
      value: 0,
      type: WorkflowIOValueTypeEnum.boolean,
      result: false
    },
    {
      value: 0,
      type: WorkflowIOValueTypeEnum.any,
      result: 0
    },
    {
      value: 0,
      type: WorkflowIOValueTypeEnum.arrayAny,
      result: [0]
    },
    {
      value: 0,
      type: WorkflowIOValueTypeEnum.arrayNumber,
      result: [0]
    },
    {
      value: 0,
      type: WorkflowIOValueTypeEnum.arrayString,
      result: [0]
    }
  ];
  numTestList.forEach((item, index) => {
    it(`Number test ${index}`, () => {
      expect(valueTypeFormat({ value: item.value, valueType: item.type })).toEqual(item.result);
    });
  });

  // value 为 boolean
  const boolTestList = [
    {
      value: true,
      type: WorkflowIOValueTypeEnum.string,
      result: 'true'
    },
    {
      value: true,
      type: WorkflowIOValueTypeEnum.number,
      result: 1
    },
    {
      value: false,
      type: WorkflowIOValueTypeEnum.number,
      result: 0
    },
    {
      value: true,
      type: WorkflowIOValueTypeEnum.boolean,
      result: true
    },
    {
      value: true,
      type: WorkflowIOValueTypeEnum.any,
      result: true
    },
    {
      value: true,
      type: WorkflowIOValueTypeEnum.arrayBoolean,
      result: [true]
    },
    {
      value: true,
      type: WorkflowIOValueTypeEnum.object,
      result: {}
    }
  ];
  boolTestList.forEach((item, index) => {
    it(`Boolean test ${index}`, () => {
      expect(valueTypeFormat({ value: item.value, valueType: item.type })).toEqual(item.result);
    });
  });

  // value 为 object
  const objTestList = [
    {
      value: { a: 1 },
      type: WorkflowIOValueTypeEnum.string,
      result: JSON.stringify({ a: 1 })
    },
    {
      value: { a: 1 },
      type: WorkflowIOValueTypeEnum.number,
      result: Number({ a: 1 })
    },
    {
      value: { a: 1 },
      type: WorkflowIOValueTypeEnum.boolean,
      result: Boolean({ a: 1 })
    },
    {
      value: { a: 1 },
      type: WorkflowIOValueTypeEnum.object,
      result: { a: 1 }
    },
    {
      value: { a: 1 },
      type: WorkflowIOValueTypeEnum.arrayAny,
      result: [{ a: 1 }]
    }
  ];
  objTestList.forEach((item, index) => {
    it(`Object test ${index}`, () => {
      expect(valueTypeFormat({ value: item.value, valueType: item.type })).toEqual(item.result);
    });
  });

  // value 为 array
  const arrayTestList = [
    {
      value: [1, 2, 3],
      type: WorkflowIOValueTypeEnum.string,
      result: JSON.stringify([1, 2, 3])
    },
    {
      value: [1, 2, 3],
      type: WorkflowIOValueTypeEnum.number,
      result: Number([1, 2, 3])
    },
    {
      value: [1, 2, 3],
      type: WorkflowIOValueTypeEnum.boolean,
      result: Boolean([1, 2, 3])
    },
    {
      value: [1, 2, 3],
      type: WorkflowIOValueTypeEnum.arrayNumber,
      result: [1, 2, 3]
    },
    {
      value: [1, 2, 3],
      type: WorkflowIOValueTypeEnum.arrayAny,
      result: [1, 2, 3]
    }
  ];
  arrayTestList.forEach((item, index) => {
    it(`Array test ${index}`, () => {
      expect(valueTypeFormat({ value: item.value, valueType: item.type })).toEqual(item.result);
    });
  });

  // value 为 chatHistory
  const chatHistoryTestList = [
    {
      value: [1, 2, 3],
      type: WorkflowIOValueTypeEnum.chatHistory,
      result: [1, 2, 3]
    },
    {
      value: 1,
      type: WorkflowIOValueTypeEnum.chatHistory,
      result: 1
    },
    {
      value: '1',
      type: WorkflowIOValueTypeEnum.chatHistory,
      result: []
    }
  ];
  chatHistoryTestList.forEach((item, index) => {
    it(`ChatHistory test ${index}`, () => {
      expect(valueTypeFormat({ value: item.value, valueType: item.type })).toEqual(item.result);
    });
  });

  //   value 为 null/undefined
  const nullTestList = [
    {
      value: undefined,
      type: WorkflowIOValueTypeEnum.string,
      result: undefined
    },
    {
      value: undefined,
      type: WorkflowIOValueTypeEnum.number,
      result: undefined
    },
    {
      value: undefined,
      type: WorkflowIOValueTypeEnum.boolean,
      result: undefined
    },
    {
      value: undefined,
      type: WorkflowIOValueTypeEnum.arrayAny,
      result: undefined
    },
    {
      value: undefined,
      type: WorkflowIOValueTypeEnum.object,
      result: undefined
    },
    {
      value: undefined,
      type: WorkflowIOValueTypeEnum.chatHistory,
      result: undefined
    }
  ];
  nullTestList.forEach((item, index) => {
    it(`Null test ${index}`, () => {
      expect(valueTypeFormat({ value: item.value, valueType: item.type })).toEqual(item.result);
    });
  });

  it('should return default value when json5.parse throws for object type', () => {
    // '{a: }' passes isObjectString but fails json5.parse
    expect(valueTypeFormat({ value: '{a: }', valueType: WorkflowIOValueTypeEnum.object })).toEqual(
      {}
    );
  });

  it('should return [value] when json5.parse throws for array type', () => {
    // '[a]' passes isObjectString but fails json5.parse (bare identifier is not a valid json5 value)
    expect(
      valueTypeFormat({ value: '[a]', valueType: WorkflowIOValueTypeEnum.arrayString })
    ).toEqual(['[a]']);
  });

  it('should return [] when json5.parse throws for special types', () => {
    expect(
      valueTypeFormat({ value: '[a]', valueType: WorkflowIOValueTypeEnum.datasetQuote })
    ).toEqual([]);
    expect(
      valueTypeFormat({ value: '[a]', valueType: WorkflowIOValueTypeEnum.selectDataset })
    ).toEqual([]);
    expect(valueTypeFormat({ value: '[a]', valueType: WorkflowIOValueTypeEnum.selectApp })).toEqual(
      []
    );
  });

  it('should return [] when json5.parse throws for chatHistory type', () => {
    expect(
      valueTypeFormat({ value: '[a]', valueType: WorkflowIOValueTypeEnum.chatHistory })
    ).toEqual([]);
  });

  it('should return value as-is for unhandled valueType (dynamic)', () => {
    expect(valueTypeFormat({ value: 'hello', valueType: WorkflowIOValueTypeEnum.dynamic })).toBe(
      'hello'
    );
    expect(valueTypeFormat({ value: 42, valueType: WorkflowIOValueTypeEnum.dynamic })).toBe(42);
  });
});

describe('storeEdges2RuntimeEdges', () => {
  it('should convert store edges to runtime edges with waiting status', () => {
    const edges: StoreEdgeItemType[] = [
      { source: 'node1', sourceHandle: 'out1', target: 'node2', targetHandle: 'in1' }
    ];
    const result = storeEdges2RuntimeEdges(edges);
    expect(result).toEqual([
      {
        source: 'node1',
        sourceHandle: 'out1',
        target: 'node2',
        targetHandle: 'in1',
        status: 'waiting'
      }
    ]);
  });

  it('should handle undefined edges', () => {
    const result = storeEdges2RuntimeEdges(undefined as any);
    expect(result).toEqual([]);
  });
});

describe('getWorkflowEntryNodeIds', () => {
  it('should return workflow start node ids', () => {
    const nodes: RuntimeNodeItemType[] = [
      {
        nodeId: 'start1',
        name: 'start',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        inputs: [],
        outputs: []
      },
      {
        nodeId: 'chat1',
        name: 'chat',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: []
      }
    ];
    const result = getWorkflowEntryNodeIds(nodes);
    expect(result).toEqual(['start1']);
  });

  it('should return pluginInput node ids', () => {
    const nodes: RuntimeNodeItemType[] = [
      {
        nodeId: 'plugin1',
        name: 'plugin',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        inputs: [],
        outputs: []
      },
      {
        nodeId: 'chat1',
        name: 'chat',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: []
      }
    ];
    const result = getWorkflowEntryNodeIds(nodes);
    expect(result).toEqual(['plugin1']);
  });

  it('should return tool node ids when no entry nodes exist', () => {
    const nodes: RuntimeNodeItemType[] = [
      {
        nodeId: 'tool1',
        name: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: []
      },
      {
        nodeId: 'chat1',
        name: 'chat',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: []
      }
    ];
    const result = getWorkflowEntryNodeIds(nodes);
    expect(result).toEqual(['tool1']);
  });

  it('should not return tool node when entry nodes exist', () => {
    const nodes: RuntimeNodeItemType[] = [
      {
        nodeId: 'start1',
        name: 'start',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        inputs: [],
        outputs: []
      },
      {
        nodeId: 'tool1',
        name: 'tool',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: []
      }
    ];
    const result = getWorkflowEntryNodeIds(nodes);
    expect(result).toEqual(['start1']);
  });
});

describe('storeNodes2RuntimeNodes', () => {
  it('should convert store nodes to runtime nodes', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'node1',
        parentNodeId: 'container',
        name: 'Test Node',
        avatar: 'avatar.png',
        metadataLocale: 'zh-CN',
        intro: 'Test intro',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        showStatus: true,
        inputs: [{ key: 'input1', label: '', renderTypeList: [], value: 'val1' }],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'val2' }
        ],
        pluginId: 'plugin1',
        version: '1.0',
        toolConfig: { mcpTool: { toolId: 'test-tool' } },
        catchError: true,
        position: { x: 0, y: 0 }
      }
    ];
    const entryNodeIds = ['node1'];

    const result = storeNodes2RuntimeNodes(nodes, entryNodeIds);
    expect(result).toEqual([
      {
        nodeId: 'node1',
        parentNodeId: 'container',
        name: 'Test Node',
        avatar: 'avatar.png',
        metadataLocale: 'zh-CN',
        intro: 'Test intro',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        showStatus: true,
        isEntry: true,
        inputs: [{ key: 'input1', label: '', renderTypeList: [], value: 'val1' }],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'val2' }
        ],
        pluginId: 'plugin1',
        version: '1.0',
        toolConfig: { mcpTool: { toolId: 'test-tool' } },
        catchError: true
      }
    ]);
  });

  it('should set isEntry false for non-entry nodes', () => {
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'node1',
        name: 'Test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [],
        position: { x: 0, y: 0 }
      }
    ];
    const result = storeNodes2RuntimeNodes(nodes, ['other']);
    expect(result[0].isEntry).toBe(false);
    expect(result[0]).not.toHaveProperty('parentNodeId');
  });
});

describe('filterWorkflowEdges', () => {
  it('should filter out edges with selectedTools handle', () => {
    const edges: RuntimeEdgeItemType[] = [
      { source: 'n1', sourceHandle: 'out1', target: 'n2', targetHandle: 'in1', status: 'waiting' },
      {
        source: 'n1',
        sourceHandle: NodeOutputKeyEnum.selectedTools,
        target: 'n2',
        targetHandle: 'in2',
        status: 'waiting'
      },
      {
        source: 'n1',
        sourceHandle: 'out2',
        target: 'n2',
        targetHandle: NodeOutputKeyEnum.selectedTools,
        status: 'waiting'
      }
    ];
    const result = filterWorkflowEdges(edges);
    expect(result).toEqual([
      { source: 'n1', sourceHandle: 'out1', target: 'n2', targetHandle: 'in1', status: 'waiting' }
    ]);
  });

  it('should return all edges when no selectedTools handles', () => {
    const edges: RuntimeEdgeItemType[] = [
      { source: 'n1', sourceHandle: 'out1', target: 'n2', targetHandle: 'in1', status: 'waiting' },
      { source: 'n2', sourceHandle: 'out2', target: 'n3', targetHandle: 'in2', status: 'active' }
    ];
    const result = filterWorkflowEdges(edges);
    expect(result).toEqual(edges);
  });
});

describe('getReferenceVariableValue', () => {
  it('should return undefined for undefined value', () => {
    expect(
      getReferenceVariableValue({ value: undefined, nodesMap: {}, variables: {} })
    ).toBeUndefined();
  });

  it('should return variable value for VARIABLE_NODE_ID reference', () => {
    const result = getReferenceVariableValue({
      value: [VARIABLE_NODE_ID, 'myVar'],
      nodesMap: {},
      variables: { myVar: 'hello' }
    });
    expect(result).toBe('hello');
  });

  it('should return undefined for VARIABLE_NODE_ID with empty outputId', () => {
    const result = getReferenceVariableValue({
      value: [VARIABLE_NODE_ID, ''],
      nodesMap: {},
      variables: { myVar: 'hello' }
    });
    expect(result).toBeUndefined();
  });

  it('should return node output value', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      node1: {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'outputValue' }
        ]
      }
    };
    const result = getReferenceVariableValue({
      value: ['node1', 'out1'],
      nodesMap,
      variables: {}
    });
    expect(result).toBe('outputValue');
  });

  it('should return undefined when output id not found in node', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      node1: {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'outputValue' }
        ]
      }
    };
    const result = getReferenceVariableValue({
      value: ['node1', 'nonexistent'],
      nodesMap,
      variables: {}
    });
    expect(result).toBeUndefined();
  });

  it.each([
    { name: 'a two-string tuple with a missing source', value: ['nonexistent', 'out1'] },
    { name: 'a plain string', value: 'plain string' },
    { name: 'an ordinary array', value: ['plain value', 1] }
  ])('preserves $name as a literal', ({ value }) => {
    expect(
      getReferenceVariableValue({ value: value as ReferenceValueType, nodesMap: {}, variables: {} })
    ).toBe(value);
  });

  it('should keep two-column table data as a two-dimensional array', () => {
    const tableData: [string, string][] = [
      ['指标', '金额（元）'],
      ['资产总额（期末余额）', '22,701,764,055.63'],
      ['负债总额（期末余额）', '4,809,415,705.17']
    ];
    const result = getReferenceVariableValue({
      value: tableData,
      nodesMap: {},
      variables: {},
      isReferenceVal: false
    });
    expect(result).toEqual(tableData);
  });

  it('should handle array with single reference', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      node1: {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [{ id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'v1' }]
      }
    };
    const result = getReferenceVariableValue({
      value: [['node1', 'out1']],
      nodesMap,
      variables: {}
    });
    expect(result).toEqual(['v1']);
  });

  it('should handle array of references', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      node1: {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'value1' }
        ]
      },
      node2: {
        nodeId: 'node2',
        name: 'test2',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out2', key: 'output2', type: FlowNodeOutputTypeEnum.static, value: 'value2' }
        ]
      }
    };
    const result = getReferenceVariableValue({
      value: [
        ['node1', 'out1'],
        ['node2', 'out2']
      ],
      nodesMap,
      variables: {}
    });
    expect(result).toEqual(['value1', 'value2']);
  });

  it('should handle array with VARIABLE_NODE_ID references', () => {
    const result = getReferenceVariableValue({
      value: [
        [VARIABLE_NODE_ID, 'var1'],
        [VARIABLE_NODE_ID, 'var2']
      ],
      nodesMap: {},
      variables: { var1: 'hello', var2: 'world' }
    });
    expect(result).toEqual(['hello', 'world']);
  });

  it('should filter undefined values from array result', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      node1: {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'value1' }
        ]
      }
    };
    const result = getReferenceVariableValue({
      value: [
        ['node1', 'out1'],
        ['node1', 'nonexistent']
      ],
      nodesMap,
      variables: {}
    });
    expect(result).toEqual(['value1']);
  });

  it('should preserve a mixed reference array when one source is missing', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      node1: {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: 'value1' }
        ]
      }
    };
    const result = getReferenceVariableValue({
      value: [
        ['node1', 'out1'],
        ['missingNode', 'out1'],
        [VARIABLE_NODE_ID, 'var1']
      ],
      nodesMap,
      variables: { var1: 'hello' }
    });
    expect(result).toEqual([
      ['node1', 'out1'],
      ['missingNode', 'out1'],
      [VARIABLE_NODE_ID, 'var1']
    ]);
  });

  it('should flatten array output values in reference array', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      node1: {
        nodeId: 'node1',
        name: 'test',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out1', key: 'output1', type: FlowNodeOutputTypeEnum.static, value: ['a', 'b'] }
        ]
      },
      node2: {
        nodeId: 'node2',
        name: 'test2',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [
          { id: 'out2', key: 'output2', type: FlowNodeOutputTypeEnum.static, value: ['c', 'd'] }
        ]
      }
    };
    const result = getReferenceVariableValue({
      value: [
        ['node1', 'out1'],
        ['node2', 'out2']
      ],
      nodesMap,
      variables: {}
    });
    expect(result).toEqual(['a', 'b', 'c', 'd']);
  });

  it('should handle array with 3+ references', () => {
    const nodesMap: Record<string, RuntimeNodeItemType> = {
      n1: {
        nodeId: 'n1',
        name: 'n1',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [{ id: 'o1', key: 'o1', type: FlowNodeOutputTypeEnum.static, value: 'r1' }]
      },
      n2: {
        nodeId: 'n2',
        name: 'n2',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [{ id: 'o2', key: 'o2', type: FlowNodeOutputTypeEnum.static, value: 'r2' }]
      },
      n3: {
        nodeId: 'n3',
        name: 'n3',
        flowNodeType: FlowNodeTypeEnum.chatNode,
        inputs: [],
        outputs: [{ id: 'o3', key: 'o3', type: FlowNodeOutputTypeEnum.static, value: 'r3' }]
      }
    };
    const result = getReferenceVariableValue({
      value: [
        ['n1', 'o1'],
        ['n2', 'o2'],
        ['n3', 'o3']
      ],
      nodesMap,
      variables: {}
    });
    expect(result).toEqual(['r1', 'r2', 'r3']);
  });

  it('should support Map as nodesMap', () => {
    const nodesMap = new Map<string, RuntimeNodeItemType>([
      [
        'node1',
        {
          nodeId: 'node1',
          name: 'test',
          flowNodeType: FlowNodeTypeEnum.chatNode,
          inputs: [],
          outputs: [{ id: 'out1', key: 'o1', type: FlowNodeOutputTypeEnum.static, value: 'mapVal' }]
        }
      ]
    ]);
    const result = getReferenceVariableValue({ value: ['node1', 'out1'], nodesMap, variables: {} });
    expect(result).toBe('mapVal');
  });
});

describe('formatVariableValByType', () => {
  it('should return value as is when no valueType', () => {
    expect(formatVariableValByType('test')).toBe('test');
  });

  it('should return undefined for null/undefined values', () => {
    expect(formatVariableValByType(null, WorkflowIOValueTypeEnum.string)).toBeUndefined();
    expect(formatVariableValByType(undefined, WorkflowIOValueTypeEnum.string)).toBeUndefined();
  });

  it('should return undefined for array type mismatch', () => {
    expect(
      formatVariableValByType('not array', WorkflowIOValueTypeEnum.arrayString)
    ).toBeUndefined();
  });

  it('should convert to boolean', () => {
    expect(formatVariableValByType(1, WorkflowIOValueTypeEnum.boolean)).toBe(true);
    expect(formatVariableValByType(0, WorkflowIOValueTypeEnum.boolean)).toBe(false);
    expect(formatVariableValByType('', WorkflowIOValueTypeEnum.boolean)).toBe(false);
  });

  it('should convert to number', () => {
    expect(formatVariableValByType('123', WorkflowIOValueTypeEnum.number)).toBe(123);
    expect(formatVariableValByType('3.14', WorkflowIOValueTypeEnum.number)).toBe(3.14);
  });

  it('should convert to string', () => {
    expect(formatVariableValByType(123, WorkflowIOValueTypeEnum.string)).toBe('123');
    expect(formatVariableValByType({ a: 1 }, WorkflowIOValueTypeEnum.string)).toBe('{"a":1}');
  });

  it('should return undefined for object type with non-object value', () => {
    expect(formatVariableValByType('string', WorkflowIOValueTypeEnum.object)).toBeUndefined();
    expect(formatVariableValByType('string', WorkflowIOValueTypeEnum.datasetQuote)).toBeUndefined();
    expect(formatVariableValByType('string', WorkflowIOValueTypeEnum.selectApp)).toBeUndefined();
    expect(
      formatVariableValByType('string', WorkflowIOValueTypeEnum.selectDataset)
    ).toBeUndefined();
  });

  it('should return object value as is for object types', () => {
    const obj = { a: 1 };
    expect(formatVariableValByType(obj, WorkflowIOValueTypeEnum.object)).toBe(obj);
    expect(formatVariableValByType(obj, WorkflowIOValueTypeEnum.datasetQuote)).toBe(obj);
  });
});

describe('textAdaptGptResponse', () => {
  it('should create GPT response format with text', () => {
    const result = textAdaptGptResponse({ text: 'Hello' });
    expect(result).toEqual({
      id: '',
      object: '',
      created: 0,
      model: '',
      choices: [
        {
          delta: {
            role: 'assistant',
            content: 'Hello'
          },
          index: 0,
          finish_reason: null
        }
      ]
    });
  });

  it('should include reasoning_content when provided', () => {
    const result = textAdaptGptResponse({ text: 'Hello', reasoning_content: 'Thinking...' });
    expect(result.choices[0].delta.reasoning_content).toBe('Thinking...');
  });

  it('should include model when provided', () => {
    const result = textAdaptGptResponse({ text: 'Hello', model: 'gpt-4' });
    expect(result.model).toBe('gpt-4');
  });

  it('should include finish_reason when provided', () => {
    const result = textAdaptGptResponse({ text: 'Hello', finish_reason: 'stop' });
    expect(result.choices[0].finish_reason).toBe('stop');
  });

  it('should include extraData when provided', () => {
    const result = textAdaptGptResponse({ text: 'Hello', extraData: { custom: 'data' } });
    expect((result as any).custom).toBe('data');
  });

  it('should handle null text', () => {
    const result = textAdaptGptResponse({ text: null });
    expect(result.choices[0].delta.content).toBe(null);
  });

  it('should handle undefined text', () => {
    const result = textAdaptGptResponse({});
    expect(result.choices[0].delta.content).toBeUndefined();
  });
});

describe('attachClientInteractiveCard', () => {
  const askArgs = JSON.stringify({
    reason: 'Clarify',
    blockerType: 'user_choice',
    questions: [
      {
        question: 'Which?',
        options: [
          { summary: 'A', value: 'a' },
          { summary: 'B', value: 'b' }
        ]
      }
    ]
  });

  it('attaches direct agentAsk into matching modelResponseId via shallow copy and appends child-tool Ask / userSelect as standalone items', () => {
    const originalGroup: AIChatItemValueItemType = {
      modelResponseId: 'resp-1',
      reasoning: { content: 'Thinking...' },
      toolCallIds: ['tool-1', 'ask-1'],
      tools: [
        {
          id: 'tool-1',
          toolName: 'Search',
          toolAvatar: '',
          functionName: 'search',
          params: '{}',
          response: 'ok'
        }
      ]
    };
    const values: AIChatItemValueItemType[] = [originalGroup];
    const directAsk: ClientInteractiveCard = {
      type: 'agentAsk',
      params: { toolCallId: 'ask-1', arguments: askArgs },
      interruptId: 'int-ask-1',
      status: 'pending'
    };
    const childAsk: PersistedInteractiveCard = {
      type: 'agentAsk',
      params: { toolCallId: 'ask-1', arguments: askArgs },
      interruptId: 'int-child-ask',
      status: 'pending',
      parentToolCallId: 'parent-call-1'
    };
    const selectCard: ClientInteractiveCard = {
      type: 'userSelect',
      params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] },
      interruptId: 'int-sel-1',
      status: 'pending'
    };

    attachClientInteractiveCard(values, directAsk);
    attachClientInteractiveCard(values, childAsk);
    attachClientInteractiveCard(values, selectCard);

    expect(values).toHaveLength(3);
    expect(values[0]).not.toBe(originalGroup);
    expect(originalGroup.interactive).toBeUndefined();
    expect(values[0]).toMatchObject({
      modelResponseId: 'resp-1',
      reasoning: { content: 'Thinking...' },
      toolCallIds: ['tool-1', 'ask-1'],
      interactive: directAsk
    });
    expect(values[1]).toEqual({ interactive: childAsk });
    expect(values[2]).toEqual({ interactive: selectCard });
  });

  it('attaches parallel direct agentAsk(call_0) cards to their own modelResponseId without overwriting sibling formal cards', () => {
    const values: AIChatItemValueItemType[] = [
      { modelResponseId: 'resp-ask-a', toolCallIds: ['call_0'] },
      { modelResponseId: 'resp-ask-b', toolCallIds: ['call_0'] }
    ];
    const askA: PersistedInteractiveCard = {
      type: 'agentAsk',
      params: { toolCallId: 'call_0', arguments: askArgs },
      interruptId: 'int-ask-a',
      parentModelResponseId: 'resp-ask-a',
      status: 'pending'
    };
    const askB: PersistedInteractiveCard = {
      type: 'agentAsk',
      params: { toolCallId: 'call_0', arguments: askArgs },
      interruptId: 'int-ask-b',
      parentModelResponseId: 'resp-ask-b',
      status: 'pending'
    };

    // 乱序挂载 [B, A]：各自精确落到所属 modelResponseId 分组
    attachClientInteractiveCard(values, askB);
    attachClientInteractiveCard(values, askA);
    expect(values).toHaveLength(2);
    expect(values[0]).toMatchObject({
      modelResponseId: 'resp-ask-a',
      interactive: { interruptId: 'int-ask-a', parentModelResponseId: 'resp-ask-a' }
    });
    expect(values[1]).toMatchObject({
      modelResponseId: 'resp-ask-b',
      interactive: { interruptId: 'int-ask-b', parentModelResponseId: 'resp-ask-b' }
    });

    // 无 parentModelResponseId 的兼容卡片挂载时，绝不覆盖已挂载不同正式 interruptId 的兄弟槽位
    const legacyValues: AIChatItemValueItemType[] = [
      { modelResponseId: 'resp-legacy-a', toolCallIds: ['call_0'] },
      { modelResponseId: 'resp-legacy-b', toolCallIds: ['call_0'] }
    ];
    attachClientInteractiveCard(legacyValues, {
      type: 'agentAsk',
      params: { toolCallId: 'call_0', arguments: askArgs },
      interruptId: 'int-legacy-a',
      status: 'pending'
    });
    attachClientInteractiveCard(legacyValues, {
      type: 'agentAsk',
      params: { toolCallId: 'call_0', arguments: askArgs },
      interruptId: 'int-legacy-b',
      status: 'pending'
    });
    expect(legacyValues).toHaveLength(2);
    expect(legacyValues.map((v) => v.interactive?.interruptId)).toEqual([
      'int-legacy-a',
      'int-legacy-b'
    ]);

    // 滚动升级无 parentModelResponseId 的旧 Ask 绝不误挂入已承载同 toolCallId 普通工具调用的分组
    const normalToolValues: AIChatItemValueItemType[] = [
      {
        modelResponseId: 'resp-weather',
        toolCallIds: ['call_0'],
        tools: [
          {
            id: 'call_0',
            functionName: 'weather',
            toolName: 'Weather',
            toolAvatar: '',
            params: '{}',
            response: 'Sunny'
          }
        ]
      }
    ];
    attachClientInteractiveCard(normalToolValues, {
      type: 'agentAsk',
      params: { toolCallId: 'call_0', arguments: askArgs },
      interruptId: 'int-carryover-legacy',
      status: 'pending'
    });
    expect(normalToolValues).toHaveLength(2);
    expect(normalToolValues[0].interactive).toBeUndefined();
    expect(normalToolValues[1].interactive?.interruptId).toBe('int-carryover-legacy');
  });
});

describe('checkpoint key encoding helpers', () => {
  it('encodes edge keys and scope segments without delimiter collisions', () => {
    const key1 = encodeEdgeStateKey({
      source: 'node:1|a',
      sourceHandle: 'out->right',
      target: 'node:2',
      targetHandle: 'in|left'
    });
    const key2 = encodeEdgeStateKey({
      source: 'node:1',
      sourceHandle: 'a|out->right',
      target: 'node:2',
      targetHandle: 'in|left'
    });

    expect(key1).not.toBe(key2);
    expect(encodeScopeSegment('a/b|c')).toBe('a%2Fb%7Cc');
  });
});
