import { sql, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { DbError } from '../../../errors';
import { OceanBaseRepositoryBase, parseOceanBaseJsonColumn } from '../../../oceanbase/base';
import { clampQueryLimit, dedupeNonEmptyStrings } from '../../../parse';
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
  S3TtlExpiredCursorSchema,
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
import { S3TtlTableName, type S3TtlDatabase, type S3TtlOceanBaseRow } from './table';

/** S3Ttl 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseS3TtlRepository
  extends OceanBaseRepositoryBase<S3TtlDatabase, typeof S3TtlTableName, typeof S3TtlDomainSchema>
  implements S3TtlRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: S3TtlTableName,
      readSchema: S3TtlDomainSchema,
      runtime
    });
  }

  private mapRow(row: Selectable<S3TtlOceanBaseRow>) {
    const parsedKeys = row.keys_json !== null ? parseOceanBaseJsonColumn(row.keys_json) : undefined;
    const parsedMultipart =
      row.multipart_json !== null ? parseOceanBaseJsonColumn(row.multipart_json) : undefined;
    const multipart = (() => {
      if (parsedMultipart !== undefined) {
        if (isPlainRecord(parsedMultipart)) {
          return {
            ...parsedMultipart,
            ...(row.multipart_upload_id !== null ? { uploadId: row.multipart_upload_id } : {})
          };
        }
        return parsedMultipart;
      }
      if (row.multipart_upload_id !== null) {
        return { uploadId: row.multipart_upload_id };
      }
      return undefined;
    })();

    return {
      _id: row._id,
      bucketName: row.bucket_name,
      minioKey: row.minio_key,
      keys: parsedKeys,
      prefixKey: row.prefix_key,
      expiredTime: row.expired_time,
      multipart
    };
  }

  async create({ tx, ...input }: CreateS3TtlInput & { tx?: DbSession }): Promise<S3TtlDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateS3TtlInputSchema.parse(input);
    const id = createEntityId();

    await this.withUniqueConflict(() =>
      executor
        .insertInto(S3TtlTableName)
        .values({
          _id: id,
          bucket_name: parsed.bucketName,
          minio_key: parsed.minioKey,
          keys_json: null,
          prefix_key: null,
          expired_time: parsed.expiredTime,
          multipart_upload_id: parsed.multipart?.uploadId ?? null,
          multipart_json: parsed.multipart !== undefined ? JSON.stringify(parsed.multipart) : null,
          deleting: 0
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      bucketName: parsed.bucketName,
      minioKey: parsed.minioKey,
      expiredTime: parsed.expiredTime,
      ...(parsed.multipart !== undefined ? { multipart: parsed.multipart } : {})
    });
  }

  async createBatchKeys({
    tx,
    ...input
  }: CreateS3TtlBatchKeysInput & { tx?: DbSession }): Promise<S3TtlDomainDTO[]> {
    const executor = this.db(tx);
    const parsed = CreateS3TtlBatchKeysInputSchema.parse(input);
    const keys = dedupeNonEmptyStrings(parsed.keys);
    if (keys.length === 0) {
      return [];
    }

    const entries: Array<{
      id: string;
      bucketName: string;
      keys: string[];
      expiredTime: Date;
    }> = [];
    for (let i = 0; i < keys.length; i += S3_TTL_BATCH_KEYS_CHUNK_SIZE) {
      entries.push({
        id: createEntityId(),
        bucketName: parsed.bucketName,
        keys: keys.slice(i, i + S3_TTL_BATCH_KEYS_CHUNK_SIZE),
        expiredTime: parsed.expiredTime
      });
    }

    for (const chunk of this.chunkBatch(entries)) {
      await this.withUniqueConflict(() =>
        executor
          .insertInto(S3TtlTableName)
          .values(
            chunk.map((entry) => ({
              _id: entry.id,
              bucket_name: entry.bucketName,
              minio_key: null,
              keys_json: JSON.stringify(entry.keys),
              prefix_key: null,
              expired_time: entry.expiredTime,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }))
          )
          .execute()
      );
    }

    return entries.map((entry) =>
      this.parseRow({
        _id: entry.id,
        bucketName: entry.bucketName,
        keys: entry.keys,
        expiredTime: entry.expiredTime
      })
    );
  }

  async createPrefix({
    tx,
    ...input
  }: CreateS3TtlPrefixInput & { tx?: DbSession }): Promise<S3TtlDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateS3TtlPrefixInputSchema.parse(input);
    const id = createEntityId();

    await this.withUniqueConflict(() =>
      executor
        .insertInto(S3TtlTableName)
        .values({
          _id: id,
          bucket_name: parsed.bucketName,
          minio_key: null,
          keys_json: null,
          prefix_key: parsed.prefixKey,
          expired_time: parsed.expiredTime,
          multipart_upload_id: null,
          multipart_json: null,
          deleting: 0
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      bucketName: parsed.bucketName,
      prefixKey: parsed.prefixKey,
      expiredTime: parsed.expiredTime
    });
  }

  async createPrefixes({
    tx,
    ...input
  }: CreateS3TtlPrefixesInput & { tx?: DbSession }): Promise<S3TtlDomainDTO[]> {
    const executor = this.db(tx);
    const parsed = CreateS3TtlPrefixesInputSchema.parse(input);
    const prefixKeys = dedupeNonEmptyStrings(parsed.prefixKeys);
    if (prefixKeys.length === 0) {
      return [];
    }

    const entries = prefixKeys.map((prefixKey) => ({
      id: createEntityId(),
      bucketName: parsed.bucketName,
      prefixKey,
      expiredTime: parsed.expiredTime
    }));

    for (const chunk of this.chunkBatch(entries)) {
      await this.withUniqueConflict(() =>
        executor
          .insertInto(S3TtlTableName)
          .values(
            chunk.map((entry) => ({
              _id: entry.id,
              bucket_name: entry.bucketName,
              minio_key: null,
              keys_json: null,
              prefix_key: entry.prefixKey,
              expired_time: entry.expiredTime,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }))
          )
          .execute()
      );
    }

    return entries.map((entry) =>
      this.parseRow({
        _id: entry.id,
        bucketName: entry.bucketName,
        prefixKey: entry.prefixKey,
        expiredTime: entry.expiredTime
      })
    );
  }

  async extendExpirationUpsert({
    tx,
    ...input
  }: ExtendS3TtlExpirationInput & { tx?: DbSession }): Promise<void> {
    const executor = this.db(tx);
    const parsed = ExtendS3TtlExpirationInputSchema.parse(input);

    // 仅更新同 key 的普通对象 TTL（排除带分片标记记录），按 _id 升序稳定命中首行并单调取 GREATEST 延长到期时间。
    const updateRes = await executor
      .updateTable(S3TtlTableName)
      .set({
        expired_time: sql<Date>`GREATEST(\`expired_time\`, ${parsed.expiredTime})`
      })
      .where('bucket_name', '=', parsed.bucketName)
      .where('minio_key', '=', parsed.minioKey)
      .where('multipart_upload_id', 'is', null)
      .where('multipart_json', 'is', null)
      .orderBy('_id', 'asc')
      .limit(1)
      .executeTakeFirst();

    if (Number(updateRes.numUpdatedRows ?? 0n) === 0) {
      await this.withUniqueConflict(() =>
        executor
          .insertInto(S3TtlTableName)
          .values({
            _id: createEntityId(),
            bucket_name: parsed.bucketName,
            minio_key: parsed.minioKey,
            keys_json: null,
            prefix_key: null,
            expired_time: parsed.expiredTime,
            multipart_upload_id: null,
            multipart_json: null,
            deleting: 0
          })
          .execute()
      );
    }
  }

  async expireNowUpsert({
    tx,
    ...input
  }: ExtendS3TtlExpirationInput & { tx?: DbSession }): Promise<S3TtlDomainDTO> {
    // 首行先校验传入 tx 与当前 runtime 方言/数据源一致性，再校验业务输入。
    const writeTx = this.prepareWriteTx(tx);
    const parsed = ExtendS3TtlExpirationInputSchema.parse(input);
    // 复用基类 prepareWriteTx 统一校验外部 tx 或按当前活跃 Runtime 开启隐式事务；
    // 同一事务内先用阻塞 FOR UPDATE 锁定首个普通对象 TTL 再按 _id 精确更新与回读，
    // 避免与并发 deleteByKey 升格清理交错时因中间行消失误补插幽灵 TTL 或同键多行下返回错行。
    return writeTx.run(async (executor, activeTx) => {
      const locked = await this.selectForUpdate({
        tx: activeTx,
        limit: 1,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(S3TtlTableName)
            .selectAll()
            .where('bucket_name', '=', parsed.bucketName)
            .where('minio_key', '=', parsed.minioKey)
            .where('multipart_upload_id', 'is', null)
            .where('multipart_json', 'is', null)
            .orderBy('_id', 'asc')
      });

      const existing = locked[0];
      if (existing !== undefined) {
        await executor
          .updateTable(S3TtlTableName)
          .set({
            expired_time: sql<Date>`LEAST(\`expired_time\`, ${parsed.expiredTime})`
          })
          .where('_id', '=', existing._id)
          .executeTakeFirst();

        const reloaded = await executor
          .selectFrom(S3TtlTableName)
          .selectAll()
          .where('_id', '=', existing._id)
          .executeTakeFirst();
        if (reloaded === undefined) {
          throw new DbError({
            code: 'DB_OPERATION_FAILED',
            message: `Locked "${this.tableName}" row "${existing._id}" disappeared before reload in expireNowUpsert`
          });
        }
        return this.parseRow(this.mapRow(reloaded));
      }

      const id = createEntityId();
      await this.withUniqueConflict(() =>
        executor
          .insertInto(S3TtlTableName)
          .values({
            _id: id,
            bucket_name: parsed.bucketName,
            minio_key: parsed.minioKey,
            keys_json: null,
            prefix_key: null,
            expired_time: parsed.expiredTime,
            multipart_upload_id: null,
            multipart_json: null,
            deleting: 0
          })
          .execute()
      );

      return this.parseRow({
        _id: id,
        bucketName: parsed.bucketName,
        minioKey: parsed.minioKey,
        expiredTime: parsed.expiredTime
      });
    });
  }

  async finalizeMultipartUpload({
    tx,
    ...input
  }: S3MultipartUploadKeyInput & { tx?: DbSession }): Promise<S3MultipartFinalizeStatus> {
    const executor = this.db(tx);
    const parsed = S3MultipartUploadKeyInputSchema.parse(input);

    const unsetRes = await executor
      .updateTable(S3TtlTableName)
      .set({
        multipart_upload_id: null,
        multipart_json: null
      })
      .where('bucket_name', '=', parsed.bucketName)
      .where('minio_key', '=', parsed.minioKey)
      .where('multipart_upload_id', '=', parsed.uploadId)
      .limit(1)
      .executeTakeFirst();

    if (Number(unsetRes.numUpdatedRows ?? 0n) === 1) {
      return 'finalized';
    }

    const stillPending = await executor
      .selectFrom(S3TtlTableName)
      .select('_id')
      .where('bucket_name', '=', parsed.bucketName)
      .where('minio_key', '=', parsed.minioKey)
      .where('multipart_upload_id', '=', parsed.uploadId)
      .limit(1)
      .executeTakeFirst();
    if (stillPending !== undefined) {
      return 'pending_multipart';
    }

    const alreadyFinalized = await executor
      .selectFrom(S3TtlTableName)
      .select('_id')
      .where('bucket_name', '=', parsed.bucketName)
      .where('minio_key', '=', parsed.minioKey)
      .where('multipart_upload_id', 'is', null)
      .where('multipart_json', 'is', null)
      .limit(1)
      .executeTakeFirst();
    if (alreadyFinalized !== undefined) {
      return 'already_finalized';
    }

    return 'not_found';
  }

  async findExpired({
    tx,
    ...input
  }: FindExpiredS3TtlInput & { tx?: DbSession } = {}): Promise<S3TtlExpiredBatchResult> {
    const executor = this.readDb({ tx });
    const parsed = FindExpiredS3TtlInputSchema.parse(input);
    const serverTime = parsed.before ?? (await this.getServerTime(tx));
    const safeLimit = clampQueryLimit(parsed.limit, {
      defaultLimit: 500,
      maxLimit: 1000
    });

    const cursor = parsed.cursor;
    const rawRows = await executor
      .selectFrom(S3TtlTableName)
      .selectAll()
      .where('expired_time', '<=', serverTime)
      .$if(cursor !== undefined, (qb) =>
        cursor !== undefined
          ? qb
              .where('expired_time', '>=', cursor.expiredTime)
              .where((eb) =>
                eb.or([
                  eb('expired_time', '>', cursor.expiredTime),
                  eb.and([eb('expired_time', '=', cursor.expiredTime), eb('_id', '>', cursor.id)])
                ])
              )
          : qb
      )
      .orderBy('expired_time', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const hasMore = rawRows.length > safeLimit;
    const pageRawRows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;

    let nextCursor: S3TtlExpiredBatchResult['nextCursor'];
    if (hasMore && pageRawRows.length > 0) {
      const tailRaw = pageRawRows[pageRawRows.length - 1];
      if (tailRaw !== undefined) {
        const parsedCursor = S3TtlExpiredCursorSchema.safeParse({
          expiredTime: tailRaw.expired_time,
          id: tailRaw._id
        });
        if (parsedCursor.success) {
          nextCursor = parsedCursor.data;
        }
      }
    }

    return {
      items: this.parseList(pageRawRows.map((row) => this.mapRow(row))),
      serverTime,
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async findPendingKeys({
    tx,
    ...input
  }: FindPendingS3TtlKeysInput & { tx?: DbSession }): Promise<string[]> {
    const executor = this.readDb({ tx });
    const parsed = FindPendingS3TtlKeysInputSchema.parse(input);
    const keys = dedupeNonEmptyStrings(parsed.keys);
    if (keys.length === 0) {
      return [];
    }

    const foundKeys: string[] = [];
    for (const chunk of this.chunkBatch(keys)) {
      const rows = await executor
        .selectFrom(S3TtlTableName)
        .select('minio_key')
        .where('bucket_name', '=', parsed.bucketName)
        .where('minio_key', 'in', chunk)
        .execute();
      for (const row of rows) {
        if (row.minio_key !== null) {
          foundKeys.push(row.minio_key);
        }
      }
    }

    return dedupeNonEmptyStrings(foundKeys);
  }

  async findKeysByPrefix({
    tx,
    ...input
  }: FindS3TtlKeysByPrefixInput & { tx?: DbSession }): Promise<S3TtlKeysByPrefixPage> {
    const executor = this.readDb({ tx });
    const parsed = FindS3TtlKeysByPrefixInputSchema.parse(input);
    const limit = parsed.limit ?? S3_TTL_BATCH_KEYS_CHUNK_SIZE;
    const prefixes = Array.isArray(parsed.prefix) ? parsed.prefix : [parsed.prefix];
    const afterKey = parsed.afterKey;
    const after = afterKey !== undefined ? Buffer.from(afterKey) : undefined;
    // prefix 以 '/'（0x2F）结尾，替换为下一字节 '0'（0x30）构造精确闭开区间；
    // 按 UTF-8 字节序（与 Mongo BSON 及 OceanBase utf8mb4_bin 一致）裁剪各区间，避免全局 > afterKey 干扰范围索引。
    const ranges = prefixes.flatMap(
      (prefix): Array<{ lowerOp: '>' | '>='; lowerValue: string; upper: string }> => {
        const upper = `${prefix.slice(0, -1)}0`;
        if (after !== undefined && after.compare(Buffer.from(upper)) >= 0) {
          return [];
        }
        if (
          after !== undefined &&
          afterKey !== undefined &&
          after.compare(Buffer.from(prefix)) >= 0
        ) {
          return [{ lowerOp: '>', lowerValue: afterKey, upper }];
        }
        return [{ lowerOp: '>=', lowerValue: prefix, upper }];
      }
    );
    if (ranges.length === 0) {
      return { keys: [] };
    }

    const rawRows = await executor
      .selectFrom(S3TtlTableName)
      .select('minio_key')
      .where('bucket_name', '=', parsed.bucketName)
      .where((eb) =>
        eb.or(
          ranges.map((range) =>
            eb.and([
              eb('minio_key', range.lowerOp, range.lowerValue),
              eb('minio_key', '<', range.upper)
            ])
          )
        )
      )
      .orderBy('minio_key', 'asc')
      .limit(limit + 1)
      .execute();

    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const nextAfterKey = hasMore
      ? (pageRows[pageRows.length - 1]?.minio_key ?? undefined)
      : undefined;

    const pageKeys: string[] = [];
    for (const row of pageRows) {
      if (row.minio_key !== null) {
        pageKeys.push(row.minio_key);
      }
    }

    return {
      keys: dedupeNonEmptyStrings(pageKeys),
      ...(nextAfterKey !== undefined ? { nextAfterKey } : {})
    };
  }

  async claimForDeletion({ id, tx }: S3TtlIdParams): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(S3TtlTableName)
      .set({ deleting: 1 })
      .where('_id', '=', normalizedId)
      .where('multipart_upload_id', 'is', null)
      .where('multipart_json', 'is', null)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async deleteById({ id, tx }: S3TtlIdParams): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(S3TtlTableName)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();
    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteByKey({ tx, ...input }: S3TtlKeyInput & { tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const parsed = S3TtlKeyInputSchema.parse(input);

    const deleteRes = await executor
      .deleteFrom(S3TtlTableName)
      .where('bucket_name', '=', parsed.bucketName)
      .where('minio_key', '=', parsed.minioKey)
      .where('multipart_upload_id', 'is', null)
      .where('multipart_json', 'is', null)
      .where('deleting', '=', 0)
      .limit(1)
      .executeTakeFirst();
    const deletedCount = Number(deleteRes.numDeletedRows ?? 0n);

    const claimed = await executor
      .selectFrom(S3TtlTableName)
      .select('_id')
      .where('bucket_name', '=', parsed.bucketName)
      .where('minio_key', '=', parsed.minioKey)
      .where('multipart_upload_id', 'is', null)
      .where('multipart_json', 'is', null)
      .where('deleting', '=', 1)
      .limit(1)
      .executeTakeFirst();
    if (claimed !== undefined) {
      throw new S3TtlClaimedForDeletionError(parsed.bucketName, [parsed.minioKey]);
    }

    return deletedCount;
  }

  async deleteByKeys({
    tx,
    ...input
  }: DeleteS3TtlByKeysInput & { tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const parsed = DeleteS3TtlByKeysInputSchema.parse(input);
    const keys = dedupeNonEmptyStrings(parsed.minioKeys);
    if (keys.length === 0) {
      return 0;
    }

    let deletedCount = 0;
    for (const chunk of this.chunkBatch(keys)) {
      const res = await executor
        .deleteFrom(S3TtlTableName)
        .where('bucket_name', '=', parsed.bucketName)
        .where('minio_key', 'in', chunk)
        .where('multipart_upload_id', 'is', null)
        .where('multipart_json', 'is', null)
        .where('deleting', '=', 0)
        .executeTakeFirst();
      deletedCount += Number(res.numDeletedRows ?? 0n);
    }

    const claimedKeys: string[] = [];
    for (const chunk of this.chunkBatch(keys)) {
      const rows = await executor
        .selectFrom(S3TtlTableName)
        .select('minio_key')
        .where('bucket_name', '=', parsed.bucketName)
        .where('minio_key', 'in', chunk)
        .where('multipart_upload_id', 'is', null)
        .where('multipart_json', 'is', null)
        .where('deleting', '=', 1)
        .execute();
      for (const row of rows) {
        if (row.minio_key !== null) {
          claimedKeys.push(row.minio_key);
        }
      }
    }

    if (claimedKeys.length > 0) {
      throw new S3TtlClaimedForDeletionError(parsed.bucketName, dedupeNonEmptyStrings(claimedKeys));
    }

    return deletedCount;
  }

  async deleteMultipartUpload({
    tx,
    ...input
  }: S3MultipartUploadKeyInput & { tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const parsed = S3MultipartUploadKeyInputSchema.parse(input);

    const res = await executor
      .deleteFrom(S3TtlTableName)
      .where('bucket_name', '=', parsed.bucketName)
      .where('minio_key', '=', parsed.minioKey)
      .where('multipart_upload_id', '=', parsed.uploadId)
      .limit(1)
      .executeTakeFirst();
    return Number(res.numDeletedRows ?? 0n);
  }
}
