import { describe, expect, it } from 'vitest';
import {
  getOrInitModuleInputValue,
  getWorkflowSecretInputKind,
  normalizeDatasetSelectValue,
  normalizeSelectedDatasets,
  parseSelectedDatasetSnapshots,
  projectExternalVariableInput
} from '@fastgpt/global/common/workflow/input';
import { isToolParamInput } from '@fastgpt/global/common/workflow/editor/utils';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';

describe('isToolParamInput', () => {
  const input = {
    key: 'query',
    canEdit: true,
    defaultToAgentGenerated: true,
    renderTypeList: [FlowNodeInputTypeEnum.input]
  };

  it('accepts editable inputs that default to Agent generation', () => {
    expect(isToolParamInput(input)).toBe(true);
  });

  it('rejects inputs that cannot be Agent generated', () => {
    expect(isToolParamInput({ ...input, key: NodeInputKeyEnum.forbidStream })).toBe(false);
    expect(isToolParamInput({ ...input, canAgentGenerated: false })).toBe(false);
    expect(isToolParamInput({ ...input, canEdit: false })).toBe(false);
    expect(isToolParamInput({ ...input, defaultToAgentGenerated: false })).toBe(false);
  });
});

describe('normalizeDatasetSelectValue', () => {
  it('兼容历史单对象并保留展示快照和资源错误标记', () => {
    const dataset = {
      datasetId: 'dataset-1',
      name: 'Dataset',
      avatar: 'avatar.png',
      vectorModel: { model: 'embedding' },
      error: 'resource_missing'
    };

    expect(normalizeDatasetSelectValue(dataset)).toEqual([dataset]);
  });

  it.each([undefined, null, 'dataset-id', {}, []])(
    '将无效或未配置的值 %# 归一为空列表',
    (value) => {
      expect(normalizeDatasetSelectValue(value)).toEqual([]);
    }
  );

  it('过滤无效列表项并保留有效知识库的顺序，不展开嵌套数组', () => {
    const first = { datasetId: 'dataset-1', name: 'First' };
    const second = { datasetId: 'dataset-2', error: 'resource_no_permission' };
    const value = [
      first,
      ['source-node', 'datasets'],
      [{ datasetId: 'nested-dataset' }],
      null,
      undefined,
      false,
      0,
      'dataset-id',
      {},
      { datasetId: 123 },
      { datasetId: '' },
      { datasetId: ' \t' },
      second
    ];

    expect(normalizeDatasetSelectValue(value)).toEqual([first, second]);
    expect(value).toHaveLength(13);
  });
});

describe('parseSelectedDatasetSnapshots', () => {
  it('兼容字符串 ID、展示快照对象与单值，保留 error 标记并过滤空白和非法项', () => {
    expect(parseSelectedDatasetSnapshots(undefined)).toEqual([]);
    expect(parseSelectedDatasetSnapshots(null)).toEqual([]);
    expect(parseSelectedDatasetSnapshots('  ds-single  ')).toEqual([{ datasetId: 'ds-single' }]);

    expect(
      parseSelectedDatasetSnapshots([
        '  ds-1  ',
        '   ',
        {
          datasetId: ' ds-2 ',
          name: 'KB 2',
          avatar: '/kb.png',
          vectorModel: { modelId: 'm-1', model: 'text-embedding-v3' },
          error: 'resource_missing'
        },
        { datasetId: '' },
        null,
        { foo: 'bar' }
      ])
    ).toEqual([
      { datasetId: 'ds-1' },
      {
        datasetId: 'ds-2',
        name: 'KB 2',
        avatar: '/kb.png',
        vectorModel: { modelId: 'm-1', model: 'text-embedding-v3' },
        error: 'resource_missing'
      }
    ]);

    expect(
      normalizeSelectedDatasets([
        { datasetId: 'ds-legacy', name: 'Legacy KB', avatar: '' },
        { datasetId: 'ds-id-only', vectorModel: { modelId: 'm-2' } }
      ])
    ).toEqual([
      {
        datasetId: 'ds-legacy',
        name: 'Legacy KB',
        avatar: '',
        vectorModel: { model: '' }
      },
      {
        datasetId: 'ds-id-only',
        name: 'ds-id-only',
        avatar: '',
        vectorModel: { modelId: 'm-2', model: '' }
      }
    ]);
  });
});

describe('getWorkflowSecretInputKind', () => {
  it.each([
    [FlowNodeTypeEnum.httpRequest468, NodeInputKeyEnum.headerSecret, 'headers'],
    [FlowNodeTypeEnum.tool, NodeInputKeyEnum.systemInputConfig, 'systemConfig'],
    [FlowNodeTypeEnum.toolSet, NodeInputKeyEnum.systemInputConfig, 'systemConfig'],
    [FlowNodeTypeEnum.pluginModule, NodeInputKeyEnum.systemInputConfig, 'systemConfig'],
    [FlowNodeTypeEnum.code, NodeInputKeyEnum.headerSecret, undefined],
    [FlowNodeTypeEnum.code, NodeInputKeyEnum.systemInputConfig, undefined],
    [FlowNodeTypeEnum.httpRequest468, 'business', undefined],
    [undefined, NodeInputKeyEnum.headerSecret, undefined]
  ])('identifies %s / %s only from its declared location', (flowNodeType, inputKey, expected) => {
    expect(getWorkflowSecretInputKind({ flowNodeType, inputKey })).toBe(expected);
  });
});

describe('projectExternalVariableInput', () => {
  it.each([
    [WorkflowIOValueTypeEnum.string, FlowNodeInputTypeEnum.input, true],
    [WorkflowIOValueTypeEnum.number, FlowNodeInputTypeEnum.numberInput, true],
    [WorkflowIOValueTypeEnum.boolean, FlowNodeInputTypeEnum.switch, true],
    [WorkflowIOValueTypeEnum.arrayString, FlowNodeInputTypeEnum.JSONEditor, true],
    [WorkflowIOValueTypeEnum.arrayNumber, FlowNodeInputTypeEnum.JSONEditor, true],
    [WorkflowIOValueTypeEnum.arrayBoolean, FlowNodeInputTypeEnum.JSONEditor, true],
    [WorkflowIOValueTypeEnum.object, FlowNodeInputTypeEnum.JSONEditor, false],
    [WorkflowIOValueTypeEnum.arrayObject, FlowNodeInputTypeEnum.JSONEditor, false],
    [WorkflowIOValueTypeEnum.arrayAny, FlowNodeInputTypeEnum.JSONEditor, false],
    [WorkflowIOValueTypeEnum.any, FlowNodeInputTypeEnum.JSONEditor, false]
  ])(
    'should project %s external variables to a reference and manual input',
    (valueType, type, canAgentGenerated) => {
      const result = projectExternalVariableInput({
        key: 'externalVariable',
        label: 'External variable',
        valueType,
        renderTypeList: [FlowNodeInputTypeEnum.customVariable],
        selectedType: FlowNodeInputTypeEnum.customVariable,
        defaultValue: 'default-value'
      });

      expect(result).toMatchObject({
        canAgentGenerated,
        ...(canAgentGenerated ? { defaultToAgentGenerated: true } : {}),
        renderTypeList: [
          ...(canAgentGenerated ? [FlowNodeInputTypeEnum.agentGenerated] : []),
          FlowNodeInputTypeEnum.reference,
          type
        ],
        selectedType: canAgentGenerated
          ? FlowNodeInputTypeEnum.agentGenerated
          : FlowNodeInputTypeEnum.reference,
        defaultValue: 'default-value'
      });
    }
  );

  it('should leave regular inputs unchanged', () => {
    const input: FlowNodeInputItemType = {
      key: 'query',
      label: 'Query',
      renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
    };

    expect(projectExternalVariableInput(input)).toBe(input);
  });

  it('should allow AI generation for primitive external variables', () => {
    const result = projectExternalVariableInput({
      key: 'externalVariable',
      label: 'External variable',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.agentGenerated, FlowNodeInputTypeEnum.customVariable],
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    });

    expect(result).toMatchObject({
      canAgentGenerated: true,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.reference,
        FlowNodeInputTypeEnum.input
      ],
      selectedType: FlowNodeInputTypeEnum.agentGenerated
    });
  });

  it('should select AI generation by default without changing its existing position', () => {
    const result = projectExternalVariableInput({
      key: 'externalVariable',
      label: 'External variable',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.customVariable, FlowNodeInputTypeEnum.agentGenerated],
      selectedType: FlowNodeInputTypeEnum.customVariable
    });

    expect(result.renderTypeList).toEqual([
      FlowNodeInputTypeEnum.reference,
      FlowNodeInputTypeEnum.input,
      FlowNodeInputTypeEnum.agentGenerated
    ]);
    expect(result.selectedType).toBe(FlowNodeInputTypeEnum.agentGenerated);
  });

  it.each([FlowNodeInputTypeEnum.reference, FlowNodeInputTypeEnum.input])(
    'should preserve an explicit %s selection when projecting an external variable',
    (selectedType) => {
      const result = projectExternalVariableInput({
        key: 'externalVariable',
        label: 'External variable',
        valueType: WorkflowIOValueTypeEnum.string,
        renderTypeList: [
          FlowNodeInputTypeEnum.customVariable,
          FlowNodeInputTypeEnum.reference,
          FlowNodeInputTypeEnum.input
        ],
        selectedType
      });

      expect(result.renderTypeList).toEqual([
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.reference,
        FlowNodeInputTypeEnum.input
      ]);
      expect(result.selectedType).toBe(selectedType);
    }
  );

  it('should default a projected external variable without a saved selection to AI generation', () => {
    const result = projectExternalVariableInput<FlowNodeInputItemType>({
      key: 'externalVariable',
      label: 'External variable',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.customVariable]
    });

    expect(result.selectedType).toBe(FlowNodeInputTypeEnum.agentGenerated);
  });
});

describe('getOrInitModuleInputValue', () => {
  it('should return existing value when value is defined', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      value: 'existing value',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.input]
    };
    expect(getOrInitModuleInputValue(input)).toBe('existing value');
  });

  it('should return defaultValue when value is undefined but defaultValue exists', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      defaultValue: 'default value',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.input]
    };
    expect(getOrInitModuleInputValue(input)).toBe('default value');
  });

  it('should return false for boolean valueType when no value or defaultValue', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      valueType: WorkflowIOValueTypeEnum.boolean,
      renderTypeList: [FlowNodeInputTypeEnum.switch]
    };
    expect(getOrInitModuleInputValue(input)).toBe(false);
  });

  it('should return 0 for number valueType when no value or defaultValue', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      valueType: WorkflowIOValueTypeEnum.number,
      renderTypeList: [FlowNodeInputTypeEnum.numberInput]
    };
    expect(getOrInitModuleInputValue(input)).toBe(0);
  });

  it('should return empty string for string valueType when no value or defaultValue', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      valueType: WorkflowIOValueTypeEnum.string,
      renderTypeList: [FlowNodeInputTypeEnum.input]
    };
    expect(getOrInitModuleInputValue(input)).toBe('');
  });

  it('should return undefined for other valueTypes when no value or defaultValue', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      valueType: WorkflowIOValueTypeEnum.object,
      renderTypeList: [FlowNodeInputTypeEnum.JSONEditor]
    };
    expect(getOrInitModuleInputValue(input)).toBeUndefined();
  });

  it('should return undefined when valueType is not defined', () => {
    const input: FlowNodeInputItemType = {
      key: 'test',
      label: 'Test',
      renderTypeList: [FlowNodeInputTypeEnum.input]
    };
    expect(getOrInitModuleInputValue(input)).toBeUndefined();
  });

  it.each([
    {
      value: 0,
      defaultValue: 42,
      valueType: WorkflowIOValueTypeEnum.number,
      renderType: FlowNodeInputTypeEnum.numberInput
    },
    {
      value: false,
      defaultValue: true,
      valueType: WorkflowIOValueTypeEnum.boolean,
      renderType: FlowNodeInputTypeEnum.switch
    },
    {
      value: '',
      defaultValue: 'default value',
      valueType: WorkflowIOValueTypeEnum.string,
      renderType: FlowNodeInputTypeEnum.input
    }
  ])(
    'should preserve falsy value $value instead of its default',
    ({ value, defaultValue, valueType, renderType }) => {
      const input: FlowNodeInputItemType = {
        key: 'test',
        label: 'Test',
        value,
        defaultValue,
        valueType,
        renderTypeList: [renderType]
      };
      expect(getOrInitModuleInputValue(input)).toBe(value);
    }
  );
});
