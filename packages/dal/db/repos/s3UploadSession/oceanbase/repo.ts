import { sql, type Kysely, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase, parseOceanBaseJsonColumn } from '../../../oceanbase/base';
import { clampQueryLimit, PersistedDateSchema } from '../../../parse';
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
import {
  S3UploadSessionTableName,
  type S3UploadSessionDatabase,
  type S3UploadSessionOceanBaseRow
} from './table';

const MAX_OCEANBASE_DELETE_BATCH_LIMIT = 10_000;

/** S3UploadSession 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseS3UploadSessionRepository
  extends OceanBaseRepositoryBase<
    S3UploadSessionDatabase,
    typeof S3UploadSessionTableName,
    typeof S3UploadSessionDomainReadSchema
  >
  implements S3UploadSessionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: S3UploadSessionTableName,
      readSchema: S3UploadSessionDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: Selectable<S3UploadSessionOceanBaseRow>) {
    const hasMultipart =
      row.multipart_upload_id !== null ||
      row.multipart_part_size !== null ||
      row.multipart_total_size !== null ||
      row.multipart_status !== null ||
      row.multipart_completion_attempt_id !== null ||
      row.multipart_completing_at !== null ||
      row.multipart_completed_at !== null ||
      row.multipart_aborted_at !== null;

    return {
      _id: row._id,
      tokenHash: row.token_hash,
      bucketName: row.bucket_name,
      objectKey: row.object_key,
      maxSize: Number(row.max_size),
      uploadPolicy: parseOceanBaseJsonColumn(row.upload_policy),
      fileHint: row.file_hint !== null ? parseOceanBaseJsonColumn(row.file_hint) : null,
      metadata: row.metadata !== null ? parseOceanBaseJsonColumn(row.metadata) : null,
      createTime: row.create_time,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
      revokedAt: row.revoked_at,
      multipart: hasMultipart
        ? {
            uploadId: row.multipart_upload_id,
            partSize: row.multipart_part_size !== null ? Number(row.multipart_part_size) : null,
            totalSize: row.multipart_total_size !== null ? Number(row.multipart_total_size) : null,
            status: row.multipart_status,
            completionAttemptId: row.multipart_completion_attempt_id,
            completingAt: row.multipart_completing_at,
            completedAt: row.multipart_completed_at,
            abortedAt: row.multipart_aborted_at
          }
        : null
    };
  }

  private async updateTimestampByTokenHash({
    executor,
    tokenHash,
    field,
    at
  }: {
    executor: Kysely<S3UploadSessionDatabase>;
    tokenHash: string;
    field: 'used_at' | 'revoked_at';
    at: Date;
  }): Promise<boolean> {
    const res = await executor
      .updateTable(S3UploadSessionTableName)
      .set(field === 'used_at' ? { used_at: at } : { revoked_at: at })
      .where('token_hash', '=', tokenHash)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  private async transitionCompletingMultipart({
    executor,
    tokenHash,
    completionAttemptId,
    nextStatus,
    at
  }: {
    executor: Kysely<S3UploadSessionDatabase>;
    tokenHash: string;
    completionAttemptId: string;
    nextStatus: 'completed' | 'aborted';
    at: Date;
  }): Promise<boolean> {
    const res = await executor
      .updateTable(S3UploadSessionTableName)
      .set({
        multipart_status: nextStatus,
        ...(nextStatus === 'completed'
          ? { multipart_completed_at: at }
          : { multipart_aborted_at: at })
      })
      .where('token_hash', '=', tokenHash)
      .where('multipart_status', '=', 'completing')
      .where('multipart_completion_attempt_id', '=', completionAttemptId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async create({
    data,
    tx
  }: {
    data: CreateS3UploadSessionWriteInput;
    tx?: DbSession;
  }): Promise<S3UploadSessionDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateS3UploadSessionWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();

    await this.withUniqueConflict(() =>
      executor
        .insertInto(S3UploadSessionTableName)
        .values({
          _id: id,
          token_hash: parsed.tokenHash,
          bucket_name: parsed.bucketName,
          object_key: parsed.objectKey,
          max_size: parsed.maxSize,
          upload_policy: JSON.stringify(parsed.uploadPolicy),
          file_hint: parsed.fileHint !== undefined ? JSON.stringify(parsed.fileHint) : null,
          metadata: parsed.metadata !== undefined ? JSON.stringify(parsed.metadata) : null,
          create_time: createTime,
          expires_at: parsed.expiresAt,
          used_at: parsed.usedAt ?? null,
          revoked_at: parsed.revokedAt ?? null,
          multipart_upload_id: parsed.multipart?.uploadId ?? null,
          multipart_part_size: parsed.multipart?.partSize ?? null,
          multipart_total_size: parsed.multipart?.totalSize ?? null,
          multipart_status: parsed.multipart?.status ?? null,
          multipart_completion_attempt_id: parsed.multipart?.completionAttemptId ?? null,
          multipart_completing_at: parsed.multipart?.completingAt ?? null,
          multipart_completed_at: parsed.multipart?.completedAt ?? null,
          multipart_aborted_at: parsed.multipart?.abortedAt ?? null
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      tokenHash: parsed.tokenHash,
      bucketName: parsed.bucketName,
      objectKey: parsed.objectKey,
      maxSize: parsed.maxSize,
      uploadPolicy: parsed.uploadPolicy,
      fileHint: parsed.fileHint,
      metadata: parsed.metadata,
      createTime,
      expiresAt: parsed.expiresAt,
      usedAt: parsed.usedAt,
      revokedAt: parsed.revokedAt,
      multipart: parsed.multipart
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
    const executor = this.readDb({ tx, useReadReplica });
    if (tokenHash.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(S3UploadSessionTableName)
      .selectAll()
      .where('token_hash', '=', tokenHash)
      .where('expires_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async markUsed({
    tokenHash,
    usedAt,
    tx
  }: MarkS3UploadSessionUsedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = MarkS3UploadSessionUsedWriteSchema.parse({ tokenHash, usedAt });
    return this.updateTimestampByTokenHash({
      executor,
      tokenHash: parsed.tokenHash,
      field: 'used_at',
      at: parsed.usedAt
    });
  }

  async markMultipartCompleting({
    tokenHash,
    completionAttemptId,
    leaseMs,
    tx
  }: MarkMultipartCompletingWriteInput & { tx?: DbSession }): Promise<string | null> {
    const executor = this.db(tx);
    const parsed = MarkMultipartCompletingWriteSchema.parse({
      tokenHash,
      completionAttemptId,
      leaseMs
    });

    const baseQuery = executor
      .updateTable(S3UploadSessionTableName)
      .set({
        multipart_status: 'completing',
        multipart_completion_attempt_id: parsed.completionAttemptId,
        multipart_completing_at: sql<Date>`UTC_TIMESTAMP(3)`
      })
      .where('token_hash', '=', parsed.tokenHash)
      // 无 TTL 后台清理引擎下未物理清除的已过期会话禁止再占用完成权或被租约抢占复活。
      .where('expires_at', '>', sql<Date>`UTC_TIMESTAMP(3)`);

    const res =
      parsed.leaseMs !== undefined
        ? await (() => {
            const leaseSeconds = Math.floor(parsed.leaseMs / 1000);
            const leaseMicros = (parsed.leaseMs % 1000) * 1000;
            return baseQuery
              .where((eb) =>
                eb.or([
                  eb('multipart_status', '=', 'active'),
                  eb.and([
                    eb('multipart_status', '=', 'completing'),
                    eb.or([
                      // 缺失或 NULL 的异常 completing_at 在传入 leaseMs 时允许自愈回收。
                      eb('multipart_completing_at', 'is', null),
                      eb(
                        'multipart_completing_at',
                        '<=',
                        sql<Date>`DATE_SUB(DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ${leaseSeconds} SECOND), INTERVAL ${leaseMicros} MICROSECOND)`
                      )
                    ])
                  ])
                ])
              )
              .executeTakeFirst();
          })()
        : await baseQuery.where('multipart_status', '=', 'active').executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) === 1 ? parsed.completionAttemptId : null;
  }

  async markMultipartCompleted({
    tokenHash,
    completionAttemptId,
    completedAt,
    tx
  }: MarkMultipartCompletedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = MarkMultipartCompletedWriteSchema.parse({
      tokenHash,
      completionAttemptId,
      completedAt
    });
    return this.transitionCompletingMultipart({
      executor,
      tokenHash: parsed.tokenHash,
      completionAttemptId: parsed.completionAttemptId,
      nextStatus: 'completed',
      at: parsed.completedAt
    });
  }

  async markMultipartCompleteFailed({
    tokenHash,
    completionAttemptId,
    abortedAt,
    tx
  }: MarkMultipartCompleteFailedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = MarkMultipartCompleteFailedWriteSchema.parse({
      tokenHash,
      completionAttemptId,
      abortedAt
    });
    return this.transitionCompletingMultipart({
      executor,
      tokenHash: parsed.tokenHash,
      completionAttemptId: parsed.completionAttemptId,
      nextStatus: 'aborted',
      at: parsed.abortedAt
    });
  }

  async markMultipartAborted({
    tokenHash,
    abortedAt,
    tx
  }: MarkMultipartAbortedWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = MarkMultipartAbortedWriteSchema.parse({ tokenHash, abortedAt });
    const res = await executor
      .updateTable(S3UploadSessionTableName)
      .set({
        multipart_status: 'aborted',
        multipart_aborted_at: parsed.abortedAt
      })
      .where('token_hash', '=', parsed.tokenHash)
      .where('multipart_status', '=', 'active')
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async revoke({
    tokenHash,
    revokedAt,
    tx
  }: RevokeS3UploadSessionWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = RevokeS3UploadSessionWriteSchema.parse({ tokenHash, revokedAt });
    return this.updateTimestampByTokenHash({
      executor,
      tokenHash: parsed.tokenHash,
      field: 'revoked_at',
      at: parsed.revokedAt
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
    const executor = this.db(tx);
    const validBefore = before !== undefined ? PersistedDateSchema.parse(before) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_S3_UPLOAD_SESSION_DELETE_BATCH_LIMIT,
      maxLimit: MAX_OCEANBASE_DELETE_BATCH_LIMIT
    });
    const cutoff = validBefore ?? (await this.getServerTime(tx));

    const res = await executor
      .deleteFrom(S3UploadSessionTableName)
      .where('expires_at', '<=', cutoff)
      .orderBy('expires_at', 'asc')
      .limit(safeLimit)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
