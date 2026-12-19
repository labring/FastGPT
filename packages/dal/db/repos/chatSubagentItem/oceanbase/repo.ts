import { sql, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseIntegerColumn,
  parseOceanBaseJsonColumn
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import {
  ChatSubagentRunReadSchema,
  CreateChatSubagentRunWriteSchema,
  type ChatSubagentItemRepository,
  type ChatSubagentRunRead
} from '../repo.type';
import {
  ChatSubagentItemTableName,
  type ChatSubagentItemDatabase,
  type ChatSubagentItemSelectableRow
} from './table';

const MAX_DELETE_BATCH_LIMIT = 10_000;

const CHAT_SUBAGENT_ITEM_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'sub_session_id',
  'target_app_id',
  'root_source_type',
  'root_source_id',
  'root_chat_id',
  'root_chat_item_data_id',
  'run_seq',
  'parent_run_seq',
  'status',
  'created_at',
  'input',
  'steps'
] as const;

const exactUtf8ByteLength = (column: string, value: string) =>
  sql<SqlBool>`OCTET_LENGTH(${sql.ref(column)}) = ${Buffer.byteLength(value, 'utf8')}`;

const mapRow = (row: ChatSubagentItemSelectableRow) => ({
  _id: row._id,
  teamId: row.team_id,
  subSessionId: row.sub_session_id,
  targetAppId: row.target_app_id,
  rootSourceType: row.root_source_type,
  rootSourceId: row.root_source_id,
  rootChatId: row.root_chat_id,
  rootChatItemDataId: row.root_chat_item_data_id,
  runSeq: parseOceanBaseIntegerColumn(row.run_seq),
  parentRunSeq: parseOceanBaseIntegerColumn(row.parent_run_seq),
  status: row.status,
  createdAt: row.created_at,
  input: parseOceanBaseJsonColumn(row.input),
  steps: parseOceanBaseJsonColumn(row.steps)
});

/** ChatSubagentItem 仓储的 OceanBase（Kysely）策略实现（1-run-1-doc）。 */
export class OceanBaseChatSubagentItemRepository
  extends OceanBaseRepositoryBase<
    ChatSubagentItemDatabase,
    typeof ChatSubagentItemTableName,
    typeof ChatSubagentRunReadSchema
  >
  implements ChatSubagentItemRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatSubagentItemTableName,
      readSchema: ChatSubagentRunReadSchema,
      runtime
    });
  }

  async insertRun(params: Parameters<ChatSubagentItemRepository['insertRun']>[0]): Promise<void> {
    const executor = this.db(params.tx);
    const parsed = CreateChatSubagentRunWriteSchema.parse(params.run);

    await this.withUniqueConflict(() =>
      executor
        .insertInto(ChatSubagentItemTableName)
        .values({
          _id: createEntityId(),
          team_id: this.normalizeId(parsed.teamId),
          sub_session_id: this.normalizeId(parsed.subSessionId),
          target_app_id: this.normalizeId(parsed.targetAppId),
          root_source_type: parsed.rootSourceType,
          root_source_id: this.normalizeId(parsed.rootSourceId),
          root_chat_id: parsed.rootChatId,
          root_chat_item_data_id: parsed.rootChatItemDataId,
          run_seq: parsed.runSeq,
          parent_run_seq: parsed.parentRunSeq ?? null,
          status: parsed.status,
          created_at: parsed.createdAt ?? new Date(),
          // JSON.stringify 自动省略对象内的 undefined 可选键，与 Mongo ignoreUndefined: true 语义对齐。
          input: JSON.stringify(parsed.input),
          steps: JSON.stringify(parsed.steps)
        })
        .executeTakeFirst()
    );
  }

  async findRunsBySubSession(
    params: Parameters<ChatSubagentItemRepository['findRunsBySubSession']>[0]
  ): Promise<ChatSubagentRunRead[]> {
    const executor = this.readDb({ tx: params.tx, useReadReplica: params.useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(params.rootSourceType);
    const teamId = this.tryNormalizeId(params.teamId);
    const rootSourceId = this.tryNormalizeId(params.rootSourceId);
    const subSessionId = this.tryNormalizeId(params.subSessionId);

    if (
      teamId === null ||
      rootSourceId === null ||
      subSessionId === null ||
      params.rootChatId.length === 0 ||
      (params.runSeq !== undefined && (!Number.isInteger(params.runSeq) || params.runSeq < 1))
    ) {
      return [];
    }

    const query = executor
      .selectFrom(ChatSubagentItemTableName)
      .select(CHAT_SUBAGENT_ITEM_SELECT_COLUMNS)
      .where('sub_session_id', '=', subSessionId)
      .where('team_id', '=', teamId)
      .where('root_source_type', '=', validSourceType)
      .where('root_source_id', '=', rootSourceId)
      .where('root_chat_id', '=', params.rootChatId)
      .where(exactUtf8ByteLength('root_chat_id', params.rootChatId));

    if (params.runSeq !== undefined) {
      const row = await query.where('run_seq', '=', params.runSeq).executeTakeFirst();
      const parsed = this.parseNullable(row ? mapRow(row) : null);
      return parsed !== null ? [parsed] : [];
    }

    const rows = await query.orderBy('run_seq', 'asc').execute();
    return this.parseList(rows.map(mapRow));
  }

  async deleteBySource(
    params: Parameters<ChatSubagentItemRepository['deleteBySource']>[0]
  ): Promise<number> {
    const executor = this.db(params.tx);
    const validSourceType = ChatSourceTypeSchema.parse(params.sourceType);
    const rootSourceId = this.tryNormalizeId(params.sourceId);
    if (rootSourceId === null) {
      return 0;
    }

    if (params.limit !== undefined) {
      if (
        !Number.isInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > MAX_DELETE_BATCH_LIMIT
      ) {
        throw new RangeError('Invalid deletion page size');
      }
      const uniqueChatIds =
        params.chatIds !== undefined ? Array.from(new Set(params.chatIds)) : undefined;
      if (uniqueChatIds !== undefined && uniqueChatIds.length === 0) {
        return 0;
      }

      // 事务外可能被并发任务抢先删完整页；只有选页本身为空才表示当前分片已清空，并按 500 上限分片控制参数预算。
      const chunks: Array<string[] | undefined> =
        uniqueChatIds !== undefined ? this.chunkBatch(uniqueChatIds, 500) : [undefined];
      let deletedTotal = 0;
      for (const chunk of chunks) {
        while (deletedTotal < params.limit) {
          const remaining = params.limit - deletedTotal;
          let selectQuery = executor
            .selectFrom(ChatSubagentItemTableName)
            .select('_id')
            .where('root_source_type', '=', validSourceType)
            .where('root_source_id', '=', rootSourceId);
          if (chunk !== undefined) {
            selectQuery =
              chunk.length === 1
                ? selectQuery
                    .where('root_chat_id', '=', chunk[0]!)
                    .where(exactUtf8ByteLength('root_chat_id', chunk[0]!))
                : selectQuery.where((eb) =>
                    eb.or(
                      chunk.map((chatId) =>
                        eb.and([
                          eb('root_chat_id', '=', chatId),
                          exactUtf8ByteLength('root_chat_id', chatId)
                        ])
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
              .deleteFrom(ChatSubagentItemTableName)
              .where('root_source_type', '=', validSourceType)
              .where('root_source_id', '=', rootSourceId)
              .where('_id', 'in', idChunk)
              .executeTakeFirst();
            deleted += Number(res.numDeletedRows ?? 0n);
          }
          if (deleted > 0) {
            deletedTotal += deleted;
            if (deletedTotal >= params.limit || chunks.length === 1 || rows.length === remaining) {
              return deletedTotal;
            }
            break;
          }
        }
      }
      return deletedTotal;
    }

    if (params.chatIds === undefined) {
      const res = await executor
        .deleteFrom(ChatSubagentItemTableName)
        .where('root_source_type', '=', validSourceType)
        .where('root_source_id', '=', rootSourceId)
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    }

    const uniqueChatIds = Array.from(new Set(params.chatIds));
    if (uniqueChatIds.length === 0) {
      return 0;
    }

    let deletedTotal = 0;
    for (const chunk of this.chunkBatch(uniqueChatIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .deleteFrom(ChatSubagentItemTableName)
        .where('root_source_type', '=', validSourceType)
        .where('root_source_id', '=', rootSourceId)
        .where((eb) =>
          eb.or(
            chunk.map((chatId) =>
              eb.and([eb('root_chat_id', '=', chatId), exactUtf8ByteLength('root_chat_id', chatId)])
            )
          )
        )
        .executeTakeFirst();
      deletedTotal += Number(res.numDeletedRows ?? 0n);
    }
    return deletedTotal;
  }

  async rebindChatId(
    params: Parameters<ChatSubagentItemRepository['rebindChatId']>[0]
  ): Promise<number> {
    const executor = this.db(params.tx);
    const validSourceType = ChatSourceTypeSchema.parse(params.sourceType);
    const rootSourceId = this.tryNormalizeId(params.sourceId);
    if (
      rootSourceId === null ||
      params.oldChatId.length === 0 ||
      params.newChatId.length === 0 ||
      params.oldChatId === params.newChatId
    ) {
      return 0;
    }

    const res = await executor
      .updateTable(ChatSubagentItemTableName)
      .set({ root_chat_id: params.newChatId })
      .where('root_source_type', '=', validSourceType)
      .where('root_source_id', '=', rootSourceId)
      .where('root_chat_id', '=', params.oldChatId)
      .where(exactUtf8ByteLength('root_chat_id', params.oldChatId))
      .executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
  }
}
