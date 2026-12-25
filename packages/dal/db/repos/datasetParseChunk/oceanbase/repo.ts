import type { ExpressionBuilder, InsertObject } from 'kysely';
import z from 'zod';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { estimateDatasetChunkPayloadBytes } from '@fastgpt/global/core/dataset/utils';
import { isDbUniqueConflictError } from '../../../errors';
import {
  DEFAULT_OCEANBASE_DELETE_ID_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlBinaryIn,
  sqlOceanBaseExactSha256Match,
  sqlOceanBaseNullableJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import {
  CreateDatasetParseChunkWriteSchema,
  DatasetParseChunkReadSchema,
  MAX_DATASET_PARSE_CHUNK_PAGE_SIZE,
  type DatasetParseChunkDTO,
  type DatasetParseChunkRepository
} from '../repo.type';
import { DatasetParseChunkTableName, type DatasetParseChunkDatabase } from './table';

type Params<K extends keyof DatasetParseChunkRepository> = Parameters<
  DatasetParseChunkRepository[K]
>[0];
type ChunkExpression = ExpressionBuilder<
  DatasetParseChunkDatabase,
  typeof DatasetParseChunkTableName
>;
type ChunkInsert = InsertObject<DatasetParseChunkDatabase, typeof DatasetParseChunkTableName>;

const { _id, teamId, datasetId, collectionId, parseRunId, trainingRunId, createdAt } =
  DatasetParseChunkReadSchema.shape;
const BatchScopeSchema = z.object({
  _id,
  teamId,
  datasetId,
  collectionId,
  parseRunId,
  trainingRunId,
  createdAt
});

// 19 个写入列，每批最多 1216 个参数，且上游按字节预算拆分文档。
const INSERT_BATCH_SIZE = 64;
const READ_BATCH_SIZE = 32;
const PROMOTION_COLUMNS = [
  '_id',
  'team_id as teamId',
  'tmb_id as tmbId',
  'dataset_id as datasetId',
  'collection_id as collectionId',
  'parse_run_id as parseRunId',
  'training_run_id as trainingRunId',
  'target',
  'seq',
  'q',
  'a',
  'image_id as imageId',
  'metadata',
  'chunk_index as chunkIndex',
  'draft_indexes as draftIndexes',
  'index_status as indexStatus',
  'synonym_version as synonymVersion',
  'training_index_size as trainingIndexSize',
  'created_at as createdAt'
] as const;

const pageLimit = (limit?: number) =>
  clampQueryLimit(limit, {
    defaultLimit: 500,
    maxLimit: MAX_DATASET_PARSE_CHUNK_PAGE_SIZE
  });

/** 暂存分块在转正事务内按批次搬运，孤儿清理只读取归属和游标。 */
export class OceanBaseDatasetParseChunkRepository
  extends OceanBaseRepositoryBase<
    DatasetParseChunkDatabase,
    typeof DatasetParseChunkTableName,
    typeof DatasetParseChunkReadSchema
  >
  implements DatasetParseChunkRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetParseChunkTableName,
      readSchema: DatasetParseChunkReadSchema,
      runtime
    });
  }

  private runFilter(scope: Params<'countByParseRun'>) {
    const team = this.tryNormalizeId(scope.teamId);
    const dataset = this.tryNormalizeId(scope.datasetId);
    const collection = this.tryNormalizeId(scope.collectionId);
    if (!team || !dataset || !collection || !scope.parseRunId) return null;
    return (eb: ChunkExpression) =>
      eb.and([
        eb('team_id', '=', team),
        eb('dataset_id', '=', dataset),
        eb('collection_id', '=', collection),
        sqlOceanBaseExactSha256Match({
          hashColumn: 'parse_run_hash',
          valueColumn: 'parse_run_id',
          value: scope.parseRunId
        })
      ]);
  }

  async createMany({ items, tx }: Params<'createMany'>) {
    const db = this.db(tx);
    const rows = items.map((item): ChunkInsert => {
      const data = CreateDatasetParseChunkWriteSchema.parse(item);
      return {
        _id: this.normalizeId(data._id ?? createEntityId()),
        team_id: this.normalizeId(data.teamId),
        tmb_id: this.normalizeId(data.tmbId),
        dataset_id: this.normalizeId(data.datasetId),
        collection_id: this.normalizeId(data.collectionId),
        parse_run_id: sqlOceanBaseUtf8Bin(data.parseRunId),
        training_run_id: sqlOceanBaseNullableUtf8Bin(data.trainingRunId),
        target: data.target ?? 'data',
        seq: data.seq,
        q: sqlOceanBaseUtf8Bin(data.q ?? ''),
        a: sqlOceanBaseNullableUtf8Bin(data.a),
        image_id: sqlOceanBaseNullableUtf8Bin(data.imageId),
        metadata: sqlOceanBaseNullableJson(data.metadata),
        chunk_index: data.chunkIndex ?? 0,
        draft_indexes: sqlOceanBaseNullableJson(
          data.draftIndexes?.map(({ type, text }) => ({
            type: type ?? DatasetDataIndexTypeEnum.custom,
            text
          }))
        ),
        index_status: data.indexStatus ?? null,
        synonym_version: data.synonymVersion ?? null,
        training_index_size: data.trainingIndexSize ?? null,
        created_at: data.createdAt
      };
    });
    let inserted = 0;
    // 单条 INSERT 冲突会回滚整条语句。非事务下仅重放失败分片至首个重复键，保留 Mongo ordered 写入的成功前缀。
    for (const batch of this.chunkBatch(rows, INSERT_BATCH_SIZE)) {
      try {
        const result = await this.withUniqueConflict(() =>
          db.insertInto(DatasetParseChunkTableName).values(batch).executeTakeFirst()
        );
        inserted += Number(result.numInsertedOrUpdatedRows ?? 0n);
      } catch (error) {
        if (!isDbUniqueConflictError(error) || this.isInActiveTransaction(tx) || batch.length === 1)
          throw error;
        inserted += await this.insertChunked({ rows: batch, chunkSize: 1, tx });
      }
    }
    return inserted;
  }

  async listBatchForPromotion(params: Params<'listBatchForPromotion'>) {
    const db = this.readDb({ tx: params.tx });
    const filter = this.runFilter(params);
    const items: DatasetParseChunkDTO[] = [];
    if (!filter) return { items, hasMore: false };
    const limit = pageLimit(params.limit);
    const budget =
      params.maxBytes && Number.isFinite(params.maxBytes) && params.maxBytes > 0
        ? params.maxBytes
        : undefined;
    let bytes = 0;
    // 带预算时分小页读取，不能一次将整批 QA 正文载入内存。同 seq 以 _id 续读。
    const query = db
      .selectFrom(DatasetParseChunkTableName)
      .select(PROMOTION_COLUMNS)
      .where(filter)
      .orderBy('seq')
      .orderBy('_id');
    while (true) {
      const last = items.at(-1);
      const take = Math.min(
        limit + 1 - items.length,
        budget === undefined ? limit + 1 : READ_BATCH_SIZE
      );
      const rows = await (
        last
          ? query.where((eb) =>
              eb.or([
                eb('seq', '>', last.seq),
                eb.and([eb('seq', '=', last.seq), eb('_id', '>', last._id)])
              ])
            )
          : query
      )
        .limit(take)
        .execute();
      for (const row of rows) {
        if (items.length === limit) return { items, hasMore: true };
        const item = this.parseRow({
          ...row,
          metadata: parseOceanBaseJsonColumn(row.metadata),
          draftIndexes: parseOceanBaseJsonColumn(row.draftIndexes)
        });
        if (budget !== undefined) {
          bytes += estimateDatasetChunkPayloadBytes({
            q: item.q,
            a: item.a,
            imageId: item.imageId,
            indexes: item.draftIndexes,
            metadata: item.metadata
          });
          if (items.length > 0 && bytes > budget) return { items, hasMore: true };
        }
        items.push(item);
      }
      if (rows.length < take) return { items, hasMore: false };
    }
  }

  async countByParseRun(params: Params<'countByParseRun'>) {
    const db = this.readDb({ tx: params.tx });
    const filter = this.runFilter(params);
    if (!filter) return 0;
    const row = await db
      .selectFrom(DatasetParseChunkTableName)
      .select((eb) => eb.fn.countAll().as('total'))
      .where(filter)
      .executeTakeFirstOrThrow();
    return Number(row.total);
  }

  async deleteByIds(params: Params<'deleteByIds'>) {
    const db = this.db(params.tx);
    const filter = this.runFilter(params);
    if (!filter) return 0;
    let deleted = 0;
    for (const ids of this.chunkBatch(
      toUniqueEntityIds(params.ids),
      DEFAULT_OCEANBASE_DELETE_ID_CHUNK_SIZE
    )) {
      const result = await db
        .deleteFrom(DatasetParseChunkTableName)
        .where('_id', 'in', ids)
        .where(filter)
        .executeTakeFirst();
      deleted += Number(result.numDeletedRows);
    }
    return deleted;
  }

  async deleteBatchByParseRun(params: Params<'deleteBatchByParseRun'>) {
    const db = this.db(params.tx);
    const filter = this.runFilter(params);
    if (!filter) return 0;
    const result = await db
      .deleteFrom(DatasetParseChunkTableName)
      .where(filter)
      .orderBy('seq')
      .orderBy('_id')
      .limit(pageLimit(params.limit))
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  async deleteBatchByScope({ scope, limit, tx }: Params<'deleteBatchByScope'>) {
    const db = this.db(tx);
    const team = this.parseOptionalEntityId(scope.teamId);
    const datasets = resolveEntityIdScope({
      singleId: scope.datasetId,
      multiIds: scope.datasetIds
    });
    const collections = resolveEntityIdScope({
      singleId: scope.collectionId,
      multiIds: scope.collectionIds
    });
    if (
      !team.valid ||
      datasets === null ||
      collections === null ||
      (!team.id && !datasets && !collections)
    )
      return 0;

    // 两组 IN 各占一半，预留 team_id 和 LIMIT；所有组合共用同一个删除上限。
    const size = Math.floor((DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 2) / 2);
    const max = pageLimit(limit);
    let deleted = 0;
    for (const ds of datasets ? this.chunkBatch(datasets, size) : [undefined]) {
      for (const cs of collections ? this.chunkBatch(collections, size) : [undefined]) {
        let query = db.deleteFrom(DatasetParseChunkTableName);
        if (team.id) query = query.where('team_id', '=', team.id);
        if (ds) query = query.where('dataset_id', 'in', ds);
        if (cs) query = query.where('collection_id', 'in', cs);
        const result = await query.limit(max - deleted).executeTakeFirst();
        deleted += Number(result.numDeletedRows);
        if (deleted >= max) return deleted;
      }
    }
    return deleted;
  }

  async findExpiredBatchScope({
    before,
    after,
    excludeParseRunIds = [],
    tx
  }: Params<'findExpiredBatchScope'>) {
    const db = this.readDb({ tx });
    const afterId = after && this.tryNormalizeId(after.id);
    if (afterId === null) return null;
    const excluded = new Set(excludeParseRunIds);
    const bounded = [...excluded].slice(0, DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 5);
    let query = db
      .selectFrom(DatasetParseChunkTableName)
      .select([
        '_id',
        'team_id as teamId',
        'dataset_id as datasetId',
        'collection_id as collectionId',
        'parse_run_id as parseRunId',
        'training_run_id as trainingRunId',
        'created_at as createdAt'
      ])
      .where('created_at', '<', before)
      .orderBy('created_at')
      .orderBy('_id');
    if (bounded.length) query = query.where((eb) => eb.not(sqlBinaryIn('parse_run_id', bounded)));
    // 正常巡检最多排除 200 批。超出 SQL 预算时按稳定游标继续扫，不能拆成多次独立 NOT IN 后取最小值。
    const take = excluded.size > bounded.length ? READ_BATCH_SIZE : 1;
    let cursor = after && afterId ? { createdAt: after.createdAt, id: afterId } : undefined;
    while (true) {
      const current = cursor;
      const rows = await (
        current
          ? query.where((eb) =>
              eb.or([
                eb('created_at', '>', current.createdAt),
                eb.and([eb('created_at', '=', current.createdAt), eb('_id', '>', current.id)])
              ])
            )
          : query
      )
        .limit(take)
        .execute();
      for (const row of rows) {
        if (excluded.has(row.parseRunId)) continue;
        const data = this.parseRow(row, BatchScopeSchema);
        return {
          teamId: data.teamId,
          datasetId: data.datasetId,
          collectionId: data.collectionId,
          parseRunId: data.parseRunId,
          ...(data.trainingRunId !== undefined ? { trainingRunId: data.trainingRunId } : {}),
          cursor: { createdAt: data.createdAt, id: data._id }
        };
      }
      const last = rows.at(-1);
      if (!last || rows.length < take) return null;
      cursor = { createdAt: last.createdAt, id: last._id };
    }
  }
}
