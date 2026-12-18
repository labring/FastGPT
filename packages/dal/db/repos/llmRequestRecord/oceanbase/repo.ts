import { sql, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { parseOceanBaseJsonColumn } from '../../../oceanbase/helpers';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateLLMRequestRecordWriteSchema,
  LLMRequestRecordReadSchema,
  type CreateLLMRequestRecordWriteInput,
  type LLMRequestRecordDTO,
  type LLMRequestRecordRepository
} from '../repo.type';
import { LLMRequestRecordTableName, type LLMRequestRecordsDatabase } from './table';

type SelectedLLMRequestRecordRow = {
  _id: string;
  team_id: string;
  request_id: string;
  body: unknown;
  response: unknown;
  created_at: Date | null;
  expired_time: Date | null;
};

const toReadCandidate = (row: SelectedLLMRequestRecordRow) => ({
  _id: row._id,
  teamId: row.team_id,
  requestId: row.request_id,
  body: parseOceanBaseJsonColumn(row.body),
  response: parseOceanBaseJsonColumn(row.response),
  ...(row.created_at !== null ? { createdAt: row.created_at } : {}),
  ...(row.expired_time !== null ? { expiredTime: row.expired_time } : {})
});

/** LLMRequestRecord 仓储的 OceanBase 策略实现（路由至 `log` 数据源）。 */
export class OceanBaseLLMRequestRecordRepository
  extends OceanBaseRepositoryBase<
    LLMRequestRecordsDatabase,
    typeof LLMRequestRecordTableName,
    typeof LLMRequestRecordReadSchema
  >
  implements LLMRequestRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: LLMRequestRecordTableName,
      readSchema: LLMRequestRecordReadSchema,
      datasource: 'log',
      runtime
    });
  }

  async create({
    data,
    tx
  }: {
    data: CreateLLMRequestRecordWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const db = this.db(tx);
    const parsed = CreateLLMRequestRecordWriteSchema.parse(data);

    // 显式省略 created_at，与 Mongo 侧新记录口径对齐。
    await this.withUniqueConflict(() =>
      db
        .insertInto(LLMRequestRecordTableName)
        .values({
          _id: createEntityId(),
          team_id: this.normalizeId(parsed.teamId),
          request_id: parsed.requestId,
          body: JSON.stringify(parsed.body),
          response: JSON.stringify(parsed.response),
          expired_time: parsed.expiredTime
        })
        .execute()
    );
  }

  async findByTeamAndRequestId({
    teamId,
    requestId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    requestId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<LLMRequestRecordDTO | null> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || requestId.length === 0) {
      return null;
    }

    const row = await db
      .selectFrom(LLMRequestRecordTableName)
      .select(['_id', 'team_id', 'request_id', 'body', 'response', 'created_at', 'expired_time'])
      .where('team_id', '=', normalizedTeamId)
      .where('request_id', '=', requestId)
      .where((eb) =>
        eb.or([eb('expired_time', 'is', null), sql<SqlBool>`\`expired_time\` > UTC_TIMESTAMP(3)`])
      )
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? toReadCandidate(row) : undefined);
  }

  async findByTeamAndRequestIds({
    teamId,
    requestIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    requestIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<LLMRequestRecordDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const uniqueRequestIds = dedupeNonEmptyStrings(requestIds);
    if (uniqueRequestIds.length === 0) {
      return [];
    }

    const rows: SelectedLLMRequestRecordRow[] = [];
    for (const chunk of this.chunkBatch(uniqueRequestIds)) {
      const chunkRows = await db
        .selectFrom(LLMRequestRecordTableName)
        .select(['_id', 'team_id', 'request_id', 'body', 'response', 'created_at', 'expired_time'])
        .where('team_id', '=', normalizedTeamId)
        .where('request_id', 'in', [...chunk])
        .where((eb) =>
          eb.or([eb('expired_time', 'is', null), sql<SqlBool>`\`expired_time\` > UTC_TIMESTAMP(3)`])
        )
        .orderBy('request_id', 'asc')
        .execute();
      rows.push(...chunkRows);
    }

    rows.sort((a, b) => (a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0));

    return this.parseList(rows.map(toReadCandidate));
  }
}
