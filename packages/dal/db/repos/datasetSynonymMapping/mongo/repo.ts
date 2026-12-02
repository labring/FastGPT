import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { Types } from 'mongoose';
import { buildEqOrInFilter, MongoRepositoryBase } from '../../../mongo/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateDatasetSynonymMappingWriteSchema,
  DatasetSynonymMappingDomainReadSchema,
  type CreateDatasetSynonymMappingWriteInput,
  type DatasetSynonymMappingDeleteScope,
  type DatasetSynonymMappingDomainDTO,
  type DatasetSynonymMappingRepository
} from '../repo.type';
import { datasetSynonymMappingMongoCollection, type DatasetSynonymMappingMongoDoc } from './schema';

const DATASET_SYNONYM_MAPPING_PROJECTION = {
  _id: 1,
  logicalMappingId: 1,
  teamId: 1,
  datasetId: 1,
  synonymFileId: 1,
  fileVersion: 1,
  standardizedTerm: 1,
  normalizedStandardizedTerm: 1,
  synonymTerms: 1,
  normalizedSynonymTerms: 1,
  allTerms: 1,
  fingerprint: 1,
  createTime: 1,
  updateTime: 1
} as const;

const DEFAULT_SEARCH_PAGE_LIMIT = 20;
const MAX_SEARCH_PAGE_LIMIT = 100;

/** DatasetSynonymMapping 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoDatasetSynonymMappingRepository
  extends MongoRepositoryBase<
    DatasetSynonymMappingMongoDoc,
    typeof DatasetSynonymMappingDomainReadSchema
  >
  implements DatasetSynonymMappingRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetSynonymMappingMongoCollection,
      readSchema: DatasetSynonymMappingDomainReadSchema,
      runtime
    });
  }

  private buildDatasetScopeFilter(
    datasetId?: string,
    datasetIds?: readonly string[]
  ): Types.ObjectId | { $in: Types.ObjectId[] } | undefined | null {
    let singleOid: Types.ObjectId | undefined;
    if (datasetId !== undefined) {
      const parsed = this.tryOid(datasetId);
      if (parsed === null) {
        return null;
      }
      singleOid = parsed;
    }

    let validMulti: Types.ObjectId[] | undefined;
    if (datasetIds !== undefined) {
      validMulti = this.validUniqueOids(datasetIds);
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

  async listByVersion({
    teamId,
    datasetId,
    fileVersion,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymMappingDomainDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (
      teamOid === null ||
      datasetOid === null ||
      !Number.isInteger(fileVersion) ||
      fileVersion <= 0
    ) {
      return [];
    }

    const query = this.model.find(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        fileVersion
      },
      DATASET_SYNONYM_MAPPING_PROJECTION,
      {
        ...readOpts,
        sort: { normalizedStandardizedTerm: 1 }
      }
    );
    if (readOpts.session === undefined && !useReadReplica) {
      query.read('primary');
    }

    const docs = await query.lean();
    return this.parseList(docs);
  }

  async searchPage({
    teamId,
    datasetId,
    fileVersion,
    search,
    offset,
    limit,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    search?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: DatasetSynonymMappingDomainDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (
      teamOid === null ||
      datasetOid === null ||
      !Number.isInteger(fileVersion) ||
      fileVersion <= 0
    ) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_SEARCH_PAGE_LIMIT,
      maxLimit: MAX_SEARCH_PAGE_LIMIT
    });
    const escapedSearch = search?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filter = {
      teamId: teamOid,
      datasetId: datasetOid,
      fileVersion,
      ...(escapedSearch ? { allTerms: { $regex: escapedSearch, $options: 'i' } } : {})
    };

    const [total, docs] = await this.runReadPair({
      tx,
      runFirst: () => {
        const countQuery = this.model.countDocuments(filter, readOpts);
        if (readOpts.session === undefined && !useReadReplica) {
          countQuery.read('primary');
        }
        return countQuery;
      },
      runSecond: () => {
        const findQuery = this.model.find(filter, DATASET_SYNONYM_MAPPING_PROJECTION, {
          ...readOpts,
          sort: { normalizedStandardizedTerm: 1 },
          skip: safeOffset,
          limit: safeLimit
        });
        if (readOpts.session === undefined && !useReadReplica) {
          findQuery.read('primary');
        }
        return findQuery.lean();
      }
    });

    return {
      total,
      list: this.parseList(docs)
    };
  }

  async count({
    teamId,
    datasetId,
    fileVersion,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    fileVersion?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (
      teamOid === null ||
      datasetOid === null ||
      (fileVersion !== undefined && (!Number.isInteger(fileVersion) || fileVersion <= 0))
    ) {
      return 0;
    }

    const query = this.model.countDocuments(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        ...(fileVersion !== undefined && { fileVersion })
      },
      readOpts
    );
    if (readOpts.session === undefined && !useReadReplica) {
      query.read('primary');
    }
    return query;
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetSynonymMappingWriteInput[];
    tx?: DbSession;
  }): Promise<DatasetSynonymMappingDomainDTO[]> {
    this.txOpts(tx);

    const now = new Date();
    const docsToInsert = items.map((item) => {
      const parsed = CreateDatasetSynonymMappingWriteSchema.parse(item);
      return {
        _id: this.oid(parsed._id ?? createEntityId()),
        logicalMappingId: this.oid(parsed.logicalMappingId ?? createEntityId()),
        teamId: this.oid(parsed.teamId),
        datasetId: this.oid(parsed.datasetId),
        synonymFileId: this.oid(parsed.synonymFileId),
        fileVersion: parsed.fileVersion,
        standardizedTerm: parsed.standardizedTerm,
        normalizedStandardizedTerm: parsed.normalizedStandardizedTerm,
        synonymTerms: parsed.synonymTerms,
        normalizedSynonymTerms: parsed.normalizedSynonymTerms,
        allTerms: parsed.allTerms,
        fingerprint: parsed.fingerprint,
        createTime: parsed.createTime ?? now,
        updateTime: parsed.updateTime ?? now
      };
    });

    return this.insertChunked({
      docs: docsToInsert,
      tx
    });
  }

  async deleteBelowVersion({
    teamId,
    datasetId,
    beforeVersion,
    tx
  }: {
    teamId: string;
    datasetId: string;
    beforeVersion: number;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (
      teamOid === null ||
      datasetOid === null ||
      !Number.isInteger(beforeVersion) ||
      beforeVersion <= 0
    ) {
      return 0;
    }

    return this.deleteManyCount(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        fileVersion: { $lt: beforeVersion }
      },
      txOpts
    );
  }

  async deleteByDatasets({
    teamId,
    datasetId,
    datasetIds,
    tx
  }: DatasetSynonymMappingDeleteScope & { tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const datasetFilter = this.buildDatasetScopeFilter(datasetId, datasetIds);
    if (datasetFilter === null || datasetFilter === undefined) {
      return 0;
    }

    return this.deleteManyCount(
      {
        teamId: teamOid,
        datasetId: datasetFilter
      },
      txOpts
    );
  }
}
