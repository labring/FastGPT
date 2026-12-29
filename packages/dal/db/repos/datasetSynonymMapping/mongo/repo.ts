import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { MongoRepositoryBase } from '../../../mongo/base';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateDatasetSynonymMappingWriteSchema,
  DatasetSynonymMappingDomainReadSchema,
  DEFAULT_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
  MAX_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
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

  /** 同一团队、知识库及版本内，标准化术语已有唯一索引。 */
  async findExportPage({
    teamId,
    datasetId,
    fileVersion,
    cursor,
    tx
  }: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    cursor?: string;
    tx?: DbSession;
  }) {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (!teamOid || !datasetOid) throw new RangeError('Invalid dataset');
    return this.findKeysetPage({
      filter: {
        teamId: teamOid,
        datasetId: datasetOid,
        fileVersion,
        ...(cursor !== undefined ? { normalizedStandardizedTerm: { $gt: cursor } } : {})
      },
      projection: { _id: 0, normalizedStandardizedTerm: 1, standardizedTerm: 1, synonymTerms: 1 },
      sort: { normalizedStandardizedTerm: 1 },
      defaultLimit: 250,
      maxLimit: 250,
      cursorSchema: DatasetSynonymMappingDomainReadSchema.pick({
        normalizedStandardizedTerm: true
      }).transform((row) => row.normalizedStandardizedTerm),
      readSchema: DatasetSynonymMappingDomainReadSchema.pick({
        standardizedTerm: true,
        synonymTerms: true
      }),
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: true });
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

    const docs = await this.model
      .find(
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
      )
      .lean();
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
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: true });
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

    const escapedSearch = search ? replaceRegChars(search) : undefined;
    const filter = {
      teamId: teamOid,
      datasetId: datasetOid,
      fileVersion,
      ...(escapedSearch ? { allTerms: { $regex: escapedSearch, $options: 'i' } } : {})
    };

    return this.findOffsetPage({
      filter,
      projection: DATASET_SYNONYM_MAPPING_PROJECTION,
      sort: { normalizedStandardizedTerm: 1 },
      offset,
      limit,
      defaultLimit: DEFAULT_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
      maxLimit: MAX_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (
      teamOid === null ||
      datasetOid === null ||
      (fileVersion !== undefined && (!Number.isInteger(fileVersion) || fileVersion <= 0))
    ) {
      return 0;
    }

    return this.model.countDocuments(
      {
        teamId: teamOid,
        datasetId: datasetOid,
        ...(fileVersion !== undefined && { fileVersion })
      },
      readOpts
    );
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetSynonymMappingWriteInput[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);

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

    // 同义词上传单次可达 10,000 行且调用方不消费返回 DTO，走无水合分片直写消除事务内水合/解析开销。
    return this.insertChunkedCount({
      docs: docsToInsert,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts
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

    const datasetFilter = this.buildEntityScopeFilter({
      singleId: datasetId,
      multiIds: datasetIds
    });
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
