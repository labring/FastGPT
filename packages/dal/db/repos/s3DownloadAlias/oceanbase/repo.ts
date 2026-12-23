import { sql, type Kysely } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbError, DbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateS3DownloadAliasWriteSchema,
  DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
  S3DownloadAliasDomainReadSchema,
  TouchS3DownloadAliasLeaseSchema,
  type CreateS3DownloadAliasWriteInput,
  type S3DownloadAliasDomainDTO,
  type S3DownloadAliasLookupBatchResult,
  type S3DownloadAliasRepository,
  type TouchS3DownloadAliasLeaseInput
} from '../repo.type';
import {
  S3DownloadAliasTableName,
  type S3DownloadAliasDatabase,
  type S3DownloadAliasOceanBaseRow
} from './table';

type PreparedCreateItem = {
  id: string;
  aliasId: string;
  aliasKey: string;
  bucketName: string;
  objectKey: string;
  filename?: string;
  responseContentType?: string;
  createTime: Date;
  updateTime: Date;
  lastIssuedAt: Date;
  purgeAt: Date;
  disabledAt?: Date;
};

const MAX_OCEANBASE_DELETE_BATCH_LIMIT = 10_000;

/** S3DownloadAlias 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseS3DownloadAliasRepository
  extends OceanBaseRepositoryBase<
    S3DownloadAliasDatabase,
    typeof S3DownloadAliasTableName,
    typeof S3DownloadAliasDomainReadSchema
  >
  implements S3DownloadAliasRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: S3DownloadAliasTableName,
      readSchema: S3DownloadAliasDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: {
    [K in keyof S3DownloadAliasOceanBaseRow]: S3DownloadAliasOceanBaseRow[K] | null;
  }) {
    return {
      _id: row._id,
      aliasId: row.alias_id,
      aliasKey: row.alias_key,
      bucketName: row.bucket_name,
      objectKey: row.object_key,
      filename: row.filename,
      responseContentType: row.response_content_type,
      createTime: row.create_time,
      updateTime: row.update_time,
      lastIssuedAt: row.last_issued_at,
      purgeAt: row.purge_at,
      disabledAt: row.disabled_at
    };
  }

  private prepareCreateItems(
    items: readonly CreateS3DownloadAliasWriteInput[]
  ): PreparedCreateItem[] {
    const prepared = items.map((item) => {
      const parsed = CreateS3DownloadAliasWriteSchema.parse(item);
      return {
        id: createEntityId(),
        aliasId: parsed.aliasId,
        aliasKey: parsed.aliasKey,
        bucketName: parsed.bucketName,
        objectKey: parsed.objectKey,
        ...(parsed.filename !== undefined ? { filename: parsed.filename } : {}),
        ...(parsed.responseContentType !== undefined
          ? { responseContentType: parsed.responseContentType }
          : {}),
        createTime: parsed.createTime ?? parsed.lastIssuedAt,
        updateTime: parsed.updateTime ?? parsed.lastIssuedAt,
        lastIssuedAt: parsed.lastIssuedAt,
        purgeAt: parsed.purgeAt,
        ...(parsed.disabledAt !== undefined ? { disabledAt: parsed.disabledAt } : {})
      };
    });

    if (prepared.length > 1) {
      const seenAliasIds = new Set<string>();
      const seenAliasKeys = new Set<string>();
      for (const entry of prepared) {
        if (seenAliasIds.has(entry.aliasId) || seenAliasKeys.has(entry.aliasKey)) {
          throw new DbUniqueConflictError({ table: this.tableName });
        }
        seenAliasIds.add(entry.aliasId);
        seenAliasKeys.add(entry.aliasKey);
      }
    }

    return prepared;
  }

  private async preemptExpiredRow({
    executor,
    entry
  }: {
    executor: Kysely<S3DownloadAliasDatabase>;
    entry: PreparedCreateItem;
  }): Promise<S3DownloadAliasOceanBaseRow | null> {
    // 抢占过期别名时不覆写不可变 _id，并显式将省略的可选列置 NULL 防止旧元数据与吊销态泄漏；
    // 通过服务端 UTC_TIMESTAMP(3) 判过期，规避会话时区及宿主机时钟偏移。
    const updateRes = await this.withUniqueConflict(() =>
      executor
        .updateTable(S3DownloadAliasTableName)
        .set({
          alias_id: entry.aliasId,
          bucket_name: entry.bucketName,
          object_key: entry.objectKey,
          filename: entry.filename ?? null,
          response_content_type: entry.responseContentType ?? null,
          create_time: entry.createTime,
          update_time: entry.updateTime,
          last_issued_at: entry.lastIssuedAt,
          purge_at: entry.purgeAt,
          disabled_at: entry.disabledAt ?? null
        })
        .where('alias_key', '=', entry.aliasKey)
        .where('purge_at', '<=', sql<Date>`UTC_TIMESTAMP(3)`)
        .executeTakeFirst()
    );

    if (Number(updateRes.numUpdatedRows ?? 0n) !== 1) {
      return null;
    }

    const row = await executor
      .selectFrom(S3DownloadAliasTableName)
      .selectAll()
      .where('alias_key', '=', entry.aliasKey)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      throw new DbError({
        message: `Preempted s3_download_aliases row disappeared before reload (aliasKey=${entry.aliasKey})`,
        code: 'DB_OPERATION_FAILED'
      });
    }
    return row;
  }

  async findByAliasId({
    aliasId,
    tx
  }: {
    aliasId: string;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    const executor = this.readDb({ tx });

    const row = await executor
      .selectFrom(S3DownloadAliasTableName)
      .selectAll()
      .where('alias_id', '=', aliasId)
      .where('purge_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByAliasKeysWithServerTime({
    aliasKeys,
    tx
  }: {
    aliasKeys: string[];
    tx?: DbSession;
  }): Promise<S3DownloadAliasLookupBatchResult> {
    const executor = this.readDb({ tx });
    const uniqueKeys = Array.from(new Set(aliasKeys));
    if (uniqueKeys.length === 0) {
      return {
        items: [],
        serverTime: await this.getServerTime(tx)
      };
    }

    const rawMappedRows: ReturnType<OceanBaseS3DownloadAliasRepository['mapRow']>[] = [];
    let dbNow: Date | undefined;

    for (const chunk of this.chunkBatch(uniqueKeys)) {
      if (dbNow === undefined) {
        // 首片（含全部未命中场景）以单行服务端时钟 CTE 左连接别名表，单次 SQL 往返同步取回同源 serverTime；
        // 后续分片直接复用该 dbNow 基准过滤 purge_at，避免跨分片时钟漂移。
        const rows = await executor
          .with('clock', (db) => db.selectNoFrom(() => sql<Date>`UTC_TIMESTAMP(3)`.as('__db_now')))
          .selectFrom('clock')
          .leftJoin(S3DownloadAliasTableName, (join) =>
            join
              .on(`${S3DownloadAliasTableName}.alias_key`, 'in', chunk)
              .onRef(`${S3DownloadAliasTableName}.purge_at`, '>', 'clock.__db_now')
          )
          .select([
            'clock.__db_now',
            `${S3DownloadAliasTableName}._id`,
            `${S3DownloadAliasTableName}.alias_id`,
            `${S3DownloadAliasTableName}.alias_key`,
            `${S3DownloadAliasTableName}.bucket_name`,
            `${S3DownloadAliasTableName}.object_key`,
            `${S3DownloadAliasTableName}.filename`,
            `${S3DownloadAliasTableName}.response_content_type`,
            `${S3DownloadAliasTableName}.create_time`,
            `${S3DownloadAliasTableName}.update_time`,
            `${S3DownloadAliasTableName}.last_issued_at`,
            `${S3DownloadAliasTableName}.purge_at`,
            `${S3DownloadAliasTableName}.disabled_at`
          ])
          .execute();

        const firstRow = rows[0];
        if (firstRow === undefined) {
          throw new DbError({
            code: 'DB_OPERATION_FAILED',
            message: `Clock CTE query on "${this.tableName}" unexpectedly returned zero rows`
          });
        }
        dbNow = PersistedDateSchema.parse(firstRow.__db_now);

        for (const row of rows) {
          if (row._id !== null) {
            rawMappedRows.push(this.mapRow(row));
          }
        }
        continue;
      }

      const rows = await executor
        .selectFrom(S3DownloadAliasTableName)
        .selectAll()
        .where('alias_key', 'in', chunk)
        .where('purge_at', '>', dbNow)
        .execute();

      for (const row of rows) {
        rawMappedRows.push(this.mapRow(row));
      }
    }

    return {
      items: this.parseList(rawMappedRows),
      serverTime: dbNow ?? (await this.getServerTime(tx))
    };
  }

  async createMany({
    items,
    tx
  }: {
    items: CreateS3DownloadAliasWriteInput[];
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return [];
    }

    const prepared = this.prepareCreateItems(items);
    const resultsByIndex = new Array<unknown>(prepared.length);
    const pendingInsertIndices: number[] = [];
    const inTransaction = tx !== undefined;
    let firstConflictError: DbUniqueConflictError | undefined;

    // 1. 先按数据库服务端 UTC 时钟原子抢占已过期的 alias_key，避免活跃事务先插入触发 1062。
    for (let i = 0; i < prepared.length; i += 1) {
      const entry = prepared[i]!;
      try {
        const preempted = await this.preemptExpiredRow({ executor, entry });
        if (preempted !== null) {
          resultsByIndex[i] = this.mapRow(preempted);
        } else {
          pendingInsertIndices.push(i);
        }
      } catch (error) {
        if (!inTransaction && error instanceof DbUniqueConflictError) {
          firstConflictError ??= error;
          continue;
        }
        throw error;
      }
    }

    // 2. 分片插入剩余未命中过期抢占的新记录：事务内整批原子失败，非事务路径遇到块内唯一冲突时
    // 退化为逐行插入（并重尝一次过期抢占），以 1:1 对齐 Mongo `insertMany({ ordered: false })` 的部分落库语义。
    if (pendingInsertIndices.length > 0) {
      const toInsertRow = (entry: PreparedCreateItem) => ({
        _id: entry.id,
        alias_id: entry.aliasId,
        alias_key: entry.aliasKey,
        bucket_name: entry.bucketName,
        object_key: entry.objectKey,
        filename: entry.filename ?? null,
        response_content_type: entry.responseContentType ?? null,
        create_time: entry.createTime,
        update_time: entry.updateTime,
        last_issued_at: entry.lastIssuedAt,
        purge_at: entry.purgeAt,
        disabled_at: entry.disabledAt ?? null
      });

      const toDomainCandidate = (entry: PreparedCreateItem) => ({
        _id: entry.id,
        aliasId: entry.aliasId,
        aliasKey: entry.aliasKey,
        bucketName: entry.bucketName,
        objectKey: entry.objectKey,
        filename: entry.filename,
        responseContentType: entry.responseContentType,
        createTime: entry.createTime,
        updateTime: entry.updateTime,
        lastIssuedAt: entry.lastIssuedAt,
        purgeAt: entry.purgeAt,
        disabledAt: entry.disabledAt
      });

      for (const chunkIndices of this.chunkBatch(pendingInsertIndices)) {
        const rowsToInsert = chunkIndices.map((index) => toInsertRow(prepared[index]!));
        try {
          await this.withUniqueConflict(() =>
            executor.insertInto(S3DownloadAliasTableName).values(rowsToInsert).execute()
          );
          for (const index of chunkIndices) {
            resultsByIndex[index] = toDomainCandidate(prepared[index]!);
          }
        } catch (error) {
          if (inTransaction || !(error instanceof DbUniqueConflictError)) {
            throw error;
          }

          for (let k = 0; k < chunkIndices.length; k += 1) {
            const index = chunkIndices[k]!;
            const entry = prepared[index]!;
            try {
              await this.withUniqueConflict(() =>
                executor.insertInto(S3DownloadAliasTableName).values([rowsToInsert[k]!]).execute()
              );
              resultsByIndex[index] = toDomainCandidate(entry);
            } catch (itemError) {
              if (!(itemError instanceof DbUniqueConflictError)) {
                throw itemError;
              }
              const preempted = await this.preemptExpiredRow({ executor, entry }).catch(
                (preemptError) => {
                  if (preemptError instanceof DbUniqueConflictError) {
                    return null;
                  }
                  throw preemptError;
                }
              );
              if (preempted !== null) {
                resultsByIndex[index] = this.mapRow(preempted);
              } else {
                firstConflictError ??= itemError;
              }
            }
          }
        }
      }
    }

    if (firstConflictError !== undefined) {
      throw firstConflictError;
    }

    return resultsByIndex.map((doc) => this.parseRow(doc));
  }

  async touchLeases({
    items,
    tx
  }: {
    items: TouchS3DownloadAliasLeaseInput[];
    tx?: DbSession;
  }): Promise<void> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return;
    }

    const parsedItems = items.map((item) => TouchS3DownloadAliasLeaseSchema.parse(item));
    for (const item of parsedItems) {
      await executor
        .updateTable(S3DownloadAliasTableName)
        .set({
          update_time: item.lastIssuedAt,
          last_issued_at: item.lastIssuedAt,
          purge_at: sql<Date>`GREATEST(\`purge_at\`, ${item.purgeAt})`
        })
        .where('alias_id', '=', item.aliasId)
        // 无 TTL 后台清理引擎下未物理清除的已过期别名禁止通过续租复活。
        .where('purge_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
        .executeTakeFirst();
    }
  }

  async disableByAliasId({
    aliasId,
    disabledAt,
    tx
  }: {
    aliasId: string;
    disabledAt: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const parsedDisabledAt = PersistedDateSchema.parse(disabledAt);
    const res = await executor
      .updateTable(S3DownloadAliasTableName)
      .set({
        disabled_at: parsedDisabledAt,
        update_time: parsedDisabledAt
      })
      .where('alias_id', '=', aliasId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async deleteByObjects({
    bucketName,
    objectKeys,
    tx
  }: {
    bucketName: string;
    objectKeys: string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const uniqueObjectKeys = Array.from(new Set(objectKeys));
    if (uniqueObjectKeys.length === 0) {
      return 0;
    }

    let deleted = 0;
    for (const chunk of this.chunkBatch(uniqueObjectKeys)) {
      const res = await executor
        .deleteFrom(S3DownloadAliasTableName)
        .where('bucket_name', '=', bucketName)
        .where('object_key', 'in', chunk)
        .executeTakeFirst();
      deleted += Number(res.numDeletedRows ?? 0n);
    }

    return deleted;
  }

  async deleteExpiredBefore({
    before,
    limit = DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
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
      defaultLimit: DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
      maxLimit: MAX_OCEANBASE_DELETE_BATCH_LIMIT
    });
    const cutoff = validBefore ?? (await this.getServerTime(tx));

    const res = await executor
      .deleteFrom(S3DownloadAliasTableName)
      .where('purge_at', '<=', cutoff)
      .orderBy('purge_at', 'asc')
      .limit(safeLimit)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
