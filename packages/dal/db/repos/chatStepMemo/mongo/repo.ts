import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  buildEqOrInFilter,
  DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
  isMongoDocExpiredByProjectedNow,
  MAX_MONGO_DELETE_BATCH_LIMIT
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
  type UpsertChatStepMemoResult,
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
  outputPayload: 1,
  nodeResponseId: 1,
  createdAt: 1,
  expiresAt: 1
} as const;

const CHAT_STEP_MEMO_PROJECTION_WITH_NOW = {
  ...CHAT_STEP_MEMO_PROJECTION,
  __dbNow: '$$NOW'
} as const;

const RUN_KEY_UNIQUE_FIELDS = ['runId', 'memoKey'] as const;

/** ChatStepMemo 仓储的 MongoDB 策略实现。 */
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

    // 先基于同次查询投影的服务端 `$$NOW` 排除已过期记录（弥补 Mongo TTL 后台线程 60s 回收窗口），
    // 再对其余有效期行严格校验结构（遇损坏行立即 fail-closed 抛 ChatStepMemoCorruptedError）。
    const docs = await this.model
      .find({ runId }, CHAT_STEP_MEMO_PROJECTION_WITH_NOW, readOpts)
      .lean();
    const valid: ChatStepMemoDomainDTO[] = [];
    for (const doc of docs) {
      const parsedExpiresAt = PersistedDateSchema.safeParse(doc.expiresAt);
      if (parsedExpiresAt.success && isMongoDocExpiredByProjectedNow(doc, parsedExpiresAt.data)) {
        continue;
      }
      const parsed = this.readSchema.safeParse(doc);
      if (!parsed.success) {
        throw new ChatStepMemoCorruptedError({
          runId,
          message: `Corrupted chat_step_memos record for runId=${runId}: ${parsed.error.message}`
        });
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
  }): Promise<UpsertChatStepMemoResult> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertChatStepMemoWriteSchema.parse(data);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const expiresAt =
      parsed.expiresAt ?? new Date(timestamp.getTime() + CHAT_STEP_MEMO_TTL_SECONDS * 1000);
    const insertId = parsed._id ?? createEntityId();

    const filter = {
      runId: parsed.runId,
      memoKey: parsed.memoKey,
      epoch: { $lte: parsed.epoch }
    };
    const setFields: Record<string, unknown> = {
      teamId: this.oid(parsed.teamId),
      sourceType: parsed.sourceType,
      sourceId: this.oid(parsed.sourceId),
      chatId: parsed.chatId,
      epoch: parsed.epoch,
      outputPayload: parsed.outputPayload,
      expiresAt,
      ...(parsed.nodeResponseId !== undefined ? { nodeResponseId: parsed.nodeResponseId } : {})
    };
    const unsetFields: Record<string, 1> = {
      ...(parsed.nodeResponseId === undefined ? { nodeResponseId: 1 } : {})
    };

    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    // 事务内先以 fg_chat_memo_run_key_u 唯一索引做一次点查：MongoDB 事务内命中 11000 会被服务端隐式中止，
    // 提前拦截更高代次写入可零冲突返回 stale 并保住同一事务内的其他写入，无需回滚重试。
    if (inActiveTx) {
      const existing = await this.model
        .findOne({ runId: parsed.runId, memoKey: parsed.memoKey }, { epoch: 1 }, txOpts)
        .lean();
      if (existing && typeof existing.epoch === 'number' && existing.epoch > parsed.epoch) {
        return { status: 'stale' };
      }
    }

    // 非事务路径保持单次原子 findOneAndUpdate（epoch <= parsed.epoch）；命中 fg_chat_memo_run_key_u 冲突后：
    // - 事务内服务端已隐式中止事务，严禁继续在已中止 session 上发二次查询（会触发 251 NoSuchTransaction），直接抛 DbTransactionConflictError 交由外层重试；
    // - 非事务以最小投影复核现有 epoch：已有更高代次立即返回 stale（零重试），仅同/低代并发首次插入才重试。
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
        return {
          status: 'saved',
          memo: this.parseRow(doc)
        };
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
          const existing = await this.model
            .findOne({ runId: parsed.runId, memoKey: parsed.memoKey }, { epoch: 1 }, txOpts)
            .lean();
          if (existing && typeof existing.epoch === 'number' && existing.epoch > parsed.epoch) {
            return { status: 'stale' };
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

  async deleteBySource({
    sourceType,
    sourceId,
    chatIds,
    limit,
    tx
  }: DbWriteOptions & {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatIds?: readonly string[];
    limit?: number;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > MAX_MONGO_DELETE_BATCH_LIMIT)
    ) {
      throw new RangeError('Invalid deletion page size');
    }
    const sourceOid = this.tryOid(sourceId);
    if (sourceOid === null) {
      return 0;
    }

    if (chatIds !== undefined) {
      const uniqueChatIds = Array.from(new Set(chatIds.filter((id) => id.length > 0)));
      if (uniqueChatIds.length === 0) {
        return 0;
      }
      if (limit !== undefined) {
        let remaining = limit;
        let deleted = 0;
        for (const chunk of this.chunkBatch(uniqueChatIds)) {
          if (remaining <= 0) break;
          const count = await this.deleteManyPage({
            filter: {
              sourceType,
              sourceId: sourceOid,
              chatId: buildEqOrInFilter(chunk)
            },
            limit: remaining,
            txOpts
          });
          deleted += count;
          remaining -= count;
        }
        return deleted;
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

    const filter = { sourceType, sourceId: sourceOid };
    return limit === undefined
      ? this.deleteManyCount(filter, txOpts)
      : this.deleteManyPage({ filter, limit, txOpts });
  }
}
