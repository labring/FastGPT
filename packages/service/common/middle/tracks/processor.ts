import { delay } from '@fastgpt/global/common/system/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TrackRepoToken } from '@fastgpt/dal/db/repos/track/repo';
import type { TrackCountBatchItem } from '@fastgpt/dal/db/repos/track/repo.type';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { getLogger, LogCategories } from '../../logger';

const logger = getLogger(LogCategories.EVENT.TRACK);
const trackRepo = injectRepo(TrackRepoToken);

// 埋点计数批量写入统一使用固定间隔，单位为毫秒。
const TRACK_BATCH_INTERVAL_MS = 5_000;

const getCurrentTenMinuteBoundary = () => {
  const now = new Date();
  const minutes = now.getMinutes();
  const tenMinuteBoundary = Math.floor(minutes / 10) * 10;

  const boundary = new Date(now);
  boundary.setMinutes(tenMinuteBoundary, 0, 0);
  return boundary;
};

const getCurrentMinuteBoundary = () => {
  const now = new Date();
  const boundary = new Date(now);
  boundary.setSeconds(0, 0);
  return boundary;
};

/** 启动埋点计数刷新循环；首轮立即处理，之后每轮等待固定 5 秒。 */
export const trackTimerProcess = async () => {
  while (true) {
    await countTrackTimer();
    await delay(TRACK_BATCH_INTERVAL_MS);
  }
};

/** 刷新累计计数；点击保留入队时的小时桶，延迟或并发刷新都不会改变归属时间。 */
export const countTrackTimer = async () => {
  if (!global.countTrackQueue || global.countTrackQueue.size === 0) {
    return;
  }

  const queuedItems = Array.from(global.countTrackQueue.values());
  global.countTrackQueue = new Map();

  try {
    const currentTenMinuteBoundary = getCurrentTenMinuteBoundary();
    const currentMinuteBoundary = getCurrentMinuteBoundary();

    const batchItems: TrackCountBatchItem[] = queuedItems.flatMap(
      ({ event, count, data }): TrackCountBatchItem[] => {
        if (event === TrackEnum.workflowBuilderClick) {
          return [
            {
              event,
              count,
              createTime: data.createTime
            }
          ];
        }

        if (event === TrackEnum.datasetSearch) {
          return [
            {
              event,
              count,
              teamId: data.teamId,
              datasetId: data.datasetId,
              createTime: currentTenMinuteBoundary
            }
          ];
        }

        if (event === TrackEnum.teamChatQPM) {
          return [
            {
              event,
              count,
              teamId: data.teamId,
              createTime: currentMinuteBoundary
            }
          ];
        }

        return [];
      }
    );

    if (batchItems.length > 0) {
      await trackRepo.flushCountBatch({ items: batchItems });
      logger.info('Track timer processing succeeded', { operations: batchItems.length });
    }
  } catch (error) {
    logger.error('Track timer processing failed', { error });
  }
};
