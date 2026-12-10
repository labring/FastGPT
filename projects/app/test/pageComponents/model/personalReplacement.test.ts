import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { describe, expect, it } from 'vitest';
import { ReplacePersonalModelReferencesBodySchema } from '@fastgpt/global/openapi/core/ai/model/references';
import {
  buildPersonalReplacement,
  maxPersonalReplacementItems,
  selectPersonalReplacement,
  type PersonalReplacementSelection
} from '@/pageComponents/model/personalReplacement';

describe('personal model replacement selections', () => {
  const resourceId = '507f1f77bcf86cd799439011';
  const issue = {
    modelId: 'shared-old-model',
    status: 'disabled',
    type: ModelTypeEnum.llm
  } as const;

  it('keeps the same source in two knowledge-base slots as separate replacements', () => {
    const agentSelected = selectPersonalReplacement({
      selection: new Map(),
      category: 'dataset',
      resourceId,
      issue: { ...issue, slot: 'agent' },
      to: 'new-agent-model'
    });
    const selections = selectPersonalReplacement({
      selection: agentSelected,
      category: 'dataset',
      resourceId,
      issue: { ...issue, slot: 'vlm' },
      to: 'new-vision-model'
    });
    expect(
      ReplacePersonalModelReferencesBodySchema.parse(
        buildPersonalReplacement('dataset', selections)
      )
    ).toEqual({
      resourceType: 'dataset',
      items: [
        {
          datasetId: resourceId,
          replacements: [
            { from: issue.modelId, to: 'new-agent-model', slot: 'agent' },
            { from: issue.modelId, to: 'new-vision-model', slot: 'vlm' }
          ]
        }
      ]
    });
    expect(agentSelected.get(resourceId)?.size).toBe(1);
  });

  it('sends app IDs for workflow tools and drops an entry when its last target is cleared', () => {
    const selection = selectPersonalReplacement({
      selection: new Map(),
      category: 'tool',
      resourceId,
      issue,
      to: 'new-model'
    });
    expect(buildPersonalReplacement('tool', selection)).toEqual({
      resourceType: 'app',
      items: [{ appId: resourceId, replacements: [{ from: issue.modelId, to: 'new-model' }] }]
    });
    const cleared = selectPersonalReplacement({
      selection,
      category: 'tool',
      resourceId,
      issue,
      to: ''
    });
    expect(cleared.size).toBe(0);
  });

  it('limits resource count while allowing existing choices to be changed', () => {
    const selection: PersonalReplacementSelection = new Map(
      Array.from({ length: maxPersonalReplacementItems }, (_, index) => [
        String(index),
        new Map([['app:shared-old-model', { from: issue.modelId, to: 'new-model' }]])
      ])
    );
    expect(
      selectPersonalReplacement({ selection, category: 'tool', resourceId, issue, to: 'new-model' })
    ).toBe(selection);
    expect(
      selectPersonalReplacement({
        selection,
        category: 'tool',
        resourceId: '1',
        issue,
        to: 'another'
      }).size
    ).toBe(maxPersonalReplacementItems);
  });
});
