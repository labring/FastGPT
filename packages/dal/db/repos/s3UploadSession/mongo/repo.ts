import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { isMongoDocExpiredByProjectedNow } from '../../../mongo/query';
import type { MongoTxOpts } from '../../../mongo/session';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateS3UploadSessionWriteSchema,
  DEFAULT_S3_UPLOAD_SESSION_DELETE_BATCH_LIMIT,
  MarkMultipartAbortedWriteSchema,
  MarkMultipartCompletedWriteSchema,
  MarkMultipartCompleteFailedWriteSchema,
  MarkMultipartCompletingWriteSchema,
  MarkS3UploadSessionUsedWriteSchema,
  RevokeS3UploadSessionWriteSchema,
  S3UploadSessionDomainReadSchema,
  type CreateS3UploadSessionWriteInput,
  type MarkMultipartAbortedWriteInput,
  type MarkMultipartCompletedWriteInput,
  type MarkMultipartCompleteFailedWriteInput,
  type MarkMultipartCompletingWriteInput,
  type MarkS3UploadSessionUsedWriteInput,
  type RevokeS3UploadSessionWriteInput,
  type S3UploadSessionDomainDTO,
  type S3UploadSessionRepository
} from '../repo.type';
import { s3UploadSessionMongoCollection, type S3UploadSessionMongoDoc } from './schema';

const S3_UPLOAD_SESSION_PROJECTION = {
  _id: 1,
  tokenHash: 1,
  bucketName: 1,
  objectKey: 1,
  maxSize: 1,
  uploadPolicy: 1,
  fileHint: 1,
  metadata: 1,
  createTime: 1,
  expiresAt: 1,
  usedAt: 1,
  revokedAt: 1,
  multipart: 1
} as const;

const S3_UPLOAD_SESSION_PROJECTION_WITH_NOW = {
  ...S3_UPLOAD_SESSION_PROJECTION,
  __dbNow: '$$NOW'
} as const;

/** S3UploadSession 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoS3UploadSessionRepository
  extends MongoRepositoryBase<S3UploadSessionMongoDoc, typeof S3UploadSessionDomainReadSchema>
  implements S3UploadSessionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: s3UploadSessionMongoCollection,
      readSchema: S3UploadSessionDomainReadSchema,
      runtime
    });
  }

  private async updateTimestampByTokenHash({
    tokenHash,
    field,
    at,
    txOpts
  }: {
    tokenHash: string;
    field: 'usedAt' | 'revokedAt';
    at: Date;
    txOpts: MongoTxOpts;
  }): Promise<boolean> {
    const res = await this.model.updateOne({ tokenHash }, { $set: { [field]: at } }, txOpts);
    return (res.matchedCount ?? 0) > 0;
  }

  private async transitionCompletingMultipart({
    tokenHash,
    completionAttemptId,
    nextStatus,
    timestampField,
    at,
    txOpts
  }: {
    tokenHash: string;
    completionAttemptId: string;
    nextStatus: 'completed' | 'aborted';
    timestampField: 'completedAt' | 'abortedAt';
    at: Date;
    txOpts: MongoTxOpts;
  }): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        tokenHash,
        'multipart.status': 'completing',
        'multipart.completionAttemptId': completionAttemptId
      },
      {
        $set: {
          'multipart.status': nextStatus,
          [`multipart.${timestampField}`]: at
        }
      },
      txOpts
    );
    return result.modifiedCount === 1;
  }

  async create({
    data,
    tx
  }: {
    data: CreateS3UploadSessionWriteInput;
    tx?: DbSession;
  }): Promise<S3UploadSessionDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateS3UploadSessionWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();

    return this.createOne({
      doc: {
        _id: this.oid(id),
        tokenHash: parsed.tokenHash,
        bucketName: parsed.bucketName,
        objectKey: parsed.objectKey,
        maxSize: parsed.maxSize,
        uploadPolicy: parsed.uploadPolicy,
        ...(parsed.fileHint !== undefined ? { fileHint: parsed.fileHint } : {}),
        ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
        createTime,
        expiresAt: parsed.expiresAt,
        ...(parsed.usedAt !== undefined ? { usedAt: parsed.usedAt } : {}),
        ...(parsed.revokedAt !== undefined ? { revokedAt: parsed.revokedAt } : {}),
        ...(parsed.multipart !== undefined ? { multipart: parsed.multipart } : {})
      },
      txOpts
    });
  }

  async findByTokenHash({
    tokenHash,
    tx,
    useReadReplica
  }: {
    tokenHash: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<S3UploadSessionDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (tokenHash.length === 0) {
      return null;
    }

    // 按唯一键读取后先做 ReadSchema 校验再按同次查询投影的 $$NOW 判活，避免损坏日期被条件过滤掩盖且消除宿主机时钟漂移窗口。
    const doc = await this.model
      .findOne({ tokenHash }, S3_UPLOAD_SESSION_PROJECTION_WITH_NOW, readOpts)
      .lean();

    const parsed = this.parseNullable(doc);
    if (parsed !== null && isMongoDocExpiredByProjectedNow(doc, parsed.expiresAt)) {
      return null;
    }
    return parsed;
  }

  async markUsed({
    tokenHash,
    usedAt,
    tx
  }: MarkS3UploadSessionUsedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkS3UploadSessionUsedWriteSchema.parse({ tokenHash, usedAt });
    return this.updateTimestampByTokenHash({
      tokenHash: parsed.tokenHash,
      field: 'usedAt',
      at: parsed.usedAt,
      txOpts
    });
  }

  async markMultipartCompleting({
    tokenHash,
    completionAttemptId,
    leaseMs,
    tx
  }: MarkMultipartCompletingWriteInput & { tx?: DbSession }): Promise<string | null> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkMultipartCompletingWriteSchema.parse({
      tokenHash,
      completionAttemptId,
      leaseMs
    });

    // 与读路径统一使用服务端 $$NOW 校验 expiresAt，防止 TTL 后台尚未清理的已过期会话通过完成权占用复活。
    const activeExpiresExpr = {
      $and: [{ $eq: [{ $type: '$expiresAt' }, 'date'] }, { $gt: ['$expiresAt', '$$NOW'] }]
    };
    const filter =
      parsed.leaseMs !== undefined
        ? {
            tokenHash: parsed.tokenHash,
            $expr: {
              $and: [
                activeExpiresExpr,
                {
                  $or: [
                    { $eq: ['$multipart.status', 'active'] },
                    {
                      $and: [
                        { $eq: ['$multipart.status', 'completing'] },
                        {
                          $or: [
                            // 历史缺失、null 或非 Date 的异常 completingAt 在传入 leaseMs 时允许自愈回收。
                            { $ne: [{ $type: '$multipart.completingAt' }, 'date'] },
                            {
                              $lte: [
                                '$multipart.completingAt',
                                { $subtract: ['$$NOW', parsed.leaseMs] }
                              ]
                            }
                          ]
                        }
                      ]
                    }
                  ]
                }
              ]
            }
          }
        : {
            tokenHash: parsed.tokenHash,
            'multipart.status': 'active',
            $expr: activeExpiresExpr
          };

    // 使用聚合更新管道写入数据库服务端 $$NOW 与 $literal fencing token，
    // 消除多实例宿主机时钟偏差并防止以 `$` 开头的 token 被解析为字段路径。
    const result = await this.model.updateOne(
      filter,
      [
        {
          $set: {
            'multipart.status': 'completing',
            'multipart.completionAttemptId': { $literal: parsed.completionAttemptId },
            'multipart.completingAt': '$$NOW'
          }
        }
      ],
      txOpts
    );

    return result.modifiedCount === 1 ? parsed.completionAttemptId : null;
  }

  async markMultipartCompleted({
    tokenHash,
    completionAttemptId,
    completedAt,
    tx
  }: MarkMultipartCompletedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkMultipartCompletedWriteSchema.parse({
      tokenHash,
      completionAttemptId,
      completedAt
    });
    return this.transitionCompletingMultipart({
      tokenHash: parsed.tokenHash,
      completionAttemptId: parsed.completionAttemptId,
      nextStatus: 'completed',
      timestampField: 'completedAt',
      at: parsed.completedAt,
      txOpts
    });
  }

  async markMultipartCompleteFailed({
    tokenHash,
    completionAttemptId,
    abortedAt,
    tx
  }: MarkMultipartCompleteFailedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkMultipartCompleteFailedWriteSchema.parse({
      tokenHash,
      completionAttemptId,
      abortedAt
    });
    return this.transitionCompletingMultipart({
      tokenHash: parsed.tokenHash,
      completionAttemptId: parsed.completionAttemptId,
      nextStatus: 'aborted',
      timestampField: 'abortedAt',
      at: parsed.abortedAt,
      txOpts
    });
  }

  async markMultipartAborted({
    tokenHash,
    abortedAt,
    tx
  }: MarkMultipartAbortedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkMultipartAbortedWriteSchema.parse({ tokenHash, abortedAt });
    const result = await this.model.updateOne(
      { tokenHash: parsed.tokenHash, 'multipart.status': 'active' },
      {
        $set: {
          'multipart.status': 'aborted',
          'multipart.abortedAt': parsed.abortedAt
        }
      },
      txOpts
    );
    return result.modifiedCount === 1;
  }

  async revoke({
    tokenHash,
    revokedAt,
    tx
  }: RevokeS3UploadSessionWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = RevokeS3UploadSessionWriteSchema.parse({ tokenHash, revokedAt });
    return this.updateTimestampByTokenHash({
      tokenHash: parsed.tokenHash,
      field: 'revokedAt',
      at: parsed.revokedAt,
      txOpts
    });
  }

  async deleteExpiredBefore({
    before,
    limit = DEFAULT_S3_UPLOAD_SESSION_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    return this.deleteExpiredBatch({
      dateField: 'expiresAt',
      before,
      limit,
      defaultLimit: DEFAULT_S3_UPLOAD_SESSION_DELETE_BATCH_LIMIT,
      txOpts: this.txOpts(tx)
    });
  }
}
