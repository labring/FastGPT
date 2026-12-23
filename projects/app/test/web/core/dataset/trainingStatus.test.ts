import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { CollectionTrainingStatusEnum } from '@fastgpt/global/core/dataset/constants';
import {
  canOpenCollectionTrainingStates,
  getCollectionTrainingStatusColorSchema,
  getCollectionTrainingStatusText,
  getTrainingStageText
} from '@/web/core/dataset/trainingStatus';

describe('canOpenCollectionTrainingStates', () => {
  it.each([
    [CollectionTrainingStatusEnum.running, true],
    [CollectionTrainingStatusEnum.error, true],
    [CollectionTrainingStatusEnum.ready, false],
    [UNKNOWN_ENUM_VALUE, false],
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

  it('degrades unknown training status and mode to neutral unknown display and blocks modal open', () => {
    expect(getTrainingStageText(UNKNOWN_ENUM_VALUE)).toBe(i18nT('common:UnKnow'));
    expect(
      getCollectionTrainingStatusText({
        slowestTrainingStatus: UNKNOWN_ENUM_VALUE
      })
    ).toBe(i18nT('common:UnKnow'));
    expect(
      getCollectionTrainingStatusColorSchema({
        slowestTrainingStatus: UNKNOWN_ENUM_VALUE
      })
    ).toBe('lightGray');
    expect(
      getCollectionTrainingStatusText({
        slowestTrainingStatus: CollectionTrainingStatusEnum.running,
        slowestTrainingMode: UNKNOWN_ENUM_VALUE
      })
    ).toBe(i18nT('common:UnKnow'));
    expect(
      getCollectionTrainingStatusColorSchema({
        slowestTrainingStatus: CollectionTrainingStatusEnum.running,
        slowestTrainingMode: UNKNOWN_ENUM_VALUE
      })
    ).toBe('lightGray');
  });
});
