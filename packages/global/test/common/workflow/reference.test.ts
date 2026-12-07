import { describe, expect, it } from 'vitest';
import {
  areWorkflowValueTypesCompatible,
  getWorkflowInterpolationSourceValueTypes,
  getWorkflowReferenceSourceValueTypes,
  getSelectedInputRenderType,
  nodeInputIsReference,
  isValidReferenceValueFormat,
  isValidReferenceValue,
  isValidArrayReferenceValue,
  getHandleId,
  getWorkflowReferenceSourceNodes,
  filterSelectableWorkflowNodeOutputs
} from '@fastgpt/global/common/workflow/reference';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  WorkflowIOValueTypeEnum,
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID
} from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';

it('excludes a disabled error output even when the node catches errors', () => {
  const output = {
    id: 'error',
    key: 'error',
    type: FlowNodeOutputTypeEnum.error
  };
  expect(
    filterSelectableWorkflowNodeOutputs({
      outputs: [output, { ...output, id: 'disabled', invalid: true }],
      catchError: true
    })
  ).toEqual([output]);
});

describe('getWorkflowReferenceSourceNodes', () => {
  it('keeps nearest sources first and ignores missing, self and cross-scope edges', () => {
    const nodes = new Map(
      ['target', 'direct', 'ancestor', 'foreign'].map((nodeId) => [
        nodeId,
        {
          nodeId,
          name: nodeId,
          flowNodeType: FlowNodeTypeEnum.code,
          parentNodeId: nodeId === 'foreign' ? 'other' : undefined,
          inputs: [],
          outputs: []
        } satisfies StoreNodeItemType
      ])
    );
    const params = {
      nodeId: 'target',
      getNodeById: (id: string) => nodes.get(id),
      edges: [
        { source: 'ancestor', target: 'direct' },
        { source: 'direct', target: 'target' },
        { source: 'target', target: 'ancestor' },
        { source: 'missing', target: 'target' },
        { source: 'foreign', target: 'target' }
      ]
    };
    expect(getWorkflowReferenceSourceNodes(params).map((node) => node.nodeId)).toEqual([
      'direct',
      'ancestor'
    ]);
    expect(getWorkflowReferenceSourceNodes({ ...params, nodeId: 'missing' })).toEqual([]);
  });

  it.each([
    { nodeId: 'tool', expected: ['completedCall', 'start'] },
    { nodeId: 'nextTool', expected: ['tool', 'completedCall', 'start'] },
    { nodeId: 'nestedTool', expected: ['tool', 'completedCall', 'start'] },
    { nodeId: 'child', expected: ['loopStart', 'nextTool', 'tool', 'completedCall', 'start'] },
    { nodeId: 'mainNext', expected: ['caller', 'completedCall', 'start'] }
  ])('excludes pending tool callers from references for $nodeId', ({ nodeId, expected }) => {
    const nodes = new Map<string, StoreNodeItemType>(
      [
        'start',
        'completedCall',
        'caller',
        'tool',
        'nextTool',
        'nestedCaller',
        'nestedTool',
        'loop',
        'loopStart',
        'child',
        'mainNext'
      ].map((id) => [
        id,
        {
          nodeId: id,
          name: id,
          flowNodeType: ['completedCall', 'caller', 'nestedCaller'].includes(id)
            ? FlowNodeTypeEnum.toolCall
            : FlowNodeTypeEnum.code,
          parentNodeId: ['loopStart', 'child'].includes(id) ? 'loop' : undefined,
          inputs: [],
          outputs: []
        }
      ])
    );
    const loop = nodes.get('loop')!;
    loop.flowNodeType = FlowNodeTypeEnum.loopRun;
    // 旧配置可能已错误引用调用者；子节点继承父容器输入时也不能重新暴露该输出。
    loop.inputs = [
      {
        key: NodeInputKeyEnum.loopRunInputArray,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.reference],
        value: ['caller', 'answerText']
      }
    ];
    const sources = getWorkflowReferenceSourceNodes({
      nodeId,
      getNodeById: (id) => nodes.get(id),
      edges: [
        { source: 'start', target: 'completedCall' },
        { source: 'completedCall', target: 'caller' },
        { source: 'caller', target: 'tool', targetHandle: NodeOutputKeyEnum.selectedTools },
        { source: 'tool', target: 'nextTool' },
        { source: 'tool', target: 'nestedCaller' },
        {
          source: 'nestedCaller',
          target: 'nestedTool',
          targetHandle: NodeOutputKeyEnum.selectedTools
        },
        { source: 'nextTool', target: 'loop' },
        { source: 'loopStart', target: 'child' },
        { source: 'caller', target: 'mainNext' }
      ]
    });

    expect(sources.map((node) => node.nodeId)).toEqual(expected);
  });
});

describe('nodeInputIsReference', () => {
  it('should use the canonical selectedType', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.reference
    };

    expect(getSelectedInputRenderType(input)).toBe(FlowNodeInputTypeEnum.reference);
    expect(nodeInputIsReference(input)).toBe(true);
  });

  it('should return false when renderTypeList first item is not reference', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      renderTypeList: [FlowNodeInputTypeEnum.input]
    };
    expect(nodeInputIsReference(input)).toBe(false);
  });

  it('should return false when the current selected type is not a reference', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.input
    };
    expect(nodeInputIsReference(input)).toBe(false);
  });

  it('should return false when renderTypeList is undefined', () => {
    const input = {
      key: 'test',
      label: 'Test'
    } as FlowNodeInputItemType;
    expect(nodeInputIsReference(input)).toBe(false);
  });

  it('should default to the first current render type when selectedType is absent', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      renderTypeList: [FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.input]
    };
    expect(nodeInputIsReference(input)).toBe(true);
  });

  it('should treat settingDatasetQuotePrompt as reference', () => {
    const input: FlowNodeInputItemType = {
      key: NodeInputKeyEnum.aiChatDatasetQuote,
      label: 'Dataset quote',
      renderTypeList: [FlowNodeInputTypeEnum.settingDatasetQuotePrompt],
      valueType: WorkflowIOValueTypeEnum.datasetQuote
    };
    expect(nodeInputIsReference(input)).toBe(true);
  });
});

describe('isValidReferenceValueFormat', () => {
  it('should return true for valid reference format [string, string]', () => {
    expect(isValidReferenceValueFormat(['nodeId', 'outputKey'])).toBe(true);
  });

  it('should return true for reference with optional second element', () => {
    expect(isValidReferenceValueFormat(['nodeId', undefined])).toBe(true);
  });

  it('should return false for non-array values', () => {
    expect(isValidReferenceValueFormat('not an array')).toBe(false);
    expect(isValidReferenceValueFormat(123)).toBe(false);
    expect(isValidReferenceValueFormat(null)).toBe(false);
    expect(isValidReferenceValueFormat(undefined)).toBe(false);
    expect(isValidReferenceValueFormat({})).toBe(false);
  });

  it('should return false for array with wrong length', () => {
    expect(isValidReferenceValueFormat(['single'])).toBe(false);
    expect(isValidReferenceValueFormat(['one', 'two', 'three'])).toBe(false);
    expect(isValidReferenceValueFormat([])).toBe(false);
  });

  it('should return false when first element is not string', () => {
    expect(isValidReferenceValueFormat([123, 'outputKey'])).toBe(false);
    expect(isValidReferenceValueFormat([null, 'outputKey'])).toBe(false);
  });
});

describe('isValidReferenceValue', () => {
  const nodeIds = ['node1', 'node2', 'node3'];

  it('should return true for valid reference with existing nodeId', () => {
    expect(isValidReferenceValue(['node1', 'output'], nodeIds)).toBe(true);
    expect(isValidReferenceValue(['node2', 'output'], nodeIds)).toBe(true);
  });

  it('should return true for VARIABLE_NODE_ID reference', () => {
    expect(isValidReferenceValue([VARIABLE_NODE_ID, 'varKey'], nodeIds)).toBe(true);
  });

  it('should return false for non-existent nodeId', () => {
    expect(isValidReferenceValue(['nonExistent', 'output'], nodeIds)).toBe(false);
  });

  it('should return false for invalid format', () => {
    expect(isValidReferenceValue('not an array', nodeIds)).toBe(false);
    expect(isValidReferenceValue(['single'], nodeIds)).toBe(false);
  });

  it('should handle empty nodeIds array', () => {
    expect(isValidReferenceValue(['node1', 'output'], [])).toBe(false);
    expect(isValidReferenceValue([VARIABLE_NODE_ID, 'varKey'], [])).toBe(true);
  });
});

describe('isValidArrayReferenceValue', () => {
  const nodeIds = ['node1', 'node2'];

  it('should return true for valid array of references', () => {
    const value = [
      ['node1', 'output1'],
      ['node2', 'output2']
    ];
    expect(isValidArrayReferenceValue(value, nodeIds)).toBe(true);
  });

  it('should return true for empty array', () => {
    expect(isValidArrayReferenceValue([], nodeIds)).toBe(true);
  });

  it('should return false for non-array value', () => {
    expect(isValidArrayReferenceValue('not an array', nodeIds)).toBe(false);
    expect(isValidArrayReferenceValue(null, nodeIds)).toBe(false);
  });

  it('should return false if any element is invalid', () => {
    const value = [
      ['node1', 'output1'],
      ['nonExistent', 'output2']
    ];
    expect(isValidArrayReferenceValue(value, nodeIds)).toBe(false);
  });

  it('should return true when all elements reference VARIABLE_NODE_ID', () => {
    const value = [
      [VARIABLE_NODE_ID, 'var1'],
      [VARIABLE_NODE_ID, 'var2']
    ];
    expect(isValidArrayReferenceValue(value, [])).toBe(true);
  });
});

describe('getHandleId', () => {
  it('should return correct handle id for source type', () => {
    const result = getHandleId({ nodeId: 'node1', type: 'source', key: 'output1' });
    expect(result).toBe('node1-source-output1');
  });

  it('should return correct handle id for source_catch type', () => {
    const result = getHandleId({ nodeId: 'node2', type: 'source_catch', key: 'error' });
    expect(result).toBe('node2-source_catch-error');
  });

  it('should return correct handle id for target type', () => {
    const result = getHandleId({ nodeId: 'node3', type: 'target', key: 'input1' });
    expect(result).toBe('node3-target-input1');
  });

  it('should handle empty strings', () => {
    const result = getHandleId({ nodeId: '', type: 'source', key: '' });
    expect(result).toBe('-source-');
  });
});

describe('getWorkflowReferenceSourceValueTypes', () => {
  it('publishes the reference selector contract for array inputs', () => {
    expect(getWorkflowReferenceSourceValueTypes(WorkflowIOValueTypeEnum.arrayString)).toEqual([
      WorkflowIOValueTypeEnum.string,
      WorkflowIOValueTypeEnum.arrayString,
      WorkflowIOValueTypeEnum.arrayAny,
      WorkflowIOValueTypeEnum.any
    ]);
  });

  it('allows every source type for text interpolation', () => {
    expect(getWorkflowInterpolationSourceValueTypes()).toEqual(
      expect.arrayContaining([
        WorkflowIOValueTypeEnum.string,
        WorkflowIOValueTypeEnum.number,
        WorkflowIOValueTypeEnum.boolean,
        WorkflowIOValueTypeEnum.object,
        WorkflowIOValueTypeEnum.arrayAny
      ])
    );
  });
});

describe('areWorkflowValueTypesCompatible', () => {
  it.each([
    [WorkflowIOValueTypeEnum.string, WorkflowIOValueTypeEnum.string, true],
    [WorkflowIOValueTypeEnum.string, WorkflowIOValueTypeEnum.number, false],
    [WorkflowIOValueTypeEnum.string, WorkflowIOValueTypeEnum.boolean, false],
    [WorkflowIOValueTypeEnum.string, WorkflowIOValueTypeEnum.object, false],
    [WorkflowIOValueTypeEnum.string, WorkflowIOValueTypeEnum.arrayString, false],
    [WorkflowIOValueTypeEnum.number, WorkflowIOValueTypeEnum.string, false],
    [WorkflowIOValueTypeEnum.boolean, WorkflowIOValueTypeEnum.string, false],
    [WorkflowIOValueTypeEnum.arrayString, WorkflowIOValueTypeEnum.string, true],
    [WorkflowIOValueTypeEnum.arrayString, WorkflowIOValueTypeEnum.arrayString, true],
    [WorkflowIOValueTypeEnum.arrayString, WorkflowIOValueTypeEnum.number, false],
    [WorkflowIOValueTypeEnum.arrayObject, WorkflowIOValueTypeEnum.datasetQuote, true],
    [WorkflowIOValueTypeEnum.string, WorkflowIOValueTypeEnum.arrayString, false],
    [WorkflowIOValueTypeEnum.arrayAny, WorkflowIOValueTypeEnum.string, true]
  ] as const)('checks %s input against %s source: %s', (expected, actual, compatible) => {
    expect(areWorkflowValueTypesCompatible({ expected, actual })).toBe(compatible);
  });
});
