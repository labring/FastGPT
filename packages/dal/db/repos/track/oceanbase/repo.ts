import { createHash } from 'node:crypto';
import type { InsertObject, Kysely, RawBuilder } from 'kysely';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlIndexedBinaryEq,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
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
import {
  TrackCountBucketUniqueKeyName,
  TrackShareBrandExposureUniqueKeyName,
  TrackTableName,
  TrackWorkflowBuilderClickUniqueKeyName,
  type TracksDatabase
} from './table';

type ParsedTrackCountItem = ReturnType<typeof FlushTrackCountBatchWriteSchema.parse>[number];

type AggregatedWorkflowClick = {
  kind: 'workflowBuilderClick';
  sortKey: string;
  createTime: Date;
  count: number;
};

type AggregatedDatasetSearch = {
  kind: 'datasetSearch';
  sortKey: string;
  teamId: string;
  datasetId: string;
  createTime: Date;
  count: number;
};

type AggregatedTeamChatQpm = {
  kind: 'teamChatQPM';
  sortKey: string;
  teamId: string;
  createTime: Date;
  count: number;
};

type AggregatedTrackCountBucket =
  | AggregatedWorkflowClick
  | AggregatedDatasetSearch
  | AggregatedTeamChatQpm;

const NON_TX_TRACK_COUNT_CHUNK_SIZE = 50;

const buildCountBucketKey = (bucket: AggregatedDatasetSearch | AggregatedTeamChatQpm): string => {
  const payload =
    bucket.kind === 'datasetSearch'
      ? ['datasetSearch', bucket.teamId, bucket.datasetId, bucket.createTime.toISOString()]
      : ['teamChatQPM', bucket.teamId, bucket.createTime.toISOString()];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
};

const readFinitePositiveNumber = (raw: unknown): number =>
  typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;

const aggregateTrackCountBuckets = (
  items: readonly ParsedTrackCountItem[]
): AggregatedTrackCountBucket[] => {
  const buckets = new Map<string, AggregatedTrackCountBucket>();

  for (const item of items) {
    if (item.event === TrackEnum.workflowBuilderClick) {
      const sortKey = `0:${item.createTime.getTime()}`;
      const existing = buckets.get(sortKey);
      if (existing !== undefined && existing.kind === 'workflowBuilderClick') {
        existing.count += item.count;
      } else {
        buckets.set(sortKey, {
          kind: 'workflowBuilderClick',
          sortKey,
          createTime: item.createTime,
          count: item.count
        });
      }
      continue;
    }

    if (item.event === TrackEnum.datasetSearch) {
      const sortKey = `1:${item.teamId}\0${item.datasetId}\0${item.createTime.getTime()}`;
      const existing = buckets.get(sortKey);
      if (existing !== undefined && existing.kind === 'datasetSearch') {
        existing.count += item.count;
      } else {
        buckets.set(sortKey, {
          kind: 'datasetSearch',
          sortKey,
          teamId: item.teamId,
          datasetId: item.datasetId,
          createTime: item.createTime,
          count: item.count
        });
      }
      continue;
    }

    const sortKey = `2:${item.teamId}\0${item.createTime.getTime()}`;
    const existing = buckets.get(sortKey);
    if (existing !== undefined && existing.kind === 'teamChatQPM') {
      existing.count += item.count;
    } else {
      buckets.set(sortKey, {
        kind: 'teamChatQPM',
        sortKey,
        teamId: item.teamId,
        createTime: item.createTime,
        count: item.count
      });
    }
  }

  return Array.from(buckets.values()).sort((a, b) =>
    a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0
  );
};

const selectByCountBucketKeyOrFallback = async ({
  executor,
  bucketKey,
  selectFallback
}: {
  executor: Kysely<TracksDatabase>;
  bucketKey: string;
  selectFallback: () => Promise<Array<{ _id: string; data: unknown }>>;
}): Promise<Array<{ _id: string; data: unknown }>> => {
  // 先走唯一索引 fg_trk_count_bucket_uq 点查加锁；仅未命中时回查复合索引覆盖历史 count_bucket_key IS NULL 行，
  // 避免跨索引 OR + FOR UPDATE 在 SeekDB/OceanBase 退化为全表扫描加锁。
  const byBucketKey = await executor
    .selectFrom(TrackTableName)
    .select(['_id', 'data'])
    .where('count_bucket_key', '=', bucketKey)
    .forUpdate()
    .execute();
  if (byBucketKey.length > 0) {
    return byBucketKey;
  }
  return selectFallback();
};

/** Track 仓储的 OceanBase 策略实现（数据源 `main`）。 */
export class OceanBaseTrackRepository
  extends OceanBaseRepositoryBase<TracksDatabase, typeof TrackTableName, typeof TrackReadSchema>
  implements TrackRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TrackTableName,
      readSchema: TrackReadSchema,
      datasource: 'main',
      runtime
    });
  }

  private buildBucketDescriptor(bucket: AggregatedTrackCountBucket): {
    targetUniqueKey: string;
    insertValues: InsertObject<TracksDatabase, typeof TrackTableName>;
    selectExisting: (
      executor: Kysely<TracksDatabase>
    ) => Promise<Array<{ _id: string; data: unknown }>>;
    buildUpdatedData: (existingData: unknown) => RawBuilder<string>;
  } {
    if (bucket.kind === 'workflowBuilderClick') {
      return {
        targetUniqueKey: TrackWorkflowBuilderClickUniqueKeyName,
        insertValues: {
          _id: createEntityId(),
          event: TrackEnum.workflowBuilderClick,
          event_id: null,
          uid: null,
          team_id: null,
          tmb_id: null,
          create_time: bucket.createTime,
          dataset_id: null,
          count_bucket_key: null,
          data: sqlOceanBaseJsonLiteral(JSON.stringify({ count: bucket.count }))
        },
        selectExisting: (executor) =>
          executor
            .selectFrom(TrackTableName)
            .select(['_id', 'data'])
            .where('event', '=', TrackEnum.workflowBuilderClick)
            .where('create_time', '=', bucket.createTime)
            .orderBy('_id', 'asc')
            .forUpdate()
            .execute(),
        buildUpdatedData: (existingData) => {
          const parsed = parseOceanBaseJsonColumn(existingData);
          const existingObj = isPlainRecord(parsed) ? parsed : {};
          return sqlOceanBaseJsonLiteral(
            JSON.stringify({
              ...existingObj,
              count: readFinitePositiveNumber(existingObj.count) + bucket.count
            })
          );
        }
      };
    }

    const bucketKey = buildCountBucketKey(bucket);
    if (bucket.kind === 'datasetSearch') {
      return {
        targetUniqueKey: TrackCountBucketUniqueKeyName,
        insertValues: {
          _id: createEntityId(),
          event: TrackEnum.datasetSearch,
          event_id: null,
          uid: null,
          team_id: sqlOceanBaseUtf8Bin(bucket.teamId),
          tmb_id: null,
          create_time: bucket.createTime,
          dataset_id: sqlOceanBaseUtf8Bin(bucket.datasetId),
          count_bucket_key: bucketKey,
          data: sqlOceanBaseJsonLiteral(
            JSON.stringify({
              datasetId: bucket.datasetId,
              count: bucket.count
            })
          )
        },
        selectExisting: (executor) =>
          selectByCountBucketKeyOrFallback({
            executor,
            bucketKey,
            selectFallback: () =>
              executor
                .selectFrom(TrackTableName)
                .select(['_id', 'data'])
                .where('event', '=', TrackEnum.datasetSearch)
                .where('count_bucket_key', 'is', null)
                .where(sqlIndexedBinaryEq('team_id', bucket.teamId))
                .where(sqlIndexedBinaryEq('dataset_id', bucket.datasetId))
                .where('create_time', '=', bucket.createTime)
                .orderBy('_id', 'asc')
                .forUpdate()
                .execute()
          }),
        buildUpdatedData: (existingData) => {
          const parsed = parseOceanBaseJsonColumn(existingData);
          const currentCount = isPlainRecord(parsed) ? readFinitePositiveNumber(parsed.count) : 0;
          return sqlOceanBaseJsonLiteral(
            JSON.stringify({
              datasetId: bucket.datasetId,
              count: currentCount + bucket.count
            })
          );
        }
      };
    }

    return {
      targetUniqueKey: TrackCountBucketUniqueKeyName,
      insertValues: {
        _id: createEntityId(),
        event: TrackEnum.teamChatQPM,
        event_id: null,
        uid: null,
        team_id: sqlOceanBaseUtf8Bin(bucket.teamId),
        tmb_id: null,
        create_time: bucket.createTime,
        dataset_id: null,
        count_bucket_key: bucketKey,
        data: sqlOceanBaseJsonLiteral(
          JSON.stringify({
            requestCount: bucket.count
          })
        )
      },
      selectExisting: (executor) =>
        selectByCountBucketKeyOrFallback({
          executor,
          bucketKey,
          selectFallback: () =>
            executor
              .selectFrom(TrackTableName)
              .select(['_id', 'data'])
              .where('event', '=', TrackEnum.teamChatQPM)
              .where('count_bucket_key', 'is', null)
              .where(sqlIndexedBinaryEq('team_id', bucket.teamId))
              .where('create_time', '=', bucket.createTime)
              .orderBy('_id', 'asc')
              .forUpdate()
              .execute()
        }),
      buildUpdatedData: (existingData) => {
        const parsed = parseOceanBaseJsonColumn(existingData);
        const currentCount = isPlainRecord(parsed)
          ? readFinitePositiveNumber(parsed.requestCount)
          : 0;
        return sqlOceanBaseJsonLiteral(
          JSON.stringify({
            requestCount: currentCount + bucket.count
          })
        );
      }
    };
  }

  private async lockAndMergeBucket(
    executor: Kysely<TracksDatabase>,
    descriptor: ReturnType<OceanBaseTrackRepository['buildBucketDescriptor']>
  ): Promise<boolean> {
    const existingRows = await descriptor.selectExisting(executor);
    const existing = existingRows[0];
    if (existing === undefined) {
      return false;
    }

    await executor
      .updateTable(TrackTableName)
      .set({
        data: descriptor.buildUpdatedData(existing.data)
      })
      .where('_id', '=', existing._id)
      .execute();

    return true;
  }

  async create({ data, tx }: { data: CreateTrackWriteInput; tx?: DbSession }): Promise<TrackDTO> {
    const db = this.db(tx);
    const parsed = CreateTrackWriteSchema.parse(data);
    const _id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();
    const datasetId =
      parsed.data !== undefined && typeof parsed.data.datasetId === 'string'
        ? parsed.data.datasetId
        : null;
    const dataJson = parsed.data !== undefined ? JSON.stringify(parsed.data) : null;

    try {
      await this.withUniqueConflict(() =>
        db
          .insertInto(TrackTableName)
          .values({
            _id,
            event: sqlOceanBaseUtf8Bin(parsed.event),
            event_id: parsed.eventId !== undefined ? sqlOceanBaseUtf8Bin(parsed.eventId) : null,
            uid: parsed.uid !== undefined ? sqlOceanBaseUtf8Bin(parsed.uid) : null,
            team_id: parsed.teamId !== undefined ? sqlOceanBaseUtf8Bin(parsed.teamId) : null,
            tmb_id: parsed.tmbId !== undefined ? sqlOceanBaseUtf8Bin(parsed.tmbId) : null,
            create_time: createTime,
            dataset_id: datasetId !== null ? sqlOceanBaseUtf8Bin(datasetId) : null,
            count_bucket_key: null,
            data: dataJson !== null ? sqlOceanBaseJsonLiteral(dataJson) : null
          })
          .execute()
      );
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        if (
          this.isUniqueConflictOnKey({
            error,
            keyNames: [TrackShareBrandExposureUniqueKeyName]
          })
        ) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT,
            cause: error instanceof DbUniqueConflictError ? error.cause : error
          });
        }
        if (
          this.isUniqueConflictOnKey({
            error,
            keyNames: [TrackWorkflowBuilderClickUniqueKeyName]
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

    return this.parseRow({
      _id,
      event: parsed.event,
      ...(parsed.eventId !== undefined ? { eventId: parsed.eventId } : {}),
      ...(parsed.uid !== undefined ? { uid: parsed.uid } : {}),
      ...(parsed.teamId !== undefined ? { teamId: parsed.teamId } : {}),
      ...(parsed.tmbId !== undefined ? { tmbId: parsed.tmbId } : {}),
      createTime,
      ...(parsed.data !== undefined ? { data: parsed.data } : {})
    });
  }

  async flushCountBatch({
    items,
    tx
  }: {
    items: readonly TrackCountBatchItem[];
    tx?: DbSession;
  }): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    if (items.length === 0) {
      return;
    }

    const parsedItems = FlushTrackCountBatchWriteSchema.parse(items);
    const buckets = aggregateTrackCountBuckets(parsedItems);

    // 仅在外部显式传入 tx 时保持单事务原子性；无外部 tx 时按有界分片逐批提交，
    // 避免上层已清空内存队列的大批统计刷盘超时导致整窗数据回滚丢失。
    const bucketChunks =
      tx !== undefined ? [buckets] : this.chunkBatch(buckets, NON_TX_TRACK_COUNT_CHUNK_SIZE);
    for (const chunk of bucketChunks) {
      await writeTx.run(async (executor) => {
        for (const bucket of chunk) {
          const descriptor = this.buildBucketDescriptor(bucket);
          const updated = await this.lockAndMergeBucket(executor, descriptor);
          if (updated) {
            continue;
          }

          try {
            await this.withUniqueConflict(() =>
              executor.insertInto(TrackTableName).values(descriptor.insertValues).execute()
            );
          } catch (error) {
            if (
              isDbUniqueConflictError(error) &&
              this.isUniqueConflictOnKey({ error, keyNames: [descriptor.targetUniqueKey] })
            ) {
              const retried = await this.lockAndMergeBucket(executor, descriptor);
              if (retried) {
                continue;
              }
            }
            throw error;
          }
        }
      });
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
    const db = this.readDb({ tx, useReadReplica });
    const validStartTime = PersistedDateSchema.parse(startTime);

    const rows = await db
      .selectFrom(TrackTableName)
      .select(['_id', 'data'])
      .where('event', '=', TrackEnum.teamChatQPM)
      .where('create_time', '>=', validStartTime)
      .execute();

    const mapped = rows.map((row) => {
      const parsedData = parseOceanBaseJsonColumn(row.data);
      const qpm = isPlainRecord(parsedData) ? (parsedData.requestCount ?? 0) : 0;
      return {
        _id: row._id,
        qpm,
        count: 1
      };
    });

    return this.parseList(mapped, TrackTeamChatQpmCountReadSchema);
  }
}
