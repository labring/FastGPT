import { sql, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isDbUniqueConflictError } from '../../../errors';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlOceanBaseJsonLiteral
} from '../../../oceanbase/base';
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
import {
  LLMRequestRecordTableName,
  LLMRequestRecordTeamRequestUniqueKeyName,
  type LLMRequestRecordsDatabase
} from './table';

const MAX_LLM_REQUEST_CREATE_ATTEMPTS = 3;

type SelectedLLMRequestRecordRow = {
  _id: string;
  team_id: string;
  request_id: Buffer;
  body: unknown;
  response: unknown;
  created_at: Date | null;
  expired_time: Date | null;
};

const toReadCandidate = (row: SelectedLLMRequestRecordRow) => ({
  _id: row._id,
  teamId: row.team_id,
  requestId: row.request_id.toString('utf8'),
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
    const normalizedTeamId = this.normalizeId(parsed.teamId);
    const requestIdBytes = Buffer.from(parsed.requestId, 'utf8');
    const serializedBody = JSON.stringify(parsed.body);
    const serializedResponse = JSON.stringify(parsed.response);

    // 显式省略 created_at，与 Mongo 侧新记录口径对齐。
    // 命中 fg_llm_req_team_req 冲突时，若占位行已过服务端 UTC_TIMESTAMP(3) 且尚未物理清理，
    // 在同一执行器/事务内按原始字节精确删除过期行并有限重试；活跃行、历史 NULL 到期行及 PRIMARY 冲突原样上抛。
    for (let attempt = 0; attempt < MAX_LLM_REQUEST_CREATE_ATTEMPTS; attempt += 1) {
      try {
        await this.withUniqueConflict(() =>
          db
            .insertInto(LLMRequestRecordTableName)
            .values({
              _id: createEntityId(),
              team_id: normalizedTeamId,
              request_id: requestIdBytes,
              body: sqlOceanBaseJsonLiteral(serializedBody),
              response: sqlOceanBaseJsonLiteral(serializedResponse),
              expired_time: parsed.expiredTime
            })
            .execute()
        );
        return;
      } catch (error) {
        if (
          attempt + 1 < MAX_LLM_REQUEST_CREATE_ATTEMPTS &&
          isDbUniqueConflictError(error) &&
          this.isUniqueConflictOnKey({
            error,
            table: LLMRequestRecordTableName,
            keyNames: [LLMRequestRecordTeamRequestUniqueKeyName]
          })
        ) {
          const deleteResult = await db
            .deleteFrom(LLMRequestRecordTableName)
            .where('team_id', '=', normalizedTeamId)
            .where('request_id', '=', requestIdBytes)
            .where('expired_time', 'is not', null)
            .where(sql<SqlBool>`\`expired_time\` <= UTC_TIMESTAMP(3)`)
            .executeTakeFirst();
          // 仅在确实删除过期占位行时重试，防止活跃行或历史 NULL 到期行引发无效循环。
          if (Number(deleteResult?.numDeletedRows ?? 0n) > 0) {
            continue;
          }
        }
        throw error;
      }
    }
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
      .where('request_id', '=', Buffer.from(requestId, 'utf8'))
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
        .where(
          'request_id',
          'in',
          chunk.map((id) => Buffer.from(id, 'utf8'))
        )
        .where((eb) =>
          eb.or([eb('expired_time', 'is', null), sql<SqlBool>`\`expired_time\` > UTC_TIMESTAMP(3)`])
        )
        .orderBy('request_id', 'asc')
        .execute();
      rows.push(...chunkRows);
    }

    rows.sort((a, b) => Buffer.compare(a.request_id, b.request_id));

    return this.parseList(rows.map(toReadCandidate));
  }
}
