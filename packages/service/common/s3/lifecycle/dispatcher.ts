import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { ChatDeletionBuffer } from '../sources/chat/pages';
import { S3TtlDomainSchema, type S3TtlDomainDTO } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { getLogger, LogCategories } from '../../logger';
import {
  isLegacyChatDeletionPrefix,
  withLegacyChatDeletion,
  permanentChatFiles,
  type ChatFilePages
} from '../sources/chat/deletion';
import { addS3DelJob } from '../queue/delete';
import { getCurrentSiteAvatarKeys, isSiteAvatarObject } from '../siteAvatarReferences';

const logger = getLogger(LogCategories.INFRA.S3);

export const createLazySiteAvatarKeysLoader = () => {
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
 * 过滤掉当前仍被站点配置引用的头像 key，避免延迟或并发删除误删在线站点资源。
 * 返回 `undefined` 表示站点配置暂不可用，调用方应保留记录延后重试。
 */
async function filterUnreferencedKeys(
  bucketName: string,
  keys: readonly string[],
  getSiteAvatarKeys: () => Promise<Set<string> | undefined>
): Promise<string[] | undefined> {
  if (!keys.some((item) => isSiteAvatarObject(bucketName, item))) {
    return [...keys];
  }
  const currentAvatarKeys = await getSiteAvatarKeys();
  if (currentAvatarKeys === undefined) {
    return undefined;
  }
  return keys.filter(
    (item) => !isSiteAvatarObject(bucketName, item) || !currentAvatarKeys.has(item)
  );
}

/**
 * 分发单条已到期的 S3 TTL Outbox 记录（本模块不引入 cron 调度器，供即时冲刷与定时清理共用）：
 * - Multipart 记录先 Abort 远端分片；
 * - minioKey / keys / prefixKey 统一投递 BullMQ 删除队列，由 Worker 处理成功后按 _id 删除登记；
 * - 任一步失败或 bucket 未就绪时保留记录，等待后续 Cron 重试。
 */
export async function dispatchS3TtlRecord(
  file: S3TtlDomainDTO,
  getSiteAvatarKeys: () => Promise<Set<string> | undefined>
): Promise<'queued' | 'converted' | 'cleaned' | 'skipped' | 'deferred'> {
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
      logger.warn('Deferred expired multipart S3 cleanup because bucket is unavailable', {
        bucketName,
        key: file.minioKey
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
    // 存储尚未初始化时保留记录，不能把未成功投递的对象当作已回收。
    logger.warn('Deferred expired S3 cleanup because bucket is unavailable', {
      bucketName,
      key: file.minioKey,
      keysCount: file.keys?.length,
      prefixKey: file.prefixKey
    });
    return 'deferred';
  }

  const rawKeys = file.minioKey ? [file.minioKey] : file.keys;
  if (rawKeys && rawKeys.length > 0) {
    const isSingleKey = Boolean(file.minioKey);
    const keysToDelete = await filterUnreferencedKeys(bucketName, rawKeys, getSiteAvatarKeys);
    if (keysToDelete === undefined) {
      logger.warn('Deferred avatar TTL cleanup because current site config is unavailable', {
        ...(isSingleKey ? { key: file.minioKey } : { count: rawKeys.length })
      });
      return 'deferred';
    }
    if (keysToDelete.length === 0) {
      await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
      if (isSingleKey) {
        logger.info('Kept referenced avatar and removed its TTL', { key: file.minioKey });
      }
      return 'skipped';
    }

    if (isSingleKey) {
      // 先在 s3_ttls 原子认领回收权（deleting: true）再投递删除队列，与业务事务内 removeS3TTL 转正严格互斥；
      // 若记录已被转正删除则跳过投递；若投递失败则记录留在库中维持 deleting: true 供 Cron 幂等重试。
      const claimed = await injectRepo(S3TtlRepoToken).claimForDeletion({ id: file._id });
      if (!claimed) {
        logger.info('Skipped expired S3 file because TTL was already promoted or removed', {
          id: file._id,
          bucketName,
          key: keysToDelete[0]
        });
        return 'skipped';
      }
      await addS3DelJob({ bucketName, key: keysToDelete[0], ttlId: file._id });
    } else {
      await addS3DelJob({ bucketName, keys: keysToDelete, ttlId: file._id });
    }
    return 'queued';
  }

  if (file.prefixKey) {
    if (isLegacyChatDeletionPrefix(file.prefixKey)) {
      // 升级前的存量登记不能再向混部的旧 Worker 投递会话前缀。
      const converted = await withLegacyChatDeletion(
        { bucketName, prefix: file.prefixKey, before: file.expiredTime.getTime() },
        (pages, buffer) =>
          runInTransaction(
            async (tx) => {
              // 同一事务将旧登记替换成独立分片，任意分片写入失败都会恢复原登记。
              if (!(await injectRepo(S3TtlRepoToken).deleteById({ id: file._id, tx })))
                return false;
              return scheduleChatFilePages({ pages, buffer, tx });
            },
            { dialect: 'mongo' }
          )
      );
      if (converted === undefined) await injectRepo(S3TtlRepoToken).deleteById({ id: file._id });
      // 这里只确认登记已转换，提交后即时投递失败的分片仍会由 Cron 补投。
      return converted ? 'converted' : 'skipped';
    } else {
      await addS3DelJob({ bucketName, prefix: file.prefixKey, ttlId: file._id });
    }
    return 'queued';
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

/** 登记和提交后投递均逐页处理。回调只持有分页读取器，不闭包保留整批对象。 */
export async function scheduleChatFilePages({
  pages,
  buffer,
  tx
}: {
  pages: ChatFilePages;
  buffer: ChatDeletionBuffer;
  tx: DbSession;
}) {
  const repo = injectRepo(S3TtlRepoToken);
  const committed = buffer.pages(S3TtlDomainSchema.array());
  let created = false;
  for await (const { bucketName, keys } of permanentChatFiles(pages, tx)) {
    const records = await repo.createBatchKeys({ bucketName, keys, expiredTime: new Date(), tx });
    await committed.append(records, keys.length);
    created = true;
  }
  if (created)
    tx.afterCommit(async () => {
      for await (const records of committed) await flushS3TtlRecords(records);
    });
  return created;
}
