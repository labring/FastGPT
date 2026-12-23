import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetVectorDataSchema,
  DatasetVectorIndexStateSchema,
  DatasetVectorSearchDataSchema
} from '@fastgpt/global/core/dataset/vectorData/type';

describe('dataset vectorData schemas', () => {
  it('strictly validates write index states and preserves schema options/enum', () => {
    expect(DatasetVectorIndexStateSchema.options).toEqual([
      'none',
      'pending',
      'building',
      'ready',
      'removing',
      'failed'
    ]);
    for (const state of DatasetVectorIndexStateSchema.options) {
      expect(DatasetVectorIndexStateSchema.parse(state)).toBe(state);
    }

    for (const invalid of ['warming', UNKNOWN_ENUM_VALUE]) {
      const parsed = DatasetVectorIndexStateSchema.safeParse(invalid);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.code).toBe('invalid_value');
      }
    }
  });

  it('degrades unknown index states to undefined while preserving valid states in read/search schemas', () => {
    const checkedAt = new Date('2026-12-01T00:00:00.000Z');
    expect(
      DatasetVectorDataSchema.parse({
        pgIndex: 'ready',
        pgIndexCheckedAt: checkedAt,
        openGaussIndex: 'warming'
      })
    ).toEqual({
      pgIndex: 'ready',
      pgIndexCheckedAt: checkedAt,
      openGaussIndex: undefined
    });
    expect(
      DatasetVectorDataSchema.parse({
        pgIndex: UNKNOWN_ENUM_VALUE,
        openGaussIndex: null
      })
    ).toEqual({
      pgIndex: undefined,
      openGaussIndex: undefined
    });
    expect(DatasetVectorDataSchema.parse({})).toEqual({
      pgIndex: undefined,
      openGaussIndex: undefined
    });

    expect(
      DatasetVectorSearchDataSchema.parse({
        datasetId: 'ds1',
        rows: 12000,
        pgIndex: 'building',
        openGaussIndex: 'future_state'
      })
    ).toEqual({
      datasetId: 'ds1',
      rows: 12000,
      pgIndex: 'building',
      openGaussIndex: undefined
    });
    expect(
      DatasetVectorSearchDataSchema.parse({
        datasetId: 'ds2',
        rows: 500,
        pgIndex: UNKNOWN_ENUM_VALUE
      })
    ).toEqual({
      datasetId: 'ds2',
      rows: 500,
      pgIndex: undefined,
      openGaussIndex: undefined
    });
  });
});
