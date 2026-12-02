import type { UpdateQuery } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateFullTextMigrationLogWriteSchema,
  FullTextMigrationEngineSchema,
  FullTextMigrationLogDomainReadSchema,
  UpdateFullTextMigrationLogExpectedSchema,
  UpdateFullTextMigrationLogWriteSchema,
  type CreateFullTextMigrationLogWriteInput,
  type FullTextMigrationEngine,
  type FullTextMigrationLogDomainDTO,
  type FullTextMigrationLogRepository,
  type UpdateFullTextMigrationLogExpectedInput,
  type UpdateFullTextMigrationLogWriteInput
} from '../repo.type';
import { fullTextMigrationLogMongoCollection, type FullTextMigrationLogMongoDoc } from './schema';

const FULL_TEXT_MIGRATION_LOG_PROJECTION = {
  _id: 1,
  migrationId: 1,
  newEngine: 1,
  status: 1,
  cursor: 1,
  totalCount: 1,
  processedCount: 1,
  skippedCount: 1,
  failedCount: 1,
  error: 1,
  updatedAt: 1,
  createdAt: 1
} as const;

/** FullTextMigrationLog 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoFullTextMigrationLogRepository
  extends MongoRepositoryBase<
    FullTextMigrationLogMongoDoc,
    typeof FullTextMigrationLogDomainReadSchema
  >
  implements FullTextMigrationLogRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: fullTextMigrationLogMongoCollection,
      readSchema: FullTextMigrationLogDomainReadSchema,
      runtime
    });
  }

  async findByMigrationId({
    migrationId,
    tx,
    useReadReplica
  }: {
    migrationId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<FullTextMigrationLogDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (migrationId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne({ migrationId }, FULL_TEXT_MIGRATION_LOG_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(doc);
  }

  async findRunningByEngine({
    newEngine,
    tx,
    useReadReplica
  }: {
    newEngine: FullTextMigrationEngine;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<FullTextMigrationLogDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validEngine = FullTextMigrationEngineSchema.parse(newEngine);

    const doc = await this.model
      .findOne(
        { newEngine: validEngine, status: 'running' },
        FULL_TEXT_MIGRATION_LOG_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseNullable(doc);
  }

  async create({
    data,
    tx
  }: {
    data: CreateFullTextMigrationLogWriteInput;
    tx?: DbSession;
  }): Promise<FullTextMigrationLogDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateFullTextMigrationLogWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const now = new Date();
    const createdAt = parsed.createdAt ?? now;
    const updatedAt = parsed.updatedAt ?? now;

    // 主键、migrationId_1 或 partial 唯一索引 newEngine_1_status_running 冲突均统一映射为 DbUniqueConflictError。
    return this.createOne({
      doc: {
        _id: this.oid(id),
        migrationId: parsed.migrationId,
        newEngine: parsed.newEngine,
        status: parsed.status,
        cursor: parsed.cursor,
        totalCount: parsed.totalCount,
        processedCount: parsed.processedCount,
        skippedCount: parsed.skippedCount,
        failedCount: parsed.failedCount,
        ...(parsed.error !== undefined ? { error: parsed.error } : {}),
        updatedAt,
        createdAt
      },
      txOpts
    });
  }

  async updateByMigrationId({
    migrationId,
    data,
    expected,
    tx
  }: {
    migrationId: string;
    data: UpdateFullTextMigrationLogWriteInput;
    expected?: UpdateFullTextMigrationLogExpectedInput;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateFullTextMigrationLogWriteSchema.parse(data);
    const parsedExpected =
      expected !== undefined ? UpdateFullTextMigrationLogExpectedSchema.parse(expected) : undefined;
    if (migrationId.length === 0) {
      return false;
    }

    const filterConditions: Record<string, unknown>[] = [{ migrationId }];
    if (parsedExpected?.status !== undefined) {
      // 读路径将缺失或 null 的历史 status 归一化为 running，CAS 匹配 running 时需覆盖该历史形态。
      filterConditions.push(
        parsedExpected.status === 'running'
          ? { $or: [{ status: 'running' }, { status: null }, { status: { $exists: false } }] }
          : { status: parsedExpected.status }
      );
    }
    if (parsedExpected?.updatedAt !== undefined) {
      filterConditions.push(
        parsedExpected.updatedAt === null
          ? { $or: [{ updatedAt: { $exists: false } }, { updatedAt: null }] }
          : { updatedAt: parsedExpected.updatedAt }
      );
    }
    const filter =
      filterConditions.length === 1 ? filterConditions[0]! : { $and: filterConditions };

    const setFields: Partial<FullTextMigrationLogMongoDoc> = {
      updatedAt: parsed.updatedAt ?? new Date()
    };
    if (parsed.status !== undefined) {
      setFields.status = parsed.status;
    }
    if (parsed.cursor !== undefined) {
      setFields.cursor = parsed.cursor;
    }
    if (parsed.totalCount !== undefined) {
      setFields.totalCount = parsed.totalCount;
    }
    if (parsed.processedCount !== undefined) {
      setFields.processedCount = parsed.processedCount;
    }
    if (parsed.skippedCount !== undefined) {
      setFields.skippedCount = parsed.skippedCount;
    }
    if (parsed.failedCount !== undefined) {
      setFields.failedCount = parsed.failedCount;
    }
    if (typeof parsed.error === 'string') {
      setFields.error = parsed.error;
    }

    const updateDoc: UpdateQuery<FullTextMigrationLogMongoDoc> = {
      $set: setFields,
      ...(parsed.error === null ? { $unset: { error: '' } } : {})
    };

    // 续跑将状态切回 running 时可能命中 newEngine_1_status_running 并发唯一冲突，统一映射为 DbUniqueConflictError。
    const res = await this.withUniqueConflict(() =>
      this.model.updateOne(filter, updateDoc, txOpts)
    );

    return (res.matchedCount ?? 0) > 0;
  }
}
