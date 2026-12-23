import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type InsertObject,
  type Kysely,
  type SelectQueryBuilder,
  type SqlBool
} from 'kysely';
import type z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { isDbUniqueConflictError } from '../../../errors';
import {
  MAX_OCEANBASE_DELETE_BATCH_LIMIT,
  OceanBaseRepositoryBase,
  compareOceanBaseUtf8,
  parseOceanBaseJsonColumn,
  parseOceanBaseUtf8Binary,
  sqlOceanBaseBinary,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryIn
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

const REPLAY_BULK_MAX_ATTEMPTS = 3;

const extractFiniteTotalPoints = (data: Record<string, unknown>): number => {
  const raw = data.totalPoints;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
};

/**
 * 仅用于 `toolRes` 为嵌套二维及以上数组时的递归兜底裁剪：
 * 顶层对象和一维数组已由 SQL `JSON_TABLE` 剥离 `result` 等大字段；
 * 保留空对象 `{}` 与数组内嵌套数组结构，丢弃标量元素，严格对齐 Mongo `'data.toolRes.citeLinks': 1`。
 */
const projectPreviewToolResNested = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const projected: unknown[] = [];
    for (const item of value) {
      if (Array.isArray(item)) {
        projected.push(projectPreviewToolResNested(item));
      } else if (isPlainRecord(item)) {
        projected.push(Object.hasOwn(item, 'citeLinks') ? { citeLinks: item.citeLinks } : {});
      }
    }
    return projected;
  }
  if (isPlainRecord(value)) {
    return Object.hasOwn(value, 'citeLinks') ? { citeLinks: value.citeLinks } : {};
  }
  return undefined;
};

const parseOrderedJsonArrayAgg = (raw: unknown): unknown[] | undefined => {
  const parsed = parseOceanBaseJsonColumn(raw);
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const items: Array<{ ord: number; proj: unknown }> = [];
  for (const entry of parsed) {
    if (isPlainRecord(entry) && typeof entry.ord === 'number' && Number.isFinite(entry.ord)) {
      items.push({ ord: entry.ord, proj: entry.proj });
    }
  }
  items.sort((a, b) => a.ord - b.ord);
  return items.map((item) => item.proj);
};

const PREVIEW_QUOTE_LIST_SQL = sql<unknown>`CASE
  WHEN JSON_TYPE(JSON_EXTRACT(chat_item_responses.data, '$.quoteList')) = 'ARRAY' THEN
    COALESCE((
      SELECT JSON_ARRAYAGG(
        JSON_OBJECT(
          'ord', jt.ord,
          'proj', JSON_OBJECT(
            'id', jt.id,
            'collectionId', jt.collection_id,
            'datasetId', jt.dataset_id,
            'sourceId', jt.source_id,
            'sourceName', jt.source_name,
            'sourceUrl', jt.source_url,
            'isExternalDataset', jt.is_external_dataset,
            'remoteDocumentId', jt.remote_document_id,
            'canReadExternalSource', jt.can_read_external_source,
            'externalDatasetPluginName', jt.external_dataset_plugin_name,
            'q', CASE WHEN jt.is_external_dataset = CAST('true' AS JSON) THEN jt.q ELSE NULL END,
            'metadata', CASE
              WHEN jt.is_external_dataset = CAST('true' AS JSON) AND jt.remote_chunk_id IS NOT NULL
                THEN JSON_OBJECT('remoteChunkId', jt.remote_chunk_id)
              ELSE NULL
            END,
            'chunkIndex', jt.chunk_index,
            'score', jt.score
          )
        )
      )
      FROM JSON_TABLE(
        JSON_EXTRACT(chat_item_responses.data, '$.quoteList'),
        '$[*]' COLUMNS (
          ord FOR ORDINALITY,
          el JSON PATH '$',
          id JSON PATH '$.id',
          collection_id JSON PATH '$.collectionId',
          dataset_id JSON PATH '$.datasetId',
          source_id JSON PATH '$.sourceId',
          source_name JSON PATH '$.sourceName',
          source_url JSON PATH '$.sourceUrl',
          is_external_dataset JSON PATH '$.isExternalDataset',
          remote_document_id JSON PATH '$.remoteDocumentId',
          can_read_external_source JSON PATH '$.canReadExternalSource',
          external_dataset_plugin_name JSON PATH '$.externalDatasetPluginName',
          q JSON PATH '$.q',
          remote_chunk_id JSON PATH '$.metadata.remoteChunkId',
          chunk_index JSON PATH '$.chunkIndex',
          score JSON PATH '$.score'
        )
      ) jt
      WHERE JSON_TYPE(jt.el) = 'OBJECT'
    ), JSON_ARRAY())
  ELSE NULL
END`.as('data_quote_list');

const PREVIEW_TOOL_RES_PRESENT_SQL = sql<number | string>`CASE
  WHEN JSON_TYPE(JSON_EXTRACT(chat_item_responses.data, '$.toolRes')) IN ('OBJECT', 'ARRAY') THEN 1
  ELSE 0
END`.as('data_tool_res_present');

const PREVIEW_TOOL_RES_SQL = sql<unknown>`CASE
  WHEN JSON_TYPE(JSON_EXTRACT(chat_item_responses.data, '$.toolRes')) = 'OBJECT' THEN
    CASE
      WHEN JSON_CONTAINS_PATH(chat_item_responses.data, 'one', '$.toolRes.citeLinks') = 1
        THEN JSON_OBJECT('citeLinks', JSON_EXTRACT(chat_item_responses.data, '$.toolRes.citeLinks'))
      ELSE JSON_OBJECT()
    END
  WHEN JSON_TYPE(JSON_EXTRACT(chat_item_responses.data, '$.toolRes')) = 'ARRAY' THEN
    COALESCE((
      SELECT JSON_ARRAYAGG(
        JSON_OBJECT(
          'ord', jt.ord,
          'proj', CASE
            WHEN JSON_TYPE(jt.el) = 'OBJECT' THEN
              CASE
                WHEN JSON_CONTAINS_PATH(jt.el, 'one', '$.citeLinks') = 1
                  THEN JSON_OBJECT('citeLinks', JSON_EXTRACT(jt.el, '$.citeLinks'))
                ELSE JSON_OBJECT()
              END
            ELSE jt.el
          END
        )
      )
      FROM JSON_TABLE(
        JSON_EXTRACT(chat_item_responses.data, '$.toolRes'),
        '$[*]' COLUMNS (
          ord FOR ORDINALITY,
          el JSON PATH '$'
        )
      ) jt
      WHERE JSON_TYPE(jt.el) IN ('OBJECT', 'ARRAY')
    ), JSON_ARRAY())
  ELSE NULL
END`.as('data_tool_res');

const QUOTE_AUTH_QUOTE_LIST_SQL = sql<unknown>`CASE
  WHEN JSON_TYPE(JSON_EXTRACT(chat_item_responses.data, '$.quoteList')) = 'ARRAY' THEN
    COALESCE((
      SELECT JSON_ARRAYAGG(
        JSON_OBJECT(
          'ord', jt.ord,
          'proj', JSON_OBJECT(
            'id', jt.id,
            'collectionId', jt.collection_id,
            'datasetId', jt.dataset_id,
            'isExternalDataset', jt.is_external_dataset,
            'remoteDocumentId', jt.remote_document_id,
            'externalTargetFingerprint', jt.external_target_fingerprint,
            'chunkIndex', jt.chunk_index,
            'sourceName', jt.source_name,
            'metadata', CASE
              WHEN jt.remote_chunk_id IS NOT NULL
                THEN JSON_OBJECT('remoteChunkId', jt.remote_chunk_id)
              ELSE NULL
            END
          )
        )
      )
      FROM JSON_TABLE(
        JSON_EXTRACT(chat_item_responses.data, '$.quoteList'),
        '$[*]' COLUMNS (
          ord FOR ORDINALITY,
          el JSON PATH '$',
          id JSON PATH '$.id',
          collection_id JSON PATH '$.collectionId',
          dataset_id JSON PATH '$.datasetId',
          is_external_dataset JSON PATH '$.isExternalDataset',
          remote_document_id JSON PATH '$.remoteDocumentId',
          external_target_fingerprint JSON PATH '$.externalTargetFingerprint',
          chunk_index JSON PATH '$.chunkIndex',
          source_name JSON PATH '$.sourceName',
          remote_chunk_id JSON PATH '$.metadata.remoteChunkId'
        )
      ) jt
      WHERE JSON_TYPE(jt.el) = 'OBJECT'
    ), JSON_ARRAY())
  ELSE NULL
END`.as('data_quote_list');

const FULL_SELECT_COLUMNS = ['_id', 'chat_item_data_id', 'data'] as const;

const PREVIEW_SELECT_COLUMNS = [
  '_id',
  'chat_item_data_id',
  sql<string | null>`JSON_TYPE(chat_item_responses.data)`.as('data_type'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.id')`.as('data_id'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.parentId')`.as('data_parent_id'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.moduleType')`.as('data_module_type'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.moduleName')`.as('data_module_name'),
  PREVIEW_QUOTE_LIST_SQL,
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.toolId')`.as('data_tool_id'),
  PREVIEW_TOOL_RES_PRESENT_SQL,
  PREVIEW_TOOL_RES_SQL,
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.errorText')`.as('data_error_text'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.errorCaptured')`.as('data_error_captured'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.isToolCall')`.as('data_is_tool_call')
] as const;

const QUOTE_AUTH_SELECT_COLUMNS = [
  '_id',
  'chat_item_data_id',
  sql<string | null>`JSON_TYPE(chat_item_responses.data)`.as('data_type'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.id')`.as('data_id'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.parentId')`.as('data_parent_id'),
  sql<unknown>`JSON_EXTRACT(chat_item_responses.data, '$.moduleType')`.as('data_module_type'),
  QUOTE_AUTH_QUOTE_LIST_SQL,
  ...childrenResponseFields.map((field) =>
    sql<unknown>`JSON_EXTRACT(chat_item_responses.data, ${`$.${field}`})`.as(`data_${field}`)
  )
] as const;

const assignIfPresent = (target: Record<string, unknown>, key: string, value: unknown): void => {
  if (value !== null && value !== undefined) {
    target[key] = value;
  }
};

const parseResponseRow = (
  row: Readonly<Record<string, unknown>>,
  mode?: ChatItemResponseReadMode
) => {
  const base = {
    _id: row._id,
    chatItemDataId: row.chat_item_data_id
  };

  const decodedDataType = parseOceanBaseUtf8Binary(row.data_type);
  const isObjectData =
    typeof decodedDataType === 'string' && decodedDataType.toUpperCase() === 'OBJECT';

  if (mode === 'preview') {
    if (!isObjectData) {
      return base;
    }
    const data: Record<string, unknown> = {};
    // mysql2 已按 MYSQL_TYPE_JSON 解码标量，不可再过 parseOceanBaseJsonColumn，防 '123' 被误转为数字。
    assignIfPresent(data, 'id', row.data_id);
    assignIfPresent(data, 'parentId', row.data_parent_id);
    assignIfPresent(data, 'moduleType', row.data_module_type);
    assignIfPresent(data, 'moduleName', row.data_module_name);
    const quoteList = parseOrderedJsonArrayAgg(row.data_quote_list);
    if (quoteList !== undefined) {
      data.quoteList = quoteList;
    }
    assignIfPresent(data, 'toolId', row.data_tool_id);
    if (Number(row.data_tool_res_present) === 1) {
      const rawToolRes = parseOceanBaseJsonColumn(row.data_tool_res);
      const unwrappedToolRes = Array.isArray(rawToolRes)
        ? parseOrderedJsonArrayAgg(rawToolRes)
        : rawToolRes;
      const projectedToolRes = projectPreviewToolResNested(unwrappedToolRes);
      if (projectedToolRes !== undefined) {
        data.toolRes = projectedToolRes;
      }
    }
    assignIfPresent(data, 'errorText', row.data_error_text);
    assignIfPresent(data, 'errorCaptured', row.data_error_captured);
    assignIfPresent(data, 'isToolCall', row.data_is_tool_call);
    return { ...base, data };
  }

  if (mode === 'quoteAuth') {
    if (!isObjectData) {
      return base;
    }
    const data: Record<string, unknown> = {};
    assignIfPresent(data, 'id', row.data_id);
    assignIfPresent(data, 'parentId', row.data_parent_id);
    assignIfPresent(data, 'moduleType', row.data_module_type);
    const quoteList = parseOrderedJsonArrayAgg(row.data_quote_list);
    if (quoteList !== undefined) {
      data.quoteList = quoteList;
    }
    for (const field of childrenResponseFields) {
      const parsedChildren = parseOceanBaseJsonColumn(row[`data_${field}`]);
      if (Array.isArray(parsedChildren)) {
        data[field] = parsedChildren;
      }
    }
    return { ...base, data };
  }

  return {
    ...base,
    data: parseOceanBaseJsonColumn(row.data)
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
        chat_id: Buffer.from(parsed.chatId, 'utf8'),
        chat_item_data_id: sqlOceanBaseUtf8Bin(parsed.chatItemDataId),
        total_points: extractFiniteTotalPoints(parsed.data),
        data: sqlOceanBaseJson(parsed.data),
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

    const executeSelect = async (
      qb: SelectQueryBuilder<ChatItemResponseDatabase, typeof ChatItemResponseTableName, object>
    ): Promise<Readonly<Record<string, unknown>>[]> => {
      if (resolvedMode === 'preview') {
        return await qb.select(PREVIEW_SELECT_COLUMNS).execute();
      }
      if (resolvedMode === 'quoteAuth') {
        return await qb.select(QUOTE_AUTH_SELECT_COLUMNS).execute();
      }
      return await qb.select(FULL_SELECT_COLUMNS).execute();
    };

    const fetchByMode = async <T extends { _id: string }>(
      readSchema: z.ZodType<T>
    ): Promise<T[]> => {
      if (uniqueDataIds.length === 1) {
        const singleDataId = uniqueDataIds[0]!;
        const rows = await executeSelect(
          executor
            .selectFrom(ChatItemResponseTableName)
            .where('source_type', '=', validSourceType)
            .where('app_id', '=', appId)
            .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
            .where('chat_item_data_id_hash', '=', hashStr(singleDataId))
            .where(
              sql<SqlBool>`CAST(${sql.ref('chat_item_data_id')} AS BINARY) = ${sqlOceanBaseBinary(singleDataId)}`
            )
            .orderBy('_id', 'asc')
        );
        return this.parseList(
          rows.map((row) => parseResponseRow(row, resolvedMode)),
          readSchema
        );
      }

      const collected: T[] = [];
      const chatIdBuf = Buffer.from(chatId, 'utf8');
      for (const chunk of this.chunkBatch(uniqueDataIds, 400)) {
        const rows = await executeSelect(
          executor
            .selectFrom(ChatItemResponseTableName)
            .where('source_type', '=', validSourceType)
            .where('app_id', '=', appId)
            .where('chat_id', '=', chatIdBuf)
            .where((eb) =>
              eb.or(
                chunk.map((dataId) =>
                  eb.and([
                    eb('chat_item_data_id_hash', '=', hashStr(dataId)),
                    sql<SqlBool>`CAST(${sql.ref('chat_item_data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`
                  ])
                )
              )
            )
        );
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
        .where(sqlOceanBaseVarbinaryIn('chat_id', chunk))
        // chat_id 为 VARBINARY（NO-PAD），直接 GROUP BY 即可区分尾空格。
        .groupBy(['chat_id'])
        .execute();

      for (const parsed of this.parseList(
        rows.map((row) => {
          const num = row.total_points === null ? 0 : Number(row.total_points);
          return {
            chatId: parseOceanBaseUtf8Binary(row.chat_id),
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

    const orderByColumns = ['chat_id', 'chat_item_data_id_hash', '_id'] as const;
    const buildScope =
      (chunk?: readonly string[]) =>
      (eb: ExpressionBuilder<ChatItemResponseDatabase, typeof ChatItemResponseTableName>) => {
        const conds: Expression<SqlBool>[] = [
          eb('source_type', '=', validSourceType),
          eb('app_id', '=', appId)
        ];
        if (chunk !== undefined) {
          conds.push(sqlOceanBaseVarbinaryIn('chat_id', chunk));
        }
        return eb.and(conds);
      };

    if (limit !== undefined) {
      const uniqueChatIds = chatIds !== undefined ? Array.from(new Set(chatIds)) : undefined;
      if (uniqueChatIds !== undefined && uniqueChatIds.length === 0) {
        // 仍先复用基类范围校验，避免非法 limit 在空数组早退时被吞掉。
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OCEANBASE_DELETE_BATCH_LIMIT) {
          throw new RangeError('Invalid deletion page size');
        }
        return 0;
      }

      const chunks: Array<string[] | undefined> =
        uniqueChatIds !== undefined
          ? this.chunkBatch(uniqueChatIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)
          : [undefined];
      let deletedTotal = 0;
      for (const chunk of chunks) {
        const deleted = await this.deleteManyPage({
          limit: limit - deletedTotal,
          applyScope: buildScope(chunk),
          orderByColumns,
          tx
        });
        deletedTotal += deleted;
        if (deletedTotal >= limit || (chunks.length === 1 && deleted > 0)) {
          return deletedTotal;
        }
      }
      return deletedTotal;
    }

    if (chatIds === undefined) {
      if (tx === undefined) {
        return this.deleteAllPages({
          applyScope: buildScope(),
          orderByColumns
        });
      }
      const res = await executor
        .deleteFrom(ChatItemResponseTableName)
        .where(buildScope())
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    }

    const uniqueChatIds = Array.from(new Set(chatIds));
    if (uniqueChatIds.length === 0) {
      return 0;
    }

    let deletedTotal = 0;
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_RESPONSE_WRITE_CHUNK_SIZE)) {
      if (tx === undefined) {
        deletedTotal += await this.deleteAllPages({
          applyScope: buildScope(chunk),
          orderByColumns
        });
        continue;
      }
      const res = await executor
        .deleteFrom(ChatItemResponseTableName)
        .where(buildScope(chunk))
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
      .set({ chat_id: Buffer.from(newChatId, 'utf8') })
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(oldChatId, 'utf8'))
      .executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
  }
}
