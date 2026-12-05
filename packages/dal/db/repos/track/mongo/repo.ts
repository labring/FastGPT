import type { FilterQuery } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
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

const buildCountBatchUpsertOp = (
  item: TrackCountBatchItem
): {
  filter: FilterQuery<TrackMongoDoc>;
  update: Record<string, unknown> | Record<string, unknown>[];
} => {
  if (item.event === TrackEnum.workflowBuilderClick) {
    return {
      filter: { event: item.event, createTime: item.createTime },
      update: {
        $setOnInsert: { event: item.event, createTime: item.createTime },
        $inc: { 'data.count': item.count }
      }
    };
  }

  if (item.event === TrackEnum.datasetSearch) {
    return {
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
      ]
    };
  }

  return {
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
    ]
  };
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

    // 仅重试尚未落库的失败 workflowBuilderClick 项，避免误重复累加已成功的 $inc 计数。
    await this.bulkUpsertChunked({
      operations: parsedItems.map(buildCountBatchUpsertOp),
      uniqueKeyFields: ['event', 'createTime'],
      retryMode: 'collidingOnly',
      canRetryOperation: (op) => op.filter.event === TrackEnum.workflowBuilderClick,
      uniqueConflictConstraint: TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT,
      txOpts
    });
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
