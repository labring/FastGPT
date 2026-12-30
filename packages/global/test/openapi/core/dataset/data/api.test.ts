import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { SearchDataResponseItemSchema } from '@fastgpt/global/core/dataset/type';
import {
  InsertDataBodySchema,
  PushDataBodySchema
} from '@fastgpt/global/openapi/core/dataset/data/api';

const objectId = '507f1f77bcf86cd799439011';

describe('dataset data metadata API schemas', () => {
  it('keeps metadata in the immediate insert request schema', () => {
    const result = InsertDataBodySchema.parse({
      collectionId: objectId,
      q: 'question',
      metadata: {
        rank: 3,
        nested: { source: 'crm' }
      }
    });

    expect(result.metadata).toEqual({
      rank: 3,
      nested: { source: 'crm' }
    });
  });

  it('accepts arbitrary JSON metadata in search responses', () => {
    const result = SearchDataResponseItemSchema.parse({
      id: objectId,
      datasetId: objectId,
      collectionId: objectId,
      q: 'question',
      a: 'answer',
      updateTime: new Date(),
      sourceName: 'collection',
      chunkIndex: 0,
      score: [],
      metadata: {
        rank: 3,
        enabled: true,
        nested: { source: 'crm' }
      }
    });

    expect(result.metadata).toEqual({
      rank: 3,
      enabled: true,
      nested: { source: 'crm' }
    });
  });

  it('keeps strict structured score array on dataset search response items', () => {
    expect(
      SearchDataResponseItemSchema.safeParse({
        id: objectId,
        datasetId: objectId,
        collectionId: objectId,
        q: 'question',
        updateTime: new Date(),
        sourceName: 'collection',
        chunkIndex: 0,
        score: 0.75
      }).success
    ).toBe(false);
  });

  it('strictly validates trainingType and deprecated trainingMode on PushDataBodySchema', () => {
    expect(
      PushDataBodySchema.parse({
        collectionId: objectId,
        data: [{ q: 'question' }],
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        trainingMode: DatasetCollectionDataProcessModeEnum.qa
      })
    ).toMatchObject({
      trainingType: DatasetCollectionDataProcessModeEnum.chunk,
      trainingMode: DatasetCollectionDataProcessModeEnum.qa
    });

    for (const field of ['trainingType', 'trainingMode'] as const) {
      for (const invalid of ['future_mode', UNKNOWN_ENUM_VALUE]) {
        const parsed = PushDataBodySchema.safeParse({
          collectionId: objectId,
          data: [{ q: 'question' }],
          [field]: invalid
        });
        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                code: 'invalid_value',
                path: [field]
              })
            ])
          );
        }
      }
    }
  });

  it('accepts external dataset chunk UUID id and virtual collectionId', () => {
    const result = SearchDataResponseItemSchema.parse({
      id: 'bd8fd948-a807-4e1c-9123-44c8abe79909',
      datasetId: objectId,
      collectionId: `external:${objectId}:DifyDoc.md`,
      q: 'external chunk content',
      a: '',
      updateTime: new Date(),
      sourceName: 'DifyDoc.md',
      chunkIndex: 0,
      score: [],
      externalSource: { sourceUrl: 'https://docs.example.com/dify' }
    });

    expect(result.id).toBe('bd8fd948-a807-4e1c-9123-44c8abe79909');
    expect(result.externalSource).toEqual({ sourceUrl: 'https://docs.example.com/dify' });
  });

  it('preserves known collectionType values and degrades unknown or null collectionType to undefined', () => {
    const baseItem = {
      id: objectId,
      datasetId: objectId,
      collectionId: objectId,
      q: 'question',
      updateTime: new Date(),
      sourceName: 'collection',
      chunkIndex: 0,
      score: []
    };

    expect(
      SearchDataResponseItemSchema.parse({
        ...baseItem,
        collectionType: DatasetCollectionTypeEnum.audio
      }).collectionType
    ).toBe(DatasetCollectionTypeEnum.audio);
    expect(
      SearchDataResponseItemSchema.parse({
        ...baseItem,
        collectionType: DatasetCollectionTypeEnum.video
      }).collectionType
    ).toBe(DatasetCollectionTypeEnum.video);
    expect(
      SearchDataResponseItemSchema.parse({
        ...baseItem,
        collectionType: 'future_collection_type'
      }).collectionType
    ).toBeUndefined();
    expect(
      SearchDataResponseItemSchema.parse({
        ...baseItem,
        collectionType: null
      }).collectionType
    ).toBeUndefined();
  });
});
