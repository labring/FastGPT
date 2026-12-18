import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
  isMongoDocExpiredByProjectedNow
} from '../../../mongo/query';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CHAT_STEP_MEMO_TTL_SECONDS,
  ChatStepMemoCorruptedError,
  ChatStepMemoDomainReadSchema,
  UpsertChatStepMemoWriteSchema,
  type ChatStepMemoDomainDTO,
  type ChatStepMemoRepository,
  type ChatStepMemoScope,
  type UpsertChatStepMemoWriteInput
} from '../repo.type';
import { chatStepMemoMongoCollection, type ChatStepMemoMongoDoc } from './schema';

const CHAT_STEP_MEMO_PROJECTION = {
  _id: 1,
  teamId: 1,
  sourceType: 1,
  sourceId: 1,
  chatId: 1,
  runId: 1,
  epoch: 1,
  memoKey: 1,
  inputDigest: 1,
  outputPayload: 1,
  spillRef: 1,
  nodeResponseId: 1,
  createdAt: 1,
  expiresAt: 1
} as const;

const CHAT_STEP_MEMO_PROJECTION_WITH_NOW = {
  ...CHAT_STEP_MEMO_PROJECTION,
  __dbNow: '$$NOW'
} as const;

const RUN_KEY_UNIQUE_FIELDS = ['runId', 'memoKey'] as const;

/** ChatStepMemo 仓储的 MongoDB 策略实现（Phase 1A：与 chats/chat_checkpoints 保持同事务方言一致）。 */
export class MongoChatStepMemoRepository
  extends MongoRepositoryBase<ChatStepMemoMongoDoc, typeof ChatStepMemoDomainReadSchema>
  implements ChatStepMemoRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatStepMemoMongoCollection,
      readSchema: ChatStepMemoDomainReadSchema,
      runtime
    });
  }

  async findByRunId({
    runId,
    tx,
    useReadReplica
  }: { runId: string } & DbReadOptions): Promise<ChatStepMemoDomainDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!runId) {
      return [];
    }

    // 权威恢复读路径先严格校验每条文档结构（遇损坏行立即 fail-closed 抛错而非静默跳过成 miss），
    // 再基于同次查询投影的服务端 $$NOW 内联过滤已过期（expiresAt <= $$NOW）文档，避免 TTL 后台扫描延迟导致误命中。
    const docs = await this.model
      .find({ runId }, CHAT_STEP_MEMO_PROJECTION_WITH_NOW, readOpts)
      .lean();
    const valid: ChatStepMemoDomainDTO[] = [];
    for (const doc of docs) {
      const parsed = this.readSchema.safeParse(doc);
      if (!parsed.success) {
        throw new ChatStepMemoCorruptedError({
          runId,
          message: `Corrupted chat_step_memos record for runId=${runId}: ${parsed.error.message}`
        });
      }
      if (isMongoDocExpiredByProjectedNow(doc, parsed.data.expiresAt)) {
        continue;
      }
      valid.push(parsed.data);
    }
    return valid;
  }

  async upsertByRunAndKey({
    data,
    now,
    tx
  }: DbWriteOptions & {
    data: UpsertChatStepMemoWriteInput;
    now?: Date;
  }): Promise<ChatStepMemoDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertChatStepMemoWriteSchema.parse(data);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const expiresAt =
      parsed.expiresAt ?? new Date(timestamp.getTime() + CHAT_STEP_MEMO_TTL_SECONDS * 1000);
    const insertId = parsed._id ?? createEntityId();

    const filter = {
      runId: parsed.runId,
      memoKey: parsed.memoKey
    };
    const setFields: Record<string, unknown> = {
      teamId: this.oid(parsed.teamId),
      sourceType: parsed.sourceType,
      sourceId: this.oid(parsed.sourceId),
      chatId: parsed.chatId,
      epoch: parsed.epoch,
      inputDigest: parsed.inputDigest,
      expiresAt,
      ...(parsed.outputPayload !== undefined ? { outputPayload: parsed.outputPayload } : {}),
      ...(parsed.spillRef !== undefined ? { spillRef: parsed.spillRef } : {}),
      ...(parsed.nodeResponseId !== undefined ? { nodeResponseId: parsed.nodeResponseId } : {})
    };
    const unsetFields: Record<string, 1> = {
      ...(parsed.outputPayload === undefined ? { outputPayload: 1 } : {}),
      ...(parsed.spillRef === undefined ? { spillRef: 1 } : {}),
      ...(parsed.nodeResponseId === undefined ? { nodeResponseId: 1 } : {})
    };

    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    // 并发首次插入命中 fg_chat_memo_run_key_u 时，非事务路径有限次重试以原位覆盖，活跃事务内转抛可重试事务冲突。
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
              projection: CHAT_STEP_MEMO_PROJECTION
            }
          )
          .lean();
        return this.parseRow(doc);
      } catch (error) {
        if (
          this.isUniqueConflictOnFields({
            error,
            fields: RUN_KEY_UNIQUE_FIELDS,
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
    tx
  }: ChatStepMemoScope & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    if (sourceOid === null || !chatId) {
      return 0;
    }
    return this.deleteManyCount({ sourceType, sourceId: sourceOid, chatId }, txOpts);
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
    const uniqueChatIds = Array.from(new Set(chatIds.filter((id) => id.length > 0)));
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
