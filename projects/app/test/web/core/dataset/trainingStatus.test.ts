import { describe, expect, it } from 'vitest';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { CollectionTrainingStatusEnum } from '@fastgpt/global/core/dataset/constants';
import {
  canOpenCollectionTrainingStates,
  getCollectionTrainingStatusColorSchema,
  getCollectionTrainingStatusText
} from '@/web/core/dataset/trainingStatus';

describe('canOpenCollectionTrainingStates', () => {
  it.each([
    [CollectionTrainingStatusEnum.running, true],
    [CollectionTrainingStatusEnum.error, true],
    [CollectionTrainingStatusEnum.ready, false],
    [undefined, false]
  ] as const)('opens modal for status %s: %s', (slowestTrainingStatus, expected) => {
    expect(canOpenCollectionTrainingStates({ slowestTrainingStatus })).toBe(expected);
  });
});

describe('collection paused status text and color', () => {
  it('shows distinct paused reason text with yellow warning color and lightRed for plain errors', () => {
    expect(
      getCollectionTrainingStatusText({
        slowestTrainingStatus: CollectionTrainingStatusEnum.error,
        pausedStatus: 'paused_capacity'
      })
    ).toBe(i18nT('dataset:training.status_paused_capacity'));
    expect(
      getCollectionTrainingStatusColorSchema({
        slowestTrainingStatus: CollectionTrainingStatusEnum.error,
        pausedStatus: 'paused_capacity'
      })
    ).toBe('yellow');

    expect(
      getCollectionTrainingStatusText({
        slowestTrainingStatus: CollectionTrainingStatusEnum.error,
        pausedStatus: 'paused_unpaid'
      })
    ).toBe(i18nT('dataset:training.status_paused_unpaid'));
    expect(
      getCollectionTrainingStatusColorSchema({
        slowestTrainingStatus: CollectionTrainingStatusEnum.error,
        pausedStatus: 'paused_unpaid'
      })
    ).toBe('yellow');

    expect(
      getCollectionTrainingStatusText({
        slowestTrainingStatus: CollectionTrainingStatusEnum.error
      })
    ).toBe(i18nT('dataset:training.status_error'));
    expect(
      getCollectionTrainingStatusColorSchema({
        slowestTrainingStatus: CollectionTrainingStatusEnum.error
      })
    ).toBe('lightRed');
  });
});
