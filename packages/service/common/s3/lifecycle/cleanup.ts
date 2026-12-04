import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import type { S3TtlDomainDTO, S3TtlExpiredCursor } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { getLogger, LogCategories } from '../../logger';
import { setCron } from '../../system/cron';
import { checkTimerLock } from '../../system/timerLock/utils';
import { TimerIdEnum } from '../../system/timerLock/constants';
import { addS3DelJob } from '../queue/delete';
import { getCurrentSiteAvatarKeys, isSiteAvatarObject } from '../siteAvatarReferences';

const logger = getLogger(LogCategories.INFRA.S3);

const createLazySiteAvatarKeysLoader = () => {
  let loaded = false;
  let keys: Set<string> | undefined;
  return async () => {
    if (!loaded) {
      loaded = true;
      keys = await getCurrentSiteAvatarKeys();
    }
    return keys;
  };
};

/**
 * 分发单条已到期的 S3 TTL Outbox 记录：
 * - Multipart 记录先 Abort 远端分片；
 * - minioKey / keys / prefixKey 统一投递 BullMQ 删除队列（单次投递成功后再按 _id 删除记录）；
 * - 任一步失败或 bucket 未就绪时保留记录，等待后续 Cron 重试。
 */
async function dispatchS3TtlRecord(
  file: S3TtlDomainDTO,
  getSiteAvatarKeys: () => Promise<Set<string> | undefined>
): Promise<'cleaned' | 'skipped' | 'deferred'> {
  const bucketName = file.bucketName;
  const bucket = global.s3BucketMap?.[bucketName];
  const hasMultipartMarker = file.multipart !== undefined;

  if (hasMultipartMarker) {
    if (!file.minioKey) {
      throw new Error('Invalid Multipart TTL record: minioKey is missing');
    }
    const multipartUploadId = file.multipart?.uploadId?.trim();
    if (!multipartUploadId) {
      throw new Error('Invalid Multipart TTL record: uploadId is missing');
    }
    if (!bucket) {
      logger.warn('S3 bucket not found for expired multipart file', {
        bucketName,
        key: file.minioKey
      });
      logger.info('Deferred expired S3 cleanup because bucket is unavailable', {
        key: file.minioKey,
        bucketName
      });
      return 'deferred';
    }

    // Multipart TTL 只代表未完成的远端分片，不应提交最终对象删除任务。
    await bucket.abortMultipartUploadByUploadId({
      key: file.minioKey,
      uploadId: multipartUploadId,
      objectMarker: file.multipart?.objectMarker,
      totalSize: file.multipart?.totalSize
    });
    await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
    logger.info('Cleaned expired S3 file', {
      key: file.minioKey,
      bucketName,
      multipart: true
    });
    return 'cleaned';
  }

  if (!bucket) {
    logger.warn('S3 bucket not found for expired file', {
      bucketName,
      key: file.minioKey,
      keysCount: file.keys?.length,
      prefixKey: file.prefixKey
    });
    // 存储尚未初始化时保留记录，不能把未成功投递的对象当作已回收。
    logger.info('Deferred expired S3 cleanup because bucket is unavailable', {
      key: file.minioKey,
      keysCount: file.keys?.length,
      prefixKey: file.prefixKey,
      bucketName
    });
    return 'deferred';
  }

  if (file.minioKey) {
    if (isSiteAvatarObject(bucketName, file.minioKey)) {
      const currentAvatarKeys = await getSiteAvatarKeys();
      if (currentAvatarKeys === undefined) {
        logger.warn('Deferred avatar TTL cleanup because current site config is unavailable', {
          key: file.minioKey
        });
        return 'deferred';
      }
      if (currentAvatarKeys.has(file.minioKey)) {
        await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
        logger.info('Kept referenced avatar and removed its TTL', { key: file.minioKey });
        return 'skipped';
      }
    }

    await addS3DelJob({ bucketName, key: file.minioKey });
    await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
    logger.info('Cleaned expired S3 file', {
      key: file.minioKey,
      bucketName,
      multipart: false
    });
    return 'cleaned';
  }

  if (file.keys && file.keys.length > 0) {
    let keysToDelete = file.keys;
    if (keysToDelete.some((item) => isSiteAvatarObject(bucketName, item))) {
      const currentAvatarKeys = await getSiteAvatarKeys();
      if (currentAvatarKeys === undefined) {
        logger.warn(
          'Deferred batch avatar TTL cleanup because current site config is unavailable',
          { count: keysToDelete.length }
        );
        return 'deferred';
      }
      keysToDelete = keysToDelete.filter(
        (item) => !isSiteAvatarObject(bucketName, item) || !currentAvatarKeys.has(item)
      );
      if (keysToDelete.length === 0) {
        await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
        return 'skipped';
      }
    }

    await addS3DelJob({ bucketName, keys: keysToDelete, dedupeId: file._id });
    await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
    logger.info('Cleaned expired S3 file batch', {
      bucketName,
      count: keysToDelete.length
    });
    return 'cleaned';
  }

  if (file.prefixKey) {
    await addS3DelJob({ bucketName, prefix: file.prefixKey });
    await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
    logger.info('Cleaned expired S3 prefix', {
      bucketName,
      prefixKey: file.prefixKey
    });
    return 'cleaned';
  }

  throw new Error(`Invalid S3 TTL record without target: ${file._id}`);
}

/**
 * 仅针对本次事务刚提交的 0 秒 Outbox 记录执行即时冲刷，不扫表、不抢 Cron 锁。
 * 任一条投递失败时仅记录告警并保留数据库记录，交由 Cron 兜底重试。
 */
export async function flushS3TtlRecords(records: readonly S3TtlDomainDTO[]): Promise<void> {
  if (records.length === 0) return;

  const getSiteAvatarKeys = createLazySiteAvatarKeysLoader();
  for (const record of records) {
    try {
      await dispatchS3TtlRecord(record, getSiteAvatarKeys);
    } catch (error) {
      logger.warn('Immediate S3 TTL flush failed; deferred to cron', {
        id: record._id,
        bucketName: record.bucketName,
        minioKey: record.minioKey,
        keysCount: record.keys?.length,
        prefixKey: record.prefixKey,
        error
      });
    }
  }
}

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
