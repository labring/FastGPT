import { describe, expect, it } from 'vitest';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  collectionFilterModelInputKeys,
  workflowSystemModelSlots
} from '@fastgpt/global/core/workflow/model/constants';

describe('collection filter model slot', () => {
  it('exposes the stable id and the legacy name channel of the same slot', () => {
    const slot = workflowSystemModelSlots.find((item) => item.feature === 'collection_filter');

    expect(slot?.modelIdKey).toBe(NodeInputKeyEnum.collectionFilterModelId);
    expect(slot?.legacyKey).toBe(NodeInputKeyEnum.collectionFilterModel);
    expect(collectionFilterModelInputKeys).toEqual([slot?.modelIdKey, slot?.legacyKey]);
  });
});
