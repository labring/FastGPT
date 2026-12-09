import type { AnyBulkWriteOperation, Types } from 'mongoose';
import type z from 'zod';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, normalizeMongoNumericFields } from '../../../mongo/query';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  DatasetDataTextSearchHitReadSchema,
  MAX_DATASET_DATA_TEXT_SEARCH_LIMIT,
  UpsertDatasetDataTextWriteSchema,
  type DatasetDataTextRepository,
  type DatasetDataTextSearchHitDTO,
  type UpsertDatasetDataTextWriteInput
} from '../repo.type';
import { datasetDataTextMongoCollection, type DatasetDataTextMongoDoc } from './schema';

/** 单批 upsert 上限：单条 `fullTextToken` 文本可能较大，保持 50 条分片避免逼近 16MB BSON 命令上限。 */
export const DATASET_DATA_TEXT_UPSERT_CHUNK_SIZE = 50;

/** 非 CSOT 场景按库删文超时预算（与既有 `delDatasetRelevantData` 300s 超时一致）。 */
const DATASET_DATA_TEXT_DELETE_MAX_TIME_MS = 300_000;

type ParsedUpsertDatasetDataText = z.output<typeof UpsertDatasetDataTextWriteSchema>;

/** DatasetDataText 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoDatasetDataTextRepository
  extends MongoRepositoryBase<DatasetDataTextMongoDoc, typeof DatasetDataTextSearchHitReadSchema>
  implements DatasetDataTextRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetDataTextMongoCollection,
      readSchema: DatasetDataTextSearchHitReadSchema,
      runtime
    });
  }

  async search({
    teamId,
    datasetIds,
    searchText,
    limit,
    forbidCollectionIds,
    filterCollectionIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetIds: readonly string[];
    searchText: string;
    limit: number;
    forbidCollectionIds?: readonly string[];
    filterCollectionIds?: readonly string[];
  } & DbReadOptions): Promise<DatasetDataTextSearchHitDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    // 兼容旧全文检索 `readFromSecondary` 语义：非活跃事务路径显式指定 `readConcern: { level: 'local' }`，
    // 避免连接默认 `linearizable` 等读关注级别在从节点或聚合查询上触发 10107 / 命令拒绝；
    // 活跃事务内保留事务自身读关注级别（如 snapshot / majority），禁止下发单条命令 readConcern。
    const aggregateOpts = this.isInActiveTransaction(readOpts)
      ? readOpts
      : {
          ...readOpts,
          readConcern: { level: 'local' as const }
        };
    const normalizedQuery = searchText.trim();
    if (normalizedQuery.length === 0 || !Number.isFinite(limit) || limit <= 0) {
      return [];
    }

    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const datasetOids = this.validUniqueOids(datasetIds);
    if (datasetOids.length === 0) {
      return [];
    }

    const normalizedForbidIds = toUniqueEntityIds(forbidCollectionIds ?? []);
    const collectionFilter = (():
      | Types.ObjectId
      | { $in: Types.ObjectId[] }
      | { $nin: Types.ObjectId[] }
      | undefined
      | null => {
      if (filterCollectionIds !== undefined) {
        const forbidSet = new Set(normalizedForbidIds);
        const allowedIds = toUniqueEntityIds(filterCollectionIds).filter(
          (id) => !forbidSet.has(id)
        );
        if (allowedIds.length === 0) {
          return null;
        }
        return buildEqOrInFilter(allowedIds.map((id) => this.oid(id)));
      }
      if (normalizedForbidIds.length > 0) {
        return { $nin: normalizedForbidIds.map((id) => this.oid(id)) };
      }
      return undefined;
    })();
    if (collectionFilter === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 50,
      maxLimit: MAX_DATASET_DATA_TEXT_SEARCH_LIMIT
    });

    const rows = await this.model.aggregate(
      [
        {
          $match: {
            teamId: teamOid,
            $text: { $search: normalizedQuery },
            datasetId: buildEqOrInFilter(datasetOids),
            ...(collectionFilter !== undefined ? { collectionId: collectionFilter } : {})
          }
        },
        { $sort: { score: { $meta: 'textScore' }, _id: 1 } },
        { $limit: safeLimit },
        {
          $project: {
            _id: 1,
            collectionId: 1,
            dataId: 1,
            score: { $meta: 'textScore' }
          }
        }
      ],
      aggregateOpts
    );

    const normalizedRows = rows.map((row) => normalizeMongoNumericFields(row, ['score']));
    return this.parseList(normalizedRows);
  }

  async upsertMany({
    items,
    tx
  }: { items: readonly UpsertDatasetDataTextWriteInput[] } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return;
    }

    // `dataId` 索引为非唯一 hashed 索引；同批重复 `dataId` 先去重（后者覆盖前者），避免无序批写插入重复行。
    const dedupedByDataId = new Map<string, ParsedUpsertDatasetDataText>();
    for (const item of items) {
      const parsed = UpsertDatasetDataTextWriteSchema.parse(item);
      dedupedByDataId.set(parsed.dataId, parsed);
    }

    const operations: AnyBulkWriteOperation<DatasetDataTextMongoDoc>[] = Array.from(
      dedupedByDataId.values(),
      (item) => {
        const dataOid = this.oid(item.dataId);
        return {
          updateOne: {
            filter: { dataId: dataOid },
            update: {
              $set: {
                teamId: this.oid(item.teamId),
                datasetId: this.oid(item.datasetId),
                collectionId: this.oid(item.collectionId),
                fullTextToken: item.fullTextToken
              },
              $setOnInsert: {
                _id: this.oid(createEntityId()),
                dataId: dataOid
              }
            },
            upsert: true
          }
        };
      }
    );

    const ordered = this.isInActiveTransaction(txOpts);
    for (const chunk of this.chunkBatch(operations, DATASET_DATA_TEXT_UPSERT_CHUNK_SIZE)) {
      await this.withUniqueConflict(() =>
        this.model.bulkWrite(chunk, {
          ...txOpts,
          ordered
        })
      );
    }
  }

  async deleteByDataId({ dataId, tx }: { dataId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const dataOid = this.tryOid(dataId);
    if (dataOid === null) {
      return 0;
    }

    return this.deleteManyCount({ dataId: dataOid }, txOpts);
  }

  async deleteByDatasetIds({
    teamId,
    datasetIds,
    tx
  }: {
    teamId: string;
    datasetIds: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const datasetOids = this.validUniqueOids(datasetIds);
    if (datasetOids.length === 0) {
      return 0;
    }

    // CSOT 事务（runInTransaction）已由会话级 timeoutContext 统一管控超时，避免再叠显式 maxTimeMS；
    // mongodb@6.20.0 在非 CSOT 会话（含 mongoSessionRun 的 maxCommitTimeMS 事务与普通 ClientSession）下
    // 会将 timeoutContext 初始化为 null，因此必须同时排除 null 与 undefined，并核验 csotEnabled()。
    const timeoutContext =
      txOpts.session !== undefined && 'timeoutContext' in txOpts.session
        ? txOpts.session.timeoutContext
        : null;
    const hasCsotTimeout =
      timeoutContext !== null &&
      timeoutContext !== undefined &&
      (typeof timeoutContext !== 'object' ||
        !('csotEnabled' in timeoutContext) ||
        typeof timeoutContext.csotEnabled !== 'function' ||
        timeoutContext.csotEnabled() === true);
    const deleteOpts = hasCsotTimeout
      ? txOpts
      : { ...txOpts, maxTimeMS: DATASET_DATA_TEXT_DELETE_MAX_TIME_MS };

    let deleted = 0;
    // 逐 datasetId 顺序删除，控制单次删库规模并命中 `{ teamId: 1, datasetId: 1, collectionId: 1 }` 索引前缀。
    for (const datasetOid of datasetOids) {
      const res = await this.model.deleteMany(
        { teamId: teamOid, datasetId: datasetOid },
        deleteOpts
      );
      deleted += res.deletedCount ?? 0;
    }
    return deleted;
  }

  async deleteByCollectionIds({
    teamId,
    datasetIds,
    collectionIds,
    tx
  }: {
    teamId: string;
    datasetIds: readonly string[];
    collectionIds: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const datasetOids = this.validUniqueOids(datasetIds);
    const collectionOids = this.validUniqueOids(collectionIds);
    if (datasetOids.length === 0 || collectionOids.length === 0) {
      return 0;
    }

    let deleted = 0;
    for (const datasetChunk of this.chunkBatch(datasetOids)) {
      const datasetFilter = buildEqOrInFilter(datasetChunk);
      deleted += await this.deleteManyByInChunks({
        values: collectionOids,
        txOpts,
        buildFilter: (collectionFilter) => ({
          teamId: teamOid,
          datasetId: datasetFilter,
          collectionId: collectionFilter
        })
      });
    }
    return deleted;
  }

  async clearAll({ tx }: DbWriteOptions = {}): Promise<number> {
    const txOpts = this.txOpts(tx);
    return this.deleteManyCount({}, txOpts);
  }
}
