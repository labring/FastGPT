import type { FilterQuery } from 'mongoose';
import z from 'zod';
import { createEntityId, EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, MAX_MONGO_INSERT_CHUNK_SIZE } from '../../../mongo/query';
import { clampQueryLimit, omitUndefinedFields, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession, DbWriteOptions } from '../../../types';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  CreateDatasetParseChunkWriteSchema,
  DatasetParseChunkReadSchema,
  MAX_DATASET_PARSE_CHUNK_PAGE_SIZE,
  type CreateDatasetParseChunkWriteInput,
  type DatasetParseChunkBatchScope,
  type DatasetParseChunkDTO,
  type DatasetParseChunkDeleteScope,
  type DatasetParseChunkPromotionBatch,
  type DatasetParseChunkRepository,
  type DatasetParseChunkScanCursor
} from '../repo.type';
import { datasetParseChunkMongoCollection, type DatasetParseChunkMongoDoc } from './schema';

const DATASET_PARSE_CHUNK_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  datasetId: 1,
  collectionId: 1,
  parseRunId: 1,
  trainingRunId: 1,
  target: 1,
  seq: 1,
  q: 1,
  a: 1,
  imageId: 1,
  metadata: 1,
  chunkIndex: 1,
  draftIndexes: 1,
  indexStatus: 1,
  synonymVersion: 1,
  trainingIndexSize: 1,
  createdAt: 1
} as const;

const BATCH_SCOPE_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  collectionId: 1,
  parseRunId: 1,
  trainingRunId: 1,
  createdAt: 1
} as const;

const DatasetParseChunkBatchScopeSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  datasetId: EntityIdSchema,
  collectionId: EntityIdSchema,
  parseRunId: z.string().min(1),
  trainingRunId: optionalNullToUndefined(z.string().min(1)),
  createdAt: PersistedDateSchema
});

/** 估算单条暂存分块转正写入的 UTF-8 字节开销，供转正按字节预算切页，避免大文本 QA 块撑爆单事务上限。 */
const estimatePromotionChunkBytes = (item: DatasetParseChunkDTO): number => {
  let bytes = 256;
  if (item.q) bytes += Buffer.byteLength(item.q, 'utf8');
  if (item.a) bytes += Buffer.byteLength(item.a, 'utf8');
  if (item.imageId) bytes += Buffer.byteLength(item.imageId, 'utf8');
  if (item.draftIndexes) {
    for (const idx of item.draftIndexes) {
      bytes += 32 + Buffer.byteLength(idx.text, 'utf8');
    }
  }
  if (item.metadata !== undefined) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(item.metadata), 'utf8');
    } catch {
      bytes += 256;
    }
  }
  return bytes;
};

const ID_ONLY_PROJECTION = { _id: 1 } as const;
const DEFAULT_CLEANUP_BATCH_LIMIT = 500;

/** `dataset_parse_chunks` MongoDB 仓储实现（Phase 1A Mongo-first）。 */
export class MongoDatasetParseChunkRepository
  extends MongoRepositoryBase<DatasetParseChunkMongoDoc, typeof DatasetParseChunkReadSchema>
  implements DatasetParseChunkRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetParseChunkMongoCollection,
      readSchema: DatasetParseChunkReadSchema,
      runtime
    });
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetParseChunkWriteInput[];
  } & DbWriteOptions): Promise<number> {
    // 须在空数组早退前校验 tx 方言，保持混合 OceanBase 模式的 fail-closed 护栏一致。
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return 0;
    }

    const docs = items.map((item) => {
      const parsed = CreateDatasetParseChunkWriteSchema.parse(item);
      return {
        _id: this.oid(parsed._id ?? createEntityId()),
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        datasetId: this.oid(parsed.datasetId),
        collectionId: this.oid(parsed.collectionId),
        parseRunId: parsed.parseRunId,
        target: parsed.target ?? 'data',
        seq: parsed.seq,
        q: parsed.q ?? '',
        chunkIndex: parsed.chunkIndex ?? 0,
        createdAt: parsed.createdAt,
        ...omitUndefinedFields({
          trainingRunId: parsed.trainingRunId,
          indexStatus: parsed.indexStatus,
          a: parsed.a,
          imageId: parsed.imageId,
          metadata: parsed.metadata,
          draftIndexes: parsed.draftIndexes?.map((idx) => ({
            type: idx.type ?? DatasetDataIndexTypeEnum.custom,
            text: idx.text
          })),
          synonymVersion: parsed.synonymVersion,
          trainingIndexSize: parsed.trainingIndexSize
        })
      };
    });

    // 复用基类无水合分片批量直写，统一将重复 _id 等 E11000 冲突转换为 DbUniqueConflictError。
    return this.insertChunkedCount({
      docs,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts
    });
  }

  async listBatchForPromotion({
    teamId,
    datasetId,
    collectionId,
    parseRunId,
    limit,
    maxBytes,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    parseRunId: string;
    limit: number;
    maxBytes?: number;
    tx?: DbSession;
  }): Promise<DatasetParseChunkPromotionBatch> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null || !parseRunId) {
      return { items: [], hasMore: false };
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CLEANUP_BATCH_LIMIT,
      maxLimit: MAX_DATASET_PARSE_CHUNK_PAGE_SIZE
    });
    const safeMaxBytes =
      maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : undefined;

    // 多查 1 条以精确判断当前页是否为末页，避免整页边界时多跑一轮空事务。
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          parseRunId
        },
        DATASET_PARSE_CHUNK_PROJECTION,
        {
          ...readOpts,
          sort: { seq: 1 },
          limit: safeLimit + 1
        }
      )
      .lean();

    const candidateCount = Math.min(docs.length, safeLimit);
    const items: DatasetParseChunkDTO[] = [];
    let totalBytes = 0;

    // 转正读取必须逐行严格校验，禁止 Warn & Skip 静默丢弃损坏行导致缺页仍关闭解析状态。
    for (let i = 0; i < candidateCount; i += 1) {
      const parsed = this.parseRow(docs[i]);
      if (safeMaxBytes !== undefined) {
        const itemBytes = estimatePromotionChunkBytes(parsed);
        if (items.length > 0 && totalBytes + itemBytes > safeMaxBytes) {
          break;
        }
        totalBytes += itemBytes;
      }
      items.push(parsed);
    }

    return {
      items,
      hasMore: docs.length > items.length
    };
  }

  async deleteByIds({
    teamId,
    datasetId,
    collectionId,
    parseRunId,
    ids,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    parseRunId: string;
    ids: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    const idOids = this.validUniqueOids(ids);
    if (
      teamOid === null ||
      datasetOid === null ||
      collectionOid === null ||
      !parseRunId ||
      idOids.length === 0
    ) {
      return 0;
    }

    let deletedCount = 0;
    for (const chunk of this.chunkBatch(idOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      // 显式 hint 主键索引 `_id_`，避免百万分块时优化器误选 `fg_dpc_scope_run_seq` 触发每页 O(N) 全批次扫描。
      const res = await this.model.deleteMany(
        {
          _id: buildEqOrInFilter(chunk),
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          parseRunId
        },
        { ...txOpts, hint: { _id: 1 } }
      );
      deletedCount += res.deletedCount ?? 0;
    }
    return deletedCount;
  }

  async deleteBatchByParseRun({
    teamId,
    datasetId,
    collectionId,
    parseRunId,
    limit = DEFAULT_CLEANUP_BATCH_LIMIT,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    parseRunId: string;
    limit?: number;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const collectionOid = this.tryOid(collectionId);
    if (teamOid === null || datasetOid === null || collectionOid === null || !parseRunId) {
      return 0;
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CLEANUP_BATCH_LIMIT,
      maxLimit: MAX_DATASET_PARSE_CHUNK_PAGE_SIZE
    });

    const rows = await this.model
      .find(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          collectionId: collectionOid,
          parseRunId
        },
        ID_ONLY_PROJECTION,
        {
          ...readOpts,
          sort: { seq: 1 },
          limit: safeLimit
        }
      )
      .lean();
    if (rows.length === 0) {
      return 0;
    }

    // 显式 hint 主键索引 `_id_`，确保分页清理单批稳定 O(limit) 而不退化为 O(N^2)。
    const res = await this.model.deleteMany(
      {
        _id: { $in: rows.map((row) => row._id) },
        teamId: teamOid,
        datasetId: datasetOid,
        collectionId: collectionOid,
        parseRunId
      },
      { ...txOpts, hint: { _id: 1 } }
    );
    return res.deletedCount ?? 0;
  }

  async deleteBatchByScope({
    scope,
    limit = DEFAULT_CLEANUP_BATCH_LIMIT,
    tx
  }: {
    scope: DatasetParseChunkDeleteScope;
    limit?: number;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const filter: FilterQuery<DatasetParseChunkMongoDoc> = {};

    if (scope.teamId !== undefined) {
      const teamOid = this.tryOid(scope.teamId);
      if (teamOid === null) return 0;
      filter.teamId = teamOid;
    }

    const datasetScope = this.buildEntityScopeFilter({
      singleId: scope.datasetId,
      multiIds: scope.datasetIds
    });
    if (datasetScope === null) return 0;
    if (datasetScope !== undefined) {
      filter.datasetId = datasetScope;
    }

    const collectionScope = this.buildEntityScopeFilter({
      singleId: scope.collectionId,
      multiIds: scope.collectionIds
    });
    if (collectionScope === null) return 0;
    if (collectionScope !== undefined) {
      filter.collectionId = collectionScope;
    }

    if (
      filter.teamId === undefined &&
      filter.datasetId === undefined &&
      filter.collectionId === undefined
    ) {
      return 0;
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CLEANUP_BATCH_LIMIT,
      maxLimit: MAX_DATASET_PARSE_CHUNK_PAGE_SIZE
    });

    const rows = await this.model
      .find(filter, ID_ONLY_PROJECTION, {
        ...readOpts,
        limit: safeLimit
      })
      .lean();
    if (rows.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany({ _id: { $in: rows.map((row) => row._id) } }, txOpts);
    return res.deletedCount ?? 0;
  }

  async findExpiredBatchScope({
    before,
    after,
    excludeParseRunIds,
    tx
  }: {
    before: Date;
    after?: DatasetParseChunkScanCursor;
    excludeParseRunIds?: readonly string[];
    tx?: DbSession;
  }): Promise<DatasetParseChunkBatchScope | null> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const afterOid = after !== undefined ? this.tryOid(after.id) : undefined;
    if (afterOid === null) {
      return null;
    }

    const filter: FilterQuery<DatasetParseChunkMongoDoc> = {
      createdAt: { $lt: before },
      ...(excludeParseRunIds && excludeParseRunIds.length > 0
        ? { parseRunId: { $nin: [...excludeParseRunIds] } }
        : {}),
      ...(after !== undefined && afterOid !== undefined
        ? {
            $or: [
              { createdAt: { $gt: after.createdAt } },
              { createdAt: after.createdAt, _id: { $gt: afterOid } }
            ]
          }
        : {})
    };

    const row = await this.model
      .findOne(filter, BATCH_SCOPE_PROJECTION, {
        ...readOpts,
        sort: { createdAt: 1, _id: 1 }
      })
      .lean();
    if (row === null) {
      return null;
    }
    const parsed = this.parseRow(row, DatasetParseChunkBatchScopeSchema);
    return {
      teamId: parsed.teamId,
      datasetId: parsed.datasetId,
      collectionId: parsed.collectionId,
      parseRunId: parsed.parseRunId,
      ...(parsed.trainingRunId !== undefined ? { trainingRunId: parsed.trainingRunId } : {}),
      cursor: {
        createdAt: parsed.createdAt,
        id: parsed._id
      }
    };
  }
}
