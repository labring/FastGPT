import { createHash } from 'node:crypto';
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import z from 'zod';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlIndexedBinaryEq,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  PendingUsageSchema,
  StoredUsageSchema,
  type StoredUsage,
  type UsageTaskRepository
} from '../repo.type';
import { UsageTaskTableName, type UsageTaskDatabase } from './table';

const PENDING_TEAMS_BATCH_SIZE = 100;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PendingTeamIdRowSchema = z.object({ _id: EntityIdStringSchema });

const digest = (json: string): string => createHash('sha256').update(json).digest('hex');

/**
 * 规范化 JSON 序列化（按对象键字典序排列并跳过 `undefined` 属性，将 `Date` 归约为 ISO 串），
 * 屏蔽 OceanBase `JSON` 列对物理键序重排的影响，确保 `register` 与 `readBatch` 摘要 1:1 等价。
 */
const canonicalJsonStringify = (value: unknown): string => {
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if ('toJSON' in value && typeof value.toJSON === 'function') {
    return canonicalJsonStringify(value.toJSON());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJsonStringify(item))).join(',')}]`;
  }

  const entries: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const prop = Reflect.get(value, key);
    if (prop === undefined) {
      continue;
    }
    entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(prop)}`);
  }
  return `{${entries.join(',')}}`;
};

const decodeTaskPayload = (raw: unknown): { serialized: string; hydrated: unknown } | undefined => {
  const parsed = parseOceanBaseJsonColumn(raw);
  // parseOceanBaseJsonColumn 对损坏 JSON 字符串原样透传；非对象载荷统一隔离进 invalid。
  if (parsed === null || parsed === undefined || typeof parsed !== 'object') {
    return undefined;
  }

  const serialized = canonicalJsonStringify(parsed);
  if (!isPlainRecord(parsed) || typeof parsed.occurredAt !== 'string') {
    return { serialized, hydrated: parsed };
  }
  if (ISO_DATETIME_RE.test(parsed.occurredAt)) {
    const timestamp = Date.parse(parsed.occurredAt);
    if (!Number.isNaN(timestamp)) {
      return { serialized, hydrated: { ...parsed, occurredAt: new Date(timestamp) } };
    }
  }
  return { serialized, hydrated: parsed };
};

const notExpiredPredicate = (): RawBuilder<SqlBool> =>
  sql<SqlBool>`(${sql.ref('expires_at')} IS NULL OR ${sql.ref('expires_at')} > UTC_TIMESTAMP(3))`;

/** UsageTask 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseUsageTaskRepository
  extends OceanBaseRepositoryBase<
    UsageTaskDatabase,
    typeof UsageTaskTableName,
    typeof PendingUsageSchema
  >
  implements UsageTaskRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: UsageTaskTableName,
      readSchema: PendingUsageSchema,
      runtime
    });
  }

  async register(input: StoredUsage, tx?: DbSession): Promise<boolean> {
    const executor = this.db(tx);
    const payload = StoredUsageSchema.parse(input);
    const payloadHash = digest(canonicalJsonStringify(payload));
    const payloadJson = sqlOceanBaseJson(payload);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let inserted = false;
      try {
        // 避免使用 INSERT IGNORE（会吞掉 1406 等非唯一冲突写错误），仅捕获本表 PRIMARY 重复并走后续状态判定。
        await this.withUniqueConflict(() =>
          executor
            .insertInto(UsageTaskTableName)
            .values({
              _id: payload.eventId,
              team_id: payload.teamId,
              created_at: sql<Date>`UTC_TIMESTAMP(3)`,
              payload_hash: payloadHash,
              status: 'pending',
              payload_json: payloadJson,
              usage_id: null,
              settled_at: null,
              expires_at: null,
              blocked_at: null,
              reason: null
            })
            .executeTakeFirst()
        );
        inserted = true;
      } catch (error) {
        if (
          !this.isUniqueConflictOnKey({
            error,
            table: UsageTaskTableName,
            keyNames: ['PRIMARY']
          })
        ) {
          throw error;
        }
      }

      if (inserted) {
        return true;
      }

      // 复用并重置已过期的历史已结算凭据，模拟 Mongo TTL 自动回收后的同 ID 重投语义。
      const resetRes = await executor
        .updateTable(UsageTaskTableName)
        .set({
          team_id: payload.teamId,
          created_at: sql<Date>`UTC_TIMESTAMP(3)`,
          payload_hash: payloadHash,
          status: 'pending',
          payload_json: payloadJson,
          usage_id: null,
          settled_at: null,
          expires_at: null,
          blocked_at: null,
          reason: null
        })
        .where('_id', '=', payload.eventId)
        .where('expires_at', 'is not', null)
        .where('expires_at', '<=', sql<Date>`UTC_TIMESTAMP(3)`)
        .executeTakeFirst();

      if (Number(resetRes?.numUpdatedRows ?? 0n) > 0) {
        return true;
      }

      const existing = await executor
        .selectFrom(UsageTaskTableName)
        .select(['status', 'payload_hash'])
        .where('_id', '=', payload.eventId)
        .where(notExpiredPredicate())
        .limit(1)
        .executeTakeFirst();

      if (existing !== undefined) {
        if (existing.payload_hash !== payloadHash) {
          throw new Error('Usage event ID conflict');
        }
        return existing.status === 'pending';
      }
    }

    throw new Error('Usage event ID conflict');
  }

  async hasPending(teamId: string, tx: DbSession): Promise<boolean> {
    const executor = this.readDb({ tx });
    const row = await executor
      .selectFrom(UsageTaskTableName)
      .select('_id')
      .where(sqlIndexedBinaryEq('team_id', teamId))
      .where('status', '=', 'pending')
      .where(notExpiredPredicate())
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  async *pendingTeams(): AsyncIterable<string> {
    let cursor: string | undefined;

    while (true) {
      // 每次分页拉取前重检运行态（延迟生成器首帧与迭代期间关闭均可及时 fail-closed）。
      const executor = this.readDb({ useReadReplica: false });
      let query = executor
        .selectFrom(UsageTaskTableName)
        .select('team_id')
        .distinct()
        .where('status', '=', 'pending')
        .where(notExpiredPredicate());

      if (cursor !== undefined) {
        query = query.where('team_id', '>', cursor);
      }

      const rows = await query.orderBy('team_id', 'asc').limit(PENDING_TEAMS_BATCH_SIZE).execute();

      if (rows.length === 0) {
        break;
      }

      for (const item of this.parseList(
        rows.map((row) => ({ _id: row.team_id })),
        PendingTeamIdRowSchema
      )) {
        yield item._id;
      }

      if (rows.length < PENDING_TEAMS_BATCH_SIZE) {
        break;
      }
      cursor = rows[rows.length - 1]!.team_id;
    }
  }

  async readBatch(
    teamId: string,
    limit: number,
    tx: DbSession
  ): Promise<{ events: StoredUsage[]; invalid: string[]; hasMore: boolean }> {
    const executor = this.readDb({ tx });
    const safeLimit = Math.max(0, Math.trunc(limit));

    const rows = await executor
      .selectFrom(UsageTaskTableName)
      .select(['_id', 'team_id', 'payload_hash', 'payload_json'])
      .where(sqlIndexedBinaryEq('team_id', teamId))
      .where('status', '=', 'pending')
      .where(notExpiredPredicate())
      .orderBy('created_at', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const events: StoredUsage[] = [];
    const invalid: string[] = [];
    let bytes = 0;
    let details = 0;
    let hasMore = false;

    for (const row of rows) {
      if (events.length + invalid.length >= safeLimit) {
        hasMore = true;
        break;
      }

      const decoded = decodeTaskPayload(row.payload_json);
      const serialized = decoded?.serialized ?? '';
      const parsed = PendingUsageSchema.safeParse({
        _id: row._id,
        teamId: row.team_id,
        payloadHash: row.payload_hash,
        payload: decoded?.hydrated
      });

      if (!parsed.success || digest(serialized) !== parsed.data.payloadHash) {
        invalid.push(String(row._id));
        continue;
      }

      const event = parsed.data.payload;
      bytes += Buffer.byteLength(serialized);
      details +=
        event.detailMode === 'create' ? (event.usage.list?.length ?? 0) : event.items.length;
      if (events.length > 0 && (details > 1000 || bytes > 4 * 1024 * 1024)) {
        hasMore = true;
        break;
      }
      events.push(event);
    }

    return { events, invalid, hasMore };
  }

  async block(teamId: string, ids: string[], reason: string, tx: DbSession): Promise<void> {
    const executor = this.db(tx);
    if (ids.length === 0) {
      return;
    }

    // 分片前统一校验并规范化为小写 24-hex ID，防止非法 ID 先落到部分分片 SQL 才报错。
    const normalizedIds = ids.map((id) => EntityIdStringSchema.parse(id));
    let matchedCount = 0;
    for (const chunk of this.chunkBatch(normalizedIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .updateTable(UsageTaskTableName)
        .set({
          status: 'blocked',
          blocked_at: sql<Date>`UTC_TIMESTAMP(3)`,
          reason: sqlOceanBaseUtf8Bin(reason)
        })
        .where(sqlIndexedBinaryEq('team_id', teamId))
        .where('status', '=', 'pending')
        .where('_id', 'in', chunk)
        .where(notExpiredPredicate())
        .executeTakeFirst();
      matchedCount += Number(res?.numUpdatedRows ?? 0n);
    }

    if (matchedCount !== ids.length) {
      throw new Error('Usage block count mismatch');
    }
  }

  async settle(teamId: string, events: StoredUsage[], tx: DbSession): Promise<void> {
    const executor = this.db(tx);
    if (events.length === 0) {
      return;
    }

    // 分片前统一校验并规范化为小写 24-hex ID，确保 CASE 与 WHERE IN 在 utf8mb4_bin 下命中登记行且非法 ID 写前拒绝。
    const normalizedEvents = events.map((event) => {
      const normalizedEventId = EntityIdStringSchema.parse(event.eventId);
      const targetUsageId =
        event.detailMode === 'create'
          ? normalizedEventId
          : EntityIdStringSchema.parse(event.usageId);
      return { normalizedEventId, targetUsageId };
    });

    let matchedCount = 0;
    for (const chunk of this.chunkBatch(normalizedEvents, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const caseBranches = chunk.map(
        (item) => sql`WHEN ${item.normalizedEventId} THEN ${item.targetUsageId}`
      );
      const usageIdExpr = sql<string>`CASE ${sql.ref('_id')} ${sql.join(caseBranches, sql` `)} END`;

      const res = await executor
        .updateTable(UsageTaskTableName)
        .set({
          status: 'settled',
          settled_at: sql<Date>`UTC_TIMESTAMP(3)`,
          expires_at: sql<Date>`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 24 HOUR)`,
          usage_id: usageIdExpr,
          payload_json: null
        })
        .where(sqlIndexedBinaryEq('team_id', teamId))
        .where('status', '=', 'pending')
        .where(
          '_id',
          'in',
          chunk.map((item) => item.normalizedEventId)
        )
        .where(notExpiredPredicate())
        .executeTakeFirst();

      matchedCount += Number(res?.numUpdatedRows ?? 0n);
    }

    if (matchedCount !== events.length) {
      throw new Error('Usage settlement count mismatch');
    }
  }
}
