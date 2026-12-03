import type { Types } from 'mongoose';
import z from 'zod';
import { MongoRepositoryBase, applyKeysetCursor, buildEqOrInFilter } from '../../../mongo/base';
import { PersistedDateSchema, clampQueryLimit, dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateS3TtlInputSchema,
  S3TtlDomainSchema,
  S3TtlExpiredCursorSchema,
  type CreateS3TtlInput,
  type S3MultipartFinalizeStatus,
  type S3TtlDomainDTO,
  type S3TtlExpiredBatchResult,
  type S3TtlExpiredCursor,
  type S3TtlRepository
} from '../repo.type';
import { s3TtlMongoCollection, type S3TtlMongoDoc } from './schema';

const S3_TTL_PROJECTION = {
  _id: 1,
  bucketName: 1,
  minioKey: 1,
  expiredTime: 1,
  multipart: 1
} as const;

const ExtendS3TtlExpirationSchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1),
  expiredTime: PersistedDateSchema
});

const MarkS3TtlMultipartSchema = z.object({
  id: z.string().min(1),
  uploadId: z.string().trim().min(1)
});

const S3MultipartUploadKeySchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1),
  uploadId: z.string().trim().min(1)
});

const FindExpiredS3TtlSchema = z.object({
  before: PersistedDateSchema.optional(),
  cursor: S3TtlExpiredCursorSchema.optional(),
  limit: z.number().int().positive().optional()
});

const FindPendingS3TtlKeysSchema = z.object({
  bucketName: z.string().min(1),
  keys: z.array(z.string())
});

const DeleteS3TtlByKeySchema = z.object({
  bucketName: z.string().min(1),
  minioKey: z.string().min(1)
});

const DeleteS3TtlByKeysSchema = z.object({
  bucketName: z.string().min(1),
  minioKeys: z.array(z.string())
});

type S3TtlLeanRow = S3TtlMongoDoc & {
  _id: Types.ObjectId;
};

export class MongoS3TtlRepository
  extends MongoRepositoryBase<S3TtlMongoDoc, typeof S3TtlDomainSchema>
  implements S3TtlRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: s3TtlMongoCollection,
      readSchema: S3TtlDomainSchema,
      runtime
    });
  }

  async create({ tx, ...input }: CreateS3TtlInput & { tx?: DbSession }): Promise<S3TtlDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateS3TtlInputSchema.parse(input);
    return this.createOne({
      doc: {
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey,
        expiredTime: parsed.expiredTime,
        ...(parsed.multipart !== undefined ? { multipart: parsed.multipart } : {})
      },
      txOpts
    });
  }

  async extendExpirationUpsert({
    tx,
    ...input
  }: {
    bucketName: string;
    minioKey: string;
    expiredTime: Date;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = ExtendS3TtlExpirationSchema.parse(input);
    await this.model.updateOne(
      {
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey
      },
      {
        $max: { expiredTime: parsed.expiredTime }
      },
      {
        ...txOpts,
        upsert: true
      }
    );
  }

  async markMultipartUploadById({
    tx,
    ...input
  }: {
    id: string;
    uploadId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkS3TtlMultipartSchema.parse(input);
    const oid = this.tryOid(parsed.id);
    if (!oid) {
      return false;
    }
    const result = await this.model.updateOne(
      { _id: oid },
      { $set: { multipart: { uploadId: parsed.uploadId } } },
      txOpts
    );
    return result.matchedCount > 0;
  }

  async clearMultipartMarkerById({ id, tx }: { id: string; tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (!oid) {
      return false;
    }
    const result = await this.model.updateOne({ _id: oid }, { $unset: { multipart: 1 } }, txOpts);
    return result.matchedCount > 0;
  }

  async finalizeMultipartUpload({
    tx,
    ...input
  }: {
    bucketName: string;
    minioKey: string;
    uploadId: string;
    tx?: DbSession;
  }): Promise<S3MultipartFinalizeStatus> {
    const txOpts = this.txOpts(tx);
    const parsed = S3MultipartUploadKeySchema.parse(input);

    const unsetResult = await this.model.updateOne(
      {
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey,
        'multipart.uploadId': parsed.uploadId
      },
      {
        $unset: { multipart: 1 }
      },
      txOpts
    );
    if (unsetResult.matchedCount === 1) {
      return 'finalized';
    }

    // 同一事务会话下禁止并发查库，顺序歧义消解：区分未移除、已幂等完成或记录丢失。
    const stillPending = await this.model
      .findOne(
        {
          bucketName: parsed.bucketName,
          minioKey: parsed.minioKey,
          'multipart.uploadId': parsed.uploadId
        },
        { _id: 1 },
        txOpts
      )
      .lean();
    if (stillPending) {
      return 'pending_multipart';
    }

    const alreadyFinalized = await this.model
      .findOne(
        {
          bucketName: parsed.bucketName,
          minioKey: parsed.minioKey,
          $or: [{ multipart: { $exists: false } }, { multipart: null }]
        },
        { _id: 1 },
        txOpts
      )
      .lean();
    if (alreadyFinalized) {
      return 'already_finalized';
    }

    return 'not_found';
  }

  async findExpired({
    tx,
    ...input
  }: {
    before?: Date;
    cursor?: S3TtlExpiredCursor;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<S3TtlExpiredBatchResult> {
    const readOpts = this.readOpts({ tx });
    const parsed = FindExpiredS3TtlSchema.parse(input);
    const safeLimit = clampQueryLimit(parsed.limit, { defaultLimit: 500, maxLimit: 1000 });
    const serverTime = parsed.before ?? (await this.getServerTime());

    // 严格对齐托管复合索引 fg_s3_ttls_expired_time_id（{ expiredTime: 1, _id: 1 }），
    // 通过固定大小 (expiredTime, _id) 复合 keyset 游标与 limit+1 探测保证同毫秒多页保留记录扫描有界且零内存 SORT。
    const filter = applyKeysetCursor({
      filter: { expiredTime: { $lte: serverTime } },
      cursor:
        parsed.cursor !== undefined
          ? {
              id: parsed.cursor.id,
              sortField: 'expiredTime',
              sortValue: parsed.cursor.expiredTime
            }
          : undefined,
      direction: 'asc'
    });

    const docs = await this.model
      .find(filter, S3_TTL_PROJECTION, { ...readOpts, sort: { expiredTime: 1, _id: 1 } })
      .limit(safeLimit + 1)
      .lean<S3TtlLeanRow[]>();

    const hasMore = docs.length > safeLimit;
    const pageDocs = hasMore ? docs.slice(0, safeLimit) : docs;
    const items = this.parseList(pageDocs);
    const lastDoc = pageDocs.at(-1);

    const nextCursor: S3TtlExpiredCursor | undefined =
      hasMore && lastDoc
        ? {
            expiredTime: new Date(lastDoc.expiredTime),
            id: String(lastDoc._id)
          }
        : undefined;

    return {
      items,
      serverTime,
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async findPendingKeys({
    tx,
    ...input
  }: {
    bucketName: string;
    keys: readonly string[];
    tx?: DbSession;
  }): Promise<string[]> {
    const readOpts = this.readOpts({ tx });
    const parsed = FindPendingS3TtlKeysSchema.parse(input);
    const keys = dedupeNonEmptyStrings(parsed.keys);
    if (keys.length === 0) {
      return [];
    }

    // 按批分片顺序查询，避免大批量 key 触发单条超大 $in 且保持活跃事务会话下严格串行。
    const pendingKeys: string[] = [];
    for (const keyChunk of this.chunkBatch(keys)) {
      const rows = await this.model
        .find(
          {
            bucketName: parsed.bucketName,
            minioKey: buildEqOrInFilter(keyChunk)
          },
          { _id: 0, minioKey: 1 },
          readOpts
        )
        .lean<Array<{ minioKey: string }>>();
      for (const row of rows) {
        pendingKeys.push(row.minioKey);
      }
    }

    return dedupeNonEmptyStrings(pendingKeys);
  }

  async deleteById({ id, tx }: { id: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (!oid) {
      return 0;
    }
    return this.deleteOneCount({ _id: oid }, txOpts);
  }

  async deleteByKey({
    tx,
    ...input
  }: {
    bucketName: string;
    minioKey: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = DeleteS3TtlByKeySchema.parse(input);
    return this.deleteOneCount(
      {
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey
      },
      txOpts
    );
  }

  async deleteByKeys({
    tx,
    ...input
  }: {
    bucketName: string;
    minioKeys: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = DeleteS3TtlByKeysSchema.parse(input);
    const keys = dedupeNonEmptyStrings(parsed.minioKeys);
    if (keys.length === 0) {
      return 0;
    }
    return this.deleteManyByInChunks({
      values: keys,
      txOpts,
      buildFilter: (minioKeyFilter) => ({
        bucketName: parsed.bucketName,
        minioKey: minioKeyFilter
      })
    });
  }

  async deleteMultipartUpload({
    tx,
    ...input
  }: {
    bucketName: string;
    minioKey: string;
    uploadId: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = S3MultipartUploadKeySchema.parse(input);
    return this.deleteOneCount(
      {
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey,
        'multipart.uploadId': parsed.uploadId
      },
      txOpts
    );
  }
}
