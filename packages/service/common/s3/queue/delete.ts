import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { getLogger, LogCategories } from '../../logger';
import { createHash } from 'node:crypto';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { s3DownloadAliasService } from '../accessLink/downloadAlias/aliasService';
import { s3FileDeleteMQService, type S3MQJobData } from '@fastgpt/dal/redis/bullmq';
import {
  InvalidStorageObjectKeyError,
  collectStorageObjectKeyViolations,
  type InvalidStorageObjectKeyReason
} from '@fastgpt-sdk/storage';
import { getS3ParsedPrefix, isOpaqueS3ParsedObjectKey } from '../opaqueKey';
import {
  isLegacyChatDeletionPrefix,
  permanentChatFiles,
  withLegacyChatDeletion
} from '../sources/chat/deletion';
import { getCurrentSiteAvatarKeys, isSiteAvatarObject } from '../siteAvatarReferences';

export type { S3MQJobData } from '@fastgpt/dal/redis/bullmq';

const logger = getLogger(LogCategories.INFRA.S3);

export const addS3DelJob = (data: S3MQJobData & { ttlId: string }) =>
  s3FileDeleteMQService.addJob(data);

const assertNoFailedKeys = (failedKeys: string[] | undefined, action: string) => {
  if (!failedKeys || failedKeys.length === 0) return;

  const sampleKeys = failedKeys.slice(0, 5).join(', ');
  throw new Error(
    `Failed to delete ${failedKeys.length} S3 object(s) by ${action}. Sample keys: ${sampleKeys}`
  );
};

/**
 * 历史遗留 key 允许降级为原始直删的断言原因。
 * 这些 key 是旧版本写入的非规范对象名（内容片段文件名、反斜线或超长 key），
 * 其余断言原因视为调用方 bug 或安全风险，不允许绕过校验。
 */
const LEGACY_DELETE_FALLBACK_REASONS: ReadonlySet<InvalidStorageObjectKeyReason> = new Set([
  'control_character',
  'backslash',
  'too_long'
]);

/** 判断错误是否属于可降级为原始 key 直删的 legacy 断言失败。 */
const isLegacyStorageKeyError = (error: unknown): error is InvalidStorageObjectKeyError =>
  error instanceof InvalidStorageObjectKeyError && LEGACY_DELETE_FALLBACK_REASONS.has(error.reason);

/** 判断源 key 本身是否为 legacy 非规范 key（全部违规原因都在白名单内）。 */
const isLegacySourceKey = (key: string) => {
  const violations = collectStorageObjectKeyViolations(key);
  return (
    violations.length > 0 &&
    violations.every((reason) => LEGACY_DELETE_FALLBACK_REASONS.has(reason))
  );
};

/**
 * 批量降级前逐个校验每个 key：合法的或白名单 legacy 的允许进入原始直删；
 * 任何 key 违反其余安全相关断言则抛出对应错误，避免混合批次整批绕过校验。
 * 使用全量违规收集而不是首个违规，防止 backslash/control_character 等白名单原因
 * 遮蔽同一 key 上的 dot_path_segment 等安全违规。
 */
const assertAllKeysLegacyRawEligible = (keys: string[]) => {
  for (const key of keys) {
    const blockingReason = collectStorageObjectKeyViolations(key).find(
      (reason) => !LEGACY_DELETE_FALLBACK_REASONS.has(reason)
    );
    if (blockingReason) {
      throw new InvalidStorageObjectKeyError({ field: 'key', reason: blockingReason });
    }
  }
};

/** 物理清理（含派生文件）或确认头像仍被引用后才结清登记。任一步失败都留给队列和定时扫描重试。 */
export const executeS3DeleteJob = async (data: S3MQJobData, queuedAt?: number) => {
  if (data.prefix && isLegacyChatDeletionPrefix(data.prefix)) {
    // 已在旧队列中的任务只能使用首次入队时间，不能按重试时间扩大删除范围。
    if (!queuedAt) throw new Error('Missing original enqueue time for legacy chat deletion');
    await withLegacyChatDeletion(
      { bucketName: data.bucketName, prefix: data.prefix, before: queuedAt },
      async (pages) => {
        for await (const page of permanentChatFiles(pages)) await deleteS3Objects(page);
      }
    );
  } else {
    await deleteS3Objects(data);
  }
  if (data.ttlId) {
    await injectRepo(S3TtlRepoToken).deleteById({ id: data.ttlId });
  }
};

const deleteS3Objects = async ({ prefix, bucketName, key, keys }: S3MQJobData) => {
  const bucket = global.s3BucketMap?.[bucketName];

  if (!bucket) {
    logger.error('S3 bucket not found for delete job', { bucketName });
    throw new Error(`S3 bucket not found for delete job: ${bucketName}`);
  }

  if (key) {
    keys = [key];
  }
  if (keys) {
    // 头像上传 TTL 或旧保存清理可能已经把删除任务投递到队列；执行前以最新站点配置为准，
    // 避免保存刚重新引用图片后，旧队列任务仍按过期快照删除对象。
    const avatarKeys = keys.filter((item) => isSiteAvatarObject(bucketName, item));
    if (avatarKeys.length > 0) {
      const currentAvatarKeys = await getCurrentSiteAvatarKeys();
      if (!currentAvatarKeys) {
        throw new Error('Cannot verify site avatar references before S3 deletion');
      }
      keys = keys.filter(
        (item) => !isSiteAvatarObject(bucketName, item) || !currentAvatarKeys.has(item)
      );
      if (keys.length === 0) {
        logger.info('Skipped S3 delete job for referenced avatars', {
          bucketName,
          count: avatarKeys.length
        });
        return;
      }
    }

    const keysToDelete = keys;
    logger.debug('S3 delete by keys', { bucketName, count: keysToDelete.length });
    const result = (await bucket.client
      .deleteObjectsByMultiKeys({ keys: keysToDelete })
      .catch((error) => {
        if (!isLegacyStorageKeyError(error)) throw error;
        // 旧数据 key 含控制字符等非规范字符，校验失败但对象确实存在，降级为原始 key 直删。
        assertAllKeysLegacyRawEligible(keysToDelete);
        logger.warn('Legacy S3 key rejected by validation, falling back to raw key deletion', {
          bucketName,
          count: keysToDelete.length,
          reason: error.reason
        });
        return bucket.client.deleteObjectsByRawKeys({ keys: keysToDelete });
      })) as { keys?: string[] } | undefined;
    assertNoFailedKeys(result?.keys, 'keys');

    s3DownloadAliasService
      .deleteByObjects({
        bucketName,
        objectKeys: keysToDelete
      })
      .catch((error) => {
        logger.warn('S3 download alias cleanup failed after delete job', {
          bucketName,
          count: keysToDelete.length,
          error
        });
      });

    await batchRun({
      arr: keysToDelete,
      fn: async (key) => {
        if (isOpaqueS3ParsedObjectKey(key) || key.includes('-parsed/')) return;
        const fileParsedPrefix = getS3ParsedPrefix(key);
        const result = (await bucket.client
          .deleteObjectsByPrefix({ prefix: fileParsedPrefix })
          .catch((error) => {
            // 只有源 key 本身是 legacy 时才跳过派生前缀删除；
            // 合法 key 的派生前缀超长等问题仍按原有方式抛出，避免静默遗留孤儿对象。
            if (!isLegacyStorageKeyError(error) || !isLegacySourceKey(key)) throw error;
            // 前缀可能来自文件名/内容片段，只记录 hash 与长度，避免敏感内容进入日志。
            logger.warn('Skip parsed prefix deletion for legacy key', {
              bucketName,
              prefixHash: createHash('sha256').update(fileParsedPrefix).digest('hex').slice(0, 16),
              prefixLength: fileParsedPrefix.length,
              reason: error.reason
            });
            return undefined;
          })) as { keys?: string[] } | undefined;
        assertNoFailedKeys(result?.keys, `parsed prefix ${fileParsedPrefix}`);
      }
    });
  }
  if (prefix) {
    logger.info('S3 delete by prefix started', { bucketName, prefix });
    const result = (await bucket.client.deleteObjectsByPrefix({ prefix })) as
      | { keys?: string[] }
      | undefined;
    assertNoFailedKeys(result?.keys, `prefix ${prefix}`);
    logger.info('S3 delete by prefix completed', { bucketName, prefix });
  }
};

export const startS3DelWorker = async () => {
  return s3FileDeleteMQService.getWorker(async (job) =>
    executeS3DeleteJob(job.data, job.timestamp)
  );
};
