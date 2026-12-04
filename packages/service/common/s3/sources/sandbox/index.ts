import path from 'node:path';
import type { Readable } from 'node:stream';
import { S3PrivateBucket } from '../../buckets/private';

/** 4.18.0 Agent Sandbox 新版 `.tar.zst` 归档 S3 前缀，与 4.17.x 旧 `sandbox/archive/` 完全隔离。 */
export const SANDBOX_ARCHIVE_PREFIX = 'sandbox/archive-v2';

/** 4.17.x 旧版 Sandbox S3 归档前缀（运行期严格只读保护，仅在清理任务中移除）。 */
export const LEGACY_SANDBOX_ARCHIVE_PREFIX = 'sandbox/archive';

/** 运行期 Sandbox 归档上传时的 Write-Ahead TTL（小时），提交新 generation 时在事务内移除。 */
export const SANDBOX_ARCHIVE_UPLOAD_TTL_HOURS = 2;

/**
 * 构造 Agent Sandbox `.tar.zst` 代次归档对象键。
 *
 * 每个归档批次拥有独立 `<generation>`，实现 Copy-on-Write，避免上传中途覆盖上一代可用冷备。
 */
export const buildSandboxArchiveObjectKey = (sandboxId: string, generation: string): string =>
  `${SANDBOX_ARCHIVE_PREFIX}/${encodeURIComponent(sandboxId)}/${generation}.tar.zst`;

/**
 * 构造并校验指定逻辑沙盒的 `sandbox/archive-v2/<sandboxId>/` 归档前缀。
 *
 * 严格限定在新前缀下且拒绝空值/路径穿越，严禁触及 4.17.x 旧前缀 `sandbox/archive/`。
 */
export const getSandboxArchivePrefix = (sandboxId: string): string => {
  const normalizedSandboxId = sandboxId.trim();
  if (
    !normalizedSandboxId ||
    normalizedSandboxId === '.' ||
    normalizedSandboxId === '..' ||
    normalizedSandboxId.includes('/') ||
    normalizedSandboxId.includes('\\')
  ) {
    throw new Error(`Invalid sandboxId for archive prefix: ${sandboxId}`);
  }
  return `${SANDBOX_ARCHIVE_PREFIX}/${encodeURIComponent(normalizedSandboxId)}/`;
};

export class S3SandboxSource extends S3PrivateBucket {
  /**
   * 流式上传 `.tar.zst` Workspace 归档。
   *
   * 复用通用 Unknown-length S3 Multipart 分片逻辑（<= 5 MiB 单次 PUT，> 5 MiB 分片流式推送），
   * 避免整包缓冲进主站内存，并在失败或中止时主动 `abortMultipartUpload`。
   * 传入 `expiredTime` 时在上传前登记 Write-Ahead TTL，待调用方在事务内 `removeS3TTL` 提升为持久化归档。
   */
  async uploadArchiveStream(params: {
    key: string;
    body: Readable;
    signal?: AbortSignal;
    expiredTime?: Date;
  }): Promise<{ sizeBytes: number }> {
    return this.uploadStreamWithMultipart({
      key: params.key,
      body: params.body,
      contentType: 'application/zstd',
      filename: path.basename(params.key) || 'archive.tar.zst',
      signal: params.signal,
      ...(params.expiredTime ? { expiredTime: params.expiredTime } : {})
    });
  }

  /**
   * 获取指定 S3 对象键的只读下载流（调用方负责消费、限流与销毁，不在主站整包缓冲进内存）。
   */
  async downloadArchiveStream(params: {
    key: string;
    sandboxId: string;
    signal?: AbortSignal;
  }): Promise<Readable> {
    const response = await this.client.downloadObject({
      key: params.key,
      ...(params.signal ? { abortSignal: params.signal } : {})
    });
    if (!response.body) {
      throw new Error(`Failed to download sandbox archive: ${params.sandboxId}`);
    }
    return response.body;
  }

  /**
   * 同步删除单个归档对象。
   *
   * @deprecated 仅限 4.18.0 迁移脚本使用，运行期业务严禁调用（须走 `scheduleS3Deletion` / TTL Outbox）。
   */
  async deleteArchiveObject(params: { key: string }) {
    await this.removeObject(params.key);
  }
}

export function getS3SandboxSource() {
  if (global.sandboxBucket) {
    return global.sandboxBucket;
  }
  global.sandboxBucket = new S3SandboxSource();
  return global.sandboxBucket;
}
