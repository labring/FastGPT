import { describe, expect, it } from 'vitest';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { isCollectionFilterModelInputHidden } from '@/global/core/workflow/datasetFilter';

const makeInput = (key: string): FlowNodeInputItemType => ({
  key,
  label: key,
  renderTypeList: [FlowNodeInputTypeEnum.input],
  valueType: WorkflowIOValueTypeEnum.string
});

const modelIdInput = makeInput(NodeInputKeyEnum.collectionFilterModelId);
const legacyInput = makeInput(NodeInputKeyEnum.collectionFilterModel);
const filterValueInput = makeInput(NodeInputKeyEnum.collectionFilterMatch);

describe('isCollectionFilterModelInputHidden', () => {
  it('hides the tag filter model input of the dataset search node when the filter is not automatic', () => {
    expect(
      isCollectionFilterModelInputHidden({
        input: modelIdInput,
        isAutoCollectionFilter: false,
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode
      })
    ).toBe(true);
    expect(
      isCollectionFilterModelInputHidden({
        input: legacyInput,
        isAutoCollectionFilter: false,
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode
      })
    ).toBe(true);
  });

  it('keeps the tag filter model input of the dataset search node in automatic mode', () => {
    expect(
      isCollectionFilterModelInputHidden({
        input: modelIdInput,
        isAutoCollectionFilter: true,
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode
      })
    ).toBe(false);
    expect(
      isCollectionFilterModelInputHidden({
        input: legacyInput,
        isAutoCollectionFilter: true,
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode
      })
    ).toBe(false);
  });

  it('keeps the same-named inputs of an external tool editable', () => {
    expect(
      isCollectionFilterModelInputHidden({
        input: makeInput(NodeInputKeyEnum.collectionFilterModel),
        isAutoCollectionFilter: false,
        flowNodeType: FlowNodeTypeEnum.tool
      })
    ).toBe(false);
    expect(
      isCollectionFilterModelInputHidden({
        input: makeInput(NodeInputKeyEnum.collectionFilterModelId),
        isAutoCollectionFilter: false,
        flowNodeType: FlowNodeTypeEnum.tool
      })
    ).toBe(false);
  });

  it.each([
    FlowNodeTypeEnum.httpRequest468,
    FlowNodeTypeEnum.toolCall,
    FlowNodeTypeEnum.toolSet,
    FlowNodeTypeEnum.agent
  ])('keeps the same-named inputs on %s', (flowNodeType) => {
    expect(
      isCollectionFilterModelInputHidden({
        input: legacyInput,
        isAutoCollectionFilter: false,
        flowNodeType
      })
    ).toBe(false);
    expect(
      isCollectionFilterModelInputHidden({
        input: modelIdInput,
        isAutoCollectionFilter: false,
        flowNodeType
      })
    ).toBe(false);
  });

  it('never hides the filter value input itself', () => {
    expect(
      isCollectionFilterModelInputHidden({
        input: filterValueInput,
        isAutoCollectionFilter: false,
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode
      })
    ).toBe(false);
  });

  it('does not hide the model input when the node type is unknown', () => {
    expect(
      isCollectionFilterModelInputHidden({
        input: modelIdInput,
        isAutoCollectionFilter: false
      })
    ).toBe(false);
  });
});
