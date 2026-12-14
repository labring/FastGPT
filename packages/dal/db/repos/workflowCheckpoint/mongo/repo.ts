import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS } from '../../../mongo/query';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  UpsertActiveWorkflowCheckpointWriteSchema,
  WorkflowCheckpointDomainReadSchema,
  type UpsertActiveWorkflowCheckpointWriteInput,
  type WorkflowCheckpointChatScope,
  type WorkflowCheckpointDomainDTO,
  type WorkflowCheckpointRepository
} from '../repo.type';
import { workflowCheckpointMongoCollection, type WorkflowCheckpointMongoDoc } from './schema';

const WORKFLOW_CHECKPOINT_PROJECTION = {
  _id: 1,
  teamId: 1,
  sourceType: 1,
  sourceId: 1,
  chatId: 1,
  aiChatItemDataId: 1,
  usageId: 1,
  status: 1,
  answeredByDataId: 1,
  scopes: 1,
  pendingInterrupts: 1,
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 1
} as const;

const WORKFLOW_CHECKPOINT_HEAD_INTERRUPT_PROJECTION = {
  _id: 0,
  'pendingInterrupts.interruptId': 1
} as const;

const WorkflowCheckpointHeadInterruptReadSchema = z.object({
  pendingInterrupts: z.array(z.object({ interruptId: z.string().min(1) })).optional()
});

const ONE_ACTIVE_UNIQUE_FIELDS = ['sourceType', 'sourceId', 'chatId'] as const;

type ActiveChatLookupParams = WorkflowCheckpointChatScope &
  DbReadOptions & {
    teamId?: string;
    now?: Date;
  };

/** WorkflowCheckpoint 仓储的 MongoDB 策略实现。 */
export class MongoWorkflowCheckpointRepository
  extends MongoRepositoryBase<WorkflowCheckpointMongoDoc, typeof WorkflowCheckpointDomainReadSchema>
  implements WorkflowCheckpointRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: workflowCheckpointMongoCollection,
      readSchema: WorkflowCheckpointDomainReadSchema,
      runtime
    });
  }

  private buildActiveChatFilter({
    sourceType,
    sourceId,
    chatId,
    teamId,
    now
  }: ActiveChatLookupParams) {
    const sourceOid = this.tryOid(sourceId);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (sourceOid === null || teamOid === null || !chatId) {
      return null;
    }

    const cutoff = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    return {
      sourceType,
      sourceId: sourceOid,
      chatId,
      status: 'active' as const,
      expiresAt: { $gt: cutoff },
      ...(teamOid !== undefined ? { teamId: teamOid } : {})
    };
  }

  async findActiveByChat(
    params: ActiveChatLookupParams
  ): Promise<WorkflowCheckpointDomainDTO | null> {
    const readOpts = this.readOpts(params);
    const filter = this.buildActiveChatFilter(params);
    if (!filter) return null;

    const doc = await this.model.findOne(filter, WORKFLOW_CHECKPOINT_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async findActiveHeadInterruptIdByChat(params: ActiveChatLookupParams): Promise<string | null> {
    const readOpts = this.readOpts(params);
    const filter = this.buildActiveChatFilter(params);
    if (!filter) return null;

    const doc = await this.model
      .findOne(filter, WORKFLOW_CHECKPOINT_HEAD_INTERRUPT_PROJECTION, readOpts)
      .lean();
    return (
      this.parseNullable(doc, WorkflowCheckpointHeadInterruptReadSchema)?.pendingInterrupts?.[0]
        ?.interruptId ?? null
    );
  }

  async upsertActive({
    data,
    now,
    tx
  }: DbWriteOptions & {
    data: UpsertActiveWorkflowCheckpointWriteInput;
    now?: Date;
  }): Promise<WorkflowCheckpointDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertActiveWorkflowCheckpointWriteSchema.parse(data);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const insertId = parsed._id ?? createEntityId();

    const filter = {
      sourceType: parsed.sourceType,
      sourceId: this.oid(parsed.sourceId),
      chatId: parsed.chatId,
      status: 'active' as const
    };
    const setFields: Record<string, unknown> = {
      teamId: this.oid(parsed.teamId),
      aiChatItemDataId: parsed.aiChatItemDataId,
      scopes: parsed.scopes,
      pendingInterrupts: parsed.pendingInterrupts,
      updatedAt: timestamp,
      expiresAt: parsed.expiresAt,
      ...(parsed.usageId !== undefined ? { usageId: parsed.usageId } : {})
    };
    const unsetFields: Record<string, 1> = {
      answeredByDataId: 1,
      ...(parsed.usageId === undefined ? { usageId: 1 } : {})
    };

    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    // fg_wf_ckpt_one_active_u 为带 partialFilterExpression: { status: 'active' } 的 3 列部分唯一索引；
    // 并发首次插入命中该唯一索引时在非事务路径有限次重试以原位覆盖，活跃事务内转抛可重试事务冲突。
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const doc = await this.model
          .findOneAndUpdate(
            filter,
            {
              $set: setFields,
              $unset: unsetFields,
              $setOnInsert: {
                _id: this.oid(insertId),
                createdAt: timestamp
              }
            },
            {
              ...txOpts,
              upsert: true,
              returnDocument: 'after',
              projection: WORKFLOW_CHECKPOINT_PROJECTION
            }
          )
          .lean();
        return this.parseRow(doc);
      } catch (error) {
        if (
          this.isUniqueConflictOnFields({
            error,
            fields: ONE_ACTIVE_UNIQUE_FIELDS,
            strict: true
          })
        ) {
          if (inActiveTx) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent active upsert conflict inside transaction`
            );
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent active upsert exceeded retry attempts`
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
      `${this.tableName} concurrent active upsert exceeded retry attempts`
    );
  }

  async markConsumed({
    id,
    answeredByDataId,
    expiresAt,
    now,
    tx
  }: DbWriteOptions & {
    id: string;
    answeredByDataId: string;
    expiresAt: Date;
    now?: Date;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null || !answeredByDataId) {
      return false;
    }
    const validExpiresAt = PersistedDateSchema.parse(expiresAt);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();

    const res = await this.model.updateOne(
      { _id: idOid, status: 'active' },
      {
        $set: {
          status: 'consumed',
          answeredByDataId,
          expiresAt: validExpiresAt,
          updatedAt: timestamp
        }
      },
      txOpts
    );

    return (res.modifiedCount ?? 0) > 0;
  }

  async findLatestConsumedByAnsweredDataIds({
    sourceType,
    sourceId,
    chatId,
    answeredByDataIds,
    now,
    tx,
    useReadReplica
  }: WorkflowCheckpointChatScope &
    DbReadOptions & {
      answeredByDataIds: readonly string[];
      now?: Date;
    }): Promise<WorkflowCheckpointDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceOid = this.tryOid(sourceId);
    const uniqueDataIds = dedupeNonEmptyStrings(answeredByDataIds);
    if (sourceOid === null || !chatId || uniqueDataIds.length === 0) {
      return null;
    }

    const cutoff = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const doc = await this.model
      .findOne(
        {
          sourceType,
          sourceId: sourceOid,
          chatId,
          status: 'consumed',
          answeredByDataId: uniqueDataIds.length === 1 ? uniqueDataIds[0] : { $in: uniqueDataIds },
          expiresAt: { $gt: cutoff }
        },
        WORKFLOW_CHECKPOINT_PROJECTION,
        {
          ...readOpts,
          sort: { updatedAt: -1, _id: -1 }
        }
      )
      .lean();

    return this.parseNullable(doc);
  }

  async reopenConsumed({
    id,
    expiresAt,
    now,
    tx
  }: DbWriteOptions & {
    id: string;
    expiresAt: Date;
    now?: Date;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }
    const validExpiresAt = PersistedDateSchema.parse(expiresAt);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();

    const res = await this.withUniqueConflict(
      () =>
        this.model.updateOne(
          { _id: idOid, status: 'consumed' },
          {
            $set: {
              status: 'active',
              expiresAt: validExpiresAt,
              updatedAt: timestamp
            },
            $unset: {
              answeredByDataId: 1
            }
          },
          txOpts
        ),
      { constraint: 'fg_wf_ckpt_one_active_u' }
    );

    return (res.modifiedCount ?? 0) > 0;
  }

  async deleteById({ id, tx }: DbWriteOptions & { id: string }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return 0;
    }
    return this.deleteOneCount({ _id: idOid }, txOpts);
  }

  async deleteByChat({
    sourceType,
    sourceId,
    chatId,
    tx
  }: WorkflowCheckpointChatScope & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    if (sourceOid === null || !chatId) {
      return 0;
    }
    return this.deleteManyCount({ sourceType, sourceId: sourceOid, chatId }, txOpts);
  }

  async deleteByAiChatItemDataIds({
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataIds,
    tx
  }: WorkflowCheckpointChatScope &
    DbWriteOptions & {
      aiChatItemDataIds: readonly string[];
    }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    const uniqueDataIds = dedupeNonEmptyStrings(aiChatItemDataIds);
    if (sourceOid === null || !chatId || uniqueDataIds.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: uniqueDataIds,
      txOpts,
      buildFilter: (dataIdFilter) => ({
        sourceType,
        sourceId: sourceOid,
        chatId,
        aiChatItemDataId: dataIdFilter
      })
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
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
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
