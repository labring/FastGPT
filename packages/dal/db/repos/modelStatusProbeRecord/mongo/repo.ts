import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateModelStatusProbeRecordWriteSchema,
  ModelStatusProbeRecordDomainReadSchema,
  ModelStatusProbeRecordStatusReadSchema,
  type CreateModelStatusProbeRecordWriteInput,
  type ModelStatusProbeRecordDomainDTO,
  type ModelStatusProbeRecordRepository,
  type ModelStatusProbeRecordStatusDTO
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

const MODEL_STATUS_PROBE_RECORD_STATUS_PROJECTION = {
  _id: 1,
  status: 1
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

  async create({
    data,
    tx
  }: {
    data: CreateModelStatusProbeRecordWriteInput;
    tx?: DbSession;
  }): Promise<ModelStatusProbeRecordDomainDTO> {
    const txOpts = this.txOpts(tx);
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
        txOpts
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validSince = PersistedDateSchema.parse(since);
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
          ...readOpts,
          sort: { requestEndedAt: 1 }
        }
      )
      .lean();

    return this.parseList(docs);
  }

  async findLatestStatusByModelId({
    modelId,
    minRequestEndedAt,
    tx,
    useReadReplica
  }: {
    modelId: string;
    minRequestEndedAt?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordStatusDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validMinEndedAt =
      minRequestEndedAt !== undefined ? PersistedDateSchema.parse(minRequestEndedAt) : undefined;
    if (modelId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          modelId,
          ...(validMinEndedAt !== undefined ? { requestEndedAt: { $gt: validMinEndedAt } } : {})
        },
        MODEL_STATUS_PROBE_RECORD_STATUS_PROJECTION,
        {
          ...readOpts,
          sort: { requestEndedAt: -1 }
        }
      )
      .lean();

    return this.parseNullable(doc, ModelStatusProbeRecordStatusReadSchema);
  }

  async deleteByModelIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const uniqueModelIds = normalizeModelIds(modelIds);
    if (uniqueModelIds.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      { modelId: buildModelIdFilter(uniqueModelIds) },
      txOpts
    );
    return res.deletedCount ?? 0;
  }
}
