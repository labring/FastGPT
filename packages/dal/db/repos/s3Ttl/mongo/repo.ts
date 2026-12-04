import type { Types } from 'mongoose';
import { MongoRepositoryBase, applyKeysetCursor, buildEqOrInFilter } from '../../../mongo/base';
import { clampQueryLimit, dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateS3TtlBatchKeysInputSchema,
  CreateS3TtlInputSchema,
  CreateS3TtlPrefixInputSchema,
  DeleteS3TtlByKeysInputSchema,
  ExtendS3TtlExpirationInputSchema,
  FindExpiredS3TtlInputSchema,
  FindPendingS3TtlKeysInputSchema,
  MarkS3TtlMultipartInputSchema,
  S3_TTL_BATCH_KEYS_CHUNK_SIZE,
  S3MultipartUploadKeyInputSchema,
  S3TtlDomainSchema,
  S3TtlKeyInputSchema,
  type CreateS3TtlBatchKeysInput,
  type CreateS3TtlInput,
  type CreateS3TtlPrefixInput,
  type DeleteS3TtlByKeysInput,
  type ExtendS3TtlExpirationInput,
  type FindExpiredS3TtlInput,
  type FindPendingS3TtlKeysInput,
  type MarkS3TtlMultipartInput,
  type S3MultipartFinalizeStatus,
  type S3MultipartUploadKeyInput,
  type S3TtlDomainDTO,
  type S3TtlExpiredBatchResult,
  type S3TtlExpiredCursor,
  type S3TtlIdParams,
  type S3TtlKeyInput,
  type S3TtlRepository
} from '../repo.type';
import { s3TtlMongoCollection, type S3TtlMongoDoc } from './schema';

const S3_TTL_PROJECTION = {
  _id: 1,
  bucketName: 1,
  minioKey: 1,
  keys: 1,
  prefixKey: 1,
  expiredTime: 1,
  multipart: 1
} as const;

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

  async createBatchKeys({
    tx,
    ...input
  }: CreateS3TtlBatchKeysInput & { tx?: DbSession }): Promise<S3TtlDomainDTO[]> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateS3TtlBatchKeysInputSchema.parse(input);
    const keys = dedupeNonEmptyStrings(parsed.keys);
    if (keys.length === 0) {
      return [];
    }

    const docs: Array<{ bucketName: string; keys: string[]; expiredTime: Date }> = [];
    for (let i = 0; i < keys.length; i += S3_TTL_BATCH_KEYS_CHUNK_SIZE) {
      docs.push({
        bucketName: parsed.bucketName,
        keys: keys.slice(i, i + S3_TTL_BATCH_KEYS_CHUNK_SIZE),
        expiredTime: parsed.expiredTime
      });
    }

    const inserted = await this.model.insertMany(docs, {
      ...txOpts,
      ordered: true
    });
    return this.parseList(inserted.map((row) => row.toObject()));
  }

  async createPrefix({
    tx,
    ...input
  }: CreateS3TtlPrefixInput & { tx?: DbSession }): Promise<S3TtlDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateS3TtlPrefixInputSchema.parse(input);
    return this.createOne({
      doc: {
        bucketName: parsed.bucketName,
        prefixKey: parsed.prefixKey,
        expiredTime: parsed.expiredTime
      },
      txOpts
    });
  }

  async extendExpirationUpsert({
    tx,
    ...input
  }: ExtendS3TtlExpirationInput & { tx?: DbSession }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = ExtendS3TtlExpirationInputSchema.parse(input);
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

  async expireNowUpsert({
    tx,
    ...input
  }: ExtendS3TtlExpirationInput & { tx?: DbSession }): Promise<S3TtlDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = ExtendS3TtlExpirationInputSchema.parse(input);
    const updated = await this.model
      .findOneAndUpdate(
        {
          bucketName: parsed.bucketName,
          minioKey: parsed.minioKey,
          multipart: { $exists: false }
        },
        {
          $min: { expiredTime: parsed.expiredTime }
        },
        {
          ...txOpts,
          upsert: true,
          returnDocument: 'after',
          projection: S3_TTL_PROJECTION
        }
      )
      .lean();
    return this.parseRow(updated);
  }

  async markMultipartUploadById({
    tx,
    ...input
  }: MarkS3TtlMultipartInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkS3TtlMultipartInputSchema.parse(input);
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

  async clearMultipartMarkerById({ id, tx }: S3TtlIdParams): Promise<boolean> {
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
  }: S3MultipartUploadKeyInput & { tx?: DbSession }): Promise<S3MultipartFinalizeStatus> {
    const txOpts = this.txOpts(tx);
    const parsed = S3MultipartUploadKeyInputSchema.parse(input);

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
  }: FindExpiredS3TtlInput & { tx?: DbSession } = {}): Promise<S3TtlExpiredBatchResult> {
    const readOpts = this.readOpts({ tx });
    const parsed = FindExpiredS3TtlInputSchema.parse(input);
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
  }: FindPendingS3TtlKeysInput & { tx?: DbSession }): Promise<string[]> {
    const readOpts = this.readOpts({ tx });
    const parsed = FindPendingS3TtlKeysInputSchema.parse(input);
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

  async deleteById({ id, tx }: S3TtlIdParams): Promise<number> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (!oid) {
      return 0;
    }
    return this.deleteOneCount({ _id: oid }, txOpts);
  }

  async deleteByKey({ tx, ...input }: S3TtlKeyInput & { tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = S3TtlKeyInputSchema.parse(input);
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
  }: DeleteS3TtlByKeysInput & { tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = DeleteS3TtlByKeysInputSchema.parse(input);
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
  }: S3MultipartUploadKeyInput & { tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = S3MultipartUploadKeyInputSchema.parse(input);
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
