import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS } from '../../../mongo/query';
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
import { chatCheckpointMongoCollection, type ChatCheckpointMongoDoc } from './schema';

const CHAT_CHECKPOINT_PROJECTION = {
  _id: 1,
  teamId: 1,
  sourceType: 1,
  sourceId: 1,
  chatId: 1,
  aiChatItemDataId: 1,
  usageId: 1,
  appVersionId: 1,
  scopes: 1,
  pendingInterrupts: 1,
  createdAt: 1,
  updatedAt: 1
} as const;

const CHAT_UNIQUE_FIELDS = ['sourceType', 'sourceId', 'chatId'] as const;

type ChatLookupParams = ChatCheckpointScope &
  DbReadOptions & {
    teamId?: string;
  };

/** ChatCheckpoint 仓储的 MongoDB 策略实现。 */
export class MongoChatCheckpointRepository
  extends MongoRepositoryBase<ChatCheckpointMongoDoc, typeof ChatCheckpointDomainReadSchema>
  implements ChatCheckpointRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatCheckpointMongoCollection,
      readSchema: ChatCheckpointDomainReadSchema,
      runtime
    });
  }

  private buildChatFilter({ sourceType, sourceId, chatId, teamId }: ChatLookupParams) {
    const sourceOid = this.tryOid(sourceId);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (sourceOid === null || teamOid === null || !chatId) {
      return null;
    }

    return {
      sourceType,
      sourceId: sourceOid,
      chatId,
      ...(teamOid !== undefined ? { teamId: teamOid } : {})
    };
  }

  async findByChat(params: ChatLookupParams): Promise<ChatCheckpointDomainDTO | null> {
    const readOpts = this.readOpts(params);
    const filter = this.buildChatFilter(params);
    if (!filter) return null;

    const doc = await this.model.findOne(filter, CHAT_CHECKPOINT_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async upsertByChat({
    data,
    now,
    tx
  }: DbWriteOptions & {
    data: UpsertChatCheckpointWriteInput;
    now?: Date;
  }): Promise<ChatCheckpointDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertChatCheckpointWriteSchema.parse(data);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const insertId = parsed._id ?? createEntityId();

    const filter = {
      sourceType: parsed.sourceType,
      sourceId: this.oid(parsed.sourceId),
      chatId: parsed.chatId
    };
    const setFields: Record<string, unknown> = {
      teamId: this.oid(parsed.teamId),
      aiChatItemDataId: parsed.aiChatItemDataId,
      scopes: parsed.scopes,
      pendingInterrupts: parsed.pendingInterrupts,
      updatedAt: timestamp,
      ...(parsed.usageId !== undefined ? { usageId: parsed.usageId } : {}),
      ...(parsed.appVersionId !== undefined ? { appVersionId: parsed.appVersionId } : {})
    };
    const unsetFields: Record<string, 1> = {
      ...(parsed.usageId === undefined ? { usageId: 1 } : {}),
      ...(parsed.appVersionId === undefined ? { appVersionId: 1 } : {})
    };

    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    // 并发首次插入命中 fg_chat_ckpt_chat_u 唯一索引时，非事务路径有限次重试以原位覆盖，活跃事务内转抛可重试事务冲突。
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const doc = await this.model
          .findOneAndUpdate(
            filter,
            {
              $set: setFields,
              ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
              $setOnInsert: {
                _id: this.oid(insertId),
                createdAt: timestamp
              }
            },
            {
              ...txOpts,
              upsert: true,
              returnDocument: 'after',
              projection: CHAT_CHECKPOINT_PROJECTION
            }
          )
          .lean();
        return this.parseRow(doc);
      } catch (error) {
        if (
          this.isUniqueConflictOnFields({
            error,
            fields: CHAT_UNIQUE_FIELDS,
            strict: true
          })
        ) {
          if (inActiveTx) {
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
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    if (sourceOid === null || !chatId) {
      return 0;
    }
    return this.deleteManyCount(
      {
        sourceType,
        sourceId: sourceOid,
        chatId,
        ...(aiChatItemDataId ? { aiChatItemDataId } : {}),
        ...(interruptId ? { 'pendingInterrupts.interruptId': interruptId } : {})
      },
      txOpts
    );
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
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    const uniqueChatIds = Array.from(new Set(chatIds));
    if (sourceOid === null || uniqueChatIds.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: uniqueChatIds,
      txOpts,
      buildFilter: (chatIdFilter) => ({
        sourceType,
        sourceId: sourceOid,
        chatId: chatIdFilter
      })
    });
  }

  async deleteBySource({
    sourceType,
    sourceId,
    tx
  }: DbWriteOptions & {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    if (sourceOid === null) {
      return 0;
    }
    return this.deleteManyCount({ sourceType, sourceId: sourceOid }, txOpts);
  }
}
