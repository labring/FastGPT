import { sql } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { DbConfigurationError } from '../../../errors';
import {
  decodeOceanBaseThreeStateJson,
  OceanBaseRepositoryBase,
  parseOceanBaseUtf8Binary,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryIn
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  SystemMigrationFailedRecordCountReadSchema,
  SystemMigrationFailedRecordReadSchema,
  type SystemMigrationFailedRecordCountDTO,
  type SystemMigrationFailedRecordDTO,
  type SystemMigrationFailedRecordRepository
} from '../repo.type';
import {
  SystemMigrationFailedRecordTableName,
  type SystemMigrationFailedRecordDatabase,
  type SystemMigrationFailedRecordOceanBaseRow
} from './table';

const FAILED_RECORD_INSERT_CHUNK_SIZE = 500;
const FAILED_RECORD_COUNT_CHUNK_SIZE = 400;

type SystemMigrationFailedRecordSelectedRow = SystemMigrationFailedRecordOceanBaseRow & {
  data_json_type: unknown;
  reason_json_type: unknown;
};

/** 系统升级失败数据明细 OceanBase（Kysely + mysql2）仓储实现。 */
export class OceanBaseSystemMigrationFailedRecordRepository
  extends OceanBaseRepositoryBase<
    SystemMigrationFailedRecordDatabase,
    typeof SystemMigrationFailedRecordTableName,
    typeof SystemMigrationFailedRecordReadSchema
  >
  implements SystemMigrationFailedRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: SystemMigrationFailedRecordTableName,
      readSchema: SystemMigrationFailedRecordReadSchema,
      runtime
    });
  }

  private mapRow(row: SystemMigrationFailedRecordSelectedRow) {
    return {
      _id: row._id,
      migrationId: String(parseOceanBaseUtf8Binary(row.migration_id)),
      runId: row.run_id,
      stageKey: String(parseOceanBaseUtf8Binary(row.stage_key)),
      data: decodeOceanBaseThreeStateJson(row.data, row.data_json_type),
      reason: decodeOceanBaseThreeStateJson(row.reason, row.reason_json_type),
      createdAt: row.created_at
    };
  }

  async findByMigrationId({
    migrationId,
    stageKey,
    tx
  }: {
    migrationId: string;
    stageKey?: string;
    tx?: DbSession;
  }): Promise<SystemMigrationFailedRecordDTO[]> {
    const executor = this.readDb({ tx });
    let query = executor
      .selectFrom(SystemMigrationFailedRecordTableName)
      .select([
        '_id',
        'migration_id',
        'run_id',
        'stage_key',
        'data',
        'reason',
        'created_at',
        sql<unknown>`JSON_TYPE(data)`.as('data_json_type'),
        sql<unknown>`JSON_TYPE(reason)`.as('reason_json_type')
      ])
      .where(sqlOceanBaseVarbinaryIn('migration_id', [migrationId]));

    if (stageKey !== undefined && stageKey.length > 0) {
      query = query.where(sqlOceanBaseVarbinaryIn('stage_key', [stageKey]));
    }

    const rows = await query.orderBy('_id', 'asc').execute();
    // 失败明细属于重试与导出权威数据，遇损坏记录 Fail-Fast 暴露而非静默丢行
    return rows.map((row) => this.parseRow(this.mapRow(row)));
  }

  async countByMigrationIdsAndStage({
    migrationIds,
    tx
  }: {
    migrationIds: readonly string[];
    tx?: DbSession;
  }): Promise<SystemMigrationFailedRecordCountDTO[]> {
    const executor = this.readDb({ tx });
    const targetIds = dedupeNonEmptyStrings(migrationIds);
    if (targetIds.length === 0) {
      return [];
    }

    const results: SystemMigrationFailedRecordCountDTO[] = [];
    for (const chunk of this.chunkBatch(targetIds, FAILED_RECORD_COUNT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(SystemMigrationFailedRecordTableName)
        .select(['migration_id', 'stage_key', (eb) => eb.fn.countAll<string>().as('count')])
        .where(sqlOceanBaseVarbinaryIn('migration_id', chunk))
        .groupBy(['migration_id', 'stage_key'])
        .execute();

      for (const row of rows) {
        results.push(
          SystemMigrationFailedRecordCountReadSchema.parse({
            migrationId: String(parseOceanBaseUtf8Binary(row.migration_id)),
            stageKey: String(parseOceanBaseUtf8Binary(row.stage_key)),
            count: Number(row.count)
          })
        );
      }
    }

    return results;
  }

  async replaceByMigrationId({
    migrationId,
    runId,
    failedRecords,
    createdAt,
    tx
  }: {
    migrationId: string;
    runId: string;
    failedRecords: readonly SystemMigrationFailedRecord[];
    createdAt?: Date;
    tx: DbSession;
  }): Promise<void> {
    const executor = this.db(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'SystemMigrationFailedRecordRepository.replaceByMigrationId requires an active transaction'
      );
    }

    await executor
      .deleteFrom(SystemMigrationFailedRecordTableName)
      .where(sqlOceanBaseVarbinaryIn('migration_id', [migrationId]))
      .executeTakeFirst();

    if (failedRecords.length === 0) {
      return;
    }

    const resolvedCreatedAt = createdAt ?? new Date();
    const rows = failedRecords.map((record) => ({
      _id: createEntityId(),
      migration_id: Buffer.from(migrationId, 'utf8'),
      run_id: sqlOceanBaseUtf8Bin(runId),
      stage_key: Buffer.from(record.stageKey, 'utf8'),
      data: sqlOceanBaseJson(record.data),
      reason: sqlOceanBaseJson({ message: record.reason.message }),
      created_at: resolvedCreatedAt
    }));

    await this.insertChunked({
      rows,
      chunkSize: FAILED_RECORD_INSERT_CHUNK_SIZE,
      tx
    });
  }

  async deleteByMigrationId({
    migrationId,
    tx
  }: {
    migrationId: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const res = await executor
      .deleteFrom(SystemMigrationFailedRecordTableName)
      .where(sqlOceanBaseVarbinaryIn('migration_id', [migrationId]))
      .executeTakeFirst();

    return Number(res?.numDeletedRows ?? 0n);
  }
}
