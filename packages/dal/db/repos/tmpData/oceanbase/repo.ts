import { sql, type RawBuilder, type SqlBool } from 'kysely';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbTransactionConflictError } from '../../../errors';
import {
  escapeOceanBaseLikePattern,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlExactOceanBaseStringEq,
  sqlExactOceanBaseStringIn,
  sqlLikeWithEscape,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseUtf8Bin,
  utcTimestampOffsetExpr
} from '../../../oceanbase/base';
import { PersistedDateSchema, clampQueryLimit, dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateTmpDataWriteSchema,
  IncrementTmpDataAttemptsWriteSchema,
  TMP_DATA_DEFAULT_QUERY_LIMIT,
  TMP_DATA_MAX_QUERY_LIMIT,
  TmpDataDataMatchSchema,
  TmpDataReadSchema,
  UpdateTmpDataIfActiveWriteSchema,
  type CreateTmpDataWriteInput,
  type IncrementTmpDataAttemptsWriteInput,
  type TmpDataDTO,
  type TmpDataDataMatch,
  type TmpDataRepository,
  type TmpDataUpdateIfActiveResult,
  type UpdateTmpDataIfActiveWriteInput
} from '../repo.type';
import { TmpDataTableName, type TmpDataDatabase } from './table';

const MAX_UPSERT_ATTEMPTS = 5;
const DATA_ID_UNIQUE_KEY = 'fg_tmp_datas_data_id';

const TmpDataActiveProbeRowSchema = z.object({
  _id: z.unknown(),
  expire_at: PersistedDateSchema
});

const TmpDataDataIdRowSchema = z.object({
  data_id: z.string()
});

type TmpDataSelectedRow = {
  _id: string;
  data_id: string;
  data: unknown;
  data_is_null: number;
  expire_at: Date | null;
};

const serializeTmpData = (data: unknown): RawBuilder<unknown> | null => {
  if (data === undefined) {
    return null;
  }
  const encoded = JSON.stringify(data);
  // 经 Buffer + CONVERT(utf8mb4) AS JSON 写入，防止 mysql2 文本协议在 NO_BACKSLASH_ESCAPES 下翻倍转义触发 ERROR 3140。
  return encoded !== undefined ? sqlOceanBaseJsonLiteral(encoded) : null;
};

const buildJsonMatchConditions = (match?: TmpDataDataMatch): RawBuilder<SqlBool>[] => {
  if (match === undefined) {
    return [];
  }

  const conditions: RawBuilder<SqlBool>[] = [];
  for (const [field, condition] of Object.entries(match)) {
    const jsonPath = `$.${field}`;
    if (condition.op === 'exists') {
      const expected = condition.exists ? 1 : 0;
      conditions.push(
        sql<SqlBool>`COALESCE(JSON_CONTAINS_PATH(\`data\`, 'one', ${jsonPath}), 0) = ${expected}`
      );
    } else if (condition.value === null) {
      conditions.push(
        sql<SqlBool>`(JSON_EXTRACT(\`data\`, ${jsonPath}) IS NULL OR JSON_TYPE(JSON_EXTRACT(\`data\`, ${jsonPath})) = 'NULL')`
      );
    } else {
      const encodedValue = JSON.stringify(condition.value);
      if (encodedValue === undefined) {
        conditions.push(
          sql<SqlBool>`(JSON_EXTRACT(\`data\`, ${jsonPath}) IS NULL OR JSON_TYPE(JSON_EXTRACT(\`data\`, ${jsonPath})) = 'NULL')`
        );
      } else {
        conditions.push(
          sql<SqlBool>`JSON_EXTRACT(\`data\`, ${jsonPath}) = ${sqlOceanBaseJsonLiteral(encodedValue)}`
        );
      }
    }
  }
  return conditions;
};

/** TmpData 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseTmpDataRepository
  extends OceanBaseRepositoryBase<
    TmpDataDatabase,
    typeof TmpDataTableName,
    typeof TmpDataReadSchema
  >
  implements TmpDataRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TmpDataTableName,
      readSchema: TmpDataReadSchema,
      runtime
    });
  }

  private mapRow(row: TmpDataSelectedRow) {
    // 通过 `(data IS NULL)` 区分 SQL NULL（原始 data 为 undefined，省略键）与 JSON 字面量 null（保留 data: null）
    const hasData = Number(row.data_is_null) !== 1;
    return {
      _id: row._id,
      dataId: row.data_id,
      ...(hasData ? { data: parseOceanBaseJsonColumn(row.data) } : {}),
      expireAt: row.expire_at
    };
  }

  private async selectById({
    id,
    executor
  }: {
    id: string;
    executor: ReturnType<OceanBaseTmpDataRepository['db']>;
  }): Promise<TmpDataSelectedRow | undefined> {
    return executor
      .selectFrom(TmpDataTableName)
      .select([
        '_id',
        'data_id',
        // 统一由数据库输出单层 JSON 文本，避免 mysql2 在 jsonStrings: false 下提前解包引发字符串标量被二次 JSON.parse
        sql<string | null>`CAST(\`data\` AS CHAR)`.as('data'),
        sql<number>`(\`data\` IS NULL)`.as('data_is_null'),
        'expire_at'
      ])
      .where('_id', '=', id)
      .executeTakeFirst();
  }

  async create({
    data,
    tx
  }: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO> {
    const executor = this.db(tx);
    const parsed = CreateTmpDataWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(TmpDataTableName)
          .values({
            _id: id,
            data_id: sqlOceanBaseUtf8Bin(parsed.dataId),
            data: serializeTmpData(parsed.data),
            expire_at: utcTimestampOffsetExpr(parsed.ttlMs, 'add')
          })
          .execute(),
      { table: TmpDataTableName }
    );

    const created = await this.selectById({ id, executor });
    return this.parseRow(created !== undefined ? this.mapRow(created) : undefined);
  }

  async createIfInactive({
    data,
    tx
  }: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateTmpDataWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();

    return writeTx.run(async (activeExecutor, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(TmpDataTableName)
            .select(['_id', 'expire_at', sql<Date>`UTC_TIMESTAMP(3)`.as('__db_now')])
            .where(sqlExactOceanBaseStringEq('data_id', parsed.dataId))
            .where('data_id_len', '=', Buffer.byteLength(parsed.dataId, 'utf8'))
      });

      const existing = lockedRows[0];
      if (existing !== undefined) {
        if (tx !== undefined) {
          const { expire_at: expireAt } = this.parseRow(existing, TmpDataActiveProbeRowSchema);
          if (expireAt.getTime() > existing.__db_now.getTime()) {
            return null;
          }

          // 外部事务内对齐 Mongo CAS 语义：原地覆盖并保留原 _id，避免触发主键替换副作用。
          const updateRes = await activeExecutor
            .updateTable(TmpDataTableName)
            .set({
              data: serializeTmpData(parsed.data),
              expire_at: utcTimestampOffsetExpr(parsed.ttlMs, 'add')
            })
            .where('_id', '=', existing._id)
            .where('expire_at', '<=', sql<Date>`UTC_TIMESTAMP(3)`)
            .executeTakeFirst();
          if (Number(updateRes.numUpdatedRows ?? 0n) === 0) {
            return null;
          }

          const updated = await this.selectById({ id: existing._id, executor: activeExecutor });
          return this.parseNullable(updated !== undefined ? this.mapRow(updated) : undefined);
        }

        // 无外部事务时对齐 Mongo：expireAt 非有效过去日期（含 NULL 损坏行）不删不覆写，返回 null。
        if (
          !(existing.expire_at instanceof Date) ||
          existing.expire_at.getTime() > existing.__db_now.getTime()
        ) {
          return null;
        }

        // 无外部事务时对齐 Mongo 替换语义：删除过期旧行并按调用方新 _id 插入（主键冲突抛 DbUniqueConflictError 并回滚删除）。
        const deleteRes = await activeExecutor
          .deleteFrom(TmpDataTableName)
          .where('_id', '=', existing._id)
          .where('expire_at', '<=', sql<Date>`UTC_TIMESTAMP(3)`)
          .executeTakeFirst();
        if (Number(deleteRes.numDeletedRows ?? 0n) === 0) {
          return null;
        }
      }

      try {
        await this.withUniqueConflict(
          () =>
            activeExecutor
              .insertInto(TmpDataTableName)
              .values({
                _id: id,
                data_id: sqlOceanBaseUtf8Bin(parsed.dataId),
                data: serializeTmpData(parsed.data),
                expire_at: utcTimestampOffsetExpr(parsed.ttlMs, 'add')
              })
              .execute(),
          { table: TmpDataTableName }
        );
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            table: TmpDataTableName,
            keyNames: [DATA_ID_UNIQUE_KEY]
          })
        ) {
          // 空槽并发插入竞争时说明已有并发方抢先创建活跃记录，返回 null。
          return null;
        }
        throw error;
      }

      const created = await this.selectById({ id, executor: activeExecutor });
      return this.parseNullable(created !== undefined ? this.mapRow(created) : undefined);
    });
  }

  async upsert({
    data,
    tx
  }: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateTmpDataWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();

    return writeTx.run(async (activeExecutor, activeTx) => {
      for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db
              .selectFrom(TmpDataTableName)
              .select(['_id'])
              .where(sqlExactOceanBaseStringEq('data_id', parsed.dataId))
              .where('data_id_len', '=', Buffer.byteLength(parsed.dataId, 'utf8'))
        });

        const existing = lockedRows[0];
        if (existing !== undefined) {
          await activeExecutor
            .updateTable(TmpDataTableName)
            .set({
              data: serializeTmpData(parsed.data),
              expire_at: utcTimestampOffsetExpr(parsed.ttlMs, 'add')
            })
            .where('_id', '=', existing._id)
            .execute();

          const updated = await this.selectById({ id: existing._id, executor: activeExecutor });
          return this.parseRow(updated !== undefined ? this.mapRow(updated) : undefined);
        }

        try {
          await this.withUniqueConflict(
            () =>
              activeExecutor
                .insertInto(TmpDataTableName)
                .values({
                  _id: id,
                  data_id: sqlOceanBaseUtf8Bin(parsed.dataId),
                  data: serializeTmpData(parsed.data),
                  expire_at: utcTimestampOffsetExpr(parsed.ttlMs, 'add')
                })
                .execute(),
            { table: TmpDataTableName }
          );

          const created = await this.selectById({ id, executor: activeExecutor });
          return this.parseRow(created !== undefined ? this.mapRow(created) : undefined);
        } catch (error) {
          if (
            this.isUniqueConflictOnKey({
              error,
              table: TmpDataTableName,
              keyNames: [DATA_ID_UNIQUE_KEY]
            })
          ) {
            continue;
          }
          throw error;
        }
      }

      throw new DbTransactionConflictError(
        undefined,
        'TmpData concurrent upsert exceeded retry attempts'
      );
    });
  }

  async updateIfActive({
    data,
    tx
  }: {
    data: UpdateTmpDataIfActiveWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataUpdateIfActiveResult> {
    const executor = this.db(tx);
    const parsed = UpdateTmpDataIfActiveWriteSchema.parse(data);

    const result = await executor
      .updateTable(TmpDataTableName)
      .set({
        data: serializeTmpData(parsed.data),
        expire_at: utcTimestampOffsetExpr(parsed.ttlMs, 'add')
      })
      .where(sqlExactOceanBaseStringEq('data_id', parsed.dataId))
      .where('data_id_len', '=', Buffer.byteLength(parsed.dataId, 'utf8'))
      .where('expire_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
      .executeTakeFirst();

    const matchedCount = Number(result.numUpdatedRows ?? 0n);
    const modifiedCount = Number(result.numChangedRows ?? result.numUpdatedRows ?? 0n);
    return {
      matchedCount,
      modifiedCount
    };
  }

  async findActiveByDataId({
    dataId,
    match,
    tx,
    useReadReplica
  }: {
    dataId: string;
    match?: TmpDataDataMatch;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TmpDataDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (dataId.length === 0) {
      return null;
    }

    const parsedMatch = match !== undefined ? TmpDataDataMatchSchema.parse(match) : undefined;
    let query = executor
      .selectFrom(TmpDataTableName)
      .select([
        '_id',
        'data_id',
        sql<string | null>`CAST(\`data\` AS CHAR)`.as('data'),
        sql<number>`(\`data\` IS NULL)`.as('data_is_null'),
        'expire_at'
      ])
      .where(sqlExactOceanBaseStringEq('data_id', dataId))
      .where('data_id_len', '=', Buffer.byteLength(dataId, 'utf8'))
      .where('expire_at', '>', sql<Date>`UTC_TIMESTAMP(3)`);

    for (const condition of buildJsonMatchConditions(parsedMatch)) {
      query = query.where(condition);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findActiveDataIds({
    dataIds,
    limit,
    tx,
    useReadReplica
  }: {
    dataIds: string[];
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: TMP_DATA_DEFAULT_QUERY_LIMIT,
      maxLimit: TMP_DATA_MAX_QUERY_LIMIT
    });

    const result: string[] = [];
    for (const chunk of this.chunkBatch(uniqueDataIds)) {
      const remaining = safeLimit - result.length;
      if (remaining <= 0) {
        break;
      }

      const rows = await executor
        .selectFrom(TmpDataTableName)
        .select(['data_id'])
        .where('expire_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
        .where(sqlExactOceanBaseStringIn('data_id', chunk))
        .limit(remaining)
        .execute();
      for (const row of this.parseList(rows, TmpDataDataIdRowSchema)) {
        result.push(row.data_id);
      }
    }

    return result;
  }

  async deleteActiveByDataId({
    dataId,
    match,
    tx
  }: {
    dataId: string;
    match?: TmpDataDataMatch;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    if (dataId.length === 0) {
      return 0;
    }

    const parsedMatch = match !== undefined ? TmpDataDataMatchSchema.parse(match) : undefined;
    const matchConditions = buildJsonMatchConditions(parsedMatch);
    const result = await executor
      .deleteFrom(TmpDataTableName)
      .where(sqlExactOceanBaseStringEq('data_id', dataId))
      .where('data_id_len', '=', Buffer.byteLength(dataId, 'utf8'))
      .where('expire_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
      .$if(matchConditions.length > 0, (qb) => qb.where((eb) => eb.and(matchConditions)))
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0n);
  }

  async deleteByDataIdPrefix({ prefix, tx }: { prefix: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    if (prefix.length === 0) {
      return 0;
    }

    const result = await executor
      .deleteFrom(TmpDataTableName)
      .where(sqlLikeWithEscape('data_id', `${escapeOceanBaseLikePattern(prefix)}%`))
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }

  async incrementActiveAttempts({
    data,
    tx
  }: {
    data: IncrementTmpDataAttemptsWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = IncrementTmpDataAttemptsWriteSchema.parse(data);

    return writeTx.run(async (activeExecutor, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(TmpDataTableName)
            .select([
              '_id',
              'data_id',
              sql<string | null>`CAST(\`data\` AS CHAR)`.as('data'),
              sql<number>`(\`data\` IS NULL)`.as('data_is_null'),
              'expire_at',
              sql<Date>`UTC_TIMESTAMP(3)`.as('__db_now')
            ])
            .where(sqlExactOceanBaseStringEq('data_id', parsed.dataId))
            .where('data_id_len', '=', Buffer.byteLength(parsed.dataId, 'utf8'))
      });

      const existing = lockedRows[0];
      if (existing === undefined) {
        return null;
      }
      if (
        !(existing.expire_at instanceof Date) ||
        existing.expire_at.getTime() <= existing.__db_now.getTime()
      ) {
        return null;
      }
      if (Number(existing.data_is_null) === 1) {
        return null;
      }
      const parsedData = parseOceanBaseJsonColumn(existing.data);
      if (typeof parsedData !== 'object' || parsedData === null || Array.isArray(parsedData)) {
        return null;
      }

      const attempts = Reflect.get(parsedData, 'attempts');
      if (
        typeof attempts !== 'number' ||
        !Number.isFinite(attempts) ||
        attempts >= parsed.maxAttempts
      ) {
        return null;
      }

      const nextEntries = Object.entries(parsedData).filter(([key]) => key !== 'attempts');
      nextEntries.push(['attempts', attempts + 1]);
      const nextData = Object.fromEntries(nextEntries);

      const updateRes = await activeExecutor
        .updateTable(TmpDataTableName)
        .set({ data: serializeTmpData(nextData) })
        .where('_id', '=', existing._id)
        .where('expire_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
        .executeTakeFirst();
      if (Number(updateRes.numUpdatedRows ?? 0n) !== 1) {
        return null;
      }

      return this.parseRow({
        _id: existing._id,
        dataId: existing.data_id,
        data: nextData,
        expireAt: existing.expire_at
      });
    });
  }
}
