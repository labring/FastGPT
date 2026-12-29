import * as AWS from '@aws-sdk/client-s3';
import { getApplyMd5BodyChecksumPlugin } from '@smithy/middleware-apply-body-checksum';
import { chunk } from 'es-toolkit';
import { assertRequiredStorageObjectPrefix, assertStorageObjectKey } from '../assert';
import type { IMinioStorageOptions, IStorage } from '../interface';
import type * as Storage from '../types';
import { AwsS3StorageAdapter } from './aws-s3.adapter';

const minioRequestTimeoutMs = 60_000;

/** MinIO 复用 S3 客户端，仅保留自建桶管理和删除协议差异。 */
export class MinioStorageAdapter extends AwsS3StorageAdapter implements IStorage {
  declare protected readonly options: IMinioStorageOptions;

  constructor(options: IMinioStorageOptions) {
    if (options.vendor !== 'minio') {
      throw new Error('Invalid storage vendor: expected "minio"');
    }
    super(options);
  }

  /** 限制每次列举和删除的总耗时，超时同时关闭在途 HTTP 连接。 */
  private async _withRequestTimeout<T>(
    send: (signal: AbortSignal) => Promise<T>,
    message = `MinIO request timeout after ${minioRequestTimeoutMs}ms`
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        send(controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(message);
            reject(error);
            controller.abort(error);
          }, minioRequestTimeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async deleteObject({ key }: Storage.DeleteObjectParams): Promise<Storage.DeleteObjectResult> {
    assertStorageObjectKey(key);
    const bucket = this.bucketName;
    await this._withRequestTimeout((abortSignal) =>
      this.client.send(new AWS.DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal })
    );
    return { bucket, key };
  }

  /** 普通批删由父类校验后进入这里。历史 key 和按前缀列出的 key 必须保持原样。 */
  async deleteObjectsByRawKeys({
    keys
  }: Storage.DeleteObjectsParams): Promise<Storage.DeleteObjectsResult> {
    const bucket = this.bucketName;
    const failedKeys: string[] = [];
    for (const batch of chunk(keys, 1000)) {
      const command = new AWS.DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true }
      });
      // Sealos MinIO 要求对序列化后的 XML 计算 Content-MD5，默认的 CRC32 不能替代它。
      command.middlewareStack.use(getApplyMd5BodyChecksumPlugin(this.client.config));
      const { Errors = [] } = await this._withRequestTimeout((abortSignal) =>
        this.client.send(command, { abortSignal })
      );

      // 无法定位失败对象时，保留整批供上层重试。
      if (!Errors.length) continue;
      const requested = new Set(batch);
      const failures = Errors.map(({ Key }) => Key);
      if (failures.every((key): key is string => !!key && requested.has(key))) {
        failedKeys.push(...failures);
      } else {
        failedKeys.push(...batch);
      }
    }
    return { bucket, keys: failedKeys };
  }

  /** 保持每页 400 个对象，限制 XML 实体数量及每次删除的工作量。 */
  async deleteObjectsByPrefix(
    params: Storage.DeleteObjectsByPrefixParams
  ): Promise<Storage.DeleteObjectsResult> {
    const { prefix } = params;
    const listBatchSize = 400;

    assertRequiredStorageObjectPrefix(prefix);

    const bucket = this.options.bucket;
    const failedKeys: string[] = [];
    let continuationToken: string | undefined;

    do {
      const listResponse = await this._withRequestTimeout(
        (abortSignal) =>
          this.client.send(
            new AWS.ListObjectsV2Command({
              Bucket: bucket,
              Prefix: prefix,
              ContinuationToken: continuationToken,
              EncodingType: 'url',
              MaxKeys: listBatchSize
            }),
            { abortSignal }
          ),
        `Delete by prefix list timeout after ${minioRequestTimeoutMs}ms: ${prefix}`
      );
      const keys = (listResponse.Contents ?? []).flatMap(({ Key }) => {
        if (!Key) return [];

        // MinIO 的 encoding-type=url 响应会用 + 表示空格，需先转换再解码。
        return [decodeURIComponent(Key.replace(/\+/g, ' '))];
      });

      if (keys.length > 0) {
        // 页级异常保留整页供队列重试，后续页继续串行处理。
        const result = await this.deleteObjectsByRawKeys({ keys }).catch(() => ({ keys }));
        failedKeys.push(...result.keys);
      }

      if (!listResponse.IsTruncated) break;
      if (!listResponse.NextContinuationToken) {
        throw new Error('Invalid MinIO list response: missing continuation token');
      }
      if (listResponse.NextContinuationToken === continuationToken) {
        throw new Error('Invalid MinIO list response: continuation token did not advance');
      }
      continuationToken = listResponse.NextContinuationToken;
    } while (true);

    return {
      bucket,
      keys: failedKeys
    };
  }

  async ensureBucket(): Promise<Storage.EnsureBucketResult> {
    try {
      return await super.ensureBucket();
    } catch (error) {
      if (!(error instanceof AWS.NotFound)) {
        throw error;
      }

      await this.client.send(new AWS.CreateBucketCommand({ Bucket: this.options.bucket }));

      return {
        exists: false,
        created: true,
        bucket: this.options.bucket
      };
    }
  }

  async ensurePublicBucketPolicy(): Promise<void> {
    const policy = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: '*',
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${this.options.bucket}/*`]
        }
      ]
    };

    await this.client.send(
      new AWS.PutBucketPolicyCommand({
        Bucket: this.options.bucket,
        Policy: JSON.stringify(policy)
      })
    );
  }

  /** 仅用于清理历史遗留规则；业务上传流程不会创建或读取 lifecycle rules。 */
  async removeBucketLifecycle(): Promise<void> {
    await this.client.send(new AWS.DeleteBucketLifecycleCommand({ Bucket: this.options.bucket }));
  }
}
