import { describe, expect, it } from 'vitest';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppModelIssueSchema } from '@fastgpt/global/core/ai/model/issue';
import { Types } from '@fastgpt/service/common/mongo';
import {
  computeAppModelIssues,
  computeDatasetModelIssues,
  createReferenceModelLookup,
  resolveEffectiveModelStatus
} from '@fastgpt/service/core/ai/model/issue';

describe('stored model issues', () => {
  it('deduplicates app issues and includes a deleted type only for invalid models', () => {
    const lookup = createReferenceModelLookup([
      { modelId: 'normal', type: ModelTypeEnum.llm, isActive: true },
      { modelId: 'disabled', type: ModelTypeEnum.llm, isUpcomingDeprecation: true },
      {
        modelId: 'warning',
        type: ModelTypeEnum.rerank,
        isActive: true,
        isUpcomingDeprecation: true
      },
      { modelId: 'vector', type: ModelTypeEnum.embedding, isActive: false }
    ]);
    const modelIds = [
      'warning',
      'unknown',
      'voice',
      'vector',
      'disabled',
      'warning',
      'normal',
      'old-index'
    ];
    expect(
      computeAppModelIssues({
        modelIds,
        lookup,
        deletedModelTypeById: new Map([
          ['voice', ModelTypeEnum.tts],
          ['old-index', ModelTypeEnum.embedding]
        ])
      })
    ).toEqual([
      { modelId: 'disabled', status: 'disabled' },
      { modelId: 'unknown', status: 'invalid' },
      { modelId: 'voice', status: 'invalid', modelType: ModelTypeEnum.tts },
      { modelId: 'warning', status: 'upcoming_deprecation' }
    ]);
    expect(
      AppModelIssueSchema.safeParse({
        modelId: 'voice',
        status: 'disabled',
        modelType: ModelTypeEnum.tts
      }).success
    ).toBe(false);
  });

  it('reports each configured dataset slot and matches BSON IDs against the directory', () => {
    const id = new Types.ObjectId();
    expect(
      computeDatasetModelIssues(
        { agentModelId: id, vlmModelId: null, vectorModelId: 'deleted' },
        createReferenceModelLookup([{ modelId: String(id), type: ModelTypeEnum.llm }])
      )
    ).toEqual([
      { slot: 'agent', modelId: String(id), status: 'disabled' },
      { slot: 'embedding', modelId: 'deleted', status: 'invalid' }
    ]);
  });

  it('prioritizes deletion over disablement and team disablement over a downlisting warning', () => {
    const model = { isActive: true, isUpcomingDeprecation: true };
    expect(resolveEffectiveModelStatus(model, true)).toBe('disabled');
    expect(resolveEffectiveModelStatus({ ...model, deleteTime: new Date() }, true)).toBe('invalid');
  });
});
