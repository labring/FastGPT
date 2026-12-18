import { sql, type Kysely } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { PersistedDateSchema } from '../../../parse';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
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
  TrackShareBrandExposureUniqueKeyName,
  TrackTableName,
  TrackWorkflowBuilderClickUniqueKeyName,
  type TracksDatabase
} from './table';

const isPlainObject = (value: unknown): value is { [key: string]: unknown } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJsonColumn = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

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

  private async runInWriteTx<T>(
    tx: DbSession | undefined,
    db: Kysely<TracksDatabase>,
    fn: (executor: Kysely<TracksDatabase>) => Promise<T>
  ): Promise<T> {
    if (tx !== undefined) {
      return fn(db);
    }
    if (getConfiguredDbRuntime('oceanbase') === this.runtime) {
      return runInTransaction((activeTx) => fn(this.db(activeTx)), {
        dialect: 'oceanbase',
        datasource: 'main'
      });
    }
    return db.transaction().execute((trx) => fn(trx));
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
            event: parsed.event,
            event_id: parsed.eventId ?? null,
            uid: parsed.uid ?? null,
            team_id: parsed.teamId ?? null,
            tmb_id: parsed.tmbId ?? null,
            create_time: createTime,
            dataset_id: datasetId,
            data: dataJson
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
      ...(dataJson !== null ? { data: parseJsonColumn(dataJson) } : {})
    });
  }

  async flushCountBatch({
    items,
    tx
  }: {
    items: readonly TrackCountBatchItem[];
    tx?: DbSession;
  }): Promise<void> {
    const db = this.db(tx);
    const parsedItems = FlushTrackCountBatchWriteSchema.parse(items);
    if (parsedItems.length === 0) {
      return;
    }

    const buckets = aggregateTrackCountBuckets(parsedItems);

    await this.runInWriteTx(tx, db, async (executor) => {
      for (const bucket of buckets) {
        if (bucket.kind === 'workflowBuilderClick') {
          const initialDataJson = JSON.stringify({ count: bucket.count });
          // 借助部分唯一键与 ON DUPLICATE KEY UPDATE 实现单语句原子累加，并发写不再丢失计数。
          await sql`
            INSERT INTO \`tracks\` (\`_id\`, \`event\`, \`create_time\`, \`data\`)
            VALUES (${createEntityId()}, ${TrackEnum.workflowBuilderClick}, ${bucket.createTime}, ${initialDataJson})
            ON DUPLICATE KEY UPDATE
              \`data\` = JSON_SET(
                COALESCE(\`data\`, JSON_OBJECT()),
                '$.count',
                COALESCE(CAST(JSON_EXTRACT(\`data\`, '$.count') AS DOUBLE), 0) + ${bucket.count}
              )
          `.execute(executor);
          continue;
        }

        if (bucket.kind === 'datasetSearch') {
          const existingRows = await executor
            .selectFrom(TrackTableName)
            .select(['_id', 'data'])
            .where('event', '=', TrackEnum.datasetSearch)
            .where('team_id', '=', bucket.teamId)
            .where('dataset_id', '=', bucket.datasetId)
            .where('create_time', '=', bucket.createTime)
            .orderBy('_id', 'asc')
            .forUpdate()
            .execute();

          const existing = existingRows[0];
          if (existing !== undefined) {
            const parsedData = parseJsonColumn(existing.data);
            const currentCount =
              isPlainObject(parsedData) &&
              typeof parsedData.count === 'number' &&
              Number.isFinite(parsedData.count)
                ? parsedData.count
                : 0;
            await executor
              .updateTable(TrackTableName)
              .set({
                data: JSON.stringify({
                  datasetId: bucket.datasetId,
                  count: currentCount + bucket.count
                })
              })
              .where('_id', '=', existing._id)
              .execute();
          } else {
            await executor
              .insertInto(TrackTableName)
              .values({
                _id: createEntityId(),
                event: TrackEnum.datasetSearch,
                event_id: null,
                uid: null,
                team_id: bucket.teamId,
                tmb_id: null,
                create_time: bucket.createTime,
                dataset_id: bucket.datasetId,
                data: JSON.stringify({
                  datasetId: bucket.datasetId,
                  count: bucket.count
                })
              })
              .execute();
          }
          continue;
        }

        const existingRows = await executor
          .selectFrom(TrackTableName)
          .select(['_id', 'data'])
          .where('event', '=', TrackEnum.teamChatQPM)
          .where('team_id', '=', bucket.teamId)
          .where('create_time', '=', bucket.createTime)
          .orderBy('_id', 'asc')
          .forUpdate()
          .execute();

        const existing = existingRows[0];
        if (existing !== undefined) {
          const parsedData = parseJsonColumn(existing.data);
          const currentCount =
            isPlainObject(parsedData) &&
            typeof parsedData.requestCount === 'number' &&
            Number.isFinite(parsedData.requestCount)
              ? parsedData.requestCount
              : 0;
          await executor
            .updateTable(TrackTableName)
            .set({
              data: JSON.stringify({
                requestCount: currentCount + bucket.count
              })
            })
            .where('_id', '=', existing._id)
            .execute();
        } else {
          await executor
            .insertInto(TrackTableName)
            .values({
              _id: createEntityId(),
              event: TrackEnum.teamChatQPM,
              event_id: null,
              uid: null,
              team_id: bucket.teamId,
              tmb_id: null,
              create_time: bucket.createTime,
              dataset_id: null,
              data: JSON.stringify({
                requestCount: bucket.count
              })
            })
            .execute();
        }
      }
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
    const db = this.readDb({ tx, useReadReplica });
    const validStartTime = PersistedDateSchema.parse(startTime);

    const rows = await db
      .selectFrom(TrackTableName)
      .select(['_id', 'data'])
      .where('event', '=', TrackEnum.teamChatQPM)
      .where('create_time', '>=', validStartTime)
      .execute();

    const mapped = rows.map((row) => {
      const parsedData = parseJsonColumn(row.data);
      const qpm =
        parsedData === null || parsedData === undefined
          ? 0
          : isPlainObject(parsedData)
            ? (parsedData.requestCount ?? 0)
            : parsedData;
      return {
        _id: row._id,
        qpm,
        count: 1
      };
    });

    return this.parseList(mapped, TrackTeamChatQpmCountReadSchema);
  }
}
