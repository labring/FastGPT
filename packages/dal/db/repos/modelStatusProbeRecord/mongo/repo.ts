import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateModelStatusProbeRecordWriteSchema,
  DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT,
  ModelStatusProbeRecordDomainReadSchema,
  RequiredPersistedDateSchema,
  type CreateModelStatusProbeRecordWriteInput,
  type ModelStatusProbeRecordDomainDTO,
  type ModelStatusProbeRecordRepository
} from '../repo.type';
import {
  modelStatusProbeRecordMongoCollection,
  type ModelStatusProbeRecordMongoDoc
} from './schema';

const MODEL_STATUS_PROBE_RECORD_PROJECTION = {
  _id: 1,
  modelId: 1,
  name: 1,
  model: 1,
  provider: 1,
  type: 1,
  status: 1,
  latencyMs: 1,
  attempts: 1,
  error: 1,
  startedAt: 1,
  requestStartedAt: 1,
  requestEndedAt: 1
} as const;

const normalizeModelIds = (modelIds: readonly string[]): string[] =>
  Array.from(new Set(modelIds.filter((id) => id.length > 0)));

const buildModelIdFilter = (uniqueModelIds: readonly string[]): string | { $in: string[] } =>
  uniqueModelIds.length === 1 ? uniqueModelIds[0] : { $in: [...uniqueModelIds] };

/** ModelStatusProbeRecord 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoModelStatusProbeRecordRepository
  extends MongoRepositoryBase<
    ModelStatusProbeRecordMongoDoc,
    typeof ModelStatusProbeRecordDomainReadSchema
  >
  implements ModelStatusProbeRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: modelStatusProbeRecordMongoCollection,
      readSchema: ModelStatusProbeRecordDomainReadSchema,
      runtime
    });
  }

  async findById({
    id,
    minRequestEndedAt,
    tx,
    useReadReplica
  }: {
    id: string;
    minRequestEndedAt?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordDomainDTO | null> {
    const validMinEndedAt =
      minRequestEndedAt !== undefined
        ? RequiredPersistedDateSchema.parse(minRequestEndedAt)
        : undefined;
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: this.oid(id),
          ...(validMinEndedAt !== undefined ? { requestEndedAt: { $gt: validMinEndedAt } } : {})
        },
        MODEL_STATUS_PROBE_RECORD_PROJECTION,
        this.readOpts({ tx, useReadReplica })
      )
      .lean();

    return this.parseNullable(doc);
  }

  async create({
    data,
    tx
  }: {
    data: CreateModelStatusProbeRecordWriteInput;
    tx?: DbSession;
  }): Promise<ModelStatusProbeRecordDomainDTO> {
    const parsed = CreateModelStatusProbeRecordWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const startedAt = parsed.startedAt ?? new Date();
    const { _id: _ignoredId, ...fields } = parsed;

    try {
      const [created] = await this.model.create(
        [
          {
            ...fields,
            _id: this.oid(id),
            startedAt
          }
        ],
        this.txOpts(tx)
      );

      return this.parseRow(created.toObject());
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async findByModelIdsSince({
    modelIds,
    since,
    tx,
    useReadReplica
  }: {
    modelIds: readonly string[];
    since: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordDomainDTO[]> {
    const validSince = RequiredPersistedDateSchema.parse(since);
    const uniqueModelIds = normalizeModelIds(modelIds);
    if (uniqueModelIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          modelId: buildModelIdFilter(uniqueModelIds),
          requestEndedAt: { $gte: validSince }
        },
        MODEL_STATUS_PROBE_RECORD_PROJECTION,
        {
          ...this.readOpts({ tx, useReadReplica }),
          sort: { requestEndedAt: 1 }
        }
      )
      .lean();

    return this.parseList(docs);
  }

  async findLatestByModelId({
    modelId,
    minRequestEndedAt,
    tx,
    useReadReplica
  }: {
    modelId: string;
    minRequestEndedAt?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordDomainDTO | null> {
    const validMinEndedAt =
      minRequestEndedAt !== undefined
        ? RequiredPersistedDateSchema.parse(minRequestEndedAt)
        : undefined;
    if (modelId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          modelId,
          ...(validMinEndedAt !== undefined ? { requestEndedAt: { $gt: validMinEndedAt } } : {})
        },
        MODEL_STATUS_PROBE_RECORD_PROJECTION,
        {
          ...this.readOpts({ tx, useReadReplica }),
          sort: { requestEndedAt: -1 }
        }
      )
      .lean();

    return this.parseNullable(doc);
  }

  async countByModelIds({
    modelIds,
    tx,
    useReadReplica
  }: {
    modelIds?: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  } = {}): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (modelIds === undefined) {
      return this.model.countDocuments({}, readOpts);
    }

    const uniqueModelIds = normalizeModelIds(modelIds);
    if (uniqueModelIds.length === 0) {
      return 0;
    }

    return this.model.countDocuments({ modelId: buildModelIdFilter(uniqueModelIds) }, readOpts);
  }

  async deleteByModelIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const uniqueModelIds = normalizeModelIds(modelIds);
    if (uniqueModelIds.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      { modelId: buildModelIdFilter(uniqueModelIds) },
      this.txOpts(tx)
    );
    return res.deletedCount ?? 0;
  }

  async deleteExpiredBefore({
    before,
    limit = DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT,
    tx
  }: {
    before: Date;
    limit?: number;
    tx?: DbSession;
  }): Promise<number> {
    const validBefore = RequiredPersistedDateSchema.parse(before);
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }

    const txOpts = this.txOpts(tx);
    // 沿 requestEndedAt_1 索引有序仅投影 _id 分批拉取过期记录，避免无界全表删除阻塞写入。
    const expiredDocs = await this.model
      .find(
        { requestEndedAt: { $lte: validBefore } },
        { _id: 1 },
        {
          ...txOpts,
          sort: { requestEndedAt: 1 },
          limit
        }
      )
      .lean();

    if (expiredDocs.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      { _id: { $in: expiredDocs.map((doc) => doc._id) } },
      txOpts
    );
    return res.deletedCount ?? 0;
  }
}
