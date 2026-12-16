import { describe, expect, it } from 'vitest';
import { SearchDataResponseItemSchema } from '@fastgpt/global/core/dataset/type';
import { InsertDataBodySchema } from '@fastgpt/global/openapi/core/dataset/data/api';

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

  it('accepts external dataset chunk UUID id and virtual collectionId', () => {
    const result = SearchDataResponseItemSchema.parse({
      id: 'bd8fd948-a807-4e1c-9123-44c8abe79909',
      datasetId: objectId,
      collectionId: `external:${objectId}:DifyDoc.md`,
      q: 'external chunk content',
      a: '',
      updateTime: new Date(),
      sourceName: 'DifyDoc.md',
      sourceUrl: 'https://docs.example.com/dify',
      chunkIndex: 0,
      score: [],
      isExternalDataset: true
    });

    expect(result.id).toBe('bd8fd948-a807-4e1c-9123-44c8abe79909');
    expect(result.isExternalDataset).toBe(true);
  });
});
