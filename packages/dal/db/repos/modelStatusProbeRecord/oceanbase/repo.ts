import { sql, type RawBuilder, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import {
  compareOceanBaseUtf8,
  OceanBaseRepositoryBase,
  sqlOceanBaseBinary,
  sqlOceanBaseExactSha256Match,
  sqlOceanBaseUtf8Bin,
  utcTimestampOffsetExpr
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateModelStatusProbeRecordWriteSchema,
  MODEL_STATUS_PROBE_RECORD_TTL_MS,
  ModelStatusProbeRecordDomainReadSchema,
  ModelStatusProbeRecordStatusReadSchema,
  type CreateModelStatusProbeRecordWriteInput,
  type ModelStatusProbeRecordDomainDTO,
  type ModelStatusProbeRecordRepository,
  type ModelStatusProbeRecordStatusDTO
} from '../repo.type';
import {
  ModelStatusProbeRecordTableName,
  type ModelStatusProbeRecordDatabase,
  type ModelStatusProbeRecordOceanBaseRow
} from './table';

const MODEL_STATUS_PROBE_RECORD_COLUMNS = [
  '_id',
  'model_id',
  'name',
  'model',
  'provider',
  'type',
  'status',
  'latency_ms',
  'attempts',
  'error',
  'started_at',
  'request_started_at',
  'request_ended_at'
] as const;

type ModelStatusProbeRecordSelectedRow = Pick<
  ModelStatusProbeRecordOceanBaseRow,
  (typeof MODEL_STATUS_PROBE_RECORD_COLUMNS)[number]
>;

const buildInlineTtlFilter = (): RawBuilder<SqlBool> =>
  sql<SqlBool>`${sql.ref('request_ended_at')} > ${utcTimestampOffsetExpr(
    MODEL_STATUS_PROBE_RECORD_TTL_MS,
    'sub'
  )}`;

/** ModelStatusProbeRecord 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseModelStatusProbeRecordRepository
  extends OceanBaseRepositoryBase<
    ModelStatusProbeRecordDatabase,
    typeof ModelStatusProbeRecordTableName,
    typeof ModelStatusProbeRecordDomainReadSchema
  >
  implements ModelStatusProbeRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ModelStatusProbeRecordTableName,
      readSchema: ModelStatusProbeRecordDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: ModelStatusProbeRecordSelectedRow) {
    return {
      _id: row._id,
      modelId: row.model_id,
      name: row.name,
      model: row.model,
      provider: row.provider,
      type: row.type,
      status: row.status,
      latencyMs: row.latency_ms,
      attempts: row.attempts,
      error: row.error,
      startedAt: row.started_at,
      requestStartedAt: row.request_started_at,
      requestEndedAt: row.request_ended_at
    };
  }

  async create({
    data,
    tx
  }: {
    data: CreateModelStatusProbeRecordWriteInput;
    tx?: DbSession;
  }): Promise<ModelStatusProbeRecordDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateModelStatusProbeRecordWriteSchema.parse(data);
    const id = this.normalizeId(parsed._id ?? createEntityId());
    const startedAt = parsed.startedAt ?? new Date();

    await this.withUniqueConflict(() =>
      executor
        .insertInto(ModelStatusProbeRecordTableName)
        .values({
          _id: id,
          model_id: sqlOceanBaseUtf8Bin(parsed.modelId),
          name: sqlOceanBaseUtf8Bin(parsed.name),
          model: sqlOceanBaseUtf8Bin(parsed.model),
          provider: sqlOceanBaseUtf8Bin(parsed.provider),
          type: parsed.type,
          status: parsed.status,
          latency_ms: parsed.latencyMs ?? null,
          attempts: parsed.attempts,
          error: parsed.error !== undefined ? sqlOceanBaseUtf8Bin(parsed.error) : null,
          started_at: startedAt,
          request_started_at: parsed.requestStartedAt,
          request_ended_at: parsed.requestEndedAt
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      modelId: parsed.modelId,
      name: parsed.name,
      model: parsed.model,
      provider: parsed.provider,
      type: parsed.type,
      status: parsed.status,
      latencyMs: parsed.latencyMs,
      attempts: parsed.attempts,
      error: parsed.error,
      startedAt,
      requestStartedAt: parsed.requestStartedAt,
      requestEndedAt: parsed.requestEndedAt
    });
  }

  async findByModelIdsSince({
    modelIds,
    since,
    tx,
    useReadReplica
  }: {
    modelIds: readonly string[];
    since: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordDomainDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSince = PersistedDateSchema.parse(since);
    const uniqueModelIds = dedupeNonEmptyStrings(modelIds);
    if (uniqueModelIds.length === 0) {
      return [];
    }

    const chunks = this.chunkBatch(uniqueModelIds);
    const collectedRows: ModelStatusProbeRecordSelectedRow[] = [];

    for (const chunk of chunks) {
      const rows = await executor
        .selectFrom(ModelStatusProbeRecordTableName)
        .select(MODEL_STATUS_PROBE_RECORD_COLUMNS)
        .where('model_id_hash', 'in', chunk.map(hashStr))
        .where(
          sql<SqlBool>`CAST(${sql.ref('model_id')} AS BINARY) IN (${sql.join(
            chunk.map(sqlOceanBaseBinary)
          )})`
        )
        .where('request_ended_at', '>=', validSince)
        .where(buildInlineTtlFilter)
        .orderBy('request_ended_at', 'asc')
        .orderBy('_id', 'asc')
        .execute();
      collectedRows.push(...rows);
    }

    if (chunks.length > 1) {
      collectedRows.sort((a, b) => {
        const aTime =
          a.request_ended_at instanceof Date
            ? a.request_ended_at.getTime()
            : Number.NEGATIVE_INFINITY;
        const bTime =
          b.request_ended_at instanceof Date
            ? b.request_ended_at.getTime()
            : Number.NEGATIVE_INFINITY;
        if (aTime !== bTime) {
          return aTime - bTime;
        }
        return compareOceanBaseUtf8(a._id, b._id);
      });
    }

    return this.parseList(collectedRows.map((row) => this.mapRow(row)));
  }

  async findLatestStatusByModelId({
    modelId,
    minRequestEndedAt,
    tx,
    useReadReplica
  }: {
    modelId: string;
    minRequestEndedAt?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordStatusDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validMinEndedAt =
      minRequestEndedAt !== undefined ? PersistedDateSchema.parse(minRequestEndedAt) : undefined;
    if (modelId.length === 0) {
      return null;
    }

    let query = executor
      .selectFrom(ModelStatusProbeRecordTableName)
      .select(['_id', 'status'])
      .where(
        sqlOceanBaseExactSha256Match({
          hashColumn: 'model_id_hash',
          valueColumn: 'model_id',
          value: modelId
        })
      )
      .where(buildInlineTtlFilter);

    if (validMinEndedAt !== undefined) {
      query = query.where('request_ended_at', '>', validMinEndedAt);
    }

    const row = await query
      .orderBy('request_ended_at', 'desc')
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, status: row.status } : undefined,
      ModelStatusProbeRecordStatusReadSchema
    );
  }

  async deleteByModelIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const uniqueModelIds = dedupeNonEmptyStrings(modelIds);
    if (uniqueModelIds.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (const chunk of this.chunkBatch(uniqueModelIds)) {
      const res = await executor
        .deleteFrom(ModelStatusProbeRecordTableName)
        .where('model_id_hash', 'in', chunk.map(hashStr))
        .where(
          sql<SqlBool>`CAST(${sql.ref('model_id')} AS BINARY) IN (${sql.join(
            chunk.map(sqlOceanBaseBinary)
          )})`
        )
        .executeTakeFirst();
      totalDeleted += Number(res?.numDeletedRows ?? 0n);
    }

    return totalDeleted;
  }
}
