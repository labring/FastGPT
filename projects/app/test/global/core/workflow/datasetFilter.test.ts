import { describe, expect, it } from 'vitest';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { isCollectionFilterModelInputHidden } from '@/global/core/workflow/datasetFilter';

describe('isCollectionFilterModelInputHidden', () => {
  it('hides the tag filter model input when the filter is not automatic', () => {
    expect(
      isCollectionFilterModelInputHidden({
        key: NodeInputKeyEnum.collectionFilterModelId,
        isAutoCollectionFilter: false
      })
    ).toBe(true);
  });

  it('hides the legacy model name channel as well', () => {
    expect(
      isCollectionFilterModelInputHidden({
        key: NodeInputKeyEnum.collectionFilterModel,
        isAutoCollectionFilter: false
      })
    ).toBe(true);
  });

  it('keeps the tag filter model input visible in automatic mode', () => {
    expect(
      isCollectionFilterModelInputHidden({
        key: NodeInputKeyEnum.collectionFilterModelId,
        isAutoCollectionFilter: true
      })
    ).toBe(false);
    expect(
      isCollectionFilterModelInputHidden({
        key: NodeInputKeyEnum.collectionFilterModel,
        isAutoCollectionFilter: true
      })
    ).toBe(false);
  });

  it('never hides the filter value input itself', () => {
    expect(
      isCollectionFilterModelInputHidden({
        key: NodeInputKeyEnum.collectionFilterMatch,
        isAutoCollectionFilter: false
      })
    ).toBe(false);
  });
});
