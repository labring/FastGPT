import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { applyKeysetCursor } from '../../../mongo/query';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateS3TtlBatchKeysInputSchema,
  CreateS3TtlInputSchema,
  CreateS3TtlPrefixesInputSchema,
  CreateS3TtlPrefixInputSchema,
  DeleteS3TtlByKeysInputSchema,
  ExtendS3TtlExpirationInputSchema,
  FindExpiredS3TtlInputSchema,
  FindPendingS3TtlKeysInputSchema,
  FindS3TtlKeysByPrefixInputSchema,
  S3_TTL_BATCH_KEYS_CHUNK_SIZE,
  S3MultipartUploadKeyInputSchema,
  S3TtlClaimedForDeletionError,
  S3TtlDomainSchema,
  S3TtlKeyInputSchema,
  type CreateS3TtlBatchKeysInput,
  type CreateS3TtlInput,
  type CreateS3TtlPrefixesInput,
  type CreateS3TtlPrefixInput,
  type DeleteS3TtlByKeysInput,
  type ExtendS3TtlExpirationInput,
  type FindExpiredS3TtlInput,
  type FindPendingS3TtlKeysInput,
  type FindS3TtlKeysByPrefixInput,
  type S3MultipartFinalizeStatus,
  type S3MultipartUploadKeyInput,
  type S3TtlDomainDTO,
  type S3TtlExpiredBatchResult,
  type S3TtlIdParams,
  type S3TtlKeyInput,
  type S3TtlKeysByPrefixPage,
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

const S3_TTL_PENDING_KEY_SCHEMA = z.object({
  minioKey: z.string()
});

const S3_TTL_EXPIRED_CURSOR_FROM_DOC_SCHEMA = z
  .object({
    _id: EntityIdSchema,
    expiredTime: PersistedDateSchema
  })
  .transform((doc) => ({
    expiredTime: doc.expiredTime,
    id: doc._id
  }));

/** 普通对象 TTL 条件：同时匹配字段缺失与历史显式 `multipart: null`，并排除带分片标记的 Abort TTL。 */
const buildNonMultipartTtlFilter = () => ({
  $or: [{ multipart: { $exists: false } }, { multipart: null }]
});

/** 可被业务转正（removeS3TTL）删除的普通对象 TTL 条件：排除分片记录与已被回收流程原子认领的记录。 */
const buildPromotableTtlFilter = () => ({
  ...buildNonMultipartTtlFilter(),
  deleting: { $ne: true }
});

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

    return this.insertChunked({ docs, txOpts });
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

  async createPrefixes({
    tx,
    ...input
  }: CreateS3TtlPrefixesInput & { tx?: DbSession }): Promise<S3TtlDomainDTO[]> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateS3TtlPrefixesInputSchema.parse(input);
    const prefixKeys = dedupeNonEmptyStrings(parsed.prefixKeys);
    if (prefixKeys.length === 0) {
      return [];
    }

    const docs = prefixKeys.map((prefixKey) => ({
      bucketName: parsed.bucketName,
      prefixKey,
      expiredTime: parsed.expiredTime
    }));

    return this.insertChunked({ docs, txOpts });
  }

  async extendExpirationUpsert({
    tx,
    ...input
  }: ExtendS3TtlExpirationInput & { tx?: DbSession }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = ExtendS3TtlExpirationInputSchema.parse(input);
    // 仅作用于非分片对象 TTL（兼容字段缺失与历史显式 null），避免与同 key 残留的分片 Abort TTL 互相干扰。
    await this.model.updateOne(
      {
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey,
        ...buildNonMultipartTtlFilter()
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
          ...buildNonMultipartTtlFilter()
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
          ...buildNonMultipartTtlFilter()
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

    const page = await this.findKeysetPage({
      filter,
      projection: S3_TTL_PROJECTION,
      sort: { expiredTime: 1, _id: 1 },
      limit: parsed.limit,
      defaultLimit: 500,
      maxLimit: 1000,
      cursorSchema: S3_TTL_EXPIRED_CURSOR_FROM_DOC_SCHEMA,
      readOpts
    });

    return {
      items: page.items,
      serverTime,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {})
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

    const rows = await this.findManyByInChunks({
      values: keys,
      buildFilter: (minioKeyFilter) => ({
        bucketName: parsed.bucketName,
        minioKey: minioKeyFilter
      }),
      projection: { _id: 0, minioKey: 1 },
      readSchema: S3_TTL_PENDING_KEY_SCHEMA,
      readOpts
    });

    return dedupeNonEmptyStrings(rows.map((row) => row.minioKey));
  }

  async findKeysByPrefix({
    tx,
    ...input
  }: FindS3TtlKeysByPrefixInput & { tx?: DbSession }): Promise<S3TtlKeysByPrefixPage> {
    const readOpts = this.readOpts({ tx });
    const parsed = FindS3TtlKeysByPrefixInputSchema.parse(input);
    const limit = parsed.limit ?? S3_TTL_BATCH_KEYS_CHUNK_SIZE;
    // prefix 以 '/' 结尾，替换为下一码点 '0' 形成精确区间。多个会话合并查询，
    // 由 Mongo 按索引的字符串顺序统一翻页，避免每个会话单独往返。
    const prefixes = Array.isArray(parsed.prefix) ? parsed.prefix : [parsed.prefix];
    // 直接裁剪区间，避免单独的全局 $gt 与前缀范围竞争索引而引发回表。
    const after = parsed.afterKey && Buffer.from(parsed.afterKey);
    const ranges = prefixes.flatMap((prefix) => {
      const upper = `${prefix.slice(0, -1)}0`;
      if (after && after.compare(Buffer.from(upper)) >= 0) return [];
      const lower =
        after && after.compare(Buffer.from(prefix)) >= 0
          ? { $gt: parsed.afterKey }
          : { $gte: prefix };
      return [{ minioKey: { ...lower, $lt: upper } }];
    });
    if (!ranges.length) return { keys: [] };
    const rawRows = await this.model
      .find(
        {
          bucketName: parsed.bucketName,
          $or: ranges
        },
        { _id: 0, minioKey: 1 },
        readOpts
      )
      .sort({ minioKey: 1 })
      .limit(limit + 1)
      .lean();

    const parsedRows = rawRows.map((row) => S3_TTL_PENDING_KEY_SCHEMA.parse(row));
    const hasMore = parsedRows.length > limit;
    const pageRows = hasMore ? parsedRows.slice(0, limit) : parsedRows;
    const nextAfterKey = hasMore ? pageRows[pageRows.length - 1]?.minioKey : undefined;

    return {
      keys: dedupeNonEmptyStrings(pageRows.map((row) => row.minioKey)),
      ...(nextAfterKey !== undefined ? { nextAfterKey } : {})
    };
  }

  async claimForDeletion({ id, tx }: S3TtlIdParams): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (!oid) {
      return false;
    }
    // 原子标记 deleting: true 抢占回收权，与业务转正（deleteByKey/deleteByKeys 的 deleting: { $ne: true }）严格互斥；
    // 仅匹配仍存在的非分片记录，投递队列失败时文档保留且维持 deleting: true，下次 Cron 可幂等重试。
    const res = await this.model.updateOne(
      {
        _id: oid,
        ...buildNonMultipartTtlFilter()
      },
      { $set: { deleting: true } },
      txOpts
    );
    return res.matchedCount === 1;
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
    // 严格限定未进入删除认领的非分片对象 TTL（兼容缺失与显式 null），防止误选分片 Abort TTL 或已进入回收队列的对象。
    const deletedCount = await this.deleteOneCount(
      {
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey,
        ...buildPromotableTtlFilter()
      },
      txOpts
    );
    // 区分“本来就是永久文件（返回 0 幂等复用）”与“已被 Cron 认领待删除（deleting: true）”：后者必须抛错中止业务事务。
    const claimed = await this.model
      .findOne(
        {
          bucketName: parsed.bucketName,
          minioKey: parsed.minioKey,
          ...buildNonMultipartTtlFilter(),
          deleting: true
        },
        { _id: 1 },
        txOpts
      )
      .lean();
    if (claimed) {
      throw new S3TtlClaimedForDeletionError(parsed.bucketName, [parsed.minioKey]);
    }
    return deletedCount;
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
    const deletedCount = await this.deleteManyByInChunks({
      values: keys,
      txOpts,
      buildFilter: (minioKeyFilter) => ({
        bucketName: parsed.bucketName,
        minioKey: minioKeyFilter,
        ...buildPromotableTtlFilter()
      })
    });
    // 若批次中任一 key 已被回收调度器认领（deleting: true），直接抛错中止事务，避免提交注定失效的文件引用；
    // 原本就无 TTL 记录的永久文件不在此列，保持返回 deletedCount 的幂等复用语义。
    const claimedRows = await this.findManyByInChunks({
      values: keys,
      buildFilter: (minioKeyFilter) => ({
        bucketName: parsed.bucketName,
        minioKey: minioKeyFilter,
        ...buildNonMultipartTtlFilter(),
        deleting: true
      }),
      projection: { _id: 0, minioKey: 1 },
      readSchema: S3_TTL_PENDING_KEY_SCHEMA,
      readOpts: this.readOpts({ tx })
    });
    if (claimedRows.length > 0) {
      throw new S3TtlClaimedForDeletionError(
        parsed.bucketName,
        dedupeNonEmptyStrings(claimedRows.map((row) => row.minioKey))
      );
    }
    return deletedCount;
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
