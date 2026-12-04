import type { AnyBulkWriteOperation } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import {
  DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
  MongoRepositoryBase,
  isPureMongoDuplicateKeyBulkError,
  type MongoTxOpts
} from '../../../mongo/base';
import {
  collectMongoErrorChain,
  getMongoBulkWriteErrors,
  matchesUniqueConflictTarget,
  resolveUniqueIndexNamesForFields
} from '../../../mongo/errors';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateTrackWriteSchema,
  FlushTrackCountBatchWriteSchema,
  TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT,
  TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT,
  TrackReadSchema,
  TrackTeamChatQpmCountReadSchema,
  type CreateTrackWriteInput,
  type TrackCountBatchItem,
  type TrackDTO,
  type TrackRepository,
  type TrackTeamChatQpmCountDTO
} from '../repo.type';
import { trackMongoCollection, type TrackMongoDoc } from './schema';

type TrackCountBulkDoc = {
  event: TrackEnum;
  teamId?: string;
  createTime: Date;
  'data.count'?: number;
  'data.datasetId'?: string;
  data?: Record<string, unknown>;
};

const buildCountBatchBulkOp = (
  item: TrackCountBatchItem
): AnyBulkWriteOperation<TrackCountBulkDoc> => {
  if (item.event === TrackEnum.workflowBuilderClick) {
    return {
      updateOne: {
        filter: { event: item.event, createTime: item.createTime },
        update: {
          $setOnInsert: { event: item.event, createTime: item.createTime },
          $inc: { 'data.count': item.count }
        },
        upsert: true
      }
    };
  }

  if (item.event === TrackEnum.datasetSearch) {
    return {
      updateOne: {
        filter: {
          event: item.event,
          teamId: item.teamId,
          createTime: item.createTime,
          'data.datasetId': item.datasetId
        },
        // 外部字符串（teamId / datasetId）在聚合更新管道内统一包 $literal，防止 $ 路径注入。
        update: [
          {
            $set: {
              event: { $literal: item.event },
              teamId: { $literal: item.teamId },
              createTime: { $ifNull: ['$createTime', item.createTime] },
              data: {
                datasetId: { $literal: item.datasetId },
                count: { $add: [{ $ifNull: ['$data.count', 0] }, item.count] }
              }
            }
          }
        ],
        upsert: true
      }
    };
  }

  return {
    updateOne: {
      filter: {
        event: item.event,
        teamId: item.teamId,
        createTime: item.createTime
      },
      update: [
        {
          $set: {
            event: { $literal: item.event },
            teamId: { $literal: item.teamId },
            createTime: { $ifNull: ['$createTime', item.createTime] },
            data: {
              requestCount: { $add: [{ $ifNull: ['$data.requestCount', 0] }, item.count] }
            }
          }
        }
      ],
      upsert: true
    }
  };
};

const extractFailedWorkflowClickItems = ({
  error,
  items
}: {
  error: unknown;
  items: readonly TrackCountBatchItem[];
}): TrackCountBatchItem[] | null => {
  const chain = collectMongoErrorChain(error);
  const failedItems: TrackCountBatchItem[] = [];
  const seenIndices = new Set<number>();

  for (const node of chain) {
    const writeErrors = getMongoBulkWriteErrors(node);
    if (writeErrors === undefined) {
      continue;
    }
    for (const entry of writeErrors) {
      if (typeof entry !== 'object' || entry === null || !('index' in entry)) {
        return null;
      }
      const idx = entry.index;
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= items.length) {
        return null;
      }
      const item = items[idx];
      if (item === undefined || item.event !== TrackEnum.workflowBuilderClick) {
        return null;
      }
      if (!seenIndices.has(idx)) {
        seenIndices.add(idx);
        failedItems.push(item);
      }
    }
  }

  if (failedItems.length > 0) {
    return failedItems;
  }
  return items.every((item) => item.event === TrackEnum.workflowBuilderClick) ? [...items] : null;
};

/** Track 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTrackRepository
  extends MongoRepositoryBase<TrackMongoDoc, typeof TrackReadSchema>
  implements TrackRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: trackMongoCollection,
      readSchema: TrackReadSchema,
      runtime
    });
  }

  async create({ data, tx }: { data: CreateTrackWriteInput; tx?: DbSession }): Promise<TrackDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTrackWriteSchema.parse(data);
    const doc = {
      _id: this.oid(parsed._id ?? createEntityId()),
      event: parsed.event,
      ...(parsed.eventId !== undefined ? { eventId: parsed.eventId } : {}),
      ...(parsed.uid !== undefined ? { uid: parsed.uid } : {}),
      ...(parsed.teamId !== undefined ? { teamId: parsed.teamId } : {}),
      ...(parsed.tmbId !== undefined ? { tmbId: parsed.tmbId } : {}),
      createTime: parsed.createTime ?? new Date(),
      ...(parsed.data !== undefined ? { data: parsed.data } : {})
    };

    try {
      return await this.createOne({
        doc,
        txOpts
      });
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        if (
          matchesUniqueConflictTarget({
            error,
            fields: ['event', 'eventId'],
            indexNames: resolveUniqueIndexNamesForFields(this.collection, ['event', 'eventId']),
            fallbackWhenUnknown: false
          })
        ) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT,
            cause: error instanceof DbUniqueConflictError ? error.cause : error
          });
        }
        if (
          matchesUniqueConflictTarget({
            error,
            fields: ['event', 'createTime'],
            indexNames: resolveUniqueIndexNamesForFields(this.collection, ['event', 'createTime']),
            fallbackWhenUnknown: false
          })
        ) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT,
            cause: error instanceof DbUniqueConflictError ? error.cause : error
          });
        }
      }
      throw error;
    }
  }

  async flushCountBatch({
    items,
    tx
  }: {
    items: readonly TrackCountBatchItem[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsedItems = FlushTrackCountBatchWriteSchema.parse(items);
    if (parsedItems.length === 0) {
      return;
    }

    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    for (const chunk of this.chunkBatch(parsedItems)) {
      await this.executeCountBatchChunk({
        items: chunk,
        txOpts,
        inActiveTransaction
      });
    }
  }

  private async executeCountBatchChunk({
    items,
    txOpts,
    inActiveTransaction
  }: {
    items: readonly TrackCountBatchItem[];
    txOpts: MongoTxOpts;
    inActiveTransaction: boolean;
  }): Promise<void> {
    let pendingItems = [...items];
    const maxAttempts = inActiveTransaction ? 1 : DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await this.model.bulkWrite<TrackCountBulkDoc>(pendingItems.map(buildCountBatchBulkOp), {
          ...txOpts,
          ordered: inActiveTransaction
        });
        return;
      } catch (error) {
        if (this.isPureBulkUniqueConflictOnFields({ error, fields: ['event', 'createTime'] })) {
          // 活跃事务内触发 E11000 会直接中止服务端事务，严禁复用已中止会话重试。
          if (inActiveTransaction) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent count batch upsert conflict inside transaction`
            );
          }

          // 仅重试尚未落库的失败 workflowBuilderClick 项，避免误重复累加已成功的 $inc 计数。
          const retryItems = extractFailedWorkflowClickItems({ error, items: pendingItems });
          if (retryItems !== null && attempt + 1 < maxAttempts) {
            pendingItems = retryItems;
            continue;
          }
          if (retryItems !== null) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent count batch upsert exceeded retry attempts`
            );
          }
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT,
            cause: error
          });
        }

        if (isPureMongoDuplicateKeyBulkError(error)) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            cause: error
          });
        }

        throw error;
      }
    }
  }

  async listTeamChatQpmCounts({
    startTime,
    useReadReplica,
    tx
  }: {
    startTime: Date;
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<TrackTeamChatQpmCountDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validStartTime = PersistedDateSchema.parse(startTime);

    const rows = await this.model.aggregate(
      [
        {
          $match: {
            event: TrackEnum.teamChatQPM,
            createTime: { $gte: validStartTime }
          }
        },
        {
          $group: {
            _id: '$_id',
            qpm: { $first: { $ifNull: ['$data.requestCount', 0] } },
            count: { $sum: 1 }
          }
        }
      ],
      {
        ...readOpts,
        allowDiskUse: true
      }
    );

    return this.parseList(rows, TrackTeamChatQpmCountReadSchema);
  }
}
