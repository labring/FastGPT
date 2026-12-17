import { describe, expect, it } from 'vitest';
import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { createTrainingDetail } from './fixtures';
import {
  getTrainingFlows,
  getTrainingStepStatus,
  getUnknownTrainingCounts,
  getUnknownTrainingStatus,
  hasTrackableKnownTrainingTasks,
  isTrainingDetailReady,
  isTrainingStepHighlighted,
  TrainingStatus
} from '@/pageComponents/dataset/detail/CollectionCard/trainingStatesUtils';

describe('getTrainingStepStatus', () => {
  it.each([
    {
      name: 'running first stage',
      queued: 0,
      parsing: 1,
      rebuilding: 0,
      trained: 0,
      parseStatus: TrainingStatus.Running,
      rebuildStatus: TrainingStatus.NotStart
    },
    {
      name: 'queued first stage',
      queued: 1,
      parsing: 0,
      rebuilding: 0,
      trained: 0,
      parseStatus: TrainingStatus.Queued,
      rebuildStatus: TrainingStatus.NotStart
    },
    {
      name: 'later stage started',
      queued: 0,
      parsing: 0,
      rebuilding: 1,
      trained: 1,
      parseStatus: TrainingStatus.Ready,
      rebuildStatus: TrainingStatus.Running
    },
    {
      name: 'simultaneous active stages',
      queued: 0,
      parsing: 1,
      rebuilding: 2,
      trained: 0,
      parseStatus: TrainingStatus.Running,
      rebuildStatus: TrainingStatus.Running
    }
  ])('resolves $name', ({ queued, parsing, rebuilding, trained, parseStatus, rebuildStatus }) => {
    const trainingDetail = createTrainingDetail({ trainedCount: trained });
    trainingDetail.queuedCounts.parse = queued;
    trainingDetail.trainingCounts.parse = parsing;
    trainingDetail.trainingCounts.rebuildIndex = rebuilding;
    const modeOrder = [TrainingModeEnum.parse, TrainingModeEnum.rebuildIndex];
    expect(getTrainingStepStatus({ trainingDetail, mode: TrainingModeEnum.parse, modeOrder })).toBe(
      parseStatus
    );
    expect(
      getTrainingStepStatus({ trainingDetail, mode: TrainingModeEnum.rebuildIndex, modeOrder })
    ).toBe(rebuildStatus);
  });

  it('does not let another flow block completion of this flow', () => {
    const trainingDetail = createTrainingDetail();
    trainingDetail.trainingCounts.rebuildSynonym = 3;
    expect(
      getTrainingStepStatus({
        trainingDetail,
        mode: TrainingModeEnum.rebuildIndex,
        modeOrder: [TrainingModeEnum.rebuildIndex]
      })
    ).toBe(TrainingStatus.Ready);
  });

  it.each([
    { bucket: 'queuedCounts' as const, expectedUnknownStatus: TrainingStatus.Queued },
    { bucket: 'trainingCounts' as const, expectedUnknownStatus: TrainingStatus.Running },
    { bucket: 'errorCounts' as const, expectedUnknownStatus: TrainingStatus.Error }
  ])(
    'does not falsely report [parse, index] as Ready when only unknown $bucket tasks exist',
    ({ bucket, expectedUnknownStatus }) => {
      const trainingDetail = createTrainingDetail();
      trainingDetail[bucket][UNKNOWN_ENUM_VALUE] = 3;
      const modeOrder = [TrainingModeEnum.parse, TrainingModeEnum.index];

      expect(isTrainingDetailReady(trainingDetail, modeOrder)).toBe(false);
      expect(
        getTrainingStepStatus({ trainingDetail, mode: TrainingModeEnum.parse, modeOrder })
      ).toBe(TrainingStatus.NotStart);
      expect(
        getTrainingStepStatus({ trainingDetail, mode: TrainingModeEnum.index, modeOrder })
      ).toBe(TrainingStatus.NotStart);
      expect(getUnknownTrainingCounts(trainingDetail).total).toBe(3);
      expect(getUnknownTrainingStatus(trainingDetail)).toBe(expectedUnknownStatus);
      expect(getTrainingFlows(trainingDetail)).toEqual({
        import: false,
        rebuildIndex: false,
        rebuildSynonym: false,
        unknown: true
      });
      // 重建流程保持独立判断，不被未知阶段阻塞
      expect(isTrainingDetailReady(trainingDetail, [TrainingModeEnum.rebuildIndex])).toBe(true);
      expect(
        getTrainingStepStatus({
          trainingDetail,
          mode: TrainingModeEnum.rebuildIndex,
          modeOrder: [TrainingModeEnum.rebuildIndex]
        })
      ).toBe(TrainingStatus.Ready);
    }
  );
});

describe('hasTrackableKnownTrainingTasks', () => {
  it('stops polling when only unknown tasks or terminal errors exist, and continues for known queued/running tasks', () => {
    const unknownQueued = createTrainingDetail();
    unknownQueued.queuedCounts[UNKNOWN_ENUM_VALUE] = 3;
    expect(hasTrackableKnownTrainingTasks(unknownQueued)).toBe(false);

    const unknownRunning = createTrainingDetail();
    unknownRunning.trainingCounts[UNKNOWN_ENUM_VALUE] = 3;
    expect(hasTrackableKnownTrainingTasks(unknownRunning)).toBe(false);

    const unknownError = createTrainingDetail();
    unknownError.errorCounts[UNKNOWN_ENUM_VALUE] = 3;
    expect(hasTrackableKnownTrainingTasks(unknownError)).toBe(false);

    const knownErrorOnly = createTrainingDetail();
    knownErrorOnly.errorCounts.index = 2;
    expect(hasTrackableKnownTrainingTasks(knownErrorOnly)).toBe(false);

    const knownQueued = createTrainingDetail();
    knownQueued.queuedCounts.parse = 1;
    expect(hasTrackableKnownTrainingTasks(knownQueued)).toBe(true);

    const knownRunning = createTrainingDetail();
    knownRunning.trainingCounts.rebuildIndex = 1;
    expect(hasTrackableKnownTrainingTasks(knownRunning)).toBe(true);
  });
});

describe('isTrainingStepHighlighted', () => {
  it.each([
    [TrainingStatus.Ready, true],
    [TrainingStatus.Queued, true],
    [TrainingStatus.Running, true],
    [TrainingStatus.Error, true],
    [TrainingStatus.NotStart, false]
  ])('highlights %s=%s', (status, expected) => {
    expect(isTrainingStepHighlighted(status)).toBe(expected);
  });
});
