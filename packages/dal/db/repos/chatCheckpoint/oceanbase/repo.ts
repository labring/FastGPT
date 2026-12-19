import { sql, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn
} from '../../../oceanbase/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  ChatCheckpointDomainReadSchema,
  UpsertChatCheckpointWriteSchema,
  type ChatCheckpointDomainDTO,
  type ChatCheckpointRepository,
  type ChatCheckpointScope,
  type UpsertChatCheckpointWriteInput
} from '../repo.type';
import {
  ChatCheckpointTableName,
  type ChatCheckpointDatabase,
  type ChatCheckpointSelectableRow
} from './table';

const MAX_DELETE_BATCH_LIMIT = 10_000;
const UPSERT_MAX_ATTEMPTS = 3;
const CHAT_UNIQUE_KEY = 'fg_chat_ckpt_chat_u';

const CHAT_CHECKPOINT_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'source_type',
  'source_id',
  'chat_id',
  'ai_chat_item_data_id',
  'usage_id',
  'scopes',
  'pending_interrupts',
  'created_at',
  'updated_at'
] as const;

const exactUtf8ByteLength = (column: string, value: string) =>
  sql<SqlBool>`OCTET_LENGTH(${sql.ref(column)}) = ${Buffer.byteLength(value, 'utf8')}`;

const mapRow = (row: ChatCheckpointSelectableRow) => ({
  _id: row._id,
  teamId: row.team_id,
  sourceType: row.source_type,
  sourceId: row.source_id,
  chatId: row.chat_id,
  aiChatItemDataId: row.ai_chat_item_data_id,
  usageId: row.usage_id,
  scopes: parseOceanBaseJsonColumn(row.scopes),
  pendingInterrupts: parseOceanBaseJsonColumn(row.pending_interrupts),
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const hasMatchingInterruptId = (rawPendingInterrupts: unknown, interruptId: string): boolean => {
  const parsed = parseOceanBaseJsonColumn(rawPendingInterrupts);
  if (!Array.isArray(parsed)) {
    return false;
  }
  return parsed.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      !Array.isArray(entry) &&
      (entry as { interruptId?: unknown }).interruptId === interruptId
  );
};

/** ChatCheckpoint 仓储的 OceanBase（Kysely）策略实现。 */
export class OceanBaseChatCheckpointRepository
  extends OceanBaseRepositoryBase<
    ChatCheckpointDatabase,
    typeof ChatCheckpointTableName,
    typeof ChatCheckpointDomainReadSchema
  >
  implements ChatCheckpointRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatCheckpointTableName,
      readSchema: ChatCheckpointDomainReadSchema,
      runtime
    });
  }

  async findByChat({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tx,
    useReadReplica
  }: ChatCheckpointScope &
    DbReadOptions & {
      teamId?: string;
    }): Promise<ChatCheckpointDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const normalizedSourceId = this.tryNormalizeId(sourceId);
    if (normalizedSourceId === null || chatId.length === 0) {
      return null;
    }

    let query = executor
      .selectFrom(ChatCheckpointTableName)
      .select(CHAT_CHECKPOINT_SELECT_COLUMNS)
      .where('source_type', '=', validSourceType)
      .where('source_id', '=', normalizedSourceId)
      .where('chat_id', '=', chatId)
      .where(exactUtf8ByteLength('chat_id', chatId));

    if (teamId !== undefined) {
      const normalizedTeamId = this.tryNormalizeId(teamId);
      if (normalizedTeamId === null) {
        return null;
      }
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(row ? mapRow(row) : null);
  }

  async upsertByChat({
    data,
    now,
    tx
  }: DbWriteOptions & {
    data: UpsertChatCheckpointWriteInput;
    now?: Date;
  }): Promise<ChatCheckpointDomainDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertChatCheckpointWriteSchema.parse(data);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const insertId = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
    const teamId = this.normalizeId(parsed.teamId);
    const sourceId = this.normalizeId(parsed.sourceId);
    const scopesJson = JSON.stringify(parsed.scopes);
    const pendingInterruptsJson = JSON.stringify(parsed.pendingInterrupts);
    const maxAttempts = tx !== undefined ? 1 : UPSERT_MAX_ATTEMPTS;

    // 并发首次插入命中 fg_chat_ckpt_chat_u 唯一键时：非事务路径有限次重试原位覆盖，活跃事务内转抛可重试冲突。
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await writeTx.run(async (exec) => {
          const existing = await exec
            .selectFrom(ChatCheckpointTableName)
            .select(['_id', 'created_at'])
            .where('source_type', '=', parsed.sourceType)
            .where('source_id', '=', sourceId)
            .where('chat_id', '=', parsed.chatId)
            .where(exactUtf8ByteLength('chat_id', parsed.chatId))
            .forUpdate()
            .executeTakeFirst();

          if (existing !== undefined) {
            await exec
              .updateTable(ChatCheckpointTableName)
              .set({
                team_id: teamId,
                ai_chat_item_data_id: parsed.aiChatItemDataId,
                usage_id: parsed.usageId ?? null,
                scopes: scopesJson,
                pending_interrupts: pendingInterruptsJson,
                updated_at: timestamp
              })
              .where('_id', '=', existing._id)
              .executeTakeFirst();

            return this.parseRow(
              mapRow({
                _id: existing._id,
                team_id: teamId,
                source_type: parsed.sourceType,
                source_id: sourceId,
                chat_id: parsed.chatId,
                ai_chat_item_data_id: parsed.aiChatItemDataId,
                usage_id: parsed.usageId ?? null,
                scopes: parsed.scopes,
                pending_interrupts: parsed.pendingInterrupts,
                created_at: existing.created_at,
                updated_at: timestamp
              })
            );
          }

          await this.withUniqueConflict(() =>
            exec
              .insertInto(ChatCheckpointTableName)
              .values({
                _id: insertId,
                team_id: teamId,
                source_type: parsed.sourceType,
                source_id: sourceId,
                chat_id: parsed.chatId,
                ai_chat_item_data_id: parsed.aiChatItemDataId,
                usage_id: parsed.usageId ?? null,
                scopes: scopesJson,
                pending_interrupts: pendingInterruptsJson,
                created_at: timestamp,
                updated_at: timestamp
              })
              .executeTakeFirst()
          );

          return this.parseRow(
            mapRow({
              _id: insertId,
              team_id: teamId,
              source_type: parsed.sourceType,
              source_id: sourceId,
              chat_id: parsed.chatId,
              ai_chat_item_data_id: parsed.aiChatItemDataId,
              usage_id: parsed.usageId ?? null,
              scopes: parsed.scopes,
              pending_interrupts: parsed.pendingInterrupts,
              created_at: timestamp,
              updated_at: timestamp
            })
          );
        });
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            table: ChatCheckpointTableName,
            keyNames: [CHAT_UNIQUE_KEY]
          })
        ) {
          if (tx !== undefined) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent upsert conflict inside transaction`
            );
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent upsert exceeded retry attempts`
          );
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            cause: error
          });
        }
        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} concurrent upsert exceeded retry attempts`
    );
  }

  async deleteByChat({
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    interruptId,
    tx
  }: ChatCheckpointScope &
    DbWriteOptions & {
      aiChatItemDataId?: string;
      interruptId?: string;
    }): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const normalizedSourceId = this.tryNormalizeId(sourceId);
    if (normalizedSourceId === null || chatId.length === 0) {
      return 0;
    }

    if (interruptId === undefined) {
      let query = writeTx.executor
        .deleteFrom(ChatCheckpointTableName)
        .where('source_type', '=', validSourceType)
        .where('source_id', '=', normalizedSourceId)
        .where('chat_id', '=', chatId)
        .where(exactUtf8ByteLength('chat_id', chatId));
      if (aiChatItemDataId) {
        query = query
          .where('ai_chat_item_data_id', '=', aiChatItemDataId)
          .where(exactUtf8ByteLength('ai_chat_item_data_id', aiChatItemDataId));
      }
      const res = await query.executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    }

    return writeTx.run(async (exec) => {
      let selectQuery = exec
        .selectFrom(ChatCheckpointTableName)
        .select(['_id', 'pending_interrupts'])
        .where('source_type', '=', validSourceType)
        .where('source_id', '=', normalizedSourceId)
        .where('chat_id', '=', chatId)
        .where(exactUtf8ByteLength('chat_id', chatId));
      if (aiChatItemDataId) {
        selectQuery = selectQuery
          .where('ai_chat_item_data_id', '=', aiChatItemDataId)
          .where(exactUtf8ByteLength('ai_chat_item_data_id', aiChatItemDataId));
      }
      const existing = await selectQuery.forUpdate().executeTakeFirst();
      if (
        existing === undefined ||
        !hasMatchingInterruptId(existing.pending_interrupts, interruptId)
      ) {
        return 0;
      }
      const res = await exec
        .deleteFrom(ChatCheckpointTableName)
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    });
  }

  async deleteByChats({
    sourceType,
    sourceId,
    chatIds,
    tx
  }: DbWriteOptions & {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatIds: readonly string[];
  }): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const normalizedSourceId = this.tryNormalizeId(sourceId);
    const uniqueChatIds = Array.from(new Set(chatIds));
    if (normalizedSourceId === null || uniqueChatIds.length === 0) {
      return 0;
    }

    let deletedTotal = 0;
    for (const chunk of this.chunkBatch(uniqueChatIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .deleteFrom(ChatCheckpointTableName)
        .where('source_type', '=', validSourceType)
        .where('source_id', '=', normalizedSourceId)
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

  async deleteBySource({
    sourceType,
    sourceId,
    limit,
    tx
  }: DbWriteOptions & {
    sourceType: ChatSourceTypeEnum;
    limit?: number;
    sourceId: string;
  }): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const normalizedSourceId = this.tryNormalizeId(sourceId);
    if (normalizedSourceId === null) {
      return 0;
    }

    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DELETE_BATCH_LIMIT) {
        throw new RangeError('Invalid deletion page size');
      }
      while (true) {
        const rows = await executor
          .selectFrom(ChatCheckpointTableName)
          .select('_id')
          .where('source_type', '=', validSourceType)
          .where('source_id', '=', normalizedSourceId)
          .orderBy('_id', 'asc')
          .limit(limit)
          .execute();
        if (rows.length === 0) {
          return 0;
        }
        let deleted = 0;
        for (const idChunk of this.chunkBatch(
          rows.map((row) => row._id),
          DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
        )) {
          const res = await executor
            .deleteFrom(ChatCheckpointTableName)
            .where('source_type', '=', validSourceType)
            .where('source_id', '=', normalizedSourceId)
            .where('_id', 'in', idChunk)
            .executeTakeFirst();
          deleted += Number(res.numDeletedRows ?? 0n);
        }
        if (deleted > 0) {
          return deleted;
        }
      }
    }

    const res = await executor
      .deleteFrom(ChatCheckpointTableName)
      .where('source_type', '=', validSourceType)
      .where('source_id', '=', normalizedSourceId)
      .executeTakeFirst();
    return Number(res.numDeletedRows ?? 0n);
  }
}
