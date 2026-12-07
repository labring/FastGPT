import { z } from 'zod';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { DbConfigurationError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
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
  systemMigrationFailedRecordMongoCollection,
  type SystemMigrationFailedRecordMongoDoc
} from './schema';

const FAILED_RECORD_INSERT_CHUNK_SIZE = 500;

const FailedRecordAggregateBucketSchema = z.object({
  _id: z.object({
    migrationId: z.string().min(1),
    stageKey: z.string().min(1)
  }),
  count: z.number().int().nonnegative()
});

/** 系统升级失败数据明细 MongoDB 仓储实现。 */
export class MongoSystemMigrationFailedRecordRepository
  extends MongoRepositoryBase<
    SystemMigrationFailedRecordMongoDoc,
    typeof SystemMigrationFailedRecordReadSchema
  >
  implements SystemMigrationFailedRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: systemMigrationFailedRecordMongoCollection,
      readSchema: SystemMigrationFailedRecordReadSchema,
      runtime
    });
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
    const readOpts = this.readOpts({ tx });
    const docs = await this.model
      .find(
        { migrationId, ...(stageKey ? { stageKey } : {}) },
        { _id: 1, migrationId: 1, runId: 1, stageKey: 1, data: 1, reason: 1, createdAt: 1 },
        readOpts
      )
      .sort({ _id: 1 })
      .lean();
    // 失败明细属于重试与导出权威数据，遇损坏文档 Fail-Fast 暴露而非静默丢行
    return docs.map((doc) => this.parseRow(doc));
  }

  async countByMigrationIdsAndStage({
    migrationIds,
    tx
  }: {
    migrationIds: readonly string[];
    tx?: DbSession;
  }): Promise<SystemMigrationFailedRecordCountDTO[]> {
    const readOpts = this.readOpts({ tx });
    const targetIds = dedupeNonEmptyStrings(migrationIds);
    if (targetIds.length === 0) return [];

    const rows = await this.model.aggregate(
      [
        { $match: { migrationId: { $in: targetIds } } },
        {
          $group: {
            _id: { migrationId: '$migrationId', stageKey: '$stageKey' },
            count: { $sum: 1 }
          }
        }
      ],
      readOpts
    );

    return rows.map((row) => {
      const bucket = FailedRecordAggregateBucketSchema.parse(row);
      return SystemMigrationFailedRecordCountReadSchema.parse({
        migrationId: bucket._id.migrationId,
        stageKey: bucket._id.stageKey,
        count: bucket.count
      });
    });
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
    const txOpts = this.txOpts(tx);
    // 先删旧快照再分批插入，必须在活跃事务内执行以避免第二批失败时部分提交或丢失旧快照
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'SystemMigrationFailedRecordRepository.replaceByMigrationId requires an active transaction'
      );
    }
    await this.deleteManyCount({ migrationId }, txOpts);
    if (failedRecords.length === 0) return;

    const resolvedCreatedAt = createdAt ?? new Date();
    await this.insertChunkedCount({
      docs: failedRecords.map((record) => ({
        migrationId,
        runId,
        stageKey: record.stageKey,
        data: record.data,
        reason: { message: record.reason.message },
        createdAt: resolvedCreatedAt
      })),
      chunkSize: FAILED_RECORD_INSERT_CHUNK_SIZE,
      txOpts
    });
  }

  async deleteByMigrationId({
    migrationId,
    tx
  }: {
    migrationId: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    return this.deleteManyCount({ migrationId }, txOpts);
  }
}
