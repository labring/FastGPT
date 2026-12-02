import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { Types } from 'mongoose';
import { buildEqOrInFilter, MongoRepositoryBase } from '../../../mongo/base';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateDatasetQaTrainingWriteSchema,
  DatasetQaTrainingCountsReadSchema,
  DatasetQaTrainingDomainReadSchema,
  type CreateDatasetQaTrainingWriteInput,
  type DatasetQaTrainingCounts,
  type DatasetQaTrainingDeleteScope,
  type DatasetQaTrainingDomainDTO,
  type DatasetQaTrainingRepository,
  type DatasetQaTrainingScope,
  type DatasetQaTrainingStatus
} from '../repo.type';
import { datasetQaTrainingMongoCollection, type DatasetQaTrainingMongoDoc } from './schema';

const DATASET_QA_TRAINING_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  datasetId: 1,
  collectionId: 1,
  q: 1,
  chunkIndex: 1,
  dataMetadata: 1,
  status: 1,
  errorMsg: 1,
  createTime: 1,
  updateTime: 1
} as const;

const MAX_LIST_LIMIT = 10_000;

/** DatasetQaTraining 仓储的 MongoDB 策略实现（Phase 1A Mongo-first）。 */
export class MongoDatasetQaTrainingRepository
  extends MongoRepositoryBase<DatasetQaTrainingMongoDoc, typeof DatasetQaTrainingDomainReadSchema>
  implements DatasetQaTrainingRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetQaTrainingMongoCollection,
      readSchema: DatasetQaTrainingDomainReadSchema,
      runtime
    });
  }

  private buildEntityScopeFilter(
    singleId?: string,
    multiIds?: readonly string[]
  ): Types.ObjectId | { $in: Types.ObjectId[] } | undefined | null {
    let singleOid: Types.ObjectId | undefined;
    if (singleId !== undefined) {
      const parsed = this.tryOid(singleId);
      if (parsed === null) {
        return null;
      }
      singleOid = parsed;
    }

    let validMulti: Types.ObjectId[] | undefined;
    if (multiIds !== undefined) {
      validMulti = this.validUniqueOids(multiIds);
      if (validMulti.length === 0) {
        return null;
      }
    }

    if (singleOid !== undefined && validMulti !== undefined) {
      const singleHex = singleOid.toHexString();
      return validMulti.some((item) => item.toHexString() === singleHex) ? singleOid : null;
    }
    if (singleOid !== undefined) {
      return singleOid;
    }
    if (validMulti !== undefined) {
      return buildEqOrInFilter(validMulti);
    }
    return undefined;
  }

  private buildFilter(params: {
    id?: string;
    teamId?: string;
    datasetId?: string;
    datasetIds?: readonly string[];
    collectionId?: string;
    collectionIds?: readonly string[];
    status?: DatasetQaTrainingStatus;
  }): Record<string, unknown> | null {
    const filter: Record<string, unknown> = {};

    if (params.id !== undefined) {
      const idOid = this.tryOid(params.id);
      if (idOid === null) return null;
      filter._id = idOid;
    }
    if (params.teamId !== undefined) {
      const teamOid = this.tryOid(params.teamId);
      if (teamOid === null) return null;
      filter.teamId = teamOid;
    }

    const datasetFilter = this.buildEntityScopeFilter(params.datasetId, params.datasetIds);
    if (datasetFilter === null) return null;
    if (datasetFilter !== undefined) {
      filter.datasetId = datasetFilter;
    }

    const collectionFilter = this.buildEntityScopeFilter(params.collectionId, params.collectionIds);
    if (collectionFilter === null) return null;
    if (collectionFilter !== undefined) {
      filter.collectionId = collectionFilter;
    }

    if (params.status !== undefined) {
      filter.status = params.status;
    }

    return filter;
  }

  async findById({
    id,
    scope,
    tx
  }: {
    id: string;
    scope?: Partial<DatasetQaTrainingScope>;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO | null> {
    const readOpts = this.readOpts({ tx });
    const filter = this.buildFilter({
      id,
      teamId: scope?.teamId,
      datasetId: scope?.datasetId,
      collectionId: scope?.collectionId
    });
    if (!filter) return null;

    const doc = await this.model.findOne(filter, DATASET_QA_TRAINING_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async findOneEditable({
    teamId,
    datasetId,
    collectionId,
    taskId,
    includeActive = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId: string;
    includeActive?: boolean;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO | null> {
    const readOpts = this.readOpts({ tx });
    const filter = this.buildFilter({
      id: taskId,
      teamId,
      datasetId,
      collectionId,
      ...(includeActive ? {} : { status: 'error' })
    });
    if (!filter) return null;

    const doc = await this.model.findOne(filter, DATASET_QA_TRAINING_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async list({
    teamId,
    datasetId,
    collectionId,
    status,
    sort = 'chunkOrder',
    limit,
    tx
  }: {
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    sort?: 'chunkOrder' | 'idAsc';
    limit?: number;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO[]> {
    const readOpts = this.readOpts({ tx });
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
      return [];
    }
    const filter = this.buildFilter({ teamId, datasetId, collectionId, status });
    if (!filter) return [];

    const query = this.model
      .find(filter, DATASET_QA_TRAINING_PROJECTION, readOpts)
      .sort(sort === 'idAsc' ? { _id: 1 } : { chunkIndex: 1, _id: 1 });
    if (limit !== undefined) {
      query.limit(clampQueryLimit(limit, { defaultLimit: 100, maxLimit: MAX_LIST_LIMIT }));
    }
    if (readOpts.session === undefined) {
      query.read('primary');
    }

    const docs = await query.lean();
    return this.parseList(docs);
  }

  async exists({
    id,
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    status,
    tx
  }: {
    id?: string;
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }): Promise<boolean> {
    const readOpts = this.readOpts({ tx });
    const filter = this.buildFilter({
      id,
      teamId,
      datasetId,
      collectionId,
      collectionIds,
      status
    });
    if (!filter) return false;

    const query = this.model.exists(filter);
    if (readOpts.session !== undefined) {
      query.session(readOpts.session);
    } else {
      query.read('primary');
    }

    return Boolean(await query);
  }

  async count({
    teamId,
    datasetId,
    collectionId,
    status,
    tx
  }: {
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }): Promise<number> {
    const readOpts = this.readOpts({ tx });
    const filter = this.buildFilter({ teamId, datasetId, collectionId, status });
    if (!filter) return 0;

    const query = this.model.countDocuments(filter);
    if (readOpts.session !== undefined) {
      query.session(readOpts.session);
    }
    return query;
  }

  async countByCollections({
    teamId,
    datasetId,
    collectionIds,
    useReadReplica = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingCounts[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return [];
    }
    const validCollectionOids = this.validUniqueOids(collectionIds);
    if (validCollectionOids.length === 0) {
      return [];
    }

    const rows = await this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            collectionId: buildEqOrInFilter(validCollectionOids)
          }
        },
        {
          $group: {
            _id: '$collectionId',
            activeCount: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
            finalErrorCount: { $sum: { $cond: [{ $eq: ['$status', 'error'] }, 1, 0] } }
          }
        },
        { $sort: { _id: 1 } }
      ],
      readOpts
    );

    return this.parseList(rows, DatasetQaTrainingCountsReadSchema);
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetQaTrainingWriteInput[];
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) return [];

    const docsToInsert = items.map((item) => {
      const parsed = CreateDatasetQaTrainingWriteSchema.parse(item);
      return {
        _id: this.oid(parsed._id ?? createEntityId()),
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        datasetId: this.oid(parsed.datasetId),
        collectionId: this.oid(parsed.collectionId),
        q: parsed.q ?? '',
        chunkIndex: parsed.chunkIndex ?? 0,
        ...(parsed.dataMetadata !== undefined && { dataMetadata: parsed.dataMetadata }),
        status: parsed.status ?? 'active',
        ...(parsed.errorMsg !== undefined && { errorMsg: parsed.errorMsg })
      };
    });

    const inserted = await this.withUniqueConflict(() =>
      this.model.insertMany(docsToInsert, {
        ...txOpts,
        ordered: true
      })
    );

    return this.parseList(inserted.map((doc) => doc.toObject()));
  }

  async markFailed({
    teamId,
    datasetId,
    collectionId,
    id,
    errorMsg,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    errorMsg: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const filter = this.buildFilter({
      id,
      teamId,
      datasetId,
      collectionId,
      status: 'active'
    });
    if (!filter) return false;

    const { matchedCount } = await this.model.updateOne(
      filter,
      { $set: { status: 'error', errorMsg } },
      txOpts
    );
    return matchedCount > 0;
  }

  async retryMany({
    teamId,
    datasetId,
    collectionId,
    taskId,
    includeActive = false,
    edit,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
    includeActive?: boolean;
    edit?: { q?: string; chunkIndex?: number };
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const filter = this.buildFilter({
      id: taskId,
      teamId,
      datasetId,
      collectionId,
      ...(includeActive ? {} : { status: 'error' })
    });
    if (!filter) return 0;

    const res = await this.model.updateMany(
      filter,
      {
        $set: {
          status: 'active',
          ...(edit?.q !== undefined && { q: edit.q }),
          ...(edit?.chunkIndex !== undefined && { chunkIndex: edit.chunkIndex })
        },
        $unset: { errorMsg: '' }
      },
      txOpts
    );
    return res.matchedCount ?? 0;
  }

  async deleteOne({
    id,
    teamId,
    datasetId,
    collectionId,
    status,
    tx
  }: {
    id: string;
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const filter = this.buildFilter({ id, teamId, datasetId, collectionId, status });
    if (!filter) return 0;

    return this.deleteOneCount(filter, txOpts);
  }

  async deleteMany({
    teamId,
    datasetId,
    datasetIds,
    collectionId,
    collectionIds,
    tx
  }: DatasetQaTrainingDeleteScope & { tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const filter = this.buildFilter({
      teamId,
      datasetId,
      datasetIds,
      collectionId,
      collectionIds
    });
    if (!filter || Object.keys(filter).length === 0) return 0;

    return this.deleteManyCount(filter, txOpts);
  }
}
