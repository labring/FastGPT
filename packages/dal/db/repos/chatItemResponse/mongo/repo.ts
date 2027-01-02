import { mongo, type FilterQuery, type ProjectionType } from 'mongoose';
import type z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { DbConfigurationError, DbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildChatSourceTypeFilter } from '../../../mongo/chatSource';
import { isPureMongoDuplicateKeyBulkError } from '../../../mongo/errors';
import { buildEqOrInFilter, normalizeMongoNumericFields } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE,
  ChatItemResponseItemReadSchema,
  ChatItemResponsePointsAggregateRowSchema,
  ChatItemResponsePreviewItemReadSchema,
  ChatItemResponseQuoteAuthItemReadSchema,
  ChatItemResponseReadModeSchema,
  ChatItemResponseReadSchema,
  CreateChatItemResponseWriteSchema,
  type ChatItemResponseItemDTO,
  type ChatItemResponsePreviewItemDTO,
  type ChatItemResponseQuoteAuthItemDTO,
  type ChatItemResponseReadMode,
  type ChatItemResponseRepository,
  type ChatItemResponseSourceScope,
  type CreateChatItemResponseWriteInput
} from '../repo.type';
import { chatItemResponseMongoCollection, type ChatItemResponseMongoDoc } from './schema';

const CHAT_ITEM_RESPONSE_OFFLOAD_DELETE_MAX_LIMIT = 2000;
// MongoDB 16 MiB 单文档 BSON 硬上限
const MAX_MONGO_BSON_DOC_BYTES = 16 * 1024 * 1024;

const CHAT_ITEM_RESPONSE_FULL_ITEM_PROJECTION: ProjectionType<ChatItemResponseMongoDoc> = {
  _id: 1,
  chatItemDataId: 1,
  data: 1,
  offloadKey: 1
};

/**
 * 聊天列表预览只需要从 nodeResponse rows 中提取标签和错误摘要：
 * 不拉取 `historyPreview`、`error`、`toolRes.result` 等大字段，避免列表查询传输膨胀。
 */
const CHAT_ITEM_RESPONSE_PREVIEW_PROJECTION: ProjectionType<ChatItemResponseMongoDoc> = {
  _id: 1,
  chatItemDataId: 1,
  'data.id': 1,
  'data.parentId': 1,
  'data.moduleType': 1,
  'data.moduleName': 1,
  'data.runId': 1,
  'data.runEpoch': 1,
  'data.quoteList.id': 1,
  'data.quoteList.collectionId': 1,
  'data.quoteList.collectionType': 1,
  'data.quoteList.datasetId': 1,
  'data.quoteList.sourceId': 1,
  'data.quoteList.sourceName': 1,
  'data.quoteList.externalSource': 1,
  'data.quoteList.chunkIndex': 1,
  'data.quoteList.score': 1,
  'data.quoteList.metadata': 1,
  'data.toolId': 1,
  'data.toolRes.citeLinks': 1,
  'data.errorText': 1,
  'data.errorCaptured': 1,
  'data.isToolCall': 1
};

/**
 * 引文鉴权只需要拼树所需节点身份、节点类型、`quoteList(id/collectionId)` 及嵌套子节点列表：
 * 对平铺节点行在数据库侧剔除 `historyPreview`、`toolRes`、`retrievalResults`、`error` 等大字段；
 * 兼容嵌套子响应数组在投影层整体保留以支持任意递归深度，并在读取边界由 `ChatItemResponseQuoteAuthDataSchema` 裁剪。
 */
const CHAT_ITEM_RESPONSE_QUOTE_AUTH_PROJECTION: ProjectionType<ChatItemResponseMongoDoc> = {
  _id: 1,
  chatItemDataId: 1,
  'data.id': 1,
  'data.parentId': 1,
  'data.moduleType': 1,
  'data.runId': 1,
  'data.runEpoch': 1,
  'data.quoteList.id': 1,
  'data.quoteList.collectionId': 1,
  'data.quoteList.datasetId': 1,
  'data.quoteList.externalSource.documentId': 1,
  'data.quoteList.externalSource.chunkId': 1,
  'data.quoteList.externalSource.capabilities': 1,
  'data.quoteList.externalTargetFingerprint': 1,
  'data.quoteList.chunkIndex': 1,
  'data.quoteList.sourceName': 1,
  ...Object.fromEntries(childrenResponseFields.map((field) => [`data.${field}`, 1] as const))
};

const extractBulkInsertedCount = (error: unknown): number => {
  if (typeof error !== 'object' || error === null) {
    return 0;
  }
  if (
    'insertedCount' in error &&
    typeof error.insertedCount === 'number' &&
    Number.isInteger(error.insertedCount) &&
    error.insertedCount >= 0
  ) {
    return error.insertedCount;
  }
  if ('result' in error && typeof error.result === 'object' && error.result !== null) {
    if (
      'insertedCount' in error.result &&
      typeof error.result.insertedCount === 'number' &&
      Number.isInteger(error.result.insertedCount) &&
      error.result.insertedCount >= 0
    ) {
      return error.result.insertedCount;
    }
    if (
      'nInserted' in error.result &&
      typeof error.result.nInserted === 'number' &&
      Number.isInteger(error.result.nInserted) &&
      error.result.nInserted >= 0
    ) {
      return error.result.nInserted;
    }
  }
  return 0;
};

/** ChatItemResponse 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoChatItemResponseRepository
  extends MongoRepositoryBase<ChatItemResponseMongoDoc, typeof ChatItemResponseReadSchema>
  implements ChatItemResponseRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatItemResponseMongoCollection,
      readSchema: ChatItemResponseReadSchema,
      runtime
    });
  }

  private mapCreateItemToDoc(item: CreateChatItemResponseWriteInput, now: Date) {
    const parsed = CreateChatItemResponseWriteSchema.parse(item);
    return {
      _id: this.oid(parsed._id ?? createEntityId()),
      teamId: this.oid(parsed.teamId),
      sourceType: parsed.sourceType,
      appId: this.oid(parsed.sourceId),
      chatId: parsed.chatId,
      chatItemDataId: parsed.chatItemDataId,
      data: parsed.data,
      ...(parsed.offloadKey ? { offloadKey: parsed.offloadKey } : {}),
      time: parsed.time ?? now
    };
  }

  exceedsWriteRowSizeLimit(item: CreateChatItemResponseWriteInput): boolean {
    try {
      const doc = this.mapCreateItemToDoc(item, item.time ?? new Date());
      // 对齐 mongodb@6.20.0 BulkOperationBase.addToOperationsList（ignoreUndefined: false 且 >= 16 MiB 拒写）
      return (
        mongo.BSON.calculateObjectSize(doc, { ignoreUndefined: false }) >= MAX_MONGO_BSON_DOC_BYTES
      );
    } catch {
      return true;
    }
  }

  private buildSourceFilter({
    sourceType,
    sourceId
  }: ChatItemResponseSourceScope): FilterQuery<ChatItemResponseMongoDoc> | null {
    const filter = buildChatSourceTypeFilter(sourceType);
    const appId = this.tryOid(sourceId);
    return appId === null ? null : { appId, ...filter };
  }

  async createMany({
    items,
    ignoreDuplicateIds = false,
    tx
  }: {
    items: readonly CreateChatItemResponseWriteInput[];
    ignoreDuplicateIds?: boolean;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    if (ignoreDuplicateIds && inActiveTransaction) {
      throw new RangeError(
        'ChatItemResponseRepository.createMany does not allow ignoreDuplicateIds inside a transaction'
      );
    }
    if (items.length === 0) {
      return 0;
    }

    const now = new Date();
    const docsToInsert = items.map((item) => this.mapCreateItemToDoc(item, now));

    // 非活跃事务追加写入沿用原 writePrimary（w:1, journal:false）；活跃事务内严禁传单语句 writeConcern。
    // 开启 ignoreUndefined 保留旧版 Mongoose Model.create 对可选字段（如 childrenResponses: undefined）省略落库的语义，
    // 防止原生驱动将其序列化为 BSON null 破坏详情 Schema 与增量拼树。
    const baseInsertOpts = inActiveTransaction
      ? { ...txOpts, ignoreUndefined: true }
      : { ...txOpts, writeConcern: { w: 1 as const, journal: false }, ignoreUndefined: true };

    let insertedCount = 0;
    for (const chunk of this.chunkBatch(docsToInsert, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
      if (ignoreDuplicateIds) {
        try {
          const res = await this.model.collection.insertMany(chunk, {
            ...baseInsertOpts,
            ordered: false
          });
          insertedCount += res.insertedCount ?? chunk.length;
        } catch (error) {
          // 仅放行纯粹由主键 `_id` 引起的批量重复冲突（重放跳过已落库前缀行）；
          // 其余纯唯一键冲突统一映射为领域异常 `DbUniqueConflictError`（保留原始 cause），混合错误继续上抛。
          if (this.isPureBulkUniqueConflictOnFields({ error, fields: ['_id'] })) {
            insertedCount += extractBulkInsertedCount(error);
            continue;
          }
          if (isPureMongoDuplicateKeyBulkError(error)) {
            throw new DbUniqueConflictError({
              table: this.tableName,
              cause: error
            });
          }
          throw error;
        }
        continue;
      }

      const res = await this.withUniqueConflict(() =>
        this.model.collection.insertMany(chunk, {
          ...baseInsertOpts,
          ordered: true
        })
      );
      insertedCount += res.insertedCount ?? chunk.length;
    }

    return insertedCount;
  }

  async listByChatItemDataIds(
    params: ChatItemResponseSourceScope & {
      chatId: string;
      chatItemDataIds: readonly string[];
      mode: 'preview';
    } & DbReadOptions
  ): Promise<ChatItemResponsePreviewItemDTO[]>;
  async listByChatItemDataIds(
    params: ChatItemResponseSourceScope & {
      chatId: string;
      chatItemDataIds: readonly string[];
      mode: 'quoteAuth';
    } & DbReadOptions
  ): Promise<ChatItemResponseQuoteAuthItemDTO[]>;
  async listByChatItemDataIds(
    params: ChatItemResponseSourceScope & {
      chatId: string;
      chatItemDataIds: readonly string[];
      mode?: 'full';
    } & DbReadOptions
  ): Promise<ChatItemResponseItemDTO[]>;
  async listByChatItemDataIds(
    params: ChatItemResponseSourceScope & {
      chatId: string;
      chatItemDataIds: readonly string[];
      mode?: ChatItemResponseReadMode;
    } & DbReadOptions
  ): Promise<
    | ChatItemResponseItemDTO[]
    | ChatItemResponsePreviewItemDTO[]
    | ChatItemResponseQuoteAuthItemDTO[]
  >;
  async listByChatItemDataIds({
    sourceType,
    sourceId,
    chatId,
    chatItemDataIds,
    mode = 'full',
    tx,
    useReadReplica
  }: ChatItemResponseSourceScope & {
    chatId: string;
    chatItemDataIds: readonly string[];
    mode?: ChatItemResponseReadMode;
  } & DbReadOptions): Promise<
    | ChatItemResponseItemDTO[]
    | ChatItemResponsePreviewItemDTO[]
    | ChatItemResponseQuoteAuthItemDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const resolvedMode = ChatItemResponseReadModeSchema.parse(mode);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return [];
    }

    const uniqueDataIds = dedupeNonEmptyStrings(chatItemDataIds);
    if (uniqueDataIds.length === 0) {
      return [];
    }

    const fetchByMode = async <T extends { _id: string }>(
      projection: ProjectionType<ChatItemResponseMongoDoc>,
      readSchema: z.ZodType<T>
    ): Promise<T[]> => {
      if (uniqueDataIds.length === 1) {
        const docs = await this.model
          .find(
            {
              ...sourceFilter,
              chatId,
              chatItemDataId: uniqueDataIds[0]
            },
            projection,
            {
              ...readOpts,
              sort: { _id: 1 }
            }
          )
          .lean();

        return this.parseList(docs, readSchema);
      }

      // 多 chatItemDataId 按分片走复合索引扫描并在应用侧按单调 24-hex `_id` 升序稳定排序，避免 Mongo 内存 `SORT`。
      const rows = await this.findManyByInChunks({
        values: uniqueDataIds,
        chunkSize: CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE,
        buildFilter: (dataIdFilter) => ({
          ...sourceFilter,
          chatId,
          chatItemDataId: dataIdFilter
        }),
        projection,
        readSchema,
        readOpts
      });

      rows.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
      return rows;
    };

    if (resolvedMode === 'preview') {
      return fetchByMode(
        CHAT_ITEM_RESPONSE_PREVIEW_PROJECTION,
        ChatItemResponsePreviewItemReadSchema
      );
    }
    if (resolvedMode === 'quoteAuth') {
      return fetchByMode(
        CHAT_ITEM_RESPONSE_QUOTE_AUTH_PROJECTION,
        ChatItemResponseQuoteAuthItemReadSchema
      );
    }
    return fetchByMode(CHAT_ITEM_RESPONSE_FULL_ITEM_PROJECTION, ChatItemResponseItemReadSchema);
  }

  async listTargetedByChatItemDataId(
    params: Parameters<NonNullable<ChatItemResponseRepository['listTargetedByChatItemDataId']>>[0]
  ): ReturnType<NonNullable<ChatItemResponseRepository['listTargetedByChatItemDataId']>> {
    const readOpts = this.readOpts({ tx: params.tx, useReadReplica: params.useReadReplica });
    const staleResult: { status: 'stale' } = { status: 'stale' };
    const { sourceType, sourceId, chatId, chatItemDataId, expectedRowCount } = params;
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    const teamId = this.tryOid(params.teamId);
    const latestOid = this.tryOid(params.expectedLatestRowId);
    const uniqueRowIds = Array.from(new Set(params.rowIds));
    const rowObjectIds = this.validUniqueOids(uniqueRowIds);
    if (!sourceFilter || !teamId || !chatId || !chatItemDataId || !latestOid) return staleResult;
    if (!uniqueRowIds.length || rowObjectIds.length !== uniqueRowIds.length) return staleResult;
    if (!Number.isInteger(expectedRowCount) || expectedRowCount < rowObjectIds.length)
      return staleResult;

    // 复用既有冻结复合索引并叠加 `teamId` 租户作用域执行版本守卫与定向 `_id` 点查（零新增索引）。
    const scopedFilter: FilterQuery<ChatItemResponseMongoDoc> = {
      ...sourceFilter,
      teamId,
      chatId,
      chatItemDataId
    };
    const [latest, count] = await this.runMongoReadPair({
      readOpts,
      runFirst: () =>
        this.model.findOne(scopedFilter, { _id: 1 }, { ...readOpts, sort: { _id: -1 } }).lean(),
      runSecond: () => this.model.countDocuments(scopedFilter, readOpts)
    });
    if (!latest || String(latest._id) !== latestOid.toHexString() || count !== expectedRowCount)
      return staleResult;
    const rows = await this.findManyByInChunks({
      values: rowObjectIds,
      chunkSize: CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE,
      buildFilter: (idFilter) => ({ ...scopedFilter, _id: idFilter }),
      projection: CHAT_ITEM_RESPONSE_FULL_ITEM_PROJECTION,
      readSchema: ChatItemResponseItemReadSchema,
      readOpts
    });
    if (rows.length !== rowObjectIds.length) return staleResult;
    rows.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
    return { status: 'ok', rows };
  }

  async sumPointsByChatIds({
    sourceType,
    sourceId,
    chatIds,
    tx,
    useReadReplica
  }: ChatItemResponseSourceScope & {
    chatIds: readonly string[];
  } & DbReadOptions): Promise<Map<string, number>> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null) {
      return new Map();
    }

    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (uniqueChatIds.length === 0) {
      return new Map();
    }

    const pointsMap = new Map<string, number>();

    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
      const stats = await this.model
        .aggregate<{ _id: unknown; totalPoints: unknown }>(
          [
            {
              $match: {
                ...sourceFilter,
                chatId: buildEqOrInFilter(chunk)
              }
            },
            {
              $group: {
                _id: '$chatId',
                totalPoints: {
                  $sum: {
                    // 仅累加有限数值（过滤缺失、null、非数值与 NaN/Infinity），避免单条脏记录污染整会话总积分。
                    $cond: [
                      {
                        $and: [
                          { $isNumber: '$data.totalPoints' },
                          { $gt: ['$data.totalPoints', Number.NEGATIVE_INFINITY] },
                          { $lt: ['$data.totalPoints', Number.POSITIVE_INFINITY] }
                        ]
                      },
                      '$data.totalPoints',
                      0
                    ]
                  }
                }
              }
            }
          ],
          readOpts
        )
        .exec();

      const normalizedRows = stats.map((row) =>
        normalizeMongoNumericFields({ chatId: row._id, totalPoints: row.totalPoints }, [
          'totalPoints'
        ])
      );
      for (const parsed of this.parseList(
        normalizedRows,
        ChatItemResponsePointsAggregateRowSchema
      )) {
        pointsMap.set(parsed.chatId, parsed.totalPoints);
      }
    }

    return pointsMap;
  }

  async deleteBySource({
    sourceType,
    sourceId,
    limit,
    chatIds,
    tx
  }: Parameters<ChatItemResponseRepository['deleteBySource']>[0]): Promise<number> {
    const deleteOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null) {
      return 0;
    }

    if (limit !== undefined) {
      return this.deleteManyPage({
        filter: { ...sourceFilter, ...(chatIds ? { chatId: { $in: [...chatIds] } } : {}) },
        limit,
        txOpts: deleteOpts
      });
    }
    if (chatIds === undefined) {
      return this.deleteManyCount(sourceFilter, deleteOpts);
    }

    return this.deleteManyByInChunks({
      // 与主表一致，空数组不删除，历史空串是必须精确匹配的会话键。
      values: Array.from(new Set(chatIds)),
      chunkSize: CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE,
      buildFilter: (chatIdFilter) => ({
        ...sourceFilter,
        chatId: chatIdFilter
      }),
      txOpts: deleteOpts
    });
  }

  async deleteBySourceWithOffloadKeys({
    sourceType,
    sourceId,
    limit,
    chatIds,
    tx
  }: Parameters<
    NonNullable<ChatItemResponseRepository['deleteBySourceWithOffloadKeys']>
  >[0]): Promise<{
    deletedCount: number;
    keys: string[];
  }> {
    const deleteOpts = this.txOpts(tx);
    if (!this.isInActiveTransaction(deleteOpts)) {
      throw new DbConfigurationError(
        'ChatItemResponseRepository.deleteBySourceWithOffloadKeys requires an active transaction'
      );
    }
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > CHAT_ITEM_RESPONSE_OFFLOAD_DELETE_MAX_LIMIT
    ) {
      throw new RangeError('Invalid deletion page size');
    }
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null) return { deletedCount: 0, keys: [] };

    const collectedKeys = new Set<string>();
    const collectKeys = (rows: Array<Record<string, unknown>>) => {
      for (const row of rows) {
        if (typeof row.offloadKey === 'string' && row.offloadKey.trim().length > 0) {
          collectedKeys.add(row.offloadKey);
        }
      }
    };

    if (chatIds === undefined) {
      const page = await this.deleteManyPageReturning({
        filter: sourceFilter,
        limit,
        extraProjection: { offloadKey: 1 },
        txOpts: deleteOpts
      });
      collectKeys(page.rows);
      return { deletedCount: page.deletedCount, keys: Array.from(collectedKeys) };
    }
    const uniqueChatIds = Array.from(new Set(chatIds));
    if (uniqueChatIds.length === 0) return { deletedCount: 0, keys: [] };

    let deletedCount = 0;
    let remaining = limit;
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
      if (remaining <= 0) break;
      const page = await this.deleteManyPageReturning({
        filter: { ...sourceFilter, chatId: buildEqOrInFilter(chunk) },
        limit: remaining,
        extraProjection: { offloadKey: 1 },
        txOpts: deleteOpts
      });
      deletedCount += page.deletedCount;
      remaining -= page.deletedCount;
      collectKeys(page.rows);
    }
    return { deletedCount, keys: Array.from(collectedKeys) };
  }

  async rebindChatId({
    sourceType,
    sourceId,
    oldChatId,
    newChatId,
    tx
  }: Parameters<ChatItemResponseRepository['rebindChatId']>[0]): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || !oldChatId || !newChatId || oldChatId === newChatId) {
      return 0;
    }

    const res = await this.model.updateMany(
      { ...sourceFilter, chatId: oldChatId },
      { $set: { chatId: newChatId } },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }
}
