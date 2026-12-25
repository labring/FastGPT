import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { delay } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  PendingInterruptEntrySchema,
  type PendingInterruptEntry,
  type WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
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
  ActiveRunBootstrapMetaWriteSchema,
  ChatCheckpointActiveRunSchema,
  ChatCheckpointDomainReadSchema,
  QueuedInterruptAnswerSchema,
  UpsertChatCheckpointWriteSchema,
  type ActiveRunBootstrapMeta,
  type ChatCheckpointActiveRun,
  type ChatCheckpointDomainDTO,
  type ChatCheckpointRepository,
  type ChatCheckpointScope,
  type EnqueueActiveRunAnswersResult,
  type SealActiveRunResult,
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
  version: 1,
  activeRun: 1,
  createdAt: 1,
  updatedAt: 1
} as const;

const ACTIVE_RUN_READ_PROJECTION = {
  _id: 1,
  activeRun: 1
} as const;

const ACTIVE_RUN_CAS_PROJECTION = {
  _id: 1,
  version: 1,
  activeRun: 1,
  isEmptyColdShell: {
    $eq: [{ $cond: [{ $isArray: '$pendingInterrupts' }, { $size: '$pendingInterrupts' }, -1] }, 0]
  }
} as const;

const ActiveRunOnlyReadSchema = z.object({
  activeRun: optionalNullToUndefined(ChatCheckpointActiveRunSchema)
});

const ActiveRunCasStateSchema = z.object({
  version: optionalNullToUndefined(z.number().int().nonnegative()),
  activeRun: optionalNullToUndefined(ChatCheckpointActiveRunSchema),
  isEmptyColdShell: z.boolean().default(false)
});
type ActiveRunCasState = z.infer<typeof ActiveRunCasStateSchema>;

/** 原子递增版本表达式：兼容缺失或显式 null 历史断点（统一按 0 递增至 1），规避 Mongo 8 对 null 执行 $inc 报 TypeMismatch。 */
const ATOMIC_INCREMENT_VERSION_EXPR = {
  $add: [{ $cond: [{ $isNumber: '$version' }, '$version', 0] }, 1]
} as const;

const CHAT_UNIQUE_FIELDS = ['sourceType', 'sourceId', 'chatId'] as const;
const ACTIVE_RUN_CAS_MAX_ATTEMPTS = 16;

const backoffActiveRunCasRetry = async (attempt: number) => {
  if (attempt <= 0) return;
  const jitterMs = 4 + Math.floor(Math.random() * Math.min(20, attempt * 4));
  await delay(jitterMs);
};

/** 兼容存量缺少 version 或显式为 null 的冷断点文档，与 ReadSchema 的 optionalNullToUndefined 语义对称。 */
const buildVersionFilter = (currentVersion: number) =>
  currentVersion === 0 ? { version: { $in: [0, null] } } : { version: currentVersion };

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

  /** 统一归类唯一键冲突：非事务可重试的会话键冲突正常返回以触发下轮重试，其余均抛出规范仓储异常。 */
  private assertCanRetryChatWriteConflict({
    error,
    mode,
    canRetry,
    action
  }: {
    error: unknown;
    mode: 'tx' | 'non-tx';
    canRetry: boolean;
    action: string;
  }): void {
    if (
      this.isUniqueConflictOnFields({
        error,
        fields: CHAT_UNIQUE_FIELDS,
        strict: true
      })
    ) {
      if (mode === 'tx') {
        throw new DbTransactionConflictError(
          error,
          `${this.tableName} concurrent ${action} conflict inside transaction`
        );
      }
      if (canRetry) return;
      throw new DbTransactionConflictError(
        error,
        `${this.tableName} concurrent ${action} exceeded retry attempts`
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

  async findByChat(params: ChatLookupParams): Promise<ChatCheckpointDomainDTO | null> {
    const readOpts = this.readOpts({ ...params, forcePrimary: true });
    const filter = this.buildChatFilter(params);
    if (!filter) return null;

    const doc = await this.model.findOne(filter, CHAT_CHECKPOINT_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async findActiveRunByChat(params: ChatLookupParams): Promise<ChatCheckpointActiveRun | null> {
    const readOpts = this.readOpts({ ...params, forcePrimary: true });
    const filter = this.buildChatFilter(params);
    if (!filter) return null;

    const doc = await this.model.findOne(filter, ACTIVE_RUN_READ_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, ActiveRunOnlyReadSchema)?.activeRun ?? null;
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
    // 聚合更新管道内所有外部字符串/对象均以 $literal 包裹防止 `$` 路径注入，并原子兼容显式 null/缺失 version。
    const setStage: Record<string, unknown> = {
      _id: { $ifNull: ['$_id', this.oid(insertId)] },
      teamId: this.oid(parsed.teamId),
      aiChatItemDataId: { $literal: parsed.aiChatItemDataId },
      scopes: { $literal: parsed.scopes },
      pendingInterrupts: { $literal: parsed.pendingInterrupts },
      version: ATOMIC_INCREMENT_VERSION_EXPR,
      createdAt: { $ifNull: ['$createdAt', timestamp] },
      updatedAt: timestamp,
      ...(parsed.usageId !== undefined ? { usageId: { $literal: parsed.usageId } } : {}),
      ...(parsed.appVersionId !== undefined
        ? { appVersionId: { $literal: parsed.appVersionId } }
        : {})
    };
    const unsetFields: string[] = [
      'activeRun',
      ...(parsed.usageId === undefined ? ['usageId'] : []),
      ...(parsed.appVersionId === undefined ? ['appVersionId'] : [])
    ];
    const updatePipeline: Record<string, unknown>[] = [{ $set: setStage }, { $unset: unsetFields }];

    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    // 并发首次插入命中 fg_chat_ckpt_chat_u 唯一索引时，非事务路径有限次重试以原位覆盖，活跃事务内转抛可重试事务冲突。
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const doc = await this.model
          .findOneAndUpdate(filter, updatePipeline, {
            ...txOpts,
            upsert: true,
            setDefaultsOnInsert: false,
            returnDocument: 'after',
            projection: CHAT_CHECKPOINT_PROJECTION
          })
          .lean();
        return this.parseRow(doc);
      } catch (error) {
        this.assertCanRetryChatWriteConflict({
          error,
          mode: inActiveTx ? 'tx' : 'non-tx',
          canRetry: attempt + 1 < maxAttempts,
          action: 'upsert'
        });
        continue;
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
    appVersionId,
    version,
    requireNoActiveRun,
    tx
  }: ChatCheckpointScope &
    DbWriteOptions & {
      aiChatItemDataId?: string;
      interruptId?: string;
      appVersionId?: string;
      version?: number;
      requireNoActiveRun?: boolean;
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
        ...(interruptId ? { 'pendingInterrupts.interruptId': interruptId } : {}),
        ...(appVersionId ? { appVersionId } : {}),
        ...(version !== undefined ? buildVersionFilter(version) : {}),
        ...(requireNoActiveRun ? { activeRun: null } : {})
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
    limit,
    tx
  }: DbWriteOptions & {
    sourceType: ChatSourceTypeEnum;
    limit?: number;
    sourceId: string;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceOid = this.tryOid(sourceId);
    if (sourceOid === null) {
      return 0;
    }
    const filter = { sourceType, sourceId: sourceOid };
    return limit === undefined
      ? this.deleteManyCount(filter, txOpts)
      : this.deleteManyPage({ filter, limit, txOpts });
  }

  async initActiveRun({
    teamId,
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    appVersionId,
    runId,
    initialActiveEntries,
    initialConsumedIds = [],
    now,
    tx
  }: ActiveRunBootstrapMeta &
    DbWriteOptions & {
      initialActiveEntries: readonly PendingInterruptEntry[];
      initialConsumedIds?: readonly string[];
      now?: Date;
    }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedMeta = ActiveRunBootstrapMetaWriteSchema.parse({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId,
      ...(appVersionId !== undefined ? { appVersionId } : {}),
      runId
    });
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const consumedSet = new Set(initialConsumedIds.filter((id) => id.length > 0));
    const seenActiveIds = new Set<string>();
    const activeInterrupts: PendingInterruptEntry[] = [];

    for (const rawEntry of initialActiveEntries) {
      const entry = PendingInterruptEntrySchema.parse(rawEntry);
      if (consumedSet.has(entry.interruptId) || seenActiveIds.has(entry.interruptId)) {
        continue;
      }
      seenActiveIds.add(entry.interruptId);
      activeInterrupts.push(entry);
    }

    const nextActiveRun: ChatCheckpointActiveRun = {
      runId: parsedMeta.runId,
      activeInterrupts,
      consumedInterruptIds: Array.from(consumedSet),
      queuedAnswers: []
    };
    const filter = {
      sourceType: parsedMeta.sourceType,
      sourceId: this.oid(parsedMeta.sourceId),
      chatId: parsedMeta.chatId
    };
    const isInsertExpr = { $eq: [{ $type: '$_id' }, 'missing'] };
    const updatePipeline: Record<string, unknown>[] = [
      {
        $set: {
          _id: { $ifNull: ['$_id', this.oid(createEntityId())] },
          teamId: { $ifNull: ['$teamId', this.oid(parsedMeta.teamId)] },
          aiChatItemDataId: {
            $ifNull: ['$aiChatItemDataId', { $literal: parsedMeta.aiChatItemDataId }]
          },
          ...(parsedMeta.appVersionId !== undefined
            ? {
                appVersionId: {
                  $cond: [isInsertExpr, { $literal: parsedMeta.appVersionId }, '$appVersionId']
                }
              }
            : {}),
          scopes: { $ifNull: ['$scopes', { $literal: {} }] },
          pendingInterrupts: { $ifNull: ['$pendingInterrupts', { $literal: [] }] },
          activeRun: { $literal: nextActiveRun },
          version: ATOMIC_INCREMENT_VERSION_EXPR,
          createdAt: { $ifNull: ['$createdAt', timestamp] },
          updatedAt: timestamp
        }
      }
    ];
    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    // 仅写入 activeRun 并原子递增 version（兼容显式 null/缺失版本），绝不覆写既有冷断点的 scopes / pendingInterrupts。
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await this.model.findOneAndUpdate(filter, updatePipeline, {
          ...txOpts,
          upsert: true,
          setDefaultsOnInsert: false,
          projection: { _id: 1 }
        });
        return;
      } catch (error) {
        this.assertCanRetryChatWriteConflict({
          error,
          mode: inActiveTx ? 'tx' : 'non-tx',
          canRetry: attempt + 1 < maxAttempts,
          action: 'initActiveRun'
        });
        continue;
      }
    }
  }

  async registerActiveRunInterrupt({
    teamId,
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    appVersionId,
    runId,
    entry,
    allowBootstrap = true,
    now,
    tx
  }: ActiveRunBootstrapMeta &
    DbWriteOptions & {
      entry: PendingInterruptEntry;
      allowBootstrap?: boolean;
      now?: Date;
    }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsedMeta = ActiveRunBootstrapMetaWriteSchema.parse({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId,
      ...(appVersionId !== undefined ? { appVersionId } : {}),
      runId
    });
    const parsedEntry = PendingInterruptEntrySchema.parse(entry);
    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const baseFilter = {
      sourceType: parsedMeta.sourceType,
      sourceId: this.oid(parsedMeta.sourceId),
      chatId: parsedMeta.chatId
    };
    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : ACTIVE_RUN_CAS_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (maxAttempts > 1) await backoffActiveRunCasRetry(attempt);
      const doc = this.parseNullable(
        await this.model.findOne(baseFilter, ACTIVE_RUN_CAS_PROJECTION, readOpts).lean(),
        ActiveRunCasStateSchema
      );

      if (!doc) {
        if (!allowBootstrap) return false;
        try {
          await this.model.create(
            [
              {
                _id: this.oid(createEntityId()),
                teamId: this.oid(parsedMeta.teamId),
                sourceType: parsedMeta.sourceType,
                sourceId: baseFilter.sourceId,
                chatId: parsedMeta.chatId,
                aiChatItemDataId: parsedMeta.aiChatItemDataId,
                ...(parsedMeta.appVersionId !== undefined
                  ? { appVersionId: parsedMeta.appVersionId }
                  : {}),
                scopes: {},
                pendingInterrupts: [],
                version: 1,
                activeRun: {
                  runId: parsedMeta.runId,
                  activeInterrupts: [parsedEntry],
                  consumedInterruptIds: [],
                  queuedAnswers: []
                },
                createdAt: timestamp,
                updatedAt: timestamp
              }
            ],
            txOpts
          );
          return true;
        } catch (error) {
          this.assertCanRetryChatWriteConflict({
            error,
            mode: inActiveTx ? 'tx' : 'non-tx',
            canRetry: attempt + 1 < maxAttempts,
            action: 'registerActiveRunInterrupt'
          });
          continue;
        }
      }

      const currentVersion = doc.version ?? 0;
      if (!doc.activeRun) {
        if (!allowBootstrap) return false;
        const res = await this.model.updateOne(
          {
            ...baseFilter,
            ...buildVersionFilter(currentVersion),
            activeRun: null
          },
          {
            $set: {
              activeRun: {
                runId: parsedMeta.runId,
                activeInterrupts: [parsedEntry],
                consumedInterruptIds: [],
                queuedAnswers: []
              },
              version: currentVersion + 1,
              updatedAt: timestamp
            }
          },
          txOpts
        );
        if (res.modifiedCount === 1) return true;
        continue;
      }

      if (doc.activeRun.runId !== parsedMeta.runId) return false;
      if (doc.activeRun.consumedInterruptIds.includes(parsedEntry.interruptId)) return false;
      if (
        doc.activeRun.activeInterrupts.some((item) => item.interruptId === parsedEntry.interruptId)
      ) {
        return true;
      }

      const res = await this.model.updateOne(
        {
          ...baseFilter,
          ...buildVersionFilter(currentVersion),
          'activeRun.runId': parsedMeta.runId
        },
        {
          $set: {
            'activeRun.activeInterrupts': [...doc.activeRun.activeInterrupts, parsedEntry],
            version: currentVersion + 1,
            updatedAt: timestamp
          }
        },
        txOpts
      );
      if (res.modifiedCount === 1) return true;
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} registerActiveRunInterrupt exceeded CAS retry attempts`
    );
  }

  async enqueueActiveRunAnswers({
    sourceType,
    sourceId,
    chatId,
    runId,
    answers,
    now,
    tx
  }: ChatCheckpointScope &
    DbWriteOptions & {
      runId: string;
      answers: readonly WorkflowInterruptAnswerItem[];
      now?: Date;
    }): Promise<EnqueueActiveRunAnswersResult> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const baseFilter = this.buildChatFilter({ sourceType, sourceId, chatId });
    if (!baseFilter || !runId) return { status: 'not_running' };
    if (answers.length === 0) return { status: 'invalid_interrupt', interruptId: '' };

    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const parsedQueued = answers.map((item) =>
      QueuedInterruptAnswerSchema.parse({
        interruptId: item.interruptId,
        ...(item.payload !== undefined ? { payload: item.payload } : {}),
        submittedAt: timestamp
      })
    );
    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : ACTIVE_RUN_CAS_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (maxAttempts > 1) await backoffActiveRunCasRetry(attempt);
      const doc = this.parseNullable(
        await this.model.findOne(baseFilter, ACTIVE_RUN_CAS_PROJECTION, readOpts).lean(),
        ActiveRunCasStateSchema
      );
      if (!doc?.activeRun || doc.activeRun.runId !== runId) {
        return { status: 'not_running' };
      }

      const activeIds = new Set(doc.activeRun.activeInterrupts.map((entry) => entry.interruptId));
      const consumedIds = new Set(doc.activeRun.consumedInterruptIds);
      const seenInBatch = new Set<string>();

      for (const item of parsedQueued) {
        if (consumedIds.has(item.interruptId) || seenInBatch.has(item.interruptId)) {
          return { status: 'already_submitted', interruptId: item.interruptId };
        }
        if (!activeIds.has(item.interruptId)) {
          return { status: 'invalid_interrupt', interruptId: item.interruptId };
        }
        seenInBatch.add(item.interruptId);
      }

      const currentVersion = doc.version ?? 0;
      const nextActiveRun: ChatCheckpointActiveRun = {
        runId,
        activeInterrupts: doc.activeRun.activeInterrupts.filter(
          (entry) => !seenInBatch.has(entry.interruptId)
        ),
        consumedInterruptIds: [...doc.activeRun.consumedInterruptIds, ...Array.from(seenInBatch)],
        queuedAnswers: [...doc.activeRun.queuedAnswers, ...parsedQueued]
      };

      const res = await this.model.updateOne(
        {
          ...baseFilter,
          ...buildVersionFilter(currentVersion),
          'activeRun.runId': runId
        },
        {
          $set: {
            activeRun: nextActiveRun,
            version: currentVersion + 1,
            updatedAt: timestamp
          }
        },
        txOpts
      );
      if (res.modifiedCount === 1) {
        return {
          status: 'accepted',
          acceptedInterruptIds: parsedQueued.map((item) => item.interruptId),
          runId
        };
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} enqueueActiveRunAnswers exceeded CAS retry attempts`
    );
  }

  async ackQueuedAnswers({
    sourceType,
    sourceId,
    chatId,
    runId,
    interruptIds,
    now,
    tx
  }: ChatCheckpointScope &
    DbWriteOptions & {
      runId: string;
      interruptIds: readonly string[];
      now?: Date;
    }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const baseFilter = this.buildChatFilter({ sourceType, sourceId, chatId });
    const idSet = new Set(interruptIds.filter((id) => id.length > 0));
    if (!baseFilter || !runId || idSet.size === 0) return 0;

    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const inActiveTx = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTx ? 1 : ACTIVE_RUN_CAS_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (maxAttempts > 1) await backoffActiveRunCasRetry(attempt);
      const doc = this.parseNullable(
        await this.model.findOne(baseFilter, ACTIVE_RUN_CAS_PROJECTION, readOpts).lean(),
        ActiveRunCasStateSchema
      );
      if (!doc?.activeRun || doc.activeRun.runId !== runId) {
        return 0;
      }

      const nextQueued = doc.activeRun.queuedAnswers.filter((item) => !idSet.has(item.interruptId));
      const removedCount = doc.activeRun.queuedAnswers.length - nextQueued.length;
      if (removedCount === 0) return 0;

      const currentVersion = doc.version ?? 0;
      const res = await this.model.updateOne(
        {
          ...baseFilter,
          ...buildVersionFilter(currentVersion),
          'activeRun.runId': runId
        },
        {
          $set: {
            'activeRun.queuedAnswers': nextQueued,
            version: currentVersion + 1,
            updatedAt: timestamp
          }
        },
        txOpts
      );
      if (res.modifiedCount === 1) {
        return removedCount;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} ackQueuedAnswers exceeded CAS retry attempts`
    );
  }

  private async removeActiveRunCas({
    baseFilter,
    doc,
    runId,
    timestamp,
    txOpts
  }: {
    baseFilter: Record<string, unknown>;
    doc: ActiveRunCasState;
    runId: string;
    timestamp: Date;
    txOpts: ReturnType<MongoChatCheckpointRepository['txOpts']>;
  }): Promise<boolean> {
    const currentVersion = doc.version ?? 0;
    const casFilter = {
      ...baseFilter,
      ...buildVersionFilter(currentVersion),
      'activeRun.runId': runId
    };
    // 无冷断点数据的全新运行临时外壳在封口/清理时直接物理删除；有冷断点或非数组脏态仅移除 activeRun。
    if (doc.isEmptyColdShell) {
      return (await this.model.deleteOne(casFilter, txOpts)).deletedCount === 1;
    }
    const res = await this.model.updateOne(
      casFilter,
      {
        $unset: { activeRun: 1 },
        $set: { version: currentVersion + 1, updatedAt: timestamp }
      },
      txOpts
    );
    return res.modifiedCount === 1;
  }

  async trySealActiveRun({
    sourceType,
    sourceId,
    chatId,
    runId,
    now,
    tx
  }: ChatCheckpointScope &
    DbWriteOptions & {
      runId: string;
      now?: Date;
    }): Promise<SealActiveRunResult> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const baseFilter = this.buildChatFilter({ sourceType, sourceId, chatId });
    if (!baseFilter || !runId) return { status: 'sealed' };

    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const maxAttempts = this.isInActiveTransaction(txOpts) ? 1 : ACTIVE_RUN_CAS_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (maxAttempts > 1) await backoffActiveRunCasRetry(attempt);
      const doc = this.parseNullable(
        await this.model.findOne(baseFilter, ACTIVE_RUN_CAS_PROJECTION, readOpts).lean(),
        ActiveRunCasStateSchema
      );
      if (!doc?.activeRun || doc.activeRun.runId !== runId) {
        return { status: 'sealed' };
      }

      if (doc.activeRun.queuedAnswers.length > 0) {
        return {
          status: 'has_pending_answers',
          answers: doc.activeRun.queuedAnswers.map(({ interruptId, payload }) => ({
            interruptId,
            ...(payload !== undefined ? { payload } : {})
          }))
        };
      }

      if (await this.removeActiveRunCas({ baseFilter, doc, runId, timestamp, txOpts })) {
        return { status: 'sealed' };
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} trySealActiveRun exceeded CAS retry attempts`
    );
  }

  async clearActiveRun({
    sourceType,
    sourceId,
    chatId,
    runId,
    now,
    tx
  }: ChatCheckpointScope &
    DbWriteOptions & {
      runId?: string;
      now?: Date;
    }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const baseFilter = this.buildChatFilter({ sourceType, sourceId, chatId });
    if (!baseFilter) return;

    const timestamp = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const maxAttempts = this.isInActiveTransaction(txOpts) ? 1 : ACTIVE_RUN_CAS_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (maxAttempts > 1) await backoffActiveRunCasRetry(attempt);
      const doc = this.parseNullable(
        await this.model.findOne(baseFilter, ACTIVE_RUN_CAS_PROJECTION, readOpts).lean(),
        ActiveRunCasStateSchema
      );
      if (!doc?.activeRun) return;
      if (runId !== undefined && doc.activeRun.runId !== runId) return;

      if (
        await this.removeActiveRunCas({
          baseFilter,
          doc,
          runId: doc.activeRun.runId,
          timestamp,
          txOpts
        })
      ) {
        return;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} clearActiveRun exceeded CAS retry attempts`
    );
  }
}
