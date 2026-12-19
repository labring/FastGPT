import { sql, type InsertObject, type Kysely, type SqlBool } from 'kysely';
import type z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { isDbUniqueConflictError } from '../../../errors';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  compareOceanBaseUtf8,
  parseOceanBaseJsonColumn
} from '../../../oceanbase/base';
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
import { ChatItemResponseTableName, type ChatItemResponseDatabase } from './table';

const MAX_DELETE_BATCH_LIMIT = 10_000;
const REPLAY_BULK_MAX_ATTEMPTS = 3;

const exactUtf8ByteLength = (column: string, value: string) =>
  sql<SqlBool>`OCTET_LENGTH(${sql.ref(column)}) = ${Buffer.byteLength(value, 'utf8')}`;

const extractFiniteTotalPoints = (data: Record<string, unknown>): number => {
  const raw = data.totalPoints;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
};

const projectPreviewResponseData = (data: unknown): unknown => {
  if (!isPlainRecord(data) || !isPlainRecord(data.toolRes)) {
    return data;
  }
  const { citeLinks } = data.toolRes;
  if (citeLinks === undefined) {
    const rest = { ...data };
    delete rest.toolRes;
    return rest;
  }
  return {
    ...data,
    toolRes: { citeLinks }
  };
};

const parseResponseRow = (
  row: { _id: string; chat_item_data_id: string; data: unknown },
  mode?: ChatItemResponseReadMode
) => {
  const rawData = parseOceanBaseJsonColumn(row.data);
  return {
    _id: row._id,
    chatItemDataId: row.chat_item_data_id,
    // 与 Mongo CHAT_ITEM_RESPONSE_PREVIEW_PROJECTION（仅投影 data.toolRes.citeLinks）对齐，避免泄露 toolRes.result 等大字段
    data: mode === 'preview' ? projectPreviewResponseData(rawData) : rawData
  };
};

/** ChatItemResponse 仓储的 OceanBase（Kysely）策略实现。 */
export class OceanBaseChatItemResponseRepository
  extends OceanBaseRepositoryBase<
    ChatItemResponseDatabase,
    typeof ChatItemResponseTableName,
    typeof ChatItemResponseReadSchema
  >
  implements ChatItemResponseRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatItemResponseTableName,
      readSchema: ChatItemResponseReadSchema,
      runtime
    });
  }

  /**
   * 非事务幂等重放写入（禁用 INSERT IGNORE，避免把 1406 Data too long 降级为静默截断）：
   * 先快路径整批插入；仅命中 PRIMARY 主键 1062 时查重过滤后重试，
   * 并发竞态剩余行回退单行插入（仅忽略 PRIMARY 1062，其余唯一键或严格模式错误原样上抛）。
   */
  private async insertChunkIgnoringDuplicatePrimaryKeys(
    executor: Kysely<ChatItemResponseDatabase>,
    chunk: readonly InsertObject<ChatItemResponseDatabase, typeof ChatItemResponseTableName>[]
  ): Promise<number> {
    const deduped: InsertObject<ChatItemResponseDatabase, typeof ChatItemResponseTableName>[] = [];
    const seenIds = new Set<string>();
    for (const row of chunk) {
      const id = String(row._id);
      if (seenIds.has(id)) {
        continue;
      }
      seenIds.add(id);
      deduped.push(row);
    }

    let remaining = deduped;
    for (
      let attempt = 0;
      attempt < REPLAY_BULK_MAX_ATTEMPTS && remaining.length > 0;
      attempt += 1
    ) {
      try {
        await this.withUniqueConflict(() =>
          executor.insertInto(ChatItemResponseTableName).values(remaining).executeTakeFirst()
        );
        return remaining.length;
      } catch (error) {
        if (!isDbUniqueConflictError(error)) {
          throw error;
        }
        if (
          !this.isUniqueConflictOnKey({
            error,
            table: ChatItemResponseTableName,
            keyNames: ['PRIMARY']
          })
        ) {
          throw error;
        }
        const existingRows = await executor
          .selectFrom(ChatItemResponseTableName)
          .select('_id')
          .where(
            '_id',
            'in',
            remaining.map((row) => String(row._id))
          )
          .execute();
        const existingSet = new Set(existingRows.map((row) => row._id));
        remaining = remaining.filter((row) => !existingSet.has(String(row._id)));
      }
    }

    let inserted = 0;
    for (const row of remaining) {
      try {
        await this.withUniqueConflict(() =>
          executor.insertInto(ChatItemResponseTableName).values(row).executeTakeFirst()
        );
        inserted += 1;
      } catch (error) {
        if (
          isDbUniqueConflictError(error) &&
          this.isUniqueConflictOnKey({
            error,
            table: ChatItemResponseTableName,
            keyNames: ['PRIMARY']
          })
        ) {
          continue;
        }
        throw error;
      }
    }
    return inserted;
  }

  async createMany({
    items,
    ignoreDuplicateIds = false,
    tx
  }: {
    items: readonly CreateChatItemResponseWriteInput[];
    ignoreDuplicateIds?: boolean;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    if (ignoreDuplicateIds && tx !== undefined) {
      throw new RangeError(
        'ChatItemResponseRepository.createMany does not allow ignoreDuplicateIds inside a transaction'
      );
    }
    if (items.length === 0) {
      return 0;
    }

    const now = new Date();
    const rowsToInsert = items.map((item) => {
      const parsed = CreateChatItemResponseWriteSchema.parse(item);
      return {
        _id: this.normalizeId(parsed._id ?? createEntityId()),
        team_id: this.normalizeId(parsed.teamId),
        source_type: parsed.sourceType,
        app_id: this.normalizeId(parsed.sourceId),
        chat_id: parsed.chatId,
        chat_item_data_id: parsed.chatItemDataId,
        total_points: extractFiniteTotalPoints(parsed.data),
        data: JSON.stringify(parsed.data),
        time: parsed.time ?? now
      };
    });

    let insertedCount = 0;
    for (const chunk of this.chunkBatch(rowsToInsert, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
      if (ignoreDuplicateIds) {
        insertedCount += await this.insertChunkIgnoringDuplicatePrimaryKeys(executor, chunk);
        continue;
      }
      await this.withUniqueConflict(() =>
        executor.insertInto(ChatItemResponseTableName).values(chunk).executeTakeFirst()
      );
      insertedCount += chunk.length;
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
    const executor = this.readDb({ tx, useReadReplica });
    const resolvedMode = ChatItemResponseReadModeSchema.parse(mode);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return [];
    }

    const uniqueDataIds = dedupeNonEmptyStrings(chatItemDataIds);
    if (uniqueDataIds.length === 0) {
      return [];
    }

    const fetchByMode = async <T extends { _id: string }>(
      readSchema: z.ZodType<T>
    ): Promise<T[]> => {
      if (uniqueDataIds.length === 1) {
        const rows = await executor
          .selectFrom(ChatItemResponseTableName)
          .select(['_id', 'chat_item_data_id', 'data'])
          .where('source_type', '=', validSourceType)
          .where('app_id', '=', appId)
          .where('chat_id', '=', chatId)
          .where(exactUtf8ByteLength('chat_id', chatId))
          .where('chat_item_data_id', '=', uniqueDataIds[0]!)
          .where(exactUtf8ByteLength('chat_item_data_id', uniqueDataIds[0]!))
          .orderBy('_id', 'asc')
          .execute();
        return this.parseList(
          rows.map((row) => parseResponseRow(row, resolvedMode)),
          readSchema
        );
      }

      const collected: T[] = [];
      for (const chunk of this.chunkBatch(uniqueDataIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
        const rows = await executor
          .selectFrom(ChatItemResponseTableName)
          .select(['_id', 'chat_item_data_id', 'data'])
          .where('source_type', '=', validSourceType)
          .where('app_id', '=', appId)
          .where('chat_id', '=', chatId)
          .where(exactUtf8ByteLength('chat_id', chatId))
          .where((eb) =>
            eb.or(
              chunk.map((dataId) =>
                eb.and([
                  eb('chat_item_data_id', '=', dataId),
                  exactUtf8ByteLength('chat_item_data_id', dataId)
                ])
              )
            )
          )
          .execute();
        collected.push(
          ...this.parseList(
            rows.map((row) => parseResponseRow(row, resolvedMode)),
            readSchema
          )
        );
      }

      collected.sort((a, b) => compareOceanBaseUtf8(a._id, b._id));
      return collected;
    };

    if (resolvedMode === 'preview') {
      return fetchByMode(ChatItemResponsePreviewItemReadSchema);
    }
    if (resolvedMode === 'quoteAuth') {
      return fetchByMode(ChatItemResponseQuoteAuthItemReadSchema);
    }
    return fetchByMode(ChatItemResponseItemReadSchema);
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
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null) {
      return new Map();
    }

    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (uniqueChatIds.length === 0) {
      return new Map();
    }

    const pointsMap = new Map<string, number>();
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(ChatItemResponseTableName)
        .select((eb) => [
          'chat_id',
          eb.fn.sum<number | string | null>('total_points').as('total_points')
        ])
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where((eb) =>
          eb.or(
            chunk.map((chatId) =>
              eb.and([eb('chat_id', '=', chatId), exactUtf8ByteLength('chat_id', chatId)])
            )
          )
        )
        // utf8mb4_bin 为 PAD SPACE，需附带 OCTET_LENGTH(chat_id) 防止尾空格不同的会话键被折叠
        .groupBy(['chat_id', sql`OCTET_LENGTH(chat_id)`])
        .execute();

      for (const parsed of this.parseList(
        rows.map((row) => {
          const num = row.total_points === null ? 0 : Number(row.total_points);
          return {
            chatId: row.chat_id,
            totalPoints: Number.isFinite(num) ? num : 0
          };
        }),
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
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null) {
      return 0;
    }

    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DELETE_BATCH_LIMIT) {
        throw new RangeError('Invalid deletion page size');
      }
      const uniqueChatIds = chatIds !== undefined ? Array.from(new Set(chatIds)) : undefined;
      if (uniqueChatIds !== undefined && uniqueChatIds.length === 0) {
        return 0;
      }

      const chunks: Array<string[] | undefined> =
        uniqueChatIds !== undefined
          ? this.chunkBatch(uniqueChatIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)
          : [undefined];
      let deletedTotal = 0;
      for (const chunk of chunks) {
        while (deletedTotal < limit) {
          const remaining = limit - deletedTotal;
          let selectQuery = executor
            .selectFrom(ChatItemResponseTableName)
            .select('_id')
            .where('source_type', '=', validSourceType)
            .where('app_id', '=', appId);
          if (chunk !== undefined) {
            selectQuery =
              chunk.length === 1
                ? selectQuery
                    .where('chat_id', '=', chunk[0]!)
                    .where(exactUtf8ByteLength('chat_id', chunk[0]!))
                : selectQuery.where((eb) =>
                    eb.or(
                      chunk.map((chatId) =>
                        eb.and([eb('chat_id', '=', chatId), exactUtf8ByteLength('chat_id', chatId)])
                      )
                    )
                  );
          }
          const rows = await selectQuery.orderBy('_id', 'asc').limit(remaining).execute();
          if (rows.length === 0) {
            break;
          }
          let deleted = 0;
          for (const idChunk of this.chunkBatch(
            rows.map((row) => row._id),
            DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
          )) {
            const res = await executor
              .deleteFrom(ChatItemResponseTableName)
              .where('source_type', '=', validSourceType)
              .where('app_id', '=', appId)
              .where('_id', 'in', idChunk)
              .executeTakeFirst();
            deleted += Number(res.numDeletedRows ?? 0n);
          }
          if (deleted > 0) {
            deletedTotal += deleted;
            if (deletedTotal >= limit || chunks.length === 1 || rows.length === remaining) {
              return deletedTotal;
            }
            break;
          }
        }
      }
      return deletedTotal;
    }

    if (chatIds === undefined) {
      const res = await executor
        .deleteFrom(ChatItemResponseTableName)
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    }

    const uniqueChatIds = Array.from(new Set(chatIds));
    if (uniqueChatIds.length === 0) {
      return 0;
    }

    let deletedTotal = 0;
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
      const res = await executor
        .deleteFrom(ChatItemResponseTableName)
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where((eb) =>
          eb.or(
            chunk.map((chatId) =>
              eb.and([eb('chat_id', '=', chatId), exactUtf8ByteLength('chat_id', chatId)])
            )
          )
        )
        .executeTakeFirst();
      deletedTotal += Number(res.numDeletedRows ?? 0n);
    }
    return deletedTotal;
  }

  async rebindChatId({
    sourceType,
    sourceId,
    oldChatId,
    newChatId,
    tx
  }: Parameters<ChatItemResponseRepository['rebindChatId']>[0]): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (
      appId === null ||
      oldChatId.length === 0 ||
      newChatId.length === 0 ||
      oldChatId === newChatId
    ) {
      return 0;
    }

    const res = await executor
      .updateTable(ChatItemResponseTableName)
      .set({ chat_id: newChatId })
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', oldChatId)
      .where(exactUtf8ByteLength('chat_id', oldChatId))
      .executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
  }
}
