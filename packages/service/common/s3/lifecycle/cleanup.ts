import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import type { S3TtlExpiredCursor } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { getLogger, LogCategories } from '../../logger';
import { setCron } from '../../system/cron';
import { checkTimerLock } from '../../system/timerLock/utils';
import { TimerIdEnum } from '../../system/timerLock/constants';
import { getCurrentSiteAvatarKeys, isSiteAvatarObject } from '../siteAvatarReferences';

const logger = getLogger(LogCategories.INFRA.S3);

/**
 * 扫描过期的 S3 TTL 记录；Multipart 记录先 Abort 远端分片，普通对象才提交删除任务。
 * bucket 暂不可用时保留 Multipart 记录，等待后续 cron 重试，避免丢失 uploadId。
 */
export async function clearExpiredMinioFiles() {
  try {
    let totalFound = 0;
    let success = 0;
    let fail = 0;
    let cursor: S3TtlExpiredCursor | undefined;
    let cutoff: Date | undefined;
    let currentAvatarKeys: Set<string> | undefined;
    let hasLoadedAvatarKeys = false;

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

      // 仅当存在普通头像 TTL 时读最新站点配置（整轮仅读取一次）；Multipart 记录不代表最终对象。
      const hasExpiredAvatar =
        !hasLoadedAvatarKeys &&
        expiredFiles.some(
          (file) =>
            isSiteAvatarObject(file.bucketName, file.minioKey) && file.multipart === undefined
        );
      if (hasExpiredAvatar) {
        hasLoadedAvatarKeys = true;
        currentAvatarKeys = await getCurrentSiteAvatarKeys();
      }

      for (const file of expiredFiles) {
        try {
          const bucketName = file.bucketName;
          const bucket = global.s3BucketMap[bucketName];
          const multipartUploadId = file.multipart?.uploadId?.trim();
          const hasMultipartMarker = file.multipart !== undefined;

          if (
            !hasMultipartMarker &&
            isSiteAvatarObject(file.bucketName, file.minioKey) &&
            currentAvatarKeys === undefined
          ) {
            logger.warn('Deferred avatar TTL cleanup because current site config is unavailable', {
              key: file.minioKey
            });
            continue;
          }
          if (
            !hasMultipartMarker &&
            isSiteAvatarObject(file.bucketName, file.minioKey) &&
            currentAvatarKeys?.has(file.minioKey)
          ) {
            await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
            logger.info('Kept referenced avatar and removed its TTL', { key: file.minioKey });
            continue;
          }

          if (bucket) {
            if (hasMultipartMarker) {
              if (!multipartUploadId) {
                throw new Error('Invalid Multipart TTL record: uploadId is missing');
              }
              // Multipart TTL 只代表未完成的远端分片，不应提交最终对象删除任务。
              await bucket.abortMultipartUploadByUploadId({
                key: file.minioKey,
                uploadId: multipartUploadId,
                objectMarker: file.multipart?.objectMarker,
                totalSize: file.multipart?.totalSize
              });
            } else {
              await bucket.addDeleteJob({ key: file.minioKey });
            }
            await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });

            success++;
            logger.info('Cleaned expired S3 file', {
              key: file.minioKey,
              bucketName: file.bucketName,
              multipart: hasMultipartMarker
            });
          } else {
            logger.warn('S3 bucket not found for expired file', {
              bucketName: file.bucketName,
              key: file.minioKey
            });
            // 存储尚未初始化时保留记录，不能把未成功投递的临时对象当作已回收。
            logger.info('Deferred expired S3 cleanup because bucket is unavailable', {
              key: file.minioKey,
              bucketName: file.bucketName
            });
          }
        } catch (error) {
          fail++;
          logger.error('Failed to delete expired S3 object', {
            key: file.minioKey,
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
    time: '0 */1 * * *',
    cb: async () => {
      if (
        await checkTimerLock({
          timerId: TimerIdEnum.clearExpiredMinioFiles,
          lockMinuted: 59
        })
      ) {
        await clearExpiredMinioFiles();
      }
    }
  });
}
