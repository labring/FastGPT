import { sql, type InsertObject, type Kysely } from 'kysely';
import type z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import {
  AdminAuditEventEnum,
  AuditEventEnum,
  TeamSystemAuditEventList
} from '@fastgpt/global/support/user/audit/constants';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  mergeSortedPartitionWindow,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlBinaryIn,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  isQueryOffsetOutOfRange,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import { mapCollectionAuditResourceIds } from '../../_shared/teamAudit';
import {
  AdminAuditLogReadSchema,
  CreateTeamAuditWriteSchema,
  DEFAULT_TEAM_AUDIT_ARCHIVE_LIMIT,
  DEFAULT_TEAM_AUDIT_PAGE_LIMIT,
  MAX_TEAM_AUDIT_ARCHIVE_LIMIT,
  MAX_TEAM_AUDIT_EXPORT_ID_LIMIT,
  MAX_TEAM_AUDIT_IDS_BATCH_LIMIT,
  MAX_TEAM_AUDIT_PAGE_LIMIT,
  TeamAuditArchiveCursorSchema,
  TeamAuditArchiveReadSchema,
  TeamAuditReadSchema,
  type AdminAuditFilterParams,
  type AdminAuditLogDTO,
  type CreateTeamAuditWriteInput,
  type TeamAuditArchiveCursor,
  type TeamAuditArchiveDTO,
  type TeamAuditDTO,
  type TeamAuditFilterParams,
  type TeamAuditRepository
} from '../repo.type';
import { TeamAuditTableName, type TeamAuditsDatabase } from './table';

const ADMIN_AUDIT_EVENT_VALUES: readonly AdminAuditEventEnum[] = Object.values(AdminAuditEventEnum);
const ADMIN_AUDIT_EVENT_SET = new Set<string>(ADMIN_AUDIT_EVENT_VALUES);
const TEAM_SYSTEM_AUDIT_EVENT_SET = new Set<string>(TeamSystemAuditEventList);
// 预留游标分页与 LIMIT 的最多 4 个绑定参数（timestamp < ?, timestamp = ?, _id < ?, LIMIT ?）。
const MAX_AUDIT_PAGINATION_PARAMS = 4;

const STRICT_ISO_DATE_TIME_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * 声明了 `Date` 类型元数据的审计事件字段映射（与 `@fastgpt/global/support/user/audit/constants` 对齐）。
 * OceanBase `JSON` 列会将 `Date` 序列化为 ISO-8601 字符串，读出及写后返回时仅对已声明字段恢复 `Date` 实例，
 * 未声明字段中的同值 ISO 字符串保持原样不变。
 */
const AUDIT_METADATA_DATE_FIELDS_BY_EVENT: Readonly<Record<string, readonly string[]>> = {
  [AuditEventEnum.ACCOUNT_CANCELLATION_SUBMIT]: ['requestedAt', 'scheduledCancelAt'],
  [AuditEventEnum.ACCOUNT_CANCELLATION_CANCEL]: ['requestedAt', 'scheduledCancelAt'],
  [AuditEventEnum.ACCOUNT_CANCELLATION_FINALIZE]: [
    'requestedAt',
    'scheduledCancelAt',
    'finalizedAt'
  ],
  [AdminAuditEventEnum.ADMIN_DELETE_USER]: ['requestedAt', 'scheduledCancelAt']
};

const parseStrictIsoDateTime = (value: string): Date | undefined => {
  const match = STRICT_ISO_DATE_TIME_RE.exec(value);
  if (match === null) {
    return undefined;
  }
  const timestampMs = Date.parse(value);
  if (!Number.isFinite(timestampMs)) {
    return undefined;
  }
  // 使用 setUTCFullYear 避免 0000..0099 年份被 Date.UTC 误映射为 1900+year，并校验公历月日未发生溢出顺延（如 2026-02-30）。
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendarCheck = new Date(0);
  calendarCheck.setUTCFullYear(year, month - 1, day);
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() + 1 !== month ||
    calendarCheck.getUTCDate() !== day
  ) {
    return undefined;
  }
  return new Date(timestampMs);
};

const hydrateAuditMetadataDates = (event: string, metadata: unknown): unknown => {
  if (!Object.hasOwn(AUDIT_METADATA_DATE_FIELDS_BY_EVENT, event) || !isPlainRecord(metadata)) {
    return metadata;
  }
  const dateFields = AUDIT_METADATA_DATE_FIELDS_BY_EVENT[event];
  if (dateFields === undefined) {
    return metadata;
  }

  let hydrated: Record<string, unknown> | undefined;
  for (const field of dateFields) {
    if (!Object.hasOwn(metadata, field)) {
      continue;
    }
    const rawValue = metadata[field];
    if (typeof rawValue !== 'string') {
      continue;
    }
    const parsedDate = parseStrictIsoDateTime(rawValue);
    if (parsedDate === undefined) {
      continue;
    }
    hydrated ??= { ...metadata };
    hydrated[field] = parsedDate;
  }
  return hydrated ?? metadata;
};

type SelectedTeamAuditRow = {
  _id: string;
  team_id: string;
  tmb_id: string | null;
  scope: string | null;
  timestamp: Date;
  event: string;
  resources: unknown;
  metadata: unknown;
};

type SelectedTeamAuditArchiveRow = SelectedTeamAuditRow & {
  resources_json_type: string | null;
};

const toReadCandidate = (row: SelectedTeamAuditRow) => ({
  _id: row._id,
  teamId: row.team_id,
  tmbId: row.tmb_id,
  scope: row.scope,
  timestamp: row.timestamp,
  event: row.event,
  resources: parseOceanBaseJsonColumn(row.resources),
  metadata: hydrateAuditMetadataDates(row.event, parseOceanBaseJsonColumn(row.metadata))
});

const toArchiveReadCandidate = (row: SelectedTeamAuditArchiveRow) => {
  const resourcesEntry =
    row.resources_json_type === null
      ? {}
      : row.resources_json_type === 'NULL'
        ? { resources: null }
        : { resources: parseOceanBaseJsonColumn(row.resources) };

  return {
    _id: row._id,
    teamId: row.team_id,
    tmbId: row.tmb_id,
    scope: row.scope,
    timestamp: row.timestamp,
    event: row.event,
    ...resourcesEntry,
    metadata: hydrateAuditMetadataDates(row.event, parseOceanBaseJsonColumn(row.metadata))
  };
};

type ValidatedAdminFilter = {
  validDateStart?: Date;
  validDateEnd?: Date;
  validEvents: string[];
  validTmbIds?: string[];
};

type ValidatedTeamFilter = {
  normalizedTeamId: string;
  validDateStart: Date;
  validDateEnd: Date;
  dedupedAllowedEvents?: string[];
  validTmbIds?: string[];
  allowedSystemEvents: string[];
};

type AuditQueryPartition = {
  tmbIdsChunk?: readonly string[];
  eventsChunk?: readonly string[];
};

const validateAdminFilter = ({
  dateStart,
  dateEnd,
  tmbIds,
  events
}: AdminAuditFilterParams): ValidatedAdminFilter | null => {
  const validDateStart = dateStart !== undefined ? PersistedDateSchema.parse(dateStart) : undefined;
  const validDateEnd = dateEnd !== undefined ? PersistedDateSchema.parse(dateEnd) : undefined;
  if (
    validDateStart !== undefined &&
    validDateEnd !== undefined &&
    validDateStart.getTime() > validDateEnd.getTime()
  ) {
    return null;
  }

  const validEvents =
    events !== undefined
      ? dedupeNonEmptyStrings(events).filter((event) => ADMIN_AUDIT_EVENT_SET.has(event))
      : [...ADMIN_AUDIT_EVENT_VALUES];
  if (validEvents.length === 0) {
    return null;
  }

  const validTmbIds = tmbIds !== undefined ? toUniqueEntityIds(tmbIds) : undefined;
  if (validTmbIds !== undefined && validTmbIds.length === 0) {
    return null;
  }

  return {
    ...(validDateStart !== undefined ? { validDateStart } : {}),
    ...(validDateEnd !== undefined ? { validDateEnd } : {}),
    validEvents,
    ...(validTmbIds !== undefined ? { validTmbIds } : {})
  };
};

/** TeamAudit 仓储的 OceanBase 策略实现（路由至 `log` 数据源）。 */
export class OceanBaseTeamAuditRepository
  extends OceanBaseRepositoryBase<
    TeamAuditsDatabase,
    typeof TeamAuditTableName,
    typeof TeamAuditReadSchema
  >
  implements TeamAuditRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TeamAuditTableName,
      readSchema: TeamAuditReadSchema,
      datasource: 'log',
      runtime
    });
  }

  private buildInsertRow(parsed: z.output<typeof CreateTeamAuditWriteSchema>): {
    row: InsertObject<TeamAuditsDatabase, typeof TeamAuditTableName>;
    dto: {
      _id: string;
      teamId: string;
      tmbId: string | null;
      scope: string | null;
      timestamp: Date;
      event: string;
      resources?: unknown;
      metadata?: unknown;
    };
  } {
    const _id = parsed._id ?? createEntityId();
    const teamId = this.normalizeId(parsed.teamId);
    const tmbId = parsed.scope === 'system' ? null : this.normalizeId(parsed.tmbId);
    const scope = parsed.scope === 'system' ? 'system' : (parsed.scope ?? null);
    const timestamp = parsed.timestamp ?? new Date();
    const resourcesJson =
      parsed.resources !== undefined
        ? JSON.stringify(
            mapCollectionAuditResourceIds(parsed.resources, (id) => this.normalizeId(id))
          )
        : null;
    const metadataJson = parsed.metadata !== undefined ? JSON.stringify(parsed.metadata) : null;
    return {
      row: {
        _id,
        team_id: teamId,
        tmb_id: tmbId,
        scope: scope !== null ? sqlOceanBaseUtf8Bin(scope) : null,
        timestamp,
        event: sqlOceanBaseUtf8Bin(parsed.event),
        resources: resourcesJson !== null ? sqlOceanBaseJsonLiteral(resourcesJson) : null,
        metadata: metadataJson !== null ? sqlOceanBaseJsonLiteral(metadataJson) : null
      },
      dto: {
        _id,
        teamId,
        tmbId,
        scope,
        timestamp,
        event: parsed.event,
        resources: resourcesJson !== null ? parseOceanBaseJsonColumn(resourcesJson) : undefined,
        metadata:
          metadataJson !== null
            ? hydrateAuditMetadataDates(parsed.event, parseOceanBaseJsonColumn(metadataJson))
            : undefined
      }
    };
  }

  private validateTeamFilter({
    teamId,
    dateStart,
    dateEnd,
    tmbIds,
    events
  }: TeamAuditFilterParams): ValidatedTeamFilter | null {
    const validDateStart = PersistedDateSchema.parse(dateStart);
    const validDateEnd = PersistedDateSchema.parse(dateEnd);
    if (validDateStart.getTime() > validDateEnd.getTime()) {
      return null;
    }

    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    const dedupedAllowedEvents =
      events !== undefined
        ? dedupeNonEmptyStrings(events).filter((event) => !ADMIN_AUDIT_EVENT_SET.has(event))
        : undefined;
    if (dedupedAllowedEvents !== undefined && dedupedAllowedEvents.length === 0) {
      return null;
    }

    if (tmbIds !== undefined) {
      const validTmbIds = toUniqueEntityIds(tmbIds);
      if (validTmbIds.length === 0) {
        return null;
      }
      return {
        normalizedTeamId,
        validDateStart,
        validDateEnd,
        ...(dedupedAllowedEvents !== undefined ? { dedupedAllowedEvents } : {}),
        validTmbIds,
        allowedSystemEvents: []
      };
    }

    const allowedSystemEvents =
      dedupedAllowedEvents !== undefined
        ? dedupedAllowedEvents.filter((event) => TEAM_SYSTEM_AUDIT_EVENT_SET.has(event))
        : [...TeamSystemAuditEventList];

    return {
      normalizedTeamId,
      validDateStart,
      validDateEnd,
      ...(dedupedAllowedEvents !== undefined ? { dedupedAllowedEvents } : {}),
      allowedSystemEvents
    };
  }

  private buildAdminBaseQuery({
    db,
    filter,
    partition
  }: {
    db: Kysely<TeamAuditsDatabase>;
    filter: ValidatedAdminFilter;
    partition: AuditQueryPartition;
  }) {
    let query = db.selectFrom(TeamAuditTableName).where('event', 'in', filter.validEvents);
    if (filter.validDateStart !== undefined) {
      query = query.where('timestamp', '>=', filter.validDateStart);
    }
    if (filter.validDateEnd !== undefined) {
      query = query.where('timestamp', '<=', filter.validDateEnd);
    }
    if (partition.tmbIdsChunk !== undefined) {
      query = query.where('tmb_id', 'in', [...partition.tmbIdsChunk]);
    } else {
      query = query.where('tmb_id', 'is not', null);
    }
    return query;
  }

  private buildTeamBaseQuery({
    db,
    filter,
    partition
  }: {
    db: Kysely<TeamAuditsDatabase>;
    filter: ValidatedTeamFilter;
    partition: AuditQueryPartition;
  }) {
    let query = db
      .selectFrom(TeamAuditTableName)
      .where('team_id', '=', filter.normalizedTeamId)
      .where('timestamp', '>=', filter.validDateStart)
      .where('timestamp', '<=', filter.validDateEnd);
    if (partition.eventsChunk !== undefined) {
      // 调用方传入的 events 始终走 NO-PAD 字节序 IN，防止 PAD SPACE 下尾空格变体（如 'ADMIN_LOGIN '）
      // 绕过 JS 管理员事件过滤泄露日志，或跨分片重复计数。
      query = query.where(sqlBinaryIn('event', partition.eventsChunk));
    } else {
      query = query.where('event', 'not in', [...ADMIN_AUDIT_EVENT_VALUES]);
    }
    if (partition.tmbIdsChunk !== undefined) {
      return query.where('tmb_id', 'in', [...partition.tmbIdsChunk]);
    }
    const allowedSystemEvents =
      partition.eventsChunk !== undefined
        ? partition.eventsChunk.filter((event) => TEAM_SYSTEM_AUDIT_EVENT_SET.has(event))
        : filter.allowedSystemEvents;
    if (allowedSystemEvents.length === 0) {
      return query.where('tmb_id', 'is not', null);
    }
    return query.where((eb) =>
      eb.or([
        eb('tmb_id', 'is not', null),
        eb.and([eb('scope', '=', 'system'), eb('event', 'in', allowedSystemEvents)])
      ])
    );
  }

  private resolveAdminPartitions(filter: ValidatedAdminFilter): AuditQueryPartition[] {
    if (filter.validTmbIds === undefined) {
      return [{}];
    }
    const fixedParams =
      (filter.validDateStart !== undefined ? 1 : 0) +
      (filter.validDateEnd !== undefined ? 1 : 0) +
      filter.validEvents.length +
      MAX_AUDIT_PAGINATION_PARAMS;
    const maxTmbChunk = Math.min(
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
      Math.max(1, DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams)
    );
    return chunkOceanBaseByParamBudget({
      items: filter.validTmbIds,
      estimateParams: () => 1,
      maxParams: maxTmbChunk
    }).map((tmbIdsChunk) => ({ tmbIdsChunk }));
  }

  private resolveTeamPartitions(filter: ValidatedTeamFilter): AuditQueryPartition[] {
    const fixedParams =
      3 +
      MAX_AUDIT_PAGINATION_PARAMS +
      (filter.validTmbIds === undefined ? 1 + TeamSystemAuditEventList.length : 0);

    if (filter.dedupedAllowedEvents === undefined) {
      if (filter.validTmbIds === undefined) {
        return [{}];
      }
      const maxTmbChunk = Math.min(
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
        Math.max(
          1,
          DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams - ADMIN_AUDIT_EVENT_VALUES.length
        )
      );
      return chunkOceanBaseByParamBudget({
        items: filter.validTmbIds,
        estimateParams: () => 1,
        maxParams: maxTmbChunk
      }).map((tmbIdsChunk) => ({ tmbIdsChunk }));
    }

    const tmbIdChunks: Array<readonly string[] | undefined> =
      filter.validTmbIds !== undefined
        ? chunkOceanBaseByParamBudget({
            items: filter.validTmbIds,
            estimateParams: () => 1,
            maxParams: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
          })
        : [undefined];

    // 联合预算 tmbIds 与 caller 传入的 events，避免两者叠加突破单条 SQL 参数上限。
    const partitions: AuditQueryPartition[] = [];
    for (const tmbIdsChunk of tmbIdChunks) {
      const remainingEventBudget = Math.max(
        1,
        DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams - (tmbIdsChunk?.length ?? 0)
      );
      const eventsChunks = chunkOceanBaseByParamBudget({
        items: filter.dedupedAllowedEvents,
        estimateParams: () => 1,
        maxParams: remainingEventBudget
      });
      for (const eventsChunk of eventsChunks) {
        partitions.push({
          ...(tmbIdsChunk !== undefined ? { tmbIdsChunk } : {}),
          eventsChunk
        });
      }
    }
    return partitions;
  }

  private async countAuditPartitions(
    partitions: readonly AuditQueryPartition[],
    buildBaseQuery: (
      partition: AuditQueryPartition
    ) => ReturnType<OceanBaseTeamAuditRepository['buildAdminBaseQuery']>
  ): Promise<number> {
    let total = 0;
    for (const partition of partitions) {
      const row = await buildBaseQuery(partition)
        .select(sql<string>`COUNT(*)`.as('total'))
        .executeTakeFirst();
      total += Number(row?.total ?? 0);
    }
    return total;
  }

  private async mergeChunkedAuditKeys({
    partitions,
    offset,
    limit,
    sortByTimestamp,
    buildBaseQuery
  }: {
    partitions: readonly AuditQueryPartition[];
    offset: number;
    limit: number;
    sortByTimestamp: boolean;
    buildBaseQuery: (
      partition: AuditQueryPartition
    ) => ReturnType<OceanBaseTeamAuditRepository['buildAdminBaseQuery']>;
  }): Promise<Array<{ _id: string; timestamp?: Date }>> {
    return mergeSortedPartitionWindow<AuditQueryPartition, { _id: string; timestamp?: Date }>({
      partitions,
      offset,
      limit,
      batchSize: Math.min(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE, Math.max(offset + limit, 20)),
      compare: (a, b) =>
        (sortByTimestamp ? b.timestamp!.getTime() - a.timestamp!.getTime() : 0) ||
        compareOceanBaseUtf8(b._id, a._id),
      fetchBatch: async ({ partition, lastItem, limit: batchLimit }) => {
        let query = buildBaseQuery(partition);
        if (sortByTimestamp) {
          if (lastItem !== undefined) {
            const lastTs = lastItem.timestamp!;
            query = query.where((eb) =>
              eb.or([
                eb('timestamp', '<', lastTs),
                eb.and([eb('timestamp', '=', lastTs), eb('_id', '<', lastItem._id)])
              ])
            );
          }
          return query
            .select(['_id', 'timestamp'])
            .orderBy('timestamp', 'desc')
            .orderBy('_id', 'desc')
            .limit(batchLimit)
            .execute();
        }
        if (lastItem !== undefined) {
          query = query.where('_id', '<', lastItem._id);
        }
        return query.select(['_id']).orderBy('_id', 'desc').limit(batchLimit).execute();
      }
    });
  }

  private async findPageAcrossPartitions({
    db,
    tx,
    partitions,
    offset,
    limit,
    sortByTimestamp,
    buildBaseQuery
  }: {
    db: Kysely<TeamAuditsDatabase>;
    tx?: DbSession;
    partitions: readonly AuditQueryPartition[];
    offset: number;
    limit: number;
    sortByTimestamp: boolean;
    buildBaseQuery: (
      partition: AuditQueryPartition
    ) => ReturnType<OceanBaseTeamAuditRepository['buildAdminBaseQuery']>;
  }): Promise<{ total: number; rows: SelectedTeamAuditRow[] }> {
    if (partitions.length === 1) {
      const singlePartition = partitions[0]!;
      const isOffsetOutOfRange = isQueryOffsetOutOfRange(offset, limit);
      const [totalRow, rows] = await this.runReadPair({
        tx,
        runFirst: () =>
          buildBaseQuery(singlePartition)
            .select(sql<string>`COUNT(*)`.as('total'))
            .executeTakeFirst(),
        runSecond: () => {
          if (isOffsetOutOfRange) {
            return Promise.resolve([] as SelectedTeamAuditRow[]);
          }
          const columns = [
            '_id',
            'team_id',
            'tmb_id',
            'scope',
            'timestamp',
            'event',
            'resources',
            'metadata'
          ] as const;
          if (sortByTimestamp) {
            return buildBaseQuery(singlePartition)
              .select(columns)
              .orderBy('timestamp', 'desc')
              .orderBy('_id', 'desc')
              .limit(limit)
              .offset(offset)
              .execute();
          }
          return buildBaseQuery(singlePartition)
            .select(columns)
            .orderBy('_id', 'desc')
            .limit(limit)
            .offset(offset)
            .execute();
        }
      });
      return {
        total: Number(totalRow?.total ?? 0),
        rows
      };
    }

    const total = await this.countAuditPartitions(partitions, buildBaseQuery);
    if (total === 0 || offset >= total) {
      return { total, rows: [] };
    }

    const keyRows = await this.mergeChunkedAuditKeys({
      partitions,
      offset,
      limit,
      sortByTimestamp,
      buildBaseQuery
    });
    const rows = await this.fetchChunkedRowsByIds({
      db,
      ids: keyRows.map((row) => row._id)
    });
    return { total, rows };
  }

  private async findLogIdsAcrossPartitions({
    partitions,
    limit,
    buildBaseQuery
  }: {
    partitions: readonly AuditQueryPartition[];
    limit: number;
    buildBaseQuery: (
      partition: AuditQueryPartition
    ) => ReturnType<OceanBaseTeamAuditRepository['buildAdminBaseQuery']>;
  }): Promise<string[]> {
    if (partitions.length === 1) {
      const rows = await buildBaseQuery(partitions[0]!)
        .select('_id')
        .orderBy('timestamp', 'desc')
        .orderBy('_id', 'desc')
        .limit(limit)
        .execute();
      return rows.map((row) => EntityIdSchema.parse(row._id));
    }

    const keyRows = await this.mergeChunkedAuditKeys({
      partitions,
      offset: 0,
      limit,
      sortByTimestamp: true,
      buildBaseQuery
    });
    return keyRows.map((row) => EntityIdSchema.parse(row._id));
  }

  private async fetchChunkedRowsByIds({
    db,
    ids
  }: {
    db: Kysely<TeamAuditsDatabase>;
    ids: readonly string[];
  }): Promise<SelectedTeamAuditRow[]> {
    if (ids.length === 0) {
      return [];
    }
    const byId = new Map<string, SelectedTeamAuditRow>();
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await db
        .selectFrom(TeamAuditTableName)
        .select([
          '_id',
          'team_id',
          'tmb_id',
          'scope',
          'timestamp',
          'event',
          'resources',
          'metadata'
        ])
        .where('_id', 'in', [...chunk])
        .execute();
      for (const row of rows) {
        byId.set(row._id, row);
      }
    }
    const ordered: SelectedTeamAuditRow[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (row !== undefined) {
        ordered.push(row);
      }
    }
    return ordered;
  }

  async create({
    data,
    tx
  }: {
    data: CreateTeamAuditWriteInput;
    tx?: DbSession;
  }): Promise<TeamAuditDTO> {
    const db = this.db(tx);
    const parsed = CreateTeamAuditWriteSchema.parse(data);
    const { row, dto } = this.buildInsertRow(parsed);

    await this.withUniqueConflict(() => db.insertInto(TeamAuditTableName).values(row).execute());

    return this.parseRow(dto);
  }

  async insertMany({
    items,
    tx
  }: {
    items: readonly CreateTeamAuditWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    // 惰性 rows 工厂确保 insertChunked 先校验运行时与 tx 会话一致性，再解析 items，免除空批占位调用。
    await this.insertChunked({
      tx,
      rows: () =>
        items.map((item) => this.buildInsertRow(CreateTeamAuditWriteSchema.parse(item)).row)
    });
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const db = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    // 外层显式事务内保持单条 DELETE 以维持完整事务原子性；
    // 无外部事务时按 LIMIT 500 循环自动提交，避免大团队注销触发单条无界大事务锁放大或超时。
    if (tx !== undefined) {
      const result = await db
        .deleteFrom(TeamAuditTableName)
        .where('team_id', '=', normalizedTeamId)
        .executeTakeFirst();
      return Number(result.numDeletedRows ?? 0);
    }

    let deletedCount = 0;
    while (true) {
      const result = await db
        .deleteFrom(TeamAuditTableName)
        .where('team_id', '=', normalizedTeamId)
        .limit(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
        .executeTakeFirst();
      const batchDeleted = Number(result.numDeletedRows ?? 0);
      deletedCount += batchDeleted;
      if (batchDeleted < DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        return deletedCount;
      }
    }
  }

  async findAdminPage({
    dateStart,
    dateEnd,
    tmbIds,
    events,
    offset,
    limit,
    tx,
    useReadReplica
  }: AdminAuditFilterParams & {
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: AdminAuditLogDTO[] }> {
    const db = this.readDb({ tx, useReadReplica });
    const filter = validateAdminFilter({ dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TEAM_AUDIT_PAGE_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_PAGE_LIMIT
    });
    const hasDateFilter = dateStart !== undefined || dateEnd !== undefined;
    const { total, rows } = await this.findPageAcrossPartitions({
      db,
      tx,
      partitions: this.resolveAdminPartitions(filter),
      offset: safeOffset,
      limit: safeLimit,
      sortByTimestamp: hasDateFilter,
      buildBaseQuery: (partition) => this.buildAdminBaseQuery({ db, filter, partition })
    });

    return {
      total,
      list: this.parseList(rows.map(toReadCandidate), AdminAuditLogReadSchema)
    };
  }

  async countAdminLogs({
    dateStart,
    dateEnd,
    tmbIds,
    events,
    tx,
    useReadReplica
  }: AdminAuditFilterParams & {
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const db = this.readDb({ tx, useReadReplica });
    const filter = validateAdminFilter({ dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return 0;
    }

    return this.countAuditPartitions(this.resolveAdminPartitions(filter), (partition) =>
      this.buildAdminBaseQuery({ db, filter, partition })
    );
  }

  async findAdminLogIds({
    dateStart,
    dateEnd,
    tmbIds,
    events,
    limit,
    tx,
    useReadReplica
  }: AdminAuditFilterParams & {
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const db = this.readDb({ tx, useReadReplica });
    const filter = validateAdminFilter({ dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT
    });
    return this.findLogIdsAcrossPartitions({
      partitions: this.resolveAdminPartitions(filter),
      limit: safeLimit,
      buildBaseQuery: (partition) => this.buildAdminBaseQuery({ db, filter, partition })
    });
  }

  async findAdminLogsByIds({
    ids,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AdminAuditLogDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    if (ids.length > MAX_TEAM_AUDIT_IDS_BATCH_LIMIT) {
      throw new RangeError(
        `findAdminLogsByIds ids length ${ids.length} exceeds limit ${MAX_TEAM_AUDIT_IDS_BATCH_LIMIT}`
      );
    }

    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const parsedItems: AdminAuditLogDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await db
        .selectFrom(TeamAuditTableName)
        .select([
          '_id',
          'team_id',
          'tmb_id',
          'scope',
          'timestamp',
          'event',
          'resources',
          'metadata'
        ])
        .where('_id', 'in', [...chunk])
        .where('tmb_id', 'is not', null)
        .where('event', 'in', [...ADMIN_AUDIT_EVENT_VALUES])
        .execute();

      for (const row of rows) {
        parsedItems.push(this.parseRow(toReadCandidate(row), AdminAuditLogReadSchema));
      }
    }

    const byId = new Map(parsedItems.map((item) => [item._id, item]));
    const ordered: AdminAuditLogDTO[] = [];
    for (const id of uniqueIds) {
      const item = byId.get(id);
      if (item !== undefined) {
        ordered.push(item);
      }
    }
    return ordered;
  }

  async findTeamPage({
    teamId,
    dateStart,
    dateEnd,
    tmbIds,
    events,
    offset,
    limit,
    tx,
    useReadReplica
  }: TeamAuditFilterParams & {
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: TeamAuditDTO[] }> {
    const db = this.readDb({ tx, useReadReplica });
    const filter = this.validateTeamFilter({ teamId, dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TEAM_AUDIT_PAGE_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_PAGE_LIMIT
    });
    const { total, rows } = await this.findPageAcrossPartitions({
      db,
      tx,
      partitions: this.resolveTeamPartitions(filter),
      offset: safeOffset,
      limit: safeLimit,
      sortByTimestamp: true,
      buildBaseQuery: (partition) => this.buildTeamBaseQuery({ db, filter, partition })
    });

    return {
      total,
      list: this.parseList(rows.map(toReadCandidate))
    };
  }

  async countTeamLogs({
    teamId,
    dateStart,
    dateEnd,
    tmbIds,
    events,
    tx,
    useReadReplica
  }: TeamAuditFilterParams & {
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const db = this.readDb({ tx, useReadReplica });
    const filter = this.validateTeamFilter({ teamId, dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return 0;
    }

    return this.countAuditPartitions(this.resolveTeamPartitions(filter), (partition) =>
      this.buildTeamBaseQuery({ db, filter, partition })
    );
  }

  async findTeamLogIds({
    teamId,
    dateStart,
    dateEnd,
    tmbIds,
    events,
    limit,
    tx,
    useReadReplica
  }: TeamAuditFilterParams & {
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const db = this.readDb({ tx, useReadReplica });
    const filter = this.validateTeamFilter({ teamId, dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT
    });
    return this.findLogIdsAcrossPartitions({
      partitions: this.resolveTeamPartitions(filter),
      limit: safeLimit,
      buildBaseQuery: (partition) => this.buildTeamBaseQuery({ db, filter, partition })
    });
  }

  async findTeamLogsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TeamAuditDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    if (ids.length > MAX_TEAM_AUDIT_IDS_BATCH_LIMIT) {
      throw new RangeError(
        `findTeamLogsByIds ids length ${ids.length} exceeds limit ${MAX_TEAM_AUDIT_IDS_BATCH_LIMIT}`
      );
    }

    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }

    const parsedItems: TeamAuditDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await db
        .selectFrom(TeamAuditTableName)
        .select([
          '_id',
          'team_id',
          'tmb_id',
          'scope',
          'timestamp',
          'event',
          'resources',
          'metadata'
        ])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', [...chunk])
        .where('event', 'not in', [...ADMIN_AUDIT_EVENT_VALUES])
        .execute();

      parsedItems.push(...this.parseList(rows.map(toReadCandidate)));
    }

    const byId = new Map(parsedItems.map((item) => [item._id, item]));
    const ordered: TeamAuditDTO[] = [];
    for (const id of uniqueIds) {
      const item = byId.get(id);
      if (item !== undefined) {
        ordered.push(item);
      }
    }
    return ordered;
  }

  async findDistinctTeamIdsAtOrBefore({
    cutoffDate,
    tx,
    useReadReplica
  }: {
    cutoffDate: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const db = this.readDb({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoffDate);

    const rows = await db
      .selectFrom(TeamAuditTableName)
      .select('team_id')
      .distinct()
      .where('timestamp', '<=', validCutoff)
      .execute();

    return toUniqueEntityIds(rows.map((row) => row.team_id));
  }

  async existsByTeamBefore({
    teamId,
    cutoffDate,
    tx,
    useReadReplica
  }: {
    teamId: string;
    cutoffDate: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<boolean> {
    const db = this.readDb({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoffDate);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    const row = await db
      .selectFrom(TeamAuditTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('timestamp', '<', validCutoff)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async findTeamArchivePage({
    teamId,
    cutoffDate,
    cursor,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    cutoffDate: Date;
    cursor?: TeamAuditArchiveCursor;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ items: TeamAuditArchiveDTO[]; nextCursor?: TeamAuditArchiveCursor }> {
    const db = this.readDb({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoffDate);
    const validCursor =
      cursor !== undefined ? TeamAuditArchiveCursorSchema.parse(cursor) : undefined;
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return { items: [] };
    }

    if (validCursor !== undefined && validCursor.timestamp.getTime() >= validCutoff.getTime()) {
      return { items: [] };
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TEAM_AUDIT_ARCHIVE_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_ARCHIVE_LIMIT
    });

    let query = db
      .selectFrom(TeamAuditTableName)
      .select([
        '_id',
        'team_id',
        'tmb_id',
        'scope',
        'timestamp',
        'event',
        'resources',
        'metadata',
        sql<string | null>`JSON_TYPE(\`resources\`)`.as('resources_json_type')
      ])
      .where('team_id', '=', normalizedTeamId)
      .where('timestamp', '<', validCutoff);

    if (validCursor !== undefined) {
      query = query.where((eb) =>
        eb.or([
          eb('timestamp', '>', validCursor.timestamp),
          eb.and([eb('timestamp', '=', validCursor.timestamp), eb('_id', '>', validCursor.id)])
        ])
      );
    }

    const rawRows = await query
      .orderBy('timestamp', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const hasMore = rawRows.length > safeLimit;
    const pageRows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;

    let nextCursor: TeamAuditArchiveCursor | undefined;
    if (hasMore && pageRows.length > 0) {
      const tail = pageRows[pageRows.length - 1];
      if (tail !== undefined) {
        const parsedCursor = TeamAuditArchiveCursorSchema.safeParse({
          timestamp: tail.timestamp,
          id: tail._id
        });
        if (parsedCursor.success) {
          nextCursor = parsedCursor.data;
        }
      }
    }

    return {
      items: this.parseList(pageRows.map(toArchiveReadCandidate), TeamAuditArchiveReadSchema),
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async deleteByTeamAndIds({
    teamId,
    ids,
    tx
  }: {
    teamId: string;
    ids: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const db = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return 0;
    }

    let deletedCount = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const result = await db
        .deleteFrom(TeamAuditTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', [...chunk])
        .executeTakeFirst();
      deletedCount += Number(result.numDeletedRows ?? 0);
    }
    return deletedCount;
  }
}
