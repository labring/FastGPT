import { describe, expect, it } from 'vitest';
import {
  canInputBeAgentGenerated,
  canInputBeConfiguredAsToolParam,
  canInputBeManuallyConfigured
} from '@fastgpt/global/core/app/formEdit/utils';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';

const createMockInput = (
  overrides: Partial<FlowNodeInputItemType> = {}
): FlowNodeInputItemType => ({
  key: 'testKey',
  label: 'Test Label',
  renderTypeList: [FlowNodeInputTypeEnum.input],
  ...overrides
});

describe('agent generated deny render types', () => {
  it.each([
    FlowNodeInputTypeEnum.hidden,
    FlowNodeInputTypeEnum.selectDatasetParamsModal,
    FlowNodeInputTypeEnum.settingLLMModel,
    FlowNodeInputTypeEnum.customVariable,
    FlowNodeInputTypeEnum.datasetTagFilter,
    FlowNodeInputTypeEnum.datasetTagFilterAuto
  ])('should hide unsupported parent tool configuration type %s', (renderType) => {
    expect(canInputBeConfiguredAsToolParam(createMockInput({ renderTypeList: [renderType] }))).toBe(
      false
    );
  });

  it('never lets the agent generate the automatic tag filter marker', () => {
    const autoFilterInput = createMockInput({
      key: NodeInputKeyEnum.collectionFilterMatch,
      renderTypeList: [FlowNodeInputTypeEnum.datasetTagFilterAuto]
    });

    expect(canInputBeAgentGenerated(autoFilterInput)).toBe(false);
    expect(canInputBeManuallyConfigured(autoFilterInput)).toBe(false);
    expect(canInputBeConfiguredAsToolParam(autoFilterInput)).toBe(false);
  });
});
