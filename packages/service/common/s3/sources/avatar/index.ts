import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import type { ClientSession } from 'mongoose';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  getFileS3Key,
  isS3ObjectKey,
  removeS3TTL,
  resolveS3TtlTx,
  scheduleS3Deletion
} from '../../utils';

// 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
const splitAvatarSessionOrTx = (
  sessionOrTx?: DbSession | ClientSession
): { tx?: DbSession; session?: ClientSession } =>
  sessionOrTx !== undefined && 'afterCommit' in sessionOrTx
    ? { tx: sessionOrTx }
    : { session: sessionOrTx };
import { S3PublicBucket } from '../../buckets/public';
import { S3_OBJECT_DELETE_DELAY_MS } from '../../config/constants';
import { avatarAllowedExtensions, createUploadConstraints } from '../../utils/uploadConstraints';

/** 站点图片源对象已不存在，调用方应提示重新上传。 */
export class SiteAvatarReferenceUnavailableError extends Error {
  constructor(avatar: string) {
    super(`Site avatar source no longer exists: ${avatar}`);
    this.name = 'SiteAvatarReferenceUnavailableError';
  }
}

export class S3AvatarSource extends S3PublicBucket {
  constructor() {
    super();
  }

  get prefix(): string {
    return imageBaseUrl;
  }

  /**
   * 提取本服务 S3 托管头像的对象 key；内置静态图标、外部 URL 或历史 Mongo 图片返回 null。
   */
  extractManagedKey(avatar?: string | null): string | null {
    if (!avatar || !avatar.startsWith(this.prefix)) return null;
    const key = avatar.slice(this.prefix.length);
    return isS3ObjectKey(key, 'avatar') ? key : null;
  }

  async createUploadAvatarURL({
    filename,
    teamId,
    size,
    autoExpired = true
  }: {
    filename: string;
    teamId: string;
    size?: number;
    autoExpired?: boolean;
  }) {
    const { fileKey } = getFileS3Key.avatar({ teamId, filename });
    const uploadPolicy = createUploadConstraints({
      filename,
      uploadConstraints: {
        allowedExtensions: avatarAllowedExtensions
      }
    });

    return this.createUploadAccessUrl(
      { filename, rawKey: fileKey, ...(size !== undefined ? { size } : {}) },
      {
        expiredHours: autoExpired ? 1 : undefined, // 1 Hours
        maxFileSize: 5, // 5MB
        uploadPolicy
      }
    );
  }

  async removeAvatarTTL(
    avatar: string,
    // 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
    sessionOrTx?: DbSession | ClientSession
  ): Promise<void> {
    const key = this.extractManagedKey(avatar);
    if (!key) return;
    await removeS3TTL({
      key,
      bucketName: 'public',
      ...splitAvatarSessionOrTx(sessionOrTx)
    });
  }

  /**
   * 为失去引用的站点图片安排延迟删除。
   * 只写入/延长 TTL，不立即删除对象；期间重新引用会由 removeAvatarTTL 取消，
   * 到期后由 S3 清理任务在删除前再次核对最新站点配置。
   */
  async scheduleAvatarDeletion({
    avatar,
    delayMs = S3_OBJECT_DELETE_DELAY_MS,
    session,
    tx
  }: {
    avatar: string;
    delayMs?: number;
    session?: ClientSession;
    tx?: DbSession;
  }): Promise<void> {
    const key = this.extractManagedKey(avatar);
    if (!key) return;
    await scheduleS3Deletion({
      key,
      bucketName: 'public',
      delayMs,
      tx: resolveS3TtlTx({ session, tx })
    });
  }

  /**
   * 为站点保存的新引用复制一份独立对象。
   *
   * 旧保存的删除任务可能已经进入队列并正在删除原对象；新配置引用复制后的 key，
   * 不再与旧删除任务共享同一个对象。复制件先带 24 小时临时 TTL，保存成功后的
   * 生命周期同步会移除 TTL；保存失败时由 TTL 自动回收。
   */
  async copyForSiteReference({ avatar }: { avatar: string }): Promise<string> {
    const from = this.extractManagedKey(avatar);
    if (!from || !(await this.isObjectExists(from))) {
      throw new SiteAvatarReferenceUnavailableError(avatar);
    }

    const { fileKey } = getFileS3Key.avatar({
      teamId: 'site',
      filename: from.split('/').pop()
    });
    try {
      await this.copy({ from, to: fileKey, options: { temporary: true } });
    } catch (error) {
      // 复制期间源对象被旧删除任务删掉：按“需要重新上传”处理，而不是暴露成服务端故障。
      if (!(await this.isObjectExists(from))) {
        throw new SiteAvatarReferenceUnavailableError(avatar);
      }
      throw error;
    }
    return this.prefix.concat(fileKey);
  }

  /**
   * 标记头像在宽限期后由 S3 TTL 生命周期任务异步删除，不直接调用 S3 物理删除。
   * 传入事务会话时 TTL 写入与业务变更同事务提交/回滚，避免事务回滚后旧头像被提前删除。
   */
  async deleteAvatar(
    avatar: string,
    // 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
    sessionOrTx?: DbSession | ClientSession
  ): Promise<void> {
    await this.scheduleAvatarDeletion({
      avatar,
      delayMs: S3_OBJECT_DELETE_DELAY_MS,
      ...splitAvatarSessionOrTx(sessionOrTx)
    });
  }

  /**
   * 更新头像的文件生命周期：新图取消临时 TTL，旧图在替换后预约延迟删除（`deleteAvatar`）。
   * undefined/空字符串沿用原调用约定，表示本次不更新；null 明确表示清空头像。
   * 两步均为纯数据库 TTL 写入，不执行 S3 网络 I/O，随同一事务会话原子提交或回滚。
   */
  async refreshAvatar(
    newAvatar?: string | null,
    oldAvatar?: string,
    // 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
    sessionOrTx?: DbSession | ClientSession
  ) {
    if (newAvatar === undefined || newAvatar === '' || newAvatar === oldAvatar) return;

    if (newAvatar !== null) {
      await this.removeAvatarTTL(newAvatar, sessionOrTx);
    }

    if (oldAvatar) {
      await this.deleteAvatar(oldAvatar, sessionOrTx);
    }
  }

  /**
   * 同桶拷贝托管头像。
   * 默认写入 24h 临时 TTL，需在数据库事务内调用 `refreshAvatar` / `removeAvatarTTL` 转正。
   */
  async copyAvatar({
    key,
    teamId,
    filename,
    temporary = true
  }: {
    key: string;
    teamId: string;
    filename: string;
    temporary?: boolean;
  }) {
    const from = this.extractManagedKey(key);
    if (!from) return key;
    const to = getFileS3Key.avatar({ teamId, filename }).fileKey;
    await this.copy({ from, to, options: { temporary } });
    return this.prefix.concat(to);
  }
}

export function getS3AvatarSource() {
  if (global.avatarBucket) {
    return global.avatarBucket;
  }
  global.avatarBucket = new S3AvatarSource();
  return global.avatarBucket;
}

/**
 * 丢弃已缓存的头像 bucket 单例。
 * S3AvatarSource 继承 S3PublicBucket，构造期冻结 external endpoint 等运行策略；
 * 存储实例配置变更后必须与 s3BucketMap 一起重建，否则头像公开 URL 仍指向旧地址。
 */
export function resetS3AvatarSource() {
  global.avatarBucket = undefined;
}
