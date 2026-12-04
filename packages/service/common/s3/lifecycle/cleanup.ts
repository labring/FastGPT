import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import type { S3TtlExpiredCursor } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { getLogger, LogCategories } from '../../logger';
import { setCron } from '../../system/cron';
import { checkTimerLock } from '../../system/timerLock/utils';
import { TimerIdEnum } from '../../system/timerLock/constants';
import {
  createLazySiteAvatarKeysLoader,
  dispatchS3TtlRecord,
  flushS3TtlRecords
} from './dispatcher';

export { flushS3TtlRecords };

const logger = getLogger(LogCategories.INFRA.S3);

/**
 * 扫描过期的 S3 TTL 记录；Multipart 记录先 Abort 远端分片，其余按三选一目标提交删除任务。
 * bucket 暂不可用时保留记录，等待后续 Cron 重试，避免丢失待删目标或 uploadId。
 */
export async function clearExpiredMinioFiles() {
  try {
    let totalFound = 0;
    let success = 0;
    let fail = 0;
    let cursor: S3TtlExpiredCursor | undefined;
    let cutoff: Date | undefined;
    const getSiteAvatarKeys = createLazySiteAvatarKeysLoader();

    while (true) {
      const batch = await injectRepo(S3TtlRepoToken).findExpired({
        ...(cutoff ? { before: cutoff } : {}),
        ...(cursor ? { cursor } : {})
      });
      cutoff ??= batch.serverTime;

      const expiredFiles = batch.items;
      if (expiredFiles.length === 0) {
        if (!batch.nextCursor) {
          break;
        }
        cursor = batch.nextCursor;
        continue;
      }

      totalFound += expiredFiles.length;
      logger.info('Found expired S3 files to clean', { count: expiredFiles.length });

      for (const file of expiredFiles) {
        try {
          const outcome = await dispatchS3TtlRecord(file, getSiteAvatarKeys);
          if (outcome === 'cleaned') {
            success++;
          }
        } catch (error) {
          fail++;
          logger.error('Failed to delete expired S3 object', {
            id: file._id,
            key: file.minioKey,
            keysCount: file.keys?.length,
            prefixKey: file.prefixKey,
            bucketName: file.bucketName,
            error
          });
        }
      }

      if (!batch.nextCursor) {
        break;
      }
      cursor = batch.nextCursor;
    }

    if (totalFound === 0) {
      logger.info('No expired S3 files to clean');
      return;
    }

    logger.info('S3 TTL cleanup completed', { success, fail });
  } catch (error) {
    logger.error('S3 TTL cleanup failed', {
      error
    });
  }
}

export function clearExpiredS3FilesCron() {
  setTimeout(clearExpiredMinioFiles, 3000);

  setCron({
    time: '*/10 * * * *',
    cb: async () => {
      if (
        await checkTimerLock({
          timerId: TimerIdEnum.clearExpiredMinioFiles,
          lockMinuted: 9
        })
      ) {
        await clearExpiredMinioFiles();
      }
    }
  });
}
