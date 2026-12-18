import { sql, type RawBuilder, type SqlBool } from 'kysely';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError, DbTransactionConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { PersistedDateSchema, clampQueryLimit, dedupeNonEmptyStrings } from '../../../parse';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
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
const MAX_SCALAR_ID_LENGTH = 128;
const DATA_ID_UNIQUE_KEY = 'fg_tmp_datas_data_id';

const TmpDataActiveProbeRowSchema = z.object({
  _id: z.unknown(),
  expire_at: PersistedDateSchema
});

type TmpDataSelectedRow = {
  _id: string;
  data_id: string;
  data: unknown;
  data_is_null: number;
  expire_at: Date | null;
};

const futureUtcExpr = (ttlMs: number): RawBuilder<Date> => {
  const seconds = Math.trunc(ttlMs / 1000);
  const microseconds = Math.round((ttlMs - seconds * 1000) * 1000);
  if (seconds === 0) {
    return sql<Date>`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${microseconds} MICROSECOND)`;
  }
  if (microseconds === 0) {
    return sql<Date>`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${seconds} SECOND)`;
  }
  return sql<Date>`DATE_ADD(DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${seconds} SECOND), INTERVAL ${microseconds} MICROSECOND)`;
};

const escapeSqlLikeLiteral = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

const serializeTmpData = (data: unknown): unknown => {
  if (data === undefined) {
    return null;
  }
  const encoded = JSON.stringify(data);
  return encoded !== undefined ? encoded : null;
};

const extractScalarId = (data: unknown, key: 'teamId' | 'tmbId'): string | null => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return null;
  }
  const value = Reflect.get(data, key);
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SCALAR_ID_LENGTH) {
    return null;
  }
  return value;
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
          sql<SqlBool>`JSON_EXTRACT(\`data\`, ${jsonPath}) = CAST(${encodedValue} AS JSON)`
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
      ...(hasData ? { data: row.data } : {}),
      expireAt: row.expire_at
    };
  }

  private async runInTmpDataTx<T>({
    tx,
    initialExecutor,
    run
  }: {
    tx?: DbSession;
    initialExecutor?: ReturnType<OceanBaseTmpDataRepository['db']>;
    run: (
      activeTx: DbSession,
      executor: ReturnType<OceanBaseTmpDataRepository['db']>
    ) => Promise<T>;
  }): Promise<T> {
    if (tx !== undefined) {
      const executor = initialExecutor ?? this.db(tx);
      return run(tx, executor);
    }
    this.assertRuntimeOpen(`run transaction on "${this.tableName}"`);
    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }
    return runInTransaction((activeTx) => run(activeTx, this.db(activeTx)), {
      dialect: 'oceanbase',
      datasource: this.datasource
    });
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
        'data',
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
            data_id: parsed.dataId,
            team_id: extractScalarId(parsed.data, 'teamId'),
            tmb_id: extractScalarId(parsed.data, 'tmbId'),
            data: serializeTmpData(parsed.data),
            expire_at: futureUtcExpr(parsed.ttlMs)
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
    const initialExecutor = tx !== undefined ? this.db(tx) : undefined;
    if (tx === undefined) {
      this.assertRuntimeOpen(`createIfInactive on "${this.tableName}"`);
    }
    const parsed = CreateTmpDataWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();

    return this.runInTmpDataTx({
      tx,
      initialExecutor,
      run: async (activeTx, activeExecutor) => {
        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db
              .selectFrom(TmpDataTableName)
              .select(['_id', 'expire_at', sql<Date>`UTC_TIMESTAMP(3)`.as('__db_now')])
              .where('data_id', '=', parsed.dataId)
        });

        const existing = lockedRows[0];
        if (existing !== undefined) {
          const { expire_at: expireAt } = this.parseRow(existing, TmpDataActiveProbeRowSchema);
          if (expireAt.getTime() > existing.__db_now.getTime()) {
            return null;
          }

          await activeExecutor
            .updateTable(TmpDataTableName)
            .set({
              team_id: extractScalarId(parsed.data, 'teamId'),
              tmb_id: extractScalarId(parsed.data, 'tmbId'),
              data: serializeTmpData(parsed.data),
              expire_at: futureUtcExpr(parsed.ttlMs)
            })
            .where('_id', '=', existing._id)
            .execute();

          const updated = await this.selectById({ id: existing._id, executor: activeExecutor });
          return this.parseNullable(updated !== undefined ? this.mapRow(updated) : undefined);
        }

        try {
          await this.withUniqueConflict(
            () =>
              activeExecutor
                .insertInto(TmpDataTableName)
                .values({
                  _id: id,
                  data_id: parsed.dataId,
                  team_id: extractScalarId(parsed.data, 'teamId'),
                  tmb_id: extractScalarId(parsed.data, 'tmbId'),
                  data: serializeTmpData(parsed.data),
                  expire_at: futureUtcExpr(parsed.ttlMs)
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
      }
    });
  }

  async upsert({
    data,
    tx
  }: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }): Promise<TmpDataDTO> {
    const initialExecutor = tx !== undefined ? this.db(tx) : undefined;
    if (tx === undefined) {
      this.assertRuntimeOpen(`upsert on "${this.tableName}"`);
    }
    const parsed = CreateTmpDataWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();

    return this.runInTmpDataTx({
      tx,
      initialExecutor,
      run: async (activeTx, activeExecutor) => {
        for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
          const lockedRows = await this.selectForUpdate({
            tx: activeTx,
            skipLocked: false,
            buildQuery: (db) =>
              db.selectFrom(TmpDataTableName).select(['_id']).where('data_id', '=', parsed.dataId)
          });

          const existing = lockedRows[0];
          if (existing !== undefined) {
            await activeExecutor
              .updateTable(TmpDataTableName)
              .set({
                team_id: extractScalarId(parsed.data, 'teamId'),
                tmb_id: extractScalarId(parsed.data, 'tmbId'),
                data: serializeTmpData(parsed.data),
                expire_at: futureUtcExpr(parsed.ttlMs)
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
                    data_id: parsed.dataId,
                    team_id: extractScalarId(parsed.data, 'teamId'),
                    tmb_id: extractScalarId(parsed.data, 'tmbId'),
                    data: serializeTmpData(parsed.data),
                    expire_at: futureUtcExpr(parsed.ttlMs)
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
      }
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
        team_id: extractScalarId(parsed.data, 'teamId'),
        tmb_id: extractScalarId(parsed.data, 'tmbId'),
        data: serializeTmpData(parsed.data),
        expire_at: futureUtcExpr(parsed.ttlMs)
      })
      .where('data_id', '=', parsed.dataId)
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
        'data',
        sql<number>`(\`data\` IS NULL)`.as('data_is_null'),
        'expire_at'
      ])
      .where('data_id', '=', dataId)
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
        .where((eb) =>
          chunk.length === 1 ? eb('data_id', '=', chunk[0]) : eb('data_id', 'in', chunk)
        )
        .limit(remaining)
        .execute();
      for (const row of rows) {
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
      .where('data_id', '=', dataId)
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
      .where('data_id', 'like', `${escapeSqlLikeLiteral(prefix)}%`)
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
    const initialExecutor = tx !== undefined ? this.db(tx) : undefined;
    if (tx === undefined) {
      this.assertRuntimeOpen(`incrementActiveAttempts on "${this.tableName}"`);
    }
    const parsed = IncrementTmpDataAttemptsWriteSchema.parse(data);

    return this.runInTmpDataTx({
      tx,
      initialExecutor,
      run: async (activeTx, activeExecutor) => {
        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db
              .selectFrom(TmpDataTableName)
              .select([
                '_id',
                'data_id',
                'data',
                sql<number>`(\`data\` IS NULL)`.as('data_is_null'),
                'expire_at',
                sql<Date>`UTC_TIMESTAMP(3)`.as('__db_now')
              ])
              .where('data_id', '=', parsed.dataId)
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
        if (
          Number(existing.data_is_null) === 1 ||
          typeof existing.data !== 'object' ||
          existing.data === null ||
          Array.isArray(existing.data)
        ) {
          return null;
        }

        const attempts = Reflect.get(existing.data, 'attempts');
        if (
          typeof attempts !== 'number' ||
          !Number.isFinite(attempts) ||
          attempts >= parsed.maxAttempts
        ) {
          return null;
        }

        const nextEntries = Object.entries(existing.data).filter(([key]) => key !== 'attempts');
        nextEntries.push(['attempts', attempts + 1]);
        const nextData = Object.fromEntries(nextEntries);

        await activeExecutor
          .updateTable(TmpDataTableName)
          .set({ data: serializeTmpData(nextData) })
          .where('_id', '=', existing._id)
          .execute();

        return this.parseRow({
          _id: existing._id,
          dataId: existing.data_id,
          data: nextData,
          expireAt: existing.expire_at
        });
      }
    });
  }
}
